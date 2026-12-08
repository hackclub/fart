const PATCH_LIMIT = 100 * 1024

export const COMPARE_FILE_LIMIT = 300

export interface ChangedFile {
  filename: string
  previous_filename?: string | null
  status: string
  additions?: number
  deletions?: number
  patch?: string | null
}

export function compareFile(file: ChangedFile) {
  const patch = Buffer.from(file.patch ?? '', 'utf8')
  const counted = file.additions === undefined ? countChanges(file.patch ?? '') : null
  return {
    filename: file.filename,
    previous_filename: file.previous_filename ?? null,
    status: file.status,
    additions: Number(counted?.additions ?? file.additions) || 0,
    deletions: Number(counted?.deletions ?? file.deletions) || 0,
    patch: patch.length ? patch.subarray(0, PATCH_LIMIT).toString('utf8').replace(/�+$/, '') : null,
    patch_truncated: patch.length > PATCH_LIMIT,
  }
}

// Counts the lines of a patch that starts at its first hunk, as GitHub and GitLab send them.
function countChanges(patch: string) {
  let additions = 0
  let deletions = 0
  for (const line of patch.split('\n')) {
    if (line.startsWith('+')) additions++
    else if (line.startsWith('-')) deletions++
  }
  return { additions, deletions }
}

// Splits `git diff` output into one patch per file, each starting at its first hunk.
export function parseDiff(text: string): ChangedFile[] {
  const files: ChangedFile[] = []
  let current: ChangedFile | null = null
  let lines: string[] = []
  let inHunk = false
  const finish = () => {
    if (!current) return
    while (lines.length && lines[lines.length - 1] === '') lines.pop()
    current.patch = lines.join('\n')
    files.push(current)
  }
  for (const line of text.split('\n')) {
    const header = /^diff --git "?a\/(.*?)"? "?b\/(.*?)"?$/.exec(line)
    if (header) {
      finish()
      current = { filename: header[2], previous_filename: null, status: 'modified' }
      lines = []
      inHunk = false
      continue
    }
    if (!current) continue
    if (inHunk) {
      lines.push(line)
    } else if (line.startsWith('@@')) {
      inHunk = true
      lines.push(line)
    } else if (line.startsWith('new file mode')) {
      current.status = 'added'
    } else if (line.startsWith('deleted file mode')) {
      current.status = 'removed'
    } else if (line.startsWith('rename from ') || line.startsWith('copy from ')) {
      current.status = line.startsWith('rename') ? 'renamed' : 'copied'
      current.previous_filename = line.slice(line.indexOf(' from ') + 6)
    } else if (line.startsWith('rename to ') || line.startsWith('copy to ')) {
      current.filename = line.slice(line.indexOf(' to ') + 4)
    }
  }
  finish()
  return files
}
