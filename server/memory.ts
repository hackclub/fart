import { existsSync, readFileSync } from 'node:fs'

// One memory budget for the whole server, shared by Chromium's model tabs and step2glb. Work that is about to grow
// reserves what it may need, and new work starts only if the cgroup's working set plus every outstanding
// reservation fits under its limit. A memory kill would take down the whole pod, not just the work that caused it.

const MB = 1024 * 1024

export class Reservation {
  readonly bytes: number
  admitted = false
  readonly #used: () => number

  constructor(bytes: number, used: () => number) {
    this.bytes = bytes
    this.#used = used
  }

  // What it may still grow by: memory it already uses is in the working set.
  get outstanding() {
    return Math.max(0, this.bytes - (this.admitted ? this.#used() : 0))
  }

  release() {
    reservations.delete(this)
  }
}

const reservations = new Set<Reservation>()
const cgroup = cgroupDir()
const baseline = workingSet() ?? 0

// Takes a place in line for `bytes`, admitted straight away if it fits; `used` reports what the work already uses.
export function reserve(bytes: number, used: () => number = () => 0) {
  const reservation = new Reservation(bytes, used)
  reservations.add(reservation)
  admit(reservation)
  return reservation
}

// Admits a waiting reservation once it fits behind every reservation ahead of it.
export function admit(reservation: Reservation) {
  if (reservation.admitted) return true
  const max = limit()
  const used = workingSet()
  if (max === null || used === null) return (reservation.admitted = true)
  let ahead = 0
  for (const other of reservations) {
    if (other === reservation) break
    ahead += other.outstanding
  }
  if (used + ahead + need(reservation.bytes, max) > max) return false
  return (reservation.admitted = true)
}

// Whether `bytes` more would fit now, behind every reservation, admitted or waiting.
export function fits(bytes: number) {
  const max = limit()
  const used = workingSet()
  if (max === null || used === null) return true
  let reserved = 0
  for (const reservation of reservations) reserved += reservation.outstanding
  return used + reserved + need(bytes, max) <= max
}

// Some work is waiting for memory, so memory that can be given back (idle model tabs) should be.
export function short() {
  for (const reservation of reservations) if (!reservation.admitted) return true
  return false
}

export function status() {
  const max = limit()
  const used = workingSet()
  let reserved = 0
  for (const reservation of reservations) reserved += reservation.outstanding
  return {
    limit_mb: max === null ? null : Math.round(max / MB),
    used_mb: used === null ? null : Math.round(used / MB),
    reserved_mb: Math.round(reserved / MB),
  }
}

// Resident memory of a process, for reservations whose work runs in one.
export function rss(pid: number | undefined) {
  if (!pid) return 0
  try {
    const kb = readFileSync(`/proc/${pid}/status`, 'utf8').match(/^VmRSS:\s+(\d+) kB$/m)?.[1]
    return kb ? Number(kb) * 1024 : 0
  } catch {
    return 0
  }
}

// Something larger than the server could ever free would wait forever, so it asks for at most what is left
// above the server's own idle footprint.
function need(bytes: number, max: number) {
  return Math.min(bytes, Math.max(0, max - baseline))
}

function limit() {
  const configured = Number(process.env.MEMORY_LIMIT_MB)
  if (configured > 0) return configured * MB
  if (!cgroup) return null
  const value = read(cgroup.v2 ? 'memory.max' : 'memory.limit_in_bytes')
  const bytes = Number(value)
  // cgroup v1 writes "no limit" as a number near 2^63.
  return value && value !== 'max' && bytes > 0 && bytes < 2 ** 60 ? bytes : null
}

// What the kernel counts against the limit, less file cache it can drop: the working set, as the kubelet measures it.
function workingSet() {
  if (!cgroup) return null
  const usage = Number(read(cgroup.v2 ? 'memory.current' : 'memory.usage_in_bytes'))
  if (!usage) return null
  const name = cgroup.v2 ? 'inactive_file' : 'total_inactive_file'
  const inactive = Number(read('memory.stat')?.match(new RegExp(`^${name} (\\d+)$`, 'm'))?.[1] ?? 0)
  return Math.max(0, usage - inactive)
}

function read(name: string) {
  try {
    return readFileSync(`${cgroup!.dir}/${name}`, 'utf8').trim()
  } catch {
    return null
  }
}

// This process's own cgroup: "/" inside a container, a scope or service outside one. Without a cgroup namespace the
// path names the host's hierarchy, so the container's mount at /sys/fs/cgroup is tried as well.
function cgroupDir() {
  let own: string | null = null
  try {
    own =
      readFileSync('/proc/self/cgroup', 'utf8')
        .match(/^0::(\/.*)$/m)?.[1]
        ?.replace(/\/$/, '') ?? null
  } catch {
    return null
  }
  const candidates = [
    ...(own !== null ? [{ v2: true, dir: `/sys/fs/cgroup${own}` }] : []),
    { v2: true, dir: '/sys/fs/cgroup' },
    { v2: false, dir: '/sys/fs/cgroup/memory' },
  ]
  return (
    candidates.find(({ v2, dir }) => existsSync(`${dir}/${v2 ? 'memory.current' : 'memory.usage_in_bytes'}`)) ?? null
  )
}
