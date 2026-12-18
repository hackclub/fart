import pcbWorker from './pcb.worker.ts?worker&url'
import { cacheGet, cachePut, sizeOf } from '../core/cache'
import { WorkerClient } from '../core/workers'
import type { Connectivity } from './connect'
import type { Board, Design } from './model'

export type DesignFormat = 'kicad' | 'gerber' | 'librepcb' | 'ibom' | 'fritzing'

export interface DesignFile {
  name: string
  bytes?: ArrayBuffer
  text?: string
}

const VERSION = 1
const worker = new WorkerClient(pcbWorker, 'PCB reader')
const jobs = new Map<string, Promise<Design>>()

export function readDesign(
  format: DesignFormat,
  key: string,
  files: () => Promise<DesignFile[]>,
  options: {
    title?: string
    signal?: AbortSignal
    onProgress?: (message: string) => void
    // Format-specific choices passed on to the reader; key must already tell them apart.
    params?: Record<string, unknown>
  } = {},
): Promise<Design> {
  const id = `pcb@${VERSION}|${format}|${key}`
  let job = jobs.get(id)
  if (!job) {
    job = (async () => {
      const cached = await cacheGet<Design>(id)
      if (cached) return cached
      const payload = await files()
      const design = await worker.call<Design>(
        format,
        { ...options.params, files: payload, title: options.title ?? '' },
        { signal: options.signal, onProgress: options.onProgress },
      )
      await cachePut(id, design, sizeOf(design))
      return design
    })()
    jobs.set(id, job)
    void job.finally(() => jobs.delete(id)).catch(() => undefined)
  }
  return job
}

const connections = new WeakMap<Board, Promise<Connectivity>>()

export function connectivity(board: Board) {
  let job = connections.get(board)
  if (!job) {
    job = worker.call<Connectivity>('connect', { board })
    connections.set(board, job)
  }
  return job
}
