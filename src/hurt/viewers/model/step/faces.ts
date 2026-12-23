import type { OcctMesh, OcctResult } from '../occt'
import { coloursOf, styleRecord, type StepShape } from './outline'
import { PIECE_PRODUCT_IDS, pieceProduct, pieceStart } from './pieces'
import { PLACEHOLDER_FACE, PLACEHOLDER_IDS, placeholderRecords } from './placeholder'
import { MISSING, bodyText, refsOf, typeFlags, writeStep, type StepRecords } from './records'
import type { ShapeRecords } from './shapes'

export const LARGE_SOLID = 2.5e6
const GROUP_BYTES = 1.5e6
const LEAST_FACES = 40
const LEVELS = 64

export interface FaceGroup {
  core: number[]
  halo: number[]
}

export interface LargeSolid {
  faces: number[]
  near: Set<number>[]
  groups: FaceGroup[]
}

// The faces OpenCascade made of a group: for each its number, mesh, first triangle, triangles, first corner and corners.
export interface GroupFaces {
  table: Int32Array
  position: Float32Array
  normal: Float32Array
  index: Uint32Array
}

type Walk = (roots: number[]) => ShapeRecords

// Shares the faces of a solid out over groups of neighbours. Every group also gets the faces around it, so that the edges
// it shares with another group are read and divided the same way on both sides.
export function splitSolid(records: StepRecords, shape: StepShape, walk: Walk): LargeSolid | null {
  const { types } = records
  if (records.names[types[shape.item]] !== 'MANIFOLD_SOLID_BREP') return null
  const faceTypes = typeFlags(records, ['ADVANCED_FACE'])
  const boundTypes = typeFlags(records, ['FACE_OUTER_BOUND', 'FACE_BOUND'])
  const [edgeLoop, vertexLoop, orientedEdge] = ['EDGE_LOOP', 'VERTEX_LOOP', 'ORIENTED_EDGE'].map((name) =>
    records.names.indexOf(name),
  )
  const faces = [...refsOf(records, shape.shells[0])]
  if (faces.length < LEAST_FACES || new Set(faces).size !== faces.length) return null
  const users = new Map<number, number[]>()
  for (const [i, face] of faces.entries()) {
    if (face === MISSING || !faceTypes[types[face]]) return null
    for (const bound of refsOf(records, face).slice(0, -1)) {
      if (bound === MISSING || !boundTypes[types[bound]]) return null
      const loop = refsOf(records, bound)[0]
      if (types[loop] === vertexLoop) continue
      if (types[loop] !== edgeLoop) return null
      for (const oriented of refsOf(records, loop)) {
        if (types[oriented] !== orientedEdge) return null
        const edge = refsOf(records, oriented).at(-1)!
        const list = users.get(edge)
        if (list) list.push(i)
        else users.set(edge, [i])
      }
    }
  }
  const near = faces.map(() => new Set<number>())
  for (const list of users.values()) {
    if (list.length !== 2) return null
    near[list[0]].add(list[1])
    near[list[1]].add(list[0])
  }

  const weights = faces.map((face) => walk([face]).bytes)
  const owner = new Int32Array(faces.length).fill(-1)
  const cores: number[][] = []
  for (let seed = 0; seed < faces.length; seed++) {
    if (owner[seed] >= 0) continue
    const queue = [seed]
    const core: number[] = []
    let bytes = 0
    for (let at = 0; at < queue.length && bytes < GROUP_BYTES; at++) {
      const face = queue[at]
      if (owner[face] >= 0) continue
      owner[face] = cores.length
      core.push(face)
      bytes += weights[face]
      for (const other of near[face]) if (owner[other] < 0) queue.push(other)
    }
    cores.push(core)
  }
  const groups = joinSmall(cores, weights).map((core): FaceGroup => {
    const own = new Set(core)
    const halo = new Set(core.flatMap((face) => [...near[face]].filter((other) => !own.has(other))))
    return { core: core.sort((a, b) => a - b), halo: [...halo].sort((a, b) => a - b) }
  })
  return groups.length > 1 ? { faces, near, groups } : null
}

