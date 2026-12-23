import bodyWorker from './body.worker.ts?worker&url'
import { startWorker } from '../../core/workers'
import { meshBody, type BodyJob, type MeshedBody } from './body'
import { occtModule, startOcct, type Occt } from './occt'
import { openPools } from './threads'

const HEAP_LIMIT = 512 * 1024 * 1024
const AHEAD_MS = 40
const LEAST_MS = 150
const MOST_MS = 700
const REST_AFTER_MS = 50

const FAILED: MeshedBody = { parts: [], failed: 1 }

interface Task {
  job: BodyJob
  cost: number
  resolve: (body: MeshedBody | null) => void
  reject: (error: Error) => void
  retried?: boolean
}

interface Seat {
  worker: Worker
  tasks: Map<number, Task>
  started: boolean
  used: boolean
  retired: boolean
}

// Meshes bodies on workers that share one compiled reader. The first worker takes the cheapest body waiting, so there
// is something to show early, and the others take the dearest, so that a long one is not left for last.
export class BodyPool {
  #seats: (Seat | null)[]
  #queue: Task[] = []
  #nextId = 0
  #closed = false
  #alone: boolean
  #draining = false
  #shut = 0

  constructor(public size: number) {
    openPools.add(this)
    this.#seats = Array.from({ length: size }, () => null)
    this.#alone = size < 2 || typeof Worker === 'undefined'
  }

  warm() {
    if (!this.#alone)
      void occtModule().then(
        (module) => (this.#seats[0] ??= this.#open(module)),
        () => undefined,
      )
  }

  mesh(job: BodyJob, cost: number) {
    return new Promise<MeshedBody | null>((resolve, reject) => {
      this.#add({ job, cost, resolve, reject })
      void this.#next()
    })
  }

  grow(size: number) {
    if (this.#alone || this.#closed || size <= this.size) return
    this.#seats.push(...Array.from({ length: size - this.size }, () => null))
    this.size = size
    void this.#next()
  }

  close() {
    this.#closed = true
    openPools.delete(this)
    this.#seats.forEach((seat) => seat?.worker.terminate())
  }

  #add(task: Task) {
    const at = this.#queue.findIndex((other) => other.cost > task.cost)
    this.#queue.splice(at < 0 ? this.#queue.length : at, 0, task)
  }

  async #next() {
    if (this.#alone) return this.#drain()
    try {
      this.#deal(await occtModule())
    } catch (error) {
      for (const task of this.#queue.splice(0)) task.reject(error as Error)
    }
  }

  // A worker takes a while to get going, so one is only opened when there is enough waiting to be worth it.
  #wanted() {
    const costs = [...this.#queue, ...this.#seats.flatMap((seat) => [...(seat?.tasks.values() ?? [])])].map(
      ({ cost }) => cost,
    )
    const share = Math.min(MOST_MS, Math.max(LEAST_MS, ...costs))
    return Math.min(this.size - this.#shut, Math.ceil(costs.reduce((sum, cost) => sum + cost, 0) / share))
  }

  #deal(module: WebAssembly.Module) {
    const wanted = this.#wanted()
    for (let dealt = true; dealt; ) {
      dealt = false
      for (let i = 0; i < this.size - this.#shut && this.#queue.length > 0 && !this.#closed; i++) {
        if (!this.#seats[i] && i >= wanted) continue
        const seat = (this.#seats[i] ??= this.#open(module))
        const load = [...seat.tasks.values()].reduce((sum, task) => sum + task.cost, 0)
        if (seat.retired || (seat.tasks.size > 0 && load > AHEAD_MS)) continue
        const task = (i === 0 ? this.#queue.shift() : this.#queue.pop())!
        const id = ++this.#nextId
        seat.tasks.set(id, task)
        seat.worker.postMessage({ id, type: 'mesh', ...task.job })
        dealt = true
      }
    }
  }

  #open(module: WebAssembly.Module) {
    const worker = startWorker(bodyWorker, 'body mesher')
    const seat: Seat = { worker, tasks: new Map(), started: false, used: false, retired: false }
    worker.onmessage = ({ data: { id, ok, result } }) => {
      if (id === undefined) return
      if (!ok) return this.#fail(seat)
      if (id === 0) return void (seat.started = true)
      const task = seat.tasks.get(id)
      seat.tasks.delete(id)
      seat.used = true
      seat.retired = result.heap > HEAP_LIMIT
      if (seat.retired && seat.tasks.size === 0) this.#leave(seat)
      task?.resolve(result.body)
      void this.#next()
    }
    worker.onerror = (event) => {
      event.preventDefault()
      this.#fail(seat)
    }
    worker.postMessage({ id: 0, type: 'start', module })
    return seat
  }

  // Bodies are meshed in the order they were given, so the oldest one is the one that failed. It gets a second try if
  // the memory other bodies left behind could be to blame.
  #fail(seat: Seat) {
    const [first] = seat.tasks
    if (seat.started && first) {
      const [id, task] = first
      if (!seat.used || task.retried) {
        seat.tasks.delete(id)
        task.resolve(FAILED)
      } else task.retried = true
    }
    this.#leave(seat)
    if (!seat.started) {
      this.#shut++
      this.#alone = this.#shut >= this.size || this.#seats.every((other) => !other?.started)
    }
    void this.#next()
  }

  #leave(seat: Seat) {
    seat.worker.terminate()
    this.#seats[this.#seats.indexOf(seat)] = null
    seat.tasks.forEach((task) => this.#add(task))
    seat.tasks.clear()
  }

  async #drain() {
    if (this.#draining) return
    this.#draining = true
    let reader: Occt | null = null
    let rested = performance.now()
    for (let task = this.#queue.shift(); task && !this.#closed; task = this.#queue.shift()) {
      try {
        reader ??= await startOcct(await occtModule())
        task.resolve(meshBody(reader, task.job))
      } catch (error) {
        if (!reader) task.reject(error as Error)
        else task.resolve(FAILED)
        reader = null
      }
      // Lets whoever is waiting for the bodies send them on.
      if (performance.now() - rested < REST_AFTER_MS) continue
      await new Promise((resolve) => setTimeout(resolve))
      rested = performance.now()
    }
    this.#draining = false
  }
}
