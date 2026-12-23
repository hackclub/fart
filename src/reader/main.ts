import { readFileSync, writeFileSync } from 'node:fs'
import { brotliCompressSync, constants } from 'node:zlib'
import { call } from './worker'
import '../hurt/viewers/model/model.worker'
import { packModel } from '../hurt/viewers/model/pack'
import type { ModelData } from '../hurt/viewers/model/analyze'

// node reader/main.js <task> <extension> <name> <input> <output>: reads a model with the app's own worker code and
// writes what the app would have cached, packed for the browser and compressed if the output ends in .br.
const [task, ext, name, input, output] = process.argv.slice(2)

const bytes = new Uint8Array(readFileSync(input))
try {
  const model = await call<ModelData>(task, { bytes: bytes.buffer, ext, name }, (message) => console.log(message))
  const packed = packModel(model)
  // The window spans the whole model, because an assembly repeats its parts far apart.
  const params = {
    [constants.BROTLI_PARAM_QUALITY]: 7,
    [constants.BROTLI_PARAM_LGWIN]: constants.BROTLI_MAX_WINDOW_BITS,
  }
  writeFileSync(output, output.endsWith('.br') ? brotliCompressSync(packed, { params }) : packed)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
