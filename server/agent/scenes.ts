import { AgentError, openTab, wait, type Tab } from './browser.ts'
import type { Opened } from './repo.ts'

// Each open model lives in its own tab, so a reviewer's agent can render it many ways without reloading it.
// The view tab draws any file with FART's own viewer and rasterises SVGs.

const MODEL_TABS = Number(process.env.AGENT_MODEL_TABS ?? 2)
// Callers reach FART through an ingress that drops requests after about a minute, so no call waits longer than this.
export const WAIT_MS = Number(process.env.AGENT_WAIT_SECONDS ?? 40) * 1000
const VIEW_SETTLE_MS = 1200

interface ModelStatus {
  state: 'idle' | 'loading' | 'ready' | 'failed'
  message?: string
  progress?: number | null
  error?: string
}

const models = new Map<string, Promise<Tab>>()
// Tool calls using each model; a tab in use is never closed, so concurrent reviews can briefly hold more than MODEL_TABS.
const users = new Map<string, number>()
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
    models.delete(key)
  }
  const created = openTab(pageUrl())
  models.set(key, created)
  trim()
  created.catch(() => models.delete(key))
  const tab = await created
  await tab.call('openModel', { key, snapshot: opened.snapshot, path })
  return { key, tab }
}

function trim() {
  for (const [key, tab] of models) {
    if (models.size <= MODEL_TABS) return
    if (users.get(key)) continue
    models.delete(key)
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
      models.delete(key)
      throw new AgentError('The renderer ran out of memory on this model. It may be too big to open on the server.')
    }
    const status = await tab.call<ModelStatus>('status')
    if (status.state === 'ready') return { key, tab }
    if (status.state === 'failed') {
      models.delete(key)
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

export async function rasterize(svg: string, width: number, height: number, crop = false) {
  const tab = await view()
  return tab.exclusive(() => tab.call<string>('rasterize', { svg, width, height, background: '#ffffff', crop }))
}
