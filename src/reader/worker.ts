type Message = { id: number; ready?: boolean; ok?: boolean; progress?: string; result?: unknown; error?: string }

let receive: (message: Message) => void = () => undefined

// The model worker talks to `self`, so it gets one here; this module has to be imported before it.
const scope = globalThis as unknown as {
  self: unknown
  postMessage: (message: Message) => void
  onmessage?: (event: { data: Record<string, unknown> }) => void
}
scope.self = globalThis
scope.postMessage = (message) => receive(message)

export function call<T>(type: string, payload: Record<string, unknown>, progress: (message: string) => void) {
  return new Promise<T>((resolve, reject) => {
    receive = (message) => {
      if (message.progress !== undefined) progress(message.progress)
      else if (message.ok) resolve(message.result as T)
      else reject(new Error(message.error))
    }
    scope.onmessage?.({ data: { id: 1, type, ...payload } })
  })
}
