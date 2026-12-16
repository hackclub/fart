import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { log, request, type RepoFiles } from './http.ts'

const EXTENSIONS = new Set(['kicad_pcb', 'kicad_sch', 'kicad_pro'])
const MB = 1024 * 1024
const FILE_LIMIT = 64 * MB
const TOTAL_LIMIT = 160 * MB
const MAX_SHEETS = 300
const WORKER_TIMEOUT_MS = 10 * 60 * 1000
const DONE_TTL = 7 * 24 * 60 * 60 * 1000
const FAILED_TTL = 10 * 60 * 1000
const MAX_QUEUE = Number(process.env.CHECK_QUEUE_LIMIT ?? 20)
const STORE_LIMIT = Number(process.env.CHECK_STORE_MB ?? 64) * MB
const WORKER = process.env.KICAD_URL?.replace(/\/+$/, '') || null
const LFS_POINTER = 'version https://git-lfs.github.com/spec/'
const SHEET_FILE = /\(property\s+"Sheet\s?file"\s+"([^"]+)"/g

export interface Status {
  state: 'queued' | 'working' | 'done' | 'failed'
  message?: string
  error?: string
  report?: unknown
  bytes?: number
  expires?: number
}

class Failure extends Error {}

const states = new Map<string, Status>()
const queue: {
  key: string
  files: RepoFiles
  sha: string
  stem: string
  sizes: Map<string, number> | null
  priority: boolean
}[] = []
let running = false
let stopping = false
let stored = 0

export function available() {
  return WORKER !== null
}

export function checkable(path: string) {
  return EXTENSIONS.has(posix.extname(path).slice(1).toLowerCase())
}

export function status(repo: string, sha: string, path: string): Status | null {
  const key = keyFor(repo, sha, path)
  const result = states.get(key)
  if (!result) return null
  if (result.expires !== undefined && result.expires <= Date.now()) {
    forget(key)
    return null
  }
  return result
}

// `sizes` lists the files in the commit when it is known, so missing companions aren't requested at all.
export function start(
  files: RepoFiles,
  sha: string,
  path: string,
  sizes: Map<string, number> | null,
  priority = false,
): Status | { error: string } {
  const current = status(files.repo, sha, path)
  if (current) return publicStatus(current)
  if (!priority && queue.length >= MAX_QUEUE)
    return { error: 'The server is busy checking other designs. Try again in a few minutes.' }
  const key = keyFor(files.repo, sha, path)
  states.set(key, { state: 'queued', message: 'Waiting for the server' })
  const at = priority ? queue.findIndex((job) => !job.priority) : -1
  queue.splice(at < 0 ? queue.length : at, 0, { key, files, sha, stem: stemOf(path), sizes, priority })
  void drain()
  return publicStatus(states.get(key)!)
}

export function publicStatus(result: Status): Status {
  return { state: result.state, message: result.message, error: result.error, report: result.report }
}

async function drain() {
  if (running || stopping) return
  running = true
  try {
    for (let job = queue.shift(); job && !stopping; job = queue.shift()) await run(job)
  } finally {
    running = false
  }
}

// Lets the running check finish and forgets queued ones, so callers polling this server keep waiting and the
// next server checks them.
export async function stop() {
  stopping = true
  for (const job of queue.splice(0)) states.delete(job.key)
  while (running) await new Promise((resolve) => setTimeout(resolve, 100))
}

async function run({ key, files, sha, stem, sizes }: (typeof queue)[number]) {
  const progress = (message: string) => states.set(key, { state: 'working', message })
  try {
    progress('Downloading the design on the server')
    const design = await collect(files, sha, stem, sizes)
    progress('Running KiCad’s checks')
    const report = await check(design)
    const bytes = JSON.stringify(report).length
    states.set(key, { state: 'done', report, bytes, expires: Date.now() + DONE_TTL })
    stored += bytes
    prune(key)
    log('kicad_check_done', { repo: files.repo, stem, bytes })
  } catch (error) {
    const message = error instanceof Failure ? error.message : 'The server could not check this design.'
    if (!(error instanceof Failure))
      log('kicad_check_error', {
        repo: files.repo,
        stem,
        error: error instanceof Error ? error.message : String(error),
      })
    states.set(key, { state: 'failed', error: message, expires: Date.now() + FAILED_TTL })
  }
}

const designs = new Map<string, { at: number; design: Promise<Awaited<ReturnType<typeof collect>>> }>()
const DESIGN_TTL = 10 * 60 * 1000

