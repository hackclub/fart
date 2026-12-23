import { CPU_SLOTS } from '../../core/slots'

const GB_PER_WORKER = 1
const LEAST_AHEAD = 2
let most = 8

// The pools reading a file in this worker, which grow when someone opens a file that was only being read ahead.
export const openPools = new Set<{ grow(size: number): void }>()

export function limitWorkers(limit: number) {
  most = limit
}

export function workerCount(ahead = false) {
  const { hardwareConcurrency = 4, deviceMemory = 6 } = navigator as Navigator & { deviceMemory?: number }
  const count = Math.max(1, Math.min(most, hardwareConcurrency - 1, Math.floor(deviceMemory / GB_PER_WORKER)))
  return ahead ? Math.min(count, Math.max(LEAST_AHEAD, Math.ceil(count / (2 * CPU_SLOTS)))) : count
}
