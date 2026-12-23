import pcbWorker from './pcb.worker.ts?worker&url'
import { cacheGet, cachePut, sizeOf } from '../core/cache'
import { sha256 } from '../core/source'
import { WorkerClient } from '../core/workers'
import type { Connectivity } from './connect'
import type { Board, Design } from './model'

export type DesignFormat = 'kicad' | 'gerber' | 'eagle' | 'altium' | 'easyeda' | 'librepcb' | 'ibom' | 'fritzing'

export interface DesignFile {
  name: string
  bytes?: ArrayBuffer
  text?: string
}

const VERSION = 9
const worker = new WorkerClient(pcbWorker, 'PCB reader')
const jobs = new Map<string, Promise<Design>>()

export function readDesign<T extends Design = Design>(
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
): Promise<T> {
  const id = `pcb@${VERSION}|${format}|${key}`
  let job = jobs.get(id) as Promise<T> | undefined
  if (!job) {
    job = (async () => {
      const known = await cacheGet<string>(`ref|${id}`)
      const cached = known && (await cacheGet<T>(known))
      if (cached) return cached
      const payload = await files()
      const content = crypto.subtle ? `pcb@${VERSION}|${format}|${await contentId(payload, options)}` : id
      void cachePut(`ref|${id}`, content, content.length * 2)
      const same = await cacheGet<T>(content)
      if (same) return same
      const design = await worker.call<T>(
        format,
        { ...options.params, files: payload, title: options.title ?? '' },
        { signal: options.signal, onProgress: options.onProgress },
      )
      await cachePut(content, design, sizeOf(design))
      return design
    })()
    jobs.set(id, job)
    void job.finally(() => jobs.delete(id)).catch(() => undefined)
  }
  return job
}

// Names a design by everything the reader is given, so a commit that leaves its files alone finds it again.
async function contentId(files: DesignFile[], { title = '', params = {} }: { title?: string; params?: object }) {
  const encoder = new TextEncoder()
  const digests = await Promise.all(
    files.map(async (file) => `${file.name}\n${await sha256(file.bytes ?? encoder.encode(file.text ?? ''))}`),
  )
  return sha256(encoder.encode(JSON.stringify([title, params, digests])))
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
