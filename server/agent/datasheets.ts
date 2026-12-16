import { createHash } from 'node:crypto'
import { mkdir, readdir, stat, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { Cache } from '../cache.ts'
import { AgentError, type Tab } from './browser.ts'
import { schematicParts, type SchematicPart } from './eda.ts'
import { fileAt, openAt, readBytes, type Opened } from './repo.ts'
import { WAIT_MS, withViewTab } from './scenes.ts'
import type { Content } from './tools.ts'
import { fetchPublic } from './web.ts'

// Finds a part's datasheet (from the schematic's Datasheet or LCSC fields, a link, an LCSC number or a PDF in the
// repository), keeps the PDF on disk, and reads it with pdf.js in the agent page: outline, search, page text and
// page pictures. Extracted text is kept, so a long datasheet is searched across calls.

const MB = 1024 * 1024
const DIR = process.env.DATASHEET_DIR ?? join(tmpdir(), 'fart-datasheets')
const DISK_LIMIT = Number(process.env.DATASHEET_DISK_MB ?? 1024) * MB
const PDF_LIMIT = 40 * MB
const HTML_LIMIT = 3 * MB
const DOWNLOAD_MS = 90_000
const CALL_MS = WAIT_MS + 7000
const FAILED_MS = 10 * 60_000
const MAX_DOCS = 30
const MAX_PAGES_ASKED = 4
const MAX_IMAGES = 2
const PAGE_TEXT = 6000

const ACTIVE = /^(U|IC|Q|Y|X|A|M|MOD|MCU|K|VR|REG|OSC|XTAL|DS|LCD|OLED|BT|BZ)\d/i
const LCSC_FIELD = /lcsc|jlc|^supplier.?part/i
const MPN_FIELD = /^(mpn|mfr.?(part|pn|no)|manufacturer.?part.*|mfgpn|part.?number|manf#)$/i

interface Got {
  hash: string
  url: string
  size: number
}
interface Failed {
  error: string
}
interface Doc {
  pages: number
  title: string | null
  outline: { title: string; page: number | null; depth: number }[]
  text: (string | null)[]
}
interface Source {
  label: string
  links: { url: string; via: string }[]
  file?: { opened: Opened; path: string; via: string }
  hint: string | null
}

const resolved = new Cache(8 * MB)
const downloads = new Map<string, Promise<Got>>()
const docs = new Map<string, Doc>()

export function datasheetFile(hash: string) {
  return /^[0-9a-f]{64}$/.test(hash) ? join(DIR, `${hash}.pdf`) : null
}

export async function datasheet(args: Record<string, unknown>): Promise<Content[] | string> {
  const started = Date.now()
  const part = str(args.part)
  const url = str(args.url)
  const lcsc = str(args.lcsc)?.toUpperCase()
  const file = str(args.file)
  if (!part && !url && !lcsc && !file) {
    if (!args.repo) throw new AgentError('Pass repo to list the parts with datasheets, or a part, url, lcsc or file.')
    return listParts(await openAt(args.repo, args.ref))
  }

  const source = await locate(args, { part, url, lcsc, file })
  const got = await obtain(source, started)
  if ('pending' in got) return got.pending
  const doc = await open(got.hash)
  const header = `${source.label}\nPDF: ${got.url} (${doc.pages} pages, ${(got.size / MB).toFixed(1)} MB${doc.title ? `, "${doc.title}"` : ''}).`

  const pages = (Array.isArray(args.pages) ? args.pages : args.pages === undefined ? [] : [args.pages])
    .map(Number)
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= doc.pages)
  const find = (Array.isArray(args.find) ? args.find : args.find === undefined ? [] : [args.find])
    .map((t) => String(t).trim())
    .filter(Boolean)
    .slice(0, 8)

  if (pages.length)
    return readPages(got.hash, doc, pages.slice(0, MAX_PAGES_ASKED), args.images !== false, header, started)
  if (find.length) return search(got.hash, doc, find, header, started)
  await extract(got.hash, doc, [1], started)
  const lines = [header]
  if (doc.outline.length) {
    lines.push('', 'Bookmarks (page: title):')
    for (const entry of doc.outline.slice(0, 80))
      lines.push(`${'  '.repeat(entry.depth)}${entry.page ?? '?'}: ${entry.title}`)
    if (doc.outline.length > 80) lines.push(`… ${doc.outline.length - 80} more`)
  } else lines.push('', 'No bookmarks in this PDF.')
  lines.push('', 'Page 1 begins:', clip(doc.text[0] ?? '', 2000))
  lines.push(
    '',
    'Search it with find (pin or net names, "absolute maximum", "typical application", "layout", a part value) and read pages with pages (text plus a picture, for pinouts, tables and diagrams).',
  )
  return lines.join('\n')
}

async function listParts(opened: Opened) {
  const { sheets, parts } = await schematicParts(opened)
  if (!sheets)
    return 'No KiCad schematics in this repository. Pass url (a datasheet link from the README or BOM), lcsc, or file (a PDF in the repository).'
  const withSource = parts.filter((p) => links(p).length || repoPdf(opened, p))
  const active = (p: SchematicPart) => ACTIVE.test(p.reference)
  const describe = (p: SchematicPart) => {
    const where = links(p)[0]?.url ?? repoPdf(opened, p) ?? ''
    return `- ${p.reference} ${p.value}${p.lib ? ` (${p.lib})` : ''}: ${where.length > 140 ? `${where.slice(0, 140)}…` : where}`
  }
  const lines = [`${parts.length} parts in ${sheets} schematic sheet${sheets === 1 ? '' : 's'}.`]
  const activeWith = withSource.filter(active)
  lines.push('', `Chips, transistors, crystals and modules with a datasheet source (${activeWith.length}):`)
  lines.push(...(activeWith.length ? activeWith.map(describe) : ['(none)']))
  const others = withSource.filter((p) => !active(p))
  if (others.length)
    lines.push(
      '',
      `Other parts with one (${others.length}): ${others
        .slice(0, 40)
        .map((p) => `${p.reference} ${p.value}`)
        .join(', ')}${others.length > 40 ? ', …' : ''}.`,
    )
  const missing = parts.filter((p) => active(p) && !withSource.includes(p))
  if (missing.length)
    lines.push(
      '',
      `Chips and modules with no datasheet link (${missing.length}): ${missing
        .map((p) => {
          const mpn = Object.entries(p.fields).find(([k]) => MPN_FIELD.test(k))?.[1]
          return `${p.reference} ${p.value}${mpn && mpn !== p.value ? ` (part number ${mpn})` : ''}`
        })
        .join(', ')}. If the README or BOM links a datasheet, pass it as url.`,
    )
  lines.push('', 'Read one with part (its reference, like U2).')
  return lines.join('\n')
}

function links(p: SchematicPart) {
  const found: { url: string; via: string }[] = []
  if (p.datasheet && /^https?:\/\//i.test(p.datasheet)) found.push({ url: p.datasheet, via: 'its Datasheet field' })
  for (const [key, val] of Object.entries(p.fields))
    if (key !== 'Datasheet' && /^https?:\/\/\S+$/i.test(val) && !/mouser|digikey|octopart|price|stock/i.test(key + val))
      found.push({ url: val, via: `its ${key} field` })
  const lcsc = Object.entries(p.fields).find(([k, v]) => LCSC_FIELD.test(k) && /^C\d{2,9}$/i.test(v))
  if (lcsc) found.push({ url: lcscViewer(lcsc[1]), via: `its ${lcsc[0]} field (${lcsc[1].toUpperCase()})` })
  return found
}

function repoPdf(opened: Opened, p: SchematicPart) {
  if (!p.datasheet || /^https?:/i.test(p.datasheet) || !/\.pdf$/i.test(p.datasheet)) return null
  const cleaned = p.datasheet.replace(/^\$\{KIPRJMOD\}[\\/]/, '').replaceAll('\\', '/')
  const candidates = [posix.normalize(posix.join(posix.dirname(p.sheet), cleaned)), posix.normalize(cleaned)]
  return candidates.find((c) => opened.snapshot.files.some((f) => f.path === c)) ?? null
}

async function locate(
  args: Record<string, unknown>,
  given: { part?: string; url?: string; lcsc?: string; file?: string },
): Promise<Source> {
  if (given.url)
    return { label: `Datasheet from ${given.url}.`, links: [{ url: given.url, via: 'the link' }], hint: null }
  if (given.lcsc) {
    if (!/^C\d{2,9}$/.test(given.lcsc)) throw new AgentError('An LCSC part number looks like C2040.')
    return {
      label: `Datasheet for LCSC ${given.lcsc}.`,
      links: [{ url: lcscViewer(given.lcsc), via: 'LCSC' }],
      hint: given.lcsc,
    }
  }
  const opened = await openAt(args.repo, args.ref)
  if (given.file) {
    const entry = fileAt(opened, given.file)
    if (!/\.pdf$/i.test(entry.path)) throw new AgentError(`${entry.path} is not a PDF; use view_file or read_file.`)
    return {
      label: `${entry.path} from the repository.`,
      links: [],
      file: { opened, path: entry.path, via: 'file' },
      hint: null,
    }
  }
  const { sheets, parts } = await schematicParts(opened)
  if (!sheets)
    throw new AgentError('No KiCad schematics in this repository, so parts can only be found by url, lcsc or file.')
  const wanted = given.part!.toLowerCase()
  const part = parts.find((p) => p.reference.toLowerCase() === wanted)
  if (!part) {
    const refs = parts.map((p) => p.reference).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    throw new AgentError(
      `No ${given.part} in the schematics. Parts: ${refs.slice(0, 80).join(', ')}${refs.length > 80 ? ', …' : ''}.`,
    )
  }
  const label = `${part.reference} ${part.value}${part.lib ? ` (${part.lib})` : ''} on ${part.sheet}`
  const local = repoPdf(opened, part)
  if (local)
    return {
      label: `${label}: its Datasheet field points at ${local}.`,
      links: [],
      file: { opened, path: local, via: 'Datasheet field' },
      hint: part.value,
    }
  const found = links(part)
  if (!found.length) {
    const mpn = Object.entries(part.fields).find(([k]) => MPN_FIELD.test(k))?.[1]
    throw new AgentError(
      `${label} has no datasheet link${part.datasheet ? ` (its Datasheet field says "${part.datasheet.slice(0, 120)}")` : ''}${mpn ? `; its part number is ${mpn}` : ''}. If the README or BOM links a datasheet, pass it as url, or an LCSC number as lcsc.`,
    )
  }
  return { label: `${label}, from ${found[0].via}.`, links: found, hint: part.value }
}

async function obtain(source: Source, started: number): Promise<Got | { pending: string }> {
  if (source.file) {
    const { bytes } = await readBytes(source.file.opened, source.file.path, PDF_LIMIT)
    if (!isPdf(bytes)) throw new AgentError(`${source.file.path} is not a readable PDF.`)
    return { hash: await store(bytes), url: source.file.path, size: bytes.length }
  }
  const errors: string[] = []
  for (const { url, via } of source.links) {
    const known = resolved.get<Got | Failed>(url)
    if (known && 'hash' in known && datasheetFile(known.hash)) {
      if (await touch(known.hash)) return known
      resolved.delete(url)
    } else if (known && 'error' in known) {
      errors.push(`${via}: ${known.error}`)
      continue
    }
    let running = downloads.get(url)
    if (!running) {
      running = download(url, source.hint).then(
        (got) => {
          resolved.set(url, got, 7 * 24 * 3600_000)
          return got
        },
        (error: unknown) => {
          resolved.set(url, { error: message(error) }, FAILED_MS)
          throw error
        },
      )
      running.catch(() => undefined).finally(() => downloads.delete(url))
      downloads.set(url, running)
    }
    const left = CALL_MS - 8000 - (Date.now() - started)
    const outcome = await Promise.race([
      running.then(
        (got) => ({ got }),
        (error: unknown) => ({ error: message(error) }),
      ),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), Math.max(1000, left))),
    ])
    if (!outcome)
      return {
        pending: `Still downloading the datasheet from ${url}; it keeps going in the background, so call again shortly with the same arguments.`,
      }
    if ('got' in outcome) return outcome.got
    errors.push(`${via} (${url.slice(0, 160)}): ${outcome.error}`)
  }
  throw new AgentError(`Couldn't get a PDF datasheet. ${errors.join(' ')}`)
}

