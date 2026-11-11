import { useEffect, useRef, useSyncExternalStore } from 'react'
import { stopEventPropagation, useEditor, useValue } from 'tldraw'
import { requestDeckStep } from '../deckNavHandshake'
import { CrossDot } from '../shapes/HighlighterSliderShape'
import { penToolWheel, penToolWheelView, penWheelClicker, wheelDotLook, WHEEL_COLORS, WHEEL_TARGETS, type WheelView } from '../tools/penToolWheel'

// The slider's dot is 14 px and 20 px when it is the pick; these are the same
// dots at twice the size, for a Pencil.
const DOT_SIZE = 28
const PICK_SIZE = 40

/** The second step: the chosen tool's colors as discrete segments around the
 * original circle, the one under the pen opaque, and the tool's dot in the middle showing
 * the color a lift would commit. */
function ColorWheel({ view }: { view: WheelView }) {
  const { radius, colorTool, color, colorHover, colorRotation = 0 } = view
  const step = 2 * Math.PI / WHEEL_COLORS.length
  const at = (angle: number, r: number) => `${radius + r * Math.sin(angle)} ${radius - r * Math.cos(angle)}`
  const inner = radius * penToolWheel.colorDeadRatio
  return <>
    <svg width={radius * 2} height={radius * 2} style={{ position: 'absolute', inset: 0 }}>
      {WHEEL_COLORS.map((slot, i) => {
        const a0 = colorRotation + (i - 0.5) * step, a1 = colorRotation + (i + 0.5) * step
        const picked = slot.id === colorHover
        return <path key={slot.id} fill={slot.color}
          fillOpacity={picked ? 0.95 : 0.45}
          stroke={slot.id === color ? 'rgba(40,40,40,0.8)' : 'white'} strokeWidth={slot.id === color ? 2 : 1}
          style={{ transition: 'fill-opacity 0.08s' }}
          d={`M ${at(a0, inner)} L ${at(a0, radius)} A ${radius} ${radius} 0 0 1 ${at(a1, radius)} L ${at(a1, inner)} A ${inner} ${inner} 0 0 0 ${at(a0, inner)} Z`} />
      })}
    </svg>
    <div style={{ position: 'absolute', left: radius - PICK_SIZE / 2, top: radius - PICK_SIZE / 2 }}>
      <CrossDot size={PICK_SIZE} opacity={0.9} {...wheelDotLook(colorTool!, colorHover ?? color!)} />
    </div>
  </>
}

function StepIcon({ previous, slide = false }: { previous: boolean; slide?: boolean }) {
  return <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
    style={{ transform: previous ? 'rotate(180deg)' : undefined }} aria-hidden="true">
    <path d="m9 5 7 7-7 7" />
    {slide && <path d="M19 5v14" />}
  </svg>
}

/** A reusable click target at the release point; any click elsewhere dismisses it. */
function GhostClicker() {
  const clicker = useSyncExternalStore(penWheelClicker.subscribe, penWheelClicker.get)
  const button = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!clicker) return
    const dismiss = (event: Event) => {
      if (!button.current || !event.composedPath().includes(button.current)) penWheelClicker.set(null)
    }
    const documents = new Set<Document>()
    const attach = () => {
      for (const doc of [document, ...Array.from(document.querySelectorAll('iframe'), frame => frame.contentDocument)]) {
        if (!doc || documents.has(doc)) continue
        documents.add(doc)
        doc.addEventListener('pointerdown', dismiss, true)
      }
    }
    attach()
    document.addEventListener('load', attach, true)
    return () => {
      document.removeEventListener('load', attach, true)
      documents.forEach(doc => doc.removeEventListener('pointerdown', dismiss, true))
    }
  }, [clicker])
  if (!clicker) return null
  const previous = clicker.step.endsWith('prev'), slide = clicker.step.startsWith('slide')
  return <button ref={button} className="pen-wheel-clicker"
    aria-label={`${previous ? 'Previous' : 'Next'} ${slide ? 'slide' : 'fragment'}`}
    onPointerDown={stopEventPropagation} onPointerUp={stopEventPropagation}
    onTouchStart={stopEventPropagation} onTouchEnd={stopEventPropagation}
    onClick={event => { stopEventPropagation(event); requestDeckStep(clicker.shapeId, clicker.step) }}
    style={{ position: 'fixed', left: clicker.x - 22, top: clicker.y - 22, width: 44, height: 44,
      display: 'grid', placeItems: 'center', border: 0, padding: 0, background: 'none',
      color: 'var(--tl-color-text)', opacity: 0.45, zIndex: 9999, pointerEvents: 'auto', touchAction: 'none' }}>
    <StepIcon previous={previous} slide={slide} />
  </button>
}

/** The circle of tools shown while the pen is held still. Ghosted and inactive
 * after the first half second; solid, with its six positions, after the second.
 * Its tools are the HighlighterSlider's dots. Reaching the pen or highlighter
 * without lifting turns it into that tool's color wheel. */
export function PenToolWheel() {
  const editor = useEditor()
  const view = useSyncExternalStore(penToolWheelView.subscribe, penToolWheelView.get)
  const colorId = useValue('pen-wheel-color', () =>
    (editor.getInstanceState().stylesForNextShape?.['tldraw:color'] as string) || 'yellow', [editor])
  if (!view) return <GhostClicker />
  const { phase, x, y, radius, current, hover } = view
  const solid = phase === 'solid' || phase === 'colors'
  const pick = hover ?? current
  const colors = !!view.colorTool
  return (
    <><GhostClicker /><div
      aria-hidden="true"
      style={{
        position: 'fixed', left: x - radius, top: y - radius, width: radius * 2, height: radius * 2,
        borderRadius: '50%', boxSizing: 'border-box', pointerEvents: 'none', zIndex: 9999,
        color: 'var(--tl-color-text)',
        border: `${solid ? 2 : 1}px solid color-mix(in srgb, currentColor ${solid ? 60 : 35}%, transparent)`,
        background: 'none',
        opacity: phase === 'ghost' ? 0.55 : solid ? 1 : 0,
        transition: `opacity ${phase === 'closing' ? 150 : 250}ms ease`,
      }}
    >
      {colors ? <ColorWheel view={view} /> : WHEEL_TARGETS.map(({ tool, dx, dy }) => {
        const navigation = tool === 'prev' || tool === 'next'
        if (navigation && !view.navigation) return null
        const picked = tool === pick
        return (
          <div key={tool} style={{
            position: 'absolute', left: radius + dx * radius - PICK_SIZE / 2, top: radius + dy * radius - PICK_SIZE / 2,
            width: PICK_SIZE, height: PICK_SIZE, display: 'flex', alignItems: 'center', justifyContent: 'center',
            opacity: solid ? 1 : 0, transition: `opacity ${penToolWheel.iconFadeMs}ms ease`,
          }}>
            {navigation ? <span style={{ opacity: picked ? 0.9 : 0.55 }}><StepIcon previous={tool === 'prev'} slide={picked && !!view.step?.startsWith('slide')} /></span>
              : <CrossDot size={picked ? PICK_SIZE : DOT_SIZE} opacity={picked ? 0.9 : 0.55} {...wheelDotLook(tool, colorId)} />}
          </div>
        )
      })}
    </div></>
  )
}
