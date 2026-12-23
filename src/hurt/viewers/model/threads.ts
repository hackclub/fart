const GB_PER_WORKER = 1
let most = 8

export function limitWorkers(limit: number) {
  most = limit
}

export function workerCount(background = false) {
  const { hardwareConcurrency = 4, deviceMemory = 6 } = navigator as Navigator & { deviceMemory?: number }
  const count = Math.min(most, hardwareConcurrency - 1, Math.floor(deviceMemory / GB_PER_WORKER))
  return Math.max(1, background ? Math.ceil(count / 2) : count)
}