async function download(link: string, hint: string | null): Promise<Got> {
  const deadline = Date.now() + DOWNLOAD_MS
  const tries = [link]
  const lcsc = lcscNumber(link)
  if (lcsc && link !== lcscViewer(lcsc)) tries.push(lcscViewer(lcsc))
  const problems: string[] = []
  for (const url of tries) {
    const page = await fetchPublic(url, PDF_LIMIT, deadline).catch((error: unknown) => {
      problems.push(message(error))
      return null
    })
    if (!page) continue
    if (isPdf(page.bytes)) {
      if (page.truncated) throw new AgentError('The PDF is bigger than 40 MB.')
      return { hash: await store(page.bytes), url: page.url, size: page.bytes.length }
    }
    if (page.status >= 400) {
      problems.push(`the server answered ${page.status}`)
      continue
    }
    if (!/html|xml/i.test(page.type) && !/^\s*</.test(page.bytes.subarray(0, 200).toString('latin1'))) {
      problems.push(`it is ${page.type || 'not a PDF'}`)
      continue
    }
    const inner = pdfLinks(page.bytes.subarray(0, HTML_LIMIT).toString('utf8'), page.url, hint ?? lcsc)
    if (!inner.length) problems.push('it is a web page with no PDF link')
    for (const next of inner.slice(0, 3)) {
      const pdf = await fetchPublic(next, PDF_LIMIT, deadline).catch(() => null)
      if (pdf && isPdf(pdf.bytes) && !pdf.truncated)
        return { hash: await store(pdf.bytes), url: pdf.url, size: pdf.bytes.length }
    }
    if (inner.length) problems.push('its PDF links did not lead to a PDF')
  }
  throw new AgentError(problems.join('; ') || 'nothing found')
}

