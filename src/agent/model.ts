import * as THREE from 'three'
import { MeshBVH } from 'three-mesh-bvh'
import type { FileSource, HurtFile } from '../hurt/types'
import { ModelScene, type ViewName } from '../hurt/viewers/model/engine'
import { loadModel } from '../hurt/viewers/model/load'
import type { ModelData, ModelJoint } from '../hurt/viewers/model/analyze'
import { carried, jointPoses, rotationRange, slides, translationRange, turns } from '../hurt/viewers/model/joints'
import { CATEGORIES, indexParts, partLabel, select, size, type Category, type PartIndex, type Selector } from './parts'

const VIEWS: ViewName[] = ['front', 'back', 'left', 'right', 'top', 'bottom', 'iso']
const MAX_SIDE = 2000
const MAX_LABELS = 40
const MAX_MEASURE_PAIRS = 2500
const MAX_INTERFERENCE_PAIRS = 40_000
// Under the 50 s ingress timeout Fabricate reaches FART through.
const INTERFERENCE_MS = 25_000
const OVERLAP_SAMPLES = 3000
const OVERLAP_PAIRS = 30
const LABEL_FONT = '600 13px ui-sans-serif, system-ui, sans-serif'
const CATEGORY_COLORS: Record<Category, number> = {
  board: 0x1f8a4c,
  electronics: 0xe0b23a,
  hardware: 0x8b93a1,
  mechanical: 0x4f8fd6,
}

export interface Loaded {
  key: string
  file: HurtFile
  model: ModelData
  index: PartIndex
  scene: ModelScene
  stage: HTMLDivElement
}

export interface RenderOptions {
  width?: number
  height?: number
  view?: ViewName | { azimuth?: number; elevation?: number }
  projection?: 'perspective' | 'orthographic'
  zoom?: number
  focus?: Selector
  show?: Selector
  hide?: Selector
  isolate?: Selector
  highlight?: Selector
  xray?: boolean
  edges?: boolean
  explode?: number
  section?: { axis?: 'x' | 'y' | 'z'; at?: number; fraction?: number; flip?: boolean }
  joints?: Record<string, number | { rotation?: number; translation?: number }>
  labels?: boolean | Selector
  color_by?: 'file' | 'category'
  show_hidden?: boolean
  annotations?: { from: number[]; to?: number[]; label?: string }[]
}

const bvhs = new WeakMap<THREE.BufferGeometry, MeshBVH>()

export async function openModel(
  key: string,
  source: FileSource,
  file: HurtFile,
  progress: (fraction: number | null, message?: string) => void,
): Promise<Loaded> {
  const { model, materials } = await loadModel(source, file, { signal: new AbortController().signal, progress })
  const stage = document.createElement('div')
  const overlay = document.createElement('div')
  stage.className = 'agent-stage'
  overlay.className = 'agent-overlay'
  stage.appendChild(overlay)
  document.body.appendChild(stage)
  const scene = new ModelScene(stage, overlay)
  scene.load(model, materials)
  return { key, file, model, index: indexParts(model), scene, stage }
}

export function closeModel(loaded: Loaded) {
  loaded.scene.dispose()
  loaded.stage.remove()
}

const label = (loaded: Loaded, id: number) => partLabel(loaded.model.parts[id].name, loaded.index.paths[id])
const unitOf = (model: ModelData) => (model.unit === 'unknown' ? 'units' : model.unit)
const fixed = (value: number) =>
  Math.abs(value) >= 100 ? value.toFixed(1) : Math.abs(value) >= 1 ? value.toFixed(2) : value.toPrecision(3)
const dims = (d: number[], unit: string) => `${d.map(fixed).join(' × ')} ${unit}`

export function summary(
  loaded: Loaded,
  options: { filter?: Selector; offset?: number; limit?: number; sort?: string },
) {
  const { model, index, file } = loaded
  const unit = unitOf(model)
  const lines: string[] = []
  const all = new THREE.Box3()
  model.parts.forEach((part) => all.union(new THREE.Box3().setFromArray(part.bounds)))
  const overall = all.isEmpty() ? [0, 0, 0] : all.getSize(new THREE.Vector3()).toArray()
  lines.push(
    `${file.path} (${model.parts.length} parts, ${model.parts.reduce((n, p) => n + p.triangles, 0).toLocaleString('en')} triangles)`,
  )
  lines.push(
    `Units: ${model.unit}. Up axis: ${model.upAxis.toUpperCase()}. Overall size (X × Y × Z): ${dims(overall, unit)}.`,
  )
  for (const item of model.info ?? []) lines.push(`${item.label}: ${item.value}`)
  if (model.hidden?.length)
    lines.push(
      `${model.hidden.length} parts are hidden in the file itself and are left out of renders unless show_hidden is set.`,
    )
  for (const warning of model.warnings) lines.push(`Warning: ${warning}`)

  const counts = CATEGORIES.map((c) => [c, index.categories.filter((x) => x === c).length] as const).filter(
    ([, n]) => n,
  )
  lines.push(`Categories (guessed from part names and shapes): ${counts.map(([c, n]) => `${c} ${n}`).join(', ')}.`)
  const distinct = new Set(index.groups).size
  if (distinct < model.parts.length) lines.push(`${distinct} distinct shapes; the rest are copies (same group id).`)

  if (model.joints?.length) {
    lines.push(
      '',
      `Joints (${model.joints.length}); drive them with render_model's joints argument (degrees or ${unit}):`,
    )
    model.joints.forEach((joint, i) => lines.push(`- ${jointLine(model, joint, i)}`))
  }
  if (model.timeline) {
    const tally = new Map<string, number>()
    model.timeline.kinds.forEach((kind) => tally.set(kind, (tally.get(kind) ?? 0) + 1))
    const kinds = [...tally].sort((a, b) => b[1] - a[1]).map(([kind, n]) => `${kind} ${n}`)
    lines.push(
      '',
      `Design history: ${model.timeline.steps.length} timeline steps${kinds.length ? ` (${kinds.join(', ')})` : ''}.`,
    )
  } else if (/\.f3[dz]$/i.test(file.path))
    lines.push(
      '',
      "Design history: none found (no timeline with more than one step). The bodies may be direct-modelled or imported, or FART may not have read this design's history.",
    )

  lines.push('', 'Assembly tree:')
  lines.push(...treeLines(model, index))

  const picked = options.filter ? select(model, index, options.filter) : null
  let ids = picked ? picked.ids : model.parts.map((_, id) => id)
  const volumeOf = (id: number) => size(model.parts[id]).reduce((a, b) => a * b, 1)
  if (options.sort === 'name') ids.sort((a, b) => label(loaded, a).localeCompare(label(loaded, b)))
  else if (options.sort !== 'id') ids.sort((a, b) => volumeOf(b) - volumeOf(a))
  const offset = Math.max(0, options.offset ?? 0)
  const limit = Math.min(500, Math.max(1, options.limit ?? 60))
  const page = ids.slice(offset, offset + limit)
  lines.push(
    '',
    `Parts ${picked ? `matching ${JSON.stringify(options.filter)} ` : ''}(${offset + 1}–${offset + page.length} of ${ids.length}, ${options.sort === 'name' ? 'by name' : options.sort === 'id' ? 'by id' : 'largest first'}):`,
  )
  lines.push(`id | name | category | group | size X×Y×Z (${unit}) | volume | material`)
  for (const id of page) {
    const part = model.parts[id]
    const look = part.look?.material ?? part.look?.appearance ?? ''
    lines.push(
      `${id} | ${label(loaded, id)} | ${index.categories[id]} | ${index.groups[id]} | ${size(part).map(fixed).join('×')} | ${part.volume > 0 ? fixed(part.volume) : 'open'} | ${look}`,
    )
  }
  if (picked?.missed.length) lines.push(`Matched nothing: ${picked.missed.join(', ')}`)
  if (offset + page.length < ids.length) lines.push(`More parts: call again with offset ${offset + page.length}.`)
  return lines.join('\n')
}

