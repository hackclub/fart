// SVG drawing helpers from the old Eagle viewer, still used by the LibrePCB viewer.
import { BOARD_COLORS, UNKNOWN_LAYER_COLOR } from '../../ui/boardColors'

export type Matrix = [number, number, number, number, number, number]

export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0]

export interface LayerInfo {
  number: number
  name: string
  color: string
  visible: boolean
  side: 'top' | 'bottom' | 'both'
}

export interface EagleLayerSvg extends LayerInfo {
  body: string
  detail?: string
}

export interface EagleSheet {
  name: string
  group: string
  layers: EagleLayerSvg[]
  viewBox: [number, number, number, number]
  focus?: [number, number, number, number]
}

export interface EaglePart {
  name: string
  value: string
  device: string
  package: string
  library: string
}

export interface EagleRender {
  kind: 'board' | 'schematic' | 'library'
  version: string
  sheets: EagleSheet[]
  parts: EaglePart[]
  stats: string[]
  warnings: string[]
}

const BOARD_LAYERS: Record<number, [string, string, boolean, LayerInfo['side']]> = {
  1: ['Top', BOARD_COLORS['copper:top'], true, 'top'],
  16: ['Bottom', BOARD_COLORS['copper:bottom'], true, 'bottom'],
  17: ['Pads', '#c9a43a', true, 'both'],
  18: ['Vias', '#9fb0ad', true, 'both'],
  19: ['Unrouted', '#e6d36a', true, 'both'],
  20: ['Dimension', BOARD_COLORS.outline, true, 'both'],
  21: ['tPlace', BOARD_COLORS['silkscreen:top'], true, 'top'],
  22: ['bPlace', BOARD_COLORS['silkscreen:bottom'], true, 'bottom'],
  23: ['tOrigins', '#dddddd', false, 'top'],
  24: ['bOrigins', '#dddddd', false, 'bottom'],
  25: ['tNames', '#e6e6e6', true, 'top'],
  26: ['bNames', '#d6c6c0', true, 'bottom'],
  27: ['tValues', '#b8b8b8', true, 'top'],
  28: ['bValues', '#a89c98', true, 'bottom'],
  29: ['tStop', BOARD_COLORS['soldermask:top'], false, 'top'],
  30: ['bStop', BOARD_COLORS['soldermask:bottom'], false, 'bottom'],
  31: ['tCream', BOARD_COLORS['solderpaste:top'], false, 'top'],
  32: ['bCream', BOARD_COLORS['solderpaste:bottom'], false, 'bottom'],
  33: ['tFinish', '#888888', false, 'top'],
  34: ['bFinish', '#888888', false, 'bottom'],
  35: ['tGlue', '#888888', false, 'top'],
  36: ['bGlue', '#888888', false, 'bottom'],
  37: ['tTest', '#888888', false, 'top'],
  38: ['bTest', '#888888', false, 'bottom'],
  39: ['tKeepout', '#ff6b6b', false, 'top'],
  40: ['bKeepout', '#6b9bff', false, 'bottom'],
  41: ['tRestrict', '#ff6b6b', false, 'top'],
  42: ['bRestrict', '#6b9bff', false, 'bottom'],
  43: ['vRestrict', '#7bd88f', false, 'both'],
  44: ['Drills', BOARD_COLORS.drill, true, 'both'],
  45: ['Holes', BOARD_COLORS.drill, true, 'both'],
  46: ['Milling', BOARD_COLORS.outline, true, 'both'],
  47: ['Measures', '#9e9e9e', false, 'both'],
  48: ['Document', '#9e9e9e', false, 'both'],
  49: ['Reference', '#9e9e9e', false, 'both'],
  51: ['tDocu', '#8f9a98', false, 'top'],
  52: ['bDocu', '#7f8aa0', false, 'bottom'],
}

const SCHEMATIC_LAYERS: Record<number, [string, string, boolean]> = {
  91: ['Nets', '#6fd08c', true],
  92: ['Busses', '#5b8fd6', true],
  93: ['Pins', '#4caf6a', true],
  94: ['Symbols', '#d9665b', true],
  95: ['Names', '#d8d8d8', true],
  96: ['Values', '#b0b0b0', true],
  97: ['Info', '#9e9e9e', true],
  98: ['Guide', '#7a7a7a', true],
}

