import type { CommitData, CompareData, ConvertOptions, FileSource, KiCadReport, ShipMark, SnapshotData } from '../types'
import { repoSource } from './source'

const SNAPSHOT_TTL_MS = 60 * 1000

export interface RepoEndpoints {
  files: string
  commits: string
  dates: string
  compare: string
  convert: string
  converted: string
  check: string
  attachment: string
}

export function repoEndpoints(repo: string): RepoEndpoints {
  const files = `/api/repos/${repo.split('/').map(encodeURIComponent).join('/')}`
  return endpointsAt(files, repo.split('/')[0].includes('.') ? `${files}/-` : files)
}

function endpointsAt(files: string, base: string): RepoEndpoints {
  return {
    files,
    commits: `${base}/commits`,
    dates: `${base}/dates`,
    compare: `${base}/compare`,
    convert: `${base}/convert`,
    converted: `${base}/converted`,
    check: `${base}/check`,
    attachment: `${base}/attachment`,
  }
}

export interface LoadedRepo {
  snapshot: SnapshotData
  source: FileSource
}

const repos = new Map<string, { at: number; promise: Promise<LoadedRepo> }>()

export function loadRepo(endpoints: RepoEndpoints): Promise<LoadedRepo> {
  const hit = repos.get(endpoints.files)
  if (hit && Date.now() - hit.at < SNAPSHOT_TTL_MS) return hit.promise
  const promise = loadSnapshot(endpoints.files).then((snapshot) => ({
    snapshot,
    source: snapshotSource(endpoints, snapshot),
  }))
  repos.set(endpoints.files, { at: Date.now(), promise })
  promise.catch(() => repos.delete(endpoints.files))
  return promise
}

// The page may come with the listing of the repository it was opened on, or have asked for it already; either is used once.
async function loadSnapshot(url: string) {
  const page = window as { fartListing?: { url: string; response: Promise<Response> } }
  const early = page.fartListing
  delete page.fartListing
  return (
    (await inlineSnapshot(url)) ??
    getJson<SnapshotData>(url, undefined, early?.url === url ? early.response : undefined)
  )
}

async function inlineSnapshot(url: string) {
  if (!('listing' in document.documentElement.dataset)) return null
  delete document.documentElement.dataset.listing
  if (document.readyState === 'loading')
    await new Promise((resolve) => document.addEventListener('DOMContentLoaded', resolve, { once: true }))
  const snapshot = parseSnapshot(document.getElementById('listing')?.textContent)
  return snapshot && repoEndpoints(snapshot.repo).files.toLowerCase() === url.toLowerCase() ? snapshot : null
}

function parseSnapshot(text: string | null | undefined) {
  try {
    return text ? (JSON.parse(text) as SnapshotData) : null
  } catch {
    return null
  }
}

export function snapshotSource(endpoints: RepoEndpoints, snapshot: SnapshotData): FileSource {
  return {
    ...repoSource(snapshot),
    convert: (path, options) => convertOnServer(endpoints, snapshot.sha, path, options),
    check: (path, options) => checkOnServer(endpoints, snapshot.sha, path, options),
    attachmentUrl: (path, id) => `${endpoints.attachment}?${new URLSearchParams({ path, id })}`,
  }
}

export function loadCommits(endpoints: RepoEndpoints, signal?: AbortSignal) {
  return getJson<{ commits: CommitData[]; complete: boolean; ships: ShipMark[] }>(endpoints.commits, signal)
}

export async function loadDates(endpoints: RepoEndpoints, dir: string, signal?: AbortSignal) {
  const { dates } = await getJson<{ dates: Record<string, string> }>(
    `${endpoints.dates}?${new URLSearchParams({ dir })}`,
    signal,
  )
  return new Map(Object.entries(dates))
}

export function loadCompare(endpoints: RepoEndpoints, base: string, head: string, signal?: AbortSignal) {
  const query = new URLSearchParams({ base, head })
  return getJson<CompareData>(`${endpoints.compare}?${query}`, signal)
}

interface Conversion {
  state: 'queued' | 'working' | 'done' | 'failed'
  message?: string
  error?: string
  report?: KiCadReport
}

const CONVERT_POLL_MS = 2000
const CONVERT_LIMIT_MS = 20 * 60 * 1000

async function convertOnServer(endpoints: RepoEndpoints, sha: string, path: string, options: ConvertOptions = {}) {
  const query = new URLSearchParams({ sha, path })
  const started = Date.now()
  for (;;) {
    const response = await fetch(`${endpoints.convert}?${query}`, {
      method: 'POST',
      headers: { Accept: 'application/json' },
      credentials: 'same-origin',
      signal: options.signal,
    })
    const status = (await response.json().catch(() => null)) as (Conversion & { error?: string }) | null
    if (!response.ok || !status) throw new Error(status?.error ?? `The server answered ${response.status}.`)
    if (status.state === 'failed') throw new Error(status.error ?? 'The server could not convert this model.')
    if (status.state === 'done') break
    options.onStatus?.(status.message ?? 'Converting on the server')
    if (Date.now() - started > CONVERT_LIMIT_MS) throw new Error('The server is taking too long to convert this model.')
    await wait(CONVERT_POLL_MS, options.signal)
  }
  options.onStatus?.('Downloading the converted model')
  const response = await fetch(`${endpoints.converted}?${query}`, {
    credentials: 'same-origin',
    signal: options.signal,
  })
  if (!response.ok) throw new Error(`The server answered ${response.status}.`)
  return response.arrayBuffer()
}

const CHECK_LIMIT_MS = 10 * 60 * 1000

async function checkOnServer(endpoints: RepoEndpoints, sha: string, path: string, options: ConvertOptions = {}) {
  const query = new URLSearchParams({ sha, path })
  const started = Date.now()
  for (;;) {
    const response = await fetch(`${endpoints.check}?${query}`, {
      method: 'POST',
      headers: { Accept: 'application/json' },
      credentials: 'same-origin',
      signal: options.signal,
    })
    const status = (await response.json().catch(() => null)) as Conversion | null
    if (!response.ok || !status) throw new Error(status?.error ?? `The server answered ${response.status}.`)
    if (status.state === 'failed') throw new Error(status.error ?? 'The server could not check this design.')
    if (status.state === 'done' && status.report) return status.report
    options.onStatus?.(status.message ?? 'Checking on the server')
    if (Date.now() - started > CHECK_LIMIT_MS) throw new Error('The server is taking too long to check this design.')
    await wait(CONVERT_POLL_MS, options.signal)
  }
}

function wait(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => (clearTimeout(timer), reject(signal.reason)), { once: true })
  })
}

async function getJson<T>(url: string, signal?: AbortSignal, early?: Promise<Response>): Promise<T> {
  const response =
    (await early?.catch(() => null)) ??
    (await fetch(url, { headers: { Accept: 'application/json' }, credentials: 'same-origin', signal }))
  const body = await response.json().catch(() => null)
  if (!response.ok) throw new Error(body?.error ?? `The server answered ${response.status}.`)
  return body as T
}
