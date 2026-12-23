// Downloads for what the person opened go first: while one runs, prefetching stops taking data.
const wanted = new Map<string, number>()
let waiting: (() => void)[] = []

function wake() {
  const woken = waiting
  waiting = []
  woken.forEach((resume) => resume())
}

export function want(key: string) {
  wanted.set(key, (wanted.get(key) ?? 0) + 1)
  wake()
  return () => {
    const left = (wanted.get(key) ?? 1) - 1
    if (left) wanted.set(key, left)
    else wanted.delete(key)
    wake()
  }
}

export function isWanted(key: string) {
  return wanted.has(key)
}

export function mustWait(key: string) {
  return wanted.size > 0 && !wanted.has(key)
}

export async function turn(key = '') {
  while (mustWait(key)) await new Promise<void>((resolve) => waiting.push(resolve))
}