export const FLIP: Record<number, number> = {}
for (const [a, b] of [
  [1, 16],
  [21, 22],
  [23, 24],
  [25, 26],
  [27, 28],
  [29, 30],
  [31, 32],
  [33, 34],
  [35, 36],
  [37, 38],
  [39, 40],
  [41, 42],
  [51, 52],
]) {
  FLIP[a] = b
  FLIP[b] = a
}
for (let i = 2; i <= 15; i++) FLIP[i] = 17 - i

const BOARD_STACK = [
  ...[52, 48, 47, 49, 40, 42, 38, 36, 34, 32, 30, 28, 26, 24, 22, 16],
  ...[15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2],
  ...[1, 17, 18, 19, 43, 39, 41, 35, 37, 33, 31, 29, 21, 25, 27, 23, 51, 20, 46, 44, 45],
]
const SCHEMATIC_ORDER = [98, 97, 94, 92, 91, 93, 96, 95]

export const HAIRLINE = 'H'
const HAIRLINE_ATTR = `stroke-width="${HAIRLINE}"`
export const n = (value: number) => {
  const rounded = Math.round(value * 10000) / 10000
  return !Number.isFinite(rounded) || Math.abs(value) < 1e-9 ? '0' : String(rounded)
}
const MAX_SVG_CHARS = 120_000_000
export const plural = (count: number, word: string, many = `${word}s`) => `${count} ${count === 1 ? word : many}`
const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

export interface Rot {
  angle: number
  mirror: boolean
  spin: boolean
}

export function multiply(a: Matrix, b: Matrix): Matrix {
  return [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5],
  ]
}

export function placement(x: number, y: number, rot: Rot): Matrix {
  const r = (rot.angle * Math.PI) / 180
  const c = Math.cos(r)
  const s = Math.sin(r)
  const m = rot.mirror ? -1 : 1
  return [c * m, s * m, -s, c, x, y]
}

export function apply(m: Matrix, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]
}

export function isMirrored(m: Matrix) {
  return m[0] * m[3] - m[1] * m[2] < 0
}

function angleOf(m: Matrix) {
  const mirrored = isMirrored(m)
  const a = (Math.atan2(m[1], mirrored ? -m[0] : m[0]) * 180) / Math.PI
  return ((a % 360) + 360) % 360
}

export class Bounds {
  minX = Infinity
  minY = Infinity
  maxX = -Infinity
  maxY = -Infinity
  add(x: number, y: number, pad = 0) {
    if (![x - pad, y - pad, x + pad, y + pad].every(Number.isFinite)) return
    this.minX = Math.min(this.minX, x - pad)
    this.minY = Math.min(this.minY, y - pad)
    this.maxX = Math.max(this.maxX, x + pad)
    this.maxY = Math.max(this.maxY, y + pad)
  }
  get empty() {
    return !(this.maxX >= this.minX)
  }
}

export function arcPath(x1: number, y1: number, x2: number, y2: number, curve: number) {
  if (!curve) return `M${n(x1)} ${n(y1)}L${n(x2)} ${n(y2)}`
  const chord = Math.hypot(x2 - x1, y2 - y1)
  const half = (Math.abs(curve) * Math.PI) / 360
  const r = chord / (2 * Math.sin(half))
  return `M${n(x1)} ${n(y1)}A${n(r)} ${n(r)} 0 ${Math.abs(curve) > 180 ? 1 : 0} ${curve > 0 ? 1 : 0} ${n(x2)} ${n(y2)}`
}

export function arcSamples(x1: number, y1: number, x2: number, y2: number, curve: number) {
  if (!curve) return [[x2, y2]]
  const mx = (x1 + x2) / 2
  const my = (y1 + y2) / 2
  const chord = Math.hypot(x2 - x1, y2 - y1)
  const t = (curve * Math.PI) / 180
  const d = chord / 2 / Math.tan(t / 2)
  const nx = -(y2 - y1) / chord
  const ny = (x2 - x1) / chord
  const cx = mx + nx * d
  const cy = my + ny * d
  const start = Math.atan2(y1 - cy, x1 - cx)
  const r = Math.hypot(x1 - cx, y1 - cy)
  const out: number[][] = []
  for (let i = 1; i <= 8; i++) {
    const a = start + (t * i) / 8
    out.push([cx + r * Math.cos(a), cy + r * Math.sin(a)])
  }
  return out
}

