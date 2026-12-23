import {
  FULL_SHA,
  REF,
  SHA,
  blobEntry,
  cache,
  cached,
  cacheKey,
  datesInBatches,
  encodePath,
  parseJson,
  request,
  type RepoFiles,
  type Snapshot,
} from './http.ts'
import { COMPARE_FILE_LIMIT, compareFile } from './diff.ts'

const API = 'https://api.github.com'
const REPO = /^[A-Za-z0-9-]+\/(?!\.\.?$)[A-Za-z0-9._-]+$/
const ATTACHMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_BODY_BYTES = 1024 * 1024

const MINUTE = 60 * 1000
const BRANCH_TTL = 60 * MINUTE
const HEAD_TTL = MINUTE
const SNAPSHOT_TTL = 24 * 60 * MINUTE
const RENDERED_TTL = 2 * MINUTE
const COMMIT_PAGE = 100
const DATE_BATCH = 40

export function validRepo(repo: string) {
  return REPO.test(repo)
}

export class GitHubRepo implements RepoFiles {
  readonly site = 'GitHub'
  readonly repo: string

  constructor(repo: string) {
    this.repo = repo
  }

  async isPublic() {
    const metadata = await this.#metadata()
    return metadata ? metadata.private === false : null
  }

  async snapshot(ref?: string): Promise<Snapshot | null> {
    const early = !ref && this.#unknown() ? this.#tree('HEAD') : null
    const head = ref ? await this.#resolve(ref) : await this.#headSha()
    if (!head) return null
    return this.#cached(['snapshot', head], SNAPSHOT_TTL, async () => {
      const latest = await early
      const tree = latest?.sha === head ? latest : await this.#tree(head)
      if (!tree || !Array.isArray(tree.tree)) return null
      return {
        repo: this.repo,
        branch: (await this.#metadata())?.branch ?? null,
        sha: head,
        truncated: tree.truncated === true,
        files: (tree.tree as GitTreeEntry[]).flatMap(fileEntry),
      }
    })
  }

  async commits() {
    const head = await this.#headSha()
    if (!head) return null
    return this.#cached(['commits', head], SNAPSHOT_TTL, async () => {
      const batch = await apiGet<GitCommit[]>(
        `/repos/${this.repo}/commits?sha=${encodeURIComponent(head)}&per_page=${COMMIT_PAGE}&page=1`,
      )
      if (!Array.isArray(batch)) return null
      return { commits: batch.map(commitEntry), complete: batch.length < COMMIT_PAGE }
    })
  }

  // Only GraphQL answers for many paths at once, and GitHub needs a token for that.
  async commitDates(dir: string) {
    const snapshot = process.env.GITHUB_TOKEN ? await this.snapshot() : null
    if (!snapshot) return null
    const [owner, name] = this.repo.split('/')
    return datesInBatches(snapshot, dir, DATE_BATCH, (paths) =>
      this.#cached(['dates', snapshot.sha, ...paths], SNAPSHOT_TTL, async () => {
        const query = `query($owner: String!, $name: String!, $sha: GitObjectID!, ${paths.map((_, i) => `$p${i}: String!`).join(', ')}) {
          repository(owner: $owner, name: $name) { object(oid: $sha) { ... on Commit {
            ${paths.map((_, i) => `p${i}: history(first: 1, path: $p${i}) { nodes { committedDate } }`).join('\n')}
          } } }
        }`
        const variables = { owner, name, sha: snapshot.sha, ...Object.fromEntries(paths.map((p, i) => [`p${i}`, p])) }
        const response = await request(`${API}/graphql`, {
          event: 'github_api_error',
          headers: headers({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ query, variables }),
        })
        const found = parseJson<GitDates>(response?.text)?.data?.repository?.object
        return found ? paths.map((_, i) => found[`p${i}`]?.nodes?.[0]?.committedDate ?? null) : null
      }),
    )
  }

  async compare(base: string, head: string) {
    if (!SHA.test(base) || !SHA.test(head)) return null
    return this.#cached(['compare', base, head], SNAPSHOT_TTL, async () => {
      const data = await apiGet<{ total_commits?: number; files?: GitCompareFile[] }>(
        `/repos/${this.repo}/compare/${encodePath(base)}...${encodePath(head)}`,
      )
      if (!data || typeof data !== 'object') return null
      const files = Array.isArray(data.files) ? data.files : []
      return {
        total_commits: Number(data.total_commits) || 0,
        truncated: files.length >= COMPARE_FILE_LIMIT,
        files: files.map(compareFile),
      }
    })
  }

  async attachmentUrl(path: string, id: string) {
    if (!ATTACHMENT_ID.test(id)) return null
    const data = await this.snapshot()
    if (!data || !data.files.some((f) => f.path === path)) return null
    const html = await this.#cached(['rendered', data.sha, path], RENDERED_TTL, () =>
      getText(`${API}/repos/${this.repo}/contents/${encodePath(path)}?ref=${encodeURIComponent(data.sha)}`, {
        Accept: 'application/vnd.github.html+json',
      }),
    )
    const pattern = new RegExp(
      `https://private-user-images\\.githubusercontent\\.com/\\d+/\\d+-${id}\\.\\w+\\?jwt=[\\w.-]+`,
    )
    return html?.match(pattern)?.[0] ?? null
  }

  rawUrl(sha: string, path: string) {
    return `https://raw.githubusercontent.com/${this.repo}/${sha}/${encodePath(path)}`
  }

  mediaUrl(sha: string, path: string) {
    return `https://media.githubusercontent.com/media/${this.repo}/${sha}/${encodePath(path)}`
  }

  async #metadata() {
    return this.#cached(['metadata'], BRANCH_TTL, async () => {
      const data = await apiGet<{ default_branch?: string; private?: boolean }>(`/repos/${this.repo}`)
      return data && typeof data === 'object'
        ? { branch: data.default_branch ?? null, private: data.private !== false }
        : null
    })
  }

  async #resolve(ref: string) {
    if (FULL_SHA.test(ref)) return ref.toLowerCase()
    if (!REF.test(ref)) return null
    return this.#cached(['ref', ref], SHA.test(ref) ? SNAPSHOT_TTL : HEAD_TTL, async () => {
      const data = await apiGet<{ sha?: string }>(`/repos/${this.repo}/commits/${encodePath(ref)}`)
      return data?.sha ?? null
    })
  }

  // A repository opened for the first time asks for its details, latest commit and files together, not in turn.
  #unknown() {
    return cache.get(cacheKey(this.repo, ['metadata'])) === undefined
  }

  #tree(head: string) {
    return this.#cached(['tree', head], 0, () =>
      apiGet<{ sha?: string; tree?: unknown; truncated?: boolean }>(
        `/repos/${this.repo}/git/trees/${encodePath(head)}?recursive=1`,
      ),
    )
  }

  #latest() {
    return this.#cached(['latest'], 0, async () => {
      const commits = await apiGet<GitCommit[]>(`/repos/${this.repo}/commits?per_page=1`)
      return (Array.isArray(commits) && commits[0]?.sha) || null
    })
  }

  async #headSha() {
    const early = this.#unknown() ? this.#latest() : null
    const branch = (await this.#metadata())?.branch
    if (!branch) return null
    return this.#cached(['head', branch], HEAD_TTL, async () => {
      const latest = await early
      if (latest) return latest
      const data = await apiGet<{ object?: { sha?: string } }>(
        `/repos/${this.repo}/git/ref/heads/${encodePath(branch)}`,
      )
      return data?.object?.sha ?? null
    })
  }

  #cached<T>(key: string[], ttl: number, load: () => Promise<T | null>) {
    return cached(this.repo, key, ttl, load)
  }
}

