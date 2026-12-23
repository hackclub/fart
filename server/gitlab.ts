import {
  FULL_SHA,
  REF,
  SHA,
  blobEntry,
  cache,
  cached,
  cacheKey,
  datesInBatches,
  parseJson,
  request,
  type CommitEntry,
  type RepoFiles,
  type Snapshot,
} from './http.ts'
import { COMPARE_FILE_LIMIT, compareFile } from './diff.ts'

const HOST = 'gitlab.com'
const ORIGIN = `https://${HOST}`
const API = `${ORIGIN}/api/v4`
const SEGMENT = /^(?!\.\.?$)[A-Za-z0-9_.][A-Za-z0-9_.-]*$/
const MAX_DEPTH = 21
const TREE_PAGE = 100
const TREE_PAGES = 50
const TREE_CONCURRENCY = 6
// GraphQL refuses queries over 200 complexity points, and each path costs about two.
const SIZE_BATCH = 80
const SIZE_CONCURRENCY = 6
const COMMIT_PAGE = 100
// Each path's last commit costs about 17 of the same 200 points.
const DATE_BATCH = 10
const COMPARE_BYTES = 16 * 1024 * 1024

const MINUTE = 60 * 1000
const PROJECT_TTL = 60 * MINUTE
const HEAD_TTL = MINUTE
const SNAPSHOT_TTL = 24 * 60 * MINUTE

const SIZES = `query($project: ID!, $ref: String!, $paths: [String!]!) {
  project(fullPath: $project) { repository { blobs(ref: $ref, paths: $paths) { nodes { path size } } } }
}`

export function validGitLabPath(path: string[]) {
  return path.length >= 2 && path.length <= MAX_DEPTH && path.every((part) => SEGMENT.test(part))
}

export class GitLabRepo implements RepoFiles {
  readonly site = 'GitLab'
  readonly repo: string
  readonly #path: string
  readonly #project: string

  constructor(path: string[]) {
    this.#path = path.join('/')
    this.#project = `${API}/projects/${encodeURIComponent(this.#path)}`
    this.repo = `${HOST}/${this.#path}`
  }

  async isPublic() {
    const metadata = await this.#metadata()
    return metadata ? metadata.public : null
  }

