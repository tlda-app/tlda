import { DefaultColorStyle, type Editor } from 'tldraw'
import { getPref } from '../preferences'
import { CROSS_ROWS, ZONE_HIGHLIGHT_MASK_URL, ZONE_PENCIL_MASK_URL } from '../highlighterSlots'
import { distance, PENCIL_HOLD_DRIFT_PX } from './pencilGestures'

/** tldraw's small highlighter stroke width, in page px: the highlight shape's
 * `theme.fontSize (16, defaultThemes.ts) * FONT_SIZES.s (1.125) * 1.12`
 * (HighlightShapeUtil getDefaultDisplayValues). */
export const SMALL_HIGHLIGHT_WIDTH = 16 * 1.125 * 1.12

/** Every tunable of the pen tool wheel. The on/off switch is the
 * `pen-tool-wheel` preference (Preferences > Input > Pen), read at pen-down. */
export const penToolWheel = {
  enabled: () => getPref('pen-tool-wheel') as boolean,
  /** Motionless time before the circle starts to fade in, inactive. */
  ghostMs: 500,
  /** Motionless time before it solidifies and the tools become selectable. */
  solidMs: 1000,
  /** Fade-in of the four tool icons once solid. */
  iconFadeMs: 100,
  /** Circle radius, in small-highlighter widths. */
  radiusWidths: 3,
  /** Floor on the radius in screen px, so the targets stay usable zoomed out. */
  minRadiusPx: 56,
  /** A tool is hit within this fraction of the radius of its center. */
  targetRadiusRatio: 0.4,
  /** In the color wheel, the middle within this fraction of the radius keeps
   * the current color. Larger than `targetRadiusRatio`, so finishing the
   * stroke onto the dot the pen was aiming at picks nothing. */
  colorDeadRatio: 0.45,
}

type Point = { x: number; y: number }

export type WheelTool = 'eraser' | 'highlight' | 'select' | 'draw'

/** Unit directions from the center: eraser 12 o'clock, highlighter 3, Browse 6, pen 9. */
export const WHEEL_TARGETS: { tool: WheelTool; dx: number; dy: number }[] = [
  { tool: 'eraser', dx: 0, dy: -1 },
  { tool: 'highlight', dx: 1, dy: 0 },
  { tool: 'select', dx: 0, dy: 1 },
  { tool: 'draw', dx: -1, dy: 0 },
]

/** How a target looks: exactly as its dot in the HighlighterSlider cross. The
 * eraser and Browse are rings with their icon in the row's color; pen and
 * highlighter are filled with the active color and carry the white
 * overlay-blended tool icon. */
export function wheelDotLook(tool: WheelTool, colorId: string) {
  if (tool === 'eraser' || tool === 'select') {
    const slot = CROSS_ROWS.find(s => s.id === tool)!
    const color = slot.color || '#888'
    return { fill: 'none', ring: color as string | null, maskUrl: slot.svgIcon!, iconColor: color, blend: 'normal' as 'overlay' | 'normal' }
  }
  const fill = CROSS_ROWS.find(s => s.id === colorId)?.color ?? '#ffc940'
  return { fill, ring: null as string | null, maskUrl: tool === 'draw' ? ZONE_PENCIL_MASK_URL : ZONE_HIGHLIGHT_MASK_URL, iconColor: 'white', blend: 'overlay' as 'overlay' | 'normal' }
}

/** The color wheel's discrete segments: the slider's nine colors, in its row
 * order, clockwise from 12 o'clock. */
export const WHEEL_COLORS = CROSS_ROWS.filter(s => s.id !== 'eraser' && s.id !== 'select')

/** The color under `point` in a color wheel centered at `center`: none in the
 * middle (keep the current color) or outside the wheel. */
export function wheelColorAt(center: Point, point: Point, radius: number): string | null {
  const d = distance(center, point)
  if (d < radius * penToolWheel.colorDeadRatio || d > radius) return null
  const step = 2 * Math.PI / WHEEL_COLORS.length
  const angle = Math.atan2(point.x - center.x, center.y - point.y)
  const index = Math.floor(((angle + step / 2) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) / step)
  return WHEEL_COLORS[index].id
}

export function wheelRadius(zoom: number) {
  return Math.max(penToolWheel.minRadiusPx, penToolWheel.radiusWidths * SMALL_HIGHLIGHT_WIDTH * zoom)
}

export function wheelTargetAt(center: { x: number; y: number }, point: { x: number; y: number }, radius: number): WheelTool | null {
  for (const t of WHEEL_TARGETS) {
    if (distance(point, { x: center.x + t.dx * radius, y: center.y + t.dy * radius }) <= radius * penToolWheel.targetRadiusRatio) return t.tool
  }
  return null
}

/** `colors` is the second step: the pen or highlighter was reached without
 * lifting, and the wheel is now the colors, centered on that tool's dot. */
export type WheelView = {
  phase: 'ghost' | 'solid' | 'colors' | 'closing'; x: number; y: number; radius: number; current: WheelTool | null; hover: WheelTool | null
  /** Only in `colors`: the tool being colored, the current color and the one under the pen. */
  colorTool?: 'draw' | 'highlight'; color?: string; colorHover?: string | null
}