// Draws a design with the KiCad worker for AI reviewers (see the worker's /render).
export async function draw(files: RepoFiles, sha: string, path: string, output: object) {
  if (!WORKER) throw new Failure("Drawing KiCad designs on the server isn't set up here.")
  const key = JSON.stringify([files.repo, sha, stemOf(path)])
  for (const [k, v] of designs) if (Date.now() - v.at > DESIGN_TTL) designs.delete(k)
  let entry = designs.get(key)
  if (!entry) {
    entry = { at: Date.now(), design: collect(files, sha, stemOf(path), null) }
    designs.set(key, entry)
    entry.design.catch(() => designs.delete(key))
    if (designs.size > 6) designs.delete(designs.keys().next().value!)
  }
  const design = await entry.design
  let response: Response
  try {
    response = await fetch(`${WORKER}/render`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(process.env.KICAD_TOKEN ? { Authorization: `Bearer ${process.env.KICAD_TOKEN}` } : {}),
      },
      body: JSON.stringify({ ...design, output }),
      signal: AbortSignal.timeout(WORKER_TIMEOUT_MS),
    })
  } catch (error) {
    log('kicad_worker_error', { error: error instanceof Error ? error.message : String(error) })
    throw new Failure('The KiCad server is not answering. Try again in a few minutes.')
  }
  const body = (await response.json().catch(() => null)) as {
    error?: string
    kicad?: string | null
    outputs?: { name: string; type: string; data: string }[]
  } | null
  if (!response.ok || !body?.outputs) throw new Failure(body?.error ?? 'The KiCad server could not draw this design.')
  return { kicad: body.kicad ?? null, outputs: body.outputs }
}

async function collect(files: RepoFiles, sha: string, stem: string, sizes: Map<string, number> | null) {
  const texts: Record<string, string> = {}
  let total = 0
  const read = async (path: string) => {
    if (path in texts) return texts[path]
    const size = sizes?.get(path)
    if (sizes && size === undefined) return null
    if (size !== undefined && size > FILE_LIMIT)
      throw new Failure(`${posix.basename(path)} is too large for the server to check.`)
    const text = await download(files, sha, path)
    if (text === null) return null
    total += text.length
    if (total > TOTAL_LIMIT) throw new Failure('This design is too large for the server to check.')
    texts[path] = text
    return text
  }

  const [board, schematic] = await Promise.all([
    read(`${stem}.kicad_pcb`),
    read(`${stem}.kicad_sch`),
    read(`${stem}.kicad_pro`),
    read(`${stem}.kicad_dru`),
  ])
  if (board === null && schematic === null)
    throw new Failure('There is no schematic or board with the same name as this file to check.')

  const dir = posix.dirname(stem)
  const pending = schematic === null ? [] : [schematic]
  const seen = new Set([`${stem}.kicad_sch`])
  while (pending.length > 0) {
    const text = pending.shift()!
    for (const [, sheet] of text.matchAll(SHEET_FILE)) {
      const path = posix.normalize(posix.join(dir, sheet.replaceAll('\\', '/')))
      if (path.startsWith('../') || seen.has(path)) continue
      seen.add(path)
      if (seen.size > MAX_SHEETS) throw new Failure('This schematic has too many sheets for the server to check.')
      const child = await read(path)
      if (child !== null) pending.push(child)
    }
  }

  return {
    files: texts,
    board: board === null ? undefined : `${stem}.kicad_pcb`,
    schematic: schematic === null ? undefined : `${stem}.kicad_sch`,
  }
}

async function download(files: RepoFiles, sha: string, path: string) {
  const raw = await request(files.rawUrl(sha, path), { event: 'kicad_download', limit: FILE_LIMIT })
  if (!raw) return null
  if (!raw.text.startsWith(LFS_POINTER)) return raw.text
  const oid = raw.text.match(/^oid sha256:([0-9a-f]{64})$/m)?.[1]
  const size = Number(raw.text.match(/^size (\d+)$/m)?.[1] ?? 0)
  if (!oid) return null
  if (size > FILE_LIMIT) throw new Failure('A file in this design is too large for the server to check.')
  const media = await request(files.mediaUrl(sha, path), { event: 'kicad_download', limit: FILE_LIMIT })
  if (!media) throw new Failure(`${files.site} would not hand over a Git LFS file in this design.`)
  if (createHash('sha256').update(media.text).digest('hex') !== oid)
    throw new Failure(`${files.site} sent a Git LFS file that does not match its checksum.`)
  return media.text
}

async function check(design: { files: Record<string, string>; board?: string; schematic?: string }) {
  if (!WORKER) throw new Failure("Checking KiCad designs on the server isn't set up here.")
  let response: Response
  try {
    response = await fetch(`${WORKER}/check`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(process.env.KICAD_TOKEN ? { Authorization: `Bearer ${process.env.KICAD_TOKEN}` } : {}),
      },
      body: JSON.stringify(design),
      signal: AbortSignal.timeout(WORKER_TIMEOUT_MS),
    })
  } catch (error) {
    log('kicad_worker_error', { error: error instanceof Error ? error.message : String(error) })
    throw new Failure('The KiCad server is not answering. Try again in a few minutes.')
  }
  const body = (await response.json().catch(() => null)) as { error?: string } | null
  if (!response.ok || !body) {
    log('kicad_worker_error', { status: response.status, error: body?.error })
    throw new Failure(body?.error ?? 'The KiCad server could not check this design.')
  }
  return body
}

// Drops the oldest finished reports once they pass the store's size cap.
function prune(keep: string) {
  for (const [key, result] of states) {
    if (stored <= STORE_LIMIT) break
    if (key !== keep && result.state === 'done') forget(key)
  }
}

function forget(key: string) {
  stored -= states.get(key)?.bytes ?? 0
  states.delete(key)
}

function stemOf(path: string) {
  return path.slice(0, -posix.extname(path).length)
}

function keyFor(repo: string, sha: string, path: string) {
  return JSON.stringify([repo, sha, stemOf(path)])
}
