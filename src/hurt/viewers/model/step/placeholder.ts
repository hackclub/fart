export const PLACEHOLDER_IDS = 16
export const PLACEHOLDER_FACE = 9
const STEPS = 1024
const DIGIT = 512
export const MAX_PLACEHOLDERS = DIGIT * DIGIT
const UNITS = [1000, 1, 10, 25.4, 304.8, 100, 914.4, 0.001, 1e6]

const real = (value: number) => (Number.isInteger(value) ? `${value}.` : String(value).replace('e', 'E'))

// A right-angled triangle whose two legs hold a number, so that it can be recognised wherever it is placed. A solid gets
// it with a second one on its back, because OpenCascade turns a solid that isn't closed into a shell.
export function placeholderRecords(
  type: string,
  id: number,
  next: number,
  index: number,
  size: number,
  closed: boolean,
) {
  const a = size * (1 + (index % DIGIT) / STEPS)
  const b = size * (2 + Math.floor(index / DIGIT) / STEPS)
  const n = (k: number) => `#${next + k}`
  return (
    `${n(0)}=CARTESIAN_POINT('',(0.,0.,0.));\n` +
    `${n(1)}=CARTESIAN_POINT('',(${real(a)},0.,0.));\n` +
    `${n(2)}=CARTESIAN_POINT('',(0.,${real(b)},0.));\n` +
    `${n(3)}=DIRECTION('',(0.,0.,1.));\n` +
    `${n(4)}=DIRECTION('',(1.,0.,0.));\n` +
    `${n(5)}=AXIS2_PLACEMENT_3D('',${n(0)},${n(3)},${n(4)});\n` +
    `${n(6)}=PLANE('',${n(5)});\n` +
    `${n(7)}=POLY_LOOP('',(${n(0)},${n(1)},${n(2)}));\n` +
    `${n(8)}=FACE_OUTER_BOUND('',${n(7)},.T.);\n` +
    `${n(9)}=ADVANCED_FACE('',(${n(8)}),${n(6)},.T.);\n` +
    (closed
      ? `${n(10)}=DIRECTION('',(0.,0.,-1.));\n` +
        `${n(11)}=AXIS2_PLACEMENT_3D('',${n(0)},${n(10)},${n(4)});\n` +
        `${n(12)}=PLANE('',${n(11)});\n` +
        `${n(13)}=POLY_LOOP('',(${n(0)},${n(2)},${n(1)}));\n` +
        `${n(14)}=FACE_OUTER_BOUND('',${n(13)},.T.);\n` +
        `${n(15)}=ADVANCED_FACE('',(${n(14)}),${n(12)},.T.);\n`
      : '') +
    `#${id}=${type}('',(${n(9)}${closed ? `,${n(15)}` : ''}));\n`
  )
}

export interface Placeholder {
  index: number
  scale: number
  matrix: Float64Array
}

const snap = (value: number) => (Math.abs(value) < 1e-6 ? 0 : Math.abs(value) > 1 - 1e-12 ? Math.sign(value) : value)
const whole = (value: number) => (Math.abs(value - Math.round(value)) < 0.2 ? Math.round(value) : -1)

// Finds the number and the placement (column-major, without scale) of a placeholder from its triangle.
export function readPlaceholder(position: ArrayLike<number>, faces: number, size: number): Placeholder | null {
  if (faces < 1 || faces > 2 || position.length !== faces * 9) return null
  const points = [0, 3, 6].map((i) => [position[i], position[i + 1], position[i + 2]])
  for (const origin of points) {
    const [x, y] = points
      .filter((p) => p !== origin)
      .map((p) => {
        const leg = p.map((v, k) => v - origin[k])
        const length = Math.hypot(...leg)
        return { length, unit: leg.map((v) => v / length) }
      })
      .sort((p, q) => p.length - q.length)
    if (Math.abs(x.unit[0] * y.unit[0] + x.unit[1] * y.unit[1] + x.unit[2] * y.unit[2]) > 1e-3) continue
    const scale = UNITS.find((unit) => x.length > size * unit * 0.9999 && x.length < size * unit * 1.5)
    if (!scale) return null
    const low = whole((x.length / (size * scale) - 1) * STEPS)
    const high = whole((y.length / (size * scale) - 2) * STEPS)
    if (low < 0 || low >= DIGIT || high < 0 || high >= DIGIT) return null
    const [ux, uy] = [x.unit.map(snap), y.unit.map(snap)]
    const uz = [0, 1, 2].map((k) => ux[(k + 1) % 3] * uy[(k + 2) % 3] - ux[(k + 2) % 3] * uy[(k + 1) % 3])
    return {
      index: low + high * DIGIT,
      scale,
      matrix: Float64Array.from([...ux, 0, ...uy, 0, ...uz, 0, ...origin, 1]),
    }
  }
  return null
}
