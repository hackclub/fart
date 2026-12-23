import type { HurtFile } from '../../types'

export const OCCT_LIMIT = 100e6
const SERVER_LIMIT = 300 * 1024 * 1024
const ROOMY_GB = 8
const OCCT_EXTS = new Set(['step', 'stp', 'iges', 'igs', 'brep', 'brp'])

// STEP files are read in pieces, so with enough memory the browser manages as much as the server does.
export function browserLimit(ext: string) {
  const memory = (navigator as { deviceMemory?: number }).deviceMemory ?? (navigator.maxTouchPoints > 0 ? 0 : ROOMY_GB)
  return (ext === 'step' || ext === 'stp') && memory >= ROOMY_GB ? SERVER_LIMIT : OCCT_LIMIT
}

export function readsWithOcct(file: HurtFile) {
  return OCCT_EXTS.has(file.ext) && file.size <= browserLimit(file.ext)
}

export function convertsOnServer(file: HurtFile) {
  return OCCT_EXTS.has(file.ext) && file.size > browserLimit(file.ext) && file.size <= SERVER_LIMIT
}

// The browser manages these, but they take too much memory to read before anyone opens them.
export function opensOnDemand(file: HurtFile) {
  return OCCT_EXTS.has(file.ext) && file.size > OCCT_LIMIT && !convertsOnServer(file)
}
