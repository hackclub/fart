import { readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'

// Drops the least recently touched files with this ending once they pass `limit` bytes together.
export async function prune(dir: string, ending: string, limit: number, keep: string) {
  const names = (await readdir(dir)).filter((name) => name.endsWith(ending))
  const files = await Promise.all(
    names.map(async (name) => ({
      name,
      ...(await stat(join(dir, name)).catch(() => ({ size: 0, mtimeMs: 0 }))),
    })),
  )
  let total = files.reduce((sum, f) => sum + f.size, 0)
  for (const f of files.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
    if (total <= limit) break
    if (f.name === keep) continue
    await rm(join(dir, f.name), { force: true })
    total -= f.size
  }
}
