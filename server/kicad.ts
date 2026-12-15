import { spawn } from 'node:child_process'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createHash, timingSafeEqual } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, normalize, sep } from 'node:path'
import { log } from './http.ts'

// The KiCad worker: its own deployment (Dockerfile target `kicad`), reached only by the FART server, which
// downloads a design's files and posts them here to run KiCad's own design and electrical rules checks.

const PORT = Number(process.env.PORT ?? 3000)
const MB = 1024 * 1024
const MAX_BODY = 200 * MB
const MEMORY_LIMIT = Number(process.env.KICAD_MEMORY_MB ?? 3072) * MB
const TIMEOUT_MS = 3 * 60 * 1000
const TOKEN = process.env.KICAD_TOKEN ? digest(process.env.KICAD_TOKEN) : null
const CHILD_ENV = ['PATH', 'LANG', 'LC_ALL', 'LD_LIBRARY_PATH']
// These compare the design against KiCad's own libraries, which the server doesn't have, so every part fails.
const LIBRARY_CHECKS = new Set([
  'lib_footprint_issues',
  'lib_footprint_mismatch',
  'lib_symbol_issues',
  'lib_symbol_mismatch',
  'footprint_link_issues',
])

interface Request {
  files: Record<string, string>
  board?: string
  schematic?: string
}

interface ReportItem {
  description?: string
  pos?: { x: number; y: number }
  uuid?: string
}

interface ReportEntry {
  type: string
  description: string
  severity: string
  excluded?: boolean
  comment?: string
  items?: ReportItem[]
}

interface Issue {
  check: 'drc' | 'erc'
  kind: 'violation' | 'unconnected' | 'parity'
  severity: 'error' | 'warning' | 'exclusion'
  type: string
  description: string
  comment?: string
  sheet?: string
  sheetName?: string
  items: { description: string; x?: number; y?: number; uuid?: string }[]
}

class Failure extends Error {}

let version: string | null = null
let chain: Promise<unknown> = Promise.resolve()

createServer((req, res) => {
  handle(req, res).catch((error) => {
    log('kicad_request_error', { error: error instanceof Error ? error.message : String(error) })
    if (!res.headersSent) json(res, 500, { error: 'The KiCad worker failed.' })
    else res.destroy()
  })
}).listen(PORT, async () => {
  version = await kicadVersion()
  log('listening', { port: PORT, kicad: version })
})

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://localhost')
  if (url.pathname === '/up') return json(res, version ? 200 : 503, { kicad: version })
  if (url.pathname !== '/check') return json(res, 404, { error: 'Not found.' })
  if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed.' })
  if (TOKEN && !authorised(req)) return json(res, 401, { error: 'Unauthorised.' })
  const body = parse(await readBody(req))
  if (!body) return json(res, 422, { error: 'That is not a design the worker can check.' })
  const job = chain.then(() => check(body))
  chain = job.catch(() => undefined)
  json(res, 200, await job)
}

