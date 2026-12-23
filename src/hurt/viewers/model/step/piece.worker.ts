import { readableError, transferablesOf } from '../../../core/workers'
import { analyzePart, type ModelPart } from '../analyze'
import { isUnmeshed, partInput, startOcct, type Occt, type OcctMesh, type OcctResult } from '../occt'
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

export type PieceRequest =
  | { type: 'start'; module: WebAssembly.Module }
  | { type: 'places'; places: ShapePlaces[] }
  | ({ type: 'read' | 'mesh'; id: number } & PieceJob)

export type PieceReply =
  | { type: 'free'; heap: number }
  | { type: 'done'; id: number; result: unknown }
  | { type: 'failed'; id: number; error: string }

let module: WebAssembly.Module
let reader: Promise<Occt>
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
    reader = startOcct(module)
    throw error
  }
}

async function free() {
  const { HEAPU8 } = (await reader) as unknown as { HEAPU8?: Uint8Array }
  send({ type: 'free', heap: HEAPU8?.length ?? 0 })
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

function slotResults(result: OcctResult, places: Map<number, ShapePlaces>): SlotResult[] {
  return (result.root.children ?? []).flatMap(({ name, meshes: ids = [] }) => {
    const shape = places.get(Number(name))
    if (!shape) return []
    if (shape.shells > 1 && ids.length !== shape.shells) throw new Error('A shell is missing.')
    const all = ids.map((id) => result.meshes[id])
    return shape.places.map(({ slot, shell, matrix, color }) => {
      const own = shape.shells > 1 ? [all[shell]] : all
      const meshes = own.map((mesh) => ({ ...placedMesh(mesh, matrix), name: '', color }))
      const failed = own.filter(isUnmeshed).length
      if (shape.raw) return { slot, failed, parts: [], meshes: meshes.map(copied) }
      return { slot, failed, parts: meshes.map(analyzed), meshes: null }
    })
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

self.onmessage = async ({ data }: MessageEvent<PieceRequest>) => {
  if (data.type === 'start') {
    module = data.module
    reader = startOcct(module)
    return
  }
  if (data.type === 'places') return give(new Map(data.places.map((places) => [places.shape, places])))
  try {
    const result = data.type === 'read' ? await read(data) : await meshPiece(data)
    await free()
    const reply = data.type === 'read' ? result : slotResults(result, await placed)
    send({ type: 'done', id: data.id, result: reply }, transferablesOf(reply))
  } catch (error) {
    send({ type: 'failed', id: data.id, error: readableError(error) })
    await free()
  }
}
