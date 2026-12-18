import { useEffect, useMemo, useRef, useState } from 'react'
import { compileSheet } from './compile'
import { emptyBounds, hasArea, shapeBounds, type Bounds, type Marker, type Schematic } from './model'
import type { FocusPoint } from './BoardPane'
import { SCHEMATIC_BACKGROUND } from './palette'
import { pickSheet } from './pick'
import { SheetCanvas } from './render'
import { useStage } from './useStage'
import { MeasureReadout, addMeasurePoint, type MeasurePoint } from '../ui/Measure'

const NO_MARKERS: Marker[] = []

function depth(schematic: Schematic, index: number) {
  let d = 0
  for (let i = schematic.sheets[index].parent; i >= 0 && d < 32; i = schematic.sheets[i].parent) d++
  return d
}

// Sheets in hierarchy order: each sheet followed by the sheets placed in it.
function treeOrder(schematic: Schematic) {
  const children = new Map<number, number[]>()
  schematic.sheets.forEach((s, i) => children.set(s.parent, [...(children.get(s.parent) ?? []), i]))
  const out: number[] = []
  const seen = new Set<number>()
  const walk = (parent: number) => {
    for (const i of children.get(parent) ?? []) {
      if (seen.has(i)) continue
      seen.add(i)
      out.push(i)
      walk(i)
    }
  }
  walk(-1)
  schematic.sheets.forEach((_, i) => !seen.has(i) && out.push(i))
  return out
}

