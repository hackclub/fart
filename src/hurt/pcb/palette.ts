import type { BoardLayer } from './model'

// KiCad's default colour theme, so every format looks like the KiCad PCB editor and schematic editor.

export const BOARD_BACKGROUND = '#001023'
export const SCHEMATIC_BACKGROUND = '#f5f4ef'
export const SCHEMATIC_PAPER_EDGE = '#848484'

export const HOLE_COLORS = {
  via: '#ececec',
  plated: '#e3b72e',
  nonPlated: '#1ac4d2',
  hole: BOARD_BACKGROUND,
}

const INNER = [
  '#7fc87f',
  '#ce7d2c',
  '#4fcbcb',
  '#db628b',
  '#a7a5c6',
  '#28ccd9',
  '#e8b2a7',
  '#f2eda1',
  '#8dcb81',
  '#ed7c33',
  '#5bc3eb',
  '#f76f8e',
  '#a7a5c6',
  '#28ccd9',
  '#e8b2a7',
  '#f2eda1',
]

const NAMED: Record<string, [string, number]> = {
  'F.Cu': ['#c83434', 1],
  'B.Cu': ['#4d7fc4', 1],
  'F.Mask': ['#d864ff', 0.4],
  'B.Mask': ['#02ffee', 0.4],
  'F.Paste': ['#b4a09a', 0.9],
  'B.Paste': ['#00c2c2', 0.9],
  'F.SilkS': ['#f2eda1', 1],
  'B.SilkS': ['#e8b2a7', 1],
  'F.Adhes': ['#840084', 1],
  'B.Adhes': ['#000084', 1],
  'F.Fab': ['#afafaf', 1],
  'B.Fab': ['#585d84', 1],
  'F.CrtYd': ['#ff26e2', 1],
  'B.CrtYd': ['#26e9ff', 1],
  'Edge.Cuts': ['#d0d2cd', 1],
  Margin: ['#ff26e2', 1],
  'Dwgs.User': ['#c2c2c2', 1],
  'Cmts.User': ['#5994dc', 1],
  'Eco1.User': ['#b4dbd2', 1],
  'Eco2.User': ['#d8c852', 1],
}

const USER = ['#c2c2c2', '#5994dc', '#b4dbd2', '#d8c852']

export function layerColor(layer: BoardLayer): { color: string; alpha: number } {
  const named = NAMED[layer.name]
  if (named) return { color: named[0], alpha: named[1] }
  const inner = /^In(\d+)\.Cu$/.exec(layer.name)
  if (inner) return { color: INNER[(Number(inner[1]) - 1) % INNER.length], alpha: 1 }
  const user = /^User\.(\d+)$/.exec(layer.name)
  if (user) return { color: USER[(Number(user[1]) - 1) % USER.length], alpha: 1 }
  return { color: '#c2c2c2', alpha: 1 }
}

const FRONT_ORDER = ['F.Fab', 'F.CrtYd', 'F.Paste', 'F.Adhes', 'F.SilkS', 'F.Mask', 'F.Cu']
const BACK_ORDER = FRONT_ORDER.map((name) => name.replace(/^F\./, 'B.'))
const BOTTOM_LAST = ['Dwgs.User', 'Cmts.User', 'Eco1.User', 'Eco2.User', 'Margin', 'Edge.Cuts']

function innerNumber(name: string) {
  return Number(/^In(\d+)\.Cu$/.exec(name)?.[1] ?? 0)
}

// Back-to-front drawing order for the side being looked at, like KiCanvas: the far side first, then inner copper, the
// near side's fab, silkscreen and mask with its copper on top, and the board edge over everything.
export function drawOrder(layers: BoardLayer[], fromBelow: boolean): number[] {
  const near = fromBelow ? BACK_ORDER : FRONT_ORDER
  const far = fromBelow ? FRONT_ORDER : BACK_ORDER
  const rank = (layer: BoardLayer) => {
    const name = layer.name
    const f = far.indexOf(name)
    if (f >= 0) return 100 + f
    if (layer.kind === 'copper' && layer.side === 'inner') {
      const n = innerNumber(name)
      return 200 + (fromBelow ? n : 100 - n)
    }
    const i = near.indexOf(name)
    if (i >= 0) return 400 + i
    const last = BOTTOM_LAST.indexOf(name)
    if (last >= 0) return 600 + last
    return 500
  }
  return layers
    .map((layer, index) => ({ index, rank: rank(layer) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ index }) => index)
}

