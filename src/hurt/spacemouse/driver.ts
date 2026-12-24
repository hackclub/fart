import * as THREE from 'three'
import { viewHeight, type SpaceView } from './view'

// 3DxWare runs a small service on the person's own computer that works out the camera from the cap. It speaks WAMP v1,
// described at https://github.com/schwa/SpaceMouse/blob/main/docs/protocol.md.
const HOST = '127.51.68.120'
const DISCOVERY = `https://${HOST}:8181/3dconnexion/nlproxy`
const WELCOME = 0
const PREFIX = 1
const CALL = 2
const RESULT = 3
const ERROR = 4
const SUBSCRIBE = 5
const EVENT = 8
const IDLE_MS = 50
const WHOLE = 0.99
const Y_UP = new THREE.Vector3(0, 1, 0)
const IDENTITY = new THREE.Matrix4().toArray()

export interface DriverEvents {
  view(): SpaceView | null
  used(view: SpaceView): void
  closed(): void
}

export async function connectDriver(events: DriverEvents, timeout: number): Promise<Driver> {
  const signal = AbortSignal.timeout(timeout)
  const response = await fetch(DISCOVERY, { signal, credentials: 'omit' })
  const { port } = (await response.json()) as { port?: unknown }
  if (!Number.isInteger(port)) throw new Error('3DxWare gave no port.')
  const socket = new WebSocket(`wss://${HOST}:${port}`, 'wamp')
  return new Promise((resolve, reject) => {
    const driver = new Driver(socket, events, () => resolve(driver))
    const give = () => {
      reject(new Error('3DxWare did not answer.'))
      socket.close()
    }
    socket.addEventListener('close', give)
    signal.addEventListener('abort', () => {
      if (!driver.ready) give()
    })
  })
}

export class Driver {
  ready = false
  readonly #socket: WebSocket
  readonly #events: DriverEvents
  readonly #calls = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>()
  readonly #ray = { from: null as THREE.Vector3 | null, along: null as THREE.Vector3 | null }
  #next = 0
  #topic = ''
  #view: SpaceView | null = null
  #moving = false
  #writing = false
  #affine: number[] | null = null
  #extents: number[] | null = null
  #pivot: THREE.Vector3 | null = null
  #frame = 0
  #timer = 0

  constructor(socket: WebSocket, events: DriverEvents, ready: () => void) {
    this.#socket = socket
    this.#events = events
    socket.addEventListener('message', ({ data }) => {
      const message = parse(data)
      if (message?.[0] === WELCOME) this.#start().then(ready, () => socket.close())
      else if (message) this.#receive(message)
    })
    socket.addEventListener('close', () => {
      for (const call of this.#calls.values()) call.reject(new Error('3DxWare closed the connection.'))
      this.#calls.clear()
      this.#rest()
      if (this.ready) events.closed()
      this.ready = false
    })
  }

  focus(view: SpaceView | null) {
    if (!this.ready || view === this.#view) return
    const changed = !view !== !this.#view
    this.#rest()
    this.#view = view
    this.#pivot = this.#affine = this.#extents = this.#ray.from = this.#ray.along = null
    this.#writing = false
    if (changed) this.#update({ focus: !!view })
    this.#tick()
  }

  async #start() {
    this.#send(PREFIX, '3dx_rpc', `wss://${HOST}/3dconnexion#`)
    this.#send(PREFIX, '3dconnexion', `wss://${HOST}/3dconnexion`)
    this.#send(PREFIX, 'self', 'fart://viewer')
    const mouse = (await this.#call('create', '3dconnexion:3dmouse', '0.8.1')) as { connexion: string }
    const controller = (await this.#call('create', '3dconnexion:3dcontroller', mouse.connexion, {
      version: 0.8,
      name: 'FART',
      rowMajorOrder: false,
    })) as { instance: string | number }
    this.#topic = `3dconnexion:3dcontroller/${controller.instance}`
    this.#send(SUBSCRIBE, this.#topic)
    this.#update({ frame: { timingSource: 1 } })
    this.ready = true
  }