function joinSmall(cores: number[][], weights: number[]) {
  const sized = cores.map((core) => ({ core, bytes: core.reduce((sum, face) => sum + weights[face], 0) }))
  sized.sort((a, b) => b.bytes - a.bytes)
  const out: typeof sized = []
  for (const group of sized) {
    const open = out.find(({ bytes }) => bytes + group.bytes <= GROUP_BYTES)
    if (open) {
      open.core.push(...group.core)
      open.bytes += group.bytes
    } else out.push({ core: [...group.core], bytes: group.bytes })
  }
  return out.map(({ core }) => core)
}

const real = (value: number) => (Number.isInteger(value) ? `${value}.` : String(value))
const digits = (index: number) => [index % LEVELS, Math.floor(index / LEVELS) % LEVELS, Math.floor(index / LEVELS ** 2)]

// A file with the group's faces, each painted with a colour that says which face it is.
export function writeGroup(records: StepRecords, shape: StepShape, solid: LargeSolid, group: FaceGroup, walk: Walk) {
  const { ids, count } = records
  const indexes = [...group.core, ...group.halo].sort((a, b) => a - b)
  const own = indexes.map((index) => solid.faces[index])
  const wanted = new Uint8Array(count)
  for (const root of [...own, shape.context]) for (const record of walk([root]).records) wanted[record] = 1
  const list: number[] = []
  for (let i = 0; i < count; i++) if (wanted[i]) list.push(i)
  const start = pieceStart(records.maxId + 1)
  let next = start.next
  let extra =
    start.text +
    pieceProduct(start, next, 0, next + PIECE_PRODUCT_IDS + 1, ids[shape.context]) +
    `#${next + PIECE_PRODUCT_IDS}=OPEN_SHELL('',(${own.map((face) => `#${ids[face]}`)}));\n` +
    `#${next + PIECE_PRODUCT_IDS + 1}=SHELL_BASED_SURFACE_MODEL('',(#${next + PIECE_PRODUCT_IDS}));\n`
  next += PIECE_PRODUCT_IDS + 2
  for (const [i, index] of indexes.entries()) {
    const colour = digits(index).map((digit) => real(digit / (LEVELS - 1)))
    extra += paint(next, ids[own[i]], colour)
    next += 8
  }
  return writeStep(records, Uint32Array.from(list), extra)
}

const paint = (id: number, target: number, colour: string[]) =>
  `#${id}=COLOUR_RGB('',${colour});\n` +
  `#${id + 1}=FILL_AREA_STYLE_COLOUR('',#${id});\n` +
  `#${id + 2}=FILL_AREA_STYLE('',(#${id + 1}));\n` +
  `#${id + 3}=SURFACE_STYLE_FILL_AREA(#${id + 2});\n` +
  `#${id + 4}=SURFACE_SIDE_STYLE('',(#${id + 3}));\n` +
  `#${id + 5}=SURFACE_STYLE_USAGE(.BOTH.,#${id + 4});\n` +
  `#${id + 6}=PRESENTATION_STYLE_ASSIGNMENT((#${id + 5}));\n` +
  `#${id + 7}=STYLED_ITEM('',(#${id + 6}),#${target});\n`

// OpenCascade gives the file's sRGB colours back as linear ones.
const encoded = (value: number) => (value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055)

export function faceIndex(colour: number[] | null) {
  if (!colour) return -1
  const [a, b, c] = colour.map((value) => Math.round(encoded(value) * (LEVELS - 1)))
  return a + b * LEVELS + c * LEVELS ** 2
}

const COLUMNS = 6

