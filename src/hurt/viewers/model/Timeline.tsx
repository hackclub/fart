import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import HurtIcon, { type HurtIconName } from '../../ui/HurtIcon'
import { ToolButton } from '../../ui/parts'
import type { ModelSketch, ModelTimeline } from './analyze'

const ICONS: Record<string, HurtIconName> = {
  sketch: 'sketch',
  extrude: 'extrude',
  revolve: 'revolve',
  sweep: 'sweep',
  loft: 'loft',
  fillet: 'fillet',
  chamfer: 'chamfer',
  shell: 'shell',
  hole: 'hole',
  thread: 'thread',
  combine: 'combine',
  split: 'split',
  move: 'move',
  mirror: 'mirror',
  pattern: 'pattern',
  component: 'cube',
  joint: 'joint',
  plane: 'plane',
  base: 'base',
  emboss: 'emboss',
  remove: 'remove',
  copy: 'copy',
  scale: 'scale',
  canvas: 'image',
  primitive: 'primitive',
}

const when = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const CELL = 22
const TOGGLE = 36
const PLAY_MS = 400
const CURVE_MS = 60
const LONGEST_DRAWING_MS = 2000

export function drawingTime(sketch: ModelSketch | null) {
  return sketch ? Math.min(LONGEST_DRAWING_MS, sketch.ends.length * CURVE_MS) : 0
}

type Item = { step: number } | { group: number; name: string; start: number; end: number }

function layout(timeline: ModelTimeline) {
  const items: Item[] = []
  const groups = [...timeline.groups].sort((a, b) => a.start - b.start)
  for (let step = 0, next = 0; step < timeline.steps.length; ) {
    while (next < groups.length && groups[next].start < step) next++
    const group = groups[next]
    if (group?.start === step) {
      items.push({ group: next, ...group })
      step = group.end + 1
    } else items.push({ step: step++ })
  }
  return items
}

function positions(items: Item[], open: Set<number>) {
  const ends: number[] = []
  let x = 0
  for (const item of items) {
    if ('step' in item) ends.push((x += CELL))
    else {
      const size = item.end - item.start + 1
      const expanded = open.has(item.group)
      for (let k = 1; k <= size; k++) ends.push(x + (expanded ? TOGGLE + CELL * k : (TOGGLE * k) / size))
      x = ends[ends.length - 1]
    }
  }
  return ends
}

