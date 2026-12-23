import type { Server } from 'node:http'
import { Cache } from './cache.ts'

const MAX_BODY_BYTES = 1024 * 1024
const TIMEOUT_MS = 15_000
// Orchard kills a pod 30 s after SIGTERM; requests in flight get most of that and cleanup the rest.
const SHUTDOWN_MS = Number(process.env.SHUTDOWN_SECONDS ?? 24) * 1000

export const USER_AGENT = 'fart.hackclub.com'
export const SHA = /^[0-9a-f]{7,40}$/i
export const FULL_SHA = /^[0-9a-f]{40}$/i
export const REF = /^(?!.*\.\.)(?!\/)[A-Za-z0-9._\/-]{1,200}$/
export const cache = new Cache(Number(process.env.CACHE_MB ?? 256) * 1024 * 1024)

export function shutdownDeadline() {
  return new Promise<void>((resolve) => setTimeout(resolve, SHUTDOWN_MS).unref())
}

// Stops accepting connections and waits for requests in flight, dropping whatever is left at the deadline.
export async function closeServer(server: Server, deadline: Promise<void>) {
  const closed = new Promise<void>((resolve) => server.close(() => resolve()))
  server.closeIdleConnections()
  await Promise.race([closed, deadline])
  server.closeAllConnections()
}

export interface Snapshot {
  repo: string
  branch: string | null
  sha: string
  truncated: boolean
  // `sha` is the file's git blob id, left out for symlinks and submodules.
  files: { path: string; size: number; sha?: string; submodule?: boolean }[]
}

const SYMLINK = '120000'

export function blobEntry(entry: { path: string; mode?: string }, size: unknown, sha: string | undefined) {
  return {
    path: entry.path,
    size: Number(size) || 0,
    ...(sha && FULL_SHA.test(sha) && entry.mode !== SYMLINK ? { sha } : {}),
  }
}

export interface CommitEntry {
  sha: string
  message: string
  author: string | null
  date: string | null
}

export interface RepoFiles {
  readonly repo: string
  readonly site: string
  isPublic(): Promise<boolean | null>
  // `ref` is a commit SHA, branch or tag; without it the default branch's latest commit.
  snapshot(ref?: string): Promise<Snapshot | null>
  commits(): Promise<{ commits: CommitEntry[]; complete: boolean } | null>
  // When each file and folder directly inside `dir` last changed, by name; null when the host can't say.
  commitDates(dir: string): Promise<Record<string, string> | null>
  compare(base: string, head: string): Promise<unknown>
  attachmentUrl(path: string, id: string): Promise<string | null>
  rawUrl(sha: string, path: string): string
  mediaUrl(sha: string, path: string): string
}

const DATED_ENTRIES = 400
const DATE_CONCURRENCY = 4

// Looks up the last commit date of everything directly inside `dir`, a batch of paths per request.
export async function datesInBatches(
  snapshot: Snapshot,
  dir: string,
  size: number,
  load: (paths: string[]) => Promise<(string | null)[] | null>,
) {
  const prefix = dir ? `${dir}/` : ''
  const names = new Set<string>()
  for (const { path } of snapshot.files)
    if (path.startsWith(prefix)) names.add(path.slice(prefix.length).split('/', 1)[0])
  const entries = [...names].slice(0, DATED_ENTRIES)
  const batches: string[][] = []
  for (let i = 0; i < entries.length; i += size) batches.push(entries.slice(i, i + size))
  const dates: [string, string][] = []
  let next = 0
  let answered = batches.length === 0
  const worker = async () => {
    while (next < batches.length) {
      const batch = batches[next++]
      const found = await load(batch.map((name) => prefix + name))
      if (!found) continue
      answered = true
      found.forEach((date, i) => date && dates.push([batch[i], date]))
    }
  }
  await Promise.all(Array.from({ length: DATE_CONCURRENCY }, worker))
  return answered ? Object.fromEntries(dates) : null
}

export function encodePath(path: string) {
  return path
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/')
}

export function cacheKey(repo: string, key: string[]) {
  return JSON.stringify(['repo', repo, ...key])
}

// A `ttl` of 0 only shares the request between callers waiting for it at the same time.
export function cached<T>(repo: string, key: string[], ttl: number, load: () => Promise<T | null>) {
  return cache.fetch<T>(cacheKey(repo, key), ttl, load)
}

export function parseJson<T>(text: string | null | undefined): T | null {
  if (text == null) return null
  try {
    return JSON.parse(text) as T
  } catch {
    return null
  }
}

export async function request(
  url: string,
  options: { event: string; headers?: Record<string, string>; body?: string; limit?: number },
): Promise<{ text: string; headers: Headers } | null> {
  try {
    const response = await fetch(url, {
      method: options.body === undefined ? 'GET' : 'POST',
      headers: { 'User-Agent': USER_AGENT, ...options.headers },
      body: options.body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!response.ok) {
      if (response.status !== 404) log(options.event, { url, status: response.status })
      await response.body?.cancel()
      return null
    }
    return { text: await readCapped(response, options.limit ?? MAX_BODY_BYTES), headers: response.headers }
  } catch (error) {
    log(options.event, { url, error: error instanceof Error ? error.message : String(error) })
    return null
  }
}

async function readCapped(response: Response, limit: number) {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of response.body ?? []) {
    total += chunk.byteLength
    if (total > limit) throw new Error(`Response over ${limit} bytes`)
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8')
}

export function log(event: string, data: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ event, at: new Date().toISOString(), ...data }))
}
