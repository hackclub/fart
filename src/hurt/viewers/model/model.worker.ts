import { Matrix4, Quaternion, Vector3 } from 'three'
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js'
import { openZip } from '../../core/archive'
import { serveWorker, transferablesOf } from '../../core/workers'
import { readBlend } from '../blender/read'
import { unescapeXml } from '../cadsource/shared'
import { readFusion, readFusionHistory, type FusionInstance, type FusionJoint, type FusionShape } from '../fusion/read'
import { readParasolid, type ParasolidModel, type ParasolidShape } from '../parasolid/read'
import { assemblyComponents, type SwComponent } from '../parasolid/assembly'
import { solidworksSections } from '../cadsource/solidworks'
import { readDwg } from '../dwg/read'
import { hasTessellatedFaces, isFacetedStep, readFacetedStep, readTessellatedStep } from './stepMesh'
import { stepFacts } from './stepFacts'
import { HEADER_BYTES, stepOrigin, type StepOrigin } from './stepHeader'
import { OCCT_LIMIT } from './server'
import { readStepInPieces } from './step/split'
import { buildSearchTree } from './search'
import { readThreeMf, THREEMF_UNSUPPORTED, threeMfModel } from './threemf'
import { partialSender, type OnPartial } from './partial'
import { wireIndices } from './wire'
import { loadOcct, meshParams, partsFromOcct, readInTurn, RETRY_DEFLECTION, unmeshed, type OcctFormat } from './occt'
import { BodyPool } from './pool'
import { openPools } from './threads'
import type { BodyJob, MeshedBody } from './body'
import {
  analyzePart,
  finishModel,
  packColor,
  uprightAxis,
  type ModelData,
  type ModelHistory,
  type ModelJoint,
  type ModelNode,
  type ModelPart,
  type ModelPartial,
  type ModelPreview,
  type PartInput,
} from './analyze'

function analyzeParts(
  inputs: PartInput[],
  partial: OnPartial,
  outline: Pick<ModelPartial, 'root' | 'upAxis' | 'info'> = {},
) {
  partial({ ...outline, total: inputs.length, waiting: inputs.map(({ name }, key) => ({ key, name })) })
  const sender = partialSender(partial, inputs.length)
  return inputs.map((input, i) => {
    const part = analyzePart(input)
    sender.add(i, [part])
    sender.settle()
    return part
  })
}

function appearance(shape: { colour: number[] | null; faceColours: (number[] | null)[] }) {
  const colors = shape.faceColours.map((colour) => packColor(colour ?? shape.colour))
  return colors.some((color) => color !== null) ? colors : null
}

const SPLIT_BYTES = 2.5e6

const READ_MS = { base: 180, megabyte: 180, megabyteSquared: 3.2 }
const READ_MS_EACH: Record<string, number> = {
  ADVANCED_FACE: 0.43,
  FACE_SURFACE: 0.43,
  B_SPLINE_SURFACE_WITH_KNOTS: 1.4,
  B_SPLINE_SURFACE: 1.4,
  RATIONAL_B_SPLINE_SURFACE: 1.4,
  NEXT_ASSEMBLY_USAGE_OCCURRENCE: 12,
}
const COUNTED = new RegExp(`=\\s*(${Object.keys(READ_MS_EACH).join('|')})\\s*\\(`, 'g')
function expectedReadMs(text: string, bytes: number) {
  const megabytes = bytes / 1e6
  let ms = READ_MS.base + READ_MS.megabyte * megabytes + READ_MS.megabyteSquared * megabytes ** 2
  for (const [, type] of text.matchAll(COUNTED)) ms += READ_MS_EACH[type]
  return ms
}

function readStepText(content: Uint8Array) {
  const text = new TextDecoder().decode(content)
  const origin = stepOrigin(text)
  const faceted = isFacetedStep(text) ? readFacetedStep(text) : null
  if (faceted) return { faceted, origin }
  return { faceted, origin, expect: expectedReadMs(text, content.byteLength) }
}

function exportedFrom(origin: StepOrigin | null | undefined) {
  return origin
    ? [{ label: 'Exported from', value: origin.version ? `${origin.system} ${origin.version}` : origin.system }]
    : undefined
}

function outlineOf(origin: StepOrigin | null | undefined): Pick<ModelPartial, 'upAxis' | 'info'> {
  return { ...(origin && { info: exportedFrom(origin) }), ...(origin?.up && { upAxis: origin.up }) }
}

const OCCT_FORMATS: Record<string, OcctFormat> = {
  step: 'step',
  stp: 'step',
  iges: 'iges',
  igs: 'iges',
  brep: 'brep',
  brp: 'brep',
}

async function readSplit(
  content: Uint8Array,
  workers: number,
  progress: (message: string, expect?: number) => void,
  partial: OnPartial,
) {
  if (content.byteLength < SPLIT_BYTES) return null
  const origin = stepOrigin(new TextDecoder().decode(content.subarray(0, HEADER_BYTES)))
  progress('Tessellating solids')
  partial(outlineOf(origin))
  const params = meshParams(content.byteLength)
  const split = await readStepInPieces(content, params, RETRY_DEFLECTION, partial, workers).catch((error) => {
    console.warn('[hurt] This STEP file could not be read in pieces.', error)
    return null
  })
  if (!split || split.parts.length === 0) {
    if (content.byteLength > OCCT_LIMIT) throw new Error('This model is too large for the in-browser reader.')
    return null
  }
  const { parts, root, failed, total } = split
  return finishModel(parts, root, {
    unit: 'mm',
    upAxis: uprightAxis(parts, origin),
    info: exportedFrom(origin),
    warnings: failedWarnings(failed, total),
  })
}

