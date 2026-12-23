import { analyzePart, type ModelNode, type ModelPart } from '../analyze'
import { mergeMeshes, occtModule, partInput, type OcctNode, type OcctResult } from '../occt'
import { partialSender, type OnPartial } from '../partial'
import { copyFinder } from './copies'
import { averageSize, extentReader, growBox } from './extent'
import { coloursOf, findShapes, Unsplittable, type StepShape } from './outline'
import type { MeshParams, ShapePlaces, SlotResult } from './piece.worker'
import { planPieces, writePiece, type Piece } from './pieces'
import { multiply, scaledMove, type Matrix } from './place'
import { readPlaceholder } from './placeholder'
import { PiecePool } from './pool'
import { readRecords, type StepRecords } from './records'
import { shapeWalker, type ShapeRecords } from './shapes'

const FACETED = new Set(['FACETED_BREP', 'POLY_LOOP'])
const TRIES = 64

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

function poolSize() {
  const memory = (navigator as { deviceMemory?: number }).deviceMemory ?? 8
  return Math.max(1, Math.min(navigator.hardwareConcurrency - 1, memory >= 8 ? 8 : memory >= 4 ? 4 : 2))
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
): Promise<SplitModel | null> {
  const module = await occtModule()
  const records = readRecords(content)
  if (records.names.some((name) => FACETED.has(name))) return null
  const { shapes, shells, write, walked, points, size } = readShapes(records)
  if (shapes.length === 0) return null

  const pool = new PiecePool(poolSize(), module)
  const absolute = { ...params, linearDeflectionType: 'absolute_value' }
  try {
    const outlined = pool.run<OcctResult>('read', {
      file: write(size),
      params: { ...absolute, linearDeflection: size * 1000 },
      fine: 0,
    })
    const { sources, copies } = findCopies(records, walked)
    const pieces = planPieces(walked, sources)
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
    const meshPiece = async (piece: Piece): Promise<void> => {
      const own = piece.shapes.flatMap((shape) => places.get(shape)?.places ?? [])
      if (own.length === 0) return
      const average = sizes.get(slots[own[0].slot].root) ?? 0
      try {
        const results = await pool.run<SlotResult[]>('mesh', {
          file: writePiece(records, shapes, walked, piece),
          params: { ...absolute, linearDeflection: average * params.linearDeflection },
          fine: average * fineRatio,
        })
        for (const result of results) {
          found.set(result.slot, result)
          const parts = result.parts.flatMap((part) => (part ? [{ ...part, name: nameOf(result.slot) }] : []))
          if (parts.length) sender.add(result.slot, parts)
        }
        sender.settle()
      } catch (error) {
        if (piece.shapes.length > 1)
          await Promise.all(piece.shapes.map((shape) => meshPiece({ shapes: [shape], bytes: walked[shape].bytes })))
        else for (const { slot } of own) found.set(slot, { slot, failed: 1, parts: [null], meshes: null })
      }
    }
    await Promise.all(pieces.map(meshPiece))
    const model = joinParts(outline, found, groups)
    return model
  } finally {
    pool.close()
  }
}