function jointLine(model: ModelData, joint: ModelJoint, i: number) {
  const unit = unitOf(model)
  const bits = [
    `${i}: ${joint.name} (${joint.kind}${joint.suppressed ? ', suppressed' : ''}), moves ${carried(model.joints!, i).length} parts`,
  ]
  if (turns(joint)) {
    const r = rotationRange(joint)
    bits.push(
      `rotation ${deg(r.value)}° (range ${joint.rotation?.min == null ? 'free' : `${deg(r.min)}…${deg(r.max)}°`})`,
    )
  }
  if (slides(joint)) {
    const t = translationRange(joint, 0)
    bits.push(
      `translation ${fixed(t.value)} ${unit} (range ${joint.translation?.min == null ? 'free' : `${fixed(t.min)}…${fixed(t.max)} ${unit}`})`,
    )
  }
  return bits.join(', ')
}

const deg = (radians: number) => Math.round(((radians * 180) / Math.PI) * 10) / 10

function treeLines(model: ModelData, index: PartIndex) {
  const lines: string[] = []
  let budget = 120
  const describe = (ids: number[]) =>
    ids.length === 1
      ? `part ${ids[0]}`
      : ids.length <= 6
        ? `parts ${ids.join(', ')}`
        : `${ids.length} parts (${ids[0]}…${ids[ids.length - 1]})`
  const walk = (node: ModelData['root'], depth: number) => {
    if (budget <= 0) return
    const ids = node.parts
    if (depth > 0 || node.name) {
      lines.push(
        `${'  '.repeat(depth)}- ${node.name || '(unnamed)'}${ids.length ? `: ${describe(ids)}` : ''}${node.children.length ? ` [${node.children.length} children]` : ''}`,
      )
      budget--
    }
    const groups = new Map<string, ModelData['root'][]>()
    for (const child of node.children) {
      const key = child.name.replace(/[\s_:-]*\d+$/, '') + '|' + child.children.length
      groups.set(key, [...(groups.get(key) ?? []), child])
    }
    for (const siblings of groups.values()) {
      if (budget <= 0) return
      if (siblings.length > 3) {
        const parts = siblings.flatMap((s) => collect(s))
        lines.push(
          `${'  '.repeat(depth + 1)}- ${siblings[0].name} … ${siblings[siblings.length - 1].name} ×${siblings.length}: ${describe(parts)}`,
        )
        budget--
      } else siblings.forEach((child) => walk(child, depth + 1))
    }
  }
  walk(model.root, 0)
  if (budget <= 0) lines.push('  … (tree cut short; use the parts list with a filter)')
  void index
  return lines
}

function collect(node: ModelData['root']): number[] {
  return [...node.parts, ...node.children.flatMap(collect)]
}

function viewDirection(up: 'y' | 'z', view: RenderOptions['view']) {
  let azimuth = 35
  let elevation = 30
  if (typeof view === 'string') {
    const named: Record<ViewName, [number, number]> = {
      front: [0, 0],
      back: [180, 0],
      left: [-90, 0],
      right: [90, 0],
      top: [0, 89.99],
      bottom: [0, -89.99],
      iso: [45, 35.26],
    }
    ;[azimuth, elevation] = named[view] ?? named.iso
  } else if (view) {
    azimuth = view.azimuth ?? azimuth
    elevation = Math.max(-89.99, Math.min(89.99, view.elevation ?? elevation))
  }
  const a = THREE.MathUtils.degToRad(azimuth)
  const e = THREE.MathUtils.degToRad(elevation)
  const x = Math.sin(a) * Math.cos(e)
  const y = Math.sin(e)
  const depth = Math.cos(a) * Math.cos(e)
  return up === 'z' ? new THREE.Vector3(x, -depth, y) : new THREE.Vector3(x, y, depth)
}

function drives(model: ModelData, wanted: RenderOptions['joints'], notes: string[]) {
  const map = new Map<number, { rotation?: number; translation?: number }>()
  const joints = model.joints ?? []
  for (const [name, value] of Object.entries(wanted ?? {})) {
    const index = /^\d+$/.test(name)
      ? Number(name)
      : joints.findIndex((j) => j.name.toLowerCase() === name.toLowerCase())
    const joint = joints[index]
    if (!joint) {
      notes.push(`No joint called ${name}.`)
      continue
    }
    const drive: { rotation?: number; translation?: number } = {}
    const asObject = typeof value === 'number' ? (turns(joint) ? { rotation: value } : { translation: value }) : value
    if (asObject.rotation !== undefined && turns(joint)) drive.rotation = THREE.MathUtils.degToRad(asObject.rotation)
    if (asObject.translation !== undefined && slides(joint)) drive.translation = asObject.translation
    if (drive.rotation === undefined && drive.translation === undefined)
      notes.push(`Joint ${joint.name} can't move that way.`)
    else map.set(index, drive)
  }
  return map
}

// Every call sets the whole scene state, so calls don't depend on each other.
function stage(loaded: Loaded, options: RenderOptions, notes: string[]) {
  const { model, index, scene } = loaded
  const pick = (selector: Selector | undefined, label: string) => {
    if (selector === undefined || selector === null) return null
    const { ids, missed } = select(model, index, selector)
    if (missed.length) notes.push(`${label}: matched nothing for ${missed.join(', ')}.`)
    return ids
  }
  const hidden = new Set<number>(options.show_hidden ? [] : (model.hidden ?? []))
  const isolate = pick(options.isolate, 'isolate')
  if (isolate) model.parts.forEach((_, id) => !isolate.includes(id) && hidden.add(id))
  pick(options.hide, 'hide')?.forEach((id) => hidden.add(id))
  pick(options.show, 'show')?.forEach((id) => hidden.delete(id))
  if (hidden.size === model.parts.length) notes.push('Every part is hidden.')
  scene.setHidden(hidden)
  scene.setSelected(new Set(pick(options.highlight, 'highlight') ?? []))
  scene.setXray(!!options.xray)
  scene.setEdges(options.edges !== false)
  scene.setGrid(false)
  scene.setPoses(jointPoses(model.joints ?? [], drives(model, options.joints, notes)))
  scene.setExplode(Math.max(0, Math.min(1, options.explode ?? 0)))
  return { hidden, focus: pick(options.focus, 'focus') }
}