const failedWarnings = (failed: number, total: number) =>
  failed > 0 ? [`${failed} of ${total} shapes could not be turned into triangles and are missing.`] : []

async function readOcct(
  { bytes, ext, workers }: Record<string, unknown>,
  progress: (message: string, expect?: number) => void,
  partial: OnPartial,
) {
  const content = new Uint8Array(bytes as ArrayBuffer)
  const split = ext === 'step' || ext === 'stp' ? await readSplit(content, workers as number, progress, partial) : null
  if (split) return split
  const { faceted, origin, expect } = ext === 'step' || ext === 'stp' ? readStepText(content) : {}
  if (faceted) {
    progress('Finding edges')
    const parts = analyzeParts(faceted, partial, outlineOf(origin))
    return finishModel(
      parts,
      { name: '', parts: parts.map((_, i) => i), children: [] },
      { unit: 'mm', upAxis: uprightAxis(parts, origin), info: exportedFrom(origin), warnings: [] },
    )
  }
  progress('Starting the STEP reader')
  const starting = loadOcct()
  if (ext === 'step' || ext === 'stp') {
    const facts = stepFacts(content)
    const outline = outlineOf(origin)
    partial({ ...outline, ...facts, info: [...(outline.info ?? []), ...facts.info] })
  }
  const reader = await starting
  progress('Tessellating solids', expect)
  const read = readInTurn(reader, OCCT_FORMATS[ext as string], content, meshParams(content.byteLength), partial, () =>
    progress('Retrying shapes that could not be meshed'),
  )
  if (!read) throw new Error('OpenCascade could not read this file.')
  const { parts, root, failed, total } = read
  if (parts.length === 0 && ext !== 'brep' && ext !== 'brp') {
    const text = new TextDecoder().decode(content)
    if (hasTessellatedFaces(text)) {
      progress('Reading tessellated bodies')
      parts.push(...readTessellatedStep(text).map(analyzePart))
      root.children = []
      root.parts = parts.map((_, i) => i)
    }
  }
  if (parts.length === 0 && failed > 0)
    throw new Error(
      `OpenCascade read ${total} ${total === 1 ? 'shape' : 'shapes'} but could not turn any into triangles. The model is probably too big for the in-browser reader; download it to open it in CAD.`,
    )
  return finishModel(
    parts,
    root,
    {
      unit: 'mm',
      upAxis: uprightAxis(parts, origin),
      info: exportedFrom(origin),
      warnings: failedWarnings(failed, total),
    },
    'This file has no solid geometry in it, so the export is empty.',
  )
}

interface FcObject {
  name: string
  type: string
  label: string
  shape?: string
  mesh?: string
  placement: Matrix4
  group: string[]
  link?: { name: string; file: string; transform: boolean; array: boolean }
}

const FC_CONTAINERS = /^(App::Part|Assembly::AssemblyObject)$/
const FC_GROUPS = /^(App::Part|Assembly::AssemblyObject|PartDesign::Body)$/
const FC_NOT_SOLID =
  /Sketcher|App::(Origin|Line|Plane|Point|Part)|Spreadsheet|PartDesign::(Body|Plane|Line|Point|CoordinateSystem)|Part::Datum/
const FC_MAX_DEPTH = 32
const FC_MAX_INSTANCES = 10_000

function* xmlElements(xml: string, open: string, close: string) {
  let at = xml.indexOf(open)
  let end = -2
  while (at >= 0) {
    const next = xml.indexOf(open, at + open.length)
    if (end !== -1 && end < at) end = xml.indexOf(close, at)
    const stop = end >= 0 && (next < 0 || end < next) ? end : next < 0 ? xml.length : next
    yield xml.slice(at, stop)
    at = next
  }
}

function xmlProperty(block: string, name: string) {
  const at = block.indexOf(`<Property name="${name}"`)
  if (at < 0) return ''
  const end = block.indexOf('</Property>', at)
  return block.slice(at, end < 0 ? undefined : end)
}

function xmlAttribute(tag: string, name: string) {
  return tag.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1]
}

function fcPlacement(property: string) {
  const tag = property.match(/<PropertyPlacement\b[^>]*>/)?.[0] ?? ''
  const n = (name: string, fallback = 0) => Number(xmlAttribute(tag, name) ?? fallback) || fallback
  return new Matrix4().compose(
    new Vector3(n('Px'), n('Py'), n('Pz')),
    new Quaternion(n('Q0'), n('Q1'), n('Q2'), tag ? n('Q3') : 1).normalize(),
    new Vector3(1, 1, 1),
  )
}

