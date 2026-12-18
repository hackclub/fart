import { useEffect, useState, type ReactNode } from 'react'
import { TextToggle, ToolDivider, Toolbar } from '../ui/parts'
import type { Design, Marker } from './model'
import BoardPane, { type FocusPoint } from './BoardPane'
import SheetPane from './SheetPane'

function boardMeta(design: Design) {
  const board = design.board
  if (!board) return ''
  const copper = board.layers.filter((l) => l.kind === 'copper').length
  const b = board.bounds
  const size = Number.isFinite(b.minX) ? `${(b.maxX - b.minX).toFixed(1)} × ${(b.maxY - b.minY).toFixed(1)} mm` : ''
  return [
    copper ? `${copper} copper ${copper === 1 ? 'layer' : 'layers'}` : '',
    board.parts.length ? `${board.parts.length} ${board.parts.length === 1 ? 'part' : 'parts'}` : '',
    size,
  ]
    .filter(Boolean)
    .join(' · ')
}

function sheetMeta(design: Design) {
  const sheets = design.schematic?.sheets ?? []
  if (!sheets.length) return ''
  const symbols = sheets.reduce((n, s) => n + s.symbols.length, 0)
  return `${sheets.length} ${sheets.length === 1 ? 'sheet' : 'sheets'} · ${symbols} ${symbols === 1 ? 'symbol' : 'symbols'}`
}

export interface DesignMarkers {
  board: Marker[]
  // Keyed by Sheet.path.
  sheets: Record<string, Marker[]>
}

export interface DesignFocus {
  page: 'board' | string
  x: number
  y: number
  n: number
}

// One viewer for every PCB format: the board in KiCad's PCB editor colours, the schematic sheets in its schematic
// editor colours, both drawn by the same renderer.
export default function PcbViewer({
  design,
  title,
  meta,
  tools,
  children,
  initial,
  initialSheet,
  markers,
  focus,
  selectedParts,
  onPickPart,
}: {
  design: Design
  title: ReactNode
  meta?: string
  tools?: ReactNode
  children?: ReactNode
  initial?: 'board' | 'schematic'
  initialSheet?: number
  markers?: DesignMarkers
  focus?: DesignFocus | null
  selectedParts?: number[] | null
  onPickPart?: (part: number | null) => void
}) {
  const hasBoard = Boolean(design.board && design.board.items.length + design.board.holes.length > 0)
  const hasSchematic = Boolean(design.schematic?.sheets.length)
  const [tab, setTab] = useState<'board' | 'schematic'>(
    initial === 'schematic' && hasSchematic ? 'schematic' : hasBoard ? 'board' : 'schematic',
  )
  const [flipped, setFlipped] = useState(false)
  const [fills, setFills] = useState(true)
  const [sheet, setSheet] = useState(initialSheet ?? 0)
  const [point, setPoint] = useState<FocusPoint | null>(null)

  useEffect(() => {
    if (!focus) return
    if (focus.page === 'board') setTab('board')
    else {
      const index = design.schematic?.sheets.findIndex((s) => s.path === focus.page) ?? -1
      if (index < 0) return
      setTab('schematic')
      setSheet(index)
    }
    setPoint({ x: focus.x, y: focus.y, n: focus.n })
  }, [focus, design])

  const showing = tab === 'board' && hasBoard ? 'board' : hasSchematic ? 'schematic' : 'board'
  const notes = [...(design.board?.notes ?? []), ...(design.schematic?.notes ?? [])]
  const hasZones = Boolean(design.board?.items.some((i) => i.kind === 'zone'))

  return (
    <div className="hurt-pcb">
      <Toolbar
        title={title}
        meta={[meta, showing === 'board' ? boardMeta(design) : sheetMeta(design)].filter(Boolean).join(' · ')}
      >
        {hasBoard && hasSchematic && (
          <>
            <TextToggle active={showing === 'board'} onClick={() => setTab('board')}>
              Board
            </TextToggle>
            <TextToggle active={showing === 'schematic'} onClick={() => setTab('schematic')}>
              Schematic
            </TextToggle>
            <ToolDivider />
          </>
        )}
        {showing === 'board' && (
          <>
            <TextToggle active={!flipped} onClick={() => setFlipped(false)}>
              Top
            </TextToggle>
            <TextToggle active={flipped} onClick={() => setFlipped(true)}>
              Bottom
            </TextToggle>
            {hasZones && (
              <TextToggle active={fills} onClick={() => setFills(!fills)}>
                Fills
              </TextToggle>
            )}
          </>
        )}
        {tools}
      </Toolbar>
      {notes.length > 0 && (
        <ul className="hurt-pcb__notes">
          {notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      )}
      <div className="hurt-pcb__main">
        {showing === 'board' && design.board ? (
          <BoardPane
            board={design.board}
            controls={{ flipped, fills }}
            markers={markers?.board}
            focus={focus?.page === 'board' ? point : null}
            selectedParts={selectedParts}
            onPickPart={onPickPart}
          />
        ) : design.schematic ? (
          <SheetPane
            schematic={design.schematic}
            sheet={Math.min(sheet, design.schematic.sheets.length - 1)}
            onSheet={(index) => {
              setPoint(null)
              setSheet(index)
            }}
            markers={
              markers?.sheets[design.schematic.sheets[Math.min(sheet, design.schematic.sheets.length - 1)]?.path]
            }
            focus={focus && focus.page !== 'board' ? point : null}
          />
        ) : (
          <div className="hurt-state">
            <p>There is nothing drawn in this design.</p>
          </div>
        )}
        {children}
      </div>
    </div>
  )
}
