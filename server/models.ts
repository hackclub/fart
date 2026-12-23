import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, rename, rm, stat, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createInterface } from 'node:readline'
import { extensionOf, storedKey, storedPath } from '../src/modelStore.ts'
import { working as agentWorking } from './agent/browser.ts'
import * as conversion from './conversion.ts'
import { prune } from './disk.ts'
import { log, type RepoFiles } from './http.ts'
import * as memory from './memory.ts'

// Models read once for everybody: FART's own reader (reader/main.js, with OpenCascade as the native step2mesh)
// writes the model the app would have made itself, and it is served under the file's git blob id. Only the server
// writes here, from bytes it downloaded and checked against that id, so no visitor can change what others see.
const MB = 1024 * 1024
const READER = resolve(import.meta.dirname, '../reader/main.js')
const STORE_DIR = process.env.MODEL_STORE_DIR ?? join(tmpdir(), 'fart-models')
const STORE_LIMIT = Number(process.env.MODEL_STORE_MB ?? 2048) * MB
const MEMORY_LIMIT = Number(process.env.MODEL_MEMORY_MB ?? 2048) * MB
const NODE_MEMORY = 256 * MB
const MAX_WAITING = Number(process.env.MODEL_QUEUE_LIMIT ?? 20)
const TIMEOUT_MS = 5 * 60 * 1000
const FAILED_MS = 60 * 60 * 1000
const RETRY_MS = 15_000
const BUSY = 'The server is busy with other models.'
const IDLE_CHECK_MS = 1000
const CHILD_ENV = ['PATH', 'LANG', 'LC_ALL', 'STEP2MESH_PATH']

export interface Preparing {
  state: 'done' | 'waiting' | 'working' | 'failed'
  message?: string
  error?: string
  url?: string
}

interface Job {
  key: string
  files: RepoFiles
  sha: string
  path: string
  blob: string
  urgent: boolean
  evicted: boolean
  message: string
  finished: Promise<void>
  finish: () => void
}

const waiting: Job[] = []
const failures = new Map<string, { error: string; until: number }>()
let current: Job | null = null
let child: ChildProcess | null = null
let timer: NodeJS.Timeout | null = null
let stopping = false

export function available() {
  return existsSync(READER) && existsSync(process.env.STEP2MESH_PATH ?? '')
}

// The stored model a request path names, with its encoding, or null.
export function stored(pathname: string) {
  const key = storedKey(pathname)
  if (!key) return null
  const file = join(STORE_DIR, `${key}.br`)
  const found = statSync(file, { throwIfNoEntry: false })
  if (!found) return null
  void utimes(file, new Date(), new Date()).catch(() => undefined)
  return { file, size: found.size }
}

// Asks for a file to be read. An urgent one is wanted now and goes first; the others wait until the server has
// nothing else to do.
export function prepare(files: RepoFiles, sha: string, path: string, blob: string, urgent: boolean): Preparing {
  const url = storedPath(blob, path)
  if (stored(url)) return { state: 'done', url }
  const key = `${blob}.${extensionOf(path)}`
  const failed = failures.get(key)
  if (failed && failed.until > Date.now()) return { state: 'failed', error: failed.error }
  let job = find(key)
  if (!job) {
    if (waiting.filter((other) => other.urgent === urgent).length >= MAX_WAITING)
      return { state: 'failed', error: BUSY }
    let finish = () => undefined as void
    const finished = new Promise<void>((done) => (finish = done))
    job = { key, files, sha, path, blob, urgent, evicted: false, message: 'Waiting for the server', finished, finish }
    waiting.push(job)
  }
  job.urgent ||= urgent
  if (urgent && current && !current.urgent) evict(current)
  pump()
  return { state: job === current ? 'working' : 'waiting', message: job.message, url }
}

export function known(path: string, blob: string) {
  return !!stored(storedPath(blob, path)) || !!find(`${blob}.${extensionOf(path)}`)
}

// Resolves once the file is read, or after `ms`.
export async function settled(path: string, blob: string, ms: number) {
  const job = find(`${blob}.${extensionOf(path)}`)
  if (job) await Promise.race([job.finished, new Promise((done) => setTimeout(done, ms).unref())])
}

export async function stop() {
  stopping = true
  waiting.splice(0).forEach((job) => job.finish())
  kill()
  while (current) await new Promise((done) => setTimeout(done, 50))
}

function find(key: string) {
  return current?.key === key ? current : waiting.find((job) => job.key === key)
}

function pump() {
  if (current || stopping || waiting.length === 0) return
  const at = waiting.findIndex((job) => job.urgent)
  if (at < 0 && !idle()) {
    timer ??= setTimeout(() => {
      timer = null
      pump()
    }, IDLE_CHECK_MS)
    return
  }
  const [job] = waiting.splice(Math.max(at, 0), 1)
  current = job
  void run(job)
    .catch((error) => {
      remember(job.key, 'The server could not read this model.', RETRY_MS)
      log('model_store_error', { repo: job.files.repo, path: job.path, error: String(error) })
    })
    .then(() => {
      current = null
      if (job.evicted && !stopping && !stored(storedPath(job.blob, job.path))) waiting.push({ ...job, evicted: false })
      else job.finish()
      pump()
    })
}