function pdfLinks(html: string, base: string, hint: string | null) {
  const text = html.replaceAll('\\/', '/').replaceAll('&amp;', '&')
  const found = new Set<string>()
  for (const match of text.matchAll(
    /(?:href|src|data-url)\s*=\s*["']([^"']+?\.pdf(?:[?#][^"']*)?)["']|(https?:\/\/[^\s"'<>()\\]+?\.pdf(?:\?[^\s"'<>()\\]*)?)/gi,
  )) {
    try {
      const url = new URL(match[1] ?? match[2], base).toString()
      if (url !== base) found.add(url)
    } catch {
      continue
    }
  }
  const want = hint?.toLowerCase().replace(/[^a-z0-9]/g, '') ?? ''
  const score = (url: string) => {
    const flat = url.toLowerCase().replace(/[^a-z0-9]/g, '')
    return (
      (want.length > 2 && flat.includes(want) ? 4 : 0) +
      (/datasheet/i.test(url) ? 2 : 0) +
      (/^https:\/\/(datasheet|assets)\.lcsc\.com\//.test(url) ? 3 : 0)
    )
  }
  return [...found].sort((a, b) => score(b) - score(a))
}

const lcscViewer = (id: string) => `https://www.lcsc.com/datasheet/${id.toUpperCase()}.pdf`