export function render(loaded: Loaded, options: RenderOptions) {
  const notes: string[] = []
  const { model, index, scene, stage: container } = loaded
  const width = Math.round(Math.min(MAX_SIDE, Math.max(64, options.width ?? 1024)))
  const height = Math.round(Math.min(MAX_SIDE, Math.max(64, options.height ?? 768)))
  container.style.width = `${width}px`
  container.style.height = `${height}px`
  scene.resize()

  const recolored = recolor(loaded, options.color_by === 'category')
  const { hidden, focus } = stage(loaded, options, notes)

  const axisView = typeof options.view === 'string' && options.view !== 'iso'
  scene.setOrthographic((options.projection ?? (axisView ? 'orthographic' : 'perspective')) === 'orthographic')
  const direction = viewDirection(model.upAxis, options.view)
  scene.camera.position.copy(scene.controls.target).addScaledVector(direction, scene.modelSize)
  scene.fit(focus?.length ? focus : undefined)
  const framed = (focus?.length ? focus : model.parts.map((_, id) => id)).filter((id) => !hidden.has(id))
  const zoom = Math.max(0.1, Math.min(50, options.zoom ?? 1)) * tightZoom(loaded, framed, width, height)
  if (zoom !== 1) {
    if (scene.camera instanceof THREE.OrthographicCamera) scene.camera.zoom = zoom
    else scene.camera.position.sub(scene.controls.target).divideScalar(zoom).add(scene.controls.target)
    scene.camera.updateProjectionMatrix()
  }

  if (options.section) {
    const axis = ({ x: 0, y: 1, z: 2 } as const)[options.section.axis ?? (model.upAxis === 'z' ? 'z' : 'y')] ?? 2
    const min = scene.bounds.min.getComponent(axis)
    const max = scene.bounds.max.getComponent(axis)
    const fraction =
      options.section.at !== undefined
        ? (options.section.at - min) / Math.max(max - min, 1e-9)
        : (options.section.fraction ?? 0.5)
    scene.setSection({
      enabled: true,
      axis,
      position: Math.max(0, Math.min(1, fraction)),
      flip: options.section.flip ?? direction.getComponent(axis) < 0,
    })
    notes.push(
      `Section: cut across ${'XYZ'[axis]} at ${fixed(min + (max - min) * fraction)} ${unitOf(model)} (model spans ${fixed(min)}…${fixed(max)}); cut faces are pink.`,
    )
  } else scene.setSection({ enabled: false, axis: 2, position: 0.5, flip: false })

  scene.camera.updateMatrixWorld(true)
  scene.renderer.render(scene.scene, scene.camera)
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')!
  ctx.drawImage(scene.renderer.domElement, 0, 0, width, height)
  if (recolored) restoreColors(loaded, recolored)

  const legend = drawLabels(loaded, ctx, width, height, hidden, options.labels)
  drawAnnotations(loaded, ctx, width, height, options.annotations ?? [])
  drawTriad(loaded, ctx, height)
  if (scene.camera instanceof THREE.OrthographicCamera) drawScale(loaded, ctx, width, height)

  const visible = model.parts.length - hidden.size
  notes.unshift(
    `${visible} of ${model.parts.length} parts shown; ${scene.camera instanceof THREE.OrthographicCamera ? 'orthographic' : 'perspective'} view${typeof options.view === 'string' ? ` from ${options.view}` : ''}.${options.color_by === 'category' ? ' Colours: board green, electronics yellow, hardware grey, mechanical blue.' : ''}`,
  )
  void index
  return { png: canvas.toDataURL('image/png').slice('data:image/png;base64,'.length), legend, notes }
}

const categoryMaterials = new WeakMap<Loaded, Map<Category, THREE.Material>>()

function recolor(loaded: Loaded, byCategory: boolean) {
  if (!byCategory) return null
  const saved = new Map<THREE.Mesh, THREE.Material>()
  let materials = categoryMaterials.get(loaded)
  if (!materials) categoryMaterials.set(loaded, (materials = new Map()))
  const clipping = loaded.scene.views[0]?.base.clippingPlanes ?? null
  for (const view of loaded.scene.views) {
    const category = loaded.index.categories[view.id]
    let material = materials.get(category)
    if (!material) {
      material = new THREE.MeshStandardMaterial({
        color: CATEGORY_COLORS[category],
        roughness: 0.6,
        metalness: 0.05,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1,
        clippingPlanes: clipping,
      })
      // Borrow the engine's shader patch so section cuts still show their pink caps.
      const reference = loaded.scene.views[0]?.base
      if (reference) {
        material.onBeforeCompile = reference.onBeforeCompile
        material.customProgramCacheKey = reference.customProgramCacheKey
      }
      materials.set(category, material)
    }
    saved.set(view.mesh, view.base)
    view.base = material
  }
  loaded.scene.setXray(loaded.scene.xray)
  return saved
}

function restoreColors(loaded: Loaded, saved: NonNullable<ReturnType<typeof recolor>>) {
  for (const view of loaded.scene.views) {
    const material = saved.get(view.mesh)
    if (material) view.base = material
  }
  loaded.scene.setXray(loaded.scene.xray)
}

// fit() frames the bounding sphere, which leaves wide margins; this zooms until the parts' box fills the frame.
function tightZoom(loaded: Loaded, ids: number[], width: number, height: number) {
  const { scene } = loaded
  scene.camera.updateMatrixWorld(true)
  const box = ids.reduce((b, id) => b.union(worldBox(loaded, id)), new THREE.Box3())
  if (box.isEmpty()) return 1
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (let i = 0; i < 8; i++) {
    const corner = new THREE.Vector3(
      i & 1 ? box.max.x : box.min.x,
      i & 2 ? box.max.y : box.min.y,
      i & 4 ? box.max.z : box.min.z,
    )
    const p = project(loaded, corner, width, height)
    if (p.behind) return 1
    minX = Math.min(minX, p.x)
    maxX = Math.max(maxX, p.x)
    minY = Math.min(minY, p.y)
    maxY = Math.max(maxY, p.y)
  }
  const spanX = Math.max(maxX - width / 2, width / 2 - minX) * 2
  const spanY = Math.max(maxY - height / 2, height / 2 - minY) * 2
  const target = scene.camera instanceof THREE.OrthographicCamera ? 0.9 : 0.8
  const factor = target / Math.max(spanX / width, spanY / height, 1e-6)
  return Math.max(1, Math.min(4, factor))
}

function project(loaded: Loaded, point: THREE.Vector3, width: number, height: number) {
  const p = point.clone().project(loaded.scene.camera)
  return { x: ((p.x + 1) / 2) * width, y: ((1 - p.y) / 2) * height, behind: p.z > 1 || p.z < -1 }
}

