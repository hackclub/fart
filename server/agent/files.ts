import { posix } from 'node:path'
import type { Snapshot } from '../http.ts'

// Groups a repository's files the way a hardware reviewer looks at them.
const GROUPS: [string, RegExp][] = [
  ['3D models (STEP/IGES)', /\.(step|stp|iges|igs|brep|brp)$/i],
  [
    'CAD sources',
    /\.(f3d|f3z|fcstd|sldprt|sldasm|x_t|x_b|xmt_txt|xmt_bin|ipt|iam|scad|shapr|skp|blend|3dm|catpart|catproduct|prt|asm|dwg)$/i,
  ],
  ['Meshes and print files', /\.(stl|3mf|obj|ply|glb|gltf|amf|gcode|bgcode)$/i],
  ['KiCad', /\.(kicad_pro|kicad_sch|kicad_pcb)$/i],
  ['Other PCB sources', /\.(epro|eprj|esch|epcb|brd|sch|schdoc|pcbdoc|prjpcb|fzz|lpp|lppz|fsch|fbrd)$/i],
  [
    'Gerbers and fab outputs',
    /\.(gbr|ger|gtl|gbl|gts|gbs|gto|gbo|gtp|gbp|gko|gm1|drl|xln)$|(^|\/)[^/]*(gerber|fab|jlc|pcbway)[^/]*\.(zip|rar|7z)$/i,
  ],
  ['BOMs and parts lists', /(^|\/)[^/]*(bom|parts?[ _-]?list)[^/]*\.(csv|tsv|xlsx|xls|ods|md|html)$|ibom[^/]*\.html$/i],
  [
    'Firmware and code',
    /\.(ino|c|cpp|cc|h|hpp|py|rs|go|ts|js|keymap|overlay|dts|dtsi|conf|yaml|yml|json|toml)$|(^|\/)(firmware|keymaps?|src|code)\//i,
  ],
  ['Documents', /\.(md|pdf|txt|rst|adoc|docx)$/i],
  ['Images', /\.(png|jpe?g|gif|webp|svg|bmp|avif|heic)$/i],
  ['Video', /\.(mp4|mov|webm|mkv)$/i],
  ['Drawings', /\.(dxf|svg|ai)$/i],
  ['Archives', /\.(zip|rar|7z|tar|tgz|gz)$/i],
]
const LIBRARY =
  /(^|\/)([^/]+\.(pretty|3dshapes)|libs?|librar(y|ies)|node_modules|\.git|[^/]*-?backups?|qmk_firmware|kmk_firmware[^/]*)(\/|$)/i
const ASSEMBLY = /assembl|asm|full|whole|complete|final|main|project|case/i

export function groupOf(path: string) {
  for (const [name, pattern] of GROUPS) if (pattern.test(path)) return name
  return 'Other'
}

export function isLibrary(path: string) {
  return LIBRARY.test(path)
}

const kb = (bytes: number) =>
  bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
    : bytes >= 1024
      ? `${Math.round(bytes / 1024)} KB`
      : `${bytes} B`

export function overview(snapshot: Snapshot) {
  const files = snapshot.files.filter((f) => !f.submodule)
  const lines = [
    `${snapshot.repo} at ${snapshot.sha}${snapshot.branch ? ` (default branch ${snapshot.branch})` : ''}: ${files.length} files${snapshot.truncated ? ' (the host cut the file list short)' : ''}.`,
  ]
  const submodules = snapshot.files.filter((f) => f.submodule)
  if (submodules.length)
    lines.push(`Git submodules (their files aren't here): ${submodules.map((f) => f.path).join(', ')}`)

  const readme = files
    .filter((f) => /(^|\/)readme(\.[a-z]+)?$/i.test(f.path))
    .sort((a, b) => a.path.split('/').length - b.path.split('/').length)[0]
  lines.push(readme ? `README: ${readme.path} (${kb(readme.size)})` : 'No README found.')

  const empty = files.filter((f) => f.size === 0 && !/(^|\/)\.(gitkeep|keep)$/.test(f.path))
  if (empty.length)
    lines.push(
      `Empty files (0 bytes, usually a failed export or upload): ${empty
        .slice(0, 20)
        .map((f) => f.path)
        .join(', ')}`,
    )
  const pointers = files.filter(
    (f) => f.size >= 120 && f.size <= 140 && /\.(step|stp|f3d|f3z|stl|3mf|kicad_pcb|zip|png|jpe?g|pdf)$/i.test(f.path),
  )
  if (pointers.length)
    lines.push(
      `Possibly Git LFS pointers (tiny design files; read_file shows the pointer): ${pointers
        .slice(0, 10)
        .map((f) => f.path)
        .join(', ')}`,
    )

  const grouped = new Map<string, typeof files>()
  const library: typeof files = []
  for (const file of files) {
    if (isLibrary(file.path)) {
      library.push(file)
      continue
    }
    const group = groupOf(file.path)
    grouped.set(group, [...(grouped.get(group) ?? []), file])
  }
  const order = [...GROUPS.map(([name]) => name), 'Other']
  for (const name of order) {
    const list = grouped.get(name)
    if (!list?.length) continue
    const shown = name === 'Firmware and code' || name === 'Images' || name === 'Other' ? 25 : 60
    lines.push('', `${name} (${list.length}):`)
    for (const file of list.slice(0, shown)) lines.push(`- ${file.path} (${kb(file.size)})`)
    if (list.length > shown) lines.push(`- … ${list.length - shown} more (list_files with contains or prefix)`)
  }
  if (library.length) lines.push('', `Library, backup and vendored folders: ${library.length} files, left out above.`)

  const steps = (grouped.get('3D models (STEP/IGES)') ?? []).filter((f) => /\.(step|stp)$/i.test(f.path))
  if (steps.length) {
    const main = steps
      .slice()
      .sort(
        (a, b) =>
          Number(ASSEMBLY.test(posix.basename(b.path))) - Number(ASSEMBLY.test(posix.basename(a.path))) ||
          b.size - a.size,
      )[0]
    lines.push('', `Likely main model: ${main.path}. Start with model_info, then render_model.`)
  }
  const boards = (grouped.get('KiCad') ?? []).filter((f) => f.path.endsWith('.kicad_pcb'))
  if (boards.length)
    lines.push(`KiCad boards: ${boards.map((f) => f.path).join(', ')}. Use pcb_info, render_pcb and kicad_checks.`)
  return lines.join('\n')
}

export function listFiles(
  snapshot: Snapshot,
  options: {
    prefix?: string
    contains?: string
    group?: string
    include_libraries?: boolean
    offset?: number
    limit?: number
  },
) {
  let files = snapshot.files
  if (options.prefix) files = files.filter((f) => f.path.startsWith(options.prefix!.replace(/^\/+/, '')))
  if (options.contains) files = files.filter((f) => f.path.toLowerCase().includes(options.contains!.toLowerCase()))
  if (options.group) files = files.filter((f) => groupOf(f.path).toLowerCase().includes(options.group!.toLowerCase()))
  if (!options.include_libraries) files = files.filter((f) => !isLibrary(f.path))
  const offset = Math.max(0, options.offset ?? 0)
  const limit = Math.min(1000, Math.max(1, options.limit ?? 300))
  const page = files.slice(offset, offset + limit)
  const lines = [`${files.length} files match (showing ${offset + 1}–${offset + page.length}):`]
  for (const f of page) lines.push(`${f.path}\t${f.submodule ? 'submodule' : kb(f.size)}\t${groupOf(f.path)}`)
  if (offset + page.length < files.length) lines.push(`More: call again with offset ${offset + page.length}.`)
  return lines.join('\n')
}