function fcObject(block: string, types: Map<string, string>): FcObject {
  const name = xmlAttribute(block.slice(0, block.indexOf('>') + 1), 'name') ?? ''
  const label = xmlProperty(block, 'Label').match(/<String value="([^"]*)"/)?.[1]
  const shape = xmlProperty(block, 'Shape')
  const linked = xmlProperty(block, 'LinkedObject').match(/<XLink\b[^>]*>/)?.[0]
  return {
    name,
    type: types.get(name) ?? '',
    label: label ? unescapeXml(label) : name,
    shape: shape.includes('Part::PropertyPartShape') ? shape.match(/<Part [^>]*file="([^"]+)"/)?.[1] : undefined,
    mesh: xmlProperty(block, 'Mesh').match(/<Mesh file="([^"]+)"/)?.[1],
    placement: fcPlacement(xmlProperty(block, 'Placement') || xmlProperty(block, 'LinkPlacement')),
    group: [...xmlProperty(block, 'Group').matchAll(/<Link value="([^"]+)"/g)].map((m) => m[1]),
    link:
      linked && !shape.includes('Part::PropertyPartShape')
        ? {
            name: xmlAttribute(linked, 'name') ?? '',
            file: xmlAttribute(linked, 'file') ?? '',
            transform: /<Bool value="true"/.test(xmlProperty(block, 'LinkTransform')),
            array: Number(xmlProperty(block, 'ElementCount').match(/<Integer value="(\d+)"/)?.[1] ?? 0) > 0,
          }
        : undefined,
  }
}

function fcAppearance(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.byteLength < 4) return []
  const count = Math.min(view.getUint32(0, true), Math.floor((bytes.byteLength - 4) / 24))
  return Array.from({ length: count }, (_, i) => view.getUint32(4 + i * 24 + 4, true) >>> 8)
}

function readMeshKernel(bytes: Uint8Array, name: string) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.byteLength < 272 || view.getUint32(0, true) !== 0xa0b0c0d0)
    throw new Error(`The mesh ${name} is saved in an old FreeCAD format this viewer can't read.`)
  const points = view.getUint32(264, true)
  const facets = view.getUint32(268, true)
  if (272 + points * 12 + facets * 24 > bytes.byteLength) throw new Error(`The mesh ${name} is damaged.`)
  const position = new Float32Array(points * 3)
  for (let i = 0; i < position.length; i++) position[i] = view.getFloat32(272 + i * 4, true)
  const index = new Uint32Array(facets * 3)
  const start = 272 + points * 12
  for (let f = 0; f < facets; f++)
    for (let k = 0; k < 3; k++) {
      const v = view.getUint32(start + f * 24 + k * 4, true)
      index[f * 3 + k] = v < points ? v : 0
    }
  return { position, index }
}

function placedPart(part: ModelPart, matrix: Matrix4): ModelPart {
  if (matrix.equals(IDENTITY)) return part
  const p = part.position
  const m = matrix.elements
  const bounds = new Float32Array([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity])
  for (let i = 0; i < p.length; i += 3)
    for (let k = 0; k < 3; k++) {
      const v = m[k] * p[i] + m[4 + k] * p[i + 1] + m[8 + k] * p[i + 2] + m[12 + k]
      if (v < bounds[k]) bounds[k] = v
      if (v > bounds[k + 3]) bounds[k + 3] = v
    }
  return { ...part, matrix: Float32Array.from(m), bounds }
}

const IDENTITY = new Matrix4()

