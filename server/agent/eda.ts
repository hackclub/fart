import { posix } from 'node:path'
import { AgentError } from './browser.ts'
import { readBytes, type Opened } from './repo.ts'

// Reads KiCad boards and schematics as text (they are S-expressions) and sums them up for a reviewer.

type Node = string | Node[]
const MB = 1024 * 1024
const FILE_LIMIT = 60 * MB
const MAX_SHEETS = 60

export function parseSexpr(text: string): Node[] {
  const root: Node[] = []
  const stack: Node[][] = [root]
  let i = 0
  const n = text.length
  while (i < n) {
    const c = text.charCodeAt(i)
    if (c === 40) {
      const list: Node[] = []
      stack[stack.length - 1].push(list)
      stack.push(list)
      i++
    } else if (c === 41) {
      if (stack.length > 1) stack.pop()
      i++
    } else if (c === 34) {
      let j = i + 1
      let out = ''
      let start = j
      while (j < n) {
        const d = text.charCodeAt(j)
        if (d === 92) {
          out += text.slice(start, j) + (text[j + 1] === 'n' ? '\n' : text[j + 1])
          j += 2
          start = j
        } else if (d === 34) break
        else j++
      }
      stack[stack.length - 1].push(out + text.slice(start, j))
      i = j + 1
    } else if (c <= 32) i++
    else {
      let j = i
      while (j < n) {
        const d = text.charCodeAt(j)
        if (d <= 32 || d === 40 || d === 41) break
        j++
      }
      stack[stack.length - 1].push(text.slice(i, j))
      i = j
    }
  }
  return root
}

const head = (node: Node) => (Array.isArray(node) && typeof node[0] === 'string' ? node[0] : null)
const children = (node: Node, name: string) =>
  Array.isArray(node) ? (node.filter((c) => head(c) === name) as Node[][]) : []
const child = (node: Node, name: string) => children(node, name)[0] ?? null
const value = (node: Node | null, index = 1) =>
  Array.isArray(node) && typeof node[index] === 'string' ? (node[index] as string) : null
const num = (node: Node | null, index = 1) => {
  const v = value(node, index)
  return v === null ? null : Number(v)
}
const xy = (node: Node | null) => (node ? [Number(value(node, 1)), Number(value(node, 2))] : null)
const property = (node: Node, name: string) =>
  value(children(node, 'property').find((p) => value(p, 1) === name) ?? null, 2)
const fixed = (v: number, digits = 2) => (Number.isFinite(v) ? Number(v.toFixed(digits)).toString() : '?')

async function readText(opened: Opened, path: string) {
  const { bytes } = await readBytes(opened, path, FILE_LIMIT)
  return bytes.toString('utf8')
}

function companions(opened: Opened, path: string) {
  const stem = path.replace(/\.(kicad_pcb|kicad_sch|kicad_pro)$/i, '')
  const has = (p: string) => opened.snapshot.files.some((f) => f.path === p)
  return {
    board: has(`${stem}.kicad_pcb`) ? `${stem}.kicad_pcb` : null,
    schematic: has(`${stem}.kicad_sch`) ? `${stem}.kicad_sch` : null,
  }
}

export async function edaInfo(opened: Opened, path: string, detail: { footprints?: boolean; nets?: boolean }) {
  if (!/\.(kicad_pcb|kicad_sch|kicad_pro)$/i.test(path))
    throw new AgentError(
      'pcb_info reads KiCad designs (.kicad_pro, .kicad_pcb, .kicad_sch). For EasyEDA, Altium, EAGLE, Fritzing or gerbers use view_file, which draws them the way FART does.',
    )
  const { board, schematic } = companions(opened, path)
  const lines: string[] = []
  let boardRefs: Map<string, { value: string; footprint: string }> | null = null
  let schematicRefs: Map<string, { value: string; footprint: string; dnp: boolean; onBoard: boolean }> | null = null
  if (board) {
    const result = boardSummary(parseSexpr(await readText(opened, board)), detail)
    lines.push(`Board: ${board}`, ...result.lines)
    boardRefs = result.refs
  } else lines.push('No .kicad_pcb with the same name.')
  if (schematic) {
    const result = await schematicSummary(opened, schematic)
    lines.push('', `Schematic: ${schematic}`, ...result.lines)
    schematicRefs = result.refs
  } else lines.push('', 'No .kicad_sch with the same name.')
  if (boardRefs && schematicRefs) lines.push('', ...parity(boardRefs, schematicRefs))
  return lines.join('\n')
}

