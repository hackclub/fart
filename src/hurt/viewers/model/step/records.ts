export const MISSING = 0xffffffff
export const COMPLEX = 0

export interface StepRecords {
  bytes: Uint8Array
  header: Uint8Array
  count: number
  ids: Uint32Array
  starts: Uint32Array
  bodies: Uint32Array
  ends: Uint32Array
  types: Uint16Array
  names: string[]
  refs: Uint32Array
  refAt: Uint32Array
  maxId: number
}

const HASH = 35
const QUOTE = 39
const OPEN = 40
const CLOSE = 41
const COMMA = 44
const SLASH = 47
const SEMICOLON = 59
const EQUALS = 61

const isDigit = (c: number) => c >= 48 && c <= 57
const isName = (c: number) => (c >= 65 && c <= 90) || c === 95 || isDigit(c)

function grown(array: Uint32Array, size: number) {
  const next = new Uint32Array(size)
  next.set(array)
  return next
}

function dataStart(bytes: Uint8Array) {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 1 << 20))
  const match = /ENDSEC\s*;\s*DATA\s*;/.exec(head.replace(/\/\*[\s\S]*?\*\//g, (comment) => ' '.repeat(comment.length)))
  if (!match) throw new Error('No data section')
  return match.index + match[0].length
}

export function readRecords(bytes: Uint8Array): StepRecords {
  const start = dataStart(bytes)
  const length = bytes.length
  let room = Math.ceil(length / 48) + 16
  let ids = new Uint32Array(room)
  let starts = new Uint32Array(room)
  let bodies = new Uint32Array(room)
  let ends = new Uint32Array(room)
  let typeOf = new Uint32Array(room)
  let refAt = new Uint32Array(room + 1)
  let refs = new Uint32Array(Math.ceil(length / 20) + 16)
  const names = ['']
  const codes = new Map<number, number>()
  let count = 0
  let used = 0
  let maxId = 0
  let p = start

  const skipBlank = () => {
    for (;;) {
      const c = bytes[p]
      if (c <= 32) p++
      else if (c === SLASH && bytes[p + 1] === 42) skipComment()
      else return
    }
  }
  const skipComment = () => {
    p += 2
    while (p < length && !(bytes[p] === 42 && bytes[p + 1] === SLASH)) p++
    p += 2
  }

  for (;;) {
    skipBlank()
    if (bytes[p] !== HASH) break
    const from = p++
    let id = 0
    for (let c = bytes[p]; isDigit(c); c = bytes[++p]) id = id * 10 + c - 48
    skipBlank()
    if (bytes[p] !== EQUALS) throw new Error('Unexpected record')
    p++
    skipBlank()
    const body = p
    let code = COMPLEX
    if (bytes[p] !== OPEN) {
      let hash = 0
      for (let c = bytes[p]; isName(c); c = bytes[++p]) hash = (Math.imul(hash, 31) + c) | 0
      const known = codes.get(hash)
      if (known === undefined) {
        code = names.push(String.fromCharCode(...bytes.subarray(body, p))) - 1
        codes.set(hash, code)
      } else code = known
      if (p === body || p - body !== names[code].length) throw new Error('Unexpected record type')
    }
    if (count === room) {
      room = Math.ceil(room * 1.5)
      ids = grown(ids, room)
      starts = grown(starts, room)
      bodies = grown(bodies, room)
      ends = grown(ends, room)
      typeOf = grown(typeOf, room)
      refAt = grown(refAt, room + 1)
    }
    refAt[count] = used
    for (;;) {
      const c = bytes[p++]
      if (c === SEMICOLON) break
      if (c === QUOTE) {
        while (bytes[p] !== QUOTE && p < length) p++
        p++
      } else if (c === HASH) {
        let ref = 0
        for (let d = bytes[p]; isDigit(d); d = bytes[++p]) ref = ref * 10 + d - 48
        if (used === refs.length) refs = grown(refs, Math.ceil(used * 1.5))
        refs[used++] = ref
      } else if (c === SLASH && bytes[p] === 42) {
        p--
        skipComment()
      } else if (c === undefined) throw new Error('The file ends inside a record')
    }
    ids[count] = id
    starts[count] = from
    bodies[count] = body
    ends[count] = p
    typeOf[count] = code
    count++
    if (id > maxId) maxId = id
  }
  if (count === 0 || maxId > Math.max(1e7, count * 32)) throw new Error('Unusual record numbers')
  const tail = new TextDecoder('latin1').decode(bytes.subarray(p, p + 4096))
  if (!/^ENDSEC\s*;\s*END-ISO-10303-21\s*;/.test(tail)) throw new Error('Unusual sections')

  refAt[count] = used
  const ordinals = new Uint32Array(maxId + 1).fill(MISSING)
  for (let i = 0; i < count; i++) {
    if (ordinals[ids[i]] !== MISSING) throw new Error('Repeated record number')
    ordinals[ids[i]] = i
  }
  for (let i = 0; i < used; i++) refs[i] = refs[i] <= maxId ? ordinals[refs[i]] : MISSING
  return {
    bytes,
    header: bytes.subarray(0, start),
    count,
    ids: ids.subarray(0, count),
    starts: starts.subarray(0, count),
    bodies: bodies.subarray(0, count),
    ends: ends.subarray(0, count),
    types: Uint16Array.from(typeOf.subarray(0, count)),
    names,
    refs: refs.subarray(0, used),
    refAt: refAt.subarray(0, count + 1),
    maxId,
  }
}

export function typeFlags({ names }: StepRecords, wanted: Iterable<string>) {
  const set = new Set(wanted)
  return Uint8Array.from(names, (name) => (set.has(name) ? 1 : 0))
}

export function refsOf({ refs, refAt }: StepRecords, record: number) {
  return refs.subarray(refAt[record], refAt[record + 1])
}

export function bodyText({ bytes, bodies, ends }: StepRecords, record: number) {
  const body = bytes.subarray(bodies[record], ends[record] - 1)
  return body.length > 4096 ? new TextDecoder('latin1').decode(body) : String.fromCharCode(...body)
}

export function splitArgs(text: string) {
  const args: string[] = []
  let depth = 0
  let from = text.indexOf('(') + 1
  for (let i = from; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c === QUOTE) i = text.indexOf("'", i + 1)
    else if (c === OPEN) depth++
    else if (c === CLOSE && depth-- === 0) {
      args.push(text.slice(from, i).trim())
      break
    } else if (c === COMMA && depth === 0) {
      args.push(text.slice(from, i).trim())
      from = i + 1
    }
    if (i < 0) break
  }
  return args
}

export function writeStep(records: StepRecords, wanted: Uint32Array, extra: string) {
  const { bytes, starts, ends, header } = records
  const sorted = wanted.slice().sort()
  const ranges: number[] = []
  let size = header.length + 1
  for (let i = 0; i < sorted.length; ) {
    const first = sorted[i]
    let last = first
    while (++i < sorted.length && sorted[i] === last + 1) last++
    ranges.push(starts[first], ends[last])
    size += ends[last] - starts[first] + 1
  }
  const tail = new TextEncoder().encode(`${extra}ENDSEC;\nEND-ISO-10303-21;\n`)
  const out = new Uint8Array(size + tail.length)
  let at = 0
  const put = (part: Uint8Array) => {
    out.set(part, at)
    at += part.length
  }
  put(header)
  out[at++] = 10
  for (let i = 0; i < ranges.length; i += 2) {
    put(bytes.subarray(ranges[i], ranges[i + 1]))
    out[at++] = 10
  }
  put(tail)
  return out
}
