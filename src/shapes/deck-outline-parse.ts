import { parseDeckOutline } from '../../shared/deck-outline.mjs'

type Outline = ReturnType<typeof parseDeckOutline>
type Pending = { source: string, sourceFile: string, resolve: (outline: Outline) => void, reject: (error: Error) => void }

let worker: Worker | null | undefined
let nextId = 0
const pending = new Map<number, Pending>()

// Without a worker (a test DOM, or one that failed to load) the parse runs here,
// still after the keystroke that asked for it.
function parseHere(request: Pending) {
  try { request.resolve(parseDeckOutline({ source: request.source, sourceFile: request.sourceFile })) }
  catch (error) { request.reject(error instanceof Error ? error : new Error(String(error))) }
}

function startWorker(): Worker | null {
  if (worker !== undefined) return worker
  try {
    worker = typeof Worker === 'undefined' ? null : new Worker(new URL('./deck-outline-parse.worker.ts', import.meta.url), { type: 'module' })
  } catch {
    worker = null
  }
  worker?.addEventListener('message', (event: MessageEvent<{ id: number, outline?: Outline, error?: string }>) => {
    const request = pending.get(event.data.id)
    if (!request) return
    pending.delete(event.data.id)
    if (event.data.outline) request.resolve(event.data.outline)
    else request.reject(new Error(event.data.error || 'deck outline parse failed'))
  })
  worker?.addEventListener('error', () => {
    worker = null
    for (const [id, request] of pending) { pending.delete(id); parseHere(request) }
  })
  return worker
}

/** `parseDeckOutline` in a worker, so a key pressed meanwhile is not held behind it. */
export function parseDeckOutlineOffThread(source: string, sourceFile: string): Promise<Outline> {
  return new Promise((resolve, reject) => {
    const request = { source, sourceFile, resolve, reject }
    const target = startWorker()
    if (!target) return parseHere(request)
    const id = ++nextId
    pending.set(id, request)
    target.postMessage({ id, source, sourceFile })
  })
}