function boardSummary(tree: Node[], detail: { footprints?: boolean; nets?: boolean }) {
  const pcb = tree.find((n) => head(n) === 'kicad_pcb')
  if (!pcb) throw new AgentError("That file isn't a KiCad board.")
  const lines: string[] = []
  const version = value(child(pcb, 'version'))
  const generator = [value(child(pcb, 'generator')), value(child(pcb, 'generator_version'))].filter(Boolean).join(' ')
  lines.push(`Format ${version ?? '?'}${generator ? `, saved by ${generator}` : ''}.`)
  const title = child(pcb, 'title_block')
  if (title) {
    const bits = ['title', 'rev', 'date', 'company']
      .map((k) => [k, value(child(title, k))] as const)
      .filter(([, v]) => v)
    if (bits.length) lines.push(`Title block: ${bits.map(([k, v]) => `${k} ${JSON.stringify(v)}`).join(', ')}.`)
  }

  const layers = (child(pcb, 'layers') ?? []).slice(1) as Node[]
  const copper = layers.filter(
    (l) => /\.Cu$/.test(value(l, 1) ?? '') && /signal|power|mixed|jumper/.test(value(l, 2) ?? ''),
  )
  const thickness = num(child(child(pcb, 'general') ?? [], 'thickness'))
  lines.push(
    `${copper.length} copper layers (${copper.map((l) => value(l, 1)).join(', ')})${thickness ? `, ${thickness} mm thick` : ''}.`,
  )

  // Board outline from every Edge.Cuts shape, including ones inside footprints.
  const xs: number[] = []
  const ys: number[] = []
  const edges: number[][] = []
  let outlineShapes = 0
  const place = (origin: number[] | null, angle: number) => (p: number[]) => {
    if (!origin) return p
    const a = (-angle * Math.PI) / 180
    return [origin[0] + p[0] * Math.cos(a) - p[1] * Math.sin(a), origin[1] + p[0] * Math.sin(a) + p[1] * Math.cos(a)]
  }
  // The shape's outline as segments, in board coordinates.
  const outline = (shape: Node[], origin: number[] | null, angle: number) => {
    const kind = head(shape) ?? ''
    const to = place(origin, angle)
    const start = xy(child(shape, 'start'))
    const end = xy(child(shape, 'end'))
    const mid = xy(child(shape, 'mid'))
    let points: number[][] = []
    let closed = false
    if (kind.endsWith('rect') && start && end) {
      points = [start, [end[0], start[1]], end, [start[0], end[1]]]
      closed = true
    } else if (kind.endsWith('circle')) {
      const c = xy(child(shape, 'center'))
      if (c && end) {
        const r = Math.hypot(end[0] - c[0], end[1] - c[1])
        points = Array.from({ length: 16 }, (_, i) => [
          c[0] + r * Math.cos((i * Math.PI) / 8),
          c[1] + r * Math.sin((i * Math.PI) / 8),
        ])
        closed = true
      }
    } else if (kind.endsWith('arc') && start && end) points = mid ? [start, mid, end] : [start, end]
    else if (kind.endsWith('poly') || kind.endsWith('curve')) {
      for (const pts of children(shape, 'pts')) for (const p of children(pts, 'xy')) points.push(xy(p)!)
      closed = kind.endsWith('poly')
    } else if (start && end) points = [start, end]
    points = points.map(to)
    const segments: number[][] = []
    for (let i = 0; i + 1 < points.length; i++) segments.push([...points[i], ...points[i + 1]])
    if (closed && points.length > 2) segments.push([...points[points.length - 1], ...points[0]])
    return { points, segments }
  }
  const addShape = (shape: Node[], origin: number[] | null, angle: number) => {
    if (value(child(shape, 'layer')) !== 'Edge.Cuts') return
    outlineShapes++
    const { points, segments } = outline(shape, origin, angle)
    edges.push(...segments)
    for (const [x, y] of points) {
      xs.push(x)
      ys.push(y)
    }
  }
  const connectors: { reference: string; label: string; points: number[][] }[] = []
  for (const node of pcb)
    if (Array.isArray(node) && /^gr_(line|arc|rect|circle|poly|curve)$/.test(head(node) ?? '')) addShape(node, null, 0)

  // KiCad 10 names nets inline, (net "GND"); older boards number them, (net 3 "GND"), with a table at the top.
  const netNames = new Map(
    children(pcb, 'net')
      .filter((n) => value(n, 2) !== null)
      .map((n) => [value(n, 1)!, value(n, 2)!]),
  )
  const netOf = (node: Node) => {
    const net = child(node, 'net')
    if (!net) return null
    const first = value(net, 1)
    const second = value(net, 2)
    if (second !== null) return second
    if (first === null) return null
    return /^\d+$/.test(first) ? (netNames.get(first) ?? null) : first
  }
  const footprints = children(pcb, 'footprint').concat(children(pcb, 'module'))
  const refs = new Map<string, { value: string; footprint: string }>()
  const rows: string[] = []
  let smd = 0
  let tht = 0
  let back = 0
  const padNets = new Map<string, Set<string>>()
  for (const fp of footprints) {
    const at = xy(child(fp, 'at')) ?? [0, 0]
    const angle = num(child(fp, 'at'), 3) ?? 0
    for (const node of fp)
      if (Array.isArray(node) && /^fp_(line|arc|rect|circle|poly|curve)$/.test(head(node) ?? ''))
        addShape(node, at, angle)
    const reference =
      property(fp, 'Reference') ??
      value(children(fp, 'fp_text').find((t) => value(t, 1) === 'reference') ?? null, 2) ??
      '?'
    const val =
      property(fp, 'Value') ?? value(children(fp, 'fp_text').find((t) => value(t, 1) === 'value') ?? null, 2) ?? ''
    const name = value(fp, 1) ?? ''
    const layer = value(child(fp, 'layer')) ?? ''
    const attr = (child(fp, 'attr') ?? []).slice(1).join(' ')
    if (/smd/.test(attr)) smd++
    if (/through_hole/.test(attr)) tht++
    if (layer.startsWith('B.')) back++
    for (const pad of children(fp, 'pad')) {
      const net = netOf(pad)
      if (net) padNets.set(net, (padNets.get(net) ?? new Set()).add(reference))
    }
    if (!reference.startsWith('#')) refs.set(reference, { value: val, footprint: name })
    if (PORT.test(`${name} ${val}`) && !/pin_?header|pinheader|jst|molex|socket_?strip/i.test(name)) {
      const points: number[][] = []
      for (const node of fp)
        if (Array.isArray(node) && /^fp_(line|arc|rect|circle|poly)$/.test(head(node) ?? '')) {
          const layer = value(child(node, 'layer')) ?? ''
          if (/CrtYd$/.test(layer)) points.push(...outline(node, at, angle).points)
        }
      if (!points.length)
        for (const pad of children(fp, 'pad')) {
          const p = xy(child(pad, 'at'))
          if (p) points.push(place(at, angle)(p))
        }
      if (points.length) connectors.push({ reference, label: `${val || name} (${name})`, points })
    }
    rows.push(
      `${reference} | ${val} | ${name} | ${layer.startsWith('B.') ? 'back' : 'front'} | ${fixed(at[0])}, ${fixed(at[1])}${attr ? ` | ${attr}` : ''}`,
    )
  }
  if (xs.length) {
    const w = Math.max(...xs) - Math.min(...xs)
    const h = Math.max(...ys) - Math.min(...ys)
    lines.push(`Board outline (Edge.Cuts, ${outlineShapes} shapes): ${fixed(w)} × ${fixed(h)} mm.`)
  } else lines.push('No board outline on Edge.Cuts.')
  lines.push(`${footprints.length} footprints: ${smd} SMD, ${tht} through-hole, ${back} on the back.`)
  if (connectors.length && edges.length) {
    lines.push(
      'Connectors and dev boards against the board edge (courtyard, nearest side; a plug usually needs the connector at or over the edge, unless a cable or the case reaches in):',
    )
    for (const c of connectors.slice(0, 20)) {
      const gap = edgeGap(c.points, edges)
      if (gap === null) continue
      lines.push(
        `- ${c.reference} ${c.label}: ${gap.distance <= 0 ? `reaches the edge (${fixed(-gap.distance)} mm over)` : `${fixed(gap.distance)} mm inside`}, towards ${gap.side}.`,
      )
    }
  }

  const segments = children(pcb, 'segment')
  const arcs = children(pcb, 'arc')
  const vias = children(pcb, 'via')
  const zones = children(pcb, 'zone')
  const byLayer = new Map<string, number>()
  const widths = new Map<string, number>()
  let angled = 0
  let orthogonal = 0
  let diagonal = 0
  let tiny = 0
  const routedNets = new Set<string>()
  for (const seg of segments) {
    const s = xy(child(seg, 'start'))
    const e = xy(child(seg, 'end'))
    if (!s || !e) continue
    const length = Math.hypot(e[0] - s[0], e[1] - s[1])
    const layer = value(child(seg, 'layer')) ?? '?'
    byLayer.set(layer, (byLayer.get(layer) ?? 0) + length)
    const width = fixed(num(child(seg, 'width')) ?? 0, 3)
    widths.set(width, (widths.get(width) ?? 0) + 1)
    const net = netOf(seg)
    if (net) routedNets.add(net)
    if (length < 0.05) {
      tiny++
      continue
    }
    const deg = ((Math.atan2(e[1] - s[1], e[0] - s[0]) * 180) / Math.PI + 360) % 90
    if (deg < 0.5 || deg > 89.5) orthogonal++
    else if (Math.abs(deg - 45) < 0.5) diagonal++
    else angled++
  }
  for (const arc of arcs) {
    const net = netOf(arc)
    if (net) routedNets.add(net)
  }
  for (const via of vias) {
    const net = netOf(via)
    if (net) routedNets.add(net)
  }
  const zoneNets = new Set(zones.map((z) => value(child(z, 'net_name')) ?? netOf(z) ?? '').filter(Boolean))
  zoneNets.forEach((n) => routedNets.add(n))
  const total = [...byLayer.values()].reduce((a, b) => a + b, 0)
  lines.push(
    `Routing: ${segments.length} track segments${arcs.length ? ` and ${arcs.length} arcs` : ''}, ${fixed(total / 10, 1)} cm in all (${[...byLayer].map(([l, v]) => `${l} ${fixed(v / 10, 1)} cm`).join(', ') || 'none'}), ${vias.length} vias, ${zones.length} zones${zoneNets.size ? ` (nets ${[...zoneNets].join(', ')})` : ''}.`,
  )
  const counted = orthogonal + diagonal + angled
  if (counted)
    lines.push(
      `Track angles: ${pct(orthogonal, counted)} horizontal or vertical, ${pct(diagonal, counted)} at 45°, ${pct(angled, counted)} at other angles${tiny ? `; ${tiny} segments shorter than 0.05 mm` : ''}. Any-angle tracks are typical of some autorouters; hand routing in KiCad is almost always 0/45/90°. That is a hint, not proof.`,
    )
  if (widths.size)
    lines.push(
      `Track widths (mm × segments): ${[...widths]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([w, c]) => `${w}×${c}`)
        .join(', ')}.`,
    )

  const multi = [...padNets].filter(([name, set]) => set.size >= 2 && name && !/^unconnected-/i.test(name))
  const unrouted = multi.filter(([name]) => !routedNets.has(name))
  const allNets = new Set([...netNames.values(), ...padNets.keys()].filter((n) => n && !/^unconnected-/i.test(n)))
  lines.push(`${allNets.size} nets; ${multi.length} connect two or more parts.`)
  if (unrouted.length)
    lines.push(
      `Nets joining 2+ parts with no track, via or zone on them (${unrouted.length}): ${unrouted
        .slice(0, 30)
        .map(([n, s]) => `${n} (${[...s].slice(0, 4).join(', ')})`)
        .join('; ')}. kicad_checks lists unconnected items exactly.`,
    )
  else if (multi.length) lines.push('Every net joining 2+ parts has some track, via or zone.')

  const texts = children(pcb, 'gr_text')
    .map((t) => value(t, 1))
    .filter((t): t is string => !!t && t.trim().length > 0)
  if (texts.length)
    lines.push(
      `Board text: ${texts
        .slice(0, 25)
        .map((t) => JSON.stringify(t))
        .join(', ')}.`,
    )
  const images = children(pcb, 'image').length
  if (images) lines.push(`${images} embedded images (logos or artwork).`)

  if (detail.footprints !== false) {
    lines.push('', 'Footprints (reference | value | footprint | side | position mm | attributes):')
    const sorted = rows.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    lines.push(...sorted.slice(0, 400))
    if (sorted.length > 400) lines.push(`… ${sorted.length - 400} more`)
  }
  if (detail.nets) {
    lines.push('', 'Nets (name: parts):')
    for (const [name, set] of [...padNets].sort((a, b) => b[1].size - a[1].size).slice(0, 300))
      lines.push(`${name || '(no name)'}: ${[...set].join(', ')}${routedNets.has(name) ? '' : ' (no tracks)'}`)
  }
  return { lines, refs }
}