async function check({ files, board, schematic }: Request) {
  const dir = await mkdtemp(join(tmpdir(), 'fart-kicad-'))
  const issues: Issue[] = []
  const failed: { drc?: string; erc?: string } = {}
  try {
    const project = join(dir, 'project')
    for (const [path, text] of Object.entries(files)) {
      const target = join(project, path)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, text)
    }
    if (board) {
      const output = join(dir, 'drc.json')
      const args = ['pcb', 'drc', '--format', 'json', '--severity-all', '--units', 'mm', '-o', output]
      if (schematic) args.push('--schematic-parity')
      await run([...args, join(project, board)], dir)
        .then(async () => issues.push(...drcIssues(JSON.parse(await readFile(output, 'utf8')))))
        .catch((error) => (failed.drc = reason(error)))
    }
    if (schematic) {
      const output = join(dir, 'erc.json')
      await run(
        ['sch', 'erc', '--format', 'json', '--severity-all', '--units', 'mm', '-o', output, join(project, schematic)],
        dir,
      )
        .then(async () => issues.push(...ercIssues(JSON.parse(await readFile(output, 'utf8')))))
        .catch((error) => (failed.erc = reason(error)))
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
  return { kicad: version, board, schematic, issues, failed }
}

function drcIssues(report: {
  violations?: ReportEntry[]
  unconnected_items?: ReportEntry[]
  schematic_parity?: ReportEntry[]
}) {
  return [
    ...issuesFrom(report.violations, 'drc', 'violation'),
    ...issuesFrom(report.unconnected_items, 'drc', 'unconnected'),
    ...issuesFrom(report.schematic_parity, 'drc', 'parity'),
  ]
}

function ercIssues(report: { sheets?: { path: string; uuid_path: string; violations?: ReportEntry[] }[] }) {
  return (report.sheets ?? []).flatMap((sheet) =>
    issuesFrom(sheet.violations, 'erc', 'violation').map((issue) => ({
      ...issue,
      sheet: sheet.uuid_path,
      sheetName: sheet.path,
    })),
  )
}

function issuesFrom(entries: ReportEntry[] | undefined, check: Issue['check'], kind: Issue['kind']): Issue[] {
  return (entries ?? [])
    .filter((entry) => !LIBRARY_CHECKS.has(entry.type))
    .map((entry) => ({
      check,
      kind,
      severity:
        entry.excluded || entry.severity === 'exclusion'
          ? 'exclusion'
          : entry.severity === 'error'
            ? 'error'
            : 'warning',
      type: entry.type,
      description: entry.description,
      comment: entry.comment || undefined,
      items: (entry.items ?? []).map((item) => ({
        description: item.description ?? '',
        x: item.pos?.x,
        y: item.pos?.y,
        uuid: item.uuid,
      })),
    }))
}

function run(args: string[], dir: string) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn('prlimit', [`--as=${MEMORY_LIMIT}`, '--', 'kicad-cli', ...args], {
      cwd: dir,
      env: childEnv(dir),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    const keep = (chunk: Buffer) => (output = (output + chunk.toString('utf8')).slice(-8192))
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        process.kill(-child.pid!, 'SIGKILL')
      } catch {
        // Already gone.
      }
    }, TIMEOUT_MS)
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (timedOut) return reject(new Failure(`KiCad took longer than ${TIMEOUT_MS / 60000} minutes.`))
      if (code === 0) return resolve()
      if (signal) return reject(new Failure('The design is too big for the server to check.'))
      const lines = output
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line && !/^\d\d:\d\d:\d\d|^\[\d+\]|Debug:/.test(line))
      reject(new Failure(lines.pop() || 'KiCad could not open this design.'))
    })
  })
}

// KiCad keeps its settings and library tables in HOME, so each run gets an empty one: no global
// libraries are loaded (they would take over a gigabyte) and nothing carries over between designs.
function childEnv(dir: string) {
  const env: Record<string, string> = { HOME: dir, TMPDIR: dir, XDG_CONFIG_HOME: join(dir, '.config') }
  for (const key of CHILD_ENV) if (process.env[key] !== undefined) env[key] = process.env[key]!
  return env
}

function kicadVersion() {
  return new Promise<string | null>((resolve) => {
    const child = spawn('kicad-cli', ['version'], { env: childEnv(tmpdir()), stdio: ['ignore', 'pipe', 'ignore'] })
    let output = ''
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')))
    child.on('error', () => resolve(null))
    child.on('close', (code) => resolve(code === 0 ? output.trim() || null : null))
  })
}

function parse(text: string | null): Request | null {
  const body = (() => {
    try {
      return text ? (JSON.parse(text) as Request) : null
    } catch {
      return null
    }
  })()
  if (!body || typeof body.files !== 'object' || body.files === null) return null
  const paths = Object.keys(body.files)
  if (paths.length === 0 || !paths.every(safePath) || !Object.values(body.files).every((v) => typeof v === 'string'))
    return null
  for (const key of ['board', 'schematic'] as const) {
    const path = body[key]
    if (path !== undefined && (typeof path !== 'string' || !(path in body.files))) return null
  }
  return body.board || body.schematic ? body : null
}

function safePath(path: string) {
  return (
    path.length > 0 &&
    !path.startsWith('/') &&
    !path.includes('\\') &&
    !path.includes('\0') &&
    path.split('/').every((part) => part !== '' && part !== '.' && part !== '..') &&
    !normalize(path).startsWith(`..${sep}`)
  )
}

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > MAX_BODY) return null
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function reason(error: unknown) {
  if (error instanceof Failure) return error.message
  log('kicad_check_error', { error: error instanceof Error ? error.message : String(error) })
  return 'KiCad could not check this design.'
}

function authorised(req: IncomingMessage) {
  const header = req.headers.authorization
  if (!header?.startsWith('Bearer ') || !TOKEN) return false
  return timingSafeEqual(digest(header.slice('Bearer '.length).trim()), TOKEN)
}

function digest(value: string) {
  return createHash('sha256').update(value).digest()
}

function json(res: ServerResponse, status: number, data: unknown) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(body)),
  })
  res.end(body)
}
