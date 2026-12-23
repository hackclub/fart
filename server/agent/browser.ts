import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, accessSync, constants } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { log } from '../http.ts'

// A headless Chromium driven over the DevTools protocol. It runs FART's own viewers on the agent page, so
// every format FART opens can be rendered for an AI agent. It starts on first use and stops when idle.

const IDLE_MS = Number(process.env.AGENT_BROWSER_IDLE_MINUTES ?? 10) * 60 * 1000
const START_MS = 30_000
const COMMAND_MS = 5 * 60 * 1000
// Chromium renders untrusted repository files, so it gets none of the server's secrets.
const CHILD_ENV = ['PATH', 'LANG', 'LC_ALL', 'TZ', 'FONTCONFIG_PATH']
const NAMES = ['chromium', 'chromium-browser', 'google-chrome', 'chrome', 'headless_shell', 'chrome-headless-shell']

export class AgentError extends Error {}

type Listener = (params: Record<string, unknown>, sessionId?: string) => void

class Connection {
  readonly #ws: WebSocket
  readonly #pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >()
  readonly #listeners = new Map<string, Set<Listener>>()
  #id = 0
  closed = false

  constructor(ws: WebSocket) {
    this.#ws = ws
    ws.addEventListener('message', (event) => this.#message(String(event.data)))
    ws.addEventListener('close', () => this.#close())
    ws.addEventListener('error', () => this.#close())
  }

  send<T = Record<string, unknown>>(method: string, params: object = {}, sessionId?: string, timeout = COMMAND_MS) {
    if (this.closed) return Promise.reject(new AgentError('The renderer stopped.'))
    const id = ++this.#id
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        reject(new AgentError(`The renderer took too long (${method}).`))
      }, timeout)
      this.#pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
      this.#ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    })
  }

  on(method: string, listener: Listener) {
    const set = this.#listeners.get(method) ?? new Set()
    set.add(listener)
    this.#listeners.set(method, set)
    return () => set.delete(listener)
  }

  close() {
    this.#ws.close()
    this.#close()
  }

  #message(data: string) {
    const message = JSON.parse(data) as {
      id?: number
      result?: unknown
      error?: { message: string }
      method?: string
      params?: Record<string, unknown>
      sessionId?: string
    }
    if (message.id !== undefined) {
      const pending = this.#pending.get(message.id)
      if (!pending) return
      this.#pending.delete(message.id)
      clearTimeout(pending.timer)
      if (message.error) pending.reject(new AgentError(message.error.message))
      else pending.resolve(message.result)
    } else if (message.method) {
      this.#listeners.get(message.method)?.forEach((listener) => listener(message.params ?? {}, message.sessionId))
    }
  }

  #close() {
    if (this.closed) return
    this.closed = true
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new AgentError('The renderer stopped.'))
    }
    this.#pending.clear()
  }
}

interface Running {
  child: ChildProcess
  connection: Connection
  dir: string
}

let running: Promise<Running> | null = null
let lastUsed = Date.now()
let busy = 0
const tabs = new Set<Tab>()

export function chromium() {
  const configured = process.env.CHROMIUM_PATH
  if (configured && executable(configured)) return configured
  for (const dir of (process.env.PATH ?? '').split(delimiter))
    for (const name of NAMES) if (executable(join(dir, name))) return join(dir, name)
  return null
}

export function available() {
  return chromium() !== null && !!process.env.AGENT_PAGE_URL
}

// Agent calls in progress.
export function working() {
  return busy > 0
}

export class Tab {
  readonly sessionId: string
  readonly targetId: string
  readonly #connection: Connection
  crashed = false
  #closed = false
  #queue: Promise<unknown> = Promise.resolve()

  constructor(connection: Connection, targetId: string, sessionId: string) {
    this.#connection = connection
    this.targetId = targetId
    this.sessionId = sessionId
  }

  get alive() {
    return !this.crashed && !this.#closed && !this.#connection.closed
  }

