import { transferablesOf } from '../../core/workers'
import { buildChains, faceBoundaries, featureEdges, weldPositions, type EdgeSet } from './edges'
import type { StepOrigin, UpAxis } from './stepHeader'

export { EDGE_ARC, EDGE_CIRCLE, EDGE_CURVE, EDGE_LINE, type EdgeSet } from './edges'

export interface ModelPart {
  name: string
  color: number | null
  position: Float32Array
  normal: Float32Array | null
  index: Uint32Array | null
  colors: Uint8Array | null
  uv?: Float32Array | null
  faces: Uint32Array | null
  edges: EdgeSet
  bounds: Float32Array
  triangles: number
  area: number
  volume: number
  matrix?: Float32Array | null
  look?: PartLook | null
}

export interface PartLook {
  material?: string | null
  density?: number | null
  appearance?: string | null
  opacity?: number | null
  metalness?: number | null
  roughness?: number | null
}

export type JointKind = 'rigid' | 'revolute' | 'slider' | 'cylindrical' | 'pin-slot' | 'planar' | 'ball'

export interface JointRange {
  min: number | null
  max: number | null
  value: number
}

export interface ModelJoint {
  name: string
  kind: JointKind
  origin: number[]
  axis: number[] | null
  slide?: number[] | null
  moving: number[]
  fixed: number[]
  rotation?: JointRange | null
  translation?: JointRange | null
  suppressed?: boolean
}

export interface ModelNode {
  name: string
  parts: number[]
  children: ModelNode[]
}

export type ModelUnit = 'mm' | 'cm' | 'm' | 'in' | 'unknown'

export interface ModelPreview {
  width: number
  height: number
  rgba: Uint8Array
}

export interface ModelData {
  parts: ModelPart[]
  root: ModelNode
  unit: ModelUnit
  upAxis: 'y' | 'z'
  warnings: string[]
  preview?: ModelPreview | null
  info?: { label: string; value: string }[]
  hidden?: number[]
  timeline?: ModelTimeline
  joints?: ModelJoint[]
}

export interface ModelPartial {
  parts?: { key: number; part: ModelPart; hidden?: boolean }[]
  waiting?: { key: number; name: string }[]
  total?: number
  root?: ModelNode
  upAxis?: 'y' | 'z'
  info?: ModelData['info']
  preview?: ModelPreview | null
}

export interface ModelSketch {
  segments: Float32Array
  ends: Uint32Array
  missing: number
}

export interface ModelTimeline {
  steps: string[]
  kinds: string[]
  times: (number | null)[]
  groups: { name: string; start: number; end: number }[]
  sketches: (ModelSketch | null)[]
  appear: (number | null)[]
  changed: number[][]
  keys?: string[]
}

export interface ModelHistory {
  parts: ModelPart[]
  appear: number[]
  until: (number | null)[]
  tools: number[]
  finals: Record<string, number>
}

export interface PartInput {
  name: string
  color: number | null
  position: Float32Array
  normal: Float32Array | null
  index: Uint32Array | null
  faces?: Uint32Array | null
  faceColors?: (number | null)[] | null
  colors?: Uint8Array | null
  uv?: Float32Array | null
  look?: PartLook | null
}

export const DEFAULT_COLOR = 0xb6c0be
const MAX_FEATURE_TRIANGLES = 3_000_000
const FLAT_NORMAL = 0.995
const UP_DOMINANCE = 2
const THIN_RATIO = 0.8

export function analyzePart(input: PartInput): ModelPart {
  const { position } = input
  const index = input.index ?? sequentialIndex(position.length / 3)
  const repaired = repairNonFinite(position, index)
  const stats = surfaceStats(position, index)
  const diagonal = Math.hypot(
    stats.bounds[3] - stats.bounds[0],
    stats.bounds[4] - stats.bounds[1],
    stats.bounds[5] - stats.bounds[2],
  )
  const weld = weldPositions(position, Math.max(diagonal * 1e-5, 1e-7))
  const triangles = index.length / 3
  const segments = input.faces
    ? faceBoundaries(index, input.faces, weld.ids)
    : triangles <= MAX_FEATURE_TRIANGLES
      ? featureEdges(position, index, weld.ids)
      : new Uint32Array(0)

  return {
    name: input.name,
    color: input.color,
    position,
    normal: input.normal,
    index: input.index ?? (repaired ? index : null),
    colors:
      input.colors ??
      faceVertexColors(position.length / 3, index, input.faces ?? null, input.faceColors ?? null, input.color),
    uv: input.uv ?? null,
    faces: input.faces ?? null,
    edges: buildChains(position, weld.representative, segments, diagonal),
    bounds: stats.bounds,
    triangles,
    area: stats.area,
    volume: stats.volume,
    look: input.look ?? null,
  }
}

