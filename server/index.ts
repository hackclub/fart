import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createHash, timingSafeEqual } from 'node:crypto'
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream'
import { createBrotliDecompress } from 'node:zlib'
import { closeServer, log, shutdownDeadline, type RepoFiles } from './http.ts'
import { openRepo } from './repos.ts'
import * as conversion from './conversion.ts'
import * as models from './models.ts'
import * as checks from './checks.ts'
import * as memory from './memory.ts'
import { RateLimit } from './rateLimit.ts'
import { storable } from '../src/modelStore.ts'
import * as agent from './agent/mcp.ts'
import { available as agentAvailable, stop as stopBrowser } from './agent/browser.ts'
import { datasheetFile } from './agent/datasheets.ts'
import { repoFromLocation } from '../src/repo.ts'

const PORT = Number(process.env.PORT ?? 3000)
const DIST = resolve(import.meta.dirname, '../dist')
const MINUTE = 60 * 1000
const FULL_SHA = /^[0-9a-f]{40}$/
const ACTIONS = new Set(['commits', 'dates', 'compare', 'convert', 'converted', 'prepare', 'check', 'attachment'])
// Bearer tokens for apps (Fabricate, Half Life) that convert on behalf of their own reviewers.
const CONVERT_TOKENS = tokens(process.env.CONVERT_TOKENS)
// Bearer tokens for AI agents using the review tools at /mcp; apps with a convert token may use them too.
const AGENT_TOKENS = [...tokens(process.env.AGENT_TOKENS), ...CONVERT_TOKENS]
// The agent page runs in headless Chromium on this loopback-only port; requests on it are the server's own.
const AGENT_PORT = Number(process.env.AGENT_PORT ?? 3101)
const MCP_BODY_LIMIT = 1024 * 1024
// Under the 50 s the ingress allows a request.
const PREPARE_WAIT_MS = 25_000

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.pfb': 'application/octet-stream',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
}

const index = existsSync(join(DIST, 'index.html')) ? readFileSync(join(DIST, 'index.html'), 'utf8') : null
const indexTag = index ? `"${digest(index).toString('base64url')}"` : ''
const csp = index ? contentSecurityPolicy(index) : ''

const limits = {
  api: new RateLimit(240, MINUTE),
  readAhead: new RateLimit(30, MINUTE),
  convert: new RateLimit(20, 60 * MINUTE),
  prepare: new RateLimit(60, 60 * MINUTE),
  check: new RateLimit(30, 60 * MINUTE),
}

const listener = (req: IncomingMessage, res: ServerResponse) => {
  handle(req, res).catch((error) => {
    log('request_error', { url: req.url, error: error instanceof Error ? error.message : String(error) })
    if (!res.headersSent) json(res, 500, { error: 'Something went wrong on the server.' })
    else res.destroy()
  })
}

let agentServer: Server | null = null
if (index && existsSync(join(DIST, 'agent.html'))) {
  agentServer = createServer(listener).listen(AGENT_PORT, '127.0.0.1')
  process.env.AGENT_PAGE_URL ??= `http://127.0.0.1:${AGENT_PORT}/agent.html`
}

const server = createServer(listener).listen(PORT, () =>
  log('listening', {
    port: PORT,
    converter: conversion.converter() ?? null,
    models: models.available(),
    kicad: checks.available(),
    agent: agentAvailable(),
    memory: memory.status(),
  }),
)

let stopping = false
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => void shutdown(signal))

