import { memo, useEffect, useMemo, useRef, useState } from 'react'
import HurtIcon from '../../ui/HurtIcon'
import ResizeHandle, { useStoredWidth } from '../../ui/ResizeHandle'
import type { ModelData, ModelNode, PartLook } from './analyze'
import { JOINT_KINDS } from './joints'

interface Row {
  key: string
  parent: string | null
  depth: number
  name: string
  parts: number[]
  children: string[]
  part: number | null
  joint: number | null
  folder: boolean
  waiting: boolean
  incomplete: boolean
}

const ROOT = 'r'
const ROW_HEIGHT = 22
const DEFAULT_WIDTH = 200
const OVERSCAN = 10

function index(model: ModelData, title: string, waiting?: string[]) {
  const rows = new Map<string, Row>()
  const order: string[] = []
  const partRow = new Map<number, string>()

  const add = (key: string, parent: string | null, depth: number, name: string, extra?: Partial<Row>): Row => {
    const row: Row = {
      key,
      parent,
      depth,
      name,
      parts: [],
      children: [],
      part: null,
      joint: null,
      folder: false,
      waiting: false,
      incomplete: false,
      ...extra,
    }
    rows.set(key, row)
    order.push(key)
    if (parent !== null) rows.get(parent)!.children.push(key)
    return row
  }

  const addPart = (part: number, key: string, parent: string | null, depth: number, name: string) => {
    if (part < 0)
      return add(key, parent, depth, name || waiting?.[-part - 1] || 'Part', { waiting: true, incomplete: true })
    partRow.set(part, key)
    return add(key, parent, depth, name || model.parts[part].name, { part, parts: [part] })
  }

  const walk = (node: ModelNode, key: string, parent: string | null, depth: number): Row => {
    if (parent !== null && node.children.length === 0 && node.parts.length === 1)
      return addPart(node.parts[0], key, parent, depth, node.name)
    const row = add(key, parent, depth, node.name || (parent === null ? title : 'Assembly'))
    if (parent === null && model.joints?.length) {
      const folder = add(`${key}.j`, key, depth + 1, 'Joints', { folder: true })
      model.joints.forEach((joint, i) => add(`${folder.key}${i}`, folder.key, depth + 2, joint.name, { joint: i }))
    }
    if (node.parts.length > 0) {
      const parts = node.parts.filter((part) => part >= 0)
      const incomplete = parts.length < node.parts.length
      const folder = add(`${key}.b`, key, depth + 1, 'Bodies', { folder: true, parts, incomplete })
      row.incomplete ||= incomplete
      node.parts.forEach((part, i) => addPart(part, `${folder.key}${i}`, folder.key, depth + 2, ''))
      for (const part of parts) row.parts.push(part)
    }
    node.children.forEach((child, i) => {
      const inner = walk(child, `${key}.${i}`, key, depth + 1)
      for (const part of inner.parts) row.parts.push(part)
      row.incomplete ||= inner.incomplete
    })
    return row
  }
  walk(model.root, ROOT, null, 0).incomplete ||= waiting !== undefined
  return { rows, order, partRow }
}

