import { connectDriver, type Driver } from './driver'
import { findGamepad, fitPressed, pushOf, readMotion } from './gamepad'
import { moveCamera, type SpaceView } from './view'

export type SpaceMouseState = 'idle' | 'offered' | 'connecting' | 'missing'

const REST_MS = 16
const LONGEST_STEP = 0.1
const ON_PURPOSE = 0.04
const WHEEL_MS = 150
const DRIVER_MS = 5000
const ASKING_MS = 120_000

const views: SpaceView[] = []
const listeners = new Set<() => void>()
let state: SpaceMouseState = 'idle'
let driver: Driver | null = null
let connecting = false
let dropped = false
let frame = 0
let timer = 0
let last = 0
let fitHeld = false
let inUse: SpaceView | null = null
let usedUntil = 0

// Lets a 3Dconnexion SpaceMouse move the view until the returned function is called. Views share the device, and the
// one last pointed at gets it.
export function attachSpaceMouse(view: SpaceView) {
  if (!views.length) listen(true)
  views.unshift(view)
  const choose = () => {
    if (views[0] === view) return
    views.splice(views.indexOf(view), 1)
    views.unshift(view)
    check()
  }
  view.element.addEventListener('pointerenter', choose)
  view.element.addEventListener('pointerdown', choose)
  check()
  void seekDriver()
  return () => {
    view.element.removeEventListener('pointerenter', choose)
    view.element.removeEventListener('pointerdown', choose)
    views.splice(views.indexOf(view), 1)
    check()
    if (!views.length) listen(false)
  }
}

export function spaceMouseState() {
  return state
}

export function onSpaceMouseState(listener: () => void) {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

export function connectSpaceMouse() {
  return connect(ASKING_MS, 'missing')
}

function listen(on: boolean) {
  const change = on ? 'addEventListener' : 'removeEventListener'
  window[change]('focus', refocus)
  window[change]('blur', check)
  window[change]('gamepadconnected', check)
  document[change]('visibilitychange', check)
}

function refocus() {
  check()
  if (dropped) void seekDriver()
}

function current() {
  if (document.hidden || !document.hasFocus()) return null
  return views.find((view) => view.element.clientWidth > 0) ?? null
}

function check() {
  cancelAnimationFrame(frame)
  window.clearTimeout(timer)
  const view = current()
  driver?.focus(view)
  const pad = view && !driver ? findGamepad() : null
  if (!view || !pad) {
    last = 0
    fitHeld = false
    return
  }
  const pressed = fitPressed(pad)
  if (pressed && !fitHeld) view.fit()
  fitHeld = pressed
  if (pushOf(pad) > ON_PURPOSE) use(view)
  const motion = readMotion(pad)
  if (motion.move.lengthSq() + motion.turn.lengthSq() === 0) {
    last = 0
    timer = window.setTimeout(check, REST_MS)
    return
  }
  const now = performance.now()
  if (last) moveCamera(view, motion, Math.min((now - last) / 1000, LONGEST_STEP))
  last = now
  frame = requestAnimationFrame(check)
}

// 3DxWare also turns the cap into wheel events for pages, which would zoom the view a second time.
function use(view: SpaceView) {
  if (!inUse) window.addEventListener('wheel', dropWheel, { capture: true, passive: false })
  inUse = view
  usedUntil = performance.now() + WHEEL_MS
}

function dropWheel(event: WheelEvent) {
  if (performance.now() > usedUntil) {
    window.removeEventListener('wheel', dropWheel, { capture: true })
    inUse = null
  } else if (inUse?.element.contains(event.target as Node)) {
    event.preventDefault()
    event.stopImmediatePropagation()
  }
}

async function seekDriver() {
  if (driver || connecting) return
  const access = await driverAccess()
  if (access === 'yes') await connect(DRIVER_MS, 'idle')
  else if (access === 'ask' && state === 'idle') setState('offered')
}

async function connect(timeout: number, otherwise: SpaceMouseState) {
  if (driver || connecting) return
  connecting = true
  if (otherwise === 'missing') setState('connecting')
  try {
    driver = await connectDriver({ view: current, used: use, closed: lost }, timeout)
    dropped = false
    setState('idle')
  } catch {
    setState(otherwise)
  }
  connecting = false
  check()
}

function lost() {
  driver = null
  dropped = true
  check()
}

function setState(next: SpaceMouseState) {
  state = next
  for (const listener of listeners) listener()
}

// Chromium lists the device as a gamepad, except on a Mac, where 3DxWare keeps it to itself. Chromium asks before a page
// may reach 3DxWare, which nobody without a SpaceMouse should be asked, so there it waits for a click. Safari doesn't
// ask, and Firefox asks everyone.
async function driverAccess(): Promise<'yes' | 'ask' | 'no'> {
  const hints = (navigator as Navigator & { userAgentData?: { platform: string } }).userAgentData
  const platform = hints?.platform ?? navigator.platform
  const mac = /^mac/i.test(platform) && navigator.maxTouchPoints <= 1
  if (!mac && (hints || !/^win/i.test(platform))) return 'no'
  const permission = await permissionFor('loopback-network')
  if (permission === 'granted') return 'yes'
  if (permission === 'denied') return 'no'
  if (hints) return 'ask'
  return mac && permission === null && navigator.vendor.startsWith('Apple') ? 'yes' : 'no'
}

async function permissionFor(name: string) {
  try {
    return (await navigator.permissions.query({ name: name as PermissionName })).state
  } catch {
    return null
  }
}
