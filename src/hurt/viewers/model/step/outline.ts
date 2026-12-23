import { MISSING, bodyText, refsOf, splitArgs, typeFlags, writeStep, type StepRecords } from './records'
import { MAX_PLACEHOLDERS, PLACEHOLDER_IDS, placeholderRecords } from './placeholder'

export interface StepShape {
  item: number
  shells: number[]
  context: number
}

const SOLIDS = ['MANIFOLD_SOLID_BREP', 'BREP_WITH_VOIDS', 'FACETED_BREP']
const SURFACES = ['SHELL_BASED_SURFACE_MODEL']
const SHELLS = ['CLOSED_SHELL', 'OPEN_SHELL']
const STRUCTURE = [
  'APPLICATION_PROTOCOL_DEFINITION',
  'CONTEXT_DEPENDENT_SHAPE_REPRESENTATION',
  'NEXT_ASSEMBLY_USAGE_OCCURRENCE',
  'PRODUCT_DEFINITION',
  'PRODUCT_DEFINITION_WITH_ASSOCIATED_DOCUMENTS',
  'PRODUCT_RELATED_PRODUCT_CATEGORY',
  'SHAPE_DEFINITION_REPRESENTATION',
  'SHAPE_REPRESENTATION_RELATIONSHIP',
]
const STYLES = ['STYLED_ITEM', 'OVER_RIDING_STYLED_ITEM', 'CONTEXT_DEPENDENT_OVER_RIDING_STYLED_ITEM']
const STYLE_LISTS = ['MECHANICAL_DESIGN_GEOMETRIC_PRESENTATION_REPRESENTATION', 'DRAUGHTING_MODEL']
const UNUSUAL = [
  'CARTESIAN_TRANSFORMATION_OPERATOR_3D',
  'NON_MANIFOLD_SURFACE_SHAPE_REPRESENTATION',
  'PRESENTATION_STYLE_BY_CONTEXT',
  'DOCUMENT_FILE',
]
const RELATIONSHIP = '(REPRESENTATION_RELATIONSHIP'

export class Unsplittable extends Error {}

function startsWith({ bytes, bodies }: StepRecords, record: number, text: string) {
  let at = bodies[record]
  for (let i = 0; i < text.length; i++, at++) {
    while (i > 0 && bytes[at] <= 32) at++
    if (bytes[at] !== text.charCodeAt(i)) return false
  }
  return true
}

// STYLED_ITEM(name,(styles),item), OVER_RIDING_STYLED_ITEM(name,(styles),item,overridden) and
// CONTEXT_DEPENDENT_OVER_RIDING_STYLED_ITEM(name,(styles),item,overridden,(context))
function styledRefs(records: StepRecords, style: number) {
  const refs = refsOf(records, style)
  const name = records.names[records.types[style]]
  const after = name === 'STYLED_ITEM' ? 1 : name === 'OVER_RIDING_STYLED_ITEM' ? 2 : 0
  const at = after ? refs.length - after : refsIn(splitArgs(bodyText(records, style))[1] ?? '')
  return { styles: refs.subarray(0, at), item: refs[at] ?? MISSING }
}

const refsIn = (text: string) => text.split('#').length - 1

export const coloursOf = (records: StepRecords) => (style: number) =>
  [...styledRefs(records, style).styles].filter((ref) => ref !== MISSING)

export function styleRecord(records: StepRecords, style: number, target?: number) {
  const { styles, item } = styledRefs(records, style)
  const list = [...styles].filter((ref) => ref !== MISSING).map((ref) => `#${records.ids[ref]}`)
  return `#${records.ids[style]}=STYLED_ITEM('',(${list}),#${target ?? records.ids[item]});\n`
}