const PORT =
  /usb|type[-_ ]?c|barrel|dc[-_ ]?(jack|socket|power)|(?<![a-z])(micro[-_ ]?b|mini[-_ ]?b|jack|trrs|trs|xlr|pico|nano|sd[-_ ]?card|tf[-_ ]?card)(?![a-z])|audio|pj-?\d|rj-?45|ethernet|hdmi|micro[-_ ]?sd|xiao|devkit|arduino|pro[-_ ]?micro|teensy|blackpill/i

// How far a footprint's extent is from the board edge along the four axis directions; negative when it sticks out.
function edgeGap(points: number[][], edges: number[][]) {
  const xs = points.map((p) => p[0])
  const ys = points.map((p) => p[1])
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]
  const cx = (x0 + x1) / 2
  const cy = (y0 + y1) / 2
  let best: { distance: number; side: string } | null = null
  for (const [dx, dy, half, side] of [
    [1, 0, (x1 - x0) / 2, '+X (right)'],
    [-1, 0, (x1 - x0) / 2, '-X (left)'],
    [0, 1, (y1 - y0) / 2, '+Y (bottom)'],
    [0, -1, (y1 - y0) / 2, '-Y (top)'],
  ] as const) {
    let t = Infinity
    for (const [ax, ay, bx, by] of edges) {
      const ex = bx - ax
      const ey = by - ay
      const den = dx * ey - dy * ex
      if (Math.abs(den) < 1e-12) continue
      const s = ((ax - cx) * ey - (ay - cy) * ex) / den
      const u = ((ax - cx) * dy - (ay - cy) * dx) / den
      if (s > 0 && u >= 0 && u <= 1) t = Math.min(t, s)
    }
    if (t === Infinity) continue
    const distance = t - half
    if (!best || distance < best.distance) best = { distance, side }
  }
  return best
}

