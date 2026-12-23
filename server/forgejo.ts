import {
  FULL_SHA,
  REF,
  SHA,
  blobEntry,
  cached,
  encodePath,
  parseJson,
  request,
  type CommitEntry,
  type RepoFiles,
  type Snapshot,
} from './http.ts'
import { COMPARE_FILE_LIMIT, compareFile, parseDiff, type ChangedFile } from './diff.ts'

const NAME = /^(?!\.\.?$)[A-Za-z0-9_.-]+$/
const TREE_PAGE = 1000
const TREE_PAGES = 20
const COMMIT_PAGE = 50
const COMMIT_PAGES = 2
const DIFF_BYTES = 16 * 1024 * 1024

const MINUTE = 60 * 1000
const REPO_TTL = 60 * MINUTE
const HEAD_TTL = MINUTE
const SNAPSHOT_TTL = 24 * 60 * MINUTE

// Forgejo and Gitea hosts FART opens, with the environment variable that holds an optional API token.
export const FORGEJO_HOSTS: Record<string, { site: string; token: string }> = {
  'codeberg.org': { site: 'Codeberg', token: 'CODEBERG_TOKEN' },
}

export function validForgejoPath(path: string[]) {
  return path.length === 2 && path.every((part) => NAME.test(part) && part !== '-')
}

export class ForgejoRepo implements RepoFiles {
  readonly site: string
  readonly repo: string
  readonly #origin: string
  readonly #api: string
  readonly #token: string | undefined

  constructor(host: string, path: string[]) {
    this.site = FORGEJO_HOSTS[host].site
    this.#token = process.env[FORGEJO_HOSTS[host].token]
    this.#origin = `https://${host}/${path.join('/')}`
    this.#api = `https://${host}/api/v1/repos/${path.join('/')}`
    this.repo = `${host}/${path.join('/')}`
  }

  async isPublic() {
    const metadata = await this.#metadata()
    return metadata ? metadata.public : null
  }