export function readGroup(result: OcctResult): GroupFaces {
  const rows: number[] = []
  const pieces: { position: ArrayLike<number>; normal: ArrayLike<number> | undefined; from: number; to: number }[] = []
  const index: number[] = []
  let corners = 0
  result.meshes.forEach((mesh, m) => {
    const { position, normal } = mesh.attributes
    const triangles = mesh.index?.array ?? []
    for (const { first, last, color } of mesh.brep_faces ?? []) {
      const face = faceIndex(color)
      if (face < 0) throw new Error('A face lost its number.')
      let from = Infinity
      let to = 0
      for (let i = first * 3; i < (last + 1) * 3; i++) {
        from = Math.min(from, triangles[i])
        to = Math.max(to, triangles[i] + 1)
      }
      const count = Math.max(0, last - first + 1)
      rows.push(face, m, index.length / 3, count, corners, count && to - from)
      if (count === 0) continue
      for (let i = first * 3; i < (last + 1) * 3; i++) index.push(triangles[i] - from)
      pieces.push({ position: position.array, normal: normal?.array, from, to })
      corners += to - from
    }
  })
  const out = { position: new Float32Array(corners * 3), normal: new Float32Array(corners * 3) }
  let at = 0
  for (const { position, normal, from, to } of pieces)
    for (let i = from * 3; i < to * 3; i++, at++) {
      out.position[at] = position[i]
      out.normal[at] = normal?.[i] ?? 0
    }
  return { table: Int32Array.from(rows), index: Uint32Array.from(index), ...out }
}

interface Copy {
  group: GroupFaces
  node: number
  row: number
}

const cell = ({ group, row }: Copy, column: number) => group.table[row * COLUMNS + column]

// 1 when two copies of a face are the same, -1 when one is turned inside out, 0 when they differ.
function compareCopies(a: Copy, b: Copy) {
  const [triangles, corners] = [cell(a, 3), cell(a, 5)]
  if (triangles !== cell(b, 3) || corners !== cell(b, 5)) return 0
  if (triangles === 0) return 1
  const [p, q] = [cell(a, 4) * 3, cell(b, 4) * 3]
  for (let i = 0; i < corners * 3; i++) if (a.group.position[p + i] !== b.group.position[q + i]) return 0
  const [s, t] = [cell(a, 2) * 3, cell(b, 2) * 3]
  const same = (order: number[]) => {
    for (let i = 0; i < triangles * 3; i += 3)
      for (let k = 0; k < 3; k++) if (a.group.index[s + i + k] !== b.group.index[t + i + order[k]]) return false
    return true
  }
  return same([0, 1, 2]) ? 1 : same([0, 2, 1]) ? -1 : 0
}

interface FaceCopies {
  owner: number
  core: Copy[]
  others: Map<number, Copy[]>
}

function groupedFaces(solid: LargeSolid, results: GroupFaces[]) {
  const faces = solid.faces.map((): FaceCopies => ({ owner: -1, core: [], others: new Map() }))
  solid.groups.forEach(({ core }, g) => core.forEach((face) => (faces[face].owner = g)))
  let nodes = 0
  results.forEach((group, g) => {
    let most = 0
    for (let row = 0; row * COLUMNS < group.table.length; row++) {
      const face = faces[group.table[row * COLUMNS]]
      const mesh = group.table[row * COLUMNS + 1]
      most = Math.max(most, mesh + 1)
      const list = face.owner === g ? face.core : (face.others.get(g) ?? [])
      if (face.owner !== g) face.others.set(g, list)
      list.push({ group, node: nodes + mesh, row })
    }
    nodes += most
  })
  return { faces, nodes }
}

// A face that was cut in two can come back in another order.
function pairedWith(core: Copy[], copies: Copy[]) {
  if (core.length < 2 || copies.length !== core.length) return copies
  const left = [...copies]
  return core.map((copy) => {
    const at = left.findIndex((other) => compareCopies(copy, other) !== 0)
    return left.splice(Math.max(at, 0), 1)[0]
  })
}

// Joins the groups' meshes through the faces they have in common. A seam is sound when the face on either side of it is
// the same in both groups.
function joinMeshes({ near }: LargeSolid, faces: FaceCopies[], nodes: number) {
  const parent = Int32Array.from({ length: nodes }, (_, i) => i)
  const turn = new Int8Array(nodes).fill(1)
  const find = (node: number) => {
    let sign = 1
    while (parent[node] !== node) {
      sign *= turn[node]
      node = parent[node]
    }
    return { root: node, sign }
  }
  const differ: { face: number; group: number }[] = []
  const matches = faces.map(() => new Set<number>())
  for (const [face, { core, others }] of faces.entries())
    for (const [group, found] of others) {
      const copies = pairedWith(core, found)
      const signs = copies.map((copy, i) => (core[i] ? compareCopies(core[i], copy) : 0))
      if (copies.length !== core.length || signs.includes(0)) {
        differ.push({ face, group })
        continue
      }
      matches[face].add(group)
      for (const [i, sign] of signs.entries()) {
        const [a, b] = [find(core[i].node), find(copies[i].node)]
        if (a.root === b.root) {
          if (a.sign * b.sign !== sign) return null
          continue
        }
        parent[b.root] = a.root
        turn[b.root] = a.sign * b.sign * sign
      }
    }
  for (const { face, group } of differ)
    for (const other of near[face])
      if (faces[other].owner === group && !matches[other].has(faces[face].owner)) return null
  return find
}

