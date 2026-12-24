import * as THREE from 'three'

export type SpaceCamera = THREE.PerspectiveCamera | THREE.OrthographicCamera

export interface SpaceView {
  readonly element: HTMLElement
  readonly camera: SpaceCamera
  readonly target: THREE.Vector3
  readonly up: THREE.Vector3
  readonly bounds: THREE.Box3
  hit(ray: THREE.Ray): THREE.Vector3 | null
  moved(): void
  fit(): void
}

export interface Motion {
  move: THREE.Vector3
  turn: THREE.Vector3
}

const ORTHOGRAPHIC_ZOOM = [0.05, 1000]
const LEVEL_MS = 250
const LEVEL = 1e-4
const POLE = 0.003
const TURNED = 1e-10
const FRONT = new THREE.Vector3(0, 0, 1)

const spin = new THREE.Quaternion()
const axis = new THREE.Vector3()

export function viewHeight(camera: SpaceCamera, distance: number) {
  return camera instanceof THREE.OrthographicCamera
    ? (camera.top - camera.bottom) / camera.zoom
    : 2 * distance * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2))
}

// The model follows the cap, so the camera goes the other way about its own axes. `move` is in view heights, with
// nearer as a power of e, and `turn` in radians.
export function moveCamera(view: SpaceView, { move, turn }: Motion, seconds: number) {
  const { camera, target } = view
  let distance = camera.position.distanceTo(target)
  if (distance === 0) return
  const height = viewHeight(camera, distance)
  const angle = turn.length() * seconds
  if (angle > 0) camera.quaternion.multiply(spin.setFromAxisAngle(axis.copy(turn).normalize(), -angle)).normalize()
  const closer = Math.exp(move.z * seconds)
  if (camera instanceof THREE.OrthographicCamera) {
    camera.zoom = within(camera.zoom * closer, camera.zoom, ORTHOGRAPHIC_ZOOM[0], ORTHOGRAPHIC_ZOOM[1])
    camera.updateProjectionMatrix()
  } else distance = within(distance / closer, distance, camera.near * 2, camera.far / 2)
  target.add(
    axis
      .set(-move.x, -move.y, 0)
      .multiplyScalar(height * seconds)
      .applyQuaternion(camera.quaternion),
  )
  camera.position.copy(target).addScaledVector(axis.copy(FRONT).applyQuaternion(camera.quaternion), distance)
  camera.updateMatrixWorld()
  view.moved()
}

function within(next: number, now: number, least: number, most: number) {
  return Math.min(Math.max(next, Math.min(least, now)), Math.max(most, now))
}

// OrbitControls keeps the camera level by aiming it with its up vector. A SpaceMouse can tilt it, so the tilt is held
// in that vector, and taken out again once something else turns the view.
export class Tilt {
  readonly #up: THREE.Vector3
  readonly #controls: () => { object: THREE.Camera; target: THREE.Vector3 }
  readonly #redraw: () => void
  readonly #seen = new THREE.Vector3()
  #tilted = false
  #frame = 0

  constructor(up: THREE.Vector3, controls: () => { object: THREE.Camera; target: THREE.Vector3 }, redraw: () => void) {
    this.#up = up
    this.#controls = controls
    this.#redraw = redraw
  }

  hold() {
    this.#stop()
    const camera = this.#controls().object
    const { roll, screenUp } = this.#measure()
    this.#tilted = roll === null || Math.abs(roll) > LEVEL
    camera.up.copy(this.#tilted ? screenUp : this.#up)
    this.#direction(this.#seen)
  }

  follow() {
    if (!this.#tilted || this.#frame) return
    if (this.#direction(new THREE.Vector3()).distanceToSquared(this.#seen) < TURNED) return
    const { roll } = this.#measure()
    if (roll === null) return this.#level(0)
    const start = performance.now()
    const step = () => {
      const left = Math.max(0, 1 - (performance.now() - start) / LEVEL_MS) ** 2
      this.#frame = left > 0 ? requestAnimationFrame(step) : 0
      this.#level(roll * left)
      this.#redraw()
    }
    this.#frame = requestAnimationFrame(step)
  }

  reset() {
    this.#stop()
    this.#tilted = false
    this.#controls().object.up.copy(this.#up)
  }

  dispose() {
    this.#stop()
  }

  #stop() {
    cancelAnimationFrame(this.#frame)
    this.#frame = 0
  }

  #level(roll: number) {
    const { object: camera, target } = this.#controls()
    const forward = this.#direction(new THREE.Vector3()).negate()
    camera.up.copy(this.#up)
    if (roll) camera.up.projectOnPlane(forward).normalize().applyAxisAngle(forward, roll)
    else this.#tilted = false
    camera.lookAt(target)
  }

  #direction(into: THREE.Vector3) {
    const { object, target } = this.#controls()
    return into.copy(object.position).sub(target).normalize()
  }

  #measure() {
    const { quaternion } = this.#controls().object
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(quaternion)
    const screenUp = new THREE.Vector3(0, 1, 0).applyQuaternion(quaternion)
    const level = this.#up.clone().projectOnPlane(forward)
    if (level.length() < POLE) return { roll: null, screenUp }
    level.normalize()
    return { roll: Math.atan2(forward.dot(level.clone().cross(screenUp)), level.dot(screenUp)), screenUp }
  }
}
