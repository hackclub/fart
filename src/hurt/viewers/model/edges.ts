export const EDGE_CURVE = 0
export const EDGE_LINE = 1
export const EDGE_CIRCLE = 2
export const EDGE_ARC = 3

export interface EdgeSet {
  points: Float32Array
  offsets: Uint32Array
  kinds: Uint8Array
  circles: Float32Array
  corners: Float32Array
}

const FEATURE_ANGLE = Math.cos((30 * Math.PI) / 180)
const SMOOTH = -1
const SHARP = -2

export function weldPositions(position: Float32Array, tolerance: number) {
  const count = position.length / 3
  const inverse = 1 / tolerance
  const size = tableSize(count)
  const mask = size - 1
  const table = new Int32Array(size).fill(-1)
  const ids = new Uint32Array(count)
  const representative = new Uint32Array(count)
  let welded = 0
  for (let i = 0; i < count; i++) {
    const x = Math.round(position[i * 3] * inverse)
    const y = Math.round(position[i * 3 + 1] * inverse)
    const z = Math.round(position[i * 3 + 2] * inverse)
    let slot = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & mask
    for (;;) {
      const id = table[slot]
      if (id < 0) {
        table[slot] = welded
        representative[welded] = i
        ids[i] = welded++
        break
      }
      const r = representative[id] * 3
      if (
        Math.round(position[r] * inverse) === x &&
        Math.round(position[r + 1] * inverse) === y &&
        Math.round(position[r + 2] * inverse) === z
      ) {
        ids[i] = id
        break
      }
      slot = (slot + 1) & mask
    }
  }
  return { ids, representative: representative.subarray(0, welded) }
}

function tableSize(entries: number) {
  let size = 16
  while (size < entries * 2) size <<= 1
  return size
}

// Numbers the edges between welded corners in the order they are first met.
class EdgeTable {
  low = new Uint32Array(8)
  high = new Uint32Array(8)
  value = new Int32Array(8)
  count = 0
  #slots = new Int32Array(16).fill(-1)
  #mask = 15

  reset(expected: number) {
    const size = tableSize(expected)
    if (size > this.#slots.length) this.#slots = new Int32Array(size)
    this.#mask = size - 1
    this.#slots.fill(-1, 0, size)
    this.count = 0
    if (this.low.length < size / 2) this.#resize(size / 2)
  }

  entry(a: number, b: number) {
    const low = a < b ? a : b
    const high = a < b ? b : a
    const slots = this.#slots
    const mask = this.#mask
    let slot = hash(low, high) & mask
    for (;;) {
      const at = slots[slot]
      if (at < 0) break
      if (this.low[at] === low && this.high[at] === high) return at
      slot = (slot + 1) & mask
    }
    const added = this.count++
    slots[slot] = added
    if (added >= this.low.length) this.#resize(added * 2)
    this.low[added] = low
    this.high[added] = high
    this.value[added] = 0
    if (this.count * 2 > mask) this.#rehash()
    return added
  }

  #resize(length: number) {
    const grow = <T extends Uint32Array | Int32Array>(from: T, to: T) => (to.set(from), to)
    this.low = grow(this.low, new Uint32Array(length))
    this.high = grow(this.high, new Uint32Array(length))
    this.value = grow(this.value, new Int32Array(length))
  }

  #rehash() {
    const size = (this.#mask + 1) * 2
    const mask = size - 1
    const slots = size > this.#slots.length ? new Int32Array(size) : this.#slots
    slots.fill(-1, 0, size)
    for (let i = 0; i < this.count; i++) {
      let slot = hash(this.low[i], this.high[i]) & mask
      while (slots[slot] >= 0) slot = (slot + 1) & mask
      slots[slot] = i
    }
    this.#slots = slots
    this.#mask = mask
  }
}

function hash(low: number, high: number) {
  const mixed = Math.imul(low, 0x9e3779b1) ^ Math.imul(high, 0x85ebca6b)
  return mixed ^ (mixed >>> 15)
}

export function faceBoundaries(index: Uint32Array, faces: Uint32Array, ids: Uint32Array) {
  const seen = new EdgeTable()
  const local = new EdgeTable()
  for (let f = 0; f < faces.length; f += 2) {
    const start = faces[f] * 3
    const end = faces[f + 1] * 3 + 3
    if (end <= start) continue
    local.reset(end - start)
    for (let i = start; i < end; i += 3) {
      const a = ids[index[i]]
      const b = ids[index[i + 1]]
      const c = ids[index[i + 2]]
      if (a !== b) local.value[local.entry(a, b)]++
      if (b !== c) local.value[local.entry(b, c)]++
      if (c !== a) local.value[local.entry(c, a)]++
    }
    for (let e = 0; e < local.count; e++) if (local.value[e] === 1) seen.entry(local.low[e], local.high[e])
  }
  return segmentsOf(seen, () => true)
}