  // Calls are queued per tab so two tool calls never move the same scene at once. With a deadline, a call that
  // hasn't started by then leaves the line and gets null.
  exclusive<T>(work: () => Promise<T>): Promise<T>
  exclusive<T>(work: () => Promise<T>, deadline: number): Promise<T | null>
  exclusive<T>(work: () => Promise<T>, deadline?: number): Promise<T | null> {
    let state: 'waiting' | 'running' | 'left' = 'waiting'
    const run = () => {
      if (state === 'left') return null
      state = 'running'
      return work()
    }
    const next = this.#queue.then(run, run)
    this.#queue = next.catch(() => undefined)
    if (deadline === undefined) return next
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => {
          if (state !== 'waiting') return
          state = 'left'
          resolve(null)
        },
        Math.max(0, deadline - Date.now()),
      )
      next.then(
        (value) => {
          clearTimeout(timer)
          if (state !== 'left') resolve(value)
        },
        (error) => {
          clearTimeout(timer)
          if (state !== 'left') reject(error)
        },
      )
    })
  }

  send<T = Record<string, unknown>>(method: string, params: object = {}, timeout?: number) {
    lastUsed = Date.now()
    return this.#connection.send<T>(method, params, this.sessionId, timeout)
  }

  call<T>(name: string, ...args: unknown[]): Promise<T> {
    return this.callWithin<T>(COMMAND_MS, name, ...args)
  }

  // A page call that gives up after `timeout` ms with "The renderer took too long".
  async callWithin<T>(timeout: number, name: string, ...args: unknown[]): Promise<T> {
    busy++
    try {
      const expression = `window.fartAgent.${name}(${args.map((arg) => JSON.stringify(arg) ?? 'undefined').join(',')})`
      const result = await this.send<{
        result: { value?: unknown }
        exceptionDetails?: { exception?: { description?: string }; text?: string }
      }>('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeout)
      if (result.exceptionDetails) {
        const description = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'failed'
        throw new AgentError(description.split('\n')[0].replace(/^(Error|AgentError): /, ''))
      }
      return result.result.value as T
    } finally {
      busy--
      lastUsed = Date.now()
    }
  }

  async screenshot(width: number, height: number, format: 'png' | 'jpeg' = 'png', timeout?: number) {
    const result = await this.send<{ data: string }>(
      'Page.captureScreenshot',
      {
        format,
        quality: format === 'jpeg' ? 85 : undefined,
        clip: { x: 0, y: 0, width, height, scale: 1 },
        captureBeyondViewport: true,
      },
      timeout,
    )
    return result.data
  }

  async setSize(width: number, height: number, timeout?: number) {
    await this.send(
      'Emulation.setDeviceMetricsOverride',
      { width, height, deviceScaleFactor: 1, mobile: false },
      timeout,
    )
  }

  async close() {
    this.#closed = true
    tabs.delete(this)
    if (this.#connection.closed) return
    await this.#connection.send('Target.closeTarget', { targetId: this.targetId }).catch(() => undefined)
  }
}

export async function openTab(url: string, width = 1280, height = 960) {
  const { connection } = await browser()
  const { targetId } = await connection.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await connection.send<{ sessionId: string }>('Target.attachToTarget', {
    targetId,
    flatten: true,
  })
  const tab = new Tab(connection, targetId, sessionId)
  tabs.add(tab)
  connection.on('Inspector.targetCrashed', (_params, session) => {
    if (session === sessionId) tab.crashed = true
  })
  try {
    await tab.send('Page.enable')
    await tab.send('Inspector.enable')
    await tab.setSize(width, height)
    await tab.send('Page.navigate', { url })
    const started = Date.now()
    for (;;) {
      const ready = await tab
        .send<{ result: { value?: unknown } }>('Runtime.evaluate', {
          expression: 'document.documentElement.dataset.agentReady === "true"',
          returnByValue: true,
        })
        .catch(() => null)
      if (ready?.result.value === true) break
      if (Date.now() - started > START_MS) throw new AgentError('The agent page did not load.')
      await wait(100)
    }
    return tab
  } catch (error) {
    await tab.close()
    throw error
  }
}

function browser(): Promise<Running> {
  lastUsed = Date.now()
  if (!running) {
    running = launch()
    running.catch(() => (running = null))
  }
  return running
}

async function launch(): Promise<Running> {
  const binary = chromium()
  if (!binary) throw new AgentError('No Chromium is installed on this server.')
  const dir = await mkdtemp(join(tmpdir(), 'fart-chromium-'))
  const env: Record<string, string> = { HOME: dir, TMPDIR: dir }
  for (const key of CHILD_ENV) if (process.env[key]) env[key] = process.env[key]!
  const spawned = spawn(
    binary,
    [
      '--headless=new',
      '--no-sandbox',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-sync',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-default-apps',
      '--disable-breakpad',
      '--mute-audio',
      '--hide-scrollbars',
      '--remote-debugging-address=127.0.0.1',
      '--remote-debugging-port=0',
      `--user-data-dir=${dir}`,
      'about:blank',
    ],
    { env, stdio: ['ignore', 'ignore', 'pipe'] },
  )
  let errors = ''
  spawned.stderr!.on('data', (chunk: Buffer) => (errors = (errors + chunk.toString('utf8')).slice(-4096)))
  const portFile = join(dir, 'DevToolsActivePort')
  const started = Date.now()
  while (!existsSync(portFile)) {
    if (spawned.exitCode !== null) throw new AgentError(`Chromium exited: ${errors.trim().split('\n').pop() ?? ''}`)
    if (Date.now() - started > START_MS) {
      spawned.kill('SIGKILL')
      throw new AgentError('Chromium did not start.')
    }
    await wait(100)
  }
  const [port, path] = readFileSync(portFile, 'utf8').trim().split('\n')
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`)
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true })
    ws.addEventListener('error', () => reject(new AgentError('Could not connect to Chromium.')), { once: true })
  })
  const connection = new Connection(ws)
  const result: Running = { child: spawned, connection, dir }
  child = spawned
  spawned.on('exit', (code, signal) => {
    if (child === spawned) child = null
    log('agent_browser_exit', { code, signal })
    connection.close()
    tabs.clear()
    if (running) void running.then((r) => r === result && (running = null)).catch(() => undefined)
    void rm(dir, { recursive: true, force: true })
  })
  log('agent_browser_started', { binary })
  return result
}

export function stopIfIdle() {
  if (!running || busy > 0 || Date.now() - lastUsed < IDLE_MS) return
  void stop()
}

setInterval(stopIfIdle, 30_000).unref()

// Closes Chromium, waiting a few seconds for it to exit before killing it.
export async function stop() {
  const current = running
  running = null
  tabs.clear()
  const browser = await current?.catch(() => null)
  if (!browser) return
  const { child, connection } = browser
  connection.close()
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise((resolve) => child.once('exit', resolve))
  child.kill('SIGTERM')
  await Promise.race([exited, wait(5000)])
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
}

// Chromium would outlive the server if the server died without stopping it.
let child: ChildProcess | null = null
process.on('exit', () => child?.kill('SIGKILL'))

export function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function executable(file: string) {
  try {
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}
