import { useSyncExternalStore } from 'react'
import { BROWSE_ICON_URL, TLDRAW_ICON_BASE } from '../highlighterSlots'
import { penToolWheel, penToolWheelView, WHEEL_TARGETS, type WheelTool } from '../tools/penToolWheel'

const ICONS: Record<WheelTool, string> = {
  eraser: `${TLDRAW_ICON_BASE}#tool-eraser`,
  highlight: `${TLDRAW_ICON_BASE}#tool-highlight`,
  select: BROWSE_ICON_URL,
  draw: `${TLDRAW_ICON_BASE}#tool-pencil`,
}
const ICON_SIZE = 28
const DOT = 6

/** The circle of tools shown while the pen is held still. Ghosted and inactive
 * after the first half second; solid, with its four tools, after the second. */
export function PenToolWheel() {
  const view = useSyncExternalStore(penToolWheelView.subscribe, penToolWheelView.get)
  if (!view) return null
  const { phase, x, y, radius, current, hover } = view
  const solid = phase === 'solid'
  const mid = radius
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
      {WHEEL_TARGETS.map(({ tool, dx, dy }) => (
        <div key={tool} style={{
          position: 'absolute', left: mid + dx * radius - ICON_SIZE / 2, top: mid + dy * radius - ICON_SIZE / 2,
          width: ICON_SIZE, height: ICON_SIZE, opacity: solid ? 1 : 0,
          transition: `opacity ${penToolWheel.iconFadeMs}ms ease, transform 80ms ease`,
          transform: hover === tool ? 'scale(1.25)' : 'none',
          background: hover === tool ? '#1d1d1d' : '#555',
          WebkitMaskImage: `url("${ICONS[tool]}")`, maskImage: `url("${ICONS[tool]}")`,
          WebkitMaskSize: 'contain', maskSize: 'contain', WebkitMaskRepeat: 'no-repeat', maskRepeat: 'no-repeat',
          WebkitMaskPosition: 'center', maskPosition: 'center',
        }} />
      ))}
      {current && WHEEL_TARGETS.filter(t => t.tool === current).map(({ tool, dx, dy }) => (
        <div key={`dot-${tool}`} style={{
          position: 'absolute', width: DOT, height: DOT, borderRadius: '50%', background: '#1d1d1d',
          left: mid + dx * (radius - ICON_SIZE * 0.9) - DOT / 2, top: mid + dy * (radius - ICON_SIZE * 0.9) - DOT / 2,
          opacity: solid ? 1 : 0, transition: `opacity ${penToolWheel.iconFadeMs}ms ease`,
        }} />
      ))}
    </div>
  )
}