  async snapshot(ref?: string): Promise<Snapshot | null> {
    const head = ref ? await this.#resolve(ref) : await this.#headSha()
    if (!head) return null
    return this.#cached(['snapshot', head], SNAPSHOT_TTL, async () => {
      const files: Snapshot['files'] = []
      let seen = 0
      let more = true
      for (let page = 1; more && page <= TREE_PAGES; page++) {
        const tree = await this.#get<{ tree?: ForgejoTreeEntry[] | null; total_count?: number }>(
          `/git/trees/${encodeURIComponent(head)}?recursive=true&per_page=${TREE_PAGE}&page=${page}`,
          64,
        )
        if (!tree || typeof tree !== 'object') return null
        const entries = tree.tree ?? []
        for (const entry of entries) {
          if (entry.type === 'blob') files.push(blobEntry(entry.path, Number(entry.size) || 0, entry.sha))
          else if (entry.type === 'commit') files.push({ path: entry.path, size: 0, submodule: true })
        }
        seen += entries.length
        more = entries.length === TREE_PAGE && seen < (Number(tree.total_count) || 0)
      }
      const metadata = await this.#metadata()
      return { repo: metadata?.name ?? this.repo, branch: metadata?.branch ?? null, sha: head, truncated: more, files }
    })
  }

  async commits() {
    const head = await this.#headSha()
    if (!head) return null
    return this.#cached(['commits', head], SNAPSHOT_TTL, async () => {
      const commits: CommitEntry[] = []
      let more = true
      for (let page = 1; more && page <= COMMIT_PAGES; page++) {
        const query = `sha=${encodeURIComponent(head)}&limit=${COMMIT_PAGE}&page=${page}&stat=false&verification=false&files=false`
        const response = await request(`${this.#api}/commits?${query}`, this.#options())
        const batch = parseJson<ForgejoCommit[]>(response?.text)
        if (!response || !Array.isArray(batch)) return null
        commits.push(...batch.map(commitEntry))
        more = response.headers.get('x-hasmore') === 'true'
      }
      return { commits, complete: !more }
    })
  }

  async commitDates(dir: string) {
    const snapshot = await this.snapshot()
    if (!snapshot || (dir && !snapshot.files.some((f) => f.path.startsWith(`${dir}/`)))) return null
    return this.#cached(['dates', snapshot.sha, dir], SNAPSHOT_TTL, async () => {
      const entries = await this.#get<{ name: string; last_commit_when?: string }[]>(
        `/contents${dir ? `/${encodePath(dir)}` : ''}?ref=${encodeURIComponent(snapshot.sha)}`,
        8,
      )
      if (!Array.isArray(entries)) return null
      return Object.fromEntries(entries.flatMap((e) => (e.last_commit_when ? [[e.name, e.last_commit_when]] : [])))
    })
  }

  async compare(base: string, head: string) {
    if (!SHA.test(base) || !SHA.test(head)) return null
    return this.#cached(['compare', base, head], SNAPSHOT_TTL, async () => {
      const range = `${encodeURIComponent(base)}...${encodeURIComponent(head)}`
      const data = await this.#get<{ total_commits?: number; files?: { filename: string; status: string }[] }>(
        `/compare/${range}`,
        16,
      )
      if (!data || typeof data !== 'object') return null
      const diff = await request(`${this.#origin}/compare/${range}.diff`, this.#options(DIFF_BYTES))
      const files: ChangedFile[] = diff
        ? parseDiff(diff.text)
        : (data.files ?? []).map((file) => ({
            filename: file.filename,
            status: file.status === 'deleted' ? 'removed' : file.status,
            additions: 0,
            deletions: 0,
          }))
      return {
        total_commits: Number(data.total_commits) || 0,
        truncated: files.length > COMPARE_FILE_LIMIT,
        files: files.slice(0, COMPARE_FILE_LIMIT).map(compareFile),
      }
    })
  }

  async attachmentUrl() {
    return null
  }

  rawUrl(sha: string, path: string) {
    return `${this.#api}/raw/${encodeURIComponent(sha)}/${encodePath(path)}`
  }

  mediaUrl(sha: string, path: string) {
    return `${this.#api}/media/${encodeURIComponent(sha)}/${encodePath(path)}`
  }

  async #metadata() {
    return this.#cached(['metadata'], REPO_TTL, async () => {
      const data = await this.#get<{
        default_branch?: string
        private?: boolean
        internal?: boolean
        full_name?: string
      }>('')
      if (!data || typeof data !== 'object') return null
      return {
        branch: data.default_branch ?? null,
        public: data.private === false && data.internal !== true,
        name: data.full_name ? `${this.repo.split('/')[0]}/${data.full_name}` : null,
      }
    })
  }

  async #resolve(ref: string) {
    if (FULL_SHA.test(ref)) return ref.toLowerCase()
    if (!REF.test(ref)) return null
    return this.#cached(['ref', ref], SHA.test(ref) ? SNAPSHOT_TTL : HEAD_TTL, async () => {
      const data = await this.#get<{ sha?: string }[]>(
        `/commits?sha=${encodeURIComponent(ref)}&limit=1&stat=false&verification=false&files=false`,
      )
      return Array.isArray(data) ? (data[0]?.sha ?? null) : null
    })
  }

  async #headSha() {
    const branch = (await this.#metadata())?.branch
    if (!branch) return null
    return this.#cached(['head', branch], HEAD_TTL, async () => {
      const data = await this.#get<{ commit?: { id?: string } }>(`/branches/${encodePath(branch)}`)
      return data?.commit?.id ?? null
    })
  }

  async #get<T>(path: string, megabytes = 1): Promise<T | null> {
    return parseJson<T>((await request(`${this.#api}${path}`, this.#options(megabytes * 1024 * 1024)))?.text)
  }

  #options(limit?: number) {
    return {
      event: 'forgejo_api_error',
      headers: { Accept: 'application/json', ...(this.#token ? { Authorization: `token ${this.#token}` } : {}) },
      limit,
    }
  }

  #cached<T>(key: string[], ttl: number, load: () => Promise<T | null>) {
    return cached(this.repo, key, ttl, load)
  }
}

interface ForgejoTreeEntry {
  sha?: string
  path: string
  type: string
  size?: number
}

interface ForgejoCommit {
  sha: string
  author?: { login?: string } | null
  commit?: { message?: string; author?: { name?: string; date?: string }; committer?: { date?: string } }
}

function commitEntry(commit: ForgejoCommit): CommitEntry {
  return {
    sha: commit.sha,
    message: (commit.commit?.message ?? '').split('\n')[0].trim(),
    author: commit.commit?.author?.name ?? commit.author?.login ?? null,
    date: commit.commit?.committer?.date ?? commit.commit?.author?.date ?? null,
  }
}
