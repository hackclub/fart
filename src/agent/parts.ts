import type { ModelData, ModelNode, ModelPart } from '../hurt/viewers/model/analyze'

// Part names tell electronics from mechanical parts the same way Fabricate's STEP inspector does: KiCad and
// EasyEDA footprint, component and reference names mean electronics, a thin "PCB"/"board" means the board.
const PCB = /(?<![a-z])pcba?(?![a-z])/i
const BOARD = /(?<![a-z])board(?![a-z])/i
const HARDWARE =
  /(?<![a-z])(?:screws?|bolts?|nuts?|washers?|standoffs?|spacers?|rivets?|magnets?|inserts?|keycaps?|stabili[sz]ers?)(?![a-z])|(?<![a-z])M[1-8](?:[.,]\d)?\s*[x×]\s*\d|(?<![a-z])(?:ISO|DIN)\s?\d{3,5}/i
const FOOTPRINT =
  /^(?:[RCLDFQ]_?\d{4}|SOT|TSOT|VSSOP|HTSSOP|UQFN|VQFN|WQFN|SON|USON|LGA|DPAK|D2PAK|SC-?70|HC-?49|XTAL|SOD|SOIC|SOP|SSOP|TSSOP|MSOP|QFN|LQFN|DFN|QFP|LQFP|TQFP|BGA|WLCSP|DIP|PDIP|TO-?\d|SMA|SMB|SMC|MELF|PinHeader|PinSocket|Pin_?Header|Conn|JST|Molex|TerminalBlock|RP2040|RP2350|STM32|ATmega|ATtiny|nRF|CH340|CH32|Crystal|Oscillator|Fuse|Polyfuse|Inductor|Ferrite|MountingHole|TestPoint|Jumper|U\.?FL|IPEX|Hirose|Diode|Transistor|Mosfet|Regulator|WS2812B?|SK6812)(?:[_\-\s.(<\d~]|$)/i
const COMPONENT =
  /^(?:LED|USB|Micro_?USB|SW|Kailh|MX|Cherry|Gateron|ESP32|ESP-?\d|Raspberry_?Pi_?Pico|Seeed|XIAO|Arduino|Buzzer|Speaker|Battery|BatteryHolder|Bat|Relay|OLED|Encoder|RotaryEncoder|Potentiometer|Trimmer|Antenna|Audio_?Jack|Jack|Barrel|SD_?Card|MicroSD|Module|Sensor|Mic)(?:[_\-\s.(<\d~]|$)/i
const PASSIVE = /^(?:[RCLD]|CP|LED)_/
const REFERENCE = /^(?:R|C|L|D|U|Q|J|P|SW|S|K|F|Y|X|BZ|BT|LED|IC|CN|FB|TP|RV|VR|M|H|LS|MK|JP)\d{1,3}(?:[~\s(<]|$)/

export type Category = 'board' | 'electronics' | 'hardware' | 'mechanical'
export const CATEGORIES: Category[] = ['board', 'electronics', 'hardware', 'mechanical']

export interface PartIndex {
  paths: string[][]
  // The assembly nodes above each part, outermost first, for telling apart instances that share a name.
  trails: ModelNode[][]
  categories: Category[]
  groups: number[]
}

export function indexParts(model: ModelData): PartIndex {
  const paths: string[][] = model.parts.map(() => [])
  const trails: ModelNode[][] = model.parts.map(() => [])
  const walk = (node: ModelNode, trail: string[], nodes: ModelNode[]) => {
    const here = node.name ? [...trail, node.name] : trail
    const hereNodes = node.name ? [...nodes, node] : nodes
    for (const part of node.parts)
      if (paths[part] && paths[part].length === 0) {
        paths[part] = here
        trails[part] = hereNodes
      }
    for (const child of node.children) walk(child, here, hereNodes)
  }
  walk(model.root, [], [])
  const shared = new Map<Float32Array, number>()
  const groups = model.parts.map((part, id) => {
    const first = shared.get(part.position)
    if (first !== undefined) return first
    shared.set(part.position, id)
    return id
  })
  return { paths, trails, categories: model.parts.map((part, id) => categorize(part, paths[id])), groups }
}

function categorize(part: ModelPart, path: string[]): Category {
  const names = [part.name, ...path.slice(-2)].map((name) => name.trim()).filter(Boolean)
  const [dx, dy, dz] = size(part)
  const sorted = [dx, dy, dz].sort((a, b) => a - b)
  const thin = sorted[2] > 0 && sorted[0] / sorted[2] < 0.06 && sorted[1] / sorted[2] > 0.2
  if (names.some((name) => PCB.test(name) || BOARD.test(name)) && thin) return 'board'
  if (names.some((name) => HARDWARE.test(name))) return 'hardware'
  if (names.some((name) => PASSIVE.test(name) || FOOTPRINT.test(name) || COMPONENT.test(name) || REFERENCE.test(name)))
    return 'electronics'
  if (names.some((name) => PCB.test(name))) return 'board'
  return 'mechanical'
}

export function size(part: ModelPart): [number, number, number] {
  const b = part.bounds
  return [b[3] - b[0], b[4] - b[1], b[5] - b[2]]
}

export type Selector = number | string | (number | string)[]

// Numbers are part ids; text matches a part's name or assembly path (case ignored), `category:<name>` a category,
// `group:<id>` every copy of a part, and `*` everything.
export function select(model: ModelData, index: PartIndex, selector: Selector | undefined | null) {
  const found = new Set<number>()
  const missed: string[] = []
  for (const item of selector == null ? [] : Array.isArray(selector) ? selector : [selector]) {
    const before = found.size
    if (typeof item === 'number' || /^#?\d+$/.test(String(item).trim())) {
      const id = Number(String(item).replace('#', ''))
      if (id >= 0 && id < model.parts.length) found.add(id)
    } else {
      const text = String(item).trim().toLowerCase()
      if (text === '*' || text === 'all') model.parts.forEach((_, id) => found.add(id))
      else if (text.startsWith('category:')) {
        const category = text.slice('category:'.length).trim()
        index.categories.forEach((c, id) => c.startsWith(category) && found.add(id))
      } else if (text.startsWith('group:')) {
        const group = index.groups[Number(text.slice('group:'.length))]
        if (group !== undefined) index.groups.forEach((g, id) => g === group && found.add(id))
      } else
        model.parts.forEach((part, id) => {
          if (part.name.toLowerCase().includes(text) || index.paths[id].join(' / ').toLowerCase().includes(text))
            found.add(id)
        })
    }
    if (found.size === before && !(typeof item === 'number' && found.has(item))) missed.push(String(item))
  }
  return { ids: [...found], missed }
}

const GENERIC = /^(?:body|solid|part|mesh|shape|object|component|brep)?[\s_-]*\d*$/i

// A part's name, with the component it belongs to when the name alone says nothing ("Body1").
export function partLabel(name: string, path: string[]) {
  const owner = path[path.length - 1]
  if (!GENERIC.test(name.trim()) || !owner) return name || '(unnamed)'
  return name ? `${owner} / ${name}` : owner
}