async function readFcstd(
  { bytes }: Record<string, unknown>,
  pool: BodyPool,
  progress: (message: string) => void,
  partial: OnPartial,
) {
  const zip = openZip(bytes as ArrayBuffer)
  const entry = (name: string) => zip.entries.find((e) => e.name === name)
  const thumbnail = entry('thumbnails/Thumbnail.png')
  if (thumbnail) partial({ preview: await zip.read(thumbnail).then(savedPreview, () => null) })
  const text = async (name: string) => {
    const found = entry(name)
    return found ? new TextDecoder().decode(await zip.read(found)) : ''
  }
  const [doc, gui] = await Promise.all([text('Document.xml'), text('GuiDocument.xml')])
  const types = new Map(
    [...doc.matchAll(/<Object type="([^"<>]{1,200})" name="([^"<>]{1,200})"/g)].map((m) => [m[2], m[1]]),
  )
  const visible = new Set<string>()
  const colors = new Map<string, number>()
  const appearances = new Map<string, string>()
  const opacities = new Map<string, number>()
  for (const block of xmlElements(gui, '<ViewProvider name="', '</ViewProvider>')) {
    const name = xmlAttribute(block.slice(0, block.indexOf('>') + 1), 'name') ?? ''
    if (/<Bool value="true"/.test(xmlProperty(block, 'Visibility'))) visible.add(name)
    const color = xmlProperty(block, 'ShapeColor').match(/<PropertyColor value="(\d+)"/)?.[1]
    if (color) colors.set(name, Number(color) >>> 8)
    const transparency = Number(xmlProperty(block, 'Transparency').match(/<Integer value="(\d+)"/)?.[1] ?? 0)
    if (transparency > 0 && transparency <= 100) opacities.set(name, 1 - transparency / 100)
    const appearance = xmlProperty(block, 'ShapeAppearance').match(/<MaterialList file="([^"]+)"/)?.[1]
    if (appearance) appearances.set(name, appearance)
  }
  const objects = new Map<string, FcObject>()
  for (const block of xmlElements(doc, '<Object name="', '</Object>')) {
    const object = fcObject(block, types)
    objects.set(object.name, object)
    if (!gui) {
      const visibility = xmlProperty(block, 'Visibility')
      if (!visibility || /<Bool value="true"/.test(visibility)) visible.add(object.name)
    }
  }
  const parent = new Map<string, string>()
  for (const object of objects.values())
    if (FC_GROUPS.test(object.type)) for (const child of object.group) parent.set(child, object.name)
  const ancestors = (name: string) => {
    const chain: FcObject[] = []
    for (let p = parent.get(name); p && chain.length < FC_MAX_DEPTH; p = parent.get(p)) chain.push(objects.get(p)!)
    return chain
  }
  const shown = (name: string) => visible.has(name) && ancestors(name).every((a) => visible.has(a.name))
  const worldOf = (name: string) =>
    ancestors(name).reduce(
      (matrix, a) => (FC_CONTAINERS.test(a.type) ? a.placement.clone().multiply(matrix) : matrix),
      new Matrix4(),
    )

  const instances: { object: FcObject; matrix: Matrix4; label: string }[] = []
  const externals = new Set<string>()
  let arrays = 0
  const place = (name: string, base: Matrix4, transform: boolean, depth: number, label?: string) => {
    const target = objects.get(name)
    if (!target || depth > FC_MAX_DEPTH || instances.length >= FC_MAX_INSTANCES) return
    if (target.link) return follow(target, transform ? base.clone().multiply(target.placement) : base, depth + 1, label)
    if (target.mesh || (target.shape && (target.type === 'PartDesign::Body' || !FC_NOT_SOLID.test(target.type)))) {
      const own = target.mesh ? target.placement : IDENTITY
      const matrix = transform
        ? base.clone().multiply(own)
        : base.clone().multiply(target.mesh ? IDENTITY : target.placement.clone().invert())
      return instances.push({ object: target, matrix, label: label ?? target.label })
    }
    const inner = transform ? base.clone().multiply(target.placement) : base
    for (const child of target.group) if (visible.has(child)) place(child, inner, true, depth + 1)
  }
  const follow = (link: FcObject, base: Matrix4, depth: number, label = link.label) => {
    const target = link.link!
    if (target.file) externals.add(target.file)
    else if (target.array) arrays++
    else place(target.name, base, target.transform, depth, label)
  }

  for (const object of objects.values()) {
    if (!shown(object.name)) continue
    if (object.link) follow(object, worldOf(object.name).multiply(object.placement), 0)
    else if ((object.shape && !FC_NOT_SOLID.test(object.type)) || object.mesh) {
      const matrix = worldOf(object.name)
      instances.push({ object, matrix: object.mesh ? matrix.multiply(object.placement) : matrix, label: object.label })
    }
  }
  if (instances.length === 0)
    for (const object of objects.values())
      if (object.shape && object.type === 'PartDesign::Body')
        instances.push({ object, matrix: worldOf(object.name), label: object.label })

  partial({
    upAxis: 'z',
    total: instances.length,
    waiting: instances.map(({ label }, key) => ({ key, name: label })),
    root: {
      name: '',
      parts: [],
      children: instances.map(({ label }, key) => ({ name: label, parts: [key], children: [] })),
    },
  })
  const sender = partialSender(partial, instances.length)
  pool.warm()
  const readShape = async (object: FcObject, file: string): Promise<MeshedBody & { warning?: string }> => {
    const found = entry(file)
    if (!found || found.size === 0) return { parts: [], failed: 0 }
    const data = await zip.read(found)
    if (object.mesh)
      try {
        const { position, index } = readMeshKernel(data, object.label)
        const part = analyzePart({ name: object.label, color: null, position, normal: null, index })
        return { parts: [part], failed: 0 }
      } catch (error) {
        return { parts: [], failed: 0, warning: (error as Error).message }
      }
    const appearanceFile = appearances.get(object.name)
    const appearanceEntry = appearanceFile ? entry(appearanceFile) : undefined
    const colours = appearanceEntry ? fcAppearance(await zip.read(appearanceEntry)) : null
    const cost = tessellateMs({ bytes: found.size, faces: 0, splines: 0 })
    const body = await pool.mesh({ format: 'brep', data, label: object.label, colours }, cost)
    return body ?? { parts: [], failed: 0 }
  }
  const shapes = new Map<string, ReturnType<typeof readShape>>()
  const files = instances.map(({ object }) => object.shape ?? object.mesh!)
  for (const [i, file] of files.entries()) if (!shapes.has(file)) shapes.set(file, readShape(instances[i].object, file))
  progress('Tessellating solids')
  const placed: ModelPart[][] = []
  await gather(
    files.map((file) => shapes.get(file)!),
    (shape, i) => {
      const { object, matrix, label } = instances[i]
      const color = colors.get(object.name)
      const opacity = opacities.get(object.name)
      const look = opacity === undefined ? null : { opacity }
      placed[i] = shape.parts.map((part) =>
        placedPart({ ...part, name: label, color: part.color ?? color ?? null, look }, matrix),
      )
      sender.add(i, placed[i])
    },
    sender.settle,
  )
  const parts: ModelPart[] = []
  const root: ModelNode = { name: '', parts: [], children: [] }
  for (const [i, own] of placed.entries()) {
    const indices = own.map((part) => parts.push(part) - 1)
    if (indices.length) root.children.push({ name: instances[i].label, parts: indices, children: [] })
  }
  const read = await Promise.all(shapes.values())
  const warnings = read.flatMap(({ warning }) => warning ?? [])
  const failed = read.reduce((sum, shape) => sum + shape.failed, 0)
  if (failed > 0) warnings.push(`${failed} shapes could not be turned into triangles and are missing.`)
  if (arrays > 0) warnings.push(`${arrays} link ${arrays === 1 ? 'array is' : 'arrays are'} not shown.`)
  if (parts.length === 0 && externals.size > 0)
    throw new Error(
      `This FreeCAD assembly links its parts from other files (${[...externals].join(', ')}), which this viewer can't follow.`,
    )
  return finishModel(
    parts,
    root,
    { unit: 'mm', upAxis: 'z', warnings },
    'No visible solid in this FreeCAD file has geometry.',
  )
}