// Puts the groups' faces together again as the meshes OpenCascade would have made of the whole solid, or gives null when
// a seam isn't sound.
export function joinGroups(
  solid: LargeSolid,
  results: GroupFaces[],
  colourOf: (face: number) => number[] | null,
): OcctMesh[] | null {
  const { faces, nodes } = groupedFaces(solid, results)
  const find = joinMeshes(solid, faces, nodes)
  if (!find) return null
  const bodies = new Map<number, { copy: Copy; face: number; sign: number }[]>()
  faces.forEach(({ core }, face) => {
    for (const copy of core) {
      const { root, sign } = find(copy.node)
      const list = bodies.get(root) ?? []
      bodies.set(root, list)
      list.push({ copy, face, sign })
    }
  })
  const meshes = [...bodies.values()].map((body) => joinBody(body, colourOf))
  const boxes = meshes.map((mesh) => mesh && boxOf(mesh.attributes.position.array))
  if (meshes.includes(null)) return null
  const found = meshes as OcctMesh[]
  // A mesh within another one would be a hollow in it, unless it only lies in an opening.
  const nested = found.some((a, i) =>
    found.some((b, j) => i !== j && isInside(boxes[i]!, boxes[j]!) && winding(b, pointWithin(a)) > 0.5),
  )
  return nested ? null : found
}

// How far a mesh surrounds a point: 1 inside it and 0 outside, and something between near a tear.
function winding(mesh: OcctMesh, point: number[]) {
  const points = mesh.attributes.position.array
  const index = mesh.index!.array
  const at = (i: number) => {
    const d = [0, 1, 2].map((k) => points[i * 3 + k] - point[k])
    const length = Math.hypot(...d) || 1
    return d.map((value) => value / length)
  }
  let sum = 0
  for (let i = 0; i < index.length; i += 3) {
    const [a, b, c] = [at(index[i]), at(index[i + 1]), at(index[i + 2])]
    sum += Math.atan2(determinant(a, b, c), 1 + dot(a, b) + dot(b, c) + dot(c, a))
  }
  return sum / (2 * Math.PI)
}

const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

// A point just under the middle of the mesh's largest triangle.
function pointWithin(mesh: OcctMesh) {
  const points = mesh.attributes.position.array
  const index = mesh.index!.array
  let most = 0
  let found = [0, 0, 0]
  for (let i = 0; i < index.length; i += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => [0, 1, 2].map((axis) => points[index[i + k] * 3 + axis]))
    const [u, v] = [b, c].map((p) => p.map((value, k) => value - a[k]))
    const normal = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]
    const area = Math.hypot(...normal)
    if (area <= most) continue
    most = area
    found = a.map((value, k) => (value + b[k] + c[k]) / 3 - (normal[k] / area) * Math.sqrt(area) * 1e-3)
  }
  return found
}

const determinant = (a: number[], b: number[], c: number[]) =>
  a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0])