const pct = (part: number, whole: number) => `${Math.round((part / whole) * 100)}%`

async function schematicSummary(opened: Opened, root: string) {
  const lines: string[] = []
  const refs = new Map<string, { value: string; footprint: string; dnp: boolean; onBoard: boolean }>()
  const seen = new Set<string>()
  const queue = [root]
  const sheets: string[] = []
  const labels = new Set<string>()
  const extraFields = new Map<string, number>()
  let wires = 0
  let noConnects = 0
  let generator = ''
  while (queue.length && seen.size < MAX_SHEETS) {
    const path = queue.shift()!
    if (seen.has(path)) continue
    seen.add(path)
    let text: string
    try {
      text = await readText(opened, path)
    } catch {
      lines.push(`Couldn't read sheet ${path}.`)
      continue
    }
    const sch = parseSexpr(text).find((n) => head(n) === 'kicad_sch')
    if (!sch) continue
    sheets.push(path)
    if (!generator)
      generator = [value(child(sch, 'generator')), value(child(sch, 'generator_version'))].filter(Boolean).join(' ')
    wires += children(sch, 'wire').length
    noConnects += children(sch, 'no_connect').length
    for (const kind of ['label', 'global_label', 'hierarchical_label'])
      for (const l of children(sch, kind)) labels.add(value(l, 1) ?? '')
    for (const sheet of children(sch, 'sheet')) {
      const file = property(sheet, 'Sheetfile') ?? property(sheet, 'Sheet file')
      if (file) queue.push(posix.normalize(posix.join(posix.dirname(path), file.replaceAll('\\', '/'))))
    }
    for (const symbol of children(sch, 'symbol')) {
      const lib = value(child(symbol, 'lib_id')) ?? ''
      let reference = property(symbol, 'Reference') ?? '?'
      // Hierarchical designs keep each instance's real reference under instances.
      const instance = child(child(child(child(symbol, 'instances') ?? [], 'project') ?? [], 'path') ?? [], 'reference')
      if (value(instance) && !value(instance)!.includes('?')) reference = value(instance)!
      if (lib.startsWith('power:') || reference.startsWith('#')) continue
      const unit = num(child(symbol, 'unit')) ?? 1
      if (unit > 1 && refs.has(reference)) continue
      for (const p of children(symbol, 'property')) {
        const name = value(p, 1) ?? ''
        if (
          !['Reference', 'Value', 'Footprint', 'Datasheet', 'Description', 'ki_keywords', 'ki_fp_filters'].includes(
            name,
          ) &&
          value(p, 2)
        )
          extraFields.set(name, (extraFields.get(name) ?? 0) + 1)
      }
      refs.set(reference, {
        value: property(symbol, 'Value') ?? '',
        footprint: property(symbol, 'Footprint') ?? '',
        dnp: value(child(symbol, 'dnp')) === 'yes',
        onBoard: value(child(symbol, 'on_board')) !== 'no',
      })
    }
  }
  lines.push(
    `${sheets.length} sheet${sheets.length === 1 ? '' : 's'}${generator ? `, saved by ${generator}` : ''}: ${sheets.join(', ')}.`,
  )
  lines.push(`${refs.size} parts, ${wires} wires, ${labels.size} net labels, ${noConnects} no-connect flags.`)
  const missingFootprint = [...refs].filter(([, r]) => !r.footprint && r.onBoard).map(([ref]) => ref)
  if (missingFootprint.length) lines.push(`Parts with no footprint assigned: ${missingFootprint.join(', ')}.`)
  if (extraFields.size)
    lines.push(`Extra fields on symbols: ${[...extraFields].map(([k, v]) => `${k} (${v})`).join(', ')}.`)
  if (labels.size) lines.push(`Net labels: ${[...labels].filter(Boolean).slice(0, 60).join(', ')}.`)

  const groups = new Map<string, string[]>()
  for (const [ref, r] of refs) {
    const key = `${r.value} | ${r.footprint}${r.dnp ? ' | DNP' : ''}`
    groups.set(key, [...(groups.get(key) ?? []), ref])
  }
  lines.push('', 'Schematic BOM (qty | refs | value | footprint):')
  for (const [key, list] of [...groups].sort((a, b) => b[1].length - a[1].length).slice(0, 200)) {
    list.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    lines.push(`${list.length} | ${list.join(', ')} | ${key}`)
  }
  return { lines, refs }
}