export default memo(function AssemblyTree({
  model,
  waiting,
  title,
  open,
  onOpen,
  hidden,
  selected,
  reveal,
  activeJoint,
  onJoint,
  onSelect,
  onVisibility,
  onFocus,
}: {
  model: ModelData
  waiting?: string[]
  title: string
  open: boolean
  onOpen: (open: boolean) => void
  hidden: Set<number>
  selected: Set<number>
  reveal: number | null
  activeJoint: number | null
  onJoint: (index: number | null) => void
  onSelect: (parts: number[], additive: boolean) => void
  onVisibility: (parts: number[], visible: boolean) => void
  onFocus: (parts: number[]) => void
}) {
  const { rows, order, partRow } = useMemo(() => index(model, title, waiting), [model, title, waiting])
  const [expanded, setExpanded] = useState(() => new Set([ROOT]))
  const [width, setWidth] = useStoredWidth('hurt:model-browser', DEFAULT_WIDTH)
  const [query, setQuery] = useState('')
  const [scrollTop, setScrollTop] = useState(0)
  const [height, setHeight] = useState(400)
  const list = useRef<HTMLDivElement>(null)

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (needle) {
      const keep = new Set<string>()
      for (const key of order) {
        const row = rows.get(key)!
        if (!row.name.toLowerCase().includes(needle)) continue
        for (let k: string | null = key; k && !keep.has(k); k = rows.get(k)!.parent) keep.add(k)
      }
      return order.filter((k) => keep.has(k))
    }
    const out: string[] = []
    const add = (key: string) => {
      out.push(key)
      if (expanded.has(key)) for (const child of rows.get(key)!.children) add(child)
    }
    add(ROOT)
    return out
  }, [order, rows, expanded, query])

  useEffect(() => {
    const el = list.current
    if (!el) return
    const observer = new ResizeObserver(() => {
      setHeight(el.clientHeight)
      setScrollTop(el.scrollTop)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (reveal === null) return
    const key = partRow.get(reveal)
    if (!key) return
    setExpanded((current) => {
      const next = new Set(current)
      for (let k = rows.get(key)!.parent; k; k = rows.get(k)!.parent) next.add(k)
      return next
    })
  }, [reveal, partRow, rows])

  useEffect(() => {
    if (reveal === null) return
    const key = partRow.get(reveal)
    const position = key ? visible.indexOf(key) : -1
    const el = list.current
    if (position < 0 || !el) return
    const top = position * ROW_HEIGHT
    if (top < el.scrollTop || top > el.scrollTop + el.clientHeight - ROW_HEIGHT)
      el.scrollTop = top - el.clientHeight / 2
  }, [reveal, visible, partRow])

  const start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN)
  const end = Math.min(visible.length, Math.ceil((scrollTop + height) / ROW_HEIGHT) + OVERSCAN)

  const toggle = (key: string) =>
    setExpanded((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })

  return (
    <aside className={open ? 'hurt-tree' : 'hurt-tree is-collapsed'} style={open ? { width } : undefined}>
      <button type="button" className="hurt-tree__head" aria-expanded={open} onClick={() => onOpen(!open)}>
        <HurtIcon name={open ? 'chevron-down' : 'chevron-right'} />
        <span>Browser</span>
      </button>
      <div className="hurt-tree__body" hidden={!open}>
        <div className="hurt-tree__search">
          <HurtIcon name="search" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Find a part"
            aria-label="Find a part"
          />
        </div>
        <div
          ref={list}
          className="hurt-tree__list"
          onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
          role="tree"
          aria-label="Model browser"
        >
          <div style={{ height: visible.length * ROW_HEIGHT, position: 'relative' }}>
            {visible.slice(start, end).map((key, i) => {
              const row = rows.get(key)!
              const { joint } = row
              const look = row.part === null ? null : model.parts[row.part].look
              const color = row.part === null ? null : model.parts[row.part].color
              const usable = row.parts.length > 0 && !row.incomplete
              const allHidden = usable && row.parts.every((p) => hidden.has(p))
              const dimmed = allHidden || row.waiting || (joint !== null && !!model.joints?.[joint].suppressed)
              const isSelected =
                joint === null ? usable && row.parts.every((p) => selected.has(p)) : joint === activeJoint
              return (
                <div
                  key={key}
                  role="treeitem"
                  aria-level={row.depth + 1}
                  aria-selected={isSelected}
                  aria-expanded={row.children.length ? expanded.has(key) : undefined}
                  className={`hurt-tree__row${row.parent === null ? ' is-root' : ''}${isSelected ? ' is-selected' : ''}${dimmed ? ' is-hidden' : ''}`}
                  style={{ top: (start + i) * ROW_HEIGHT, paddingLeft: `${0.2 + row.depth * 0.55}rem` }}
                  onClick={(e) => {
                    if (joint !== null) onJoint(isSelected ? null : joint)
                    else if (!usable) toggle(key)
                    else onSelect(row.parts, e.shiftKey || e.metaKey || e.ctrlKey)
                  }}
                  onDoubleClick={() => usable && onFocus(row.parts)}
                >
                  {row.children.length > 0 ? (
                    <button
                      type="button"
                      className="hurt-tree__chevron"
                      aria-label={expanded.has(key) ? 'Collapse' : 'Expand'}
                      onClick={(e) => {
                        e.stopPropagation()
                        toggle(key)
                      }}
                      onDoubleClick={(e) => e.stopPropagation()}
                    >
                      <HurtIcon name={expanded.has(key) ? 'chevron-down' : 'chevron-right'} />
                    </button>
                  ) : (
                    <span className="hurt-tree__chevron" />
                  )}
                  {usable ? (
                    <button
                      type="button"
                      className="hurt-tree__eye"
                      aria-label={allHidden ? 'Show' : 'Hide'}
                      onClick={(e) => {
                        e.stopPropagation()
                        onVisibility(row.parts, allHidden)
                      }}
                      onDoubleClick={(e) => e.stopPropagation()}
                    >
                      <HurtIcon name={allHidden ? 'eye-off' : 'eye'} />
                    </button>
                  ) : (
                    <span className="hurt-tree__eye" />
                  )}
                  {row.part !== null ? (
                    <span
                      className="hurt-tree__swatch"
                      title={lookTitle(look)}
                      style={{
                        background: color === null ? undefined : `#${color.toString(16).padStart(6, '0')}`,
                        opacity: look?.opacity ?? undefined,
                      }}
                    />
                  ) : (
                    <HurtIcon
                      className="hurt-tree__icon"
                      name={joint !== null ? 'joint' : row.folder ? 'folder' : 'cube'}
                    />
                  )}
                  <span className="hurt-tree__name" title={row.name}>
                    {row.name}
                  </span>
                  {joint !== null ? (
                    <span className="hurt-tree__count">{JOINT_KINDS[model.joints![joint].kind]}</span>
                  ) : (
                    row.children.length > 0 && (
                      <span className="hurt-tree__count">{row.parts.length || row.children.length}</span>
                    )
                  )}
                </div>
              )
            })}
          </div>
        </div>
      </div>
      {open && (
        <ResizeHandle edge="end" width={width} min={150} max={560} label="Resize the browser" onResize={setWidth} />
      )}
    </aside>
  )
})

function lookTitle(look: PartLook | null | undefined) {
  return [look?.material, look?.appearance].filter(Boolean).join(' · ') || undefined
}
