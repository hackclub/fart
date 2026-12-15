import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { repoFrom } from '../../src/repo.ts'
import { USER_AGENT, type RepoFiles, type Snapshot } from '../http.ts'
import { openRepo } from '../repos.ts'
import { AgentError } from './browser.ts'

const LFS_POINTER = 'version https://git-lfs.github.com/spec/'
const MB = 1024 * 1024

export interface Opened {
  files: RepoFiles
  snapshot: Snapshot
}

// Accepts owner/name, a host-prefixed path (gitlab.com/group/project) or a repository URL.
export async function openAt(repoText: unknown, ref: unknown): Promise<Opened> {
  const repo = typeof repoText === 'string' ? repoFrom(repoText) : null
  if (!repo) throw new AgentError('Give repo as owner/name, a GitLab.com or Codeberg path, or a repository URL.')
  const files = openRepo(repo.split('/'))
  if (!files) throw new AgentError(`${repoText} isn't a repository FART can open.`)
  const visible = await files.isPublic()
  if (visible === null) throw new AgentError(`Couldn't read ${repo} from ${files.site}. Check the name.`)
  if (!visible) throw new AgentError(`Only public repositories can be opened; ${repo} is private.`)
  const wanted = typeof ref === 'string' && ref.trim() ? ref.trim() : undefined
  const snapshot = await files.snapshot(wanted)
  if (!snapshot)
    throw new AgentError(
      wanted ? `Couldn't find ${wanted} in ${repo}.` : `Couldn't read the files of ${repo} from ${files.site}.`,
    )
  return { files, snapshot }
}

export function fileAt(opened: Opened, path: unknown) {
  const wanted = typeof path === 'string' ? path.replace(/^\/+/, '') : ''
  const entry = opened.snapshot.files.find((f) => f.path === wanted)
  if (entry) return entry
  const lower = wanted.toLowerCase()
  const near = opened.snapshot.files
    .filter((f) => f.path.toLowerCase().includes(posix.basename(lower)) || f.path.toLowerCase() === lower)
    .slice(0, 8)
    .map((f) => f.path)
  throw new AgentError(
    `${wanted || 'That path'} isn't in ${opened.snapshot.repo} at ${opened.snapshot.sha.slice(0, 7)}.${near.length ? ` Did you mean: ${near.join(', ')}?` : ' Use list_files to find it.'}`,
  )
}

// Reads a file's bytes at the snapshot's commit, following Git LFS pointers.
export async function readBytes(opened: Opened, path: string, limit: number) {
  const { files, snapshot } = opened
  let bytes = await fetchCapped(files.rawUrl(snapshot.sha, path), limit, files.site)
  let lfs = false
  if (bytes.length <= 1024 && bytes.subarray(0, LFS_POINTER.length).toString('utf8') === LFS_POINTER) {
    const text = bytes.toString('utf8')
    const oid = text.match(/^oid sha256:([0-9a-f]{64})$/m)?.[1]
    const size = Number(text.match(/^size (\d+)$/m)?.[1] ?? 0)
    if (size > limit)
      throw new AgentError(
        `${path} is a ${Math.ceil(size / MB)} MB Git LFS file, over the ${limit / MB} MB this tool reads.`,
      )
    bytes = await fetchCapped(files.mediaUrl(snapshot.sha, path), limit, files.site).catch(() => {
      throw new AgentError(
        `${path} is stored in Git LFS and ${files.site} would not hand it over (it may never have been pushed).`,
      )
    })
    if (oid && createHash('sha256').update(bytes).digest('hex') !== oid)
      throw new AgentError(`${files.site} sent a Git LFS file for ${path} that doesn't match its checksum.`)
    lfs = true
  }
  return { bytes, lfs }
}

async function fetchCapped(url: string, limit: number, site: string) {
  const response = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(60_000) })
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw new AgentError(`${site} answered ${response.status} for this file.`)
  }
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of response.body) {
    total += chunk.byteLength
    if (total > limit) {
      await response.body.cancel().catch(() => undefined)
      throw new AgentError(`This file is over the ${Math.round(limit / MB)} MB this tool reads.`)
    }
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

export function looksBinary(bytes: Buffer) {
  const sample = bytes.subarray(0, 8000)
  if (sample.includes(0)) return true
  let odd = 0
  for (const b of sample) if (b < 7 || (b > 13 && b < 32)) odd++
  return sample.length > 0 && odd / sample.length > 0.1
}