// Finishes the requests in flight and the running KiCad check, abandons conversions (callers poll the next
// server, which starts them again), then closes Chromium and exits cleanly.
async function shutdown(signal: string) {
  stopping = true
  log('shutting_down', { signal })
  const deadline = shutdownDeadline()
  await Promise.all([
    closeServer(server, deadline),
    Promise.race([conversion.stop(), deadline]),
    Promise.race([models.stop(), deadline]),
    Promise.race([checks.stop(), deadline]),
  ])
  // The agent page fetches through the loopback port, so it stays open until the agent tool calls are done.
  if (agentServer) await closeServer(agentServer, deadline)
  await stopBrowser()
  log('stopped', { signal })
  process.exit(0)
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://localhost')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
  if (stopping) res.setHeader('Connection', 'close')

  if (url.pathname === '/up') return text(res, 200, 'ok')
  if (url.pathname === '/mcp') return mcp(req, res)
  if (url.pathname.startsWith('/api/')) return api(req, res, url)
  if (url.pathname === '/agent.html' && !internal(req)) return text(res, 404, 'Not found')
  if (url.pathname.startsWith('/models/')) return storedModel(req, res, url)
  if (url.pathname.startsWith('/agent-datasheet/')) return datasheet(req, res, url)
  if (req.method !== 'GET' && req.method !== 'HEAD') return text(res, 405, 'Method not allowed')
  return serveStatic(req, res, url)
}

async function api(req: IncomingMessage, res: ServerResponse, url: URL) {
  const route = apiRoute(url.pathname)
  if (!route) return json(res, 404, { error: 'Not found.' })
  const { segments, action } = route
  const method = action === 'convert' || action === 'prepare' || action === 'check' ? 'POST' : 'GET'
  if (req.method !== method && !(method === 'GET' && req.method === 'HEAD'))
    return json(res, 405, { error: 'Method not allowed.' })

  const ip = clientIp(req)
  const converting = action === 'convert' || action === 'converted' || action === 'check'
  const trusted = internal(req) || ((converting || action === 'dates') && trustedCaller(req))
  if (converting && !trusted && req.headers.authorization)
    return json(res, 401, { error: 'FART does not recognise the token this app sent.' })
  if (!trusted && !limits.api.allow(ip)) return json(res, 429, { error: 'Too many requests, slow down.' })

  const files = openRepo(segments)
  if (!files) return json(res, 404, { error: "That isn't a repository FART can open." })
  // Read ahead while the visibility check runs; the listing is only sent once the repository is known to be public.
  if (action === 'files') void files.snapshot().catch(() => undefined)
  const visible = await files.isPublic()
  if (visible === null) return found(res, files, null)
  if (!visible) return json(res, 404, { error: `Only public ${files.site} repositories can be opened here.` })

  switch (action) {
    case 'files':
      return found(res, files, await files.snapshot())
    case 'commits': {
      const history = await files.commits()
      return history ? json(res, 200, { ...history, ships: [] }) : found(res, files, null)
    }
    case 'dates':
      return json(res, 200, { dates: (await files.commitDates(url.searchParams.get('dir') ?? '')) ?? {} })
    case 'compare':
      return found(
        res,
        files,
        await files.compare(url.searchParams.get('base') ?? '', url.searchParams.get('head') ?? ''),
      )
    case 'attachment': {
      const target = await files.attachmentUrl(url.searchParams.get('path') ?? '', url.searchParams.get('id') ?? '')
      if (!target) return text(res, 404, 'Not found')
      res.writeHead(302, { Location: target, 'Cache-Control': 'no-store' })
      return res.end()
    }
    case 'convert':
    case 'converted':
      return convertAction(res, files, url, action, ip, trusted)
    case 'prepare':
      return prepareAction(res, files, url, ip, trusted)
    case 'check':
      return checkAction(res, files, url, ip, trusted)
  }
}

// Reads a model for everybody. The blob id comes from this server's own file list, never from the caller.
async function prepareAction(res: ServerResponse, files: RepoFiles, url: URL, ip: string, trusted: boolean) {
  if (!models.available()) return json(res, 503, { error: "Reading models on the server isn't set up here." })
  const path = url.searchParams.get('path') ?? ''
  const sha = url.searchParams.get('sha') ?? ''
  const urgent = url.searchParams.has('urgent')
  const snapshot = trusted ? await files.snapshot(sha) : await files.snapshot()
  const blob = snapshot?.sha === sha ? snapshot.files.find((f) => f.path === path)?.sha : undefined
  if (!blob || !storable(path)) return json(res, 422, { error: "That file can't be read on the server." })
  const limit = urgent ? limits.convert : limits.prepare
  if (!trusted && !models.known(path, blob) && !limit.allow(ip))
    return json(res, 429, { error: 'You have opened a lot of models recently. Try again later.' })
  models.prepare(files, sha, path, blob, urgent)
  if (urgent) await models.settled(path, blob, PREPARE_WAIT_MS)
  return json(res, 200, models.prepare(files, sha, path, blob, urgent))
}