// Splines thousands of knot spans long, like a modelled thread, add about 5.5 ms a span past the first thousand.
const TESSELLATE_MS = { shape: 3, megabyte: 150, face: 0.43, spline: 1.4, longSpan: 5.5 }
const LONG_SPLINE_SPANS = 1000

function tessellateMs(shape: { step?: string; bytes?: number; faces: number; splines: number; spans?: number }) {
  const bytes = shape.bytes ?? shape.step?.length
  if (!bytes) return 0
  return (
    TESSELLATE_MS.shape +
    (TESSELLATE_MS.megabyte * bytes) / 1e6 +
    TESSELLATE_MS.face * shape.faces +
    TESSELLATE_MS.spline * shape.splines +
    TESSELLATE_MS.longSpan * Math.max(0, (shape.spans ?? 0) - LONG_SPLINE_SPANS)
  )
}

async function savedPreview(png: Uint8Array | null): Promise<ModelPreview | null> {
  if (!png || typeof OffscreenCanvas === 'undefined') return null
  try {
    const bitmap = await createImageBitmap(new Blob([png as BlobPart], { type: 'image/png' }))
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
    const context = canvas.getContext('2d')
    if (!context) return null
    context.drawImage(bitmap, 0, 0)
    const pixels = context.getImageData(0, 0, bitmap.width, bitmap.height)
    const words = new Uint32Array(pixels.data.buffer)
    if (words.every((word) => word === words[0])) return null
    return { width: pixels.width, height: pixels.height, rgba: new Uint8Array(pixels.data.buffer) }
  } catch {
    return null
  }
}

type Arrivals = { done: (key: string, parts: ModelPart[]) => void; settle: () => void }

const SETTLE_MS = 160

function solidJob(shape: Pick<FusionShape, 'step' | 'colour' | 'faceColours'>, label?: string): BodyJob {
  return { format: 'step', data: shape.step, label, colours: appearance(shape) }
}

function expectedMs(shapes: Parameters<typeof tessellateMs>[0][], workers: number) {
  const costs = shapes.map(tessellateMs)
  return Math.max(0, ...costs, costs.reduce((sum, cost) => sum + cost, 0) / workers)
}

async function gather<T>(bodies: Promise<T>[], done: (body: T, index: number) => void, settle?: () => void) {
  let timer = 0
  await Promise.all(
    bodies.map(async (body, i) => {
      done(await body, i)
      if (!settle) return
      settle()
      clearTimeout(timer)
      timer = self.setTimeout(settle, SETTLE_MS)
    }),
  )
  clearTimeout(timer)
}

function fusionMesher(pool: BodyPool) {
  pool.warm()
  const bodies = new Map<string, Promise<MeshedBody | null>>()
  const add = (key: string, shape: FusionShape) => {
    if (shape.step) bodies.set(key, pool.mesh(solidJob(shape), tessellateMs(shape)))
  }
  const finish = async (
    shapes: Map<string, FusionShape>,
    progress: (message: string, expect?: number) => void,
    arrivals?: Arrivals,
  ) => {
    progress('Tessellating solids', expectedMs([...shapes.values()], pool.size))
    const meshed = new Map<string, ModelPart[]>()
    let failed = 0
    const keep = (key: string, parts: ModelPart[]) => {
      const dressed = parts.map((part) => ({ ...part, look: shapes.get(key)!.look }))
      meshed.set(key, dressed)
      arrivals?.done(key, dressed)
    }
    const keys = [...bodies.keys()]
    const solids = gather(
      [...bodies.values()],
      (body, i) => {
        failed += body?.failed ?? 1
        if (body) keep(keys[i], body.parts)
      },
      arrivals?.settle,
    )
    for (const [key, { mesh, colour }] of shapes)
      if (mesh)
        keep(key, [
          analyzePart({
            name: '',
            color: packColor(colour),
            position: mesh.positions,
            normal: null,
            index: mesh.indices,
          }),
        ])
    await solids
    return { meshed, failed }
  }
  return { add, finish }
}

