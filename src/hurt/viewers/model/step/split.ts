import { analyzePart, type ModelNode, type ModelPart } from '../analyze'
import { mergeMeshes, occtModule, partInput, type OcctNode, type OcctResult } from '../occt'
import { partialSender, type OnPartial } from '../partial'
import { guessSizes } from './assembly'
import { copyFinder } from './copies'
import { averageSize, extentReader, growBox } from './extent'
import { coloursOf, findShapes, Unsplittable, type StepShape } from './outline'
import type { MeshParams, PieceJob, ShapePlaces, SlotResult } from './piece.worker'
import { planPieces, writePiece, type Piece } from './pieces'
import { multiply, scaledMove, type Matrix } from './place'
import { readPlaceholder } from './placeholder'
import { OCCT_LIMIT } from '../server'
import { PiecePool } from './pool'
import { LARGE_SOLID, joinGroups, readPalette, splitSolid, writeGroup, writePalette, type GroupFaces } from './faces'
import { readRecords, type StepRecords } from './records'
import { shapeWalker, type ShapeRecords } from './shapes'

const FACETED = new Set(['FACETED_BREP', 'POLY_LOOP'])
const TRIES = 64
const LEAST_WORKERS = 3
const WALK_ALLOWANCE = 40
const MODULE_WAIT = 150
const GUESS_ERROR = 0.005
const SMALLEST_DEFLECTION = 1e-7

export interface SplitModel {
  parts: ModelPart[]
  root: ModelNode
  failed: number
  total: number
}

interface Slot {
  shape: number
  shell: number
  scale: number
  matrix: Matrix
  root: number
}

function poolSize(background: boolean) {
  const memory = (navigator as { deviceMemory?: number }).deviceMemory ?? 6
  return Math.max(
    1,
    Math.min(navigator.hardwareConcurrency - 1, memory >= 8 ? 8 : memory >= 6 ? 6 : memory >= 4 ? 4 : 2),
  )
}

function deflection(average: number, { linearDeflection }: MeshParams) {
  const value = average * linearDeflection
  return value < SMALLEST_DEFLECTION ? 1 : value
}

function readShapes(records: StepRecords) {
  const found = findShapes(records)
  const walk = shapeWalker(records, found.faceStyles, coloursOf(records))
  const walked = found.shapes.map(({ item, context }) => walk([item, context]))
  const extentOf = extentReader(records)
  const points = walked.map((shape) => extentOf(shape.records))
  let size = 0
  for (const list of points) for (const value of list) size = Math.max(size, Math.abs(value))
  return { ...found, walked, points, size }
}

function findCopies(records: StepRecords, shapes: ShapeRecords[]) {
  const moveBetween = copyFinder(records)
  const groups = new Map<string, number[]>()
  const sources: number[] = []
  const copies = shapes.map((shape, i): { source: number; move: Matrix | null } => {
    const group = groups.get(shape.key) ?? []
    groups.set(shape.key, group)
    for (const source of group.slice(0, TRIES)) {
      const move = moveBetween(shapes[source], shape)
      if (move) return { source, move }
    }
    group.push(i)
    sources.push(i)
    return { source: i, move: null }
  })
  return { sources, copies }
}

// The first of every kind of large solid, which has to be meshed whatever turns out to be a copy of it.
function largeShapes(shapes: ShapeRecords[]) {
  const kinds = new Set<string>()
  const first = shapes.flatMap(({ bytes, key }, i) =>
    bytes > LARGE_SOLID && !kinds.has(key) && kinds.add(key) ? [i] : [],
  )
  return first.sort((a, b) => shapes[b].bytes - shapes[a].bytes)
}

function readSlots(outline: OcctResult, shells: { shape: number; shell: number }[], size: number) {
  const roots = new Map<number, number>()
  const visit = (node: OcctNode, root: number) => {
    node.meshes?.forEach((mesh) => roots.set(mesh, root))
    node.children?.forEach((child) => visit(child, root))
  }
  outline.root.children?.forEach(visit)
  return outline.meshes.map((mesh, i): Slot => {
    const found = readPlaceholder(mesh.attributes.position.array, mesh.brep_faces?.length ?? 0, size)
    const shell = found && shells[found.index]
    if (!shell) throw new Unsplittable('An unexpected shape')
    return { ...shell, scale: found.scale, matrix: found.matrix, root: roots.get(i) ?? 0 }
  })
}

