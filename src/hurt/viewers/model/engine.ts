import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js'
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js'
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js'
import { acceleratedRaycast, type MeshBVH, type SerializedBVH } from 'three-mesh-bvh'
import modelWorker from './model.worker.ts?worker&url'
import { WorkerClient } from '../../core/workers'
import {
  DEFAULT_COLOR,
  EDGE_ARC,
  EDGE_CIRCLE,
  type ModelData,
  type ModelPart,
  type ModelSketch,
  type PartLook,
} from './analyze'
import { batchLines, batchSurfaces, place, show, type Slot } from './batch'
import { faceOfTriangle } from './measure'
import { openSearchTree, searchTree } from './search'
import { findShared, patchCaps, returnStage, takeStage, type Stage } from './stage'
import { Tilt, type SpaceView } from '../../spacemouse/view'
import { THEME_EVENT, themeColor } from '../../ui/themeColor'

export interface PartView {
  id: number
  part: ModelPart
  mesh: THREE.Mesh
  lines: THREE.BufferGeometry | null
  edges: THREE.LineSegments | null
  wire: THREE.LineSegments | null
  surface: Slot | null
  outline: Slot | null
  base: THREE.Material
  center: THREE.Vector3
  tool?: boolean
}

export interface Hit {
  view: PartView
  point: THREE.Vector3
  triangle: number
}

export interface Snap {
  type: 'vertex' | 'center' | 'edge' | 'face'
  view: PartView
  point: THREE.Vector3
  chain: number
  face: number
}

export interface SectionState {
  enabled: boolean
  axis: 0 | 1 | 2
  position: number
  flip: boolean
}

export type ViewName = 'front' | 'back' | 'left' | 'right' | 'top' | 'bottom' | 'iso'

type PartGeometry = { geometry: THREE.BufferGeometry; lines: THREE.BufferGeometry | null }
type SharedGeometry = Map<Float32Array, PartGeometry>

interface Label {
  element: HTMLElement
  point: THREE.Vector3
}

const EDGE_COLOR = 0x0a2b26
const SELECT_EMISSIVE = 0x33d6a6
const TOOL_OPACITY = 0.35
const HOVER_EMISSIVE = 0x2a6158
const CAP_COLOR = 0xcf8a94
const SNAP_PX = 12
const DRAG_PX = 5
const QUICK_SEARCH = 50_000
const UNDRAWN_LAYER = 1
const EDGE_ORDER = -1
const GRID_ORDER = -2
const MIN_OPACITY = 0.25
const MAX_METALNESS = 0.45
const MIN_ROUGHNESS = 0.3
const JOINT_COLOR = 0xf1c40f
const JOINT_SIZE = 0.06
const SKETCH_COLOR = 0x6db8f2
const IDENTITY = new THREE.Matrix4()
const REFIT = 0.01

export class ModelScene {
  readonly renderer: THREE.WebGLRenderer
  readonly scene = new THREE.Scene()
  readonly root = new THREE.Group()
  readonly views: PartView[] = []
  readonly bounds = new THREE.Box3()
  camera: THREE.PerspectiveCamera | THREE.OrthographicCamera
  controls: OrbitControls
  upAxis: 'y' | 'z' = 'z'
  hidden = new Set<number>()
  selected = new Set<number>()
  hovered: number | null = null
  xray = false
  wireframe = false
  edgesVisible = true
  onClick: ((hit: Hit | null, event: PointerEvent) => void) | null = null
  onDoubleClick: ((hit: Hit | null) => void) | null = null
  onHover: ((hit: Hit | null, event: PointerEvent) => void) | null = null
  onDragStart: ((hit: Hit, event: PointerEvent) => boolean) | null = null
  onDrag: ((ray: THREE.Ray, event: PointerEvent) => void) | null = null
  onDragEnd: (() => void) | null = null