async function readF3d(
  { bytes, name }: Record<string, unknown>,
  pool: BodyPool,
  progress: (message: string, expect?: number) => void,
  partial: OnPartial,
) {
  progress('Reading the Fusion design')
  let preview: ModelPreview | null = null
  const mesher = fusionMesher(pool)
  const showPreview = async (png: Uint8Array | null) => {
    preview = await savedPreview(png)
    if (preview) partial({ preview })
  }
  const fusion = await readFusion(bytes as ArrayBuffer, String(name ?? ''), showPreview, mesher.add)
  const warnings = [...fusion.warnings]
  const parts: ModelPart[] = []
  const hidden: number[] = []
  const appear: (number | null)[] = []
  const changed: number[][] = []
  const keys: string[] = []
  const paths: string[][] = []
  const { root, nodeFor } = treeBuilder()
  if (fusion.instances.length > 0) {
    const placed = new Map<FusionInstance, ModelPart[]>()
    const copies = new Map<string, [number, FusionInstance][]>()
    const outline = treeBuilder()
    fusion.instances.forEach((instance, i) => {
      const list = copies.get(instance.shape)
      if (list) list.push([i, instance])
      else copies.set(instance.shape, [[i, instance]])
      outline.nodeFor(instance.path).parts.push(i)
    })
    partial({
      root: outline.root,
      upAxis: fusion.up,
      total: fusion.instances.length,
      waiting: fusion.instances.map((instance, key) => ({ key, name: instance.name })),
      info: counts({
        Components: new Set(fusion.instances.map((instance) => instance.path.join('/')).filter(Boolean)).size,
        Bodies: fusion.instances.length,
        Joints: fusion.joints.length,
        'Timeline steps': fusion.timeline.length,
      }),
    })
    const sender = partialSender(partial, fusion.instances.length)
    const { failed } = await mesher.finish(fusion.shapes, progress, {
      settle: sender.settle,
      done: (shape, bodies) => {
        for (const [i, instance] of copies.get(shape) ?? []) {
          const matrix = instance.matrix ? new Matrix4().fromArray(instance.matrix) : IDENTITY
          const own = bodies.map((part) => placedPart({ ...part, name: instance.name }, matrix))
          placed.set(instance, own)
          sender.add(i, own, !instance.visible)
        }
      },
    })
    progress('Placing components')
    for (const instance of fusion.instances)
      for (const part of placed.get(instance) ?? []) {
        if (!instance.visible) hidden.push(parts.length)
        appear.push(instance.appear)
        changed.push(instance.changed)
        keys.push(instance.shape)
        paths.push(instance.path)
        nodeFor(instance.path).parts.push(parts.length)
        parts.push(part)
      }
    if (failed > 0) warnings.push(`${failed} bodies could not be turned into triangles and are missing.`)
  }
  if (parts.length === 0) {
    const reason =
      warnings[0] ??
      (fusion.shapes.size
        ? 'None of the bodies in this design could be shown.'
        : 'This Fusion design has no bodies in it.')
    if (!preview) throw new Error(reason)
    if (warnings.length === 0) warnings.push(reason)
  }
  const timeline =
    fusion.timeline.length > 1
      ? {
          steps: fusion.timeline,
          kinds: fusion.kinds,
          times: fusion.times,
          groups: fusion.groups,
          sketches: fusion.sketches,
          appear,
          changed,
          ...(fusion.history ? { keys } : {}),
        }
      : undefined
  const joints = fusionJoints(fusion.joints, paths)
  return finishModel(
    parts,
    root,
    { unit: 'mm', upAxis: fusion.up, warnings, preview, hidden, timeline, ...(joints.length ? { joints } : {}) },
    null,
  )
}

function counts(values: Record<string, number>) {
  return Object.entries(values).flatMap(([label, value]) => (value ? [{ label, value: value.toLocaleString() }] : []))
}

function treeBuilder() {
  const root: ModelNode = { name: '', parts: [], children: [] }
  const nodes = new Map<string, ModelNode>([['', root]])
  const nodeFor = (path: string[]) => {
    let key = ''
    let node = root
    for (const label of path) {
      key += `/${label}`
      let next = nodes.get(key)
      if (!next) {
        next = { name: label, parts: [], children: [] }
        node.children.push(next)
        nodes.set(key, next)
      }
      node = next
    }
    return node
  }
  return { root, nodeFor }
}

function fusionJoints(joints: FusionJoint[], paths: string[][]): ModelJoint[] {
  const side = (path: string[]) =>
    paths.flatMap((at, part) =>
      (path.length === 0 ? at.length === 0 : path.every((label, i) => at[i] === label)) ? [part] : [],
    )
  return joints.flatMap(({ moving, fixed, ...joint }) => {
    const parts = side(moving)
    return parts.length ? [{ ...joint, moving: parts, fixed: side(fixed) }] : []
  })
}

async function readF3dHistory(
  { bytes, name }: Record<string, unknown>,
  pool: BodyPool,
  progress: (message: string, expect?: number) => void,
) {
  progress('Rebuilding the design history')
  const mesher = fusionMesher(pool)
  const fusion = await readFusionHistory(bytes as ArrayBuffer, String(name ?? ''), mesher.add)
  const { meshed } = await mesher.finish(fusion.shapes, progress)
  const history: ModelHistory = {
    parts: [],
    appear: [],
    until: [],
    tools: [],
    finals: Object.fromEntries(fusion.finals),
  }
  for (const instance of fusion.instances) {
    const matrix = instance.matrix ? new Matrix4().fromArray(instance.matrix) : IDENTITY
    for (const part of meshed.get(instance.shape) ?? []) {
      if (instance.ghost) history.tools.push(history.parts.length)
      history.parts.push(placedPart({ ...part, name: instance.name }, matrix))
      history.appear.push(instance.appear ?? 0)
      history.until.push(instance.until)
    }
  }
  return { result: history, transfer: transferablesOf(history) }
}

async function readXt(
  { bytes, name }: Record<string, unknown>,
  pool: BodyPool,
  progress: (message: string, expect?: number) => void,
  partial: OnPartial,
) {
  progress('Reading the Parasolid bodies')
  const mesher = solidMesher(pool)
  const model = await readParasolid(new Uint8Array(bytes as ArrayBuffer), String(name ?? ''))
  return solidModel(model, mesher, progress, partial)
}

async function readAutocad(
  { bytes, name }: Record<string, unknown>,
  pool: BodyPool,
  progress: (message: string, expect?: number) => void,
  partial: OnPartial,
) {
  progress('Reading the AutoCAD solids')
  const mesher = solidMesher(pool)
  const model = await readDwg(new Uint8Array(bytes as ArrayBuffer), String(name ?? ''))
  return solidModel(model, mesher, progress, partial)
}

