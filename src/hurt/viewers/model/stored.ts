import type { FileSource, HurtFile } from '../../types'
import type { ModelData } from './analyze'
import { unpackModel } from './pack'

type Progress = (fraction: number | null, message?: string) => void

const SMALL_BYTES = 1e6
const ASK_SERVER_FIRST = 8e6
const WORTH_STORING_MS = 3000
const FEW_CORES = 4
const LITTLE_MEMORY_GB = 4

// The server's own agent page reads on the server's cores either way, and natively is twice as fast.
const onServer = location.pathname === '/agent.html'

function weakDevice() {
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8
  return navigator.hardwareConcurrency <= FEW_CORES || memory <= LITTLE_MEMORY_GB
}

export async function fetchStored(url: string, signal?: AbortSignal, onHit?: () => void): Promise<ModelData | null> {
  const response = await fetch(url, { credentials: 'same-origin', signal }).catch(() => null)
  signal?.throwIfAborted()
  if (!response?.ok || response.headers.get('Content-Type') !== 'application/octet-stream') return null
  onHit?.()
  return unpackModel(await response.arrayBuffer())
}

// Has the server read the file now and fetches the result, or null when the server can't take it.
export async function readOnServer(source: FileSource, file: HurtFile, signal: AbortSignal, notify: Progress) {
  if (!source.prepare || !source.stored?.(file.path)) return null
  const url = await source.prepare(file.path, { urgent: true, signal, onStatus: (message) => notify(null, message) })
  return url ? fetchStored(url, signal, () => notify(null, 'Downloading the model')) : null
}

// Reads a file here while asking whether the server has already read it for somebody else, and takes whichever is
// first. A file that was slow to read here is left for the server to read when it has nothing else to do.
export async function storedOr(
  source: FileSource,
  file: HurtFile,
  signal: AbortSignal,
  notify: Progress,
  keep: (model: ModelData) => Promise<void>,
  read: (signal: AbortSignal, notify: Progress) => Promise<ModelData>,
): Promise<ModelData> {
  const url = source.stored?.(file.path)
  if (!url || file.size < SMALL_BYTES) return read(signal, notify)
  if (file.size > ASK_SERVER_FIRST && (onServer || weakDevice())) {
    const model =
      (await fetchStored(url, signal)) ?? (await readOnServer(source, file, signal, notify).catch(() => null))
    signal.throwIfAborted()
    if (model) return (await keep(model), model)
    return read(signal, notify)
  }
  const reading = new AbortController()
  const asking = new AbortController()
  const stop = () => [reading, asking].forEach((controller) => controller.abort(signal.reason))
  signal.addEventListener('abort', stop, { once: true })
  const started = performance.now()
  let hit = false
  const own = read(reading.signal, notify).then((model) => {
    if (performance.now() - started > WORTH_STORING_MS) void source.prepare?.(file.path).catch(() => undefined)
    return model
  })
  // A stored model is a few MB, so the file's own download makes way for it at once.
  const onHit = () => {
    hit = true
    reading.abort()
    notify(null, 'Downloading')
  }
  const stored = fetchStored(url, asking.signal, onHit).then(async (model) => {
    if (!model) throw new Error('not stored')
    await keep(model)
    return model
  })
  try {
    return await Promise.any([own, stored])
  } catch {
    return await (hit && !signal.aborted ? read(signal, notify) : own)
  } finally {
    signal.removeEventListener('abort', stop)
    stop()
  }
}
