// Shared with the server: which models it reads for everyone, and where the app finds them.
// Raise the version whenever a reader change should make models be read again.
export const MODEL_VERSION = 19

const EXTENSIONS = new Set(['step', 'stp', 'iges', 'igs', 'brep', 'brp'])
const BLOB = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const STORED = new RegExp(`^/models/${MODEL_VERSION}/([0-9a-f]+)\\.([a-z]+)\\.bin$`)

export function extensionOf(path: string) {
  return path.slice(path.lastIndexOf('.') + 1).toLowerCase()
}

export function storable(path: string) {
  return EXTENSIONS.has(extensionOf(path))
}

// Named by the file's git blob id, so the same file is read once whatever repository, commit or path it is in.
export function storedPath(blob: string, path: string) {
  return `/models/${MODEL_VERSION}/${blob}.${extensionOf(path)}.bin`
}

export function storedKey(pathname: string) {
  const [, blob, ext] = pathname.match(STORED) ?? []
  return blob && BLOB.test(blob) && EXTENSIONS.has(ext) ? `${blob}.${ext}` : null
}