export function findShapes(records: StepRecords) {
  const { count, types, names, ids } = records
  if (names.some((name) => UNUSUAL.includes(name))) throw new Unsplittable('Unusual structure')
  const structure = typeFlags(records, STRUCTURE)
  const solids = typeFlags(records, SOLIDS)
  const surfaces = typeFlags(records, SURFACES)
  const shellTypes = typeFlags(records, SHELLS)
  const styles = typeFlags(records, STYLES)
  const styleLists = typeFlags(records, STYLE_LISTS)
  const representation = Uint8Array.from(names, (name) => (name.endsWith('REPRESENTATION') ? 1 : 0))

  const kept = new Uint8Array(count)
  const contexts = new Map<number, number>()
  const items: number[] = []
  const stack: number[] = []
  const keep = (root: number) => {
    stack.push(root)
    while (stack.length > 0) {
      const record = stack.pop()!
      if (record === MISSING || kept[record]) continue
      kept[record] = 1
      const type = types[record]
      if (solids[type] || surfaces[type]) {
        items.push(record)
        continue
      }
      const refs = refsOf(records, record)
      for (const ref of refs) stack.push(ref)
      if (!representation[type] || refs.length === 0) continue
      const context = refs[refs.length - 1]
      for (const ref of refs)
        if (ref !== MISSING && (solids[types[ref]] || surfaces[types[ref]])) contexts.set(ref, context)
    }
  }
  for (let i = 0; i < count; i++)
    if (structure[types[i]] || (types[i] === 0 && startsWith(records, i, RELATIONSHIP))) keep(i)

  items.sort((a, b) => a - b)
  const shapes: StepShape[] = []
  const shells: { shape: number; shell: number }[] = []
  const owner = new Map<number, number>()
  for (const item of items) {
    const refs = refsOf(records, item)
    const own = surfaces[types[item]] ? [...refs] : [refs[0]]
    const context = contexts.get(item)
    if (context === undefined || own.length === 0) throw new Unsplittable('A shape without a context')
    for (const shell of own) {
      if (shell === MISSING || !shellTypes[types[shell]] || owner.has(shell)) throw new Unsplittable('Unusual shell')
      owner.set(shell, shells.length)
      shells.push({ shape: shapes.length, shell })
      kept[shell] = 1
    }
    shapes.push({ item, shells: own, context })
  }

  const faceStyles = new Map<number, number[]>()
  const lists: number[] = []
  for (let i = 0; i < count; i++) {
    if (styleLists[types[i]]) {
      const refs = refsOf(records, i)
      if (refs.length === 0 || refs[refs.length - 1] === MISSING) continue
      keep(refs[refs.length - 1])
      lists.push(i)
    }
    if (!styles[types[i]]) continue
    const target = styledRefs(records, i).item
    if (target === MISSING) continue
    if (kept[target]) keep(i)
    else {
      const others = faceStyles.get(target)
      if (others) others.push(i)
      else faceStyles.set(target, [i])
    }
  }

  if (items.length !== shapes.length || shells.length > MAX_PLACEHOLDERS) throw new Unsplittable('Unusual styles')

  const write = (size: number) => {
    let next = records.maxId + 1
    let extra = ''
    const wanted = kept.slice()
    for (const list of lists) {
      const refs = refsOf(records, list)
      const left = [...refs].filter((ref) => ref !== MISSING && styles[types[ref]] && kept[ref])
      const context = refs[refs.length - 1]
      if (left.length === 0 || !kept[context]) continue
      extra += `#${ids[list]}=${names[types[list]]}('',(${left.map((ref) => `#${ids[ref]}`)}),#${ids[context]});\n`
    }
    shells.forEach(({ shape, shell }, index) => {
      wanted[shell] = 0
      extra += placeholderRecords(
        names[types[shell]],
        ids[shell],
        next,
        index,
        size,
        !surfaces[types[shapes[shape].item]],
      )
      next += PLACEHOLDER_IDS
    })
    for (const { item, shells: own } of shapes) {
      if (names[types[item]] === 'MANIFOLD_SOLID_BREP' || surfaces[types[item]]) continue
      wanted[item] = 0
      const [name] = splitArgs(bodyText(records, item))
      extra += `#${ids[item]}=MANIFOLD_SOLID_BREP(${name},#${ids[own[0]]});\n`
    }
    const list: number[] = []
    for (let i = 0; i < count; i++) if (wanted[i]) list.push(i)
    return writeStep(records, Uint32Array.from(list), extra)
  }
  return { shapes, shells, faceStyles, write }
}
