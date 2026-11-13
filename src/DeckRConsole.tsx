import { useEffect, useRef, useState } from 'react'
import { stopEventPropagation, useValue, type Editor } from 'tldraw'
import { slideIframe } from './deckNavHandshake'
import { runDeckConsole, type RSession } from './deckRSession'
import './DeckRConsole.css'

const rLogo = new URL('./assets/r-logo.svg', import.meta.url).href

type SlideBox = { x: number; y: number; width: number; height: number; shapeId: string }
const CONSOLE_HEIGHT = 224
const CONSOLE_PLOT_HEIGHT = 440

export function DeckRConsole({ editor, boxes }: { editor: Editor; boxes: SlideBox[] }) {
  const [openSlide, setOpenSlide] = useState<number | null>(null)
  const box = openSlide === null ? undefined : boxes[openSlide]
  const [code, setCode] = useState('')
  const [output, setOutput] = useState('')
  const [images, setImages] = useState<string[]>([])
  const [running, setRunning] = useState(false)
  const input = useRef<HTMLTextAreaElement>(null)
  const mounted = useRef(true)
  const standalone = useRef<Promise<RSession> | null>(null)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      void standalone.current?.then(session => session.close(), () => {})
      standalone.current = null
    }
  }, [])

  const standaloneSession = () => {
    // A deck without R cells still gets one lazy session. Opening the console
    // does not import or initialize it; later calculations retain its values.
    standalone.current ??= (async () => {
      const url = 'https://webr.r-wasm.org/v0.5.8/webr.mjs'
      const { WebR } = await import(/* @vite-ignore */ url)
      const session = new WebR({ baseUrl: new URL('.', url).href })
      try { await session.init() }
      catch (error) { session.close(); throw error }
      return session as RSession
    })()
    return standalone.current
  }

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
    setImages([])
    try {
      const res = await runDeckConsole(slideIframe(box.shapeId), code, standaloneSession)
      if (mounted.current) {
        setImages(res.images)
        setOutput(res.text || (res.images.length > 0 ? '' : 'Completed.'))
      }
    } catch (error) {
      if (mounted.current) {
        setImages([])
        setOutput(error instanceof Error ? error.message : String(error))
      }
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
      style={{ ...positions.console, height: images.length > 0 ? CONSOLE_PLOT_HEIGHT : CONSOLE_HEIGHT }}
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
      <div className="deck-r-output" aria-live="polite">
        {output && <pre className="deck-r-output-text">{output}</pre>}
        {images.map((src, idx) => (
          <img key={idx} className="deck-r-plot" src={src} alt={`R plot ${idx + 1}`} />
        ))}
      </div>
    </section>}
  </>
}
