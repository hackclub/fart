const GB_PER_WORKER = 1
let most = 8

export function limitWorkers(limit: number) {
  most = limit
}

export function workerCount() {
  const { hardwareConcurrency = 4, deviceMemory = 8 } = navigator as Navigator & { deviceMemory?: number }
  return Math.max(1, Math.min(most, hardwareConcurrency - 1, Math.floor(deviceMemory / GB_PER_WORKER)))
}
