import { MISSING, typeFlags, type StepRecords } from './records'

// The records a shape is made of, in a repeatable order. Two shapes with the same key differ in numbers at most.
export interface ShapeRecords {
  records: Uint32Array
  bytes: number
  faces: number
  styled: number[]
  key: string
}

const HASH = 35
const QUOTE = 39
const isDigit = (c: number) => c >= 48 && c <= 57
const isName = (c: number) => (c >= 65 && c <= 90) || c === 95 || isDigit(c)
const isNumber = (c: number) => isDigit(c) || c === 43 || c === 45 || c === 46 || c === 69 || c === 101

export function shapeWalker(
  records: StepRecords,
  styles: Map<number, number[]>,
  coloursOf: (style: number) => number[],
  allowance = 4,
) {
  const { bytes, count, types, bodies, starts, ends, refs, refAt } = records
  const seen = new Uint32Array(count)
  const order = new Uint32Array(count)
  const face = typeFlags(records, ['ADVANCED_FACE', 'FACE_SURFACE'])
  let list = new Uint32Array(1 << 12)
  let stamp = 0
  let budget = count * allowance

  return (roots: number[]): ShapeRecords => {
    stamp++
    let length = 0
    let size = 0
    let faces = 0
    const styled: number[] = []
    let h1 = 0x811c9dc5
    let h2 = 0x9e3779b9
    const mix = (value: number) => {
      h1 = Math.imul(h1 ^ value, 0x01000193)
      h2 = Math.imul(h2 ^ value, 0x5bd1e995)
      h2 ^= h2 >>> 15
    }
    const visit = (record: number) => {
      if (record === MISSING) return mix(0x7fffffff)
      if (seen[record] !== stamp) {
        seen[record] = stamp
        order[record] = length
        if (length === list.length) {
          const next = new Uint32Array(length * 2)
          next.set(list)
          list = next
        }
        list[length++] = record
      }
      mix(order[record])
    }
    for (const root of roots) visit(root)
    for (let at = 0; at < length; at++) {
      const record = list[at]
      size += ends[record] - starts[record]
      if (face[types[record]]) faces++
      let ref = refAt[record]
      const end = ends[record]
      let p = bodies[record]
      while (p < end) {
        const c = bytes[p++]
        if (c === QUOTE) {
          while (bytes[p] !== QUOTE) p++
          p++
        } else if (c === HASH) {
          visit(refs[ref++])
          while (isDigit(bytes[p])) p++
        } else if (c === 45 || c === 43 || isDigit(c)) {
          mix(HASH)
          while (isNumber(bytes[p])) p++
        } else if (isName(c)) {
          mix(c)
          while (isName(bytes[p])) mix(bytes[p++])
        } else if (c > 32) mix(c)
      }
      for (const style of styles.get(record) ?? []) {
        styled.push(style)
        mix(0x55555555)
        for (const root of coloursOf(style)) visit(root)
      }
    }
    budget -= length
    if (budget < 0) throw new Error('The shapes share too many records')
    return { records: list.slice(0, length), bytes: size, faces, styled, key: `${length}|${h1 >>> 0}|${h2 >>> 0}` }
  }
}

// Reads the numbers of a record one after another, leaving out strings and references.
export function numberReader({ bytes, bodies, ends }: StepRecords) {
  let p = 0
  let end = 0
  const open = (record: number) => {
    p = bodies[record]
    end = ends[record]
    while (isName(bytes[p])) p++
  }
  const next = () => {
    for (; p < end; p++) {
      const c = bytes[p]
      if (c === QUOTE) while (bytes[++p] !== QUOTE);
      else if (c === HASH) while (isDigit(bytes[p + 1])) p++
      else if (isName(c) && !isDigit(c)) while (isName(bytes[p + 1])) p++
      else if (isDigit(c) || c === 45 || c === 43) break
    }
    if (p >= end) return NaN
    const negative = bytes[p] === 45
    if (negative || bytes[p] === 43) p++
    let value = 0
    let scale = 0
    let exponent = 0
    for (; ; p++) {
      const c = bytes[p]
      if (isDigit(c)) {
        value = value * 10 + c - 48
        if (scale) scale *= 10
      } else if (c === 46 && !scale) scale = 1
      else break
    }
    if (bytes[p] === 69 || bytes[p] === 101) {
      p++
      const down = bytes[p] === 45
      if (down || bytes[p] === 43) p++
      for (; isDigit(bytes[p]); p++) exponent = exponent * 10 + bytes[p] - 48
      if (down) exponent = -exponent
    }
    const size = (value / (scale || 1)) * (exponent ? 10 ** exponent : 1)
    return negative ? -size : size
  }
  return { open, next }
}

export type Vector = [number, number, number]

export function pointReader(records: StepRecords) {
  const { open, next } = numberReader(records)
  return (record: number): Vector => {
    open(record)
    return [next() || 0, next() || 0, next() || 0]
  }
}
