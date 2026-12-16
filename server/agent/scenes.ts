import { AgentError, openTab, wait, type Tab } from './browser.ts'
import type { Opened } from './repo.ts'
import { log } from '../http.ts'
import * as memory from '../memory.ts'

// Each open model lives in its own tab, so a reviewer's agent can render it many ways without reloading it.
// The view tab draws any file with FART's own viewer and rasterises SVGs.

const MODEL_TABS = Number(process.env.AGENT_MODEL_TABS ?? 2)
// Callers reach FART through an ingress that drops requests after 50 s (HAProxy's default), so no call waits longer than this.
export const WAIT_MS = Number(process.env.AGENT_WAIT_SECONDS ?? 25) * 1000
const VIEW_SETTLE_MS = 1200
// How long a file drawing waits for the shared view tab, and how long it may then hold it: up to WAIT_MS to settle
// plus the screenshot. 15 s in line plus a 30 s drawing stays under the ingress's 50 s. Alone a file draws in 2-5 s,
// but under load one drawing stalled the tab for up to 180 s while every drawing behind it waited, so a drawing
// past its limit closes the tab (stopping its renderer) and the agent is told to call again.
const VIEW_LINE_MS = 15_000
const DRAW_MS = WAIT_MS + 5000
const SHOT_MS = 5000

interface ModelStatus {
  state: 'idle' | 'loading' | 'ready' | 'failed'
  message?: string
  progress?: number | null
  error?: string
}

const models = new Map<string, Promise<Tab>>()
// A tab is kept while a call uses it, while its model is still loading (the agent was told to call again) and for a
// while after its last call (the agent is between turns), so concurrent reviews can hold more than MODEL_TABS; past
// MAX_TABS new models wait their turn.
const MAX_TABS = Math.max(MODEL_TABS, Number(process.env.AGENT_MAX_MODEL_TABS ?? 6))
const KEEP_READY_MS = 120_000
const KEEP_LOADING_MS = 180_000
// Opening a model takes a whole core (OpenCascade's wasm reader is single-threaded), so past one per core every
// model opens slower and none is ready sooner. New models wait their turn in order of first asking.
const MODEL_LOADS = Number(process.env.AGENT_MODEL_LOADS ?? 2)
// Memory an opening model reserves until it has opened. Production averaged ~0.65 GB per open model (4.3 GB with six
// tabs) and an 814-part Fusion assembly took 1.7 GB.
const MODEL_MEMORY = Number(process.env.AGENT_MODEL_MEMORY_MB ?? 1024) * 1024 * 1024
const loads = new Map<string, { tab: Promise<Tab>; memory: memory.Reservation }>()
const asked = new Map<string, number>()
const asking = new Map<string, number>()
const users = new Map<string, number>()
const lastUsed = new Map<string, number>()
const ready = new Set<string>()
let viewTab: Promise<Tab> | null = null

function pageUrl() {
  const url = process.env.AGENT_PAGE_URL
  if (!url) throw new AgentError("Rendering for agents isn't set up on this server.")
  return url
}

export function modelKey(opened: Opened, path: string) {
  return `${opened.snapshot.repo}@${opened.snapshot.sha}:${path}`
}

async function modelTab(
  opened: Opened,
  path: string,
  started: number,
): Promise<{ key: string; tab: Tab } | 'busy' | 'memory'> {
  const key = modelKey(opened, path)
  const existing = models.get(key)
  if (existing) {
    const tab = await existing.catch(() => null)
    if (tab?.alive) {
      models.delete(key)
      models.set(key, existing)
      return { key, tab }
    }
    forget(key)
  }
  const granted = await turn(key, started)
  if (granted === 'opened') return modelTab(opened, path, started)
  if (typeof granted === 'string') return granted
  const created = openTab(pageUrl())
  models.set(key, created)
  loads.set(key, { tab: created, memory: granted })
  lastUsed.set(key, Date.now())
  created.catch(() => forget(key))
  const tab = await created
  try {
    await tab.call('openModel', { key, snapshot: opened.snapshot, path })
  } catch (error) {
    forget(key)
    void tab.close()
    throw error
  }
  void watchLoad(key, created, tab)
  return { key, tab }
}

