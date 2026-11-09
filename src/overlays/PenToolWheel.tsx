import { useSyncExternalStore } from 'react'
import { useEditor, useValue } from 'tldraw'
import { CrossDot } from '../shapes/HighlighterSliderShape'
import { penToolWheel, penToolWheelView, wheelDotLook, WHEEL_COLORS, WHEEL_TARGETS, type WheelView } from '../tools/penToolWheel'

// The slider's dot is 14 px and 20 px when it is the pick; these are the same
// dots at twice the size, for a Pencil.
const DOT_SIZE = 28
const PICK_SIZE = 40

/** The second step: the chosen tool's colors as discrete segments around the
 * pen, the one under the pen opaque, and the tool's dot in the middle showing
 * the color a lift would commit. */
function ColorWheel({ view }: { view: WheelView }) {
  const { radius, colorTool, color, colorHover } = view
  const step = 2 * Math.PI / WHEEL_COLORS.length
  const at = (angle: number, r: number) => `${radius + r * Math.sin(angle)} ${radius - r * Math.cos(angle)}`
  const inner = radius * penToolWheel.colorDeadRatio
  return <>
    <svg width={radius * 2} height={radius * 2} style={{ position: 'absolute', inset: 0 }}>
      {WHEEL_COLORS.map((slot, i) => {
        const a0 = (i - 0.5) * step, a1 = (i + 0.5) * step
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

/** The circle of tools shown while the pen is held still. Ghosted and inactive
 * after the first half second; solid, with its four tools, after the second.
 * Its tools are the HighlighterSlider's dots. Reaching the pen or highlighter
 * without lifting turns it into that tool's color wheel. */
export function PenToolWheel() {
  const editor = useEditor()
  const view = useSyncExternalStore(penToolWheelView.subscribe, penToolWheelView.get)
  const colorId = useValue('pen-wheel-color', () =>
    (editor.getInstanceState().stylesForNextShape?.['tldraw:color'] as string) || 'yellow', [editor])
  if (!view) return null
  const { phase, x, y, radius, current, hover } = view
  const solid = phase === 'solid' || phase === 'colors'
  const pick = hover ?? current
  const colors = !!view.colorTool
  return (
    <div
      aria-hidden="true"
      style={{
        position: 'fixed', left: x - radius, top: y - radius, width: radius * 2, height: radius * 2,
        borderRadius: '50%', boxSizing: 'border-box', pointerEvents: 'none', zIndex: 9999,
        border: `${solid ? 2 : 1}px solid rgba(60,60,60,${solid ? 0.75 : 0.4})`,
        background: colors ? 'none' : solid ? 'rgba(255,255,255,0.55)' : 'rgba(255,255,255,0.12)',
        opacity: phase === 'ghost' ? 0.55 : solid ? 1 : 0,
        transition: `opacity ${phase === 'closing' ? 150 : 250}ms ease`,
      }}
    >
      {colors ? <ColorWheel view={view} /> : WHEEL_TARGETS.map(({ tool, dx, dy }) => {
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
