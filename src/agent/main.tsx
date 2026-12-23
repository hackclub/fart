import { createRoot, type Root } from 'react-dom/client'
import '../styles/app.css'
import '../hurt/styles.css'
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist'
import type { SnapshotData } from '../hurt/types'
import { repoEndpoints, snapshotSource } from '../hurt/core/api'
import { makeFile } from '../hurt/core/classify'
import Viewer, { confirmLargeFile } from '../hurt/viewers/Viewer'
import {
  closeModel,
  interference,
  measure,
  openModel,
  ports,
  render,
  summary,
  support,
  type Loaded,
  type RenderOptions,
} from './model'
import type { Selector } from './parts'
import { limitWorkers } from '../hurt/viewers/model/threads'

// The page FART's server drives in headless Chromium to answer AI agents. It is served only on the server's
// loopback port and talks to the server there, so it needs no token; the server reads the results over CDP.

interface Status {
  state: 'idle' | 'loading' | 'ready' | 'failed'
  message?: string
  progress?: number | null
  error?: string
}

let loaded: Loaded | null = null
let status: Status = { state: 'idle' }
let viewRoot: Root | null = null

const sources = new Map<string, ReturnType<typeof snapshotSource>>()

function sourceFor(snapshot: SnapshotData) {
  const key = `${snapshot.repo}@${snapshot.sha}`
  let source = sources.get(key)
  if (!source) {
    source = { ...snapshotSource(repoEndpoints(snapshot.repo), snapshot), prefersServer: true }
    sources.set(key, source)
  }
  return source
}

function fileIn(snapshot: SnapshotData, path: string) {
  const source = sourceFor(snapshot)
  const file = source.byPath.get(path)
  if (!file) throw new Error(`${path} is not in ${snapshot.repo} at ${snapshot.sha.slice(0, 7)}.`)
  return { source, file }
}

function current(key: string) {
  if (!loaded || loaded.key !== key) throw new Error('That model is not open in this tab.')
  return loaded
}

const api = {
  openModel(input: { key: string; snapshot: SnapshotData; path: string }) {
    if (loaded?.key === input.key || (status.state === 'loading' && status.message?.startsWith(input.key))) return
    if (loaded) closeModel(loaded)
    loaded = null
    limitWorkers(2)
    const { source, file } = fileIn(input.snapshot, input.path)
    confirmLargeFile(source, file.path)
    status = { state: 'loading', message: 'Starting' }
    openModel(input.key, source, file, (progress, message) => {
      status = { state: 'loading', progress, message: message ?? status.message }
    }).then(
      (model) => {
        loaded = model
        status = { state: 'ready' }
      },
      (error: unknown) => {
        status = { state: 'failed', error: error instanceof Error ? error.message : String(error) }
      },
    )
  },
  status: () => status,
  summary: (key: string, options: { filter?: Selector; offset?: number; limit?: number; sort?: string }) =>
    summary(current(key), options),
  render: (key: string, options: RenderOptions) => render(current(key), options),
  measure: (key: string, options: Parameters<typeof measure>[1]) => measure(current(key), options),
  interference: (key: string, options: Parameters<typeof interference>[1]) => interference(current(key), options),
  support: (key: string, options: Parameters<typeof support>[1]) => support(current(key), options),
  ports: (key: string, options: Parameters<typeof ports>[1]) => ports(current(key), options),

  view(input: { snapshot: SnapshotData; path: string; raw?: boolean; width: number; height: number }) {
    const { source, file } = fileIn(input.snapshot, input.path)
    confirmLargeFile(source, file.path)
    const container = document.getElementById('view')!
    container.style.width = `${input.width}px`
    container.style.height = `${input.height}px`
    viewRoot?.unmount()
    viewRoot = createRoot(container)
    viewRoot.render(
      <div className="hurt" style={{ width: input.width, height: input.height, gridTemplateRows: 'minmax(0, 1fr)' }}>
        <div className="hurt__main">
          <Viewer
            key={`${source.id}|${file.path}|${!!input.raw}`}
            file={file}
            source={source}
            onOpen={() => {}}
            raw={input.raw}
          />
        </div>
      </div>,
    )
  },
  viewStatus() {
    const container = document.getElementById('view')!
    const busy = container.querySelector('[role="status"]')
    const error = container.querySelector('.hurt-state--error, .hurt-state:not([role="status"])')
    return {
      busy: busy ? (busy.textContent ?? 'Loading') : null,
      error: error && !busy ? (error.textContent ?? '').trim() : null,
      text: (container.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 4000),
    }
  },

  kindOf: (path: string) => makeFile(path, 1).kind,

  async pdfInfo(hash: string) {
    const doc = await pdfDoc(hash)
    const meta = await doc.getMetadata().catch(() => null)
    const title = (meta?.info as { Title?: string } | undefined)?.Title?.trim() || null
    const outline: { title: string; page: number | null; depth: number }[] = []
    const walk = async (items: Awaited<ReturnType<typeof doc.getOutline>>, depth: number) => {
      for (const item of items ?? []) {
        if (outline.length >= 200) return
        let page: number | null = null
        try {
          const dest = typeof item.dest === 'string' ? await doc.getDestination(item.dest) : item.dest
          if (dest?.[0]) page = (await doc.getPageIndex(dest[0] as never)) + 1
        } catch {
          page = null
        }
        outline.push({ title: item.title.replace(/\s+/g, ' ').trim(), page, depth })
        if (depth < 2) await walk(item.items, depth + 1)
      }
    }
    await walk((await doc.getOutline().catch(() => null)) ?? [], 0)
    return { pages: doc.numPages, title, outline }
  },

  async pdfText(hash: string, pages: number[], budget: number) {
    const started = performance.now()
    const doc = await pdfDoc(hash)
    const out: Record<number, string> = {}
    for (const n of pages) {
      if (Object.keys(out).length && performance.now() - started > budget) break
      const page = await doc.getPage(n)
      out[n] = pageText((await page.getTextContent()).items)
      page.cleanup()
    }
    return out
  },

  async pdfImage(hash: string, n: number, width: number) {
    const doc = await pdfDoc(hash)
    const page = await doc.getPage(n)
    const base = page.getViewport({ scale: 1 })
    const scale = Math.min(width / base.width, 2400 / base.height, 4)
    const viewport = page.getViewport({ scale })
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(viewport.width)
    canvas.height = Math.round(viewport.height)
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    await page.render({ canvas, canvasContext: ctx, viewport }).promise
    page.cleanup()
    return canvas.toDataURL('image/jpeg', 0.85).slice('data:image/jpeg;base64,'.length)
  },

  async rasterize(input: { svg: string; width: number; height: number; background?: string; crop?: boolean }) {
    const svg = input.crop ? cropped(input.svg) : input.svg
    const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }))
    try {
      const image = new Image()
      image.src = url
      await image.decode()
      const natural = { width: image.naturalWidth || input.width, height: image.naturalHeight || input.height }
      const ratio = Math.min(input.width / natural.width, input.height / natural.height)
      const width = Math.max(1, Math.round(natural.width * ratio))
      const height = Math.max(1, Math.round(natural.height * ratio))
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const ctx = canvas.getContext('2d')!
      ctx.fillStyle = input.background ?? '#ffffff'
      ctx.fillRect(0, 0, width, height)
      ctx.drawImage(image, 0, 0, width, height)
      return canvas.toDataURL('image/png').slice('data:image/png;base64,'.length)
    } finally {
      URL.revokeObjectURL(url)
    }
  },
}