// Waits until fewer than MODEL_LOADS models are opening, fewer than MAX_TABS are open and the server can spare
// MODEL_MEMORY, behind callers that asked first, and reserves that memory. A caller that runs out of time keeps its
// place for its next call, but only callers waiting now hold others up.
async function turn(key: string, started: number): Promise<memory.Reservation | 'opened' | 'busy' | 'memory'> {
  asking.set(key, (asking.get(key) ?? 0) + 1)
  try {
    for (;;) {
      const now = Date.now()
      asked.set(key, now)
      for (const [k, at] of asked) if (now - at > KEEP_READY_MS) asked.delete(k)
      if (models.has(key)) return 'opened'
      const roomy = memory.fits(MODEL_MEMORY)
      trim(!roomy || memory.short())
      let ahead = 0
      for (const k of asked.keys()) {
        if (k === key) break
        if (asking.get(k)) ahead++
      }
      const free = ahead < Math.min(MODEL_LOADS - loads.size, MAX_TABS - models.size)
      if (free && roomy) {
        asked.delete(key)
        return memory.reserve(MODEL_MEMORY)
      }
      if (now - started > WAIT_MS) {
        if (!free) return 'busy'
        log('agent_model_waiting_for_memory', { key, ...memory.status() })
        return 'memory'
      }
      await wait(400)
    }
  } finally {
    const left = (asking.get(key) ?? 1) - 1
    if (left) asking.set(key, left)
    else asking.delete(key)
  }
}

// Holds the model's opening slot until it has opened or failed, whether or not an agent is still asking about it.
async function watchLoad(key: string, created: Promise<Tab>, tab: Tab) {
  try {
    while (tab.alive && models.get(key) === created) {
      const { state } = await tab.call<ModelStatus>('status')
      if (state === 'ready') ready.add(key)
      if (state !== 'loading') return
      await wait(1000)
    }
  } catch {
    // The tab closed or crashed; its slot is free either way.
  } finally {
    if (loads.get(key)?.tab === created) unload(key)
  }
}

function unload(key: string) {
  loads.get(key)?.memory.release()
  loads.delete(key)
}

function forget(key: string) {
  models.delete(key)
  unload(key)
  ready.delete(key)
  lastUsed.delete(key)
}

function evictable(key: string) {
  if (users.get(key)) return false
  return Date.now() - (lastUsed.get(key) ?? 0) > (ready.has(key) ? KEEP_READY_MS : KEEP_LOADING_MS)
}

// Closes idle model tabs past MODEL_TABS, or every idle one while work is waiting for memory.
function trim(force = memory.short()) {
  for (const [key, tab] of models) {
    if (models.size <= MODEL_TABS && !force) return
    if (!evictable(key)) continue
    forget(key)
    void tab.then((t) => t.close()).catch(() => undefined)
  }
}

setInterval(() => memory.short() && trim(), 5000).unref()

export async function useModel<T>(
  opened: Opened,
  path: string,
  work: (ready: { key: string; tab: Tab }) => Promise<T>,
) {
  const key = modelKey(opened, path)
  users.set(key, (users.get(key) ?? 0) + 1)
  try {
    const ready = await readyModel(opened, path)
    return 'pending' in ready ? ready.pending : await work(ready)
  } finally {
    if (models.has(key)) lastUsed.set(key, Date.now())
    const left = (users.get(key) ?? 1) - 1
    if (left) users.set(key, left)
    else users.delete(key)
    trim()
  }
}

type Ready = { key: string; tab: Tab } | { pending: string }

// Waits for the model to open, up to a limit; past it the model keeps loading and the agent is told to call again.
async function readyModel(opened: Opened, path: string): Promise<Ready> {
  const started = Date.now()
  const opening = await modelTab(opened, path, started)
  if (typeof opening === 'string')
    return {
      pending: `Waiting to open ${path}: ${opening === 'memory' ? "the server is short of memory while other reviews' models are open" : "the renderer is opening other reviews' models first"}. Your place in line is kept, so call the same tool again shortly.`,
    }
  const { key, tab } = opening
  for (;;) {
    if (!tab.alive) {
      forget(key)
      throw new AgentError('The renderer ran out of memory on this model. It may be too big to open on the server.')
    }
    const status = await tab.call<ModelStatus>('status')
    if (status.state === 'ready') {
      ready.add(key)
      return { key, tab }
    }
    if (status.state === 'failed') {
      forget(key)
      void tab.close()
      throw new AgentError(status.error ?? 'The model could not be opened.')
    }
    if (status.state === 'idle') await tab.call('openModel', { key, snapshot: opened.snapshot, path })
    if (Date.now() - started > WAIT_MS) {
      const progress = typeof status.progress === 'number' ? ` (${Math.round(status.progress * 100)}%)` : ''
      return {
        pending: `Still opening ${path}: ${status.message ?? 'loading'}${progress}. Big models can take a few minutes; it keeps loading in the background, so call the same tool again shortly.`,
      }
    }
    await wait(400)
  }
}