type Emit = (layer: number, svg: string) => void

export interface Ctx {
  emit: Emit
  bounds: Bounds
  outline: Bounds
  resolve: (text: string, layer: number) => string | null
  mapLayer: (layer: number) => number
  restring: { pad: [number, number, number]; via: [number, number, number] }
  pinPads?: Map<string, string>
  readable?: boolean
  vias: number
  budget: { chars: number; truncated: boolean }
}

export function restring(drill: number, [ratio, min, max]: [number, number, number]) {
  return drill + 2 * Math.min(max, Math.max(min, drill * ratio))
}

function overbars(line: string) {
  const runs: [string, boolean][] = []
  let run = ''
  let over = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (c === '\\' && line[i + 1] === '!') {
      run += '!'
      i++
    } else if (c === '!') {
      if (run) runs.push([run, over])
      run = ''
      over = !over
    } else run += c
  }
  if (run) runs.push([run, over])
  return runs
}

const ALIGN: Record<string, [number, number]> = {
  'bottom-left': [0, 0],
  'bottom-center': [1, 0],
  'bottom-right': [2, 0],
  'center-left': [0, 1],
  center: [1, 1],
  'center-right': [2, 1],
  'top-left': [0, 2],
  'top-center': [1, 2],
  'top-right': [2, 2],
}

export function drawText(
  ctx: Ctx,
  layer: number,
  text: string,
  x: number,
  y: number,
  size: number,
  rot: Rot,
  m: Matrix,
  align = 'bottom-left',
  distance = 50,
) {
  if (!text) return
  const [ax, ay] = apply(m, x, y)
  const em = isMirrored(m)
  const ea = angleOf(m)
  let angle = (((ea + (em ? -rot.angle : rot.angle)) % 360) + 360) % 360
  let mirror = em !== rot.mirror
  let [h, v] = ALIGN[align] ?? [0, 0]
  if (mirror && ctx.readable) {
    mirror = false
    h = 2 - h
  }
  if (!rot.spin && angle > 90 && angle <= 270) {
    angle = (angle + 180) % 360
    h = 2 - h
    v = 2 - v
  }
  const lines = text.split('\n')
  const pitch = size * (1 + distance / 100)
  const anchor = ['start', 'middle', 'end'][h]
  const firstShift = v === 0 ? -(lines.length - 1) * pitch : v === 1 ? (-(lines.length - 1) * pitch) / 2 : 0
  const baseline = ['auto', 'central', 'hanging'][v]
  const parsed = lines.map(overbars)
  const body = parsed
    .map(
      (runs, i) =>
        `<tspan x="0" y="${n(firstShift + i * pitch)}">${runs.map(([run, over]) => (over ? `<tspan text-decoration="overline">${esc(run)}</tspan>` : esc(run))).join('')}</tspan>`,
    )
    .join('')
  ctx.emit(
    layer,
    `<text transform="translate(${n(ax)} ${n(ay)}) rotate(${n(angle)}) scale(${mirror ? -1 : 1} -1)" font-size="${n(size * 1.2)}" text-anchor="${anchor}" dominant-baseline="${baseline}" stroke="none">${body}</text>`,
  )
  const width =
    parsed.reduce(
      (longest, runs) =>
        Math.max(
          longest,
          runs.reduce((sum, [run]) => sum + run.length, 0),
        ),
      0,
    ) *
    size *
    0.75
  const height = (lines.length - 1) * pitch + size
  const left = -h * (width / 2)
  const bottom = v === 0 ? 0 : v === 1 ? -height / 2 : -height
  const rad = (angle * Math.PI) / 180
  const cos = Math.cos(rad)
  const sin = Math.sin(rad)
  for (const [dx, dy] of [
    [left, bottom],
    [left + width, bottom],
    [left, bottom + height],
    [left + width, bottom + height],
  ]) {
    const x = mirror ? -dx : dx
    ctx.bounds.add(ax + x * cos - dy * sin, ay + x * sin + dy * cos)
  }
}

const isCopper = (layer: number) => layer >= 1 && layer <= 16

export interface FileLayer {
  name?: string
  visible?: boolean
}

