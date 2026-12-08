import { GitHubRepo, validRepo } from './github.ts'
import { GitLabRepo, validGitLabPath } from './gitlab.ts'
import { FORGEJO_HOSTS, ForgejoRepo, validForgejoPath } from './forgejo.ts'
import type { RepoFiles } from './http.ts'

// A GitHub repository is `owner/name`; any other host leads with its domain, as in `gitlab.com/group/project`.
export function openRepo(segments: string[]): RepoFiles | null {
  const [host, ...path] = segments
  if (host === 'gitlab.com') return validGitLabPath(path) ? new GitLabRepo(path) : null
  if (Object.hasOwn(FORGEJO_HOSTS, host)) return validForgejoPath(path) ? new ForgejoRepo(host, path) : null
  const repo = segments.join('/')
  return validRepo(repo) ? new GitHubRepo(repo) : null
}
