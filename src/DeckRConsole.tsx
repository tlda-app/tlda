import { useEffect, useRef, useState } from 'react'
import { stopEventPropagation, useValue, type Editor } from 'tldraw'
import { slideIframe } from './deckNavHandshake'
import './DeckRConsole.css'

const rLogo = new URL('./assets/r-logo.svg', import.meta.url).href

type SlideBox = { x: number; y: number; width: number; height: number; shapeId: string }
type RCapture = { output: Array<{ type: string; data: unknown }>; images: ImageBitmap[] }
type RShelter = { captureR(code: string, options: { withAutoprint: boolean; captureGraphics: boolean }): Promise<RCapture>; purge(): Promise<void> }
type RSession = { Shelter: new () => Promise<RShelter> }
type RPrelude = { ensureWebR(): Promise<RSession>; process: { startConsole?: () => Promise<RSession> } }
type DeckWindow = Window & { _ojs?: { ojsConnector?: { mainModule?: { value(name: string): Promise<RPrelude> } } } }

/** Use the live deck's session, including its deferred setup, only on Run. */
export async function runDeckCalculation(frame: HTMLIFrameElement | null, code: string): Promise<string> {
  const module = (frame?.contentWindow as DeckWindow | null)?._ojs?.ojsConnector?.mainModule
  if (!module) throw new Error('This deck’s R session is not available yet.')
  const prelude = await module.value('webROjs')
  const session = await (prelude.process.startConsole?.() ?? prelude.ensureWebR())
  const shelter = await new session.Shelter()
  try {
    const result = await shelter.captureR(code, { withAutoprint: true, captureGraphics: false })
    return result.output.map(item => typeof item.data === 'string' ? item.data : JSON.stringify(item.data)).join('\n')
  } finally { await shelter.purge() }
}

const CONSOLE_HEIGHT = 224

export function DeckRConsole({ editor, boxes }: { editor: Editor; boxes: SlideBox[] }) {
  const [openSlide, setOpenSlide] = useState<number | null>(null)
  const box = openSlide === null ? undefined : boxes[openSlide]
  const [code, setCode] = useState('')
  const [output, setOutput] = useState('')
  const [running, setRunning] = useState(false)
  const input = useRef<HTMLTextAreaElement>(null)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])

  useEffect(() => {
    if (openSlide !== null) input.current?.focus({ preventScroll: true })
  }, [openSlide])

  // These are canvas coordinates projected through the main camera. Neither
  // opening nor typing changes the camera, the slide, or any other shape.
  const positions = useValue('deck-r-console-positions', () => {
    const z = editor.getCamera().z
    const at = (x: number, y: number) => {
      const point = editor.pageToScreen({ x, y })
      return { left: point.x, top: point.y, transform: `scale(${z})` }
    }
    return {
      buttons: boxes.map(slide => at(slide.x + 12, slide.y + slide.height - 56)),
      console: box ? { ...at(box.x, box.y + box.height + 16), width: box.width } : null,
    }
  }, [editor, boxes, box])

  const run = async () => {
    if (!box || running || !code.trim()) return
    setRunning(true)
    setOutput('Running…')
    try {
      const text = await runDeckCalculation(slideIframe(box.shapeId), code)
      if (mounted.current) setOutput(text || 'Completed.')
    } catch (error) {
      if (mounted.current) setOutput(error instanceof Error ? error.message : String(error))
    } finally { if (mounted.current) setRunning(false) }
  }

  return <>
    {positions.buttons.map((position, index) => <button key={index} type="button" className="deck-r-toggle"
      aria-label={`R console for slide ${index + 1}`} aria-expanded={openSlide === index} style={position}
      onPointerDown={stopEventPropagation} onPointerUp={stopEventPropagation}
      onTouchStart={stopEventPropagation} onTouchEnd={stopEventPropagation}
      onClick={() => setOpenSlide(value => value === index ? null : index)}>
      <img src={rLogo} alt="" width="24" height="19" />
    </button>)}
    {positions.console && <section className="deck-r-console" aria-label="R console below slide"
      style={{ ...positions.console, height: CONSOLE_HEIGHT }}
      onPointerDown={stopEventPropagation} onPointerUp={stopEventPropagation}
      onTouchStart={stopEventPropagation} onTouchEnd={stopEventPropagation}
      onWheel={stopEventPropagation} onKeyDown={stopEventPropagation} onKeyUp={stopEventPropagation}>
      <div className="deck-r-actions"><span>R</span>
        <button type="button" disabled={running || !code.trim()} onClick={() => void run()}>{running ? 'Running…' : 'Run'}</button>
        <button type="button" aria-label="Close R console" onClick={() => setOpenSlide(null)}>×</button>
      </div>
      <textarea ref={input} aria-label="R code" spellCheck={false} value={code} placeholder="Enter R code"
        onChange={event => setCode(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void run() } }} />
      <pre className="deck-r-output" aria-live="polite">{output}</pre>
    </section>}
  </>
}