function drawLabels(
  loaded: Loaded,
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  hidden: Set<number>,
  labels: RenderOptions['labels'],
) {
  if (!labels) return [] as string[]
  const { model, index, scene } = loaded
  const candidates = labels === true ? model.parts.map((_, id) => id) : select(model, index, labels as Selector).ids
  const shown = candidates.filter((id) => !hidden.has(id))
  const boxes = shown.map((id) => {
    const box = new THREE.Box3().setFromObject(scene.views[id].mesh)
    const corners = [box.min, box.max].map((v) => project(loaded, v, width, height))
    const area = Math.abs((corners[1].x - corners[0].x) * (corners[1].y - corners[0].y))
    return { id, center: box.getCenter(new THREE.Vector3()), area }
  })
  boxes.sort((a, b) => b.area - a.area)
  const raycaster = new THREE.Raycaster()
  raycaster.layers.enableAll()
  const legend: string[] = []
  const placed: { x: number; y: number; w: number }[] = []
  ctx.font = LABEL_FONT
  ctx.textBaseline = 'middle'
  for (const { id, center } of boxes.slice(0, MAX_LABELS)) {
    const at = project(loaded, center, width, height)
    if (at.behind || at.x < 0 || at.y < 0 || at.x > width || at.y > height) continue
    raycaster.set(scene.camera.position, center.clone().sub(scene.camera.position).normalize())
    if (scene.camera instanceof THREE.OrthographicCamera) {
      const dir = new THREE.Vector3()
      scene.camera.getWorldDirection(dir)
      raycaster.set(center.clone().addScaledVector(dir, -scene.modelSize * 10), dir)
    }
    const hit = raycaster.intersectObjects(
      scene.views.filter((v) => v.mesh.visible).map((v) => v.mesh),
      false,
    )[0]
    const occluded = !!hit && hit.object.userData.part !== id
    const text = String(id)
    const w = ctx.measureText(text).width + 10
    let y = at.y
    while (placed.some((p) => Math.abs(p.x - at.x) < (p.w + w) / 2 && Math.abs(p.y - y) < 18)) y += 18
    placed.push({ x: at.x, y, w })
    ctx.fillStyle = occluded ? 'rgba(255,255,255,0.55)' : '#ffffff'
    ctx.strokeStyle = '#0a2b26'
    ctx.lineWidth = 1
    ctx.fillRect(at.x - w / 2, y - 9, w, 18)
    ctx.strokeRect(at.x - w / 2, y - 9, w, 18)
    ctx.fillStyle = '#0a2b26'
    ctx.fillText(text, at.x - w / 2 + 5, y)
    legend.push(`${id}: ${label(loaded, id)} [${index.categories[id]}]${occluded ? ' (behind other parts)' : ''}`)
  }
  if (boxes.length > MAX_LABELS)
    legend.push(`Only the ${MAX_LABELS} largest of ${boxes.length} labelled parts are tagged.`)
  return legend
}

function drawAnnotations(
  loaded: Loaded,
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  items: NonNullable<RenderOptions['annotations']>,
) {
  ctx.font = LABEL_FONT
  for (const item of items) {
    const from = project(loaded, new THREE.Vector3().fromArray(item.from), width, height)
    ctx.strokeStyle = '#f1c40f'
    ctx.fillStyle = '#f1c40f'
    ctx.lineWidth = 2
    let end = from
    if (item.to) {
      end = project(loaded, new THREE.Vector3().fromArray(item.to), width, height)
      ctx.beginPath()
      ctx.moveTo(from.x, from.y)
      ctx.lineTo(end.x, end.y)
      ctx.stroke()
    }
    for (const p of item.to ? [from, end] : [from]) {
      ctx.beginPath()
      ctx.arc(p.x, p.y, 4, 0, Math.PI * 2)
      ctx.fill()
    }
    if (item.label) {
      const x = (from.x + end.x) / 2 + 8
      const y = (from.y + end.y) / 2 - 10
      const w = ctx.measureText(item.label).width + 10
      ctx.fillStyle = 'rgba(10,43,38,0.85)'
      ctx.fillRect(x - 5, y - 10, w, 20)
      ctx.fillStyle = '#f1c40f'
      ctx.fillText(item.label, x, y)
    }
  }
}

function drawTriad(loaded: Loaded, ctx: CanvasRenderingContext2D, height: number) {
  const camera = loaded.scene.camera
  const inverse = new THREE.Matrix4().extractRotation(camera.matrixWorldInverse)
  const origin = { x: 40, y: height - 40 }
  const axes: [string, THREE.Vector3, string][] = [
    ['X', new THREE.Vector3(1, 0, 0), '#e5534b'],
    ['Y', new THREE.Vector3(0, 1, 0), '#3fb950'],
    ['Z', new THREE.Vector3(0, 0, 1), '#58a6ff'],
  ]
  ctx.font = LABEL_FONT
  ctx.lineWidth = 2.5
  for (const [name, axis, color] of axes) {
    const v = axis.applyMatrix4(inverse)
    const x = origin.x + v.x * 26
    const y = origin.y - v.y * 26
    ctx.strokeStyle = color
    ctx.fillStyle = color
    ctx.beginPath()
    ctx.moveTo(origin.x, origin.y)
    ctx.lineTo(x, y)
    ctx.stroke()
    ctx.fillText(name, x + (v.x >= 0 ? 3 : -11), y + (v.y >= 0 ? -6 : 8))
  }
}

function drawScale(loaded: Loaded, ctx: CanvasRenderingContext2D, width: number, height: number) {
  const camera = loaded.scene.camera as THREE.OrthographicCamera
  const perPixel = (camera.top - camera.bottom) / camera.zoom / height
  const target = perPixel * width * 0.2
  const step = 10 ** Math.floor(Math.log10(target))
  const length = [5, 2, 1].map((m) => m * step).find((l) => l <= target) ?? step
  const pixels = length / perPixel
  const x = width - pixels - 24
  const y = height - 24
  ctx.strokeStyle = '#edf7f6'
  ctx.fillStyle = '#edf7f6'
  ctx.lineWidth = 2
  ctx.beginPath()
  ctx.moveTo(x, y - 5)
  ctx.lineTo(x, y)
  ctx.lineTo(x + pixels, y)
  ctx.lineTo(x + pixels, y - 5)
  ctx.stroke()
  ctx.font = LABEL_FONT
  ctx.fillText(`${fixed(length)} ${unitOf(loaded.model)}`, x, y - 12)
}

function bvhOf(geometry: THREE.BufferGeometry) {
  let bvh = bvhs.get(geometry)
  if (!bvh) {
    bvh = new MeshBVH(geometry)
    bvhs.set(geometry, bvh)
  }
  return bvh
}

function assembled(loaded: Loaded, joints: RenderOptions['joints'], notes: string[]) {
  const { scene, model } = loaded
  scene.setExplode(0)
  scene.setPoses(jointPoses(model.joints ?? [], drives(model, joints, notes)))
  for (const view of scene.views) view.mesh.updateMatrixWorld(true)
}

function boxGap(a: THREE.Box3, b: THREE.Box3) {
  let sum = 0
  for (let axis = 0; axis < 3; axis++) {
    const gap = Math.max(
      0,
      b.min.getComponent(axis) - a.max.getComponent(axis),
      a.min.getComponent(axis) - b.max.getComponent(axis),
    )
    sum += gap * gap
  }
  return Math.sqrt(sum)
}