function parity(
  board: Map<string, { value: string; footprint: string }>,
  schematic: Map<string, { value: string; footprint: string; dnp: boolean; onBoard: boolean }>,
) {
  const lines = ['Schematic ↔ board:']
  const missingOnBoard = [...schematic].filter(([ref, r]) => r.onBoard && !board.has(ref)).map(([ref]) => ref)
  const notInSchematic = [...board.keys()].filter(
    (ref) => !schematic.has(ref) && !/^(H|MH|TP|FID|LOGO|G|REF)\d*/i.test(ref),
  )
  const differ = [...schematic]
    .filter(
      ([ref, r]) =>
        board.has(ref) &&
        (board.get(ref)!.value !== r.value || (r.footprint && board.get(ref)!.footprint !== r.footprint)),
    )
    .map(
      ([ref, r]) =>
        `${ref} (schematic ${r.value}/${r.footprint || '-'}, board ${board.get(ref)!.value}/${board.get(ref)!.footprint})`,
    )
  if (!missingOnBoard.length && !notInSchematic.length && !differ.length)
    lines.push('Every schematic part is on the board with the same value and footprint.')
  if (missingOnBoard.length) lines.push(`In the schematic but not on the board: ${missingOnBoard.join(', ')}.`)
  if (notInSchematic.length) lines.push(`On the board but not in the schematic: ${notInSchematic.join(', ')}.`)
  if (differ.length) lines.push(`Different value or footprint: ${differ.slice(0, 40).join('; ')}.`)
  return lines
}

