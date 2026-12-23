import type { PDFDataRangeTransport } from 'pdfjs-dist'
import type { FileSource, HurtFile } from '../types'

const WORTH_IT_BYTES = 2 * 1024 * 1024
export const RANGE_CHUNK = 256 * 1024
const RANGED_BYTES = 4 * 1024 * 1024

// Hands pdf.js the pieces it asks for while the rest of the file is still downloading, so the first page doesn't wait
// for the last. Some files need most of their bytes before they open, so past a few megabytes, or if the host won't
// serve pieces, it waits for the whole file instead of downloading it twice.
export function pdfRanges(
  { PDFDataRangeTransport: Transport }: { PDFDataRangeTransport: typeof PDFDataRangeTransport },
  source: FileSource,
  file: HurtFile,
  whole: Promise<ArrayBuffer>,
  signal: AbortSignal,
) {
  const url = file.size > WORTH_IT_BYTES ? source.rawUrl?.(file.path) : undefined
  if (!url) return null
  let bytes: ArrayBuffer | null = null
  let left = RANGED_BYTES
  void whole.then(
    (all) => (bytes = all),
    () => undefined,
  )
  const piece = async (begin: number, end: number) => {
    if (!bytes && end - begin <= left) {
      left -= end - begin
      const headers = { Range: `bytes=${begin}-${end - 1}` }
      const response = await fetch(url, { credentials: 'omit', headers, signal }).catch(() => null)
      if (response?.status === 206) {
        const data = await response.arrayBuffer().catch(() => null)
        if (data?.byteLength === end - begin) return data
      }
      left = 0
      void response?.body?.cancel().catch(() => undefined)
    }
    return (await whole).slice(begin, end)
  }
  const transport = new Transport(file.size, null)
  transport.requestDataRange = (begin, end) => {
    piece(begin, end).then(
      (data) => signal.aborted || transport.onDataRange(begin, new Uint8Array(data)),
      () => undefined,
    )
  }
  return transport
}
