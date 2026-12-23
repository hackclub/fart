import type { ModelPart } from './analyze'
import { meshParams, partsFromOcct, unmeshed, type Occt } from './occt'

export interface BodyJob {
  format: 'step' | 'brep'
  data: string | Uint8Array
  label?: string
  colours?: (number | null)[] | null
}

export interface MeshedBody {
  parts: ModelPart[]
  failed: number
}

export function meshBody(reader: Occt, { format, data, label, colours }: BodyJob): MeshedBody | null {
  const content = typeof data === 'string' ? new TextEncoder().encode(data) : data
  const params = meshParams(content.byteLength)
  const result = format === 'brep' ? reader.ReadBrepFile(content, params) : reader.ReadStepFile(content, params)
  if (!result.success) return null
  const failed = unmeshed(result)
  return { parts: partsFromOcct(result, label, colours).parts, failed }
}
