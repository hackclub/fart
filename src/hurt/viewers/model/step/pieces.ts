import { writeStep, type StepRecords } from './records'
import { styleRecord, type StepShape } from './outline'
import type { ShapeRecords } from './shapes'

export interface Piece {
  shapes: number[]
  bytes: number
}

const PIECE_BYTES = 1e6
const PIECE_SHAPES = 200

export function planPieces(shapes: { bytes: number }[], wanted: number[], target = PIECE_BYTES): Piece[] {
  const bySize = [...wanted].sort((a, b) => shapes[b].bytes - shapes[a].bytes)
  const pieces: Piece[] = []
  let open: Piece | null = null
  for (const shape of bySize) {
    const { bytes } = shapes[shape]
    if (!open || open.bytes + bytes > target || open.shapes.length === PIECE_SHAPES) {
      open = { shapes: [], bytes: 0 }
      pieces.push(open)
    }
    open.shapes.push(shape)
    open.bytes += bytes
  }
  return pieces
}

export const PIECE_PRODUCT_IDS = 6

export interface PieceStart {
  product: number
  definition: number
  next: number
  text: string
}

export function pieceStart(id: number): PieceStart {
  return {
    product: id + 1,
    definition: id + 2,
    next: id + 3,
    text:
      `#${id}=APPLICATION_CONTEXT('');\n` +
      `#${id + 1}=PRODUCT_CONTEXT('',#${id},'mechanical');\n` +
      `#${id + 2}=PRODUCT_DEFINITION_CONTEXT('part definition',#${id},'design');\n`,
  }
}

export const pieceProduct = (
  { product, definition }: PieceStart,
  at: number,
  name: number,
  item: number,
  context: number,
) =>
  `#${at}=PRODUCT('${name}','${name}','',(#${product}));\n` +
  `#${at + 1}=PRODUCT_DEFINITION_FORMATION('','',#${at});\n` +
  `#${at + 2}=PRODUCT_DEFINITION('','',#${at + 1},#${definition});\n` +
  `#${at + 3}=PRODUCT_DEFINITION_SHAPE('','',#${at + 2});\n` +
  `#${at + 4}=SHAPE_REPRESENTATION('',(#${item}),#${context});\n` +
  `#${at + 5}=SHAPE_DEFINITION_REPRESENTATION(#${at + 3},#${at + 4});\n`

// A STEP file with one product for each of the piece's shapes, named by the shape's number.
export function writePiece(records: StepRecords, shapes: StepShape[], parts: ShapeRecords[], piece: Piece) {
  const { ids, count } = records
  const start = pieceStart(records.maxId + 1)
  let next = start.next
  let extra = start.text
  const wanted: number[] = []
  const seen = new Uint8Array(piece.shapes.length > 1 ? count : 0)
  for (const index of piece.shapes) {
    const { item, context } = shapes[index]
    const { records: own, styled } = parts[index]
    for (const record of own) {
      if (seen.length > 0) {
        if (seen[record]) continue
        seen[record] = 1
      }
      wanted.push(record)
    }
    extra += pieceProduct(start, next, index, ids[item], ids[context])
    next += PIECE_PRODUCT_IDS
    extra += styled.map((style) => styleRecord(records, style)).join('')
  }
  return writeStep(records, Uint32Array.from(wanted), extra)
}
