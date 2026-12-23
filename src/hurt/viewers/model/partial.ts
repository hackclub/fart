import type { ModelData, ModelNode, ModelPart, ModelPartial, ModelPreview } from './analyze'

const FLUSH_MS = 150

export type OnPartial = (partial: ModelPartial) => void

export interface PartialModel {
  model: ModelData
  ids: Map<number, number>
  waiting: string[]
  total: number | null
  preview: ModelPreview | null
}

export function mergePartial(into: ModelPartial, { parts, ...rest }: ModelPartial): ModelPartial {
  const merged = { ...into, ...rest }
  if (parts?.length) merged.parts = [...(into.parts ?? []), ...parts]
  return merged
}

// Each of the `expected` items is keyed by its index. Items that turn into several parts take keys past `expected`.
export function partialSender(partial: OnPartial, expected: number) {
  let parts: NonNullable<ModelPartial['parts']> = []
  let last = performance.now()
  let extra = expected
  const settle = (ahead = 0) => {
    if (!parts.length || performance.now() - last + ahead < FLUSH_MS) return
    partial({ parts, total: Math.max(expected, extra) })
    parts = []
    last = performance.now()
  }
  return {
    add(index: number, items: ModelPart[], hidden = false, more = false) {
      items.forEach((part, i) => parts.push({ key: i || more ? extra++ : index, part, ...(hidden && { hidden }) }))
    },
    settle,
  }
}

export function partialModel(sent: ModelPartial): PartialModel {
  const ids = new Map<number, number>()
  const parts: ModelPart[] = []
  const hidden: number[] = []
  for (const { key, part, hidden: off } of sent.parts ?? []) {
    if (ids.has(key)) continue
    ids.set(key, parts.length)
    if (off) hidden.push(parts.length)
    parts.push(part)
  }
  const waiting: string[] = []
  const places = new Map(ids)
  const expect = (key: number, name: string) => {
    if (places.has(key)) return
    waiting.push(name)
    places.set(key, -waiting.length)
  }
  for (const { key, name } of sent.waiting ?? []) expect(key, name)
  const listed = new Set<number>()
  const place = (node: ModelNode): ModelNode => ({
    name: node.name,
    parts: node.parts.map((key) => {
      expect(key, '')
      const id = places.get(key)!
      listed.add(id)
      return id
    }),
    children: node.children.map(place),
  })
  const root = place(sent.root ?? { name: '', parts: [...places.keys()], children: [] })
  for (const id of ids.values()) if (!listed.has(id)) root.parts.push(id)
  return {
    model: { parts, root, unit: 'mm', upAxis: sent.upAxis ?? 'z', warnings: [], info: sent.info, hidden },
    ids,
    waiting,
    total: sent.total ?? null,
    preview: sent.preview ?? null,
  }
}

export function matchParts(shown: ModelPart[], final: ModelPart[]) {
  const shape = (part: ModelPart) => `${part.triangles}|${Array.from(part.bounds, (v) => v.toPrecision(5)).join()}`
  const free = new Map<string, number[]>()
  const offer = (key: string, id: number) => {
    const ids = free.get(key)
    if (ids) ids.push(id)
    else free.set(key, [id])
  }
  final.forEach((part, id) => {
    offer(`${part.name}|${shape(part)}`, id)
    offer(shape(part), id)
  })
  const taken = new Set<number>()
  const take = (key: string) => {
    const id = free.get(key)?.find((candidate) => !taken.has(candidate))
    if (id !== undefined) taken.add(id)
    return id
  }
  const matches = new Map<number, number>()
  for (const named of [true, false])
    shown.forEach((part, id) => {
      if (matches.has(id)) return
      const found = take(named ? `${part.name}|${shape(part)}` : shape(part))
      if (found !== undefined) matches.set(id, found)
    })
  return matches
}
