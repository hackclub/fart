import { useCallback, useEffect, useMemo, useRef } from 'react'
import { fitView, toWorld, type View } from './render'
import type { Bounds } from './model'

export interface StageSurface {
  resize(width: number, height: number): void
  keepFrame(): void
  keepOverview(view: View, draw: (view: View) => void): void
  drawKept(view: View, background: string): boolean
  width: number
  height: number
}

interface StageOptions {
  surface: StageSurface | null
  bounds: Bounds | null
  flipped: boolean
  background: string
  draw: (view: View) => void
  onClick?: (x: number, y: number, view: View) => void
  onHover?: (x: number, y: number, view: View) => void
}

const SLOW_FRAME_MS = 24
const SETTLE_MS = 140
const OVERVIEW_MS = 400
const CLICK_SLOP = 4

// Pan, zoom and pinch for a canvas. A frame that took too long is not redrawn during the gesture: the last full frame
// is scaled into place instead, over a picture of the whole design for the edges, and the design is drawn again once
// the pointer rests.
export function useStage(canvas: React.RefObject<HTMLCanvasElement | null>, options: StageOptions) {
  const opts = useRef(options)
  opts.current = options
  const view = useRef<View | null>(null)
  const frame = useRef(0)
  const settle = useRef(0)
  const slow = useRef(false)
  const overview = useRef({ stale: true, timer: 0 })
  const moving = useRef(false)
  // Still showing the whole design as fitted, so a resize fits it again rather than keeping the old pan.
  const fitted = useRef(false)
  const size = useRef({ width: 0, height: 0 })

  const paint = useCallback((quick: boolean) => {
    const { surface, draw, background } = opts.current
    if (!surface || !view.current) return
    if (quick && slow.current && surface.drawKept(view.current, background)) return
    const start = performance.now()
    draw(view.current)
    slow.current = performance.now() - start > SLOW_FRAME_MS
    // A design can be quick zoomed in and slow zoomed out, so the overview is kept whenever the design changes.
    if (moving.current) {
      if (slow.current) surface.keepFrame()
    } else if (overview.current.stale) {
      window.clearTimeout(overview.current.timer)
      overview.current.timer = window.setTimeout(() => {
        const { surface, bounds, draw } = opts.current
        if (moving.current || !surface || !bounds || !view.current) return
        surface.keepOverview(fitView(bounds, surface.width, surface.height, view.current.flipped), draw)
        overview.current.stale = false
      }, OVERVIEW_MS)
    }
  }, [])

  const request = useCallback(
    (quick = false) => {
      if (!quick) overview.current.stale = true
      cancelAnimationFrame(frame.current)
      frame.current = requestAnimationFrame(() => paint(quick))
      if (quick) {
        window.clearTimeout(settle.current)
        settle.current = window.setTimeout(() => {
          moving.current = false
          paint(false)
        }, SETTLE_MS)
      }
    },
    [paint],
  )

  const fit = useCallback(() => {
    const { surface, bounds, flipped } = opts.current
    if (!surface || !bounds || !canvas.current) return
    const rect = canvas.current.getBoundingClientRect()
    view.current = fitView(bounds, rect.width, rect.height, flipped)
    fitted.current = true
    request()
  }, [canvas, request])

  const startGesture = useCallback(() => {
    fitted.current = false
    if (moving.current) return
    moving.current = true
    if (slow.current) opts.current.surface?.keepFrame()
  }, [])

  const zoomAt = useCallback(
    (sx: number, sy: number, factor: number) => {
      const v = view.current
      const surface = opts.current.surface
      if (!v || !surface) return
      startGesture()
      const zoom = Math.max(1e-3, Math.min(1e5, v.zoom * factor))
      const real = zoom / v.zoom
      const x = v.flipped ? surface.width - sx : sx
      view.current = { ...v, zoom, panX: x - (x - v.panX) * real, panY: sy - (sy - v.panY) * real }
      request(true)
    },
    [request, startGesture],
  )

  const panBy = useCallback(
    (dx: number, dy: number) => {
      const v = view.current
      if (!v) return
      startGesture()
      view.current = { ...v, panX: v.panX + (v.flipped ? -dx : dx), panY: v.panY + dy }
      request(true)
    },
    [request, startGesture],
  )

  useEffect(() => {
    const el = canvas.current
    const surface = options.surface
    if (!el || !surface) return
    const observer = new ResizeObserver(() => {
      const rect = el.getBoundingClientRect()
      const before = size.current
      size.current = { width: rect.width, height: rect.height }
      surface.resize(rect.width, rect.height)
      const v = view.current
      if (!v || fitted.current) fit()
      else {
        // Keep what was in the middle in the middle.
        view.current = {
          ...v,
          panX: v.panX + (rect.width - before.width) / 2,
          panY: v.panY + (rect.height - before.height) / 2,
        }
        request()
      }
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [canvas, options.surface, fit, request])

  useEffect(() => {
    const el = canvas.current
    if (!el) return
    const pointers = new Map<number, { x: number; y: number }>()
    let down: { x: number; y: number; id: number } | null = null
    let pinch = 0

    const local = (e: { clientX: number; clientY: number }) => {
      const rect = el.getBoundingClientRect()
      return { x: e.clientX - rect.left, y: e.clientY - rect.top }
    }

    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const p = local(e)
      if (e.shiftKey) {
        panBy(-(e.deltaY || e.deltaX), 0)
        return
      }
      const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1
      zoomAt(p.x, p.y, Math.exp((-e.deltaY * scale) / 500))
    }

    const onDown = (e: PointerEvent) => {
      if (e.button !== 0 && e.pointerType === 'mouse' && e.button !== 1) return
      el.setPointerCapture(e.pointerId)
      const p = local(e)
      pointers.set(e.pointerId, p)
      if (pointers.size === 1) down = { ...p, id: e.pointerId }
      else down = null
      if (pointers.size === 2) {
        const [a, b] = [...pointers.values()]
        pinch = Math.hypot(a.x - b.x, a.y - b.y)
      }
    }

    const onMove = (e: PointerEvent) => {
      const p = local(e)
      const before = pointers.get(e.pointerId)
      if (!before) {
        if (view.current && opts.current.onHover) opts.current.onHover(p.x, p.y, view.current)
        return
      }
      pointers.set(e.pointerId, p)
      if (pointers.size === 2) {
        const [a, b] = [...pointers.values()]
        const distance = Math.hypot(a.x - b.x, a.y - b.y)
        if (pinch > 0) zoomAt((a.x + b.x) / 2, (a.y + b.y) / 2, distance / pinch)
        pinch = distance
        panBy((p.x - before.x) / 2, (p.y - before.y) / 2)
        return
      }
      if (down && Math.hypot(p.x - down.x, p.y - down.y) < CLICK_SLOP) return
      if (down) down = null
      panBy(p.x - before.x, p.y - before.y)
    }

    const onUp = (e: PointerEvent) => {
      const p = local(e)
      if (down && down.id === e.pointerId && view.current && opts.current.onClick)
        opts.current.onClick(p.x, p.y, view.current)
      pointers.delete(e.pointerId)
      down = null
      if (pointers.size < 2) pinch = 0
    }

    el.addEventListener('wheel', onWheel, { passive: false })
    el.addEventListener('pointerdown', onDown)
    el.addEventListener('pointermove', onMove)
    el.addEventListener('pointerup', onUp)
    el.addEventListener('pointercancel', onUp)
    return () => {
      el.removeEventListener('wheel', onWheel)
      el.removeEventListener('pointerdown', onDown)
      el.removeEventListener('pointermove', onMove)
      el.removeEventListener('pointerup', onUp)
      el.removeEventListener('pointercancel', onUp)
    }
  }, [canvas, panBy, zoomAt])

  useEffect(
    () => () => {
      cancelAnimationFrame(frame.current)
      window.clearTimeout(settle.current)
      window.clearTimeout(overview.current.timer)
    },
    [],
  )

  const zoomTo = useCallback(
    (bounds: Bounds, margin = 0.3) => {
      const el = canvas.current
      if (!el || !view.current) return
      const rect = el.getBoundingClientRect()
      const framed = fitView(bounds, rect.width, rect.height, view.current.flipped, margin)
      view.current = { ...framed, zoom: Math.min(framed.zoom, view.current.zoom * 8) }
      fitted.current = false
      const cx = (bounds.minX + bounds.maxX) / 2
      const cy = (bounds.minY + bounds.maxY) / 2
      view.current.panX = rect.width / 2 - cx * view.current.zoom
      view.current.panY = rect.height / 2 - cy * view.current.zoom
      request()
    },
    [canvas, request],
  )

  const setFlipped = useCallback(
    (flipped: boolean) => {
      if (!view.current) return
      view.current = { ...view.current, flipped }
      request()
    },
    [request],
  )

  const world = useCallback(
    (sx: number, sy: number) => (view.current ? toWorld(view.current, opts.current.surface?.width ?? 0, sx, sy) : null),
    [],
  )

  const zoomBy = useCallback(
    (factor: number) => {
      const el = canvas.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      zoomAt(rect.width / 2, rect.height / 2, factor)
    },
    [canvas, zoomAt],
  )

  // One object for as long as its functions last, so effects that use the stage don't run again on every render.
  return useMemo(
    () => ({ request, fit, zoomTo, zoomBy, setFlipped, world, view }),
    [request, fit, zoomTo, zoomBy, setFlipped, world, view],
  )
}
