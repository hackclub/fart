import { execFileSync } from 'node:child_process'
import { closeSync, openSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Stands in for the browser's occt-import-js: the same importer, compiled natively as step2mesh.
interface Params {
  linearDeflection: number
  angularDeflection: number
}

interface Listing {
  root: unknown
  meshes: {
    name: string
    color: number[] | null
    position: number
    index: number
    faces: [number, number, number[] | null][]
  }[]
}

const MEMORY_LIMIT = Number(process.env.READER_MEMORY_MB ?? 3072) * 1024 * 1024
const OUTPUT_LIMIT = 1024 * 1024 * 1024
let runs = 0

function read(format: string, content: Uint8Array, params: Params) {
  const input = join(process.cwd(), `occt-${++runs}.${format}`)
  const output = join(process.cwd(), `occt-${runs}.mesh`)
  writeFileSync(input, content)
  try {
    execFileSync(
      'prlimit',
      [
        `--as=${MEMORY_LIMIT}`,
        `--fsize=${OUTPUT_LIMIT}`,
        '--',
        process.env.STEP2MESH_PATH || 'step2mesh',
        format,
        String(params.linearDeflection),
        String(params.angularDeflection),
        input,
        output,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    )
    return { success: true, ...meshes(output) }
  } catch (error) {
    const { status, signal } = error as { status?: number | null; signal?: string | null }
    if (status === 3) return { success: false, root: {}, meshes: [] }
    if (status === undefined) throw error
    throw new Error(`OpenCascade stopped while reading this file (${signal ?? `exit code ${status}`}).`)
  } finally {
    rmSync(input, { force: true })
    rmSync(output, { force: true })
  }
}

function meshes(path: string) {
  const size = statSync(path).size
  const file = openSync(path, 'r')
  const slice = (at: number, length: number) => {
    const bytes = new Uint8Array(length)
    let done = 0
    while (done < length) {
      const count = readSync(file, bytes, done, length - done, at + done)
      if (count === 0) throw new Error('step2mesh wrote a short file.')
      done += count
    }
    return bytes.buffer
  }
  try {
    const length = new Uint32Array(slice(size - 4, 4))[0]
    const listing = JSON.parse(new TextDecoder().decode(slice(size - 4 - length, length))) as Listing
    let at = 0
    const next = <T>(Type: new (buffer: ArrayBuffer) => T, count: number) => {
      const values = new Type(slice(at, count * 4))
      at += count * 4
      return values
    }
    return {
      root: listing.root,
      meshes: listing.meshes.map((mesh) => {
        const position = next(Float32Array, mesh.position)
        const normal = next(Float32Array, mesh.position)
        const index = next(Uint32Array, mesh.index)
        return {
          name: mesh.name,
          color: mesh.color ?? undefined,
          brep_faces: mesh.faces.map(([first, last, color]) => ({ first, last, color })),
          attributes: { position: { array: position }, normal: { array: normal } },
          index: { array: index },
        }
      }),
    }
  } finally {
    closeSync(file)
  }
}

type Read = ReturnType<typeof read>

interface Open {
  meshes: Read['meshes']
  again: (linearDeflection: number) => Read['meshes']
}

const files = new Map<number, Open>()

function open(format: string, content: Uint8Array, params: Params) {
  const { success, root, meshes } = read(format, content, params)
  if (!success) return { success }
  const finer = new Map<number, Read['meshes']>()
  const again = (linearDeflection: number) => {
    if (!finer.has(linearDeflection))
      finer.set(linearDeflection, read(format, content, { ...params, linearDeflection }).meshes)
    return finer.get(linearDeflection)!
  }
  files.set(runs, { meshes, again })
  return { success, root, names: meshes.map((mesh) => mesh.name), file: runs }
}

function readMesh(file: number, mesh: number, linearDeflection: number) {
  const { meshes, again } = files.get(file)!
  return (linearDeflection > 0 && again(linearDeflection)[mesh]) || meshes[mesh]
}

export default async () => ({
  OpenFile: open,
  ReadMesh: readMesh,
  CloseFile: (file: number) => void files.delete(file),
  ReadStepFile: (content: Uint8Array, params: Params) => read('step', content, params),
  ReadIgesFile: (content: Uint8Array, params: Params) => read('iges', content, params),
  ReadBrepFile: (content: Uint8Array, params: Params) => read('brep', content, params),
})