function lcscNumber(link: string) {
  try {
    const url = new URL(link)
    if (!/(^|\.)lcsc\.com$/i.test(url.hostname)) return null
    return /(?:^|[^A-Za-z0-9])(C\d{2,9})(?=[^0-9]|$)/.exec(url.pathname)?.[1] ?? null
  } catch {
    return null
  }
}

const isPdf = (bytes: Buffer) => bytes.subarray(0, 1024).includes('%PDF-')

async function store(bytes: Buffer) {
  const hash = createHash('sha256').update(bytes).digest('hex')
  await mkdir(DIR, { recursive: true })
  const path = join(DIR, `${hash}.pdf`)
  if (!(await touch(hash))) {
    await writeFile(path, bytes)
    await prune()
  }
  return hash
}

async function touch(hash: string) {
  const now = new Date()
  return utimes(join(DIR, `${hash}.pdf`), now, now).then(
    () => true,
    () => false,
  )
}

async function prune() {
  const names = await readdir(DIR).catch(() => [] as string[])
  const files = await Promise.all(
    names.map(async (name) => ({ name, ...(await stat(join(DIR, name)).catch(() => ({ size: 0, mtimeMs: 0 }))) })),
  )
  let total = files.reduce((sum, f) => sum + f.size, 0)
  for (const f of files.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
    if (total <= DISK_LIMIT) break
    await unlink(join(DIR, f.name)).catch(() => undefined)
    total -= f.size
  }
}

async function open(hash: string) {
  let doc = docs.get(hash)
  if (!doc) {
    const info = await withViewTab((tab) =>
      tab.call<{ pages: number; title: string | null; outline: Doc['outline'] }>('pdfInfo', hash),
    )
    doc = { ...info, text: new Array(info.pages).fill(null) }
    docs.set(hash, doc)
    for (const [old] of docs) {
      if (docs.size <= MAX_DOCS) break
      docs.delete(old)
    }
  } else {
    docs.delete(hash)
    docs.set(hash, doc)
  }
  return doc
}