export default function Timeline({
  timeline,
  step,
  onStep,
  status,
}: {
  timeline: ModelTimeline
  step: number
  onStep: (step: number, playing?: boolean) => void
  status: string | null
}) {
  const [open, setOpen] = useState<Set<number>>(new Set())
  const [playing, setPlaying] = useState(false)
  const track = useRef<HTMLDivElement>(null)
  const strip = useRef<HTMLDivElement>(null)
  const items = useMemo(() => layout(timeline), [timeline])
  const ends = useMemo(() => positions(items, open), [items, open])
  const last = timeline.steps.length - 1
  const time = timeline.times[step]
  const marker = ends[step]

  useEffect(() => {
    const el = track.current!
    const reveal = () => {
      if (marker + CELL > el.scrollLeft + el.clientWidth) el.scrollLeft = marker + CELL - el.clientWidth
      else if (marker - CELL * 2 < el.scrollLeft) el.scrollLeft = marker - CELL * 2
    }
    const observer = new ResizeObserver(reveal)
    observer.observe(el)
    return () => observer.disconnect()
  }, [marker])

  useEffect(() => {
    const el = track.current!
    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX) || el.scrollWidth <= el.clientWidth) return
      e.preventDefault()
      el.scrollLeft += e.deltaY * (e.deltaMode === WheelEvent.DOM_DELTA_LINE ? CELL : 1)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  useEffect(() => {
    if (!playing) return
    if (step >= last) return setPlaying(false)
    const timer = setTimeout(() => onStep(step + 1, true), PLAY_MS + drawingTime(timeline.sketches[step]))
    return () => clearTimeout(timer)
  }, [playing, step, last, onStep, timeline])

  const go = (to: number) => {
    setPlaying(false)
    onStep(Math.min(last, Math.max(0, to)))
  }

  const play = () => {
    if (!playing && step === last) onStep(0, true)
    setPlaying(!playing)
  }

  const drag = (e: PointerEvent) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
    const x = e.clientX - strip.current!.getBoundingClientRect().left
    let to = 0
    while (to < last && x > (ends[to] + ends[to + 1]) / 2) to++
    if (to !== step) go(to)
  }

  const onKey = (e: KeyboardEvent) => {
    const to = { ArrowLeft: step - 1, ArrowRight: step + 1, Home: 0, End: last }[e.key]
    if (to === undefined) return
    e.preventDefault()
    e.stopPropagation()
    go(to)
  }

  const describe = (i: number) => {
    const at = timeline.times[i]
    const missing = timeline.sketches[i]?.missing
    return [
      timeline.steps[i],
      at !== null && when.format(at),
      missing && `${missing} projected ${missing === 1 ? 'curve is' : 'curves are'} not shown`,
    ]
      .filter(Boolean)
      .join(' · ')
  }

  const button = (i: number) => (
    <button
      key={i}
      type="button"
      className={`hurt-timeline__step${i > step ? ' is-ahead' : ''}`}
      title={describe(i)}
      aria-label={describe(i)}
      aria-current={i === step ? 'step' : undefined}
      onClick={() => go(i)}
    >
      <HurtIcon name={ICONS[timeline.kinds[i]] ?? 'feature'} />
    </button>
  )

  return (
    <div className="hurt-timeline">
      <div className="hurt-timeline__controls">
        <ToolButton icon="first" label="First step" disabled={step === 0} onClick={() => go(0)} />
        <ToolButton icon="back" label="Previous step" disabled={step === 0} onClick={() => go(step - 1)} />
        <ToolButton icon={playing ? 'pause' : 'play'} label={playing ? 'Pause' : 'Play'} onClick={play} />
        <ToolButton icon="next" label="Next step" disabled={step === last} onClick={() => go(step + 1)} />
        <ToolButton icon="last" label="Last step" disabled={step === last} onClick={() => go(last)} />
      </div>
      <div ref={track} className="hurt-timeline__track">
        <div ref={strip} className="hurt-timeline__strip" style={{ width: ends[last] + CELL / 2 }}>
          {items.map((item) => {
            if ('step' in item) return button(item.step)
            const expanded = open.has(item.group)
            return (
              <div key={`group-${item.group}`} className={`hurt-timeline__group${expanded ? ' is-open' : ''}`}>
                <button
                  type="button"
                  className={`hurt-timeline__step hurt-timeline__toggle${item.start > step ? ' is-ahead' : ''}`}
                  title={`${item.name} (${item.end - item.start + 1} steps)`}
                  aria-label={`${item.name}, ${expanded ? 'collapse' : 'expand'}`}
                  aria-expanded={expanded}
                  onClick={() =>
                    setOpen((current) => {
                      const next = new Set(current)
                      if (!next.delete(item.group)) next.add(item.group)
                      return next
                    })
                  }
                >
                  <HurtIcon name="group" />
                  <HurtIcon name={expanded ? 'minus' : 'plus'} className="hurt-timeline__sign" />
                </button>
                {expanded && Array.from({ length: item.end - item.start + 1 }, (_, k) => button(item.start + k))}
              </div>
            )
          })}
          <div
            className="hurt-timeline__marker"
            style={{ left: marker }}
            role="slider"
            tabIndex={0}
            title="Drag to roll the design back"
            aria-label="Timeline marker"
            aria-valuemin={1}
            aria-valuemax={last + 1}
            aria-valuenow={step + 1}
            aria-valuetext={describe(step)}
            onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
            onPointerMove={drag}
            onKeyDown={onKey}
          />
        </div>
      </div>
      <div className="hurt-timeline__label" title={status ? `${status} · ${describe(step)}` : describe(step)}>
        <span className="hurt-timeline__name">{timeline.steps[step]}</span>
        {(status || time !== null) && <span className="hurt-timeline__time">{status ?? when.format(time!)}</span>}
        <span>
          {step + 1}/{timeline.steps.length}
        </span>
      </div>
    </div>
  )
}