let view: WheelView | null = null
const listeners = new Set<() => void>()
export const penToolWheelView = {
  get: () => view,
  subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn) } },
  set(next: WheelView | null) { view = next; listeners.forEach(fn => fn()) },
}

/** A hold that starts at pen-down. Nothing is touched until it solidifies:
 * moving before then dissipates it and the pen's ordinary behavior continues.
 * Once solid the pen is the wheel's until lift. `toScreen` maps an event on any
 * of `sources` to top-window screen px. */
export function beginPenToolWheel(editor: Editor, opts: {
  pointerId: number
  start: Point
  sources: EventTarget[]
  toScreen: (e: PointerEvent) => Point
  /** Called once when it solidifies, to take the pen away from the active tool. */
  onSolid?: () => void
  /** Keep the solid hold's events (and the click after lift) from the page under it. */
  consume?: boolean
}) {
  if (!penToolWheel.enabled()) return null
  const radius = wheelRadius(editor.getZoomLevel())
  const toolId = editor.getCurrentToolId()
  const current = WHEEL_TARGETS.some(t => t.tool === toolId) ? toolId as WheelTool : null
  const color = (editor.getInstanceState().stylesForNextShape?.['tldraw:color'] as string) || 'yellow'
  let solid = false
  let done = false
  let colors: { tool: 'draw' | 'highlight'; center: Point } | null = null
  const show = (phase: WheelView['phase'], hover: WheelTool | null = null) =>
    penToolWheelView.set({ phase, x: opts.start.x, y: opts.start.y, radius, current, hover })
  const showColors = (point: Point) => {
    const { tool, center } = colors!
    penToolWheelView.set({ phase: 'colors', x: center.x, y: center.y, radius, current, hover: tool, colorTool: tool, color, colorHover: wheelColorAt(center, point, radius) })
  }
  const ghostTimer = setTimeout(() => { if (!done) show('ghost') }, penToolWheel.ghostMs)
  const solidTimer = setTimeout(() => {
    if (done) return
    solid = true
    opts.onSolid?.()
    show('solid')
  }, penToolWheel.solidMs)

  const consume = (e: Event) => { if (opts.consume) { e.preventDefault(); e.stopImmediatePropagation() } }
  const swallowClick = (e: Event) => { e.preventDefault(); e.stopImmediatePropagation() }
  const finish = () => {
    done = true
    clearTimeout(ghostTimer)
    clearTimeout(solidTimer)
    for (const s of opts.sources) {
      s.removeEventListener('pointermove', onMove, true)
      s.removeEventListener('pointerup', onUp, true)
      s.removeEventListener('pointercancel', onCancel, true)
    }
    window.removeEventListener('blur', onBlur)
    document.removeEventListener('visibilitychange', onBlur)
    if (penToolWheelView.get()) {
      penToolWheelView.set({ ...penToolWheelView.get()!, phase: 'closing', hover: null, colorHover: null })
      setTimeout(() => { if (penToolWheelView.get()?.phase === 'closing') penToolWheelView.set(null) }, 200)
    }
  }
  const onMove = (event: Event) => {
    const e = event as PointerEvent
    if (e.pointerId !== opts.pointerId) return
    const point = opts.toScreen(e)
    if (!solid) {
      if (distance(opts.start, point) > PENCIL_HOLD_DRIFT_PX) finish()
      return
    }
    consume(e)
    if (colors) return showColors(point)
    const hover = wheelTargetAt(opts.start, point, radius)
    // Reaching the pen or highlighter without lifting turns the wheel into
    // that tool's colors, centered on the dot the pen reached.
    if (hover === 'draw' || hover === 'highlight') {
      const t = WHEEL_TARGETS.find(t => t.tool === hover)!
      colors = { tool: hover, center: { x: opts.start.x + t.dx * radius, y: opts.start.y + t.dy * radius } }
      return showColors(point)
    }
    show('solid', hover)
  }
  const onUp = (event: Event) => {
    const e = event as PointerEvent
    if (e.pointerId !== opts.pointerId) return
    const wasSolid = solid
    const point = opts.toScreen(e)
    const tool = colors ? colors.tool : wasSolid ? wheelTargetAt(opts.start, point, radius) : null
    const pickedColor = colors ? wheelColorAt(colors.center, point, radius) : null
    if (wasSolid) {
      consume(e)
      if (opts.consume) for (const s of opts.sources) {
        s.addEventListener('click', swallowClick, true)
        setTimeout(() => s.removeEventListener('click', swallowClick, true), 400)
      }
    }
    finish()
    if (pickedColor) editor.setStyleForNextShapes(DefaultColorStyle, pickedColor)
    if (tool) editor.setCurrentTool(tool)
  }
  const onCancel = (event: Event) => { if ((event as PointerEvent).pointerId === opts.pointerId) finish() }
  // Moving focus into an app iframe blurs the window while the app keeps focus.
  const onBlur = () => { if (!document.hasFocus() || document.hidden) finish() }
  for (const s of opts.sources) {
    s.addEventListener('pointermove', onMove, true)
    s.addEventListener('pointerup', onUp, true)
    s.addEventListener('pointercancel', onCancel, true)
  }
  window.addEventListener('blur', onBlur)
  document.addEventListener('visibilitychange', onBlur)
  return { cancel: finish, isSolid: () => solid }
}
