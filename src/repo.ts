const NAME = /^(?!\.\.?$)[A-Za-z0-9._-]+$/
const GITHUB_OWNER = /^[A-Za-z0-9-]+$/
const GITLAB_PART = /^(?!\.\.?$)[A-Za-z0-9_.][A-Za-z0-9_.-]*$/
const GITLAB_DEPTH = 21

// A GitHub repository is `owner/name`; any other host leads with its domain, as in `gitlab.com/group/project`.
export function repoFrom(input: string): string | null {
  const text = input.trim()
  if (!text) return null
  const withHost = /^(https?:\/\/)?[^/]*\./i.test(text) ? text : `github.com/${text}`
  let url: URL
  try {
    url = new URL(/^https?:\/\//i.test(withHost) ? withHost : `https://${withHost}`)
  } catch {
    return null
  }
  if (url.port || url.username || url.password) return null
  return repoAt(url.hostname, url.pathname.split('/').filter(Boolean).map(decode))
}

export function repoFromLocation(location: Pick<Location, 'pathname' | 'search'>): string | null {
  const query = new URLSearchParams(location.search).get('repo')
  if (query) return repoFrom(query)
  const parts = location.pathname.split('/').filter(Boolean).map(decode)
  if (!parts.length) return null
  return parts[0].includes('.') ? repoAt(parts[0], parts.slice(1)) : repoAt('github.com', parts)
}

export function repoPath(repo: string) {
  return `/${repo.split('/').map(encodeURIComponent).join('/')}`
}

function repoAt(domain: string, parts: string[]): string | null {
  const host = domain.toLowerCase().replace(/^www\./, '')
  const strip = (name: string) => name.replace(/\.git$/i, '')
  if (host === 'github.com') {
    const [owner, name] = parts
    if (!owner || !name || !GITHUB_OWNER.test(owner)) return null
    return NAME.test(strip(name)) ? `${owner}/${strip(name)}` : null
  }
  if (host === 'gitlab.com') {
    const dash = parts.indexOf('-')
    const path = dash >= 0 ? parts.slice(0, dash) : [...parts]
    if (path.length) path[path.length - 1] = strip(path[path.length - 1])
    const valid = path.length >= 2 && path.length <= GITLAB_DEPTH && path.every((part) => GITLAB_PART.test(part))
    return valid ? `gitlab.com/${path.join('/')}` : null
  }
  if (host === 'codeberg.org') {
    const [owner, name] = parts
    if (!owner || !name) return null
    return NAME.test(owner) && NAME.test(strip(name)) ? `codeberg.org/${owner}/${strip(name)}` : null
  }
  return null
}

function decode(part: string) {
  try {
    return decodeURIComponent(part)
  } catch {
    return part
  }
}
