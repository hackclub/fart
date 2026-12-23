import occtimportjs from '../../vendor/occt/occt-import-js.js'
import occtWasm from '../../vendor/occt/occt-import-js.wasm?url'
import { analyzePart, packColor, type ModelNode, type ModelPart, type PartInput } from './analyze'
import { partialSender, type OnPartial } from './partial'
import { handOver, received } from '../../core/workers'

export interface OcctMesh {
  name?: string
  color?: number[]
  brep_faces?: { first: number; last: number; color: number[] | null }[]
  attributes: { position: { array: ArrayLike<number> }; normal?: { array: ArrayLike<number> } }
  index?: { array: ArrayLike<number> }
}

export interface OcctNode {
  name?: string
  meshes?: number[]
  children?: OcctNode[]
}

export interface OcctResult {
  success: boolean
  root: OcctNode
  meshes: OcctMesh[]
}

export type OcctFormat = 'step' | 'iges' | 'brep'

export interface OcctFile {
  success: boolean
  root: OcctNode
  names: string[]
  file: number
}

export interface Occt {
  OpenFile(format: OcctFormat, content: Uint8Array, params: object | null): OcctFile
  ReadMesh(file: number, mesh: number, linearDeflection: number): OcctMesh
  CloseFile(file: number): void
  ReadStepFile(content: Uint8Array, params: object | null): OcctResult
  ReadIgesFile(content: Uint8Array, params: object | null): OcctResult
  ReadBrepFile(content: Uint8Array, params: object | null): OcctResult
}

let compiled: Promise<WebAssembly.Module> | null = null
let occt: Promise<Occt> | null = null

// Browsers keep the optimised code for the next visit only when a module is compiled straight from its response, and for
// the next worker only while something holds the module.
async function compileOcct() {
  if (received.occt instanceof WebAssembly.Module) return received.occt
  const response = await fetch(new URL(occtWasm, import.meta.url))
  if (!response.ok) throw new Error('Could not load the STEP reader.')
  if (response.headers.get('Content-Type') === 'application/wasm') return WebAssembly.compileStreaming(response)
  return WebAssembly.compile(await response.arrayBuffer())
}

export function occtModule() {
  if (compiled) return compiled
  compiled = compileOcct()
  compiled.then(
    (module) => received.occt === module || handOver({ occt: module }),
    () => (compiled = null),
  )
  return compiled
}

export function startOcct(module: WebAssembly.Module, onMemory?: (memory: WebAssembly.Memory) => void) {
  return new Promise<Occt>((resolve, reject) => {
    const instantiateWasm = (imports: WebAssembly.Imports, done: (instance: WebAssembly.Instance) => void) => {
      WebAssembly.instantiate(module, imports).then((instance) => {
        const memory = Object.values(instance.exports).find((item) => item instanceof WebAssembly.Memory)
        if (memory) onMemory?.(memory as WebAssembly.Memory)
        done(instance)
      }, reject)
      return {}
    }
    ;(occtimportjs as unknown as (options: object) => Promise<Occt>)({ instantiateWasm }).then(resolve, reject)
  })
}

export function loadOcct() {
  occt ??= occtModule().then((module) => startOcct(module))
  occt.catch(() => (occt = null))
  return occt
}

export const RETRY_DEFLECTION = 0.001

export function meshParams(bytes: number) {
  const coarse = bytes > 25e6 ? 2 : bytes > 8e6 ? 1 : 0
  return {
    linearUnit: 'millimeter',
    linearDeflectionType: 'bounding_box_ratio',
    linearDeflection: [0.0015, 0.0025, 0.004][coarse],
    angularDeflection: [0.35, 0.45, 0.6][coarse],
  }
}

// OpenCascade keeps colours linear.
function packLinear(rgb: number[] | null | undefined) {
  return packColor(rgb?.map((c) => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055)))
}

// The reader already hands over arrays of its own; anything else, such as a view of its memory, is copied.
function floats(array: ArrayLike<number>) {
  return array instanceof Float32Array && ownsBuffer(array) ? array : Float32Array.from(array)
}

function integers(array: ArrayLike<number>) {
  return array instanceof Uint32Array && ownsBuffer(array) ? array : Uint32Array.from(array)
}

