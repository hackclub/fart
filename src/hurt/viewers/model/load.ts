import type * as THREE from 'three'
import modelWorker from './model.worker.ts?worker&url'
import occtWasm from '../../vendor/occt/occt-import-js.wasm?url'
import type { FileSource, HurtFile } from '../../types'
import { cacheGet, cachePut, sizeOf } from '../../core/cache'
import { CPU_SLOTS, personFirst } from '../../core/slots'
import { contentKey } from '../../core/source'
import { want } from '../../core/turns'
import { WorkerClient } from '../../core/workers'
import { formatBytes } from '../../core/format'
import { importWithThree } from './meshImport'
import type { ModelData, ModelHistory, ModelPartial } from './analyze'
import { mergePartial, type OnPartial } from './partial'
import { THREEMF_UNSUPPORTED } from './threemf'
import { browserLimit, OCCT_LIMIT } from './server'
import { workerCount } from './threads'
import { resolveReference } from '../cadsource/load'

const VERSION = 20
const RESTART_AFTER_BYTES = 20e6
const SPARE_RESTART_AFTER_BYTES = 6e6
const READER_WAIT_MS = 30 * 1000
const SLOW_BYTES = 30e6
const SPEED_KEY = 'hurt:read-speed'
const SERVER_MS_PER_MB = 1000
const SERVER_MS = 5000
const TASKS: Record<string, string> = {
  step: 'occt',
  stp: 'occt',
  iges: 'occt',
  igs: 'occt',
  brep: 'occt',
  brp: 'occt',
  fcstd: 'fcstd',
  fcbak: 'fcstd',
  fcstd1: 'fcstd',
  stl: 'stl',
  '3mf': '3mf',
  blend: 'blend',
  blend1: 'blend',
  f3d: 'fusion',
  f3z: 'fusion',
  x_t: 'parasolid',
  x_b: 'parasolid',
  xmt_txt: 'parasolid',
  xmt_bin: 'parasolid',
  sldprt: 'parasolid',
  sldasm: 'sldasm',
  dwg: 'dwg',
}

const SOLID_TASKS = new Set(['occt', 'fcstd', 'fusion', 'parasolid', 'sldasm'])
const SOLIDWORKS_FILE = /^sld(prt|asm)$/

const lanes = {
  interactive: new WorkerClient(modelWorker, 'model reader'),
  history: new WorkerClient(modelWorker, 'design history builder'),
}

type Lane = 'interactive' | 'background'
type Progress = (fraction: number | null, message?: string) => void

const spares = Array.from({ length: CPU_SLOTS }, () => new WorkerClient(modelWorker, 'background model reader'))
const taken = new Set<WorkerClient>()

const readingAhead = new Map<string, WorkerClient>()
const opened = new Set<string>()

async function withReader<T>(lane: Lane, key: string, run: (client: WorkerClient) => Promise<T>) {
  if (lane === 'interactive') return run(lanes.interactive)
  const client = spares.find((spare) => !taken.has(spare)) ?? spares[0]
  taken.add(client)
  readingAhead.set(key, client)
  try {
    return await run(client)
  } finally {
    taken.delete(client)
    readingAhead.delete(key)
    opened.delete(key)
  }
}

// Opening a file that is already being read ahead moves its download to the front and gives its reader more workers.
function hurry(source: FileSource, file: HurtFile, key: string, signal?: AbortSignal) {
  source.read(file.path, { signal }).catch(() => undefined)
  opened.add(key)
  readingAhead
    .get(key)
    ?.call('grow', { workers: workerCount() })
    .catch(() => undefined)
}

type Job = { promise: Promise<unknown>; controller: AbortController; holders: number; sent: ModelPartial | null }
type Watcher = { progress?: Progress; partial?: OnPartial }

const jobs = new Map<string, Job>()
const needsServer = new Set<string>()
const TOO_BIG = /too (?:large|big) for the (?:in-browser reader|browser)/i
const watchers = new Map<string, Set<Watcher>>()

