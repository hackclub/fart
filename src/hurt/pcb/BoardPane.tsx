import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { compileBoard, compileHoles, compileItems, type CompiledBoard } from './compile'
import type { Connectivity } from './connect'
import { connectivity } from './load'
import { emptyBounds, hasArea, shapeBounds, type Board, type Bounds, type Marker } from './model'
import { BOARD_BACKGROUND, layerColor, listOrder } from './palette'
import { BoardPicker, type Picked } from './pick'
import { BoardCanvas } from './render'
import { useStage } from './useStage'

type Scope = 'layer' | 'all'

export interface BoardControls {
  flipped: boolean
  fills: boolean
}

interface Highlight {
  items: number[]
  holes: number[]
}

function partLabel(board: Board, part: number | undefined) {
  if (part === undefined) return ''
  return board.parts[part]?.ref || `Part ${part + 1}`
}

function describe(board: Board, picked: NonNullable<Picked>) {
  if ('hole' in picked) {
    const h = board.holes[picked.hole]
    const size = `${(h.r * 2).toFixed(2)} mm`
    if (h.via) return { title: 'Via', detail: `${size} drill, ${((h.reach ?? h.r) * 2).toFixed(2)} mm across` }
    const owner = h.part !== undefined ? ` of ${partLabel(board, h.part)}${h.pad ? ` pad ${h.pad}` : ''}` : ''
    return {
      title: `${h.plated ? 'Plated' : 'Unplated'} hole${owner}`,
      detail: `${size} ${h.x2 !== undefined ? 'slot' : 'drill'}`,
    }
  }
  const item = board.items[picked.item]
  const layer = board.layers[item.layer]
  const where = layer.label && layer.label !== layer.name ? `${layer.name} (${layer.label})` : layer.name
  const part = partLabel(board, item.part)
  switch (item.kind) {
    case 'pad':
      return { title: part ? `${part} pad ${item.pad ?? ''}`.trim() : 'Pad', detail: where }
    case 'track':
      return {
        title: 'Track',
        detail: `${item.shape.t === 'line' && item.shape.w > 0 ? `${item.shape.w.toFixed(3).replace(/\.?0+$/, '')} mm on ` : ''}${where}`,
      }
    case 'zone':
      return { title: item.shape.t === 'line' && item.shape.w === 0 ? 'Zone outline' : 'Filled zone', detail: where }
    case 'text':
      return { title: part ? `Text of ${part}` : 'Text', detail: where }
    default:
      return { title: part ? `${part} drawing` : 'Drawing', detail: where }
  }
}

const NO_MARKERS: Marker[] = []

export interface FocusPoint {
  x: number
  y: number
  n: number
}

