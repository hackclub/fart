import { Cache } from './cache.ts'

const MAX_BODY_BYTES = 1024 * 1024
const TIMEOUT_MS = 15_000

export const USER_AGENT = 'fart.hackclub.com'
export const SHA = /^[0-9a-f]{7,40}$/i
export const FULL_SHA = /^[0-9a-f]{40}$/i
export const REF = /^(?!.*\.\.)(?!\/)[A-Za-z0-9._\/-]{1,200}$/
export const cache = new Cache(Number(process.env.CACHE_MB ?? 256) * 1024 * 1024)

export interface Snapshot {
  repo: string
  branch: string | null
  sha: string
  truncated: boolean
  files: { path: string; size: number; submodule?: boolean }[]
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
  compare(base: string, head: string): Promise<unknown>
  attachmentUrl(path: string, id: string): Promise<string | null>
  rawUrl(sha: string, path: string): string
  mediaUrl(sha: string, path: string): string
}

export function encodePath(path: string) {
  return path
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/')
}

export function cached<T>(repo: string, key: string[], ttl: number, load: () => Promise<T | null>) {
  return cache.fetch<T>(JSON.stringify(['repo', repo, ...key]), ttl, load)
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