// Named by content and never changed, so browsers and the CDN may keep them for good.
function storedModel(req: IncomingMessage, res: ServerResponse, url: URL) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return text(res, 405, 'Method not allowed')
  const model = models.stored(url.pathname)
  if (!model) return text(res, 404, 'Not found')
  const brotli = /\bbr\b/.test(String(req.headers['accept-encoding'] ?? ''))
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Cache-Control': 'public, max-age=31536000, immutable',
    Vary: 'Accept-Encoding',
    ...(brotli ? { 'Content-Encoding': 'br', 'Content-Length': String(model.size) } : {}),
  })
  if (req.method === 'HEAD') return res.end()
  const file = createReadStream(model.file)
  pipeline(brotli ? [file, res] : [file, createBrotliDecompress(), res], () => undefined)
}

async function checkAction(res: ServerResponse, files: RepoFiles, url: URL, ip: string, trusted: boolean) {
  const path = url.searchParams.get('path') ?? ''
  const sha = url.searchParams.get('sha') ?? ''
  if (!checks.available()) return json(res, 503, { error: "Checking KiCad designs on the server isn't set up here." })
  if (!checks.checkable(path)) return json(res, 422, { error: "That file isn't a KiCad design." })
  let sizes: Map<string, number> | null = null
  if (trusted) {
    if (!FULL_SHA.test(sha) || path.split('/').some((part) => part === '' || part === '.' || part === '..'))
      return json(res, 422, { error: "That file isn't a KiCad design." })
  } else {
    const snapshot = await files.snapshot()
    if (!snapshot?.files.some((f) => f.path === path))
      return json(res, 422, { error: "That file isn't a KiCad design." })
    if (snapshot.sha !== sha)
      return json(res, 409, {
        error: 'The repository changed since this page loaded. Reload it to check the latest version.',
      })
    if (!snapshot.truncated) sizes = new Map(snapshot.files.map((f) => [f.path, f.size]))
  }
  const current = checks.status(files.repo, sha, path)
  if (!current && !trusted && !limits.check.allow(ip))
    return json(res, 429, { error: 'You have checked a lot of designs recently. Try again later.' })
  const result = checks.start(files, sha, path, sizes, trusted)
  return json(res, 'state' in result ? 200 : 503, result)
}

// Trusted callers have already checked the file and commit against their own snapshot, which
// can be a minute apart from this one, so they may name any full commit SHA.
async function convertAction(
  res: ServerResponse,
  files: RepoFiles,
  url: URL,
  action: string,
  ip: string,
  trusted: boolean,
) {
  const path = url.searchParams.get('path') ?? ''
  const sha = url.searchParams.get('sha') ?? ''
  if (action === 'convert' && !conversion.converter())
    return json(res, 503, { error: "Converting models on the server isn't set up here." })
  if (!conversion.convertible(path)) return json(res, 422, { error: "That file can't be converted." })
  if (trusted) {
    if (!FULL_SHA.test(sha) || path.split('/').some((part) => part === '' || part === '.' || part === '..'))
      return json(res, 422, { error: "That file can't be converted." })
  } else {
    const snapshot = await files.snapshot()
    if (!snapshot?.files.some((f) => f.path === path)) return json(res, 422, { error: "That file can't be converted." })
    if (snapshot.sha !== sha)
      return json(res, 409, {
        error: 'The repository changed since this page loaded. Reload it to convert the latest version.',
      })
  }

  if (action === 'convert') {
    const current = conversion.status(files.repo, sha, path)
    if (!current && !trusted && !limits.convert.allow(ip))
      return json(res, 429, { error: 'You have converted a lot of models recently. Try again later.' })
    const result = conversion.start(files, sha, path, trusted)
    return json(res, 'state' in result ? 200 : 503, result)
  }

  const done = conversion.converted(files.repo, sha, path)
  if (!done) return json(res, 404, { error: "This model hasn't been converted yet." })
  res.writeHead(200, {
    'Content-Type': 'model/gltf-binary',
    'Content-Length': String(done.size),
    'Cache-Control': 'private, max-age=86400',
  })
  createReadStream(done.file).pipe(res)
}

