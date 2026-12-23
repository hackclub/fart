import { readableError, transferablesOf } from '../../../core/workers'
import { analyzePart, type ModelPart } from '../analyze'
import { isUnmeshed, partInput, startOcct, type Occt, type OcctMesh, type OcctResult } from '../occt'
import { readGroup } from './faces'
import { placedMesh, type Matrix } from './place'

export interface MeshParams {
  linearUnit: string
  linearDeflectionType: string
  linearDeflection: number
  angularDeflection: number
}

export interface Placement {
  slot: number
  shell: number
  matrix: Matrix
  color: number[] | undefined
}

export interface ShapePlaces {
  shape: number
  shells: number
  raw: boolean
  places: Placement[]
}

export interface PieceJob {
  file: Uint8Array
  params: MeshParams
  fine: number
}

export interface SlotResult {
  slot: number
  failed: number
  parts: (ModelPart | null)[]
  meshes: OcctMesh[] | null
}

// read gives what OpenCascade made of the file, mesh the finished parts of its shapes, faces the triangles of a group of
// faces, and place the finished parts of a shape whose groups have been joined.
export type PieceTask =
  | ({ type: 'read' | 'mesh' | 'faces' } & PieceJob)
  | { type: 'place'; shape: number; meshes: OcctMesh[] }

export type PieceRequest =
  | { type: 'start'; module: WebAssembly.Module }
  | { type: 'places'; places: ShapePlaces[] }
  | (PieceTask & { id: number })

export type PieceReply =
  | { type: 'free'; heap: number }
  | { type: 'done'; id: number; result: unknown }
  | { type: 'failed'; id: number; error: string }

let module: WebAssembly.Module
let reader: Promise<Occt>
let memory: WebAssembly.Memory | undefined
let start: () => void
const started = new Promise<void>((resolve) => (start = resolve))
let give: (places: Map<number, ShapePlaces>) => void
const placed = new Promise<Map<number, ShapePlaces>>((resolve) => (give = resolve))

const send = (reply: PieceReply, transfer: Transferable[] = []) =>
  (self as unknown as Worker).postMessage(reply, transfer)

async function read({ file, params }: PieceJob) {
  try {
    const result = (await reader).ReadStepFile(file, params)
    if (!result.success) throw new Error('OpenCascade could not read this piece.')
    return result
  } catch (error) {
    reader = startReader()
    throw error
  }
}

const startReader = () => startOcct(module, (own) => (memory = own))

function free() {
  send({ type: 'free', heap: memory?.buffer.byteLength ?? 0 })
}

async function meshPiece(job: PieceJob) {
  const result = await read(job)
  if (!result.meshes.some(isUnmeshed)) return result
  const retry = await read({ ...job, params: { ...job.params, linearDeflection: job.fine } }).catch(() => null)
  if (retry?.meshes.length !== result.meshes.length) return result
  result.meshes = result.meshes.map((mesh, i) =>
    isUnmeshed(mesh) && !isUnmeshed(retry.meshes[i]) ? retry.meshes[i] : mesh,
  )
  return result
}

function placedParts(shape: ShapePlaces | undefined, all: OcctMesh[]): SlotResult[] {
  if (!shape) return []
  if (shape.shells > 1 && all.length !== shape.shells) throw new Error('A shell is missing.')
  return shape.places.map(({ slot, shell, matrix, color }) => {
    const own = shape.shells > 1 ? [all[shell]] : all
    const meshes = own.map((mesh) => ({ ...placedMesh(mesh, matrix), name: '', color }))
    const failed = own.filter(isUnmeshed).length
    // Placed more than once, a shape's arrays are shared by its copies, which are changed and moved apart from each other.
    const separate = shape.raw || shape.places.length > 1 ? meshes.map(copied) : meshes
    if (shape.raw) return { slot, failed, parts: [], meshes: separate }
    return { slot, failed, parts: separate.map(analyzed), meshes: null }
  })
}

const copied = (mesh: OcctMesh): OcctMesh => ({
  ...mesh,
  attributes: {
    position: { array: Float32Array.from(mesh.attributes.position.array) },
    normal: mesh.attributes.normal && { array: Float32Array.from(mesh.attributes.normal.array) },
  },
  index: mesh.index && { array: Uint32Array.from(mesh.index.array) },
})

function analyzed(mesh: OcctMesh) {
  const input = partInput(mesh, '')
  return input && analyzePart(input)
}

async function run(task: PieceTask): Promise<unknown> {
  if (task.type === 'place') return placedParts((await placed).get(task.shape), task.meshes)
  if (task.type === 'read') return read(task)
  if (task.type === 'faces') return readGroup(await read(task))
  const { root, meshes } = await meshPiece(task)
  free()
  const places = await placed
  return (root.children ?? []).flatMap(({ name, meshes: ids = [] }) =>
    placedParts(
      places.get(Number(name)),
      ids.map((id) => meshes[id]),
    ),
  )
}

self.onmessage = async ({ data }: MessageEvent<PieceRequest>) => {
  if (data.type === 'start') {
    module = data.module
    reader = startReader()
    return start()
  }
  if (data.type === 'places') return give(new Map(data.places.map((places) => [places.shape, places])))
  await started
  try {
    const result = await run(data)
    send({ type: 'done', id: data.id, result }, transferablesOf(result))
  } catch (error) {
    send({ type: 'failed', id: data.id, error: readableError(error) })
  }
  free()
}
