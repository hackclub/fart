// Downloads for what the person opened go first; prefetching makes way for them.
const wanted = new Map<string, number>()
const listeners = new Set<() => void>()

function changed() {
  for (const listener of [...listeners]) listener()
}

export function want(key: string) {
  wanted.set(key, (wanted.get(key) ?? 0) + 1)
  changed()
  return () => {
    const left = (wanted.get(key) ?? 1) - 1
    if (left) wanted.set(key, left)
    else wanted.delete(key)
    changed()
  }
}

export function isWanted(key: string) {
  return wanted.has(key)
}

export function mustWait(key: string) {
  return wanted.size > 0 && !wanted.has(key)
}

export function onTurnChange(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function turn(key = '') {
  if (!mustWait(key)) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const stop = onTurnChange(() => {
      if (mustWait(key)) return
      stop()
      resolve()
    })
  })
}