function worldBox(loaded: Loaded, id: number) {
  return new THREE.Box3().setFromObject(loaded.scene.views[id].mesh)
}

const supportProgress = new WeakMap<Loaded, { settings: string; parent: number[]; next: number }>()

// Whether two parts cross or come within `gap`, stopping at the first point that close instead of finding the closest.
function touching(loaded: Loaded, a: number, b: number, gap: number) {
  const A = loaded.scene.views[a].mesh
  const B = loaded.scene.views[b].mesh
  const toA = new THREE.Matrix4().copy(A.matrixWorld).invert().multiply(B.matrixWorld)
  const bvh = bvhOf(A.geometry)
  if (bvh.intersectsGeometry(B.geometry, toA)) return true
  B.geometry.boundsTree ??= bvhOf(B.geometry)
  // The search runs in A's own coordinates, which CAD exports often scale.
  const local = gap / A.matrixWorld.getMaxScaleOnAxis()
  const t1 = {} as { point?: THREE.Vector3 }
  const t2 = {} as { point?: THREE.Vector3 }
  // Only the early exit: three-mesh-bvh 0.9.16's maxThreshold misses close pairs on rotated parts.
  if (!bvh.closestPointToGeometry(B.geometry, toA, t1 as never, t2 as never, local, Infinity)) return false
  const pa = t1.point!.clone().applyMatrix4(A.matrixWorld)
  const pb = t2.point!.clone().applyMatrix4(B.matrixWorld)
  return pa.distanceTo(pb) <= gap
}

function closest(loaded: Loaded, a: number, b: number) {
  const A = loaded.scene.views[a].mesh
  const B = loaded.scene.views[b].mesh
  const toA = new THREE.Matrix4().copy(A.matrixWorld).invert().multiply(B.matrixWorld)
  const bvh = bvhOf(A.geometry)
  if (bvh.intersectsGeometry(B.geometry, toA)) return { distance: 0, intersects: true, pa: null, pb: null }
  B.geometry.boundsTree ??= bvhOf(B.geometry)
  const t1: { point?: THREE.Vector3; distance?: number } = {}
  const t2: { point?: THREE.Vector3; distance?: number } = {}
  bvh.closestPointToGeometry(B.geometry, toA, t1 as never, t2 as never)
  const pa = t1.point!.clone().applyMatrix4(A.matrixWorld)
  const pb = t2.point!.clone().applyMatrix4(B.matrixWorld)
  return { distance: pa.distanceTo(pb), intersects: false, pa, pb }
}

export function measure(loaded: Loaded, options: { a: Selector; b: Selector; joints?: RenderOptions['joints'] }) {
  const notes: string[] = []
  const { model, index } = loaded
  const unit = unitOf(model)
  const A = select(model, index, options.a)
  const B = select(model, index, options.b)
  if (!A.ids.length || !B.ids.length)
    return `Nothing matched ${!A.ids.length ? `a (${JSON.stringify(options.a)})` : `b (${JSON.stringify(options.b)})`}.`
  assembled(loaded, options.joints, notes)
  const boxA = A.ids.reduce((box, id) => box.union(worldBox(loaded, id)), new THREE.Box3())
  const boxB = B.ids.reduce((box, id) => box.union(worldBox(loaded, id)), new THREE.Box3())
  const lines = [
    ...notes,
    `a: ${A.ids.length} parts, bounding box ${dims(boxA.getSize(new THREE.Vector3()).toArray(), unit)} from (${boxA.min.toArray().map(fixed).join(', ')}) to (${boxA.max.toArray().map(fixed).join(', ')})`,
    `b: ${B.ids.length} parts, bounding box ${dims(boxB.getSize(new THREE.Vector3()).toArray(), unit)} from (${boxB.min.toArray().map(fixed).join(', ')}) to (${boxB.max.toArray().map(fixed).join(', ')})`,
  ]
  const gaps = [0, 1, 2].map((axis) => {
    const lo = Math.max(boxA.min.getComponent(axis), boxB.min.getComponent(axis))
    const hi = Math.min(boxA.max.getComponent(axis), boxB.max.getComponent(axis))
    return hi - lo
  })
  lines.push(
    `Bounding boxes ${gaps.every((g) => g >= 0) ? 'overlap' : 'are apart'}: overlap per axis X ${fixed(gaps[0])}, Y ${fixed(gaps[1])}, Z ${fixed(gaps[2])} ${unit} (negative = gap).`,
  )
  if (boxA.containsBox(boxB)) lines.push("b's bounding box lies entirely inside a's.")
  else if (boxB.containsBox(boxA)) lines.push("a's bounding box lies entirely inside b's.")
  else if (gaps.every((g) => g >= 0)) {
    const out = [0, 1, 2].flatMap((axis) => {
      const n = 'XYZ'[axis]
      const below = boxA.min.getComponent(axis) - boxB.min.getComponent(axis)
      const above = boxB.max.getComponent(axis) - boxA.max.getComponent(axis)
      return [
        below > 0 ? `${fixed(below)} past a's -${n} side` : null,
        above > 0 ? `${fixed(above)} past a's +${n} side` : null,
      ].filter(Boolean)
    })
    if (out.length) lines.push(`b sticks out of a's bounding box: ${out.join(', ')} (${unit}).`)
  }

  const boxes = new Map([...new Set([...A.ids, ...B.ids])].map((id) => [id, worldBox(loaded, id)]))
  const pairs = A.ids
    .flatMap((a) => B.ids.filter((b) => b !== a).map((b) => ({ a, b, gap: boxGap(boxes.get(a)!, boxes.get(b)!) })))
    .sort((p, q) => p.gap - q.gap)
  let best: ReturnType<typeof closest> & { a: number; b: number } = {
    distance: Infinity,
    intersects: false,
    pa: null,
    pb: null,
    a: -1,
    b: -1,
  }
  let touching = 0
  for (const { a, b, gap } of pairs.slice(0, MAX_MEASURE_PAIRS)) {
    if (gap > best.distance) break
    const result = closest(loaded, a, b)
    if (result.intersects) touching++
    if (result.distance < best.distance || (result.intersects && !best.intersects)) best = { ...result, a, b }
  }
  if (pairs.length > MAX_MEASURE_PAIRS)
    lines.push(`Checked the ${MAX_MEASURE_PAIRS} closest of ${pairs.length} part pairs.`)
  if (best.a < 0) return [...lines, 'No pairs to measure.'].join('\n')
  const names = `${best.a} (${label(loaded, best.a)}) and ${best.b} (${label(loaded, best.b)})`
  if (best.intersects)
    lines.push(
      `Closest: surfaces of ${names} touch or cross (distance 0). ${touching} pair(s) touch or cross; run check_interference to see how deep.`,
    )
  else
    lines.push(
      `Closest distance: ${fixed(best.distance)} ${unit}, between ${names}.`,
      `Points: a (${best.pa!.toArray().map(fixed).join(', ')}) → b (${best.pb!.toArray().map(fixed).join(', ')}). Pass them to render_model's annotations to draw the gap.`,
    )
  return lines.join('\n')
}