export function featureEdges(position: Float32Array, index: Uint32Array, ids: Uint32Array) {
  const triangles = index.length / 3
  const normals = triangleNormals(position, index)
  const edges = new EdgeTable()
  edges.reset(triangles * 1.5)
  for (let t = 0; t < triangles; t++) {
    for (let k = 0; k < 3; k++) {
      const a = ids[index[t * 3 + k]]
      const b = ids[index[t * 3 + ((k + 1) % 3)]]
      if (a === b) continue
      const known = edges.count
      const e = edges.entry(a, b)
      if (e === known) {
        edges.value[e] = t
        continue
      }
      const other = edges.value[e]
      if (other < 0) continue
      const dot =
        normals[t * 3] * normals[other * 3] +
        normals[t * 3 + 1] * normals[other * 3 + 1] +
        normals[t * 3 + 2] * normals[other * 3 + 2]
      edges.value[e] = dot < FEATURE_ANGLE ? SHARP : SMOOTH
    }
  }
  return segmentsOf(edges, (e) => edges.value[e] !== SMOOTH)
}

function segmentsOf(edges: EdgeTable, keep: (edge: number) => boolean) {
  const out = new Uint32Array(edges.count * 2)
  let at = 0
  for (let e = 0; e < edges.count; e++) {
    if (!keep(e)) continue
    out[at++] = edges.low[e]
    out[at++] = edges.high[e]
  }
  return out.subarray(0, at)
}

function triangleNormals(position: Float32Array, index: Uint32Array) {
  const normals = new Float32Array(index.length)
  for (let t = 0; t < index.length; t += 3) {
    const a = index[t] * 3
    const b = index[t + 1] * 3
    const c = index[t + 2] * 3
    const ux = position[b] - position[a],
      uy = position[b + 1] - position[a + 1],
      uz = position[b + 2] - position[a + 2]
    const vx = position[c] - position[a],
      vy = position[c + 1] - position[a + 1],
      vz = position[c + 2] - position[a + 2]
    const nx = uy * vz - uz * vy,
      ny = uz * vx - ux * vz,
      nz = ux * vy - uy * vx
    const length = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1
    normals[t] = nx / length
    normals[t + 1] = ny / length
    normals[t + 2] = nz / length
  }
  return normals
}

export function buildChains(
  position: Float32Array,
  representative: Uint32Array,
  segments: Uint32Array,
  diagonal: number,
): EdgeSet {
  const segmentCount = segments.length / 2
  const first = new Uint32Array(representative.length + 1)
  for (let i = 0; i < segments.length; i++) first[segments[i] + 1]++
  for (let n = 1; n < first.length; n++) first[n] += first[n - 1]
  const filled = first.slice()
  const links = new Uint32Array(segments.length)
  for (let i = 0; i < segments.length; i++) links[filled[segments[i]]++] = i >> 1

  const used = new Uint8Array(segmentCount)
  const visited = new Uint8Array(representative.length)
  const points = new Float32Array(segmentCount * 6)
  const offsets = new Uint32Array(segmentCount + 1)
  const kinds = new Uint8Array(segmentCount)
  const circles = new Float32Array(segmentCount * 7).fill(NaN)
  const corners = new Float32Array(segments.length * 3)
  let pointCount = 0
  let chains = 0
  let cornerCount = 0
  const copy = (node: number, into: Float32Array, at: number) => {
    const v = representative[node] * 3
    into[at * 3] = position[v]
    into[at * 3 + 1] = position[v + 1]
    into[at * 3 + 2] = position[v + 2]
  }

  const walk = (start: number, from: number) => {
    let node = start
    let segment = from
    copy(start, points, pointCount++)
    for (;;) {
      used[segment] = 1
      node = segments[segment * 2] === node ? segments[segment * 2 + 1] : segments[segment * 2]
      copy(node, points, pointCount++)
      const at = first[node]
      if (first[node + 1] - at !== 2 || node === start) break
      const onward = links[at] === segment ? links[at + 1] : links[at]
      if (used[onward]) break
      segment = onward
    }
    kinds[chains] = classifyChain(points, offsets[chains], pointCount, node === start, diagonal, circles, chains * 7)
    offsets[++chains] = pointCount
  }

  for (let i = 0; i < segments.length; i++) {
    const node = segments[i]
    if (visited[node]) continue
    visited[node] = 1
    if (first[node + 1] - first[node] === 2) continue
    copy(node, corners, cornerCount++)
    for (let l = first[node]; l < first[node + 1]; l++) if (!used[links[l]]) walk(node, links[l])
  }
  for (let s = 0; s < segmentCount; s++) if (!used[s]) walk(segments[s * 2], s)

  return {
    points: points.slice(0, pointCount * 3),
    offsets: offsets.slice(0, chains + 1),
    kinds: kinds.slice(0, chains),
    circles: circles.slice(0, chains * 7),
    corners: corners.slice(0, cornerCount * 3),
  }
}