function solidMesher(pool: BodyPool) {
  pool.warm()
  const shapes: ParasolidShape[] = []
  const bodies: Promise<MeshedBody | null>[] = []
  const add = (more: ParasolidShape[]) => {
    for (const shape of more) {
      shapes.push(shape)
      bodies.push(pool.mesh(solidJob(shape, shape.name), tessellateMs(shape)))
    }
  }
  const finish = async (
    progress: (message: string, expect?: number) => void,
    done: (index: number, parts: ModelPart[]) => void,
    settle: () => void,
  ) => {
    progress('Tessellating solids', expectedMs(shapes, pool.size))
    let failed = 0
    const meshed = shapes.map((): ModelPart[] => [])
    await gather(
      bodies,
      (body, i) => {
        failed += body?.failed ?? 1
        if (!body) return
        const { name, material, density } = shapes[i]
        const look = material ? { material, density: density ?? null } : null
        meshed[i] = body.parts.map((part) => ({ ...part, name, look }))
        done(i, meshed[i])
      },
      settle,
    )
    return { meshed, failed }
  }
  return { shapes, add, finish }
}

function finishSolid(
  parts: ModelPart[],
  root: ModelNode,
  data: { up: 'y' | 'z'; warnings: string[]; preview: ModelPreview | null; hidden?: number[] },
  empty: string,
) {
  if (parts.length === 0) {
    const reason = data.warnings[0] ?? empty
    if (!data.preview) throw new Error(reason)
    if (data.warnings.length === 0) data.warnings.push(reason)
  }
  const { up, ...rest } = data
  return finishModel(parts, root, { unit: 'mm', upAxis: up, ...rest }, null)
}

async function solidModel(
  model: ParasolidModel,
  mesher: ReturnType<typeof solidMesher>,
  progress: (message: string, expect?: number) => void,
  partial: OnPartial,
) {
  mesher.add(model.shapes)
  const preview = await savedPreview(model.preview)
  const warnings = [...model.warnings]
  const parts: ModelPart[] = []
  const root: ModelNode = { name: '', parts: [], children: [] }
  if (model.shapes.length > 0) {
    partial({
      preview,
      upAxis: model.up,
      total: model.shapes.length,
      waiting: model.shapes.map(({ name }, key) => ({ key, name })),
    })
    const sender = partialSender(partial, model.shapes.length)
    const { meshed, failed } = await mesher.finish(progress, sender.add, sender.settle)
    for (const part of meshed.flat()) {
      root.parts.push(parts.length)
      parts.push(part)
    }
    if (failed > 0) warnings.push(`${failed} bodies could not be turned into triangles and are missing.`)
  }
  return finishSolid(
    parts,
    root,
    { up: model.up, warnings, preview },
    model.shapes.length ? 'None of the bodies in this file could be shown.' : 'This file has no solid bodies in it.',
  )
}

async function readSldasmFiles({ bytes }: Record<string, unknown>) {
  const components = await assemblyComponents(new Uint8Array(bytes as ArrayBuffer))
  return { result: [...new Set(components.filter((c) => !c.virtual).map((c) => c.file))] }
}

async function readSldasm(
  { bytes, parts: files }: Record<string, unknown>,
  pool: BodyPool,
  progress: (message: string, expect?: number) => void,
  partial: OnPartial,
) {
  progress('Reading the assembly')
  const data = new Uint8Array(bytes as ArrayBuffer)
  const available = files as Record<string, ArrayBuffer>
  const components = await assemblyComponents(data)
  const preview = await savedPreview(await solidworksSections(data).read('PreviewPNG'))
  const outline = treeBuilder()
  components.forEach((component, key) => outline.nodeFor([...component.path, component.name]).parts.push(key))
  partial({
    preview,
    upAxis: 'y',
    total: components.length,
    waiting: components.map(({ name }, key) => ({ key, name })),
    root: outline.root,
    info: counts({ Components: components.length }),
  })
  const warnings = new Set<string>()
  const missing = new Set<string>()
  const inside = new Set<string>()
  const keys = new Map<string, number>()
  const mesher = solidMesher(pool)
  const { shapes } = mesher
  const ranges: [number, number][] = []
  for (const component of components) {
    const key = `${component.file.toLowerCase()}|${component.config}`
    if (keys.has(key)) continue
    keys.set(key, ranges.length)
    const part = component.virtual ? undefined : available[component.file.toLowerCase()]
    if (!part) {
      ;(component.virtual ? inside : missing).add(component.file)
      ranges.push([shapes.length, shapes.length])
      continue
    }
    progress(`Reading ${component.file}`)
    const model = await readParasolid(new Uint8Array(part), component.file, component.config)
    model.warnings.forEach((warning) => warnings.add(warning))
    ranges.push([shapes.length, shapes.length + model.shapes.length])
    mesher.add(model.shapes)
  }
  const rangeOf = (component: SwComponent) => ranges[keys.get(`${component.file.toLowerCase()}|${component.config}`)!]
  const users = shapes.map((): number[] => [])
  components.forEach((component, i) => {
    const [start, end] = rangeOf(component)
    for (let shape = start; shape < end; shape++) users[shape].push(i)
  })
  const sender = partialSender(partial, components.length)
  const seen = new Set<number>()
  const arrived = (shape: number, bodies: ModelPart[]) => {
    for (const i of users[shape]) {
      const component = components[i]
      const [start, end] = rangeOf(component)
      const placed = bodies.map((part) =>
        placedPart({ ...part, name: end - start > 1 ? part.name : component.name }, component.matrix),
      )
      sender.add(i, placed, component.hidden, seen.has(i))
      if (placed.length) seen.add(i)
    }
  }
  const { meshed, failed } =
    shapes.length > 0 ? await mesher.finish(progress, arrived, sender.settle) : { meshed: [], failed: 0 }
  progress('Placing components')
  const parts: ModelPart[] = []
  const hidden: number[] = []
  const { root, nodeFor } = treeBuilder()
  for (const component of components) {
    const [start, end] = rangeOf(component)
    const node = nodeFor([...component.path, component.name])
    const bodies = meshed.slice(start, end).flat()
    for (const part of bodies) {
      if (component.hidden) hidden.push(parts.length)
      node.parts.push(parts.length)
      parts.push(placedPart({ ...part, name: bodies.length > 1 ? part.name : component.name }, component.matrix))
    }
  }
  const list = [...warnings]
  if (missing.size > 0)
    list.unshift(
      `${missing.size === 1 ? '1 part is' : `${missing.size} parts are`} not in this repository, so ${missing.size === 1 ? 'it is' : 'they are'} missing: ${[...missing].join(', ')}.`,
    )
  if (inside.size > 0) list.unshift(`Parts stored inside the assembly can't be shown yet: ${[...inside].join(', ')}.`)
  if (failed > 0) list.push(`${failed} bodies could not be turned into triangles and are missing.`)
  return finishSolid(
    parts,
    root,
    { up: 'y', warnings: list, preview, hidden },
    components.length ? 'None of the parts in this assembly could be shown.' : 'This assembly has no parts in it.',
  )
}

