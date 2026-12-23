import pieceWorker from './piece.worker.ts?worker&url'
import { startWorker, transferablesOf } from '../../../core/workers'
import { openPools } from '../threads'
import type { PieceReply, PieceTask, ShapePlaces } from './piece.worker'

const HEAP_LIMIT = 700e6
const MOST_TRIES = 2

interface Job {
  id: number
  task: () => PieceTask
  tries: number
  resolve: (result: unknown) => void
  reject: (error: Error) => void
}

interface Seat {
  worker: Worker
  jobs: Map<number, Job>
  busy: boolean
  retired: boolean
}

export class PiecePool {
  #seats: Seat[] = []
  #queue: Job[] = []
  #places: ShapePlaces[] | null = null
  #nextId = 0
  #closed = false

  constructor(
    public size: number,
    private readonly module: Promise<WebAssembly.Module>,
  ) {
    openPools.add(this)
  }

  // Starts the readers before there is work for them.
  warm() {
    while (this.#seats.length < this.size) this.#open()
  }

  // The task is made when a reader is free for it, and made again when the reader crashes.
  run<T>(task: () => PieceTask, first = false) {
    return new Promise<T>((resolve, reject) => {
      const job: Job = { id: ++this.#nextId, task, tries: 0, resolve: resolve as Job['resolve'], reject }
      if (first) this.#queue.unshift(job)
      else this.#queue.push(job)
      this.#next()
    })
  }

  place(places: ShapePlaces[]) {
    this.#places = places
    for (const { worker } of this.#seats) worker.postMessage({ type: 'places', places })
  }

  grow(size: number) {
    if (this.#closed || size <= this.size) return
    this.size = size
    this.warm()
    this.#next()
  }

  close() {
    this.#closed = true
    openPools.delete(this)
    for (const { worker } of this.#seats) worker.terminate()
    this.#seats = []
  }

  #next() {
    while (this.#queue.length > 0 && !this.#closed) {
      const active = this.#seats.filter((seat) => !seat.retired)
      const seat = active.find((seat) => !seat.busy) ?? (active.length < this.size ? this.#open() : null)
      if (!seat) return
      const job = this.#queue.shift()!
      const task = job.task()
      job.tries++
      seat.busy = true
      seat.jobs.set(job.id, job)
      seat.worker.postMessage({ ...task, id: job.id }, transferablesOf(task))
    }
  }

  #open() {
    const worker = startWorker(pieceWorker, 'STEP piece reader')
    const seat: Seat = { worker, jobs: new Map(), busy: false, retired: false }
    worker.onmessage = ({ data }: MessageEvent<PieceReply>) => this.#reply(seat, data)
    worker.onerror = (event) => {
      event.preventDefault()
      this.#drop(seat, new Error(event.message || 'A STEP piece reader crashed.'))
    }
    this.module.then(
      (module) => worker.postMessage({ type: 'start', module }),
      (error) => this.#drop(seat, error),
    )
    if (this.#places) worker.postMessage({ type: 'places', places: this.#places })
    this.#seats.push(seat)
    return seat
  }

  #reply(seat: Seat, reply: PieceReply) {
    if (reply.type === 'free') {
      seat.busy = false
      seat.retired ||= reply.heap > HEAP_LIMIT
    } else {
      const job = seat.jobs.get(reply.id)
      seat.jobs.delete(reply.id)
      if (reply.type === 'done') job?.resolve(reply.result)
      else job?.reject(new Error(reply.error))
    }
    if (seat.retired && seat.jobs.size === 0) this.#drop(seat)
    this.#next()
  }

  #drop(seat: Seat, error?: Error) {
    seat.worker.terminate()
    this.#seats = this.#seats.filter((other) => other !== seat)
    for (const job of seat.jobs.values())
      if (job.tries < MOST_TRIES) this.#queue.unshift(job)
      else job.reject(error ?? new Error('A STEP piece reader stopped.'))
    this.#next()
  }
}