function view(): Promise<Tab> {
  if (!viewTab) {
    viewTab = openTab(pageUrl())
    viewTab.catch(() => (viewTab = null))
  }
  return viewTab.then(async (tab): Promise<Tab> => {
    if (tab.alive) return tab
    viewTab = null
    return view()
  })
}

// Waiting text for a file drawing that couldn't get the view tab in time.
export function viewBusy(path: string) {
  return `Waiting to draw ${path}: the renderer is drawing other reviews' files first, so call the same tool again shortly.`
}

// Text for a drawing that stalled past DRAW_MS.
export function viewStalled(path: string) {
  return `Still drawing ${path} after ${DRAW_MS / 1000} s while the server is busy; the renderer was reset, so call the same tool again shortly.`
}

const GONE = Symbol('gone')

// Runs work on the view tab in turn, moving to a fresh tab if a stalled drawing closed this one while the work
// waited. Null if its turn didn't come by `line`.
async function onViewTab<T>(work: (tab: Tab) => Promise<T>, line?: number): Promise<T | null> {
  for (;;) {
    const tab = await view()
    const run = (): Promise<T | typeof GONE> => (tab.alive ? work(tab) : Promise.resolve(GONE))
    const result = line === undefined ? await tab.exclusive(run) : await tab.exclusive(run, line)
    if (result !== GONE) return result as T | null
  }
}

// Runs one step of a drawing within its deadline; past it the tab is closed so nothing waits behind the stall.
async function drawStep<T>(tab: Tab, deadline: number, what: string, path: string, step: (left: number) => Promise<T>) {
  try {
    return await step(Math.max(1, deadline - Date.now()))
  } catch (error) {
    if (Date.now() < deadline) throw error
    log('agent_view_stalled', { path, step: what })
    if (viewTab && (await viewTab.catch(() => null)) === tab) viewTab = null
    void tab.close()
    return GONE
  }
}

// 'busy' if the view tab stayed busy with other reviews' files for VIEW_LINE_MS, 'stalled' if the drawing ran past
// DRAW_MS.
export async function drawFile(opened: Opened, path: string, width: number, height: number, raw: boolean) {
  const line = Date.now() + VIEW_LINE_MS
  const result = await onViewTab(async (tab) => {
    const deadline = Date.now() + DRAW_MS
    if ((await drawStep(tab, deadline, 'size', path, (left) => tab.setSize(width, height, left))) === GONE)
      return 'stalled' as const
    const shown = await drawStep(tab, deadline, 'view', path, (left) =>
      tab.callWithin(left, 'view', { snapshot: opened.snapshot, path, raw, width, height }),
    )
    if (shown === GONE) return 'stalled' as const
    const started = Date.now()
    let quietSince = 0
    let last: { busy: string | null; error: string | null; text: string } = { busy: 'Loading', error: null, text: '' }
    for (;;) {
      await wait(250)
      const status = await drawStep(tab, deadline, 'status', path, (left) =>
        tab.callWithin<typeof last>(left, 'viewStatus'),
      )
      if (status === GONE) return 'stalled' as const
      last = status
      if (last.busy) quietSince = 0
      else if (!quietSince) quietSince = Date.now()
      if (quietSince && Date.now() - quietSince > VIEW_SETTLE_MS) break
      if (Date.now() - started > WAIT_MS || deadline - Date.now() < SHOT_MS) break
    }
    const image = await drawStep(tab, deadline, 'screenshot', path, (left) =>
      tab.screenshot(width, height, 'png', left),
    )
    if (image === GONE) return 'stalled' as const
    return { image, status: last, timedOut: !!last.busy }
  }, line)
  return result ?? ('busy' as const)
}

export async function withViewTab<T>(work: (tab: Tab) => Promise<T>) {
  return (await onViewTab(work)) as T
}

// 'busy' if the view tab stayed busy with other reviews' files for VIEW_LINE_MS, 'stalled' if drawing ran past
// DRAW_MS.
export async function rasterize(path: string, svg: string, width: number, height: number, crop = false) {
  const line = Date.now() + VIEW_LINE_MS
  const result = await onViewTab(async (tab) => {
    const data = await drawStep(tab, Date.now() + DRAW_MS, 'rasterize', path, (left) =>
      tab.callWithin<string>(left, 'rasterize', { svg, width, height, background: '#ffffff', crop }),
    )
    return data === GONE ? ('stalled' as const) : data
  }, line)
  return result ?? ('busy' as const)
}