const BOARD_CORE = new Set([17, 18, 20, 21, 22, 44, 45])
const isBoardCore = (layer: number) => isCopper(layer) || BOARD_CORE.has(layer)
const isDesignAid = (layer: number) => layer >= 29 && layer <= 43

function collectLayers(
  buckets: Map<number, string[]>,
  table: Map<number, FileLayer>,
  schematic: boolean,
  view: [number, number, number, number],
): EagleLayerSvg[] {
  const order = schematic ? SCHEMATIC_ORDER : BOARD_STACK
  const known: Record<number, [string, string, boolean, LayerInfo['side']?]> = schematic
    ? SCHEMATIC_LAYERS
    : BOARD_LAYERS
  const hairline = `stroke-width="${n(Math.max(0.2, Math.max(view[2], view[3]) / 700))}"`
  const ordered = [...buckets.keys()].sort((a, b) => {
    const ia = order.indexOf(a)
    const ib = order.indexOf(b)
    return (ia < 0 ? 1000 + a : ia) - (ib < 0 ? 1000 + b : ib)
  })
  return ordered.map((number) => {
    const info =
      known[number] ??
      (number >= 2 && number <= 15 ? ['Inner ' + number, BOARD_COLORS['copper:inner'], true, 'both'] : null)
    const color = info?.[1] ?? UNKNOWN_LAYER_COLOR
    const file = table.get(number)
    const fallback = info?.[2] ?? number >= 100
    const visible = isBoardCore(number) || (!isDesignAid(number) && (file?.visible ?? fallback))
    const body = buckets.get(number)!.join('')
    return {
      number,
      name: file?.name ?? info?.[0] ?? `Layer ${number}`,
      color,
      visible,
      side: (info?.[3] as LayerInfo['side']) ?? 'both',
      body: body.includes(HAIRLINE_ATTR) ? body.replaceAll(HAIRLINE_ATTR, hairline) : body,
    }
  })
}

export function makeSheet(
  name: string,
  group: string,
  buckets: Map<number, string[]>,
  table: Map<number, FileLayer>,
  schematic: boolean,
  fit: Bounds,
  margin: number,
  focus?: Bounds,
): EagleSheet {
  const box = viewBox(fit, margin)
  const sheet: EagleSheet = { name, group, layers: collectLayers(buckets, table, schematic, box), viewBox: box }
  if (focus && !focus.empty) sheet.focus = viewBox(focus, margin)
  return sheet
}

export function around(outline: Bounds, bounds: Bounds) {
  const reach = Math.max(outline.maxX - outline.minX, outline.maxY - outline.minY)
  const out = new Bounds()
  out.add(Math.max(bounds.minX, outline.minX - reach), Math.max(bounds.minY, outline.minY - reach))
  out.add(Math.min(bounds.maxX, outline.maxX + reach), Math.min(bounds.maxY, outline.maxY + reach))
  out.add(outline.minX, outline.minY)
  out.add(outline.maxX, outline.maxY)
  return out
}

function viewBox(bounds: Bounds, margin: number): [number, number, number, number] {
  if (bounds.empty) return [0, 0, 1, 1]
  return [
    bounds.minX - margin,
    -(bounds.maxY + margin),
    bounds.maxX - bounds.minX + 2 * margin,
    bounds.maxY - bounds.minY + 2 * margin,
  ]
}

export const sharedBudget = () => ({ chars: MAX_SVG_CHARS, truncated: false })

export function newCtx(
  resolve: Ctx['resolve'],
  budget: Ctx['budget'],
  restringRules?: Ctx['restring'],
): Ctx & { buckets: Map<number, string[]> } {
  const buckets = new Map<number, string[]>()
  return {
    buckets,
    budget,
    emit: (layer, svg) => {
      budget.chars -= svg.length
      if (budget.chars < 0) {
        budget.truncated = true
        return
      }
      let list = buckets.get(layer)
      if (!list) buckets.set(layer, (list = []))
      list.push(svg)
    },
    bounds: new Bounds(),
    outline: new Bounds(),
    resolve,
    mapLayer: (l) => l,
    restring: restringRules ?? { pad: [0.25, 0.254, 0.508], via: [0.25, 0.2032, 0.508] },
    vias: 0,
  }
}

export function truncation(budget: Ctx['budget'], warnings: string[]) {
  if (budget.truncated) warnings.push('This drawing is too large to show in full, so some of it was left out.')
}