async function readStl({ bytes }: Record<string, unknown>, progress: (message: string) => void) {
  progress('Reading triangles')
  let geometry: import('three').BufferGeometry & { hasColors?: boolean }
  try {
    geometry = new STLLoader().parse(bytes as ArrayBuffer)
  } catch {
    throw new Error('This STL file could not be read. It may be truncated or damaged.')
  }
  const position = geometry.getAttribute('position').array as Float32Array
  if (position.length < 9) throw new Error('This STL file has no triangles. It may be truncated or damaged.')
  const color = geometry.getAttribute('color')
  let colors: Uint8Array | null = null
  if (geometry.hasColors && color) {
    colors = new Uint8Array(color.array.length)
    for (let i = 0; i < colors.length; i++) colors[i] = Math.round((color.array[i] as number) * 255)
  }
  progress('Finding edges')
  const part = analyzePart({ name: 'Mesh', color: null, position, normal: null, index: null, colors })
  return finishModel([part], { name: '', parts: [0], children: [] }, { unit: 'unknown', upAxis: 'z', warnings: [] })
}

const THREEMF_THUMBNAILS = [/^Metadata\/plate_1\.png$/i, /thumbnail[^/]*\.(?:png|jpe?g)$/i]

async function read3mf({ bytes }: Record<string, unknown>, progress: (message: string) => void, partial: OnPartial) {
  progress('Reading the model')
  const zip = openZip(bytes as ArrayBuffer)
  const thumbnail = THREEMF_THUMBNAILS.map((name) => zip.entries.find((e) => name.test(e.name))).find(Boolean)
  if (thumbnail) partial({ preview: await zip.read(thumbnail).then(savedPreview, () => null) })
  const document = await readThreeMf(bytes as ArrayBuffer)
  if (!document) throw new Error(THREEMF_UNSUPPORTED)
  const { parts, root } = threeMfModel(document)
  progress('Finding edges')
  return finishModel(analyzeParts(parts, partial, { root, upAxis: 'z' }), root, {
    unit: 'mm',
    upAxis: 'z',
    warnings: [],
  })
}

async function analyze(payload: Record<string, unknown>, progress: (message: string) => void, partial: OnPartial) {
  progress('Finding edges')
  const inputs = payload.parts as PartInput[]
  const data = payload.meta as Omit<ModelData, 'parts' | 'root'>
  const parts = analyzeParts(inputs, partial, { root: payload.root as ModelNode, upAxis: data.upAxis })
  return finishModel(parts, payload.root as ModelNode, data)
}

async function grow({ workers }: Record<string, unknown>) {
  openPools.forEach((pool) => pool.grow(workers as number))
  return { result: null }
}

async function warm() {
  loadOcct().catch(() => undefined)
  return { result: null }
}

type Reader = Parameters<typeof serveWorker>[0][string]
type PooledReader = (
  payload: Record<string, unknown>,
  pool: BodyPool,
  ...rest: Tail<Parameters<Reader>>
) => ReturnType<Reader>
type Tail<T extends unknown[]> = T extends [unknown, ...infer Rest] ? Rest : never

function pooled(read: PooledReader): Reader {
  return async (payload, ...rest) => {
    const pool = new BodyPool(payload.workers as number)
    try {
      return await read(payload, pool, ...rest)
    } finally {
      pool.close()
    }
  }
}

serveWorker({
  warm,
  grow,
  occt: readOcct,
  fcstd: pooled(readFcstd),
  fusion: pooled(readF3d),
  fusionHistory: pooled(readF3dHistory),
  parasolid: pooled(readXt),
  sldasm: pooled(readSldasm),
  sldasmFiles: readSldasmFiles,
  dwg: pooled(readAutocad),
  stl: readStl,
  '3mf': read3mf,
  blend: readBlend,
  analyze,
  wire: wireIndices,
  search: buildSearchTree,
})