export function canPrepareModel(file: HurtFile) {
  return file.kind === 'model' && file.ext in TASKS
}

// Loads the STEP reader ahead of the file that needs it. The page asks for the wasm itself, or it would wait for
// the worker's script; the worker then finds it in the browser's cache. Prefetching waits until it is there.
export function warmReader() {
  void fetch(occtWasm, { signal: AbortSignal.timeout(READER_WAIT_MS) })
    .then((response) => response.arrayBuffer())
    .catch(() => undefined)
    .finally(want('reader'))
  lanes.interactive.call('warm', {}).catch(() => undefined)
}

export function needsThree(error: unknown) {
  return error instanceof Error && error.message === THREEMF_UNSUPPORTED
}

// An assembly is drawn from the part files around it, so it is only as unchanged as all of them.
async function modelKey(source: FileSource, file: HurtFile) {
  const parts = file.ext === 'sldasm' ? source.files.filter((f) => f !== file && SOLIDWORKS_FILE.test(f.ext)) : []
  return `model@${VERSION}|${await contentKey(source, [file.path, ...parts.map((f) => f.path)])}`
}

export async function prepareModel(
  source: FileSource,
  file: HurtFile,
  {
    lane = 'interactive',
    signal,
    ...watcher
  }: { lane?: Lane; signal?: AbortSignal; progress?: Progress; partial?: OnPartial } = {},
): Promise<ModelData> {
  const key = await modelKey(source, file)
  const cached = await cacheGet<ModelData>(key)
  if (cached) return cached

  const convert = TASKS[file.ext] === 'occt' ? source.convert : undefined
  const inTurn = <T>(run: () => Promise<T>) => (lane === 'interactive' ? personFirst(run) : run())
  const onServer = () =>
    inTurn(() =>
      shared(`${key}|server`, signal, watcher, (controller, notify, partial) =>
        withReader(lane, `${key}|server`, (client) =>
          convertModel(source, file, key, convert!, client, controller, notify, partial),
        ),
      ),
    )
  const limit = source.prefersServer ? OCCT_LIMIT : browserLimit(file.ext)
  if (convert && (file.size > limit || needsServer.has(key))) return onServer()
  if (lane === 'interactive' && readingAhead.has(key)) hurry(source, file, key, signal)
  try {
    return await inTurn(() =>
      shared(key, signal, watcher, (controller, notify, partial) =>
        withReader(lane, key, (client) => readModel(source, file, key, client, controller, notify, partial)),
      ),
    )
  } catch (error) {
    if (TASKS[file.ext] !== 'occt' || !TOO_BIG.test(error instanceof Error ? error.message : '')) throw error
    needsServer.add(key)
    if (!convert) throw error
    return onServer()
  }
}

async function shared<T>(
  key: string,
  signal: AbortSignal | undefined,
  watcher: Watcher,
  start: (controller: AbortController, notify: Progress, partial: OnPartial) => Promise<T>,
) {
  const set = watchers.get(key) ?? new Set()
  set.add(watcher)
  watchers.set(key, set)
  let job = jobs.get(key)
  if (!job || job.controller.signal.aborted) {
    const controller = new AbortController()
    const notify: Progress = (fraction, message) =>
      watchers.get(key)?.forEach((watch) => watch.progress?.(fraction, message))
    const partial: OnPartial = (next) => {
      created.sent = mergePartial(created.sent ?? {}, next)
      if (jobs.get(key) === created) watchers.get(key)?.forEach((watch) => watch.partial?.(next))
    }
    const created: Job = { promise: Promise.resolve(), controller, holders: 0, sent: null }
    created.promise = start(controller, notify, partial)
    job = created
    jobs.set(key, created)
    void created.promise
      .finally(() => {
        if (jobs.get(key) !== created) return
        jobs.delete(key)
        watchers.delete(key)
      })
      .catch(() => undefined)
  }
  const held = job
  if (held.sent) watcher.partial?.(held.sent)
  held.holders++
  try {
    return (await abortable(held.promise, signal)) as T
  } finally {
    watchers.get(key)?.delete(watcher)
    if (signal?.aborted && --held.holders === 0) held.controller.abort()
  }
}

