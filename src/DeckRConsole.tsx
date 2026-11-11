import { useEffect, useRef, useState } from 'react'
import { stopEventPropagation, useValue, type Editor } from 'tldraw'
import { slideIframe } from './deckNavHandshake'
import './DeckRConsole.css'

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

export function DeckRConsole({ editor, box }: { editor: Editor; box?: SlideBox }) {
  const [open, setOpen] = useState(false)
  const [code, setCode] = useState('')
  const [output, setOutput] = useState('')
  const [running, setRunning] = useState(false)
  const input = useRef<HTMLTextAreaElement>(null)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])

  // Opening the console makes room below this slide. Closed decks retain their
  // usual framing; the console follows a new slide only while it is open.
  useEffect(() => {
    if (!open || !box) return
    const vp = editor.getViewportScreenBounds()
    const availableHeight = Math.max(120, vp.height - CONSOLE_HEIGHT - 72)
    const z = Math.min((vp.width - 96) / box.width, availableHeight / box.height)
    editor.setCamera({ x: (vp.width / z - box.width) / 2 - box.x, y: 36 / z - box.y, z })
    input.current?.focus()
  }, [editor, open, box?.x, box?.y, box?.width, box?.height, box?.shapeId])

  const position = useValue('deck-r-console-position', () => {
    if (!open || !box) return null
    const vp = editor.getViewportScreenBounds()
    const bottom = editor.pageToScreen({ x: box.x, y: box.y + box.height })
    const width = Math.min(vp.width - 32, Math.max(320, box.width * editor.getZoomLevel()))
    const center = bottom.x + box.width * editor.getZoomLevel() / 2
    return { left: Math.max(vp.x + 16, Math.min(center - width / 2, vp.maxX - width - 16)), top: bottom.y + 12, width }
  }, [editor, box, open])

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
    <button type="button" className="deck-r-toggle" aria-label="R console" aria-expanded={open}
      onPointerDown={stopEventPropagation} onPointerUp={stopEventPropagation}
      onTouchStart={stopEventPropagation} onTouchEnd={stopEventPropagation}
      onClick={() => setOpen(value => !value)}>R</button>
    {open && position && <section className="deck-r-console" aria-label="R console below slide"
      style={{ ...position, height: CONSOLE_HEIGHT }}
      onPointerDown={stopEventPropagation} onPointerUp={stopEventPropagation}
      onTouchStart={stopEventPropagation} onTouchEnd={stopEventPropagation}
      onWheel={stopEventPropagation} onKeyDown={stopEventPropagation} onKeyUp={stopEventPropagation}>
      <div className="deck-r-actions"><span>R</span>
        <button type="button" disabled={running || !code.trim()} onClick={() => void run()}>{running ? 'Running…' : 'Run'}</button>
        <button type="button" aria-label="Close R console" onClick={() => setOpen(false)}>×</button>
      </div>
      <textarea ref={input} aria-label="R code" spellCheck={false} value={code} placeholder="Enter R code"
        onChange={event => setCode(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void run() } }} />
      <pre className="deck-r-output" aria-live="polite">{output}</pre>
    </section>}
  </>
}