function inside(bvh: MeshBVH, point: THREE.Vector3) {
  let votes = 0
  for (const dir of [
    new THREE.Vector3(1, 0.137, 0.071),
    new THREE.Vector3(-0.093, 1, 0.21),
    new THREE.Vector3(0.18, -0.11, -1),
  ]) {
    const hits = bvh.raycast(new THREE.Ray(point, dir.normalize()), THREE.DoubleSide)
    if (hits.length % 2 === 1) votes++
  }
  return votes >= 2
}

export function interference(
  loaded: Loaded,
  options: {
    parts?: Selector
    with?: Selector
    tolerance?: number
    joints?: RenderOptions['joints']
    include_hidden?: boolean
    budget_ms?: number
  },
) {
  const started = performance.now()
  const budget = options.budget_ms ?? INTERFERENCE_MS
  const notes: string[] = []
  const { model, index } = loaded
  const unit = unitOf(model)
  const hiddenInFile = new Set(options.include_hidden ? [] : (model.hidden ?? []))
  const set = new Set(
    (options.parts ? select(model, index, options.parts).ids : model.parts.map((_, id) => id)).filter(
      (id) => !hiddenInFile.has(id),
    ),
  )
  const other = options.with ? new Set(select(model, index, options.with).ids) : null
  assembled(loaded, options.joints, notes)
  const tolerance = Math.max(0, options.tolerance ?? 0)
  const boxes = model.parts.map((_, id) => worldBox(loaded, id).expandByScalar(tolerance / 2))

  const candidates: [number, number][] = []
  const pool = other ? [...new Set([...set, ...other])].filter((id) => !hiddenInFile.has(id)) : [...set]
  const duplicates: [number, number][] = []
  const sorted = pool.slice().sort((a, b) => boxes[a].min.x - boxes[b].min.x)
  for (let i = 0; i < sorted.length && candidates.length < MAX_INTERFERENCE_PAIRS; i++) {
    const a = sorted[i]
    for (let j = i + 1; j < sorted.length; j++) {
      const b = sorted[j]
      if (boxes[b].min.x > boxes[a].max.x) break
      if (!boxes[a].intersectsBox(boxes[b])) continue
      if (other && !((set.has(a) && other.has(b)) || (set.has(b) && other.has(a)))) continue
      if (index.groups[a] === index.groups[b] && boxes[a].equals(boxes[b])) duplicates.push([a, b])
      else candidates.push([a, b])
    }
  }

  const crossing: { a: number; b: number; contained?: boolean }[] = []
  const near: { a: number; b: number; distance: number }[] = []
  let checked = 0
  for (const [a, b] of candidates) {
    if (performance.now() - started > budget) break
    checked++
    const A = loaded.scene.views[a].mesh
    const B = loaded.scene.views[b].mesh
    const toA = new THREE.Matrix4().copy(A.matrixWorld).invert().multiply(B.matrixWorld)
    const bvhA = bvhOf(A.geometry)
    B.geometry.boundsTree ??= bvhOf(B.geometry)
    if (bvhA.intersectsGeometry(B.geometry, toA)) {
      crossing.push({ a, b })
      continue
    }
    const pointB = new THREE.Vector3().fromBufferAttribute(B.geometry.attributes.position, 0).applyMatrix4(toA)
    if (loaded.model.parts[a].volume > 0 && inside(bvhA, pointB)) {
      crossing.push({ a, b, contained: true })
      continue
    }
    const toB = new THREE.Matrix4().copy(B.matrixWorld).invert().multiply(A.matrixWorld)
    const pointA = new THREE.Vector3().fromBufferAttribute(A.geometry.attributes.position, 0).applyMatrix4(toB)
    if (loaded.model.parts[b].volume > 0 && inside(bvhOf(B.geometry), pointA)) {
      crossing.push({ a: b, b: a, contained: true })
      continue
    }
    if (tolerance > 0) {
      const result = closest(loaded, a, b)
      if (result.distance <= tolerance) near.push({ a, b, distance: result.distance })
    }
  }

  const scored: ((typeof crossing)[number] & { overlap: number | null })[] = []
  for (const pair of crossing.slice(0, OVERLAP_PAIRS * 4)) {
    if (scored.length && performance.now() - started > budget) break
    scored.push({ ...pair, overlap: overlapVolume(loaded, pair.a, pair.b) })
  }
  const mmPerUnit = { mm: 1, cm: 10, m: 1000, in: 25.4, unknown: 1 }[model.unit] ?? 1
  const floor = (0.5 / mmPerUnit) ** 3
  const smaller = (p: { a: number; b: number }) =>
    Math.min(Math.max(model.parts[p.a].volume, 0), Math.max(model.parts[p.b].volume, 0))
  const collisions = scored.filter((p) => p.overlap !== null && p.overlap > Math.max(floor, 0.01 * smaller(p)))
  const contacts = scored.filter((p) => !collisions.includes(p))

  const name = (id: number) => `${id} ${label(loaded, id)} [${index.categories[id]}]`
  const lines = [...notes]
  lines.push(
    `Checked ${checked} of ${candidates.length} part pairs whose bounding boxes overlap (${pool.length} parts${other ? `, only pairs between the two sets` : ''}) in ${Math.round(performance.now() - started)} ms.`,
  )
  if (checked < candidates.length)
    lines.push(`Stopped early after ${Math.round(budget / 1000)} s; narrow it down with parts/with.`)
  if (candidates.length >= MAX_INTERFERENCE_PAIRS)
    lines.push(`Only the first ${MAX_INTERFERENCE_PAIRS} candidate pairs were considered.`)
  lines.push(
    `Overlap volumes are estimated by sampling ${OVERLAP_SAMPLES} points and only mean something for closed solids.`,
  )
  if (duplicates.length) {
    lines.push(
      '',
      `Identical copies at exactly the same place (${duplicates.length}; usually a part inserted twice by mistake):`,
    )
    for (const [a, b] of duplicates.slice(0, OVERLAP_PAIRS)) lines.push(`- ${name(a)} = ${name(b)}`)
  }
  if (!crossing.length) lines.push('No parts cross or sit inside each other.')
  if (collisions.length) {
    lines.push(
      '',
      `Real overlaps, over 1% of the smaller part or ${fixed(floor)} ${unit}³ (${collisions.length}), largest first:`,
    )
    for (const p of collisions.sort((x, y) => (y.overlap ?? 0) - (x.overlap ?? 0)).slice(0, OVERLAP_PAIRS))
      lines.push(
        `- ${name(p.a)} × ${name(p.b)}: ~${fixed(p.overlap!)} ${unit}³ overlap${p.contained ? ` (${p.b} sits inside ${p.a})` : ''}`,
      )
  }
  if (contacts.length) {
    lines.push(
      '',
      `Touching with little or no overlap (${contacts.length}; usually parts resting on each other or press fits):`,
    )
    for (const p of contacts.slice(0, OVERLAP_PAIRS))
      lines.push(
        `- ${name(p.a)} × ${name(p.b)}${p.overlap === null ? ' (open surface, overlap not measurable)' : p.overlap > 0 ? ` (~${fixed(p.overlap)} ${unit}³)` : ''}`,
      )
  }
  if (crossing.length > scored.length)
    lines.push(`${crossing.length - scored.length} more crossing pairs not measured.`)
  if (near.length) {
    lines.push('', `Within ${fixed(tolerance)} ${unit} but not touching (${near.length}):`)
    for (const p of near.sort((x, y) => x.distance - y.distance).slice(0, OVERLAP_PAIRS))
      lines.push(`- ${name(p.a)} × ${name(p.b)}: ${fixed(p.distance)} ${unit}`)
  }
  return lines.join('\n')
}