function sequentialIndex(count: number) {
  const index = new Uint32Array(count)
  for (let i = 0; i < count; i++) index[i] = i
  return index
}

function repairNonFinite(position: Float32Array, index: Uint32Array) {
  let good = -1
  let bad: Uint8Array | null = null
  for (let i = 0; i < position.length; i += 3) {
    if (!Number.isFinite(position[i] + position[i + 1] + position[i + 2]))
      (bad ??= new Uint8Array(position.length / 3))[i / 3] = 1
    else if (good < 0) good = i / 3
  }
  if (!bad) return false
  for (let t = 0; t < index.length; t += 3)
    if (bad[index[t]] || bad[index[t + 1]] || bad[index[t + 2]]) index.fill(Math.max(good, 0), t, t + 3)
  for (let v = 0; v < bad.length; v++) {
    if (!bad[v]) continue
    if (good < 0) position.fill(0, v * 3, v * 3 + 3)
    else position.copyWithin(v * 3, good * 3, good * 3 + 3)
  }
  return true
}

function surfaceStats(position: Float32Array, index: Uint32Array) {
  const bounds = new Float32Array([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity])
  for (let k = 0; k < 3; k++) {
    let min = Infinity
    let max = -Infinity
    for (let i = k; i < position.length; i += 3) {
      const v = position[i]
      if (v < min) min = v
      if (v > max) max = v
    }
    bounds[k] = min
    bounds[k + 3] = max
  }
  let area = 0
  let volume = 0
  for (let t = 0; t < index.length; t += 3) {
    const a = index[t] * 3
    const b = index[t + 1] * 3
    const c = index[t + 2] * 3
    const ax = position[a],
      ay = position[a + 1],
      az = position[a + 2]
    const bx = position[b],
      by = position[b + 1],
      bz = position[b + 2]
    const cx = position[c],
      cy = position[c + 1],
      cz = position[c + 2]
    const ux = bx - ax,
      uy = by - ay,
      uz = bz - az
    const vx = cx - ax,
      vy = cy - ay,
      vz = cz - az
    const nx = uy * vz - uz * vy,
      ny = uz * vx - ux * vz,
      nz = ux * vy - uy * vx
    area += Math.sqrt(nx * nx + ny * ny + nz * nz) / 2
    volume += (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6
  }
  if (!Number.isFinite(bounds[0])) bounds.fill(0)
  return { bounds, area, volume }
}

function faceVertexColors(
  vertexCount: number,
  index: Uint32Array,
  faces: Uint32Array | null,
  faceColors: (number | null)[] | null,
  base: number | null,
) {
  if (!faces || !faceColors || !faceColors.some((c) => c !== null && c !== base)) return null
  const colors = new Uint8Array(vertexCount * 3)
  const fill = base ?? DEFAULT_COLOR
  const linear = new Map<number, number>()
  const write = (vertex: number, color: number) => {
    let converted = linear.get(color)
    if (converted === undefined) linear.set(color, (converted = toLinear(color)))
    writeColor(colors, vertex, converted)
  }
  for (let v = 0; v < vertexCount; v++) write(v, fill)
  for (let f = 0; f < faceColors.length; f++) {
    const color = faceColors[f]
    if (color === null) continue
    for (let t = faces[f * 2]; t <= faces[f * 2 + 1]; t++) for (let k = 0; k < 3; k++) write(index[t * 3 + k], color)
  }
  return colors
}

// Part and face colours are sRGB, while the colours of vertices are linear, as three.js expects them.
function toLinear(color: number) {
  const channel = (shift: number) => {
    const c = ((color >> shift) & 255) / 255
    return Math.round((c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4) * 255) << shift
  }
  return channel(16) | channel(8) | channel(0)
}

export function writeColor(colors: Uint8Array, vertex: number, color: number) {
  colors[vertex * 3] = (color >> 16) & 255
  colors[vertex * 3 + 1] = (color >> 8) & 255
  colors[vertex * 3 + 2] = color & 255
}

export function pruneTree(node: ModelNode, partCount: number): ModelNode | null {
  const children = node.children.map((c) => pruneTree(c, partCount)).filter((c): c is ModelNode => c !== null)
  const parts = node.parts.filter((p) => p >= 0 && p < partCount)
  if (parts.length === 0 && children.length === 0) return null
  if (parts.length === 0 && children.length === 1 && !node.name) return children[0]
  return { name: node.name, parts, children }
}

const METRES_HINT = 'The whole model is under 1 mm across, so it was probably exported in metres.'

function looksLikeMetres(parts: ModelPart[]) {
  const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
  for (const { bounds } of parts)
    for (let k = 0; k < 3; k++) {
      box[k] = Math.min(box[k], bounds[k])
      box[k + 3] = Math.max(box[k + 3], bounds[k + 3])
    }
  const largest = Math.max(box[3] - box[0], box[4] - box[1], box[5] - box[2])
  return largest > 0 && largest < 1
}

export function uprightAxis(parts: ModelPart[], origin?: StepOrigin | null): UpAxis {
  if (origin?.fixed && origin.up) return origin.up
  const flat = [0, 0, 0]
  for (const { position, index, triangles } of parts)
    for (let t = 0; t < triangles; t++) {
      const a = (index ? index[t * 3] : t * 3) * 3
      const b = (index ? index[t * 3 + 1] : t * 3 + 1) * 3
      const c = (index ? index[t * 3 + 2] : t * 3 + 2) * 3
      const ux = position[b] - position[a],
        uy = position[b + 1] - position[a + 1],
        uz = position[b + 2] - position[a + 2]
      const vx = position[c] - position[a],
        vy = position[c + 1] - position[a + 1],
        vz = position[c + 2] - position[a + 2]
      const nx = uy * vz - uz * vy,
        ny = uz * vx - ux * vz,
        nz = ux * vy - uy * vx
      const length = Math.sqrt(nx * nx + ny * ny + nz * nz)
      const limit = FLAT_NORMAL * length
      if (Math.abs(nx) >= limit) flat[0] += length
      else if (Math.abs(ny) >= limit) flat[1] += length
      else if (Math.abs(nz) >= limit) flat[2] += length
    }
  if (flat[1] > UP_DOMINANCE * Math.max(flat[0], flat[2])) return 'y'
  if (flat[2] > UP_DOMINANCE * Math.max(flat[0], flat[1])) return 'z'
  if (origin?.up) return origin.up
  const box = [Infinity, Infinity, -Infinity, -Infinity]
  for (const { bounds } of parts) {
    box[0] = Math.min(box[0], bounds[1])
    box[1] = Math.min(box[1], bounds[2])
    box[2] = Math.max(box[2], bounds[4])
    box[3] = Math.max(box[3], bounds[5])
  }
  return box[2] - box[0] < THIN_RATIO * (box[3] - box[1]) ? 'y' : 'z'
}

export function finishModel(
  parts: ModelPart[],
  root: ModelNode,
  data: Omit<ModelData, 'parts' | 'root'>,
  empty: string | null = 'This file has no surfaces to show.',
) {
  if (parts.length === 0 && empty !== null) throw new Error(empty)
  const tree = pruneTree(root, parts.length) ?? { name: '', parts: parts.map((_, i) => i), children: [] }
  const warnings = data.unit === 'unknown' && looksLikeMetres(parts) ? [...data.warnings, METRES_HINT] : data.warnings
  const model: ModelData = { ...data, warnings, parts, root: tree }
  return { result: model, transfer: transferablesOf(model) }
}

export function packColor(rgb: number[] | null | undefined) {
  if (!rgb || rgb.length < 3) return null
  return (Math.round(rgb[0] * 255) << 16) | (Math.round(rgb[1] * 255) << 8) | Math.round(rgb[2] * 255)
}
