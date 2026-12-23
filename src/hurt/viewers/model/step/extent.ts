import { MISSING, bodyText, refsOf, splitArgs, typeFlags, type StepRecords } from './records'
import { pointReader, type Vector } from './shapes'

const ARC_STEP = Math.PI / 18
const BULGE = 1.5

const cross = (a: Vector, b: Vector): Vector => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
]
const dot = (a: Vector, b: Vector) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const unit = (a: Vector): Vector => {
  const length = Math.hypot(...a) || 1
  return [a[0] / length, a[1] / length, a[2] / length]
}

export function frameReader(records: StepRecords) {
  const point = pointReader(records)
  const at = (record: number | undefined, other: Vector) =>
    record === undefined || record === MISSING ? other : point(record)
  return (placement: number) => {
    const [location, axis, along] = refsOf(records, placement)
    const z = unit(at(axis, [0, 0, 1]))
    let x = unit(at(along, [1, 0, 0]))
    x = unit(x.map((v, k) => v - dot(x, z) * z[k]) as Vector)
    return { origin: at(location, [0, 0, 0]), x, y: cross(z, x), z }
  }
}

// Points that reach about as far as the shape does, in the file's own units. The poles of a surface can lie well outside
// its edges, so they only count when the surface bulges out far beyond them.
export function extentReader(records: StepRecords) {
  const { types, names } = records
  const point = pointReader(records)
  const frame = frameReader(records)
  const code = (name: string) => names.indexOf(name)
  const edge = code('EDGE_CURVE')
  const vertex = code('VERTEX_POINT')
  const round = typeFlags(records, ['CIRCLE', 'ELLIPSE'])
  const wrapped = typeFlags(records, ['SURFACE_CURVE', 'SEAM_CURVE', 'INTERSECTION_CURVE'])
  const splines = (kind: string) =>
    typeFlags(
      records,
      names.filter((name) => /^(B_SPLINE|QUASI_UNIFORM|UNIFORM|BEZIER)_/.test(name) && name.includes(kind)),
    )
  const curves = splines('CURVE')
  const surfaces = splines('SURFACE')
  const cartesian = code('CARTESIAN_POINT')

  const arc = (record: number, out: number[]) => {
    const [from, to, ref] = refsOf(records, record)
    if (ref === undefined || ref === MISSING || from === MISSING || to === MISSING) return
    const curve = wrapped[types[ref]] ? refsOf(records, ref)[0] : ref
    if (curve === undefined || curve === MISSING || !round[types[curve]]) return
    const { origin, x, y } = frame(refsOf(records, curve)[0])
    const [, , a, b = a] = splitArgs(bodyText(records, curve)).map(Number)
    const angle = (v: number) => {
      const p = point(refsOf(records, v)[0])
      const d: Vector = [p[0] - origin[0], p[1] - origin[1], p[2] - origin[2]]
      return Math.atan2(dot(d, y) / b, dot(d, x) / a)
    }
    let start = angle(from)
    let end = angle(to)
    if (/\.F\.\s*\)$/.test(bodyText(records, record))) [start, end] = [end, start]
    if (from === to || end <= start + 1e-9) end += 2 * Math.PI
    const steps = Math.ceil((end - start) / ARC_STEP)
    for (let i = 1; i < steps; i++) {
      const t = start + ((end - start) * i) / steps
      for (let k = 0; k < 3; k++) out.push(origin[k] + a * Math.cos(t) * x[k] + b * Math.sin(t) * y[k])
    }
  }

  return (shape: Uint32Array) => {
    const out: number[] = []
    const poles: number[] = []
    for (const record of shape) {
      const type = types[record]
      if (type === vertex) {
        const ref = refsOf(records, record)[0]
        if (ref !== undefined && ref !== MISSING) out.push(...point(ref))
      } else if (type === edge) arc(record, out)
      else if (curves[type] || surfaces[type] || type === 0) {
        const list = curves[type] || (type === 0 && /B_SPLINE_CURVE/.test(bodyText(records, record))) ? out : poles
        for (const ref of refsOf(records, record))
          if (ref !== MISSING && types[ref] === cartesian) list.push(...point(ref))
      }
    }
    return Float64Array.from(poles.length > 0 && sizeOf(poles) > sizeOf(out) * BULGE ? [...out, ...poles] : out)
  }
}

const IDENTITY = Array.from({ length: 16 }, (_, i) => (i % 5 === 0 ? 1 : 0))

function sizeOf(points: number[]) {
  const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
  growBox(box, points, IDENTITY, 1)
  return points.length > 0 ? averageSize(box) : 0
}

export function growBox(box: number[], points: ArrayLike<number>, matrix: ArrayLike<number>, scale: number) {
  for (let i = 0; i < points.length; i += 3)
    for (let k = 0; k < 3; k++) {
      const v =
        scale * (matrix[k] * points[i] + matrix[4 + k] * points[i + 1] + matrix[8 + k] * points[i + 2]) + matrix[12 + k]
      if (v < box[k]) box[k] = v
      if (v > box[k + 3]) box[k + 3] = v
    }
}

export const averageSize = (box: number[]) => (box[3] - box[0] + box[4] - box[1] + box[5] - box[2]) / 3