export default function BoardPane({
  board,
  controls,
  markers = NO_MARKERS,
  focus,
  selectedParts,
  onPickPart,
}: {
  board: Board
  controls: BoardControls
  markers?: Marker[]
  focus?: FocusPoint | null
  // Parts chosen outside the board, such as from a BOM table, drawn as the selection until something is clicked.
  selectedParts?: number[] | null
  // Called with the part of whatever is clicked on the board, or null.
  onPickPart?: (part: number | null) => void
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [surface, setSurface] = useState<BoardCanvas | null>(null)
  const [visible, setVisible] = useState<boolean[]>(() =>
    board.layers.map((l) => l.kind !== 'courtyard' && l.kind !== 'margin' && l.kind !== 'adhesive'),
  )
  const [picked, setPicked] = useState<Picked>(null)
  const [scope, setScope] = useState<Scope>('all')
  const [links, setLinks] = useState<Connectivity | null>(null)
  const compiled = useMemo<CompiledBoard>(() => compileBoard(board), [board])
  const noZones = useMemo<CompiledBoard | null>(() => {
    if (controls.fills) return null
    const perLayer: number[][] = board.layers.map(() => [])
    board.items.forEach((item, i) => item.kind !== 'zone' && perLayer[item.layer]?.push(i))
    return { layers: perLayer.map((ix) => compileItems(board.items, ix)), holes: compiled.holes }
  }, [board, compiled, controls.fills])
  const picker = useMemo(() => new BoardPicker(board), [board])

  useEffect(() => {
    let live = true
    connectivity(board).then(
      (result) => live && setLinks(result),
      () => undefined,
    )
    return () => {
      live = false
    }
  }, [board])

  const showHoles = useMemo(
    () => board.layers.some((l, i) => visible[i] && (l.kind === 'copper' || l.kind === 'edge')),
    [board, visible],
  )

  useEffect(() => {
    if (selectedParts) setPicked(null)
  }, [selectedParts])

  const highlight = useMemo<Highlight | null>(() => {
    if (!picked && selectedParts?.length) {
      const chosen = new Set(selectedParts)
      return {
        items: board.items.flatMap((it, i) => (it.part !== undefined && chosen.has(it.part) ? [i] : [])),
        holes: board.holes.flatMap((h, i) => (h.part !== undefined && chosen.has(h.part) ? [i] : [])),
      }
    }
    if (!picked) return null
    if ('hole' in picked) {
      const g = links?.holeGroup[picked.hole] ?? -1
      if (g < 0 || !links) return { items: [], holes: [picked.hole] }
      return {
        items: board.items.flatMap((_, i) => (links.group[i] === g ? [i] : [])),
        holes: board.holes.flatMap((_, i) => (links.holeGroup[i] === g ? [i] : [])),
      }
    }
    const item = board.items[picked.item]
    const copper = board.layers[item.layer].kind === 'copper'
    if (!copper) {
      if (item.part === undefined) return { items: [picked.item], holes: [] }
      return {
        items: board.items.flatMap((it, i) => (it.part === item.part ? [i] : [])),
        holes: board.holes.flatMap((h, i) => (h.part === item.part ? [i] : [])),
      }
    }
    if (!links) return { items: [picked.item], holes: [] }
    if (scope === 'layer') {
      const island = links.island[picked.item]
      if (island < 0) return { items: [picked.item], holes: [] }
      return { items: board.items.flatMap((_, i) => (links.island[i] === island ? [i] : [])), holes: [] }
    }
    const g = links.group[picked.item]
    // An unfilled zone's outline isn't copper, so it joins nothing.
    if (g < 0) return { items: [picked.item], holes: [] }
    return {
      items: board.items.flatMap((_, i) => (links.group[i] === g ? [i] : [])),
      holes: board.holes.flatMap((_, i) => (links.holeGroup[i] === g ? [i] : [])),
    }
  }, [picked, links, scope, board, selectedParts])

  const selection = useMemo(() => {
    if (!highlight) return null
    const perLayer: number[][] = board.layers.map(() => [])
    for (const i of highlight.items)
      if (controls.fills || board.items[i].kind !== 'zone') perLayer[board.items[i].layer]?.push(i)
    return {
      layers: perLayer.map((ix) => (ix.length ? compileItems(board.items, ix) : null)),
      holes: highlight.holes.length ? compileHoles(highlight.holes.map((h) => board.holes[h])) : null,
      outline: null,
    }
  }, [highlight, board, controls.fills])

  useEffect(() => {
    if (!canvas.current) return
    setSurface(new BoardCanvas(canvas.current, board, compiled))
  }, [board, compiled])

  const bounds = useMemo<Bounds>(() => {
    if (hasArea(board.bounds)) return board.bounds
    const b = emptyBounds()
    for (const item of board.items) shapeBounds(item.shape, b)
    return hasArea(b) ? b : { minX: 0, minY: 0, maxX: 10, maxY: 10 }
  }, [board])

  const stage = useStage(canvas, {
    surface,
    bounds,
    flipped: controls.flipped,
    background: BOARD_BACKGROUND,
    draw: (view) => {
      if (!surface) return
      surface.compiled = noZones ?? compiled
      surface.render({ view, visible, holes: showHoles, selection, markers })
    },
    onClick: (sx, sy, view) => {
      const p = stage.world(sx, sy)
      if (!p) return
      const hit = picker.pick(p.x, p.y, 4 / view.zoom, visible, view.flipped, showHoles)
      const shown = hit && 'item' in hit && !controls.fills && board.items[hit.item].kind === 'zone' ? null : hit
      setPicked(shown)
      onPickPart?.(
        shown ? (('item' in shown ? board.items[shown.item].part : board.holes[shown.hole].part) ?? null) : null,
      )
    },
  })

  useEffect(() => stage.request(), [stage, visible, selection, showHoles, noZones, surface, markers])
  useEffect(() => {
    if (focus && surface) stage.zoomTo({ minX: focus.x - 2, minY: focus.y - 2, maxX: focus.x + 2, maxY: focus.y + 2 })
  }, [stage, focus, surface])
  useEffect(() => stage.setFlipped(controls.flipped), [stage, controls.flipped])
  useEffect(() => setPicked(null), [board])

  const order = useMemo(() => listOrder(board.layers), [board])
  const toggle = useCallback((index: number) => setVisible((v) => v.map((on, i) => (i === index ? !on : on))), [])
  const only = useCallback((test: (i: number) => boolean) => setVisible(board.layers.map((_, i) => test(i))), [board])

  const info = picked ? describe(board, picked) : null
  const connected = useMemo(() => {
    if (!highlight || !picked) return null
    const pins = new Map<string, { part: number; pads: Set<string> }>()
    const nets = new Set<string>()
    const layers = new Set<number>()
    let tracks = 0
    for (const i of highlight.items) {
      const item = board.items[i]
      if (item.net !== undefined) nets.add(board.nets[item.net])
      layers.add(item.layer)
      if (item.kind === 'track') tracks++
      if (
        item.part !== undefined &&
        (item.pad !== undefined || item.kind === 'pad') &&
        board.layers[item.layer].kind === 'copper'
      ) {
        const ref = partLabel(board, item.part)
        const entry = pins.get(ref) ?? { part: item.part, pads: new Set<string>() }
        if (item.pad !== undefined) entry.pads.add(item.pad)
        pins.set(ref, entry)
      }
    }
    let vias = 0
    for (const h of highlight.holes) {
      const hole = board.holes[h]
      if (hole.via) vias++
      if (hole.net !== undefined) nets.add(board.nets[hole.net])
      if (hole.part !== undefined && (hole.pad !== undefined || hole.plated)) {
        const ref = partLabel(board, hole.part)
        const entry = pins.get(ref) ?? { part: hole.part, pads: new Set<string>() }
        if (hole.pad !== undefined) entry.pads.add(hole.pad)
        pins.set(ref, entry)
      }
    }
    const list = [...pins]
      .map(([ref, { part, pads }]) => ({
        ref,
        part,
        pads: [...pads].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
      }))
      .sort((a, b) => a.ref.localeCompare(b.ref, undefined, { numeric: true }))
    return { list, nets: [...nets].filter(Boolean), layers: layers.size, tracks, vias }
  }, [highlight, picked, board])

  const copperPick =
    picked &&
    (('hole' in picked && board.holes[picked.hole].plated) ||
      ('item' in picked && board.layers[board.items[picked.item].layer].kind === 'copper'))

  return (
    <div className="hurt-pcb__body">
      <aside className="hurt-pcb__side" aria-label="Layers">
        <div className="hurt-pcb__presets">
          <button type="button" onClick={() => only(() => true)}>
            All
          </button>
          <button
            type="button"
            onClick={() => only((i) => board.layers[i].side !== 'bottom' && board.layers[i].kind !== 'courtyard')}
          >
            Front
          </button>
          <button
            type="button"
            onClick={() => only((i) => board.layers[i].side !== 'top' && board.layers[i].kind !== 'courtyard')}
          >
            Back
          </button>
          <button type="button" onClick={() => only((i) => ['copper', 'edge'].includes(board.layers[i].kind))}>
            Copper
          </button>
        </div>
        {order.map((index) => {
          const layer = board.layers[index]
          const { color } = layerColor(layer)
          const count = compiled.layers[index]?.count ?? 0
          return (
            <label key={index} className={count ? 'hurt-pcb__layer' : 'hurt-pcb__layer is-empty'}>
              <input type="checkbox" checked={visible[index]} onChange={() => toggle(index)} />
              <span className="hurt-pcb__swatch" style={{ background: color }} />
              <span className="hurt-pcb__layer-text">
                <span>{layer.name}</span>
                {layer.label && layer.label !== layer.name && <span className="hurt-pcb__file">{layer.label}</span>}
              </span>
            </label>
          )
        })}
      </aside>
      <div className="hurt-pcb__stage">
        <canvas ref={canvas} className="hurt-pcb__canvas" />
        <div className="hurt-pcb__corner">
          <button type="button" className="hurt-pcb__chip" onClick={stage.fit} title="Fit the board">
            Fit
          </button>
        </div>
        {info && (
          <div className="hurt-pcb__info" role="status">
            <div className="hurt-pcb__info-head">
              <div>
                <strong>{info.title}</strong>
                <span>{info.detail}</span>
              </div>
              <button
                type="button"
                className="hurt-pcb__close"
                aria-label="Clear selection"
                onClick={() => setPicked(null)}
              >
                ×
              </button>
            </div>
            {connected && connected.nets.length > 0 && (
              <p className={connected.nets.length > 1 ? 'hurt-pcb__nets is-warn' : 'hurt-pcb__nets'}>
                {connected.nets.length > 1 ? 'Nets joined here: ' : 'Net '}
                {connected.nets.join(', ')}
              </p>
            )}
            {copperPick && (
              <>
                <div className="hurt-pcb__scope" role="group" aria-label="Connected on">
                  <button type="button" aria-pressed={scope === 'layer'} onClick={() => setScope('layer')}>
                    This layer
                  </button>
                  <button type="button" aria-pressed={scope === 'all'} onClick={() => setScope('all')}>
                    All layers
                  </button>
                </div>
                {!links ? (
                  <p className="hurt-pcb__muted">Working out what is connected…</p>
                ) : connected ? (
                  <>
                    <p className="hurt-pcb__muted">
                      {[
                        `${highlight?.items.length ?? 0} copper shapes`,
                        connected.tracks ? `${connected.tracks} tracks` : '',
                        connected.vias ? `${connected.vias} vias` : '',
                        `${connected.layers} ${connected.layers === 1 ? 'layer' : 'layers'}`,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                    {connected.list.length > 0 ? (
                      <>
                        <p className="hurt-pcb__label">Connected to</p>
                        <ul className="hurt-pcb__pins">
                          {connected.list.map(({ ref, part, pads }) => (
                            <li key={ref}>
                              <button
                                type="button"
                                onClick={() => {
                                  const b = board.parts[part]?.bbox
                                  if (b) stage.zoomTo(b)
                                }}
                              >
                                <span>{ref}</span>
                                <span>
                                  {pads.length === 0
                                    ? ''
                                    : pads.length === 1
                                      ? `pad ${pads[0]}`
                                      : `pads ${pads.join(', ')}`}
                                </span>
                              </button>
                            </li>
                          ))}
                        </ul>
                      </>
                    ) : (
                      board.parts.length > 0 && <p className="hurt-pcb__muted">Not connected to any part's pads.</p>
                    )}
                  </>
                ) : null}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