function classifyChain(
  p: Float32Array,
  start: number,
  end: number,
  closed: boolean,
  diagonal: number,
  circles: Float32Array,
  into: number,
) {
  const n = end - start
  const tolerance = Math.max(diagonal * 1e-5, 1e-6)
  if (!closed && isStraight(p, start, end, tolerance)) return EDGE_LINE
  if (n < (closed ? 6 : 4)) return EDGE_CURVE
  const circle = circumcircle(p, start, start + Math.floor(n / 3), start + Math.floor((2 * n) / 3))
  if (!circle) return EDGE_CURVE
  const [cx, cy, cz, nx, ny, nz, r] = circle
  const limit = Math.max(r * 2e-3, tolerance)
  let sweep = 0
  let px = p[start * 3] - cx,
    py = p[start * 3 + 1] - cy,
    pz = p[start * 3 + 2] - cz
  for (let i = start; i < end; i++) {
    const dx = p[i * 3] - cx,
      dy = p[i * 3 + 1] - cy,
      dz = p[i * 3 + 2] - cz
    const off = Math.abs(Math.sqrt(dx * dx + dy * dy + dz * dz) - r)
    if (off > limit || Math.abs(dx * nx + dy * ny + dz * nz) > limit) return EDGE_CURVE
    if (!closed && i > start) sweep += Math.acos(Math.min(1, Math.max(-1, (dx * px + dy * py + dz * pz) / (r * r))))
    px = dx
    py = dy
    pz = dz
  }
  if (!closed && sweep <= (10 * Math.PI) / 180) return EDGE_CURVE
  circles.set(circle, into)
  return closed ? EDGE_CIRCLE : EDGE_ARC
}

function isStraight(p: Float32Array, start: number, end: number, tolerance: number) {
  const s = start * 3
  const e = end * 3 - 3
  const dx = p[e] - p[s],
    dy = p[e + 1] - p[s + 1],
    dz = p[e + 2] - p[s + 2]
  const length = Math.sqrt(dx * dx + dy * dy + dz * dz)
  if (length < tolerance) return false
  for (let i = s + 3; i < e; i += 3) {
    const vx = p[i] - p[s],
      vy = p[i + 1] - p[s + 1],
      vz = p[i + 2] - p[s + 2]
    const x = vy * dz - vz * dy,
      y = vz * dx - vx * dz,
      z = vx * dy - vy * dx
    if (Math.sqrt(x * x + y * y + z * z) / length > tolerance * 10) return false
  }
  return true
}

function circumcircle(p: Float32Array, i0: number, i1: number, i2: number) {
  const ax = p[i1 * 3] - p[i0 * 3],
    ay = p[i1 * 3 + 1] - p[i0 * 3 + 1],
    az = p[i1 * 3 + 2] - p[i0 * 3 + 2]
  const bx = p[i2 * 3] - p[i0 * 3],
    by = p[i2 * 3 + 1] - p[i0 * 3 + 1],
    bz = p[i2 * 3 + 2] - p[i0 * 3 + 2]
  const wx = ay * bz - az * by,
    wy = az * bx - ax * bz,
    wz = ax * by - ay * bx
  const w2 = wx * wx + wy * wy + wz * wz
  if (w2 < 1e-18) return null
  const a2 = ax * ax + ay * ay + az * az
  const b2 = bx * bx + by * by + bz * bz
  const ux = (a2 * (by * wz - bz * wy) + b2 * (wy * az - wz * ay)) / (2 * w2)
  const uy = (a2 * (bz * wx - bx * wz) + b2 * (wz * ax - wx * az)) / (2 * w2)
  const uz = (a2 * (bx * wy - by * wx) + b2 * (wx * ay - wy * ax)) / (2 * w2)
  const w = Math.sqrt(w2)
  return [p[i0 * 3] + ux, p[i0 * 3 + 1] + uy, p[i0 * 3 + 2] + uz, wx / w, wy / w, wz / w, Math.hypot(ux, uy, uz)]
}