  // The driver only looks at the cap when it is told the time.
  #tick = () => {
    cancelAnimationFrame(this.#frame)
    window.clearTimeout(this.#timer)
    if (!this.ready || !this.#view) return
    this.#update({ frame: { time: performance.now() } })
    if (this.#moving) this.#frame = requestAnimationFrame(this.#tick)
    else this.#timer = window.setTimeout(this.#tick, IDLE_MS)
  }

  #rest() {
    this.#moving = false
    cancelAnimationFrame(this.#frame)
    window.clearTimeout(this.#timer)
  }

  #send(...message: unknown[]) {
    if (this.#socket.readyState === WebSocket.OPEN) this.#socket.send(JSON.stringify(message))
  }

  #call(procedure: string, ...values: unknown[]) {
    const id = `fart-${this.#next++}`
    return new Promise<unknown>((resolve, reject) => {
      this.#calls.set(id, { resolve, reject })
      this.#send(CALL, id, `3dx_rpc:${procedure}`, ...values)
    })
  }

  #update(values: object) {
    this.#call('update', this.#topic, values).catch(() => {})
  }

  #receive([type, id, payload]: unknown[]) {
    if (type === RESULT || type === ERROR) {
      const call = this.#calls.get(id as string)
      this.#calls.delete(id as string)
      if (type === RESULT) call?.resolve(payload)
      else call?.reject(new Error(String(payload)))
    } else if (type === EVENT && Array.isArray(payload) && payload[0] === CALL) {
      const [, call, procedure, , property, value] = payload as [number, string, string, string, string, unknown]
      const answer = procedure === 'self:read' ? this.#read(property) : this.#write(property, value)
      if (answer === undefined) this.#send(ERROR, call, `${procedure}#generic`, `${property} unknown property`)
      else this.#send(RESULT, call, answer)
    }
  }

  #read(property: string): unknown {
    if (property === 'frame.timingSource') return 1
    const view = this.#view
    if (!view) return undefined
    if (!this.#writing) this.#apply()
    const { camera } = view
    const turn = toDriver(view)
    switch (property) {
      case 'view.affine':
        camera.updateMatrixWorld()
        return turn.multiply(camera.matrixWorld).toArray()
      case 'view.perspective':
        return camera instanceof THREE.PerspectiveCamera
      case 'view.rotatable':
      case 'selection.empty':
        return true
      case 'view.extents': {
        if (!(camera instanceof THREE.OrthographicCamera)) return undefined
        const width = (camera.right - camera.left) / 2 / camera.zoom
        const height = (camera.top - camera.bottom) / 2 / camera.zoom
        return [-width, -height, -camera.far, width, height, -camera.near]
      }
      case 'view.fov':
        return camera instanceof THREE.PerspectiveCamera ? THREE.MathUtils.degToRad(camera.fov) : undefined
      case 'view.frustum': {
        if (!(camera instanceof THREE.PerspectiveCamera)) return undefined
        const top = camera.near * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2))
        const right = top * camera.aspect
        return [-right, right, -top, top, camera.near, camera.far]
      }
      case 'model.extents': {
        const { min, max } = view.bounds.clone().applyMatrix4(turn)
        return [...min.toArray(), ...max.toArray()]
      }
      case 'view.constructionPlane':
      case 'model.floorPlane':
        return [0, 1, 0, -view.bounds.clone().applyMatrix4(turn).min.y]
      case 'coordinateSystem':
      case 'views.front':
        return IDENTITY
      case 'hit.lookat':
        return this.#hit(view)
    }
    return undefined
  }

  #write(property: string, value: unknown): null | undefined {
    const view = this.#view
    if (!view) return undefined
    switch (property) {
      case 'motion':
        this.#moving = !!value
        this.#events.used(view)
        this.#tick()
        return null
      case 'transaction':
        this.#writing = !!value
        if (!this.#writing) this.#apply()
        return null
      case 'view.affine':
        this.#affine = numbers(value, 16)
        if (!this.#writing) this.#apply()
        return null
      case 'view.extents':
        this.#extents = numbers(value, 6)
        if (!this.#writing) this.#apply()
        return null
      case 'pivot.position':
        this.#pivot = vector(value)?.applyMatrix4(toDriver(view).invert()) ?? this.#pivot
        return null
      case 'hit.lookfrom':
        this.#ray.from = vector(value)?.applyMatrix4(toDriver(view).invert()) ?? null
        return null
      case 'hit.direction':
        this.#ray.along = vector(value)?.transformDirection(toDriver(view).invert()) ?? null
        return null
      case 'hit.aperture':
      case 'hit.selectionOnly':
      case 'pivot.visible':
        return null
    }
    return undefined
  }

  // With the whole model on screen there is nothing in particular to turn about, so the driver picks its middle.
  #hit(view: SpaceView) {
    const { from, along } = this.#ray
    const height = viewHeight(view.camera, view.camera.position.distanceTo(view.target))
    if (!from || !along || height > view.bounds.getSize(new THREE.Vector3()).length() * WHOLE) return null
    return view.hit(new THREE.Ray(from.clone(), along.clone()))?.applyMatrix4(toDriver(view)).toArray() ?? null
  }

  #apply() {
    const view = this.#view
    const affine = this.#affine
    const extents = this.#extents
    if (!view || (!affine && !extents)) return
    this.#affine = this.#extents = null
    const { camera, target } = view
    const before = camera.position.distanceTo(target)
    if (affine) {
      const placed = toDriver(view).invert().multiply(new THREE.Matrix4().fromArray(affine))
      placed.decompose(camera.position, camera.quaternion, new THREE.Vector3())
    }
    if (extents && camera instanceof THREE.OrthographicCamera) {
      const [left, bottom, , right, top] = extents
      const zoom = (camera.top - camera.bottom) / (top - bottom)
      if (zoom > 0 && Number.isFinite(zoom)) {
        camera.zoom = zoom
        camera.updateProjectionMatrix()
        camera.translateX((left + right) / 2)
        camera.translateY((bottom + top) / 2)
      }
    }
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion)
    const depth = (this.#pivot ?? target).clone().sub(camera.position).dot(forward)
    target.copy(camera.position).addScaledVector(forward, depth > before / 1000 ? depth : before)
    camera.updateMatrixWorld()
    this.#events.used(view)
    view.moved()
  }
}

// The driver takes Y as up.
function toDriver(view: SpaceView) {
  return new THREE.Matrix4().makeRotationFromQuaternion(new THREE.Quaternion().setFromUnitVectors(view.up, Y_UP))
}

function numbers(value: unknown, count: number) {
  return Array.isArray(value) && value.length >= count && value.every(Number.isFinite) ? (value as number[]) : null
}

function vector(value: unknown) {
  const at = numbers(value, 3)
  return at && new THREE.Vector3().fromArray(at)
}

function parse(data: unknown): unknown[] | null {
  try {
    const message = JSON.parse(String(data)) as unknown
    return Array.isArray(message) ? message : null
  } catch {
    return null
  }
}
