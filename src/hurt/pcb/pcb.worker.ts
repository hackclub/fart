import { extractKiCad } from 'virtual:kicanvas-extract'
import { serveWorker, transferablesOf } from '../core/workers'
import { connect } from './connect'
import type { Board, Design } from './model'
import { readGerbers } from './formats/gerber'
import { readEagle } from './formats/eagle'
import { readAltium } from './formats/altium'
import { readEasyEda } from './formats/easyeda'

type Files = { name: string; bytes?: ArrayBuffer; text?: string }[]

const decoder = new TextDecoder()

function done(design: Design) {
  return { result: design, transfer: transferablesOf(design) }
}

serveWorker({
  kicad: async ({ files }, progress) => {
    progress('Reading the KiCad files')
    const sources = (files as Files).map(({ name, bytes, text }) => ({ name, text: text ?? decoder.decode(bytes) }))
    return done(await extractKiCad(sources))
  },
  gerber: async ({ files, title }, progress) => {
    progress('Reading the Gerber files')
    const binary = (files as Files).map(({ name, bytes, text }) => ({
      name,
      bytes: bytes ?? (new TextEncoder().encode(text ?? '').buffer as ArrayBuffer),
    }))
    return done({ board: readGerbers(binary, title as string), schematic: null })
  },
  eagle: async ({ files }, progress) => {
    progress('Reading the Eagle files')
    const sources = (files as Files).map(({ name, bytes, text }) => ({ name, text: text ?? decoder.decode(bytes) }))
    return done(readEagle(sources))
  altium: async ({ files, title }, progress) => {
    progress('Reading the Altium files')
  easyeda: async ({ files }, progress) => {
    const binary = (files as Files).map(({ name, bytes, text }) => ({
      name,
      bytes: bytes ?? (new TextEncoder().encode(text ?? '').buffer as ArrayBuffer),
    }))
    try {
      return done(readAltium(binary, title as string))
    } catch (error) {
      if (error instanceof Error && error.constructor === Error) throw error
      throw new Error('This Altium file is damaged or uses a layout the viewer does not know.')
    }
    return done(await readEasyEda(binary, progress))
  },
  connect: async ({ board }, progress) => {
    progress('Working out what is connected')
    const result = connect(board as Board)
    return { result, transfer: transferablesOf(result) }
  },
})
