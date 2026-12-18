import { extractKiCad } from 'virtual:kicanvas-extract'
import { serveWorker, transferablesOf } from '../core/workers'
import { connect } from './connect'
import type { Board, Design } from './model'
import { readGerbers } from './formats/gerber'
import { readLibrePcb } from './formats/librepcb'
import { readFritzing } from '../viewers/fritzing/design'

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
  librepcb: async ({ files, title, board }, progress) => {
    progress('Reading the LibrePCB project')
    const sources = (files as Files).map(({ name, bytes, text }) => ({ name, text: text ?? decoder.decode(bytes) }))
    return done(readLibrePcb(sources, title as string, board as string | undefined))
  },
  fritzing: async ({ files, title }, progress) => {
    progress('Reading the Fritzing sketch')
    const [file] = files as Files
    const scenes = JSON.parse(file?.text ?? decoder.decode(file?.bytes))
    return done(readFritzing(scenes, title as string))
  },
  connect: async ({ board }, progress) => {
    progress('Working out what is connected')
    const result = connect(board as Board)
    return { result, transfer: transferablesOf(result) }
  },
})
