const MB = 1024 * 1024
const cores = navigator.hardwareConcurrency || 2
const memory = (navigator as { deviceMemory?: number }).deviceMemory ?? 4

// Reading models ahead uses a quarter of the cores, and more than one at a time only where memory is known to be ample.
export const CPU_SLOTS = memory >= 8 ? Math.min(3, Math.max(1, Math.floor(cores / 4))) : 1
const BUDGET = 1536 * MB

let opening = 0
const listeners = new Set<() => void>()

export function onRoom(listener: () => void) {
  listeners.add(listener)
}

// While the person waits for a model, only one is read ahead beside it.
export async function personFirst<T>(run: () => Promise<T>) {
  opening++
  try {
    return await run()
  } finally {
    if (--opening === 0) listeners.forEach((listener) => listener())
  }
}

// OpenCascade has been seen using about 60 times a STEP file's size.
export function memoryFor(kind: string, bytes: number) {
  return kind === 'model' ? 200 * MB + bytes * 60 : 100 * MB + bytes * 20
}

export function hasRoom(running: number[], next: number) {
  if (running.length === 0) return true
  return !opening && running.length < CPU_SLOTS && running.reduce((sum, each) => sum + each, next) <= BUDGET
}
