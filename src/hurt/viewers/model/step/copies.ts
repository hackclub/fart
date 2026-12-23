import { type StepRecords } from './records'
import { numberReader, pointReader, type ShapeRecords, type Vector } from './shapes'

const LOOSE = 1e-6

const minus = (a: Vector, b: Vector): Vector => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const length = (a: Vector) => Math.hypot(a[0], a[1], a[2])
const cross = (a: Vector, b: Vector): Vector => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
]
const unit = (a: Vector): Vector => {
  const size = length(a) || 1
  return [a[0] / size, a[1] / size, a[2] / size]
}

function frame(o: Vector, a: Vector, b: Vector) {
  const x = unit(minus(a, o))
  const z = unit(cross(x, minus(b, o)))
  return [x, cross(z, x), z]
}

function farthest(points: Vector[], score: (p: Vector) => number) {
  let best = 0
  let most = -1
  points.forEach((p, i) => {
    const value = score(p)
    if (value > most) {
      most = value
      best = i
    }
  })
  return { best, most }
}

// The move (column-major, in the file's units) that turns one shape into another that is built the same way, or null when
// they differ by more than a move.
export function copyFinder(records: StepRecords) {
  const { types, names, bytes, bodies, ends } = records
  const point = pointReader(records)
  const first = numberReader(records)
  const second = numberReader(records)
  const cartesian = names.indexOf('CARTESIAN_POINT')
  const direction = names.indexOf('DIRECTION')
  const sameText = (a: number, b: number) => {
    const size = ends[a] - bodies[a]
    if (ends[b] - bodies[b] !== size) return false
    for (let i = 0; i < size; i++) if (bytes[bodies[a] + i] !== bytes[bodies[b] + i]) return false
    return true
  }
  const sameNumbers = (a: number, b: number) => {
    if (sameText(a, b)) return true
    first.open(a)
    second.open(b)
    for (;;) {
      const p = first.next()
      const q = second.next()
      if (Number.isNaN(p) || Number.isNaN(q)) return Number.isNaN(p) && Number.isNaN(q)
      if (Math.abs(p - q) > LOOSE * Math.max(Math.abs(p), Math.abs(q)) && Math.abs(p - q) > 1e-12) return false
    }
  }

  const reaches = new Map<ShapeRecords, [number, number]>()
  const reachOf = (shape: ShapeRecords) => {
    let found = reaches.get(shape)
    if (!found) {
      const points = [...shape.records].filter((record) => types[record] === cartesian).map(point)
      const distances = points.map((p) => length(minus(p, points[0])))
      found = [distances.reduce((most, d) => Math.max(most, d), 0), distances.reduce((sum, d) => sum + d, 0)]
      reaches.set(shape, found)
    }
    return found
  }
  const near = (a: number, b: number) => Math.abs(a - b) <= LOOSE * 10 * Math.max(a, b)

  return (from: ShapeRecords, to: ShapeRecords): Float64Array | null => {
    const count = from.records.length
    if (to.records.length !== count) return null
    const reach = reachOf(from)
    if (!reachOf(to).every((value, i) => near(value, reach[i]))) return null
    const points: [Vector[], Vector[]] = [[], []]
    const directions: [Vector[], Vector[]] = [[], []]
    for (let i = 0; i < count; i++) {
      const a = from.records[i]
      const b = to.records[i]
      if (a === b) continue
      const type = types[a]
      if (type !== types[b]) return null
      const list = type === cartesian ? points : type === direction ? directions : null
      if (!list) {
        if (!sameNumbers(a, b)) return null
        continue
      }
      list[0].push(point(a))
      list[1].push(point(b))
    }
    const [p, q] = points
    if (p.length < 3) return null
    const far = farthest(p, (v) => length(minus(v, p[0])))
    const axis = unit(minus(p[far.best], p[0]))
    const wide = farthest(p, (v) => length(cross(axis, minus(v, p[0]))))
    if (wide.most < far.most * 1e-3) return null
    const f = frame(p[0], p[far.best], p[wide.best])
    const t = frame(q[0], q[far.best], q[wide.best])
    const turn = (v: Vector): Vector => {
      const local = f.map((axis) => axis[0] * v[0] + axis[1] * v[1] + axis[2] * v[2])
      return [0, 1, 2].map((k) => t[0][k] * local[0] + t[1][k] * local[1] + t[2][k] * local[2]) as Vector
    }
    const limit = far.most * LOOSE
    for (let i = 0; i < p.length; i++) {
      const moved = turn(minus(p[i], p[0]))
      if (length(minus(moved, minus(q[i], q[0]))) > limit) return null
    }
    for (let i = 0; i < directions[0].length; i++)
      if (length(minus(turn(directions[0][i]), directions[1][i])) > LOOSE * 10) return null
    const offset = minus(q[0], turn(p[0]))
    return Float64Array.from([...turn([1, 0, 0]), 0, ...turn([0, 1, 0]), 0, ...turn([0, 0, 1]), 0, ...offset, 1])
  }
}
