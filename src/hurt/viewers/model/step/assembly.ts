import { averageSize, frameReader, growBox } from './extent'
import type { StepShape } from './outline'
import { multiply, type Matrix } from './place'
import { MISSING, bodyText, refsOf, type StepRecords } from './records'

const IDENTITY: Matrix = Float64Array.from({ length: 16 }, (_, i) => (i % 5 === 0 ? 1 : 0))
const PREFIXES: Record<string, number> = { MICRO: 1e-3, MILLI: 1, CENTI: 10, DECI: 100, KILO: 1e6 }
const MAX_PLACES = 1e5

function inverse(m: Matrix) {
  const out = Float64Array.from([m[0], m[4], m[8], 0, m[1], m[5], m[9], 0, m[2], m[6], m[10], 0, 0, 0, 0, 1])
  for (let k = 0; k < 3; k++) out[12 + k] = -(m[k * 4] * m[12] + m[k * 4 + 1] * m[13] + m[k * 4 + 2] * m[14])
  return out
}

function lengthUnit(records: StepRecords, contexts: Set<number>) {
  let unit: number | null = null
  for (const context of contexts)
    for (const ref of refsOf(records, context)) {
      const text = ref === MISSING ? '' : bodyText(records, ref)
      if (!/\bLENGTH_UNIT\s*\(/.test(text)) continue
      const [, prefix] = /SI_UNIT\s*\(\s*(?:\$|\.(\w+)\.)\s*,\s*\.METRE\./.exec(text) ?? [null, 'none']
      const found = prefix ? PREFIXES[prefix] : 1000
      if (!found || (unit !== null && unit !== found)) return null
      unit = found
    }
  return unit
}

// Works out how large each root of the assembly is from its records alone, before OpenCascade has read the outline. It is
// a guess to start meshing with: null, or a wrong size, only costs time.
export function guessSizes(records: StepRecords, shapes: StepShape[], points: Float64Array[]) {
  const scale = lengthUnit(records, new Set(shapes.map(({ context }) => context)))
  if (scale === null) return null
  const { count, types, names } = records
  const frame = frameReader(records)
  const code = (name: string) => names.indexOf(name)
  const shapesOf = new Map<number, number[]>()
  const push = (map: Map<number, number[]>, key: number, value: number) => {
    const list = map.get(key)
    if (list) list.push(value)
    else map.set(key, [value])
  }
  const itemOf = new Map(shapes.map(({ item }, i) => [item, i]))
  const same = new Map<number, number[]>()
  const definitions: [number, number][] = []
  const parents: { parent: number; child: number; relation: number }[] = []
  const usage = code('NEXT_ASSEMBLY_USAGE_OCCURRENCE')
  const definition = code('SHAPE_DEFINITION_REPRESENTATION')
  const dependent = code('CONTEXT_DEPENDENT_SHAPE_REPRESENTATION')
  const relationship = code('SHAPE_REPRESENTATION_RELATIONSHIP')
  for (let i = 0; i < count; i++) {
    const type = types[i]
    const refs = refsOf(records, i)
    if (type === definition) definitions.push([refsOf(records, refs[0])[0], refs[1]])
    else if (type === relationship) {
      push(same, refs[0], refs[1])
      push(same, refs[1], refs[0])
    } else if (type === dependent) {
      const occurrence = refsOf(records, refs[1])[0]
      if (types[occurrence] !== usage) return null
      const [parent, child] = refsOf(records, occurrence)
      parents.push({ parent, child, relation: refs[0] })
    } else if (names[type].endsWith('REPRESENTATION'))
      for (const ref of refs) if (itemOf.has(ref)) push(shapesOf, i, itemOf.get(ref)!)
  }

  const products = new Map<number, Set<number>>()
  for (const [product, first] of definitions) {
    const reps = products.get(product) ?? new Set()
    products.set(product, reps)
    const stack = [first]
    while (stack.length > 0) {
      const rep = stack.pop()!
      if (reps.has(rep)) continue
      reps.add(rep)
      stack.push(...(same.get(rep) ?? []))
    }
  }
  const placement = (record: number): Matrix => {
    const { origin, x, y, z } = frame(record)
    return Float64Array.from([...x, 0, ...y, 0, ...z, 0, ...origin, 1])
  }
  const children = new Map<number, { child: number; matrix: Matrix }[]>()
  const used = new Set<number>()
  for (const { parent, child, relation } of parents) {
    const [first, , transform] = refsOf(records, relation)
    if (transform === undefined || transform === MISSING) return null
    const [one, two] = refsOf(records, transform)
    if (one === MISSING || two === undefined || two === MISSING) return null
    const [from, to] = products.get(child)?.has(first) ? [one, two] : [two, one]
    const list = children.get(parent) ?? []
    children.set(parent, list)
    list.push({ child, matrix: multiply(placement(to), inverse(placement(from))) })
    used.add(child)
  }

  const sizes = new Map<number, number>()
  let left = MAX_PLACES
  for (const root of products.keys()) {
    if (used.has(root)) continue
    const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
    const inside = new Set<number>()
    const visit = (product: number, matrix: Matrix, depth: number) => {
      if (--left < 0 || depth > 64) return
      for (const rep of products.get(product) ?? [])
        for (const shape of shapesOf.get(rep) ?? []) {
          inside.add(shape)
          growBox(box, points[shape], matrix, 1)
        }
      for (const { child, matrix: own } of children.get(product) ?? []) visit(child, multiply(matrix, own), depth + 1)
    }
    visit(root, IDENTITY, 0)
    if (left < 0) return null
    for (const shape of inside) if (!sizes.has(shape)) sizes.set(shape, averageSize(box) * scale)
  }
  return sizes
}