function ownsBuffer(array: Float32Array | Uint32Array) {
  return array.byteLength === array.buffer.byteLength
}

function faceRanges(faces: { first: number; last: number }[]) {
  const ranges = new Uint32Array(faces.length * 2)
  faces.forEach((face, i) => ranges.set([face.first, face.last], i * 2))
  return ranges
}

export function partInput(mesh: OcctMesh, name: string, appearance?: (number | null)[] | null): PartInput | null {
  const position = floats(mesh.attributes.position.array)
  if (position.length < 9) return null
  const all = mesh.brep_faces ?? []
  const colors = appearance?.length === all.length ? appearance : all.map((f) => packLinear(f.color))
  const faces = all.flatMap((f, k) => (f.last >= f.first ? [{ ...f, packed: colors[k] }] : []))
  const faceted = faces.length > 1 && faces.every((f) => f.first === f.last)
  return {
    name,
    color: packLinear(mesh.color) ?? (appearance?.every((c) => c === appearance[0]) ? appearance[0] : null),
    position,
    normal: mesh.attributes.normal ? floats(mesh.attributes.normal.array) : null,
    index: mesh.index ? integers(mesh.index.array) : null,
    faces: faceted ? null : faceRanges(faces),
    faceColors: faceted ? null : faces.map((f) => f.packed),
  }
}

export function partsFromOcct(result: OcctResult, label?: string, appearance?: (number | null)[] | null) {
  const merged = mergeFaceted(result)
  const parts: ModelPart[] = []
  const remap = new Map<number, number>()
  result.meshes.forEach((mesh, i) => {
    if (merged.has(i)) return
    const input = partInput(mesh, mesh.name || label || `Part ${i + 1}`, appearance)
    if (!input) return
    remap.set(i, parts.length)
    parts.push(analyzePart(input))
  })
  const convert = (node: OcctNode): ModelNode => ({
    name: node.name ?? '',
    parts: (node.meshes ?? []).map((m) => remap.get(m) ?? -1),
    children: (node.children ?? []).map(convert),
  })
  return { parts, root: convert(result.root ?? {}) }
}

export function mergeFaceted(result: OcctResult) {
  const merged = new Set<number>()
  const visit = (node: OcctNode) => {
    const ids = node.meshes ?? []
    const meshes = ids.map((m) => result.meshes[m])
    if (meshes.length > 1 && meshes.every((mesh) => mesh && !mesh.name && mesh.brep_faces?.length === 1)) {
      ids.forEach((m) => merged.add(m))
      result.meshes.push(mergeMeshes(meshes, node.name))
      node.meshes = [result.meshes.length - 1]
    }
    node.children?.forEach(visit)
  }
  if (result.root) visit(result.root)
  return merged
}

export function mergeMeshes(meshes: OcctMesh[], name?: string): OcctMesh {
  const corners = (mesh: OcctMesh) => mesh.index?.array.length ?? mesh.attributes.position.array.length / 3
  const vertexCount = meshes.reduce((sum, mesh) => sum + mesh.attributes.position.array.length / 3, 0)
  const position = new Float32Array(vertexCount * 3)
  const normal = meshes.every((mesh) => mesh.attributes.normal) ? new Float32Array(vertexCount * 3) : null
  const index = new Uint32Array(meshes.reduce((sum, mesh) => sum + corners(mesh), 0))
  const faces: NonNullable<OcctMesh['brep_faces']> = []
  let vertices = 0
  let at = 0
  for (const mesh of meshes) {
    position.set(mesh.attributes.position.array, vertices * 3)
    if (normal) normal.set(mesh.attributes.normal!.array, vertices * 3)
    const count = corners(mesh)
    for (let k = 0; k < count; k++) index[at + k] = vertices + (mesh.index ? mesh.index.array[k] : k)
    const face = mesh.brep_faces![0]
    faces.push({ first: face.first + at / 3, last: face.last + at / 3, color: face.color ?? mesh.color ?? null })
    vertices += mesh.attributes.position.array.length / 3
    at += count
  }
  return {
    name,
    color: meshes[0].color,
    brep_faces: faces,
    attributes: { position: { array: position }, normal: normal ? { array: normal } : undefined },
    index: { array: index },
  }
}