function joinBody(
  body: { copy: Copy; face: number; sign: number }[],
  colourOf: (face: number) => number[] | null,
): OcctMesh | null {
  const sum = (column: number) => body.reduce((total, { copy }) => total + cell(copy, column), 0)
  const index = new Uint32Array(sum(3) * 3)
  const position = new Float32Array(sum(5) * 3)
  const normal = new Float32Array(position.length)
  const brep: NonNullable<OcctMesh['brep_faces']> = []
  let volume = 0
  for (const { copy, sign } of body) volume += sign * volumeOf(copy)
  if (Math.abs(volume) < 1e-9) return null
  let triangle = 0
  let corner = 0
  for (const { copy, face, sign } of body) {
    const { group } = copy
    const [first, triangles, start, corners] = [2, 3, 4, 5].map((column) => cell(copy, column))
    const turned = sign * volume < 0
    for (let i = 0; i < triangles * 3; i++) {
      const from = turned && i % 3 > 0 ? i + (i % 3 === 1 ? 1 : -1) : i
      index[triangle * 3 + i] = group.index[first * 3 + from] + corner
    }
    position.set(group.position.subarray(start * 3, (start + corners) * 3), corner * 3)
    for (let i = 0; i < corners * 3; i++) normal[corner * 3 + i] = group.normal[start * 3 + i] * (turned ? -1 : 1)
    brep.push({ first: triangle, last: triangle + triangles - 1, color: colourOf(face) })
    triangle += triangles
    corner += corners
  }
  return {
    attributes: { position: { array: position }, normal: { array: normal } },
    index: { array: index },
    brep_faces: brep,
  }
}

function volumeOf(copy: Copy) {
  const { position, index } = copy.group
  const [first, triangles, start] = [2, 3, 4].map((column) => cell(copy, column))
  let volume = 0
  for (let i = first * 3; i < (first + triangles) * 3; i += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => (index[i + k] + start) * 3)
    volume +=
      position[a] * (position[b + 1] * position[c + 2] - position[b + 2] * position[c + 1]) -
      position[a + 1] * (position[b] * position[c + 2] - position[b + 2] * position[c]) +
      position[a + 2] * (position[b] * position[c + 1] - position[b + 1] * position[c])
  }
  return volume / 6
}

function boxOf(points: ArrayLike<number>) {
  const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
  for (let i = 0; i < points.length; i++) {
    const k = i % 3
    box[k] = Math.min(box[k], points[i])
    box[k + 3] = Math.max(box[k + 3], points[i])
  }
  return box
}

const isInside = (a: number[], b: number[]) => [0, 1, 2].every((k) => a[k] > b[k] && a[k + 3] < b[k + 3])

// A file with one triangle for every way the solid's faces are painted, to have OpenCascade work out their colours.
export function writePalette(
  records: StepRecords,
  { faces }: LargeSolid,
  context: number,
  styles: Map<number, number[]>,
  walk: Walk,
) {
  const colours = coloursOf(records)
  const textOf = (roots: number[]) =>
    Array.from(walk(roots).records, (record) => bodyText(records, record).replace(/#\d+/g, '#')).join()
  const looks = new Map<string, number>()
  const lookOf = new Int32Array(faces.length).fill(-1)
  const start = pieceStart(records.maxId + 1)
  let next = start.next
  let extra = start.text
  const wanted = new Set(walk([context]).records)
  faces.forEach((face, i) => {
    const own = styles.get(face)
    if (!own) return
    const key = own.map((style) => textOf(colours(style))).join('|')
    let look = looks.get(key)
    if (look === undefined) {
      look = looks.size
      looks.set(key, look)
      for (const style of own) for (const record of walk(colours(style)).records) wanted.add(record)
      const [shell, item, triangle] = [
        next + PIECE_PRODUCT_IDS,
        next + PIECE_PRODUCT_IDS + 1,
        next + PIECE_PRODUCT_IDS + 2,
      ]
      extra +=
        pieceProduct(start, next, look, item, records.ids[context]) +
        placeholderRecords('OPEN_SHELL', shell, triangle, 0, 1, false) +
        `#${item}=SHELL_BASED_SURFACE_MODEL('',(#${shell}));\n` +
        own.map((style) => styleRecord(records, style, triangle + PLACEHOLDER_FACE)).join('')
      next = triangle + PLACEHOLDER_IDS
    }
    lookOf[i] = look
  })
  const list = Uint32Array.from(wanted).sort()
  return { looks: looks.size, lookOf, file: writeStep(records, list, extra) }
}

export function readPalette(result: OcctResult) {
  return new Map(
    (result.root.children ?? []).map(({ name, meshes = [] }) => [
      Number(name),
      result.meshes[meshes[0]]?.brep_faces?.[0]?.color ?? null,
    ]),
  )
}
