type RCapture = { output: Array<{ type: string; data: unknown }>; images: ImageBitmap[] }
type RShelter = { captureR(code: string, options: { withAutoprint: boolean; captureGraphics: boolean }): Promise<RCapture>; purge(): Promise<void> }
export type RSession = { Shelter: new () => Promise<RShelter>; close(): void }
type RPrelude = { ensureWebR(): Promise<RSession>; process: { startConsole?: () => Promise<RSession> } }
type DeckWindow = Window & { _ojs?: { ojsConnector?: { mainModule?: { value(name: string): Promise<RPrelude> } } } }

/** Use the live deck's session, including its deferred setup, only on Run. */
export async function runDeckCalculation(frame: HTMLIFrameElement | null, code: string, standalone: () => Promise<RSession>): Promise<string> {
  const module = (frame?.contentWindow as DeckWindow | null)?._ojs?.ojsConnector?.mainModule
  let prelude: RPrelude | undefined
  if (module) {
    try { prelude = await module.value('webROjs') }
    catch (error) {
      // Only an absent definition means this deck has no authored R session.
      // A failed setup or download must not silently start a second runtime.
      if ((error as { message?: string })?.message !== 'webROjs is not defined'
        || frame?.contentDocument?.querySelector('script[type="webr-data"]')) throw error
    }
  } else if (!frame?.contentDocument || frame.contentDocument.querySelector('script[type="webr-data"]')) {
    throw new Error('This deck’s R session is not available yet.')
  }
  const session = prelude
    ? await (prelude.process.startConsole?.() ?? prelude.ensureWebR())
    : await standalone()
  const shelter = await new session.Shelter()
  try {
    const result = await shelter.captureR(code, { withAutoprint: true, captureGraphics: false })
    return result.output.map(item => typeof item.data === 'string' ? item.data : JSON.stringify(item.data)).join('\n')
  } finally { await shelter.purge() }
}