export function isUnmeshed(mesh: OcctResult['meshes'][number]) {
  return mesh.attributes.position.array.length < 9 && (mesh.brep_faces?.length ?? 0) > 0
}

export function sameShape(a: OcctMesh, b: OcctMesh) {
  return a.name === b.name && a.brep_faces?.length === b.brep_faces?.length
}

export function unmeshed(result: OcctResult) {
  return result.meshes.filter(isUnmeshed).length
}

const treeOf = (node: OcctNode): ModelNode => ({
  name: node.name ?? '',
  parts: node.meshes ?? [],
  children: (node.children ?? []).map(treeOf),
})

// Nodes whose meshes all lack a name, which become one part if each turns out to be a single face.
function namelessGroups(root: OcctNode, names: string[]) {
  const groups: { name?: string; ids: number[]; held: Map<number, OcctMesh> }[] = []
  const visit = ({ name, meshes = [], children }: OcctNode) => {
    if (meshes.length > 1 && meshes.every((id) => !names[id])) groups.push({ name, ids: meshes, held: new Map() })
    children?.forEach(visit)
  }
  visit(root)
  return groups
}

// Reads a file one shape at a time, so that each is shown as soon as it is meshed.
export function readInTurn(
  reader: Occt,
  format: OcctFormat,
  content: Uint8Array,
  params: ReturnType<typeof meshParams>,
  partial: OnPartial,
  onRetry: () => void,
) {
  const { success, root, names, file } = reader.OpenFile(format, content, params)
  if (!success) return null
  const total = names.length
  const nameOf = (id: number) => names[id] || `Part ${id + 1}`
  partial({ root: treeOf(root), total, waiting: names.map((_, key) => ({ key, name: nameOf(key) })) })
  const sender = partialSender(partial, total)
  const groups = namelessGroups(root, names)
  const groupOf = new Map(groups.flatMap((group) => group.ids.map((id) => [id, group])))
  const read = new Map<number, ModelPart>()
  const add = (id: number, input: PartInput | null) => {
    if (!input) return
    const part = analyzePart(input)
    read.set(id, part)
    sender.add(id, [part])
    sender.settle()
  }
  const take = (id: number, mesh: OcctMesh) => {
    const group = groupOf.get(id)
    if (!group) return add(id, partInput(mesh, nameOf(id)))
    group.held.set(id, mesh)
    if (mesh.brep_faces?.length === 1) return
    group.ids.forEach((other) => groupOf.delete(other))
    group.held.forEach((other, key) => add(key, partInput(other, nameOf(key))))
    group.held.clear()
  }

  const missing = names.flatMap((_, id) => {
    const mesh = reader.ReadMesh(file, id, 0)
    if (isUnmeshed(mesh)) return [{ id, mesh }]
    take(id, mesh)
    return []
  })
  let failed = missing.length
  if (failed > 0 && failed < total) onRetry()
  for (const { id, mesh } of missing) {
    const retried = missing.length < total ? reader.ReadMesh(file, id, RETRY_DEFLECTION) : mesh
    if (!isUnmeshed(retried)) failed--
    take(id, retried)
  }

  const merged = new Map<number, number>()
  for (const { name, ids, held } of groups) {
    if (!groupOf.has(ids[0])) continue
    const id = total + merged.size
    const meshes = ids.map((other) => held.get(other)!)
    merged.set(ids[0], id)
    add(id, partInput(mergeMeshes(meshes, name), name || nameOf(id)))
  }
  reader.CloseFile(file)

  const order = [...read.keys()].sort((a, b) => a - b)
  const places = new Map(order.map((id, i) => [id, i]))
  const convert = ({ name = '', meshes = [], children = [] }: OcctNode): ModelNode => {
    const ids = merged.has(meshes[0]) ? [merged.get(meshes[0])!] : meshes
    return { name, parts: ids.map((id) => places.get(id) ?? -1), children: children.map(convert) }
  }
  return { parts: order.map((id) => read.get(id)!), root: convert(root), failed, total }
}
