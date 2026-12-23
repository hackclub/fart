import { serveWorker, transferablesOf } from '../../core/workers'
import { meshBody, type BodyJob } from './body'
import { startOcct, type Occt } from './occt'

let reader: Promise<Occt>
let memory: WebAssembly.Memory | undefined

serveWorker({
  start: async ({ module }) => {
    reader = startOcct(module as WebAssembly.Module, (own) => (memory = own))
    await reader
    return { result: null }
  },
  mesh: async (job) => {
    const body = meshBody(await reader, job as unknown as BodyJob)
    return { result: { body, heap: memory?.buffer.byteLength ?? 0 }, transfer: transferablesOf(body) }
  },
})