async function readModel(
  source: FileSource,
  file: HurtFile,
  key: string,
  client: WorkerClient,
  controller: AbortController,
  notify: Progress,
  partial: OnPartial,
) {
  const task = TASKS[file.ext]
  if (task === 'occt' && file.size > browserLimit(file.ext)) throw tooLarge(file.size)
  if (SOLID_TASKS.has(task)) client.call('warm', {}, { signal: controller.signal }).catch(() => undefined)
  const bytes = await source.read(file.path, {
    signal: controller.signal,
    onProgress: (loaded, total) => notify(total ? loaded / total : null, 'Downloading'),
  })
  checkContent(bytes)
  if (task === 'occt' && bytes.byteLength > browserLimit(file.ext)) throw tooLarge(bytes.byteLength)
  const parts =
    task === 'sldasm' ? await assemblyParts(source, file, bytes, client, controller.signal, notify) : undefined
  const slow = task !== 'stl' && bytes.byteLength > SLOW_BYTES
  notify(null, 'Processing')
  let estimate: Estimate | null = null
  let expected = 0
  const finish = () => {
    if (estimate) learnSpeed(estimate.stop() / expected)
    estimate = null
  }
  const model = await client
    .call<ModelData>(
      task,
      {
        bytes,
        parts,
        ext: file.ext,
        name: file.name.slice(0, file.name.length - file.ext.length - 1),
        workers: workerCount(client !== lanes.interactive && !opened.has(key)),
      },
      {
        signal: controller.signal,
        onPartial: partial,
        onProgress: (message, expect) => {
          finish()
          if (!expect)
            return notify(
              null,
              slow ? `${message}. This ${formatBytes(bytes.byteLength)} model can take several minutes.` : message,
            )
          expected = expect
          estimate = estimated(notify, expect * readSpeed())
          estimate.update(message)
        },
      },
    )
    .finally(() => estimate?.stop())
  const keeps = client === lanes.interactive ? RESTART_AFTER_BYTES : SPARE_RESTART_AFTER_BYTES
  if (bytes.byteLength > keeps && !client.busy) client.restart()
  await cachePut(key, model, sizeOf(model))
  return model
}

async function assemblyParts(
  source: FileSource,
  file: HurtFile,
  bytes: ArrayBuffer,
  client: WorkerClient,
  signal: AbortSignal,
  notify: Progress,
) {
  const names = await client.call<string[]>('sldasmFiles', { bytes }, { signal })
  const found = names.flatMap((name) => {
    const part = resolveReference(name, file, source.files)
    return part ? [[name.toLowerCase(), part] as const] : []
  })
  let done = 0
  notify(0, 'Downloading parts')
  const parts = await Promise.all(
    found.map(async ([name, part]) => {
      const data = await source.read(part.path, { signal })
      notify(++done / found.length, 'Downloading parts')
      return [name, data] as const
    }),
  )
  return Object.fromEntries(parts)
}

export async function loadModelHistory(
  source: FileSource,
  file: HurtFile,
  { signal, progress }: { signal?: AbortSignal; progress?: Progress } = {},
): Promise<ModelHistory> {
  const key = `history@${VERSION}|${await contentKey(source, [file.path])}`
  const cached = await cacheGet<ModelHistory>(key)
  if (cached) return cached
  return shared(key, signal, { progress }, async (controller, notify) => {
    const bytes = await source.read(file.path, { signal: controller.signal })
    let estimate: Estimate | null = null
    const history = await lanes.history
      .call<ModelHistory>(
        'fusionHistory',
        { bytes, name: file.name.slice(0, file.name.length - file.ext.length - 1), workers: workerCount() },
        {
          signal: controller.signal,
          onProgress: (message, expect) => {
            estimate?.stop()
            estimate = expect ? estimated(notify, expect * readSpeed()) : null
            if (estimate) estimate.update(message)
            else notify(null, message)
          },
        },
      )
      .finally(() => estimate?.stop())
    await cachePut(key, history, sizeOf(history))
    return history
  })
}