// Extracts the text of the given pages that aren't known yet, until the call's time runs out.
async function extract(hash: string, doc: Doc, pages: number[], started: number) {
  const missing = pages.filter((n) => doc.text[n - 1] === null)
  for (let i = 0; i < missing.length; ) {
    const budget = CALL_MS - 3000 - (Date.now() - started)
    if (budget < 1500) break
    const batch = missing.slice(i, i + 40)
    const texts = await withViewTab((tab: Tab) =>
      tab.call<Record<string, string>>('pdfText', hash, batch, Math.min(budget, 15_000)),
    )
    const done = Object.keys(texts).length
    for (const [n, text] of Object.entries(texts)) doc.text[Number(n) - 1] = text
    if (!done) break
    i += done
  }
}

async function search(hash: string, doc: Doc, find: string[], header: string, started: number) {
  const all = Array.from({ length: doc.pages }, (_, i) => i + 1)
  await extract(hash, doc, all, started)
  const searched = all.filter((n) => doc.text[n - 1] !== null)
  const patterns = find.map(
    (term) => new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s*'), 'gi'),
  )
  const hits = searched.map((n) => {
    const text = doc.text[n - 1]!
    const per = patterns.map((re) => [...text.matchAll(re)].map((m) => m.index!))
    return { n, text, per, terms: per.filter((h) => h.length).length, total: per.reduce((s, h) => s + h.length, 0) }
  })
  const lines = [header, '']
  find.forEach((term, t) => {
    const pages = hits.filter((h) => h.per[t].length).map((h) => h.n)
    lines.push(
      `"${term}": ${pages.length ? `${pages.length} page${pages.length === 1 ? '' : 's'} (${pages.slice(0, 30).join(', ')}${pages.length > 30 ? ', …' : ''})` : 'not found'}`,
    )
  })
  if (searched.length < doc.pages)
    lines.push(
      `Searched ${searched.length} of ${doc.pages} pages before the time limit; the text is kept, so call again with the same find to search the rest.`,
    )
  const best = hits
    .filter((h) => h.total)
    .sort((a, b) => b.terms - a.terms || b.total - a.total || a.n - b.n)
    .slice(0, 8)
  let room = 7000
  for (const h of best) {
    const spots = h.per
      .flat()
      .sort((a, b) => a - b)
      .reduce<number[]>((kept, at) => (kept.length && at - kept[kept.length - 1] < 400 ? kept : [...kept, at]), [])
      .slice(0, 3)
    const snippets = spots.map((at) => {
      const from = Math.max(0, at - 220)
      const to = Math.min(h.text.length, at + 280)
      return `${from ? '…' : ''}${h.text.slice(from, to).replace(/\s*\n\s*/g, ' / ')}${to < h.text.length ? '…' : ''}`
    })
    const block = [`Page ${h.n}:`, ...snippets.map((s) => `  ${s}`)].join('\n')
    if (block.length > room) break
    room -= block.length
    lines.push('', block)
  }
  lines.push('', 'Read whole pages with pages (text and a picture) to check tables, pinouts and diagrams.')
  return lines.join('\n')
}

async function readPages(hash: string, doc: Doc, pages: number[], images: boolean, header: string, started: number) {
  await extract(hash, doc, pages, started)
  const content: Content[] = [{ type: 'text', text: header }]
  for (const [i, n] of pages.entries()) {
    const text = doc.text[n - 1]
    content.push({
      type: 'text',
      text: `Page ${n} of ${doc.pages}:\n${text === null ? '(not read before the time limit; call again)' : clip(text, PAGE_TEXT) || '(no text on this page; it may be a scan or a drawing, see the picture)'}`,
    })
    if (images && i < MAX_IMAGES && CALL_MS - (Date.now() - started) > 8000) {
      const data = await withViewTab((tab) => tab.call<string>('pdfImage', hash, n, 1400)).catch(() => null)
      if (data) content.push({ type: 'image', data, mimeType: 'image/jpeg' })
    }
  }
  if (images && pages.length > MAX_IMAGES)
    content.push({ type: 'text', text: `Pictures are limited to ${MAX_IMAGES} pages per call.` })
  return content
}

const clip = (text: string, limit: number) =>
  text.length > limit ? `${text.slice(0, limit)}… (${text.length} chars)` : text
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))
