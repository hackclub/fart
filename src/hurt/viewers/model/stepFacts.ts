import type { ModelData, ModelNode } from './analyze'

const EQUALS = 61
const HASH = 35
const OPEN = 40
const CLOSE = 41
const QUOTE = 39
const COMMA = 44
const SEMICOLON = 59
const MAX_NODES = 5000
const MAX_DEPTH = 24
const SOLIDS = new Set(['MANIFOLD_SOLID_BREP', 'BREP_WITH_VOIDS', 'FACETED_BREP'])
const FACES = new Set(['ADVANCED_FACE', 'FACE_SURFACE'])
const FORMATIONS = new Set(['PRODUCT_DEFINITION_FORMATION', 'PRODUCT_DEFINITION_FORMATION_WITH_SPECIFIED_SOURCE'])
const WANTED = new Set([
  ...SOLIDS,
  ...FACES,
  ...FORMATIONS,
  'PRODUCT',
  'PRODUCT_DEFINITION',
  'NEXT_ASSEMBLY_USAGE_OCCURRENCE',
])
const INITIALS = new Set([...WANTED].map((name) => name.charCodeAt(0)))
const UNITS: Record<string, string> = {
  'MILLI.METRE': 'millimetres',
  'CENTI.METRE': 'centimetres',
  '$.METRE': 'metres',
  INCH: 'inches',
}

export interface StepFacts {
  info: NonNullable<ModelData['info']>
  root?: ModelNode
}

export function stepFacts(bytes: Uint8Array): StepFacts {
  const products = new Map<number, string>()
  const formations = new Map<number, number>()
  const definitions = new Map<number, number>()
  const uses: [number, number][] = []
  let solids = 0
  let faces = 0
  let unit: string | null = null
  const decoder = new TextDecoder()

  let i = Math.max(0, find(bytes, 'DATA;'))
  const end = bytes.length
  while (i < end) {
    i = bytes.indexOf(HASH, i)
    if (i < 0) break
    let id = 0
    for (i++; i < end && bytes[i] >= 48 && bytes[i] <= 57; i++) id = id * 10 + bytes[i] - 48
    while (i < end && bytes[i] <= 32) i++
    if (bytes[i] === EQUALS) i++
    while (i < end && bytes[i] <= 32) i++
    const start = i
    let type = ''
    if (INITIALS.has(bytes[i])) {
      while (i < end && bytes[i] > OPEN) i++
      if (i - start < 64) type = ascii(bytes, start, i)
    }
    const complex = bytes[start] === OPEN
    const body = i
    for (let quoted = false; i < end; i++) {
      const c = bytes[i]
      if (c === QUOTE) quoted = !quoted
      else if (c === SEMICOLON && !quoted) break
    }
    if (complex && !unit && i - start < 400) unit = lengthUnit(ascii(bytes, start, i))
    if (!WANTED.has(type)) continue
    if (FACES.has(type)) faces++
    else if (SOLIDS.has(type)) solids++
    else {
      const fields = split(decoder.decode(bytes.subarray(body, i)))
      if (type === 'PRODUCT') products.set(id, plain(fields[1]) || plain(fields[0]))
      else if (FORMATIONS.has(type)) formations.set(id, reference(fields[2]))
      else if (type === 'PRODUCT_DEFINITION') definitions.set(id, reference(fields[2]))
      else uses.push([reference(fields[3]), reference(fields[4])])
    }
  }

  const name = (definition: number) => products.get(formations.get(definitions.get(definition) ?? -1) ?? -1) ?? ''
  const { root, leaves } = tree(uses, name)
  const count = (label: string, value: number) => (value ? [{ label, value: value.toLocaleString() }] : [])
  return {
    info: [
      ...(unit ? [{ label: 'File units', value: unit }] : []),
      ...count('Components', leaves),
      ...count('Solids', solids),
      ...count('Faces', faces),
    ],
    root,
  }
}

function tree(uses: [number, number][], name: (definition: number) => string) {
  const children = new Map<number, number[]>()
  const used = new Set<number>()
  for (const [parent, child] of uses) {
    children.set(parent, [...(children.get(parent) ?? []), child])
    used.add(child)
  }
  let nodes = 0
  let leaves = 0
  const walk = (definition: number, depth: number): ModelNode => {
    nodes++
    const below = depth < MAX_DEPTH ? (children.get(definition) ?? []) : []
    if (!below.length) leaves++
    const node: ModelNode = { name: name(definition), parts: [], children: [] }
    for (const child of below) if (nodes < MAX_NODES) node.children.push(walk(child, depth + 1))
    if (depth > 0 && node.children.length === 1 && !node.children[0].children.length) node.children = []
    return node
  }
  const tops = [...children.keys()].filter((definition) => !used.has(definition)).map((top) => walk(top, 0))
  if (!tops.length) return { leaves: 0 }
  return { root: tops.length === 1 ? tops[0] : { name: '', parts: [], children: tops }, leaves }
}

function find(bytes: Uint8Array, text: string) {
  const codes = Array.from(text, (c) => c.charCodeAt(0))
  for (let i = bytes.indexOf(codes[0]); i >= 0; i = bytes.indexOf(codes[0], i + 1))
    if (codes.every((code, k) => bytes[i + k] === code)) return i
  return -1
}

function ascii(bytes: Uint8Array, start: number, end: number) {
  let text = ''
  for (let i = start; i < end; i++) text += String.fromCharCode(bytes[i])
  return text
}

function lengthUnit(record: string) {
  if (!record.includes('LENGTH_UNIT')) return null
  const si = /SI_UNIT\s*\(\s*(?:\.(\w+)\.|(\$))\s*,\s*\.(\w+)\./.exec(record)
  const named = /CONVERSION_BASED_UNIT\s*\(\s*'(\w+)/.exec(record)
  if (si) return UNITS[`${si[1] ?? '$'}.${si[3]}`] ?? null
  return named ? (UNITS[named[1].toUpperCase()] ?? null) : null
}

function split(body: string) {
  const fields: string[] = []
  let depth = 0
  let quoted = false
  let from = 0
  for (let i = 0; i < body.length; i++) {
    const c = body.charCodeAt(i)
    if (c === QUOTE) quoted = !quoted
    else if (quoted) continue
    else if (c === OPEN && ++depth === 1) from = i + 1
    else if ((c === CLOSE && --depth === 0) || (c === COMMA && depth === 1)) {
      fields.push(body.slice(from, i).trim())
      from = i + 1
    }
  }
  return fields
}

function reference(field = '') {
  return field.startsWith('#') ? Number(field.slice(1)) : -1
}

function plain(field = '') {
  return field
    .replace(/^'|'$/g, '')
    .replace(/''/g, "'")
    .replace(/\\X2\\([0-9A-F]+)\\X0\\/g, (_, hex: string) =>
      String.fromCharCode(...(hex.match(/.{4}/g) ?? []).map((code) => parseInt(code, 16))),
    )
    .replace(/\\X\\([0-9A-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\\\/g, '\\')
    .trim()
}