async function convertModel(
  source: FileSource,
  file: HurtFile,
  key: string,
  convert: NonNullable<FileSource['convert']>,
  client: WorkerClient,
  controller: AbortController,
  notify: Progress,
  partial: OnPartial,
) {
  const estimate = estimated(notify, (SERVER_MS_PER_MB * file.size) / 1e6 + SERVER_MS)
  estimate.update('Too big for the browser, so converting it on the server')
  const bytes = await convert(file.path, { signal: controller.signal, onStatus: estimate.update }).finally(
    estimate.stop,
  )
  const imported = await importWithThree(source, { ...file, ext: 'glb' }, bytes, {
    signal: controller.signal,
    progress: notify,
  })
  const model = await client.call<ModelData>(
    'analyze',
    {
      parts: imported.parts,
      root: imported.root,
      meta: {
        unit: 'mm',
        upAxis: 'y',
        warnings: ['Converted on the server, because it is too big for the in-browser reader.'],
      },
    },
    { signal: controller.signal, onPartial: partial, onProgress: (message) => notify(null, message) },
  )
  await cachePut(key, model, sizeOf(model))
  return model
}

export async function loadModel(
  source: FileSource,
  file: HurtFile,
  options: { signal: AbortSignal; progress: Progress; partial?: OnPartial },
): Promise<{ model: ModelData; materials?: (THREE.Material | null)[] }> {
  if (canPrepareModel(file))
    try {
      return { model: await prepareModel(source, file, options) }
    } catch (error) {
      if (!needsThree(error)) throw error
    }
  const bytes = await source.read(file.path, {
    signal: options.signal,
    onProgress: (loaded, total) => options.progress(total ? loaded / total : null, 'Downloading'),
  })
  checkContent(bytes)
  const imported = await importWithThree(source, file, bytes, options)
  const model = await lanes.interactive.call<ModelData>(
    'analyze',
    {
      parts: imported.parts,
      root: imported.root,
      meta: { unit: imported.unit, upAxis: imported.upAxis, warnings: [] },
    },
    { onProgress: (message) => options.progress(null, message) },
  )
  options.signal.throwIfAborted()
  return { model, materials: imported.materials }
}

type Estimate = ReturnType<typeof estimated>

function estimated(notify: Progress, total: number) {
  const start = performance.now()
  let message = ''
  const tick = () => {
    const fraction = (performance.now() - start) / total
    notify(fraction < 1 ? fraction : null, message)
  }
  const timer = window.setInterval(tick, 500)
  return {
    update: (next: string) => {
      message = next
      tick()
    },
    stop: () => {
      window.clearInterval(timer)
      return performance.now() - start
    },
  }
}

function readSpeed() {
  try {
    return Number(localStorage.getItem(SPEED_KEY)) || 1
  } catch {
    return 1
  }
}

function learnSpeed(ratio: number) {
  try {
    localStorage.setItem(SPEED_KEY, String(readSpeed() * 0.7 + Math.min(4, Math.max(0.25, ratio)) * 0.3))
  } catch {}
}

function checkContent(bytes: ArrayBuffer) {
  if (bytes.byteLength > 64) return
  if (new Uint8Array(bytes).every((b) => b === 0x09 || b === 0x0a || b === 0x0d || b === 0x20))
    throw new Error(`This file is empty (${formatBytes(bytes.byteLength)}). The export or upload probably failed.`)
}

function tooLarge(size: number) {
  return new Error(
    `This model is ${formatBytes(size)}, too large for the in-browser reader. Download it to open it in CAD.`,
  )
}

function abortable<T>(promise: Promise<T>, signal?: AbortSignal) {
  if (!signal) return promise
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      const abort = () => reject(new DOMException('Aborted', 'AbortError'))
      if (signal.aborted) abort()
      signal.addEventListener('abort', abort, { once: true })
    }),
  ])
}
