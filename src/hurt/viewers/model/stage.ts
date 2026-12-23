import * as THREE from 'three'
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js'
import { asLines } from './batch'

export interface Stage {
  renderer: THREE.WebGLRenderer
  environment: THREE.WebGLRenderTarget
  compiled: THREE.Material[]
  shared?: THREE.Texture
}

const UNSEEN = { value: 0 }
const UNSEEN_COLOR = { value: new THREE.Color() }
const KEEP_MS = 5 * 60 * 1000
let spare: Stage | null = null
let expiry = 0
let stages = 0

// Starting WebGL, lighting the room and compiling shaders takes longer than showing most models, so one renderer
// is kept between files for a while.
export function takeStage() {
  const stage = spare
  window.clearTimeout(expiry)
  spare = null
  if (stage?.renderer.getContext().isContextLost()) destroy(stage)
  else if (stage) return stage
  const created = createStage()
  whenIdle(() => compile(created))
  return created
}

export function returnStage(stage: Stage) {
  const { renderer } = stage
  renderer.domElement.remove()
  if (spare || renderer.getContext().isContextLost()) return destroy(stage)
  renderer.domElement.style.cursor = ''
  renderer.setSize(1, 1, false)
  renderer.renderLists.dispose()
  keep(stage)
}

function keep(stage: Stage) {
  spare = stage
  expiry = window.setTimeout(() => {
    spare = null
    destroy(stage)
  }, KEEP_MS)
}

export function prepareStage() {
  if (stages > 0) return
  whenIdle(() => {
    if (stages > 0) return
    const stage = createStage()
    compile(stage)
    keep(stage)
  })
}

function whenIdle(run: () => void) {
  if ('requestIdleCallback' in window) window.requestIdleCallback(run)
  else setTimeout(run, 200)
}

function createStage(): Stage {
  const renderer = new THREE.WebGLRenderer({
    antialias: true,
    preserveDrawingBuffer: false,
    powerPreference: 'high-performance',
  })
  stages++
  renderer.localClippingEnabled = true
  renderer.outputColorSpace = THREE.SRGBColorSpace
  // Asking the driver for each shader's log makes the page wait for it.
  renderer.debug.checkShaderErrors = import.meta.env.DEV
  const pmrem = new THREE.PMREMGenerator(renderer)
  const room = new RoomEnvironment()
  const environment = pmrem.fromScene(room, 0.04)
  room.dispose()
  pmrem.dispose()
  return { renderer, environment, compiled: [] }
}

// A program is reused when the material settings and the kinds of vertex data match, so these mirror the engine's.
function compile(stage: Stage) {
  const { renderer, environment } = stage
  if (renderer.getContext().isContextLost()) return
  const scene = new THREE.Scene()
  const camera = new THREE.PerspectiveCamera()
  scene.environment = environment.texture
  scene.add(camera.add(new THREE.DirectionalLight()))
  const corners = triangle('position')
  const surfaces = [false, true].map((vertexColors) => {
    const material = new THREE.MeshStandardMaterial({ vertexColors, side: THREE.DoubleSide })
    patchCaps(material, UNSEEN, UNSEEN_COLOR)
    const geometry = triangle('position', 'normal', ...(vertexColors ? ['color'] : []))
    scene.add(new THREE.Mesh(geometry, material), batchOfOne(geometry, material))
    return material
  })
  const line = new THREE.LineBasicMaterial({ transparent: true })
  const grid = new THREE.LineBasicMaterial({ transparent: true, vertexColors: true, toneMapped: false })
  scene.add(new THREE.LineSegments(corners, line), asLines(batchOfOne(corners, line)))
  scene.add(new THREE.LineSegments(triangle('position', 'color'), grid))
  renderer.compile(scene, camera)
  stage.compiled = [...surfaces, line, grid]
}

function triangle(...names: string[]) {
  const geometry = new THREE.BufferGeometry()
  for (const name of names) geometry.setAttribute(name, new THREE.BufferAttribute(new Float32Array(9), 3))
  return geometry.setIndex([0, 1, 2])
}

function batchOfOne(geometry: THREE.BufferGeometry, material: THREE.Material) {
  const batch = new THREE.BatchedMesh(1, 3, 3, material)
  batch.addInstance(batch.addGeometry(geometry))
  return batch
}

export function patchCaps<T extends THREE.Material>(
  material: T,
  cap: { value: number },
  color: { value: THREE.Color },
) {
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uCap = cap
    shader.uniforms.uCapColor = color
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uCap;\nuniform vec3 uCapColor;')
      .replace(/}\s*$/, '  if (uCap > 0.5 && !gl_FrontFacing) gl_FragColor = vec4(uCapColor, 1.0);\n}')
  }
  material.customProgramCacheKey = () => 'hurt-cap'
  return material
}

function destroy({ renderer, environment, compiled, shared }: Stage) {
  shared?.dispose()
  for (const material of compiled) material.dispose()
  environment.dispose()
  renderer.dispose()
  renderer.forceContextLoss()
  stages--
}

// three keeps one lighting table for the whole page, which holds on to every renderer that has drawn with it. Only
// materials that have been drawn lead to it.
export function findShared(stage: Stage, materials: Iterable<THREE.Material>) {
  for (const material of materials) {
    if (stage.shared) return
    const { uniforms } = stage.renderer.properties.get(material) as { uniforms?: Record<string, { value: unknown }> }
    const table = uniforms?.dfgLUT?.value
    if (table instanceof THREE.Texture) stage.shared = table
  }
}
