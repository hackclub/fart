import type { BSplineSurface, Edge, Face } from './types'

// Ordinary surfaces are left alone; a modelled thread has hundreds of spans.
const MANY_SPANS = 48
const MARGIN = 1e-3

type Box = [number, number, number, number, number, number]

const emptyBox = (): Box => [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]

function grow(box: Box, points: ArrayLike<number>, at = 0) {
  for (let k = 0; k < 3; k++) {
    box[k] = Math.min(box[k], points[at + k])
    box[k + 3] = Math.max(box[k + 3], points[at + k])
  }
  return box
}

const touches = (a: Box, b: Box, by: number) =>
  a[0] - by <= b[3] &&
  b[0] - by <= a[3] &&
  a[1] - by <= b[4] &&
  b[1] - by <= a[4] &&
  a[2] - by <= b[5] &&
  b[2] - by <= a[5]

// Boxes that hold every point of an edge, a few poles at a time.
function edgeBoxes({ start, end, curve }: Edge): Box[] | null {
  const ends = grow(grow(emptyBox(), start.point), end.point)
  if (!curve) return null
  if (curve.type === 'line') return [ends]
  if (curve.type === 'ellipse') {
    const reach = Math.hypot(...curve.major) * Math.max(1, Math.abs(curve.ratio))
    return [
      grow(
        grow(
          ends,
          curve.center.map((v) => v - reach),
        ),
        curve.center.map((v) => v + reach),
      ),
    ]
  }
  const { points, rational, degree } = curve.spline
  const dims = rational ? 4 : 3
  const count = points.length / dims
  const boxes = [ends]
  for (let first = 0; first < Math.max(1, count - degree); first++) {
    const box = emptyBox()
    for (let i = first; i <= Math.min(first + degree, count - 1); i++) {
      if (rational && !(points[i * dims + 3] > 0)) return null
      grow(box, points, i * dims)
    }
    boxes.push(box)
  }
  return boxes
}

// The part of a long surface that a face can reach, cut where the surface is made of separate patches, so that the cut
// surface is the same one to the last digit. The poles around a patch hold it, and those around an edge hold the edge.
// A surface that comes to a point is kept whole, as a face can run up to the point without an edge there.
export function usedPart(spline: BSplineSurface, face: Face): BSplineSurface {
  const { uDegree, vDegree, uCount, vKnots, vMults, rational, points } = spline
  if (vKnots.length <= MANY_SPANS || spline.vClosed || face.loops.length === 0) return spline
  if (vMults.slice(1, -1).some((mult) => mult > vDegree)) return spline
  const dims = rational ? 4 : 3
  if (rational) for (let at = 3; at < points.length; at += 4) if (!(points[at] > 0)) return spline
  const pinched = (v: number) => {
    const box = emptyBox()
    for (let u = 0; u < uCount; u++) grow(box, points, (v * uCount + u) * dims)
    return Math.hypot(box[3] - box[0], box[4] - box[1], box[5] - box[2]) < 1e-9
  }
  if (pinched(0) || pinched(spline.vCount - 1)) return spline
  const edges: Box[] = []
  for (const { edge } of face.loops.flatMap((loop) => loop.coedges)) {
    const boxes = edgeBoxes(edge)
    if (!boxes) return spline
    edges.push(...boxes)
  }

  const cuts: { knot: number; row: number }[] = []
  let row = 0
  vMults.forEach((mult, knot) => {
    if (knot > 0) row += mult
    if (knot === 0 || mult === vDegree) cuts.push({ knot, row })
  })
  const all = edges.reduce((box, edge) => grow(grow(box, edge), edge, 3), emptyBox())
  const margin = Math.hypot(all[3] - all[0], all[4] - all[1], all[5] - all[2]) * MARGIN
  const reached = (from: number, to: number) => {
    for (let u = 0; u < Math.max(1, uCount - uDegree); u++) {
      const box = emptyBox()
      for (let v = from; v <= to; v++)
        for (let i = u; i <= Math.min(u + uDegree, uCount - 1); i++) grow(box, points, (v * uCount + i) * dims)
      if (touches(box, all, margin) && edges.some((edge) => touches(box, edge, margin))) return true
    }
    return false
  }
  const patches = cuts.slice(1).map((cut, i) => ({ from: cuts[i], to: cut }))
  const first = patches.findIndex(({ from, to }) => reached(from.row, to.row))
  if (first < 0) return spline
  const last = patches.findLastIndex(({ from, to }) => reached(from.row, to.row))
  const { from } = patches[Math.max(0, first - 1)]
  const { to } = patches[Math.min(patches.length - 1, last + 1)]
  if (to.knot - from.knot === vKnots.length - 1) return spline
  const mults = vMults.slice(from.knot, to.knot + 1)
  mults[0] = mults[mults.length - 1] = vDegree
  return {
    ...spline,
    vKnots: vKnots.slice(from.knot, to.knot + 1),
    vMults: mults,
    vCount: to.row - from.row + 1,
    points: points.slice(from.row * uCount * dims, (to.row + 1) * uCount * dims),
  }
}
