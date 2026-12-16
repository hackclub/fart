import { AgentError, openTab, wait, type Tab } from './browser.ts'
import type { Opened } from './repo.ts'

// Each open model lives in its own tab, so a reviewer's agent can render it many ways without reloading it.
// The view tab draws any file with FART's own viewer and rasterises SVGs.

const MODEL_TABS = Number(process.env.AGENT_MODEL_TABS ?? 2)
// Callers reach FART through an ingress that drops requests after 50 s (HAProxy's default), so no call waits longer than this.
export const WAIT_MS = Number(process.env.AGENT_WAIT_SECONDS ?? 25) * 1000
const VIEW_SETTLE_MS = 1200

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

async function modelTab(opened: Opened, path: string) {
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
  trim()
  if (models.size >= MAX_TABS)
    throw new AgentError('The renderer is busy with other reviews right now. Call this tool again in a minute.')
  const created = openTab(pageUrl())
  models.set(key, created)
  lastUsed.set(key, Date.now())
  created.catch(() => forget(key))
  const tab = await created
  await tab.call('openModel', { key, snapshot: opened.snapshot, path })
  return { key, tab }
}

function forget(key: string) {
  models.delete(key)
  ready.delete(key)
  lastUsed.delete(key)
}

function evictable(key: string) {
  if (users.get(key)) return false
  return Date.now() - (lastUsed.get(key) ?? 0) > (ready.has(key) ? KEEP_READY_MS : KEEP_LOADING_MS)
}

function trim() {
  for (const [key, tab] of models) {
    if (models.size <= MODEL_TABS) return
    if (!evictable(key)) continue
    forget(key)
    void tab.then((t) => t.close()).catch(() => undefined)
  }
}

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
  const { key, tab } = await modelTab(opened, path)
  const started = Date.now()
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

export async function drawFile(opened: Opened, path: string, width: number, height: number, raw: boolean) {
  const tab = await view()
  return tab.exclusive(async () => {
    await tab.setSize(width, height)
    await tab.call('view', { snapshot: opened.snapshot, path, raw, width, height })
    const started = Date.now()
    let quietSince = 0
    let last: { busy: string | null; error: string | null; text: string } = { busy: 'Loading', error: null, text: '' }
    for (;;) {
      await wait(250)
      last = await tab.call('viewStatus')
      if (last.busy) quietSince = 0
      else if (!quietSince) quietSince = Date.now()
      if (quietSince && Date.now() - quietSince > VIEW_SETTLE_MS) break
      if (Date.now() - started > WAIT_MS) break
    }
    const image = await tab.screenshot(width, height)
    return { image, status: last, timedOut: !!last.busy }
  })
}

export async function withViewTab<T>(work: (tab: Tab) => Promise<T>) {
  const tab = await view()
  return tab.exclusive(() => work(tab))
}

export async function rasterize(svg: string, width: number, height: number, crop = false) {
  const tab = await view()
  return tab.exclusive(() => tab.call<string>('rasterize', { svg, width, height, background: '#ffffff', crop }))
}
