import { useSyncExternalStore } from 'react'
import { useEditor, useValue } from 'tldraw'
import { CrossDot } from '../shapes/HighlighterSliderShape'
import { penToolWheel, penToolWheelView, wheelDotLook, WHEEL_TARGETS } from '../tools/penToolWheel'

// The slider's dot is 14 px and 20 px when it is the pick; these are the same
// dots at twice the size, for a Pencil.
const DOT_SIZE = 28
const PICK_SIZE = 40

/** The circle of tools shown while the pen is held still. Ghosted and inactive
 * after the first half second; solid, with its four tools, after the second.
 * Its tools are the HighlighterSlider's dots. */
export function PenToolWheel() {
  const editor = useEditor()
  const view = useSyncExternalStore(penToolWheelView.subscribe, penToolWheelView.get)
  const colorId = useValue('pen-wheel-color', () =>
    (editor.getInstanceState().stylesForNextShape?.['tldraw:color'] as string) || 'yellow', [editor])
  if (!view) return null
  const { phase, x, y, radius, current, hover } = view
  const solid = phase === 'solid'
  const pick = hover ?? current
  return (
    <div
      aria-hidden="true"
      style={{
        position: 'fixed', left: x - radius, top: y - radius, width: radius * 2, height: radius * 2,
        borderRadius: '50%', boxSizing: 'border-box', pointerEvents: 'none', zIndex: 9999,
        border: `${solid ? 2 : 1}px solid rgba(60,60,60,${solid ? 0.75 : 0.4})`,
        background: solid ? 'rgba(255,255,255,0.55)' : 'rgba(255,255,255,0.12)',
        opacity: phase === 'ghost' ? 0.55 : phase === 'solid' ? 1 : 0,
        transition: `opacity ${phase === 'closing' ? 150 : 250}ms ease`,
      }}
    >
      {WHEEL_TARGETS.map(({ tool, dx, dy }) => {
        const look = wheelDotLook(tool, colorId)
        const picked = tool === pick
        return (
          <div key={tool} style={{
            position: 'absolute', left: radius + dx * radius - PICK_SIZE / 2, top: radius + dy * radius - PICK_SIZE / 2,
            width: PICK_SIZE, height: PICK_SIZE, display: 'flex', alignItems: 'center', justifyContent: 'center',
            opacity: solid ? 1 : 0, transition: `opacity ${penToolWheel.iconFadeMs}ms ease`,
          }}>
            <CrossDot size={picked ? PICK_SIZE : DOT_SIZE} opacity={picked ? 0.9 : 0.25} {...look} />
          </div>
        )
      })}
    </div>
  )
}