// Work nobody is waiting for makes way, and is done again later.
function evict(job: Job) {
  job.evicted = true
  kill()
}

function idle() {
  return !conversion.busy() && !agentWorking() && memory.fits(MEMORY_LIMIT)
}

async function run(job: Job) {
  const { files, sha, path, key } = job
  const dir = await mkdtemp(join(tmpdir(), 'fart-read-'))
  const reservation = memory.reserve(MEMORY_LIMIT, () => memory.rss(child?.pid))
  const started = Date.now()
  const watch = setInterval(() => {
    if (!job.urgent && child && memory.short()) evict(job)
  }, IDLE_CHECK_MS)
  try {
    job.message = 'Downloading the file on the server'
    const input = join(dir, `model.${extensionOf(path)}`)
    await conversion.download(files, sha, path, input)
    if (!(await matches(input, job.blob))) throw new conversion.Failure('The file does not match its blob id.')
    // Whoever is waiting can read the file without the server, and may be a model tab holding the memory itself.
    const until = Date.now() + RETRY_MS
    while (!memory.admit(reservation)) {
      if (stopping || job.evicted) return
      if (Date.now() > until) return remember(key, BUSY, RETRY_MS)
      job.message = 'Waiting for memory on the server'
      await new Promise((done) => setTimeout(done, IDLE_CHECK_MS))
    }
    if (stopping || job.evicted) return
    const output = join(dir, 'model.bin.br')
    await read(job, input, output, dir)
    await mkdir(STORE_DIR, { recursive: true })
    await move(output, join(STORE_DIR, `${key}.br`))
    await prune(STORE_DIR, '.br', STORE_LIMIT, `${key}.br`)
    const { size } = await stat(join(STORE_DIR, `${key}.br`))
    log('model_stored', { repo: files.repo, path, size, ms: Date.now() - started, urgent: job.urgent })
  } catch (error) {
    if (stopping || job.evicted) return
    remember(
      key,
      error instanceof conversion.Failure ? error.message : 'The server could not read this model.',
      FAILED_MS,
    )
    log('model_store_error', { repo: files.repo, path, error: error instanceof Error ? error.message : String(error) })
  } finally {
    clearInterval(watch)
    reservation.release()
    await rm(dir, { recursive: true, force: true })
  }
}

function remember(key: string, error: string, ms: number) {
  const now = Date.now()
  for (const [old, failed] of failures) if (failed.until <= now) failures.delete(old)
  failures.set(key, { error, until: now + ms })
}

function read(job: Job, input: string, output: string, dir: string) {
  const env: Record<string, string> = {
    HOME: dir,
    TMPDIR: dir,
    READER_MEMORY_MB: String((MEMORY_LIMIT - NODE_MEMORY) / MB),
  }
  for (const name of CHILD_ENV) if (process.env[name] !== undefined) env[name] = process.env[name]
  const args = [process.execPath, READER, 'occt', extensionOf(job.path), 'model', input, output]
  return new Promise<void>((done, fail) => {
    const started = spawn('nice', ['-n', job.urgent ? '0' : '19', ...args], {
      cwd: dir,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child = started
    let errors = ''
    started.stderr.on('data', (chunk: Buffer) => (errors = (errors + chunk.toString('utf8')).slice(-8192)))
    createInterface({ input: started.stdout }).on('line', (line) => (job.message = `${line.trim()} on the server`))
    const limit = setTimeout(kill, TIMEOUT_MS)
    started.on('error', fail)
    started.on('close', (code) => {
      clearTimeout(limit)
      child = null
      if (code === 0) return done()
      fail(new conversion.Failure(errors.trim().split('\n').pop() || 'The server could not read this model.'))
    })
  })
}

function kill() {
  if (!child?.pid) return
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
}

// Git names a file by a hash of its bytes; a Git LFS file is named by its pointer, whose own checksum
// conversion.download has compared with the bytes.
async function matches(file: string, blob: string) {
  const { size } = await stat(file)
  const algorithm = blob.length === 64 ? 'sha256' : 'sha1'
  const own = createHash(algorithm).update(`blob ${size}\0`)
  const content = createHash('sha256')
  await pipeline(createReadStream(file), async function (chunks) {
    for await (const chunk of chunks) {
      own.update(chunk as Buffer)
      content.update(chunk as Buffer)
    }
  })
  if (own.digest('hex') === blob) return true
  const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${content.digest('hex')}\nsize ${size}\n`
  return createHash(algorithm).update(`blob ${pointer.length}\0${pointer}`).digest('hex') === blob
}

async function move(from: string, to: string) {
  await rename(from, to).catch(async (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EXDEV') throw error
    await copyFile(from, `${to}.part`)
    await rename(`${to}.part`, to)
  })
}
