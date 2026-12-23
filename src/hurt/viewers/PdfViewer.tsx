import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { PDFDataRangeTransport, PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from 'pdfjs-dist'
import type { ViewerProps } from '../types'
import { useLoad } from '../core/useLoad'
import { formatBytes } from '../core/format'
import { startWorker } from '../core/workers'
import { Gate, ToolButton, Toolbar } from '../ui/parts'
import { pdfRanges, RANGE_CHUNK } from './pdfRanges'

const PDF_DATA = Object.fromEntries(
  Object.entries(
    import.meta.glob<string>(
      [
        '../../../../node_modules/pdfjs-dist/cmaps/*.bcmap',
        '../../../../node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}',
        '../../../../node_modules/pdfjs-dist/wasm/*.wasm',
      ],
      { query: '?url', import: 'default' },
    ),
  ).map(([path, load]) => [path.split('/').pop()!, load]),
)

export class PdfData {
  async fetch({ filename }: { kind: string; filename: string }) {
    const load = PDF_DATA[filename]
    if (!load) throw new Error(`pdf.js asked for ${filename}, which is not bundled.`)
    const response = await fetch(await load())
    if (!response.ok) throw new Error(`Could not load ${filename}.`)
    return new Uint8Array(await response.arrayBuffer())
  }
}

export async function pdfjs() {
  const lib = await import('pdfjs-dist')
  if (!lib.GlobalWorkerOptions.workerPort) {
    const { default: workerUrl } = await import('pdfjs-dist/build/pdf.worker.min.mjs?url')
    lib.GlobalWorkerOptions.workerPort = startWorker(workerUrl, 'pdf reader')
  }
  return lib
}

const ACTUAL_SIZE = 96 / 72
const MIN_SCALE = 0.2
const MAX_SCALE = 8

interface Loaded {
  task: PDFDocumentLoadingTask
  doc: PDFDocumentProxy
  width: number
  height: number
}

export default function PdfViewer({ file, source }: ViewerProps) {
  const scroller = useRef<HTMLDivElement>(null)
  const [zoom, setZoom] = useState<number | 'fit'>(ACTUAL_SIZE)
  const anchor = useRef<{ x: number; y: number; ratio: number } | null>(null)
  const latestScale = useRef(ACTUAL_SIZE)
  const [fitScale, setFitScale] = useState(1)
  const [page, setPage] = useState(1)
  const state = useLoad(
    async ({ signal, progress }) => {
      const reader = pdfjs()
      const whole = source.read(file.path, {
        signal,
        onProgress: (l, t) => progress(t ? l / t : null, 'Downloading'),
      })
      const failed = whole.then(() => new Promise<never>(() => undefined))
      for (const promise of [reader, failed]) promise.catch(() => undefined)
      const open = async (data: { data: Uint8Array } | { range: PDFDataRangeTransport }): Promise<Loaded> => {
        const task = (await reader).getDocument({
          ...data,
          rangeChunkSize: RANGE_CHUNK,
          disableAutoFetch: true,
          disableStream: true,
          cMapPacked: true,
          BinaryDataFactory: PdfData,
        })
        try {
          const doc = await Promise.race([task.promise, failed])
          const { width, height } = (await Promise.race([doc.getPage(1), failed])).getViewport({ scale: 1 })
          signal.throwIfAborted()
          return { task, doc, width, height }
        } catch (error) {
          void task.destroy()
          throw error
        }
      }
      const range = pdfRanges(await reader, source, file, whole, signal)
      const early = range && (await open({ range }).catch(() => null))
      if (early) return early
      const bytes = await whole
      progress(null, 'Opening document')
      return open({ data: new Uint8Array(bytes.slice(0)) })
    },
    [source.id, file.path],
  )

  useEffect(() => {
    if (state.status !== 'ready') return
    const { task } = state.value
    return () => void task.destroy()
  }, [state])

  useEffect(() => {
    const el = scroller.current
    if (!el || state.status !== 'ready') return
    const observer = new ResizeObserver(() => setFitScale(Math.max(0.2, (el.clientWidth - 32) / state.value.width)))
    observer.observe(el)
    return () => observer.disconnect()
  }, [state])

  const scale = zoom === 'fit' ? fitScale : zoom
  latestScale.current = scale
  const step = (factor: number) => setZoom(Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale * factor)))

  useEffect(() => {
    const el = scroller.current
    if (!el || state.status !== 'ready') return
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      const current = latestScale.current
      const next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, current * Math.exp(-event.deltaY * 0.002)))
      if (next === current) return
      const rect = el.getBoundingClientRect()
      anchor.current = { x: event.clientX - rect.left, y: event.clientY - rect.top, ratio: next / current }
      setZoom(next)
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
  }, [state])

  useLayoutEffect(() => {
    const el = scroller.current
    const point = anchor.current
    if (!el || !point) return
    anchor.current = null
    el.scrollLeft = (el.scrollLeft + point.x) * point.ratio - point.x
    el.scrollTop = (el.scrollTop + point.y) * point.ratio - point.y
  }, [scale])

  return (
    <div className="hurt-pdf">
      <Toolbar
        title={file.name}
        meta={
          state.status === 'ready'
            ? `Page ${page} of ${state.value.doc.numPages} · ${Math.round((scale / ACTUAL_SIZE) * 100)}% · ${formatBytes(file.size)}`
            : formatBytes(file.size)
        }
      >
        <ToolButton icon="minus" label="Zoom out" onClick={() => step(1 / 1.25)} />
        <ToolButton icon="plus" label="Zoom in" onClick={() => step(1.25)} />
        <button
          type="button"
          className={zoom === ACTUAL_SIZE ? 'hurt-tool hurt-tool--text is-active' : 'hurt-tool hurt-tool--text'}
          title="Actual size"
          aria-pressed={zoom === ACTUAL_SIZE}
          onClick={() => setZoom(ACTUAL_SIZE)}
        >
          100%
        </button>
        <ToolButton icon="fit" label="Fit width" active={zoom === 'fit'} onClick={() => setZoom('fit')} />
      </Toolbar>
      <Gate state={state}>
        {({ doc, width, height }) => (
          <div
            ref={scroller}
            className="hurt-pdf__pages"
            onScroll={(e) => {
              const pageHeight = height * scale + 16
              setPage(
                Math.min(
                  doc.numPages,
                  Math.floor((e.currentTarget.scrollTop + e.currentTarget.clientHeight / 3) / pageHeight) + 1,
                ),
              )
            }}
          >
            {Array.from({ length: doc.numPages }, (_, i) => (
              <PdfPage key={i} doc={doc} number={i + 1} scale={scale} width={width} height={height} />
            ))}
          </div>
        )}
      </Gate>
    </div>
  )
}