function serveStatic(req: IncomingMessage, res: ServerResponse, url: URL) {
  const path = safeDecode(url.pathname)
  const file = normalize(join(DIST, path))
  if (path !== '/' && file.startsWith(DIST + sep) && existsSync(file) && statSync(file).isFile()) {
    const immutable = path.startsWith('/assets/')
    const packed = immutable && existsSync(`${file}.br`)
    const sent = packed && acceptsBrotli(req) ? `${file}.br` : file
    const { size, mtimeMs } = statSync(sent)
    const headers = {
      'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'public, max-age=3600',
      ETag: `"${size.toString(36)}-${Math.round(mtimeMs).toString(36)}"`,
      ...(packed ? { Vary: 'Accept-Encoding' } : {}),
    }
    if (unchanged(req, headers.ETag)) return res.writeHead(304, headers).end()
    res.writeHead(200, {
      ...headers,
      'Content-Type': TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': String(size),
      ...(sent === file ? {} : { 'Content-Encoding': 'br' }),
    })
    if (req.method === 'HEAD') return res.end()
    return createReadStream(sent).pipe(res)
  }
  if (path.startsWith('/assets/')) return text(res, 404, 'Not found')
  if (!index) return text(res, 503, 'The app has not been built. Run npm run build.')
  readAhead(req, url)
  const headers = { 'Cache-Control': 'no-cache', 'Content-Security-Policy': csp, ETag: indexTag }
  if (unchanged(req, indexTag)) return res.writeHead(304, headers).end()
  res.writeHead(200, { ...headers, 'Content-Type': TYPES['.html'] })
  res.end(req.method === 'HEAD' ? undefined : index)
}

function acceptsBrotli(req: IncomingMessage) {
  return /\bbr\b(?!\s*;\s*q=0(?:\.0*)?(?:,|$))/.test(String(req.headers['accept-encoding'] ?? ''))
}

function unchanged(req: IncomingMessage, tag: string) {
  const known = req.headers['if-none-match']
  return !!known && known.split(',').some((value) => value.trim().replace(/^W\//, '') === tag)
}

// A browser opening a repository's page asks for its file list a round trip later, so the list is fetched meanwhile.
function readAhead(req: IncomingMessage, url: URL) {
  if (req.method !== 'GET' || req.headers['sec-fetch-dest'] !== 'document' || req.headers['sec-purpose']) return
  const repo = repoFromLocation(url)
  if (!repo || !limits.readAhead.allow(clientIp(req))) return
  const files = openRepo(repo.split('/'))
  void files?.isPublic().catch(() => undefined)
  void files?.snapshot().catch(() => undefined)
}

// Worker scripts and wasm under /assets are served without a CSP, which is what lets the
// OpenCascade worker use eval (Emscripten embind) while the page itself cannot.
function contentSecurityPolicy(html: string) {
  const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
    (m) => `'sha256-${createHash('sha256').update(m[1]).digest('base64')}'`,
  )
  return [
    "default-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    `script-src 'self' 'wasm-unsafe-eval' ${inline.join(' ')}`.trim(),
    "style-src 'self' 'unsafe-inline' https://api.fontshare.com",
    "font-src 'self' data: https://cdn.fontshare.com",
    "img-src 'self' data: blob: https:",
    "media-src 'self' data: blob: https:",
    "connect-src 'self' blob: https://raw.githubusercontent.com https://media.githubusercontent.com https://gitlab.com https://codeberg.org",
  ].join('; ')
}

// MCP over Streamable HTTP, answered as plain JSON; there is no server-sent stream, so GET is refused.
async function mcp(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST', 'Content-Type': TYPES['.txt'] })
    return res.end('Method not allowed')
  }
  if (!trustedCaller(req, AGENT_TOKENS)) {
    res.writeHead(401, { 'Content-Type': TYPES['.json'], 'WWW-Authenticate': 'Bearer' })
    return res.end(
      JSON.stringify({ error: 'FART’s agent tools need a token. Send it as Authorization: Bearer <token>.' }),
    )
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MCP_BODY_LIMIT) return json(res, 413, { error: 'Request too large.' })
    chunks.push(chunk)
  }
  let message: unknown
  try {
    message = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
  }
  const reply = await agent.handle(message)
  if (!reply) {
    res.writeHead(202)
    return res.end()
  }
  json(res, 200, reply)
}

