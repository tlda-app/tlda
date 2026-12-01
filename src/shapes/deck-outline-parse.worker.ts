// The deck outline parse, off the main thread. Pure: source in, outline out.
import { parseDeckOutline } from '../../shared/deck-outline.mjs'

const scope = self as unknown as { postMessage(message: unknown): void, onmessage: ((event: MessageEvent) => void) | null }
scope.onmessage = (event: MessageEvent<{ id: number, source: string, sourceFile: string }>) => {
  const { id, source, sourceFile } = event.data
  try {
    scope.postMessage({ id, outline: parseDeckOutline({ source, sourceFile }) })
  } catch (error) {
    scope.postMessage({ id, error: error instanceof Error ? error.message : String(error) })
  }
}