interface GitTreeEntry {
  path: string
  type: string
  mode?: string
  sha?: string
  size?: number
}

interface GitCommit {
  sha: string
  author?: { login?: string } | null
  commit?: { message?: string; author?: { name?: string; date?: string }; committer?: { date?: string } }
}

interface GitDates {
  data?: { repository?: { object?: Record<string, { nodes?: { committedDate?: string }[] } | null> | null } | null }
}

interface GitCompareFile {
  filename: string
  previous_filename?: string
  status: string
  additions?: number
  deletions?: number
  patch?: string
}

function fileEntry(entry: GitTreeEntry) {
  if (entry.type === 'blob') return [blobEntry(entry, entry.size, entry.sha)]
  if (entry.type === 'commit') return [{ path: entry.path, size: 0, submodule: true }]
  return []
}

function commitEntry(commit: GitCommit) {
  return {
    sha: commit.sha,
    message: (commit.commit?.message ?? '').split('\n')[0].trim(),
    author: commit.commit?.author?.name ?? commit.author?.login ?? null,
    date: commit.commit?.committer?.date ?? commit.commit?.author?.date ?? null,
  }
}

function headers(extra: Record<string, string> = {}) {
  const token = process.env.GITHUB_TOKEN
  return {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...extra,
  }
}

async function apiGet<T>(path: string): Promise<T | null> {
  return parseJson<T>(await getText(`${API}${path}`))
}

async function getText(url: string, extra: Record<string, string> = {}): Promise<string | null> {
  const limit = MAX_BODY_BYTES * (url.includes('/git/trees/') ? 64 : 1)
  return (await request(url, { event: 'github_api_error', headers: headers(extra), limit }))?.text ?? null
}
