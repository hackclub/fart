export function markOnce(name: string) {
  if (performance.getEntriesByName(name).length === 0) performance.mark(name)
}