// Datasheets the server downloaded, read with the same pdf.js as FART's PDF viewer; a few stay open.
const pdfDocs = new Map<string, Promise<PDFDocumentProxy>>()

function pdfDoc(hash: string) {
  const open = pdfDocs.get(hash)
  if (open) {
    pdfDocs.delete(hash)
    pdfDocs.set(hash, open)
    return open
  }
  const loading = (async () => {
    const { pdfjs, PdfData } = await import('../hurt/viewers/PdfViewer')
    const lib = await pdfjs()
    const response = await fetch(`/agent-datasheet/${hash}.pdf`)
    if (!response.ok) throw new Error('The datasheet is no longer on the server.')
    const data = new Uint8Array(await response.arrayBuffer())
    return lib.getDocument({ data, cMapPacked: true, BinaryDataFactory: PdfData }).promise
  })()
  pdfDocs.set(hash, loading)
  loading.catch(() => pdfDocs.delete(hash))
  for (const [key, doc] of pdfDocs) {
    if (pdfDocs.size <= 3) break
    pdfDocs.delete(key)
    void doc.then((d) => d.loadingTask.destroy()).catch(() => undefined)
  }
  return loading
}

// Lines in reading order: a new line when the baseline moves, a space where words sit apart.
function pageText(items: Awaited<ReturnType<PDFPageProxy['getTextContent']>>['items']) {
  let out = ''
  let lastY: number | null = null
  let lastEnd: number | null = null
  for (const item of items) {
    if (!('str' in item)) continue
    const x = item.transform[4]
    const y = item.transform[5]
    const size = Math.hypot(item.transform[2], item.transform[3]) || 10
    if (lastY !== null && Math.abs(y - lastY) > size * 0.5) out += '\n'
    else if (lastEnd !== null && x - lastEnd > size * 0.15 && !/\s$/.test(out) && !/^\s/.test(item.str)) out += ' '
    out += item.str
    if (item.hasEOL) {
      out += '\n'
      lastY = null
      lastEnd = null
    } else if (item.str) {
      lastY = y
      lastEnd = x + item.width
    }
  }
  return out
    .replace(/(?:\. ?){5,}/g, ' … ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// Trims an SVG's viewBox to what is drawn, so a small schematic on a big sheet fills the picture.
function cropped(text: string) {
  const parsed = new DOMParser().parseFromString(text, 'image/svg+xml')
  const svg = parsed.documentElement
  if (svg.nodeName !== 'svg') return text
  for (const node of parsed.querySelectorAll('script, foreignObject')) node.remove()
  for (const element of parsed.querySelectorAll('*'))
    for (const attribute of [...element.attributes])
      if (/^on/i.test(attribute.name)) element.removeAttribute(attribute.name)
  const holder = document.createElement('div')
  holder.style.cssText = 'position:absolute;left:-100000px;top:0;visibility:hidden'
  const live = document.importNode(svg, true) as unknown as SVGSVGElement
  holder.appendChild(live)
  document.body.appendChild(holder)
  try {
    const box = live.getBBox()
    if (!box.width || !box.height) return text
    const margin = Math.max(box.width, box.height) * 0.03
    live.setAttribute(
      'viewBox',
      `${box.x - margin} ${box.y - margin} ${box.width + 2 * margin} ${box.height + 2 * margin}`,
    )
    const scale = Math.min(4000 / (box.width + 2 * margin), 4000 / (box.height + 2 * margin))
    live.setAttribute('width', String(Math.round((box.width + 2 * margin) * scale)))
    live.setAttribute('height', String(Math.round((box.height + 2 * margin) * scale)))
    return new XMLSerializer().serializeToString(live)
  } finally {
    holder.remove()
  }
}

declare global {
  interface Window {
    fartAgent: typeof api
  }
}

window.fartAgent = api
document.documentElement.dataset.agentReady = 'true'