function sizesOf(slots: Slot[], points: Float64Array[]) {
  const boxes = new Map<number, number[]>()
  for (const { shape, matrix, scale, root } of slots) {
    const box = boxes.get(root) ?? [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
    boxes.set(root, box)
    growBox(box, points[shape], matrix, scale)
  }
  return new Map([...boxes].map(([root, box]) => [root, averageSize(box)]))
}

// Nodes made only of nameless one-face meshes, which become one part.
function looseFaces(outline: OcctResult, slots: Slot[], walked: ShapeRecords[]) {
  const groups: number[][] = []
  const visit = ({ meshes = [], children }: OcctNode) => {
    if (meshes.length > 1 && meshes.every((id) => !outline.meshes[id].name && walked[slots[id].shape].faces === 1))
      groups.push(meshes)
    children?.forEach(visit)
  }
  visit(outline.root)
  return groups
}

function placesOf(
  outline: OcctResult,
  slots: Slot[],
  shapes: StepShape[],
  copies: { source: number; move: Matrix | null }[],
  groups: number[][],
) {
  const places = new Map<number, ShapePlaces>()
  const loose = new Set(groups.flat())
  slots.forEach(({ shape, shell, matrix, scale }, slot) => {
    const { source, move } = copies[shape]
    const entry = places.get(source) ?? { shape: source, shells: shapes[source].shells.length, raw: false, places: [] }
    places.set(source, entry)
    entry.raw ||= loose.has(slot)
    entry.places.push({
      slot,
      shell: shapes[shape].shells.indexOf(shell),
      matrix: move ? multiply(matrix, scaledMove(move, scale)) : matrix,
      color: outline.meshes[slot].color,
    })
  })
  return places
}

function joinParts(outline: OcctResult, found: Map<number, SlotResult>, groups: number[][]): SplitModel {
  const parts: ModelPart[] = []
  const placed = new Map<number, number[]>()
  const merged = new Set(
    groups.filter((ids) =>
      ids.every((id) => found.get(id)?.meshes?.every((mesh) => !mesh.name && mesh.brep_faces?.length === 1)),
    ),
  )
  const hidden = new Set([...merged].flat())
  let total = 0
  let failed = 0
  outline.meshes.forEach(({ name }, slot) => {
    const result = found.get(slot)
    if (!result) return
    const items = result.meshes ?? result.parts
    failed += result.failed
    const own = items.flatMap((item, i) => {
      if (hidden.has(slot)) return []
      const label = (items.length === 1 && name) || `Part ${total + i + 1}`
      const input = item && 'attributes' in item ? partInput(item, label) : null
      const part = input ? analyzePart(input) : (item as ModelPart | null)
      return part && 'edges' in part ? [parts.push({ ...part, name: label }) - 1] : []
    })
    placed.set(slot, own)
    total += items.length
  })
  let extra = total
  const convert = (node: OcctNode): ModelNode => {
    const ids = node.meshes ?? []
    let own = ids.flatMap((id) => placed.get(id) ?? [])
    if (merged.has(ids)) {
      const mesh = mergeMeshes(
        ids.flatMap((id) => found.get(id)!.meshes!),
        node.name,
      )
      const input = partInput(mesh, node.name || `Part ${++extra}`)
      own = input ? [parts.push(analyzePart(input)) - 1] : []
    }
    return { name: node.name ?? '', parts: own, children: (node.children ?? []).map(convert) }
  }
  const root = convert(outline.root)
  return { parts, root, failed, total }
}

// Meshes one solid by groups of its faces. Gives null for a solid that isn't cut out for it.
function largeSolids(
  records: StepRecords,
  shapes: StepShape[],
  faceStyles: Map<number, number[]>,
  pool: PiecePool,
  jobFor: (file: Uint8Array, average: number) => PieceJob,
) {
  if (pool.size < LEAST_WORKERS) return async () => null
  const walk = shapeWalker(records, new Map(), coloursOf(records), WALK_ALLOWANCE)
  return async (index: number, average: number) => {
    const shape = shapes[index]
    const solid = splitSolid(records, shape, walk)
    if (!solid) return null
    const palette = writePalette(records, solid, shape.context, faceStyles, walk)
    const painted =
      palette.looks > 0
        ? pool.run<OcctResult>(() => ({ type: 'read', ...jobFor(palette.file.slice(), average) }))
        : null
    const groups = solid.groups.map((group) =>
      pool.run<GroupFaces>(() => ({
        type: 'faces',
        ...jobFor(writeGroup(records, shape, solid, group, walk), average),
      })),
    )
    const [colours, ...results] = await Promise.all([painted, ...groups])
    const looks = colours && readPalette(colours)
    return joinGroups(solid, results, (face) => looks?.get(palette.lookOf[face]) ?? null)
  }
}

const treeOf = (node: OcctNode): ModelNode => ({
  name: node.name ?? '',
  parts: node.meshes ?? [],
  children: (node.children ?? []).map(treeOf),
})

// Reads a STEP file on several workers: one works out the tree, names, colours and placements from an outline of the file
// in which every solid is a small placeholder, and the others mesh the solids in pieces.
export async function readStepInPieces(
  content: Uint8Array,
  params: MeshParams,
  fineRatio: number,
  partial: OnPartial,
  background: boolean,
): Promise<SplitModel | null> {
  const module = occtModule()
  const pool = new PiecePool(poolSize(background), module)
  try {
    await Promise.race([module, new Promise((resolve) => setTimeout(resolve, MODULE_WAIT))])
    pool.warm()
    const records = readRecords(content)
    if (records.names.some((name) => FACETED.has(name))) return null
    const { shapes, shells, faceStyles, write, walked, points, size } = readShapes(records)
    if (shapes.length === 0) return null
    const outlined = pool.run<OcctResult>(() => ({
      type: 'read',
      file: write(size),
      params: { ...params, linearDeflectionType: 'absolute_value', linearDeflection: size * 1000 },
      fine: 0,
    }))
    const guess = guessSizes(records, shapes, points)
    const jobFor = (file: Uint8Array, average: number) => ({
      file,
      params: { ...params, linearDeflectionType: 'absolute_value', linearDeflection: deflection(average, params) },
      fine: average * fineRatio,
    })
    const largeSolid = largeSolids(records, shapes, faceStyles, pool, jobFor)
    const mesh = async (piece: Piece, average: number) => {
      const [shape] = piece.shapes
      if (piece.bytes > LARGE_SOLID && piece.shapes.length === 1) {
        const meshes = await largeSolid(shape, average).catch(() => null)
        if (meshes)
          return pool.run<SlotResult[]>(() => ({ type: 'place', shape, meshes: structuredClone(meshes) }), true)
      }
      return pool.run<SlotResult[]>(() => ({
        type: 'mesh',
        ...jobFor(writePiece(records, shapes, walked, piece), average),
      }))
    }
    const early = new Map<number, { average: number; results: Promise<SlotResult[]> }>()
    const startEarly = (piece: Piece) => {
      const [first] = piece.shapes
      const average = guess?.get(first)
      if (!average || early.has(first)) return
      const results = mesh(piece, average)
      results.catch(() => null)
      early.set(first, { average, results })
    }
    for (const shape of largeShapes(walked)) startEarly({ shapes: [shape], bytes: walked[shape].bytes })
    const { sources, copies } = findCopies(records, walked)
    const pieces = planPieces(walked, sources)
    pieces.forEach(startEarly)
    const outline = await outlined
    const slots = readSlots(outline, shells, size)
    const sizes = sizesOf(slots, points)
    const groups = looseFaces(outline, slots, walked)
    const places = placesOf(outline, slots, shapes, copies, groups)
    pool.place([...places.values()])

    const nameOf = (slot: number) => outline.meshes[slot].name || `Part ${slot + 1}`
    partial({
      root: treeOf(outline.root),
      total: slots.length,
      waiting: slots.map((_, key) => ({ key, name: nameOf(key) })),
    })
    const sender = partialSender(partial, slots.length)
    const found = new Map<number, SlotResult>()
    const meshPiece = async (piece: Piece, isNew = false): Promise<void> => {
      const own = piece.shapes.flatMap((shape) => places.get(shape)?.places ?? [])
      if (own.length === 0) return
      const average = sizes.get(slots[own[0].slot].root) ?? 0
      try {
        const started = isNew ? null : early.get(piece.shapes[0])
        const close = started && Math.abs(started.average / average - 1) < GUESS_ERROR
        for (const result of await (close ? started.results : mesh(piece, average))) {
          found.set(result.slot, result)
          const parts = result.parts.flatMap((part) => (part ? [{ ...part, name: nameOf(result.slot) }] : []))
          if (parts.length) sender.add(result.slot, parts)
        }
        sender.settle()
      } catch (error) {
        if (piece.shapes.length > 1)
          await Promise.all(
            piece.shapes.map((shape) => meshPiece({ shapes: [shape], bytes: walked[shape].bytes }, true)),
          )
        else if (content.byteLength <= OCCT_LIMIT) throw error
        else for (const { slot } of own) found.set(slot, { slot, failed: 1, parts: [null], meshes: null })
      }
    }
    await Promise.all(pieces.map((piece) => meshPiece(piece)))
    const model = joinParts(outline, found, groups)
    return model
  } finally {
    pool.close()
  }
}