function overlapVolume(loaded: Loaded, a: number, b: number) {
  const { model } = loaded
  if (!(model.parts[a].volume > 0) || !(model.parts[b].volume > 0)) return null
  const box = worldBox(loaded, a).intersect(worldBox(loaded, b))
  if (box.isEmpty()) return 0
  const A = loaded.scene.views[a].mesh
  const B = loaded.scene.views[b].mesh
  const invA = new THREE.Matrix4().copy(A.matrixWorld).invert()
  const invB = new THREE.Matrix4().copy(B.matrixWorld).invert()
  const bvhA = bvhOf(A.geometry)
  const bvhB = bvhOf(B.geometry)
  const sizeV = box.getSize(new THREE.Vector3())
  let hits = 0
  const point = new THREE.Vector3()
  let seed = 1
  const random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646
  for (let i = 0; i < OVERLAP_SAMPLES; i++) {
    point.set(box.min.x + random() * sizeV.x, box.min.y + random() * sizeV.y, box.min.z + random() * sizeV.z)
    if (inside(bvhA, point.clone().applyMatrix4(invA)) && inside(bvhB, point.clone().applyMatrix4(invB))) hits++
  }
  return (hits / OVERLAP_SAMPLES) * sizeV.x * sizeV.y * sizeV.z
}

export { VIEWS }

const mmPerUnit = (model: ModelData) => ({ mm: 1, cm: 10, m: 1000, in: 25.4, unknown: 1 })[model.unit] ?? 1

// Groups parts into clusters that touch (within `gap`) and lists every cluster apart from the main one: parts that
// float in the model with nothing holding them.
export function support(
  loaded: Loaded,
  options: { gap?: number; joints?: RenderOptions['joints']; include_hidden?: boolean; budget_ms?: number },
) {
  const started = performance.now()
  const budget = options.budget_ms ?? INTERFERENCE_MS
  const notes: string[] = []
  const { model, index } = loaded
  const unit = unitOf(model)
  assembled(loaded, options.joints, notes)
  const gap = Math.max(0, options.gap ?? 0.5 / mmPerUnit(model))
  const hiddenInFile = new Set(options.include_hidden ? [] : (model.hidden ?? []))
  const ids = model.parts.map((_, id) => id).filter((id) => !hiddenInFile.has(id))
  const boxes = model.parts.map((_, id) => worldBox(loaded, id).expandByScalar(gap / 2))

  // Big models can take longer than one call; progress is kept per model and settings so the next call resumes.
  const settings = JSON.stringify([gap, options.joints ?? null, !!options.include_hidden])
  let progress = supportProgress.get(loaded)
  if (!progress || progress.settings !== settings) {
    progress = { settings, parent: model.parts.map((_, id) => id), next: 0 }
    supportProgress.set(loaded, progress)
  }
  const parent = progress.parent
  const find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x])))
  const join = (a: number, b: number) => {
    parent[find(a)] = find(b)
  }
  const sorted = ids.slice().sort((a, b) => boxes[a].min.x - boxes[b].min.x)
  let timedOut = false
  for (let i = progress.next; i < sorted.length; i++) {
    if (performance.now() - started > budget) {
      progress.next = i
      timedOut = true
      break
    }
    const a = sorted[i]
    for (let j = i + 1; j < sorted.length; j++) {
      const b = sorted[j]
      if (boxes[b].min.x > boxes[a].max.x) break
      if (!boxes[a].intersectsBox(boxes[b]) || find(a) === find(b)) continue
      // Checked per pair too: one big part can meet hundreds of others. Joins are kept, so redoing this part is quick.
      if (performance.now() - started > budget) {
        progress.next = i
        timedOut = true
        break
      }
      if ((index.groups[a] === index.groups[b] && boxes[a].equals(boxes[b])) || touching(loaded, a, b, gap)) join(a, b)
    }
    if (timedOut) break
  }
  if (timedOut)
    return [
      ...notes,
      `Checked contact for ${progress.next} of ${sorted.length} parts before the time limit. Progress is kept: call check_support again with the same settings to continue.`,
    ].join('\n')
  progress.next = sorted.length

  const clusters = new Map<number, number[]>()
  for (const id of ids) clusters.set(find(id), [...(clusters.get(find(id)) ?? []), id])
  const weight = (members: number[]) =>
    members.reduce((sum, id) => {
      const size = worldBox(loaded, id).getSize(new THREE.Vector3())
      return sum + Math.max(model.parts[id].volume, 0) || sum + size.x * size.y * size.z
    }, 0)
  const ranked = [...clusters.values()].sort((a, b) => weight(b) - weight(a))
  const main = ranked[0] ?? []
  const loose = ranked.slice(1)
  const exact = model.parts.map((_, id) => worldBox(loaded, id))
  const mainBox = main.reduce((box, id) => box.union(exact[id]), new THREE.Box3())

  const name = (id: number) => `${id} ${label(loaded, id)} [${index.categories[id]}]`
  const lines = [...notes]
  lines.push(
    `Grouped ${ids.length} parts by contact (touching or within ${fixed(gap)} ${unit}) in ${Math.round(performance.now() - started)} ms: ${clusters.size} group${clusters.size === 1 ? '' : 's'}.`,
  )
  lines.push(
    `Main group: ${main.length} parts, ${dims(mainBox.getSize(new THREE.Vector3()).toArray(), unit)}.`,
    'Contact only means the shapes touch in the model; it does not show that a part is fastened.',
  )
  if (!loose.length) {
    lines.push('Every part touches the rest of the model.')
    return lines.join('\n')
  }
  lines.push('', `Groups that touch nothing in the main group (${loose.length}), biggest first:`)
  for (const members of loose.slice(0, 40)) {
    const box = members.reduce((b, id) => b.union(exact[id]), new THREE.Box3())
    let nearest = Infinity
    let to = -1
    let from = -1
    const candidates = members
      .flatMap((a) => main.map((b) => [a, b, boxGap(exact[a], exact[b])] as const))
      .sort((x, y) => x[2] - y[2])
    let exactly = false
    if (candidates.length) [from, to, nearest] = candidates[0]
    // Exact distances are slow on dense meshes, so only for near misses and while there's time; otherwise the
    // bounding-box gap, which is a lower bound.
    for (const [a, b, boxDistance] of candidates.slice(0, 3)) {
      if (boxDistance > 3 / mmPerUnit(model) || performance.now() - started > budget * 0.7) break
      const d = closest(loaded, a, b).distance
      if (!exactly || d < nearest) [nearest, to, from] = [d, b, a]
      exactly = true
    }
    const listed = members.slice(0, 6).map(name).join('; ')
    lines.push(
      `- ${members.length} part${members.length === 1 ? '' : 's'} (${dims(box.getSize(new THREE.Vector3()).toArray(), unit)}): ${listed}${members.length > 6 ? `; … ${members.length - 6} more` : ''}${to >= 0 ? `. Nearest main-group part: ${name(to)}, ${exactly ? '' : 'at least '}${fixed(nearest)} ${unit} from ${from}${exactly ? '' : ' (bounding boxes)'}` : ''}.`,
    )
  }
  if (loose.length > 40) lines.push(`… ${loose.length - 40} more groups`)
  return lines.join('\n')
}