const UI_KIND_ORDER = ['copper', 'mask', 'paste', 'silk', 'adhesive', 'fab', 'courtyard', 'edge', 'margin', 'user']

const STACK = [
  'F.SilkS',
  'F.Paste',
  'F.Mask',
  'F.Cu',
  'B.Cu',
  'B.Mask',
  'B.Paste',
  'B.SilkS',
  'Edge.Cuts',
  'F.Fab',
  'B.Fab',
  'F.CrtYd',
  'B.CrtYd',
  'F.Adhes',
  'B.Adhes',
  'Margin',
  'Dwgs.User',
  'Cmts.User',
  'Eco1.User',
  'Eco2.User',
]

// The layer list's order: the board's stack from the top silkscreen down to the bottom one, then the outline and the
// drawing-only layers.
export function listOrder(layers: BoardLayer[]): number[] {
  const sideRank = { top: 0, inner: 1, bottom: 2, none: 3 }
  const rank = (layer: BoardLayer) => {
    if (layer.kind === 'copper' && layer.side === 'inner') return STACK.indexOf('F.Cu') + innerNumber(layer.name) / 1000
    const i = STACK.indexOf(layer.name)
    if (i >= 0) return i
    const user = /^User\.(\d+)$/.exec(layer.name)
    if (user) return 100 + Number(user[1])
    return 1000 + UI_KIND_ORDER.indexOf(layer.kind) * 10 + sideRank[layer.side]
  }
  return layers
    .map((layer, index) => ({ index, rank: rank(layer) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ index }) => index)
}

const TITLES: Record<string, string> = {
  'F.Cu': 'Top Copper',
  'B.Cu': 'Bottom Copper',
  'F.Mask': 'Top Solder Mask',
  'B.Mask': 'Bottom Solder Mask',
  'F.Paste': 'Top Paste',
  'B.Paste': 'Bottom Paste',
  'F.SilkS': 'Top Silkscreen',
  'B.SilkS': 'Bottom Silkscreen',
  'F.Adhes': 'Top Adhesive',
  'B.Adhes': 'Bottom Adhesive',
  'F.Fab': 'Top Fabrication',
  'B.Fab': 'Bottom Fabrication',
  'F.CrtYd': 'Top Courtyard',
  'B.CrtYd': 'Bottom Courtyard',
  'Edge.Cuts': 'Board Outline',
  'Dwgs.User': 'User Drawings',
  'Cmts.User': 'User Comments',
  'Eco1.User': 'User Eco 1',
  'Eco2.User': 'User Eco 2',
}

// A layer's name in plain words, such as Top Copper for F.Cu or Inner 2 for In2.Cu.
export function layerTitle(layer: BoardLayer): string {
  const inner = /^In(\d+)\.Cu$/.exec(layer.name)
  if (inner) return `Inner ${inner[1]}`
  return TITLES[layer.name] ?? layer.name
}

// Matches KiCad's schematic editor colours, for formats that don't come through KiCanvas.
export const SCHEMATIC_COLORS = {
  wire: '#009600',
  bus: '#000084',
  junction: '#009600',
  noConnect: '#000084',
  body: '#840000',
  bodyFill: '#ffffc2',
  pin: '#840000',
  pinName: '#006464',
  pinNumber: '#a90000',
  reference: '#006464',
  value: '#006464',
  fields: '#840084',
  labelLocal: '#0f0f0f',
  labelGlobal: '#840000',
  labelHier: '#725600',
  note: '#0000c2',
  sheet: '#840000',
  sheetName: '#006464',
  sheetFile: '#725600',
  frame: '#840000',
}

// A layer colour moved towards white, for copper that is selected or connected to the selection.
export function brighten(color: string, amount = 0.45) {
  const n = parseInt(color.slice(1), 16)
  const mix = (c: number) => Math.round(c + (255 - c) * amount)
  return `rgb(${mix((n >> 16) & 255)}, ${mix((n >> 8) & 255)}, ${mix(n & 255)})`
}

export const HIGHLIGHT = '#ffffff'
export const HOVER = '#ffe082'