  async snapshot(ref?: string): Promise<Snapshot | null> {
    const head = ref ? await this.#resolve(ref) : await this.#headSha()
    if (!head) return null
    return this.#cached(['snapshot', head], SNAPSHOT_TTL, async () => {
      const tree = await this.#tree(head)
      if (!tree) return null
      const blobs = tree.entries.filter((entry) => entry.type === 'blob').map((entry) => entry.path)
      const sizes = await this.#sizes(head, blobs)
      if (!sizes) return null
      return {
        repo: `${HOST}/${(await this.#metadata())?.path ?? this.#path}`,
        branch: (await this.#metadata())?.branch ?? null,
        sha: head,
        truncated: tree.truncated,
        files: tree.entries.flatMap((entry) => {
          if (entry.type === 'blob') return [blobEntry(entry, sizes.get(entry.path), entry.id)]
          if (entry.type === 'commit') return [{ path: entry.path, size: 0, submodule: true }]
          return []
        }),
      }
    })
  }

  async commits() {
    const head = await this.#headSha()
    if (!head) return null
    return this.#cached(['commits', head], SNAPSHOT_TTL, async () => {
      const batch = await apiGet<GitLabCommit[]>(
        `${this.#project}/repository/commits?ref_name=${encodeURIComponent(head)}&per_page=${COMMIT_PAGE}`,
      )
      if (!Array.isArray(batch)) return null
      return {
        commits: batch.map(
          (commit): CommitEntry => ({
            sha: commit.id,
            message: (commit.title ?? '').trim(),
            author: commit.author_name ?? null,
            date: commit.committed_date ?? commit.authored_date ?? null,
          }),
        ),
        complete: batch.length < COMMIT_PAGE,
      }
    })
  }

  async commitDates(dir: string) {
    const snapshot = await this.snapshot()
    if (!snapshot) return null
    return datesInBatches(snapshot, dir, DATE_BATCH, (paths) =>
      this.#cached(['dates', snapshot.sha, ...paths], SNAPSHOT_TTL, async () => {
        const query = `query($project: ID!, $ref: String!, ${paths.map((_, i) => `$p${i}: String!`).join(', ')}) {
          project(fullPath: $project) { repository {
            ${paths.map((_, i) => `p${i}: tree(ref: $ref, path: $p${i}) { lastCommit { committedDate } }`).join('\n')}
          } }
        }`
        const variables = {
          project: this.#path,
          ref: snapshot.sha,
          ...Object.fromEntries(paths.map((p, i) => [`p${i}`, p])),
        }
        const response = await request(`${ORIGIN}/api/graphql`, {
          event: 'gitlab_api_error',
          headers: { ...headers(), 'Content-Type': 'application/json' },
          body: JSON.stringify({ query, variables }),
        })
        const found = parseJson<GitLabDates>(response?.text)?.data?.project?.repository
        return found ? paths.map((_, i) => found[`p${i}`]?.lastCommit?.committedDate ?? null) : null
      }),
    )
  }

  async compare(base: string, head: string) {
    if (!SHA.test(base) || !SHA.test(head)) return null
    return this.#cached(['compare', base, head], SNAPSHOT_TTL, async () => {
      const query = new URLSearchParams({ from: base, to: head, straight: 'false' })
      const data = await apiGet<{ commits?: unknown[]; diffs?: GitLabDiff[]; compare_timeout?: boolean }>(
        `${this.#project}/repository/compare?${query}`,
        COMPARE_BYTES,
      )
      if (!data || typeof data !== 'object') return null
      const diffs = Array.isArray(data.diffs) ? data.diffs : []
      return {
        total_commits: Array.isArray(data.commits) ? data.commits.length : 0,
        truncated: diffs.length > COMPARE_FILE_LIMIT || data.compare_timeout === true,
        files: diffs.slice(0, COMPARE_FILE_LIMIT).map((diff) =>
          compareFile({
            filename: diff.new_path,
            previous_filename: diff.renamed_file ? diff.old_path : null,
            status: diff.new_file
              ? 'added'
              : diff.deleted_file
                ? 'removed'
                : diff.renamed_file
                  ? 'renamed'
                  : 'modified',
            patch: diff.diff || null,
          }),
        ),
      }
    })
  }

  async attachmentUrl() {
    return null
  }

  rawUrl(sha: string, path: string) {
    return `${this.#project}/repository/files/${encodeURIComponent(path)}/raw?ref=${encodeURIComponent(sha)}`
  }

  mediaUrl(sha: string, path: string) {
    return `${this.rawUrl(sha, path)}&lfs=true`
  }

  // GitLab counts the pages of all but the largest trees, so those load side by side; the rest follow the links.
  async #tree(head: string) {
    const pages: GitLabTreeEntry[][] = []
    const load = async (page: number) => {
      const url = `${this.#project}/repository/tree?recursive=true&per_page=${TREE_PAGE}&page=${page}&ref=${encodeURIComponent(head)}`
      const response = await request(url, { event: 'gitlab_api_error', headers: headers() })
      const batch = parseJson<GitLabTreeEntry[]>(response?.text)
      if (!response || !Array.isArray(batch)) return null
      pages[page - 1] = batch
      return { total: Number(response.headers.get('x-total-pages')) || 0, more: !!response.headers.get('x-next-page') }
    }
    const first = await load(1)
    if (!first) return null
    const last = Math.min(first.total, TREE_PAGES)
    let next = 2
    let failed = false
    const worker = async () => {
      while (!failed && next <= last) if (!(await load(next++))) failed = true
    }
    await Promise.all(Array.from({ length: TREE_CONCURRENCY }, worker))
    let more = first.total ? first.total > TREE_PAGES : first.more
    while (!first.total && more && !failed && next <= TREE_PAGES) {
      const page = await load(next++)
      if (page) more = page.more
      else failed = true
    }
    return failed ? null : { entries: pages.flat(), truncated: more }
  }

  async #sizes(head: string, paths: string[]) {
    const sizes = new Map<string, number>()
    const batches: string[][] = []
    for (let i = 0; i < paths.length; i += SIZE_BATCH) batches.push(paths.slice(i, i + SIZE_BATCH))
    let next = 0
    let failed = false
    const worker = async () => {
      while (!failed && next < batches.length) {
        const batch = batches[next++]
        const response = await request(`${ORIGIN}/api/graphql`, {
          event: 'gitlab_api_error',
          headers: { ...headers(), 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: SIZES, variables: { project: this.#path, ref: head, paths: batch } }),
        })
        const nodes = parseJson<GitLabSizes>(response?.text)?.data?.project?.repository?.blobs?.nodes
        if (!Array.isArray(nodes)) failed = true
        else for (const node of nodes) sizes.set(node.path, Number(node.size) || 0)
      }
    }
    await Promise.all(Array.from({ length: SIZE_CONCURRENCY }, worker))
    return failed ? null : sizes
  }

  async #metadata() {
    return this.#cached(['metadata'], PROJECT_TTL, async () => {
      const data = await apiGet<{ default_branch?: string; visibility?: string; path_with_namespace?: string }>(
        this.#project,
      )
      return data && typeof data === 'object'
        ? {
            branch: data.default_branch ?? null,
            public: data.visibility === 'public',
            path: data.path_with_namespace ?? null,
          }
        : null
    })
  }

  async #resolve(ref: string) {
    if (FULL_SHA.test(ref)) return ref.toLowerCase()
    if (!REF.test(ref)) return null
    return this.#cached(['ref', ref], SHA.test(ref) ? SNAPSHOT_TTL : HEAD_TTL, async () => {
      const data = await apiGet<{ id?: string }>(`${this.#project}/repository/commits/${encodeURIComponent(ref)}`)
      return data?.id ?? null
    })
  }

  #latest() {
    return this.#cached(['latest'], 0, async () => {
      const commits = await apiGet<GitLabCommit[]>(`${this.#project}/repository/commits?per_page=1`)
      return (Array.isArray(commits) && commits[0]?.id) || null
    })
  }

  async #headSha() {
    const early = cache.get(cacheKey(this.repo, ['metadata'])) === undefined ? this.#latest() : null
    const branch = (await this.#metadata())?.branch
    if (!branch) return null
    return this.#cached(['head', branch], HEAD_TTL, async () => {
      const latest = await early
      if (latest) return latest
      const data = await apiGet<{ commit?: { id?: string } }>(
        `${this.#project}/repository/branches/${encodeURIComponent(branch)}`,
      )
      return data?.commit?.id ?? null
    })
  }

  #cached<T>(key: string[], ttl: number, load: () => Promise<T | null>) {
    return cached(this.repo, key, ttl, load)
  }
}

interface GitLabTreeEntry {
  id?: string
  path: string
  type: string
  mode?: string
}

interface GitLabDates {
  data?: {
    project?: { repository?: Record<string, { lastCommit?: { committedDate?: string } | null } | null> | null } | null
  }
}

interface GitLabCommit {
  id: string
  title?: string
  author_name?: string
  committed_date?: string
  authored_date?: string
}

interface GitLabDiff {
  old_path: string
  new_path: string
  new_file?: boolean
  renamed_file?: boolean
  deleted_file?: boolean
  diff?: string
}

interface GitLabSizes {
  data?: { project?: { repository?: { blobs?: { nodes?: { path: string; size: string | number }[] } } } }
}

function headers(): Record<string, string> {
  const token = process.env.GITLAB_TOKEN
  return { Accept: 'application/json', ...(token ? { 'PRIVATE-TOKEN': token } : {}) }
}

async function apiGet<T>(url: string, limit?: number): Promise<T | null> {
  return parseJson<T>((await request(url, { event: 'gitlab_api_error', headers: headers(), limit }))?.text)
}