function PdfPage({
  doc,
  number,
  scale,
  width,
  height,
}: {
  doc: PDFDocumentProxy
  number: number
  scale: number
  width: number
  height: number
}) {
  const holder = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [visible, setVisible] = useState(false)
  const [size, setSize] = useState({ width, height })

  useEffect(() => {
    const el = holder.current
    if (!el) return
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), {
      rootMargin: '800px 0px',
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!visible) return
    let task: RenderTask | null = null
    let cancelled = false
    void doc.getPage(number).then((page) => {
      if (cancelled || !canvas.current) return
      const base = page.getViewport({ scale: 1 })
      setSize({ width: base.width, height: base.height })
      const ratio = Math.min(window.devicePixelRatio || 1, 2)
      const viewport = page.getViewport({ scale: scale * ratio })
      canvas.current.width = Math.floor(viewport.width)
      canvas.current.height = Math.floor(viewport.height)
      task = page.render({ canvas: canvas.current, viewport })
      task.promise.catch(() => undefined)
    })
    return () => {
      cancelled = true
      task?.cancel()
    }
  }, [doc, number, scale, visible])

  return (
    <div ref={holder} className="hurt-pdf__page" style={{ width: size.width * scale, height: size.height * scale }}>
      <canvas ref={canvas} aria-label={`Page ${number}`} />
    </div>
  )
}