export default function SheetPane({
  schematic,
  sheet,
  onSheet,
  markers = NO_MARKERS,
  focus,
  measuring = false,
}: {
  schematic: Schematic
  sheet: number
  onSheet: (index: number) => void
  markers?: Marker[]
  focus?: FocusPoint | null
  measuring?: boolean
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const current = schematic.sheets[sheet]
  const chunks = useMemo(() => compileSheet(current), [current])
  const [surface, setSurface] = useState<SheetCanvas | null>(null)
  const [symbol, setSymbol] = useState<number | null>(null)
  const [side, setSide] = useState<'sheets' | 'symbols'>(schematic.sheets.length > 1 ? 'sheets' : 'symbols')
  const [filter, setFilter] = useState('')
  const [points, setPoints] = useState<MeasurePoint[]>([])
  // A symbol chosen from the list on another sheet, selected once that sheet is drawn.
  const pending = useRef<number | null>(null)
  const zoomTarget = useRef<number | null>(null)

  useEffect(() => {
    if (!canvas.current) return
    setSurface(new SheetCanvas(canvas.current, chunks))
    zoomTarget.current = pending.current
    setSymbol(pending.current)
    pending.current = null
    setPoints([])
  }, [chunks])

  useEffect(() => {
    if (!measuring) setPoints([])
  }, [measuring])

  const bounds = useMemo<Bounds>(() => {
    if (current.paper) return { minX: 0, minY: 0, maxX: current.paper.width, maxY: current.paper.height }
    if (hasArea(current.bounds)) return current.bounds
    const b = emptyBounds()
    for (const s of current.shapes) shapeBounds(s.shape, b)
    return hasArea(b) ? b : { minX: 0, minY: 0, maxX: 100, maxY: 100 }
  }, [current])

  const selected = symbol !== null ? current.symbols[symbol] : null

  const stage = useStage(canvas, {
    surface,
    bounds,
    flipped: false,
    background: SCHEMATIC_BACKGROUND,
    draw: (view) =>
      surface?.render({ view, highlight: null, boxes: selected ? [selected.bbox] : [], markers, measure: points }),
    onClick: (sx, sy, view) => {
      const p = stage.world(sx, sy)
      if (!p) return
      if (measuring) {
        setPoints((current) => addMeasurePoint(current, p))
        return
      }
      const hit = pickSheet(current, p.x, p.y, 2 / view.zoom)
      if (hit.link && !hit.symbol) return onSheet(hit.link.sheet)
      setSymbol(hit.symbol)
    },
  })

  useEffect(() => {
    if (!surface) return
    const chosen = zoomTarget.current !== null ? current.symbols[zoomTarget.current] : null
    zoomTarget.current = null
    if (focus) stage.zoomTo({ minX: focus.x - 10, minY: focus.y - 10, maxX: focus.x + 10, maxY: focus.y + 10 })
    else if (chosen && hasArea(chosen.bbox)) stage.zoomTo(chosen.bbox, 0.35)
    else stage.fit()
  }, [stage, surface, focus])
  useEffect(() => stage.request(), [stage, selected, markers, points])

  const order = useMemo(() => treeOrder(schematic), [schematic])
  const query = filter.trim().toLowerCase()
  const symbolRows = useMemo(
    () =>
      schematic.sheets
        .flatMap((s, sheetIndex) => s.symbols.map((sym, index) => ({ sym, index, sheetIndex })))
        .filter(({ sym }) => sym.ref && !sym.ref.startsWith('#'))
        .sort((a, b) => a.sym.ref.localeCompare(b.sym.ref, undefined, { numeric: true })),
    [schematic],
  )
  const chooseSymbol = (sheetIndex: number, index: number) => {
    if (sheetIndex === sheet) {
      setSymbol(index)
      const b = current.symbols[index]?.bbox
      if (b && hasArea(b)) stage.zoomTo(b, 0.35)
      return
    }
    pending.current = index
    onSheet(sheetIndex)
  }

  return (
    <div className="hurt-pcb__body">
      <aside className="hurt-pcb__side" aria-label="Schematic">
        <div className="hurt-pcb__tabs" role="tablist">
          {schematic.sheets.length > 1 && (
            <button type="button" role="tab" aria-selected={side === 'sheets'} onClick={() => setSide('sheets')}>
              Sheets {schematic.sheets.length}
            </button>
          )}
          <button type="button" role="tab" aria-selected={side === 'symbols'} onClick={() => setSide('symbols')}>
            Symbols {symbolRows.length}
          </button>
        </div>
        {side === 'sheets' && schematic.sheets.length > 1 ? (
          order.map((i) => (
            <button
              key={i}
              type="button"
              className={i === sheet ? 'hurt-pcb__sheet is-active' : 'hurt-pcb__sheet'}
              style={{ paddingLeft: `${0.6 + depth(schematic, i) * 0.9}rem` }}
              onClick={() => onSheet(i)}
            >
              {schematic.sheets[i].name}
            </button>
          ))
        ) : (
          <>
            <input
              className="hurt-pcb__filter"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter symbols"
              aria-label="Filter symbols"
            />
            <ul className="hurt-pcb__list">
              {symbolRows
                .filter(({ sym }) => !query || [sym.ref, sym.value].some((t) => t?.toLowerCase().includes(query)))
                .map(({ sym, index, sheetIndex }) => (
                  <li key={`${sheetIndex}-${index}`}>
                    <button
                      type="button"
                      aria-pressed={sheetIndex === sheet && symbol === index}
                      onClick={() => chooseSymbol(sheetIndex, index)}
                    >
                      <span>{sym.ref}</span>
                      <span>
                        {sym.value}
                        {schematic.sheets.length > 1 ? ` · ${schematic.sheets[sheetIndex].name}` : ''}
                      </span>
                    </button>
                  </li>
                ))}
            </ul>
          </>
        )}
      </aside>
      <div className="hurt-pcb__stage is-light">
        <canvas ref={canvas} className="hurt-pcb__canvas" />
        <div className="hurt-pcb__corner">
          {current.parent >= 0 && (
            <button type="button" className="hurt-pcb__chip" onClick={() => onSheet(current.parent)}>
              Up to {schematic.sheets[current.parent].name}
            </button>
          )}
          <button type="button" className="hurt-pcb__chip" onClick={() => stage.zoomBy(1 / 1.5)} aria-label="Zoom out">
            −
          </button>
          <button type="button" className="hurt-pcb__chip" onClick={() => stage.zoomBy(1.5)} aria-label="Zoom in">
            +
          </button>
          <button type="button" className="hurt-pcb__chip" onClick={stage.fit} title="Fit the sheet">
            Fit
          </button>
        </div>
        {measuring && (
          <div className="hurt-pcb__readout">
            <MeasureReadout points={points} pxPerMm={1} subject="sheet" />
          </div>
        )}
        {current.links.length > 0 && !selected && !measuring && (
          <p className="hurt-pcb__hint">Click a sheet box to open it.</p>
        )}
        {selected && (
          <div className="hurt-pcb__info" role="region" aria-label="Selection">
            <div className="hurt-pcb__info-head">
              <div>
                <strong>{selected.ref || 'Symbol'}</strong>
                {selected.value && <span>{selected.value}</span>}
              </div>
              <button
                type="button"
                className="hurt-pcb__close"
                aria-label="Clear selection"
                onClick={() => setSymbol(null)}
              >
                ×
              </button>
            </div>
            {selected.props && selected.props.length > 0 && (
              <dl className="hurt-pcb__props">
                {selected.props
                  .filter(([key]) => key !== 'Reference' && key !== 'Value')
                  .map(([key, value]) => (
                    <div key={key}>
                      <dt>{key}</dt>
                      <dd>
                        {/^https?:\/\//.test(value) ? (
                          <a href={value} target="_blank" rel="noopener noreferrer">
                            {value}
                          </a>
                        ) : (
                          value
                        )}
                      </dd>
                    </div>
                  ))}
              </dl>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