// Datasheets the agent tools downloaded, for the agent page's pdf.js; only on the loopback port.
async function datasheet(req: IncomingMessage, res: ServerResponse, url: URL) {
  const file = internal(req)
    ? datasheetFile(url.pathname.slice('/agent-datasheet/'.length).replace(/\.pdf$/, ''))
    : null
  if (!file || !existsSync(file)) return text(res, 404, 'Not found')
  res.writeHead(200, { 'Content-Type': 'application/pdf', 'Cache-Control': 'no-store' })
  createReadStream(file).pipe(res)
}

function internal(req: IncomingMessage) {
  return req.socket.localPort === AGENT_PORT && req.socket.remoteAddress === '127.0.0.1'
}

function trustedCaller(req: IncomingMessage, allowed = CONVERT_TOKENS) {
  const header = req.headers.authorization
  if (!header?.startsWith('Bearer ') || allowed.length === 0) return false
  const given = digest(header.slice('Bearer '.length).trim())
  return allowed.some((token) => timingSafeEqual(given, token))
}

function tokens(value: string | undefined) {
  return (value ?? '')
    .split(',')
    .map((token) => token.trim())
    .filter(Boolean)
    .map(digest)
}

function digest(value: string) {
  return createHash('sha256').update(value).digest()
}

function clientIp(req: IncomingMessage) {
  const header = req.headers['cf-connecting-ip'] ?? req.headers['x-forwarded-for']
  const value = Array.isArray(header) ? header[0] : header
  return value?.split(',')[0].trim() || req.socket.remoteAddress || 'unknown'
}

// GitHub repositories also answer at `/api/repos/owner/name/action`, which Fabricate and Half Life rely on.
function apiRoute(pathname: string) {
  if (!pathname.startsWith('/api/repos/')) return null
  const segments = pathname.slice('/api/repos/'.length).split('/').map(safeDecode)
  const dash = segments.indexOf('-')
  if (dash >= 0) {
    const action = segments.slice(dash + 1)
    return action.length === 1 && ACTIONS.has(action[0])
      ? { segments: segments.slice(0, dash), action: action[0] }
      : null
  }
  if (segments.length === 3 && !segments[0].includes('.') && ACTIONS.has(segments[2]))
    return { segments: segments.slice(0, 2), action: segments[2] }
  return { segments, action: 'files' }
}

function found(res: ServerResponse, files: RepoFiles, data: unknown) {
  if (data) return json(res, 200, data)
  return json(res, 404, { error: `Couldn't read this repository from ${files.site}.` })
}

function json(res: ServerResponse, status: number, data: unknown) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'Content-Type': TYPES['.json'],
    'Content-Length': String(Buffer.byteLength(body)),
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

function text(res: ServerResponse, status: number, body: string) {
  res.writeHead(status, { 'Content-Type': TYPES['.txt'], 'Cache-Control': 'no-store' })
  res.end(body)
}

function safeDecode(value: string) {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}