  readonly #up = new THREE.Vector3(0, 1, 0)
  readonly #tilt = new Tilt(
    this.#up,
    () => this.controls,
    () => this.render(),
  )
  readonly #stage: Stage = takeStage()
  readonly #container: HTMLElement
  readonly #overlay: HTMLElement
  readonly #raycaster = new THREE.Raycaster()
  readonly #perspective: THREE.PerspectiveCamera
  readonly #orthographic: THREE.OrthographicCamera
  readonly #light = new THREE.DirectionalLight(0xffffff, 1.6)
  readonly #clipping: THREE.Plane[] = []
  readonly #plane = new THREE.Plane()
  readonly #capUniform = { value: 0 }
  readonly #capColor = { value: new THREE.Color(CAP_COLOR) }
  readonly #derived = new Map<THREE.Material, Partial<Record<'select' | 'hover' | 'ghost' | 'tool', THREE.Material>>>()
  readonly #materials = new Map<string, THREE.Material>()
  readonly #edgeMaterial: THREE.LineBasicMaterial
  readonly #measureMaterial = new THREE.LineBasicMaterial({ color: 0xf1c40f, depthTest: false, transparent: true })
  readonly #batches: { surfaces: THREE.BatchedMesh[]; outlines: THREE.BatchedMesh | null }[] = []
  readonly #overlayGroup = new THREE.Group()
  readonly #jointGroup = new THREE.Group()
  readonly #jointMaterial = new THREE.MeshBasicMaterial({ color: JOINT_COLOR, depthTest: false, transparent: true })
  #poses = new Map<number, THREE.Matrix4>()
  readonly #sketchMaterial = new LineMaterial({
    color: SKETCH_COLOR,
    linewidth: 2,
    depthTest: false,
    transparent: true,
  })
  #sketch: LineSegments2 | null = null
  #sketchFrame = 0
  readonly #labels: Label[] = []
  readonly #resize: ResizeObserver
  readonly #helper = new WorkerClient(modelWorker, 'wireframe builder')
  #wires: Promise<void> | null = null
  #wireFallback = false
  #indexing: Promise<void> | null = null
  #generation = 0
  #grid: THREE.Object3D | null = null
  #sectionOutline: THREE.LineLoop | null = null
  #snapMarker: THREE.Mesh
  #frame = 0
  #explode = 0
  #section: SectionState | null = null
  #gesture = false
  #moved = false
  readonly #fitted = new THREE.Box3()
  #pointerDown: { x: number; y: number } | null = null
  #dragging: number | null = null
  #dragMoved = false
  #hoverFrame = 0
  #disposed = false

  constructor(container: HTMLElement, overlay: HTMLElement) {
    this.#container = container
    this.#overlay = overlay
    this.renderer = this.#stage.renderer
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    this.#raycaster.layers.enableAll()
    container.appendChild(this.renderer.domElement)

    this.scene.environment = this.#stage.environment.texture
    this.scene.environmentIntensity = 0.55
    this.scene.background = new THREE.Color(themeColor('--color-ground', '#071d1a'))
    this.scene.add(this.root, this.#overlayGroup, this.#jointGroup)

    this.#perspective = new THREE.PerspectiveCamera(35, 1, 0.01, 1000)
    this.#orthographic = new THREE.OrthographicCamera(-1, 1, 1, -1, -1000, 1000)
    this.camera = this.#perspective
    this.camera.add(this.#light)
    this.#light.position.set(0.3, 0.6, 1)
    this.scene.add(this.#perspective, this.#orthographic)

    this.controls = this.#makeControls(this.camera)
    this.#edgeMaterial = new THREE.LineBasicMaterial({
      color: EDGE_COLOR,
      transparent: true,
      opacity: 0.7,
      clippingPlanes: this.#clipping,
    })
    this.#snapMarker = new THREE.Mesh(
      new THREE.SphereGeometry(1, 16, 12),
      new THREE.MeshBasicMaterial({ color: 0xedf7f6, depthTest: false, transparent: true }),
    )
    this.#snapMarker.renderOrder = 10
    this.#snapMarker.visible = false
    this.#overlayGroup.add(this.#snapMarker)

    const canvas = this.renderer.domElement
    canvas.addEventListener('pointerdown', this.#handleDown, { capture: true })
    canvas.addEventListener('pointerup', this.#handleUp)
    canvas.addEventListener('pointermove', this.#handleMove)
    canvas.addEventListener('pointerleave', this.#handleLeave)
    canvas.addEventListener('pointercancel', this.#handleCancel)
    canvas.addEventListener('dblclick', this.#handleDoubleClick)
    window.addEventListener(THEME_EVENT, this.#handleTheme)
    this.#resize = new ResizeObserver(() => this.resize())
    this.#resize.observe(container)
    this.resize()
  }

  load(model: ModelData, materials?: (THREE.Material | null)[], continued = false) {
    this.clear()
    if (!continued) this.upAxis = model.upAxis
    const shared: SharedGeometry = new Map()
    model.parts.forEach((part, id) =>
      this.#addView(
        part,
        id,
        materials?.[id] ? this.#adopt(materials[id]!) : this.#material(part.color, !!part.colors, part.look),
        shared,
      ),
    )
    this.#batch(this.views)
    this.#restyle()
    this.bounds.setFromObject(this.root)
    if (continued) this.#placeViews()
    else {
      this.#moved = false
      this.setUp(model.upAxis)
    }
    if (this.wireframe) this.setWireframe(true)
  }

  arrive(parts: ModelPart[], hidden: Set<number>, upAxis: 'y' | 'z') {
    const first = this.views.length
    const shared: SharedGeometry = new Map()
    if (first === 0) this.bounds.makeEmpty()
    parts.forEach((part, i) => {
      this.#addView(part, first + i, this.#material(part.color, !!part.colors, part.look), shared)
      this.bounds.expandByObject(this.views[first + i].mesh)
    })
    this.hidden = hidden
    this.#placeViews()
    if (first === 0) {
      this.#moved = false
      this.setUp(upAxis)
    } else this.settle()
    this.#wires = this.wireframe ? (this.#wires ?? Promise.resolve()).then(() => this.#buildWires()) : null
    this.#restyle()
  }

  settle() {
    const box = this.#shownBox()
    const slack = REFIT * box.getSize(new THREE.Vector3()).length()
    if (box.min.distanceTo(this.#fitted.min) <= slack && box.max.distanceTo(this.#fitted.max) <= slack) return
    this.#updateGrid()
    if (this.#section?.enabled) this.setSection(this.#section)
    if (this.#moved) this.#syncOrthographic()
    else this.fit()
    this.#fitted.copy(box)
  }

  append(parts: ModelPart[], tools: number[] = []) {
    const first = this.views.length
    const shared: SharedGeometry = new Map()
    parts.forEach((part, i) =>
      this.#addView(part, first + i, this.#material(part.color, !!part.colors, part.look), shared),
    )
    this.#batch(this.views.slice(first))
    for (const i of tools) {
      const view = this.views[first + i]
      view.tool = true
      view.mesh.raycast = () => {}
    }
    this.hidden = new Set([...this.hidden, ...parts.map((_, i) => first + i)])
    if (this.#wires) this.#wires = this.#wires.then(() => this.#buildWires())
    this.setExplode(this.#explode)
    this.#restyle()
    return first
  }

  #addView(part: ModelPart, id: number, base: THREE.Material, shared: SharedGeometry) {
    let geometries = shared.get(part.position)
    if (!geometries) {
      const geometry = partGeometry(part)
      geometries = { geometry, lines: part.edges.points.length > 0 ? edgeGeometry(part, geometry) : null }
      shared.set(part.position, geometries)
    }
    const mesh = new THREE.Mesh(geometries.geometry, base)
    mesh.name = part.name
    mesh.raycast = acceleratedRaycast
    mesh.userData.part = id
    mesh.matrixAutoUpdate = false
    if (part.matrix) mesh.matrix.fromArray(part.matrix)
    mesh.matrixWorldNeedsUpdate = true
    this.root.add(mesh)
    const center = new THREE.Vector3(
      (part.bounds[0] + part.bounds[3]) / 2,
      (part.bounds[1] + part.bounds[4]) / 2,
      (part.bounds[2] + part.bounds[5]) / 2,
    )
    const { lines } = geometries
    this.views.push({ id, part, mesh, lines, edges: null, wire: null, surface: null, outline: null, base, center })
  }

  #batch(views: PartView[]) {
    const surfaces = batchSurfaces(
      views.map((view) => ({
        mesh: view.mesh,
        geometry: view.mesh.geometry,
        assign: (slot) => (view.surface = slot),
      })),
    )
    // Edges take turns with see-through parts by distance, which one batch of them can't.
    const seeThrough = views.some((view) => view.base.transparent)
    const outlines = batchLines(
      views.flatMap((view) =>
        view.lines && !seeThrough
          ? [{ mesh: view.mesh, geometry: view.lines, assign: (slot: Slot) => (view.outline = slot) }]
          : [],
      ),
      this.#edgeMaterial,
    )
    if (outlines) {
      outlines.renderOrder = EDGE_ORDER
      outlines.visible = this.edgesVisible
      this.scene.add(outlines)
    }
    if (surfaces.length) this.scene.add(...surfaces)
    this.#batches.push({ surfaces, outlines })
  }

  // The first hover over a part builds its search tree, which on a big mesh would freeze the page.
  prepareHover() {
    this.#indexing = this.#indexLarge()
  }

  #indexLarge() {
    const generation = this.#generation
    const large = [...new Set(this.views.filter((v) => v.part.triangles > QUICK_SEARCH).map((v) => v.mesh.geometry))]
    if (large.length === 0) return null
    const index = async (geometry: THREE.BufferGeometry) => {
      const tree = await this.#helper.call<SerializedBVH>('search', {
        position: geometry.attributes.position.array,
        index: geometry.index?.array ?? null,
      })
      if (generation === this.#generation) geometry.boundsTree ??= openSearchTree(tree, geometry)
    }
    return Promise.allSettled(large.map(index)).then(() => {
      if (generation === this.#generation) this.#indexing = null
    })
  }

  clear() {
    for (const { surfaces, outlines } of this.#batches.splice(0))
      for (const batch of [...surfaces, outlines]) batch?.removeFromParent().dispose()
    for (const view of this.views) {
      view.mesh.geometry.dispose()
      view.edges?.geometry.dispose()
      view.wire?.geometry.dispose()
      const tree = view.mesh.geometry.boundsTree as MeshBVH | undefined
      if (tree) view.mesh.geometry.boundsTree = undefined
    }
    this.root.clear()
    this.views.length = 0
    this.#wires = null
    this.#indexing = null
    this.#generation++
    this.hidden = new Set()
    this.selected = new Set()
    this.hovered = null
    this.#poses = new Map()
    this.setJoint(null)
    this.setSketch(null)
    this.setMeasurements([])
  }

  dispose() {
    this.#disposed = true
    cancelAnimationFrame(this.#frame)
    cancelAnimationFrame(this.#hoverFrame)
    this.#resize.disconnect()
    window.removeEventListener(THEME_EVENT, this.#handleTheme)
    this.#helper.restart()
    this.clear()
    findShared(this.#stage, this.#allMaterials())
    this.#updateSectionOutline(null)
    for (const material of this.#allMaterials()) {
      for (const value of Object.values(material)) if (value instanceof THREE.Texture) value.dispose()
      material.dispose()
    }
    this.#snapMarker.geometry.dispose()
    ;(this.#snapMarker.material as THREE.Material).dispose()
    this.#edgeMaterial.dispose()
    this.#measureMaterial.dispose()
    this.#jointMaterial.dispose()
    this.#sketchMaterial.dispose()
    ;(this.#grid as THREE.GridHelper | null)?.dispose()
    this.#tilt.dispose()
    this.controls.dispose()
    const canvas = this.renderer.domElement
    canvas.removeEventListener('pointerdown', this.#handleDown, { capture: true })
    canvas.removeEventListener('pointerup', this.#handleUp)
    canvas.removeEventListener('pointermove', this.#handleMove)
    canvas.removeEventListener('pointerleave', this.#handleLeave)
    canvas.removeEventListener('pointercancel', this.#handleCancel)
    canvas.removeEventListener('dblclick', this.#handleDoubleClick)
    returnStage(this.#stage)
  }

  #handleTheme = () => {
    ;(this.scene.background as THREE.Color).set(themeColor('--color-ground', '#071d1a'))
    this.#updateGrid()
    this.render()
  }

  render = () => {
    if (this.#frame || this.#disposed) return
    this.#frame = requestAnimationFrame(() => {
      this.#frame = 0
      this.renderer.render(this.scene, this.camera)
      this.#placeLabels()
    })
  }

  resize() {
    const { clientWidth: width, clientHeight: height } = this.#container
    if (width === 0 || height === 0) return
    this.renderer.setSize(width, height, false)
    this.renderer.domElement.style.width = '100%'
    this.renderer.domElement.style.height = '100%'
    this.#perspective.aspect = width / height
    this.#perspective.updateProjectionMatrix()
    this.#syncOrthographic()
    this.render()
  }

  get modelSize() {
    return Math.max(this.bounds.getSize(new THREE.Vector3()).length(), 1e-6)
  }

  #shownBox(ids?: number[]) {
    const box = new THREE.Box3()
    for (const view of this.views) {
      if (this.hidden.has(view.id) || (ids && !ids.includes(view.id))) continue
      box.expandByObject(view.mesh)
    }
    return box.isEmpty() ? box.copy(this.bounds) : box
  }

  fit(ids?: number[]) {
    const box = this.#shownBox(ids)
    if (box.isEmpty()) return
    this.#moved = ids !== undefined
    if (!ids) this.#fitted.copy(box)
    const center = box.getCenter(new THREE.Vector3())
    const radius = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 1e-6)
    const direction = this.camera.position.clone().sub(this.controls.target).normalize()
    if (direction.lengthSq() < 0.5) direction.copy(this.#viewDirection('iso'))
    const distance = radius / Math.sin(THREE.MathUtils.degToRad(this.#perspective.fov / 2))
    this.#place(center, direction, distance, radius)
  }

  setView(view: ViewName) {
    const center = this.controls.target.clone()
    const distance = Math.max(this.camera.position.distanceTo(center), this.modelSize)
    this.#place(center, this.#viewDirection(view), distance, this.modelSize / 2)
    this.fit()
  }

  setUp(axis: 'y' | 'z') {
    this.upAxis = axis
    this.#up.set(0, axis === 'z' ? 0 : 1, axis === 'z' ? 1 : 0)
    this.#tilt.reset()
    this.controls.dispose()
    this.controls = this.#makeControls(this.camera, this.controls.target)
    this.#updateGrid()
    this.setView('iso')
  }

  setOrthographic(orthographic: boolean) {
    const next = orthographic ? this.#orthographic : this.#perspective
    if (next === this.camera) return
    next.position.copy(this.camera.position)
    next.quaternion.copy(this.camera.quaternion)
    next.up.copy(this.camera.up)
    const target = this.controls.target.clone()
    this.camera.remove(this.#light)
    this.camera = next
    this.camera.add(this.#light)
    this.controls.dispose()
    this.controls = this.#makeControls(next, target)
    this.#syncOrthographic()
    this.render()
  }

  spaceView(): SpaceView {
    const scene = this
    return {
      element: this.#container,
      up: this.#up,
      bounds: this.bounds,
      get camera() {
        return scene.camera
      },
      get target() {
        return scene.controls.target
      },
      hit: (ray) => {
        this.#raycaster.ray.copy(ray)
        return this.#firstHit()?.point ?? null
      },
      moved: () => {
        this.#moved = true
        this.#tilt.hold()
        this.render()
      },
      fit: () => this.fit(this.selected.size ? [...this.selected] : undefined),
    }
  }

  setHidden(hidden: Set<number>) {
    this.hidden = hidden
    this.#restyle()
  }

  setSelected(selected: Set<number>) {
    this.selected = selected
    this.#restyle()
  }

  setHovered(id: number | null) {
    if (this.hovered === id) return
    this.hovered = id
    this.#restyle()
  }

  setXray(on: boolean) {
    this.xray = on
    this.#restyle()
  }

  setWireframe(on: boolean) {
    this.wireframe = on
    if (on && !this.#wireFallback) this.#wires ??= this.#buildWires()
    this.#applyWireframe()
  }

  setEdges(on: boolean) {
    this.edgesVisible = on
    for (const { outlines } of this.#batches) if (outlines) outlines.visible = on
    for (const view of this.views) {
      show(view.outline, !this.hidden.has(view.id))
      if (view.edges) view.edges.visible = on
    }
    this.render()
  }

  setGrid(on: boolean) {
    if (this.#grid) this.#grid.visible = on
    this.render()
  }

  setExplode(amount: number) {
    const changed = amount !== this.#explode
    this.#explode = amount
    this.#placeViews()
    if (changed) this.fit()
    else this.render()
  }

  setPoses(poses: Map<number, THREE.Matrix4>) {
    this.#poses = poses
    this.#placeViews()
    this.render()
  }

  setJoint(joint: { origin: number[]; axis: number[] | null; slide?: number[] | null } | null, pose?: THREE.Matrix4) {
    for (const child of [...this.#jointGroup.children]) {
      this.#jointGroup.remove(child)
      child.traverse((object) => {
        const { geometry, material } = object as Partial<THREE.Mesh>
        geometry?.dispose()
        if (material !== this.#jointMaterial) (material as THREE.Material | undefined)?.dispose()
      })
    }
    if (joint) {
      const size = this.modelSize * JOINT_SIZE
      const origin = new THREE.Vector3().fromArray(joint.origin)
      const ball = new THREE.Mesh(new THREE.SphereGeometry(size * 0.12, 16, 12), this.#jointMaterial)
      ball.position.copy(origin)
      this.#jointGroup.add(ball)
      for (const direction of [joint.axis, joint.slide]) {
        if (!direction) continue
        const axis = new THREE.Vector3().fromArray(direction).normalize()
        const arrow = new THREE.ArrowHelper(axis, origin, size * 1.6, JOINT_COLOR, size * 0.35, size * 0.18)
        arrow.traverse((object) => {
          const material = (object as THREE.Mesh).material as THREE.Material | undefined
          if (material) material.depthTest = false
          object.renderOrder = 10
        })
        this.#jointGroup.add(arrow)
      }
      ball.renderOrder = 10
    }
    this.#jointGroup.matrixAutoUpdate = false
    this.#jointGroup.matrix.copy(pose ?? IDENTITY)
    this.#jointGroup.matrixWorldNeedsUpdate = true
    this.render()
  }

  #placeViews() {
    const center = this.bounds.getCenter(new THREE.Vector3())
    const offset = new THREE.Vector3()
    for (const view of this.views) {
      const { mesh, part } = view
      offset
        .copy(view.center)
        .sub(center)
        .multiplyScalar(this.#explode * 1.5)
      mesh.matrix.makeTranslation(offset)
      const pose = this.#poses.get(view.id)
      if (pose) mesh.matrix.multiply(pose)
      if (part.matrix) mesh.matrix.multiply(new THREE.Matrix4().fromArray(part.matrix))
      mesh.updateMatrixWorld(true)
      place(view.surface, mesh.matrix)
      place(view.outline, mesh.matrix)
    }
  }

  get explode() {
    return this.#explode
  }

  setSketch(sketch: ModelSketch | null, duration = 0) {
    cancelAnimationFrame(this.#sketchFrame)
    if (this.#sketch) {
      this.scene.remove(this.#sketch)
      this.#sketch.geometry.dispose()
      this.#sketch = null
    }
    if (sketch?.segments.length) {
      const geometry = new LineSegmentsGeometry().setPositions(sketch.segments)
      const lines = new LineSegments2(geometry, this.#sketchMaterial)
      lines.renderOrder = 9
      lines.raycast = () => {}
      this.#sketch = lines
      this.scene.add(lines)
      if (duration > 0) {
        const start = performance.now()
        const draw = () => {
          const drawn = Math.min(1, (performance.now() - start) / duration)
          geometry.instanceCount = sketch.ends[Math.ceil(drawn * sketch.ends.length) - 1] ?? 0
          this.render()
          if (drawn < 1) this.#sketchFrame = requestAnimationFrame(draw)
        }
        draw()
      }
    }
    this.render()
  }

  setSection(section: SectionState) {
    const wasOn = this.#clipping.length > 0
    this.#section = section
    if (section.enabled) {
      const min = this.bounds.min.getComponent(section.axis)
      const max = this.bounds.max.getComponent(section.axis)
      const normal = new THREE.Vector3().setComponent(section.axis, section.flip ? 1 : -1)
      const at = min + (max - min) * section.position
      this.#plane.set(normal, section.flip ? -at : at)
      if (!wasOn) this.#clipping.push(this.#plane)
    } else {
      this.#clipping.length = 0
    }
    this.#capUniform.value = section.enabled ? 1 : 0
    if (wasOn !== section.enabled) for (const material of this.#allMaterials()) material.needsUpdate = true
    this.#edgeMaterial.needsUpdate = true
    this.#updateSectionOutline(section)
    this.render()
  }

  ray(clientX: number, clientY: number) {
    const rect = this.renderer.domElement.getBoundingClientRect()
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    )
    this.#raycaster.setFromCamera(ndc, this.camera)
    return this.#raycaster.ray.clone()
  }

  setCursor(cursor: string) {
    this.renderer.domElement.style.cursor = cursor
  }

  pick(clientX: number, clientY: number): Hit | null {
    this.ray(clientX, clientY)
    return this.#firstHit()
  }

  #firstHit(): Hit | null {
    const clipped = this.#clipping.length > 0
    ;(this.#raycaster as THREE.Raycaster & { firstHitOnly?: boolean }).firstHitOnly = !clipped
    let best: Hit | null = null
    let bestDistance = Infinity
    for (const { view, distance } of this.#underRay(this.#raycaster.ray)) {
      if (distance > bestDistance + this.modelSize * 1e-5) break
      view.mesh.geometry.boundsTree ??= searchTree(view.mesh.geometry)
      for (const hit of this.#raycaster.intersectObject(view.mesh, false)) {
        if (clipped && this.#plane.distanceToPoint(hit.point) < 0) continue
        if (hit.distance < bestDistance || (hit.distance === bestDistance && view.id < best!.view.id)) {
          bestDistance = hit.distance
          best = { view, point: hit.point.clone(), triangle: hit.faceIndex ?? -1 }
        }
        break
      }
    }
    return best
  }

  // Nearest box first, so that the parts behind the first hit never need their search tree built.
  #underRay(ray: THREE.Ray) {
    const sphere = new THREE.Sphere()
    const inverse = new THREE.Matrix4()
    const local = new THREE.Ray()
    const entry = new THREE.Vector3()
    const found: { view: PartView; distance: number }[] = []
    for (const view of this.views) {
      if (this.hidden.has(view.id)) continue
      const { geometry, matrixWorld } = view.mesh
      if (!ray.intersectsSphere(sphere.copy(geometry.boundingSphere!).applyMatrix4(matrixWorld))) continue
      local.copy(ray).applyMatrix4(inverse.copy(matrixWorld).invert())
      const box = geometry.boundingBox!
      if (box.containsPoint(local.origin)) found.push({ view, distance: 0 })
      else if (local.intersectBox(box, entry))
        found.push({ view, distance: entry.applyMatrix4(matrixWorld).distanceTo(ray.origin) })
    }
    return found.sort((a, b) => a.distance - b.distance)
  }

  snap(hit: Hit, clientX: number, clientY: number): Snap {
    const rect = this.renderer.domElement.getBoundingClientRect()
    const cursor = new THREE.Vector2(clientX - rect.left, clientY - rect.top)
    const { part, mesh } = hit.view
    const matrix = mesh.matrixWorld
    const world = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z).applyMatrix4(matrix)
    const screen = (x: number, y: number, z: number) => {
      const p = world(x, y, z).project(this.camera)
      return new THREE.Vector2(((p.x + 1) / 2) * rect.width, ((1 - p.y) / 2) * rect.height)
    }
    const face = faceOfTriangle(part, hit.triangle)
    let best: Snap = { type: 'face', view: hit.view, point: hit.point, chain: -1, face }
    let bestDistance = SNAP_PX

    const { corners, circles, kinds, points, offsets } = part.edges
    for (let i = 0; i < corners.length; i += 3) {
      const d = screen(corners[i], corners[i + 1], corners[i + 2]).distanceTo(cursor)
      if (d < bestDistance) {
        bestDistance = d
        best = {
          type: 'vertex',
          view: hit.view,
          point: world(corners[i], corners[i + 1], corners[i + 2]),
          chain: -1,
          face,
        }
      }
    }
    for (let c = 0; c < kinds.length; c++) {
      if (kinds[c] !== EDGE_CIRCLE && kinds[c] !== EDGE_ARC) continue
      const d = screen(circles[c * 7], circles[c * 7 + 1], circles[c * 7 + 2]).distanceTo(cursor)
      if (d < bestDistance) {
        bestDistance = d
        best = {
          type: 'center',
          view: hit.view,
          point: world(circles[c * 7], circles[c * 7 + 1], circles[c * 7 + 2]),
          chain: c,
          face,
        }
      }
    }
    if (best.type !== 'face') return best

    const worldPerPixel = this.#worldPerPixel(hit.point, rect.height)
    const reach = (worldPerPixel * SNAP_PX) / matrix.getMaxScaleOnAxis()
    const local = hit.point.clone().applyMatrix4(matrix.clone().invert())
    const a = new THREE.Vector3()
    const b = new THREE.Vector3()
    const closest = new THREE.Vector3()
    const segment = new THREE.Line3()
    let edgeDistance = reach
    for (let c = 0; c < kinds.length; c++) {
      for (let i = offsets[c]; i < offsets[c + 1] - 1; i++) {
        a.fromArray(points, i * 3)
        b.fromArray(points, i * 3 + 3)
        segment.set(a, b).closestPointToPoint(local, true, closest)
        const d = closest.distanceTo(local)
        if (d < edgeDistance) {
          edgeDistance = d
          best = { type: 'edge', view: hit.view, point: closest.clone().applyMatrix4(matrix), chain: c, face }
        }
      }
    }
    return best
  }

  showSnap(snap: Snap | null) {
    if (!snap) {
      if (this.#snapMarker.visible) {
        this.#snapMarker.visible = false
        this.render()
      }
      return
    }
    const rect = this.renderer.domElement.getBoundingClientRect()
    this.#snapMarker.visible = true
    this.#snapMarker.position.copy(snap.point)
    this.#snapMarker.scale.setScalar(this.#worldPerPixel(snap.point, rect.height) * (snap.type === 'face' ? 3 : 5))
    ;(this.#snapMarker.material as THREE.MeshBasicMaterial).color.set(
      snap.type === 'face' ? 0x949e9d : snap.type === 'edge' ? 0xf1c40f : 0x33d6a6,
    )
    this.render()
  }

  setMeasurements(items: { anchors: THREE.Vector3[]; label: string; path?: THREE.Vector3[] }[]) {
    for (const child of [...this.#overlayGroup.children]) {
      if (child === this.#snapMarker) continue
      this.#overlayGroup.remove(child)
      ;(child as THREE.Line).geometry?.dispose()
    }
    for (const label of this.#labels) label.element.remove()
    this.#labels.length = 0
    for (const item of items) {
      const path = item.path ?? item.anchors
      if (path.length > 1) {
        const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(path), this.#measureMaterial)
        line.renderOrder = 9
        this.#overlayGroup.add(line)
      }
      const element = document.createElement('div')
      element.className = 'hurt-measure__label'
      element.textContent = item.label
      this.#overlay.appendChild(element)
      const point =
        item.anchors.length > 1 ? item.anchors[0].clone().add(item.anchors[1]).multiplyScalar(0.5) : item.anchors[0]
      this.#labels.push({ element, point })
    }
    this.render()
  }

  #makeControls(camera: THREE.Camera, target?: THREE.Vector3) {
    const tilted = camera.up.clone()
    camera.up.copy(this.#up)
    const controls = new OrbitControls(camera, this.renderer.domElement)
    camera.up.copy(tilted)
    controls.enableDamping = false
    controls.zoomToCursor = true
    controls.screenSpacePanning = true
    if (target) controls.target.copy(target)
    controls.addEventListener('start', () => (this.#gesture = true))
    controls.addEventListener('end', () => (this.#gesture = false))
    controls.addEventListener('change', () => {
      if (this.#gesture) this.#moved = true
      this.#tilt.follow()
      this.render()
    })
    controls.update()
    return controls
  }

  #place(center: THREE.Vector3, direction: THREE.Vector3, distance: number, radius: number) {
    this.#tilt.reset()
    this.controls.target.copy(center)
    for (const camera of [this.#perspective, this.#orthographic]) {
      camera.up.copy(this.#up)
      camera.position.copy(center).addScaledVector(direction, distance)
      camera.near = Math.max(distance / 1000, 1e-4)
      camera.far = distance + radius * 50
      camera.lookAt(center)
      camera.updateProjectionMatrix()
    }
    this.#orthographic.zoom = 1
    this.#syncOrthographic(radius)
    this.controls.update()
    this.render()
  }

  #syncOrthographic(radius?: number) {
    const camera = this.#orthographic
    const aspect = this.#perspective.aspect || 1
    const half = radius ?? (camera.top - camera.bottom) / 2
    camera.left = -half * aspect
    camera.right = half * aspect
    camera.top = half
    camera.bottom = -half
    camera.near = -this.modelSize * 50
    camera.far = this.modelSize * 50
    camera.updateProjectionMatrix()
  }

  #viewDirection(view: ViewName) {
    const z = this.upAxis === 'z'
    const v = (x: number, y: number, depth: number) =>
      z ? new THREE.Vector3(x, -depth, y) : new THREE.Vector3(x, y, depth)
    const directions: Record<ViewName, THREE.Vector3> = {
      front: v(0, 0, 1),
      back: v(0, 0, -1),
      left: v(-1, 0, 0),
      right: v(1, 0, 0),
      top: v(0, 1, 0.0001),
      bottom: v(0, -1, 0.0001),
      iso: v(1, 0.8, 1),
    }
    return directions[view].normalize()
  }

  #worldPerPixel(point: THREE.Vector3, height: number) {
    if (this.camera instanceof THREE.OrthographicCamera)
      return (this.camera.top - this.camera.bottom) / this.camera.zoom / height
    const distance = this.camera.position.distanceTo(point)
    return (2 * distance * Math.tan(THREE.MathUtils.degToRad(this.#perspective.fov / 2))) / height
  }

  #material(color: number | null, vertexColors: boolean, look?: PartLook | null) {
    const opacity = Math.max(MIN_OPACITY, Math.min(1, look?.opacity ?? 1))
    const metalness = Math.min(MAX_METALNESS, look?.metalness ?? 0.05)
    const roughness = Math.max(MIN_ROUGHNESS, look?.roughness ?? 0.62)
    const key = `${vertexColors ? 'v' : (color ?? 'd')}|${opacity}|${metalness}|${roughness}`
    let material = this.#materials.get(key)
    if (!material) {
      material = this.#patch(
        new THREE.MeshStandardMaterial({
          color: vertexColors ? 0xffffff : (color ?? DEFAULT_COLOR),
          vertexColors,
          metalness,
          roughness,
          transparent: opacity < 1,
          opacity,
          depthWrite: opacity === 1,
          side: THREE.DoubleSide,
          polygonOffset: true,
          polygonOffsetFactor: 1,
          polygonOffsetUnits: 1,
          clippingPlanes: this.#clipping,
        }),
      )
      this.#materials.set(key, material)
    }
    return material
  }

  #adopt(material: THREE.Material) {
    const adopted = material.clone()
    adopted.side = THREE.DoubleSide
    adopted.clippingPlanes = this.#clipping
    adopted.polygonOffset = true
    adopted.polygonOffsetFactor = 1
    adopted.polygonOffsetUnits = 1
    this.#materials.set(adopted.uuid, adopted)
    return this.#patch(adopted)
  }

  #patch(material: THREE.Material) {
    return patchCaps(material, this.#capUniform, this.#capColor)
  }

  #derivedMaterial(base: THREE.Material, kind: 'select' | 'hover' | 'ghost' | 'tool') {
    let set = this.#derived.get(base)
    if (!set) this.#derived.set(base, (set = {}))
    if (!set[kind]) {
      const material = kind === 'ghost' || kind === 'tool' ? base.clone() : this.#patch(base.clone())
      material.clippingPlanes = this.#clipping
      if (kind === 'ghost' || kind === 'tool') {
        material.transparent = true
        material.opacity = kind === 'tool' ? TOOL_OPACITY : 0.12
        if (kind === 'tool') material.polygonOffsetFactor = material.polygonOffsetUnits = -1
        material.depthWrite = false
        material.forceSinglePass = true
      } else if ('emissive' in material) {
        ;(material as THREE.MeshStandardMaterial).emissive.set(kind === 'select' ? SELECT_EMISSIVE : HOVER_EMISSIVE)
        ;(material as THREE.MeshStandardMaterial).emissiveIntensity = kind === 'select' ? 0.45 : 0.6
      }
      showWireframe(material, kind === 'ghost' ? this.wireframe : this.wireframe && this.#wireFallback)
      set[kind] = material
    }
    return set[kind]!
  }

  *#allMaterials() {
    yield* this.#materials.values()
    for (const set of this.#derived.values()) for (const material of Object.values(set)) if (material) yield material
  }

  #restyle() {
    for (const view of this.views) {
      const hidden = this.hidden.has(view.id)
      view.mesh.visible = !hidden
      if (hidden) {
        show(view.surface, false)
        show(view.outline, false)
        continue
      }
      const selected = this.selected.has(view.id)
      const kind = view.tool
        ? 'tool'
        : selected
          ? 'select'
          : this.hovered === view.id
            ? 'hover'
            : this.xray
              ? 'ghost'
              : null
      view.mesh.material = kind ? this.#derivedMaterial(view.base, kind) : view.base
      view.mesh.renderOrder = kind === 'ghost' || kind === 'tool' ? 1 : 0
      const wire = this.wireframe && !!view.wire && kind !== 'ghost'
      const batched = !kind && !this.wireframe && view.surface?.batch.material === view.base
      show(view.surface, batched)
      view.mesh.layers.set(wire || batched ? UNDRAWN_LAYER : 0)
      if (view.wire) {
        view.wire.visible = wire
        view.wire.material = view.mesh.material
        view.wire.renderOrder = view.mesh.renderOrder
      }
      show(view.outline, kind !== 'ghost')
      if (view.lines && !view.outline && !view.edges) view.mesh.add((view.edges = this.#edgeLines(view.lines)))
      if (view.edges) view.edges.visible = this.edgesVisible && kind !== 'ghost'
    }
    this.render()
  }

  async #buildWires() {
    const generation = this.#generation
    const views = this.views.filter((view) => !view.wire)
    const geometries = [...new Set(views.map((view) => view.mesh.geometry))]
    try {
      const indices = await this.#helper.call<(Uint16Array | Uint32Array)[]>('wire', {
        indices: geometries.map((geometry) => geometry.index?.array ?? null),
        counts: geometries.map((geometry) => geometry.attributes.position.count),
      })
      if (generation !== this.#generation) return
      const lines = new Map(geometries.map((geometry, i) => [geometry, wireGeometry(geometry, indices[i])]))
      for (const view of views) {
        const wire = new THREE.LineSegments(lines.get(view.mesh.geometry), view.mesh.material)
        wire.raycast = () => {}
        wire.renderOrder = view.mesh.renderOrder
        view.mesh.add(wire)
        view.wire = wire
      }
    } catch {
      if (generation !== this.#generation) return
      this.#wireFallback = true
    }
    this.#applyWireframe()
  }

  #applyWireframe() {
    const fallback = this.wireframe && this.#wireFallback
    for (const material of this.#materials.values()) showWireframe(material, fallback)
    for (const set of this.#derived.values()) {
      showWireframe(set.select, fallback)
      showWireframe(set.hover, fallback)
      showWireframe(set.ghost, this.wireframe)
    }
    this.#restyle()
  }

  #edgeLines(geometry: THREE.BufferGeometry) {
    const lines = new THREE.LineSegments(geometry, this.#edgeMaterial)
    lines.raycast = () => {}
    return lines
  }

  #updateGrid() {
    const visible = this.#grid?.visible ?? true
    if (this.#grid) {
      this.scene.remove(this.#grid)
      ;(this.#grid as THREE.GridHelper).dispose()
    }
    if (this.bounds.isEmpty()) return
    const size = this.bounds.getSize(new THREE.Vector3())
    const span = Math.max(size.x, this.upAxis === 'z' ? size.y : size.z) * 1.6
    const step = niceStep(span / 20)
    const divisions = Math.max(2, Math.ceil(span / step))
    const grid = new THREE.GridHelper(
      divisions * step,
      divisions,
      themeColor('--color-mat-line', '#1e5c52'),
      themeColor('--color-mid', '#135349'),
    )
    const center = this.bounds.getCenter(new THREE.Vector3())
    if (this.upAxis === 'z') {
      grid.rotation.x = Math.PI / 2
      grid.position.set(center.x, center.y, this.bounds.min.z)
    } else {
      grid.position.set(center.x, this.bounds.min.y, center.z)
    }
    ;(grid.material as THREE.Material).transparent = true
    ;(grid.material as THREE.Material).opacity = 0.6
    grid.renderOrder = GRID_ORDER
    grid.raycast = () => {}
    grid.visible = visible
    this.#grid = grid
    this.scene.add(grid)
  }

  #updateSectionOutline(section: SectionState | null) {
    if (this.#sectionOutline) {
      this.#overlayGroup.remove(this.#sectionOutline)
      this.#sectionOutline.geometry.dispose()
      ;(this.#sectionOutline.material as THREE.Material).dispose()
      this.#sectionOutline = null
    }
    if (!section?.enabled || this.bounds.isEmpty()) return
    const { min, max } = this.bounds
    const at =
      min.getComponent(section.axis) +
      (max.getComponent(section.axis) - min.getComponent(section.axis)) * section.position
    const others = [0, 1, 2].filter((a) => a !== section.axis)
    const corner = (u: number, v: number) => {
      const p = new THREE.Vector3()
      p.setComponent(section.axis, at)
      p.setComponent(others[0], u ? max.getComponent(others[0]) : min.getComponent(others[0]))
      p.setComponent(others[1], v ? max.getComponent(others[1]) : min.getComponent(others[1]))
      return p
    }
    const outline = new THREE.LineLoop(
      new THREE.BufferGeometry().setFromPoints([corner(0, 0), corner(1, 0), corner(1, 1), corner(0, 1)]),
      new THREE.LineBasicMaterial({ color: CAP_COLOR, transparent: true, opacity: 0.8 }),
    )
    this.#sectionOutline = outline
    this.#overlayGroup.add(outline)
  }

  #placeLabels() {
    if (this.#labels.length === 0) return
    const rect = this.renderer.domElement.getBoundingClientRect()
    for (const label of this.#labels) {
      const p = label.point.clone().project(this.camera)
      const visible = p.z < 1 && Math.abs(p.x) <= 1.1 && Math.abs(p.y) <= 1.1
      label.element.style.display = visible ? '' : 'none'
      label.element.style.transform = `translate(${((p.x + 1) / 2) * rect.width}px, ${((1 - p.y) / 2) * rect.height}px) translate(-50%, -140%)`
    }
  }

  #handleDown = (event: PointerEvent) => {
    this.#pointerDown = { x: event.clientX, y: event.clientY }
    if (event.button !== 0 || !this.onDragStart) return
    const hit = this.pick(event.clientX, event.clientY)
    if (!hit || !this.onDragStart(hit, event)) return
    this.#dragging = event.pointerId
    this.#dragMoved = false
    this.controls.enabled = false
    this.renderer.domElement.setPointerCapture(event.pointerId)
    event.stopImmediatePropagation()
  }

  #endDrag() {
    if (this.#dragging === null) return false
    const canvas = this.renderer.domElement
    if (canvas.hasPointerCapture(this.#dragging)) canvas.releasePointerCapture(this.#dragging)
    this.#dragging = null
    this.controls.enabled = true
    this.onDragEnd?.()
    return this.#dragMoved
  }

  #handleCancel = () => {
    this.#pointerDown = null
    this.#endDrag()
  }

  #handleUp = (event: PointerEvent) => {
    const down = this.#pointerDown
    this.#pointerDown = null
    if (this.#endDrag()) return
    if (!down || event.button !== 0 || Math.hypot(event.clientX - down.x, event.clientY - down.y) > 4) return
    this.onClick?.(this.pick(event.clientX, event.clientY), event)
  }

  #handleMove = (event: PointerEvent) => {
    if (this.#dragging === event.pointerId) {
      const down = this.#pointerDown
      if (!this.#dragMoved && down && Math.hypot(event.clientX - down.x, event.clientY - down.y) < DRAG_PX) return
      this.#dragMoved = true
      return this.onDrag?.(this.ray(event.clientX, event.clientY), event)
    }
    if (event.buttons !== 0 || !this.onHover) return
    cancelAnimationFrame(this.#hoverFrame)
    this.#hoverFrame = requestAnimationFrame(() => this.#hover(event))
  }

  #hover(event: PointerEvent) {
    if (!this.#indexing) return this.onHover?.(this.pick(event.clientX, event.clientY), event)
    const waiting = this.#hoverFrame
    void this.#indexing.then(() => {
      if (waiting === this.#hoverFrame && !this.#disposed) this.#hover(event)
    })
  }

  #handleLeave = (event: PointerEvent) => {
    cancelAnimationFrame(this.#hoverFrame)
    this.#hoverFrame = 0
    this.onHover?.(null, event)
  }

  #handleDoubleClick = (event: MouseEvent) => {
    this.onDoubleClick?.(this.pick(event.clientX, event.clientY))
  }
}

function partGeometry(part: ModelPart) {
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(part.position, 3))
  if (part.index) geometry.setIndex(new THREE.BufferAttribute(part.index, 1))
  if (part.normal) geometry.setAttribute('normal', new THREE.BufferAttribute(part.normal, 3))
  else geometry.computeVertexNormals()
  if (part.colors) geometry.setAttribute('color', new THREE.BufferAttribute(part.colors, 3, true))
  if (part.uv) geometry.setAttribute('uv', new THREE.BufferAttribute(part.uv, 2))
  if (part.matrix) geometry.computeBoundingBox()
  else geometry.boundingBox = new THREE.Box3().setFromArray(part.bounds)
  geometry.boundingSphere = sphereIn(geometry.boundingBox!, part.position)
  return geometry
}

function sphereIn(box: THREE.Box3, position: Float32Array) {
  const { x, y, z } = box.getCenter(new THREE.Vector3())
  let farthest = 0
  for (let i = 0; i < position.length; i += 3) {
    const dx = position[i] - x
    const dy = position[i + 1] - y
    const dz = position[i + 2] - z
    farthest = Math.max(farthest, dx * dx + dy * dy + dz * dz)
  }
  return new THREE.Sphere(new THREE.Vector3(x, y, z), Math.sqrt(farthest))
}

function showWireframe(material: THREE.Material | undefined, on: boolean) {
  if (material && 'wireframe' in material) (material as THREE.MeshStandardMaterial).wireframe = on
}

function wireGeometry(geometry: THREE.BufferGeometry, index: Uint16Array | Uint32Array) {
  const wire = new THREE.BufferGeometry()
  for (const [name, attribute] of Object.entries(geometry.attributes)) wire.setAttribute(name, attribute)
  wire.setIndex(new THREE.BufferAttribute(index, 1))
  wire.boundingBox = geometry.boundingBox
  wire.boundingSphere = geometry.boundingSphere
  return wire
}

function edgeGeometry(part: ModelPart, bounds: THREE.BufferGeometry) {
  const { points, offsets } = part.edges
  const count = points.length / 3
  const indices = new (count > 65535 ? Uint32Array : Uint16Array)((count - offsets.length + 1) * 2)
  let at = 0
  for (let c = 0; c < offsets.length - 1; c++)
    for (let i = offsets[c]; i < offsets[c + 1] - 1; i++) {
      indices[at++] = i
      indices[at++] = i + 1
    }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(points, 3))
  geometry.setIndex(new THREE.BufferAttribute(indices, 1))
  geometry.boundingBox = bounds.boundingBox
  geometry.boundingSphere = bounds.boundingSphere
  return geometry
}

function niceStep(raw: number) {
  const power = 10 ** Math.floor(Math.log10(Math.max(raw, 1e-9)))
  const scaled = raw / power
  return (scaled < 1.5 ? 1 : scaled < 3.5 ? 2 : scaled < 7.5 ? 5 : 10) * power
}
