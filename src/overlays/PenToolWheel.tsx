import { useId, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'
import { useEditor, useValue } from 'tldraw'
import { ChevronGlyph, SlideJumpGlyph } from '../DeckNavControls'
import { CrossDot } from '../shapes/HighlighterSliderShape'
import { penToolWheel, penToolWheelView, wheelColorHex, wheelIcon, WHEEL_COLORS, WHEEL_TARGETS, type WheelTarget, type WheelView } from '../tools/penToolWheel'

/** The slider's sizes, for the color turn's swatches: 14 px, and 22 px when picked. */
const SWATCH_PX = 14
const PICKED_SWATCH_PX = 22
const TOOL_DISC_PX = 22
const ICON_PX = 18

const TARGET_LABELS: Record<WheelTarget, string> = {
  draw: 'Pen',
  highlight: 'Highlighter',
  eraser: 'Eraser',
  select: 'Browse',
  next: 'Next',
  prev: 'Back',
}

type Point = { x: number; y: number }

/** An icon drawn through a mask in the current text color. */
function MaskIcon({ url, size, opacity }: { url: string; size: number; opacity: number }) {
  const mask = `url("${url}")`
  return <span style={{
    display: 'block', width: size, height: size, opacity, transition: 'opacity 0.08s',
    backgroundColor: 'currentColor',
    WebkitMaskImage: mask, maskImage: mask,
    WebkitMaskSize: '100%', maskSize: '100%',
    WebkitMaskRepeat: 'no-repeat', maskRepeat: 'no-repeat',
    WebkitMaskPosition: 'center', maskPosition: 'center',
  }} />
}

/** The ring: one band along the circle with a hole cut through it at each
 * point, the band widening into a rim around each hole. Nothing sits on it. */
function Band({ size, radius, points, hole, opacity }: { size: number; radius: number; points: Point[]; hole: number; opacity: number }) {
  const id = useId()
  const c = size / 2
  const { bandWidthPx: band } = penToolWheel
  return <svg width={size} height={size} style={{ position: 'absolute', inset: 0, overflow: 'visible' }}>
    <mask id={id} maskUnits="userSpaceOnUse" x={0} y={0} width={size} height={size}>
      <circle cx={c} cy={c} r={radius} fill="none" stroke="white" strokeWidth={band} />
      {points.map((p, i) => <circle key={`rim${i}`} cx={c + p.x} cy={c + p.y} r={hole / 2 + band} fill="white" />)}
      {points.map((p, i) => <circle key={`hole${i}`} cx={c + p.x} cy={c + p.y} r={hole / 2} fill="black" />)}
    </mask>
    <rect width={size} height={size} fill="currentColor" mask={`url(#${id})`}
      style={{ opacity, transition: 'opacity 250ms ease' }} />
  </svg>
}

/** Something centered on a point of the circle. */
function At({ size, p, children, style }: { size: number; p: Point; children: ReactNode; style?: CSSProperties }) {
  return <div style={{
    position: 'absolute', left: size / 2 + p.x, top: size / 2 + p.y, transform: 'translate(-50%, -50%)',
    display: 'flex', alignItems: 'center', justifyContent: 'center', ...style,
  }}>{children}</div>
}

/** The tool wheel shown while the pen is held still: a faint band with six
 * holes at the vertices of a regular hexagon. Ghosted (band only) after the
 * first half second; solid, with the icons fading into their holes, after the
 * second. Reaching the pen or highlighter without lifting re-cuts the same band
 * into the nine color holes. */
export function PenToolWheel() {
  const editor = useEditor()
  const view = useSyncExternalStore(penToolWheelView.subscribe, penToolWheelView.get)
  const colorId = useValue('pen-wheel-color', () =>
    (editor.getInstanceState().stylesForNextShape?.['tldraw:color'] as string) || 'yellow', [editor])
  if (!view) return null
  return <Wheel view={view} colorId={colorId} />
}

function Wheel({ view, colorId }: { view: WheelView; colorId: string }) {
  const { phase, x, y, radius, current, hover } = view
  const { bandWidthPx, holePx, colorHolePx, bandOpacity, ghostOpacityFactor, iconRestOpacity, iconActiveOpacity, iconFadeMs, closeFadeMs } = penToolWheel
  const colors = !!view.colorTool
  const size = 2 * (radius + holePx / 2 + bandWidthPx) + 4
  const toolPoints = WHEEL_TARGETS.map(t => ({ x: t.dx * radius, y: t.dy * radius }))
  const step = 2 * Math.PI / WHEEL_COLORS.length
  const rotation = view.colorRotation ?? 0
  const colorPoints = WHEEL_COLORS.map((_, i) => {
    const a = rotation + i * step
    return { x: radius * Math.sin(a), y: -radius * Math.cos(a) }
  })
  const hard = !!view.step?.startsWith('slide')
  const activeColorId = colors ? (view.colorHover ?? view.color ?? colorId) : colorId
  const activeLabel = colors && view.colorTool
    ? TARGET_LABELS[view.colorTool]
    : hover
      ? (hard && (hover === 'next' || hover === 'prev')
          ? (hover === 'next' ? 'Next Slide' : 'Prev Slide')
          : TARGET_LABELS[hover])
      : null
  const holeHighlightStyle = (isHovered: boolean, isCurrent: boolean): CSSProperties => ({
    width: holePx,
    height: holePx,
    borderRadius: '50%',
    transform: `translate(-50%, -50%) scale(${isHovered ? 1.22 : 1})`,
    transition: 'transform 0.1s ease, box-shadow 0.1s ease, background-color 0.1s ease, border-color 0.1s ease, opacity 0.08s ease',
    backgroundColor: isHovered ? 'var(--tl-color-panel, rgba(255, 255, 255, 0.94))' : 'transparent',
    border: isHovered
      ? '2px solid var(--tl-color-selected, #2563eb)'
      : isCurrent
        ? '1.5px solid rgba(128, 128, 128, 0.45)'
        : '2px solid transparent',
    boxShadow: isHovered
      ? '0 0 0 3px rgba(37, 99, 235, 0.24), 0 2px 8px rgba(0, 0, 0, 0.2)'
      : 'none',
    boxSizing: 'border-box',
  })
  return (
    <div aria-hidden="true" data-pen-tool-wheel={phase} data-wheel-hover={hover ?? ''} style={{
      position: 'fixed', left: x - size / 2, top: y - size / 2, width: size, height: size,
      pointerEvents: 'none', zIndex: 9999, color: 'var(--tl-color-text)',
      opacity: phase === 'closing' ? 0 : 1, transition: `opacity ${closeFadeMs}ms ease`,
    }}>
      <Band size={size} radius={radius} points={colors ? colorPoints : toolPoints} hole={colors ? colorHolePx : holePx}
        opacity={bandOpacity * (phase === 'ghost' ? ghostOpacityFactor : 1)} />
      <div style={{ position: 'absolute', inset: 0, opacity: phase === 'solid' || phase === 'colors' ? 1 : 0, transition: `opacity ${iconFadeMs}ms ease` }}>
        {WHEEL_TARGETS.map(({ tool }, i) => {
          const p = toolPoints[i]
          const isHovered = hover === tool
          const isCurrent = current === tool
          if (colors && tool === view.colorTool) return null
          const dimInColors = colors && !isHovered
          if (tool === 'prev' || tool === 'next') {
            if (!view.navigation) return null
            const previous = tool === 'prev'
            return <At key={tool} size={size} p={p} style={{
              ...holeHighlightStyle(isHovered, false),
              opacity: dimInColors ? 0.3 : isHovered ? 1 : iconRestOpacity,
            }}>
              {hard && isHovered ? <SlideJumpGlyph previous={previous} size={ICON_PX} /> : <ChevronGlyph previous={previous} size={ICON_PX} />}
            </At>
          }
          const icon = wheelIcon(tool, activeColorId)
          const opacity = isHovered ? 1 : isCurrent ? iconActiveOpacity : iconRestOpacity
          return <At key={tool} size={size} p={p} style={{
            ...holeHighlightStyle(isHovered, isCurrent),
            opacity: dimInColors ? 0.35 : 1,
          }}>
            {icon.fill
              ? <CrossDot size={TOOL_DISC_PX} opacity={opacity} fill={icon.fill} ring={null} maskUrl={icon.maskUrl} iconColor="white" blend="overlay" />
              : <MaskIcon url={icon.maskUrl} size={ICON_PX} opacity={opacity} />}
          </At>
        })}
      </div>
      {colors && <div style={{ position: 'absolute', inset: 0, opacity: phase === 'colors' ? 1 : 0, transition: `opacity ${iconFadeMs}ms ease` }}>
        {WHEEL_COLORS.map((slot, i) => {
          const isPicked = slot.id === (view.colorHover ?? view.color)
          return <At key={slot.id} size={size} p={colorPoints[i]} style={{
            transform: `translate(-50%, -50%) scale(${isPicked ? 1.22 : 1})`,
            transition: 'transform 0.1s ease, box-shadow 0.1s ease',
            borderRadius: '50%',
            boxShadow: isPicked ? '0 0 0 2.5px var(--tl-color-selected, #2563eb), 0 2px 6px rgba(0, 0, 0, 0.22)' : 'none',
          }}>
            {isPicked
              ? <CrossDot size={PICKED_SWATCH_PX} opacity={1} fill={wheelColorHex(slot.id)} ring={null}
                  maskUrl={wheelIcon(view.colorTool!, slot.id).maskUrl} iconColor="white" blend="overlay" />
              : <div style={{ width: SWATCH_PX, height: SWATCH_PX, borderRadius: '50%', background: slot.color, opacity: iconRestOpacity }} />}
          </At>
        })}
      </div>}
      {activeLabel && (phase === 'solid' || phase === 'colors') && (
        <div data-wheel-label={activeLabel} style={{
          position: 'absolute', left: '50%', top: '50%', transform: 'translate(-50%, -50%)',
          display: 'inline-flex', alignItems: 'center', gap: 5,
          padding: '2px 8px', borderRadius: 999,
          fontSize: 11, fontWeight: 600, letterSpacing: '0.01em', whiteSpace: 'nowrap',
          backgroundColor: 'var(--tl-color-panel, rgba(255, 255, 255, 0.94))',
          color: 'var(--tl-color-text, #111827)',
          border: '1.5px solid var(--tl-color-selected, #2563eb)',
          boxShadow: '0 2px 6px rgba(0, 0, 0, 0.16)',
        }}>
          {(hover === 'draw' || hover === 'highlight' || colors) && (
            <span style={{
              width: 8, height: 8, borderRadius: '50%',
              backgroundColor: wheelColorHex(activeColorId),
              border: '1px solid rgba(0,0,0,0.18)',
              flexShrink: 0,
            }} />
          )}
          <span>{activeLabel}</span>
        </div>
      )}
    </div>
  )
}