export interface SchematicPart {
  reference: string
  value: string
  lib: string
  sheet: string
  datasheet: string | null
  fields: Record<string, string>
}

// Every placed part in the repository's schematics with its fields, for finding datasheets.
export async function schematicParts(opened: Opened) {
  const sheets = opened.snapshot.files
    .filter((f) => /\.kicad_sch$/i.test(f.path) && !/(^|\/)[^/]*(backups?|autosave|history)[^/]*\//i.test(f.path))
    .slice(0, MAX_SHEETS)
  const parts = new Map<string, SchematicPart>()
  for (const sheet of sheets) {
    let sch: Node | undefined
    try {
      sch = parseSexpr(await readText(opened, sheet.path)).find((n) => head(n) === 'kicad_sch')
    } catch {
      continue
    }
    if (!sch) continue
    const libDatasheets = new Map<string, string>()
    for (const symbol of children(child(sch, 'lib_symbols') ?? [], 'symbol')) {
      const link = property(symbol, 'Datasheet')
      if (link && link !== '~') libDatasheets.set(value(symbol) ?? '', link)
    }
    for (const symbol of children(sch, 'symbol')) {
      const lib = value(child(symbol, 'lib_id')) ?? ''
      let reference = property(symbol, 'Reference') ?? '?'
      const instance = child(child(child(child(symbol, 'instances') ?? [], 'project') ?? [], 'path') ?? [], 'reference')
      if (value(instance) && !value(instance)!.includes('?')) reference = value(instance)!
      if (lib.startsWith('power:') || reference.startsWith('#') || parts.has(reference)) continue
      const fields = Object.fromEntries(
        children(symbol, 'property')
          .map((p) => [value(p, 1) ?? '', (value(p, 2) ?? '').trim()])
          .filter(([k, v]) => k && v && v !== '~'),
      )
      parts.set(reference, {
        reference,
        value: fields.Value ?? '',
        lib,
        sheet: sheet.path,
        datasheet: fields.Datasheet ?? libDatasheets.get(lib) ?? null,
        fields,
      })
    }
  }
  return { sheets: sheets.length, parts: [...parts.values()] }
}