const PORT =
  /usb|type[-_ ]?c|barrel|dc[-_ ]?(jack|socket|power)|(?<![a-z])(micro[-_ ]?b|mini[-_ ]?b|jack|trrs|trs|xlr|pico|nano|sd[-_ ]?card|tf[-_ ]?card)(?![a-z])|audio|pj-?\d|rj-?45|ethernet|hdmi|micro[-_ ]?sd|xiao|devkit|arduino|pro[-_ ]?micro|teensy|blackpill/i
const PORT_RAYS = 5

// Casts rays sideways out of each connector (and dev board with a USB port) to see whether a cable could reach it.
export function ports(
  loaded: Loaded,
  options: { parts?: Selector; reach?: number; joints?: RenderOptions['joints']; budget_ms?: number },
) {
  const started = performance.now()
  const budget = options.budget_ms ?? INTERFERENCE_MS
  const notes: string[] = []
  const { model, index, scene } = loaded
  const unit = unitOf(model)
  assembled(loaded, options.joints, notes)
  const hiddenInFile = new Set(model.hidden ?? [])
  const visible = model.parts.map((_, id) => id).filter((id) => !hiddenInFile.has(id))

  // A connector is often several bodies under one component (KiCad exports the shell and pins apart), so the
  // bodies under the deepest component whose name looks like a connector are tested together.
  const groups = new Map<object | number, number[]>()
  const titles = new Map<object | number, string>()
  if (options.parts) for (const id of select(model, index, options.parts).ids) groups.set(id, [id])
  else
    for (const id of visible) {
      const node = index.trails[id].findLast((n) => PORT.test(n.name))
      const key = node ?? (PORT.test(model.parts[id].name) ? id : null)
      if (key === null) continue
      groups.set(key, [...(groups.get(key) ?? []), id])
      if (node) titles.set(node, node.name)
    }
  const lines = [...notes]
  if (!groups.size) {
    lines.push(
      'No connectors found by name (USB, Type-C, barrel/DC jack, audio jack, RJ45, HDMI, SD, XLR, or dev boards like Pico, XIAO, ESP32 DevKit). Pass parts to check others.',
    )
    return lines.join('\n')
  }

  const up = model.upAxis === 'z' ? 2 : 1
  const sideways = [0, 1, 2].filter((a) => a !== up)
  const boxes = scene.views.map((_, id) => worldBox(loaded, id))
  const inverses = scene.views.map((view) => new THREE.Matrix4().copy(view.mesh.matrixWorld).invert())
  const reach = options.reach ?? scene.bounds.getSize(new THREE.Vector3()).length() * 2
  // Double-sided, so a ray starting inside a part (a connector pushed into a case wall) still counts as blocked.
  const firstHit = (ray: THREE.Ray, own: Set<number>) => {
    let best: { id: number; distance: number } | null = null
    for (const id of visible) {
      if (own.has(id) || !ray.intersectsBox(boxes[id])) continue
      const mesh = scene.views[id].mesh
      const hit = bvhOf(mesh.geometry).raycastFirst(ray.clone().applyMatrix4(inverses[id]), THREE.DoubleSide)
      if (!hit) continue
      const distance = hit.point.clone().applyMatrix4(mesh.matrixWorld).distanceTo(ray.origin)
      if (distance <= reach && (!best || distance < best.distance)) best = { id, distance }
    }
    return best
  }
  const name = (id: number) => `${id} ${label(loaded, id)}`
  lines.push(
    `Rays cast sideways from ${groups.size} connector${groups.size === 1 ? '' : 's'}, ${PORT_RAYS}×${PORT_RAYS} per side${options.reach ? `, up to ${fixed(reach)} ${unit}` : ''}. A side is open when most rays leave the whole model without hitting anything; a cable needs an open side in front of the plug end (for a dev board, the USB is on one of its short ends). Rays that hit a far wall inside the case count as blocked.`,
    '',
  )
  let checked = 0
  for (const [key, members] of [...groups].slice(0, 30)) {
    if (checked && performance.now() - started > budget) {
      lines.push(`Stopped after ${checked} connectors at the time limit; pass parts to check the rest.`)
      break
    }
    checked++
    const own = new Set(members)
    const box = members.reduce((b, id) => b.union(boxes[id]), new THREE.Box3())
    const size = box.getSize(new THREE.Vector3())
    const sides: string[] = []
    let open = 0
    for (const axis of sideways)
      for (const sign of [-1, 1]) {
        const dir = new THREE.Vector3().setComponent(axis, sign)
        const [u, v] = [0, 1, 2].filter((a) => a !== axis)
        let escaped = 0
        const blockers = new Map<number, number>()
        for (let i = 0; i < PORT_RAYS; i++)
          for (let j = 0; j < PORT_RAYS; j++) {
            const origin = new THREE.Vector3()
            origin.setComponent(axis, sign > 0 ? box.max.getComponent(axis) : box.min.getComponent(axis))
            origin.setComponent(u, box.min.getComponent(u) + ((i + 0.5) / PORT_RAYS) * size.getComponent(u))
            origin.setComponent(v, box.min.getComponent(v) + ((j + 0.5) / PORT_RAYS) * size.getComponent(v))
            const hit = firstHit(new THREE.Ray(origin, dir), own)
            if (!hit) escaped++
            else blockers.set(hit.id, Math.min(blockers.get(hit.id) ?? Infinity, hit.distance))
          }
        const share = escaped / (PORT_RAYS * PORT_RAYS)
        if (share >= 0.6) open++
        const top = [...blockers].sort((a, b) => a[1] - b[1])[0]
        sides.push(
          `${sign > 0 ? '+' : '-'}${'XYZ'[axis]} (${fixed(size.getComponent(u))}×${fixed(size.getComponent(v))} face) ${Math.round(share * 100)}% open${top ? `, nearest blocker ${name(top[0])} at ${fixed(top[1])} ${unit}` : ''}`,
        )
      }
    const title = !titles.has(key)
      ? name(members[0])
      : `${titles.get(key)} (${members.length} bodies: ${members.slice(0, 4).join(', ')}${members.length > 4 ? '…' : ''})`
    lines.push(
      `- ${title}, ${dims(size.toArray(), unit)}: ${open ? `${open} open side${open === 1 ? '' : 's'}` : 'ENCLOSED, no open side'}. ${sides.join('; ')}.`,
    )
  }
  if (groups.size > 30) lines.push(`… ${groups.size - 30} more; pass parts to check them.`)
  return lines.join('\n')
}
