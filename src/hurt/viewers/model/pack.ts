import type { ModelData } from './analyze'

// A model as one binary: its JSON, with every typed array replaced by where it lies in the bytes that follow.
const MAGIC = 0x314d4146
const TYPES = { Float32Array, Uint32Array, Uint16Array, Uint8Array }

type TypeName = keyof typeof TYPES
type Packed = { $: [TypeName, number, number] }

export function packModel(model: ModelData): Uint8Array {
  const arrays: Uint8Array[] = []
  let size = 0
  const json = JSON.stringify(model, (_key, value) => {
    if (!ArrayBuffer.isView(value)) return value
    const type = Object.entries(TYPES).find(([, Type]) => value instanceof Type)![0] as TypeName
    const at = size
    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    arrays.push(bytes)
    size += (bytes.byteLength + 3) & ~3
    return { $: [type, at, (value as Uint8Array).length] } satisfies Packed
  })
  const header = new TextEncoder().encode(json)
  const start = (12 + header.length + 3) & ~3
  const out = new Uint8Array(start + size)
  new Uint32Array(out.buffer, 0, 3).set([MAGIC, header.length, size])
  out.set(header, 12)
  let at = start
  for (const bytes of arrays) {
    out.set(bytes, at)
    at += (bytes.byteLength + 3) & ~3
  }
  return out
}

export function unpackModel(buffer: ArrayBuffer): ModelData {
  const [magic, length, size] = new Uint32Array(buffer, 0, 3)
  const start = (12 + length + 3) & ~3
  if (magic !== MAGIC || start + size !== buffer.byteLength) throw new Error('The stored model is damaged.')
  return JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 12, length)), (_key, value) => {
    if (!value || typeof value !== 'object' || !Array.isArray(value.$)) return value
    const [type, at, count] = (value as Packed).$
    return new TYPES[type](buffer, start + at, count).slice()
  }) as ModelData
}
