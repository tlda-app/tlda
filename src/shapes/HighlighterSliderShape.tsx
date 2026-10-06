/**
 * HighlighterSlider — ghost cross tool/color picker in InFrontOfTheCanvas.
 *
 * A cross, not a grid: a vertical color axis crossed by a horizontal tool
 * axis, ghosted under the cursor with the current tool x color at the
 * intersection. Only pen and highlighter have color — eraser and browse are
 * tools on the tool axis. The tool axis intersects the color axis wherever
 * the cursor is (the current color). Pen-down ghosts the cross without
 * moving the cursor; both axes track the drag live (color from vertical,
 * tool from horizontal, diagonals included), the cross follows the live pick
 * with the pick cell at the intersection, and release commits it.
 *
 * The parent tl-canvas__in-front div calls editor.markEventAsHandled on
 * pointerDown/pointerUp, so events on elements with pointerEvents:'all'
 * inside it are automatically marked as handled — tldraw won't process them
 * through the current tool. No stopPropagation, no dispatch wrapping.
 *
 * On iPad: only responds to pen (isPen), only shows in pen mode.
 * On desktop: responds to mouse.
 */
import { useState, useRef, useEffect, useLayoutEffect, useMemo } from 'react'
import {
  useEditor,
  useValue,
  DefaultColorStyle,
} from 'tldraw'
import { toolNameHud } from '../overlays/ToolNameHud'
import { getPref, subscribePref } from '../preferences'
import { getZoneWidth } from '../panels/TocTab'


import {
  ZONE_ROWS,
  CROSS_COLORS,
  CROSS_TOOL_ORDER,
  ZONE_PENCIL_MASK_URL,
  ZONE_HIGHLIGHT_MASK_URL,
  crossOriginColorIdx,
  crossOriginTool,
  crossColorIdxForY,
  crossToolIdxForX,
  crossToolCell,
  zoneCellLabel,
  applyZoneCell,
  zoneTopForMode,
  type ZoneToolCol,
  type CrossTool,
} from '../highlighterSlots'

const isTouch = typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches
const DOT_SIZE = 14
const DOT_GAP = 6
const ROW_STEP = DOT_SIZE + DOT_GAP
// Column pitch: wider than the row pitch so the enlarged active dot (20px)
// never touches its neighbor on the tool axis.
const COL_STEP = 30

/** One ghost dot. Color dots are filled circles; tool dots without color
 *  (eraser, browse) are rings. Icons are white overlay-blended on fills,
 *  colored on rings. */
function CrossDot({
  size,
  opacity,
  fill,
  ring,
  maskUrl,
  iconColor,
  blend,
}: {
  size: number
  opacity: number
  fill: string
  ring: string | null
  maskUrl: string
  iconColor: string
  blend: 'overlay' | 'normal'
}) {
  return <div style={{
    position: 'relative',
    width: size, height: size,
    borderRadius: '50%',
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    boxSizing: 'border-box',
    transition: 'all 0.08s',
    opacity,
    background: fill,
    boxShadow: ring ? `inset 0 0 0 1.5px ${ring}` : 'none',
  }}>
    <span style={{
      display: 'block',
      width: size * 0.7, height: size * 0.7,
      WebkitMaskImage: `url("${maskUrl}")`,
      maskImage: `url("${maskUrl}")`,
      WebkitMaskSize: '100%', maskSize: '100%',
      WebkitMaskRepeat: 'no-repeat', maskRepeat: 'no-repeat',
      WebkitMaskPosition: 'center', maskPosition: 'center',
      backgroundColor: iconColor,
      mixBlendMode: blend,
      opacity: blend === 'normal' ? 1 : 0.8,
    }} />
  </div>
}

export function HighlighterSlider() {
  // Hide in embed mode (fleet shared doc iframe)
  const isEmbed = typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('embed')
  // Default ON. Toggled from the prefs menu (server-backed pref).
  const [zoneEnabled, setZoneEnabled] = useState(() => getPref('hl-zone-enabled'))
  // Third copy of this default, and the one that had diverged furthest: it read
  // the legacy localStorage key directly and never consulted the pref, so it
  // carried its own 60 and its own 20/250 clamp. getZoneWidth is the one reader.
  const [zoneWidth, setZoneWidth] = useState(() => getZoneWidth())
  // subscribePref fires synchronously in-tab the instant the pref changes — no polling.
  useEffect(() => subscribePref(() => setZoneEnabled(getPref('hl-zone-enabled'))), [])
  // Exclusive open mode (button XOR hover): in button mode the hover trigger
  // strip is inert, so the zone takes its full height (see zoneTopForMode).
  const [buttonMode, setButtonMode] = useState(() => getPref('toc-button-mode'))
  useEffect(() => subscribePref(() => setButtonMode(getPref('toc-button-mode'))), [])
  useEffect(() => {
    const handler = (e: Event) => setZoneWidth((e as CustomEvent).detail)
    window.addEventListener('zone-width-change', handler)
    return () => window.removeEventListener('zone-width-change', handler)
  }, [])
  // AND SUBSCRIBE TO THE PREF, like the two above it. The window event only
  // fires while the thumb is being dragged in this tab, so a zone mounted
  // before the pref arrived -- a fresh load, a second tab, a shape that mounts
  // late -- kept whatever `getZoneWidth()` returned at mount and never caught
  // up. The TOC's own strip does not share the fault because it is driven by
  // the `--zone-width` CSS variable from `applyZoneWidth()`, a different path.
  //
  // So the two widths that are meant to be one number could disagree, and did:
  // Skip's trigger strip at the 250 maximum while the highlighter zone beside
  // it stayed at the 50 default. Reported 2026-10-06 after it cost him a class.
  useEffect(() => subscribePref(() => setZoneWidth(getZoneWidth())), [])
  const editor = useEditor()
  const isPenMode = useValue('is pen mode', () => editor.getInstanceState().isPenMode, [editor])

  // Derive origin reactively from editor state — shared source of truth with button-slider
  const activeToolId = useValue('toolId', () => editor.getCurrentToolId(), [editor])
  const activeColorName = useValue('colorName', () =>
    (editor.getInstanceState().stylesForNextShape?.['tldraw:color'] as string) || 'yellow',
    [editor]
  )
  const originColorIdx = useMemo(
    () => crossOriginColorIdx(activeColorName),
    [activeColorName]
  )
  const originTool: CrossTool = useMemo(
    () => crossOriginTool(activeToolId),
    [activeToolId]
  )
  const originToolIdx = CROSS_TOOL_ORDER.indexOf(originTool)
  const currentIsDraw = activeToolId === 'draw'
  // Hex fill for the pen/highlighter tool dots. The color style always names
  // a real color, but fall back to yellow rather than rendering nothing.
  const activeColorHex = useMemo(
    () => ZONE_ROWS.find(s => s.id === activeColorName)?.color ?? '#ffc940',
    [activeColorName]
  )
  // Color-axis dots preview the current tool in each color (pencil stays
  // pencil; from anywhere else a color means highlighter).
  const colorAxisMaskUrl = currentIsDraw ? ZONE_PENCIL_MASK_URL : ZONE_HIGHLIGHT_MASK_URL

  const [cursorY, setCursorY] = useState<number | null>(null)
  const [cursorX, setCursorX] = useState<number | null>(null)
  const [dragging, setDragging] = useState(false)
  const [dragColorIdx, setDragColorIdx] = useState<number | null>(null)
  const [dragToolIdx, setDragToolIdx] = useState<number | null>(null)
  const [dragStartY, setDragStartY] = useState(0)
  const [dragStartX, setDragStartX] = useState(0)
  const lastTapTime = useRef(0)
  const [showHud, setShowHud] = useState(false)
  const hudFadeRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Dynamically measure TOC panel height so the slider starts below it in
  // hover mode (unused in button mode, where the zone runs full height)
  const [tocBottom, setTocBottom] = useState(0)
  useLayoutEffect(() => {
    const tocEl = document.querySelector('.doc-panel') as HTMLElement | null
    if (!tocEl) return
    const update = () => {
      const rect = tocEl.getBoundingClientRect()
      setTocBottom(rect.bottom)
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(tocEl)
    return () => ro.disconnect()
  }, [])

  // Reset drag state on blur — must be before early returns (hooks rule)
  useEffect(() => {
    const onBlur = () => {
      if (hudFadeRef.current) { clearTimeout(hudFadeRef.current); hudFadeRef.current = null }
      setShowHud(false)
      setDragging(false)
      setDragColorIdx(null)
      setDragToolIdx(null)
      setDragStartY(0)
      setDragStartX(0)
      setCursorY(null)
      setCursorX(null)
      toolNameHud.hide()
    }
    window.addEventListener('blur', onBlur)
    return () => window.removeEventListener('blur', onBlur)
  }, [])

  // The live pick: both axes track the drag (color from vertical, tool from
  // horizontal), else the origin. A color pick whose tool never left a
  // colorless origin lands on highlighter — only pen and highlighter have
  // color (a vertical drag from eraser/browse keeps switching to
  // highlighter in the new color). An explicit horizontal colorless-tool
  // choice stands as that tool.
  const liveColorIdx = dragging && dragColorIdx !== null ? dragColorIdx : originColorIdx
  const liveToolIdx = dragging && dragToolIdx !== null ? dragToolIdx : originToolIdx
  const liveTool = CROSS_TOOL_ORDER[liveToolIdx]
  const toolAtColorlessOrigin =
    liveToolIdx === originToolIdx && (liveTool === 'eraser' || liveTool === 'select')
  const resolvedTool: CrossTool =
    toolAtColorlessOrigin && liveColorIdx !== originColorIdx ? 'highlight' : liveTool
  const displayCell: { col: ZoneToolCol; row: number } =
    crossToolCell(resolvedTool, CROSS_COLORS[liveColorIdx].id)

  // Drive shared ToolNameHud while dragging — replaces the inline pill that
  // used to render here. PhoneHighlighterButton uses the same bus. Must
  // come BEFORE the early returns (hooks rule).
  const _displayCellRow = displayCell.row
  const _displayCellCol = displayCell.col
  useEffect(() => {
    if (!showHud) { toolNameHud.hide(); return }
    const slot = ZONE_ROWS[_displayCellRow]
    if (!slot) { toolNameHud.hide(); return }
    if (dragging) {
      toolNameHud.show(zoneCellLabel(_displayCellCol, _displayCellRow), slot.color || '#888')
    } else {
      toolNameHud.fade()
    }
  }, [showHud, _displayCellRow, _displayCellCol, dragging])

  // Only show when zone mode is enabled and not in embed mode
  if (isEmbed) return null
  if (!zoneEnabled) return null
  if (isTouch && !isPenMode) return null

  const activateCell = (cell: { col: ZoneToolCol; row: number }) => {
    applyZoneCell(
      cell.col,
      cell.row,
      (colorId) => editor.setStyleForNextShapes(DefaultColorStyle, colorId),
      (tool) => editor.setCurrentTool(tool),
    )
  }

  const undoLastHighlight = () => {
    const shapes = editor.getCurrentPageShapes()
    const highlights = shapes
      .filter((s: any) => s.type === 'highlight')
      .sort((a: any, b: any) => (b.index || '').localeCompare(a.index || ''))
    if (highlights.length > 0) editor.deleteShape(highlights[0].id)
  }

  const sliderTop = (cy: number, centerIdx: number) =>
    cy - centerIdx * ROW_STEP - DOT_SIZE / 2
  const sliderLeft = (cx: number, centerIdx: number) =>
    cx - centerIdx * COL_STEP - DOT_SIZE / 2

  // No stopPropagation — tl-canvas__in-front parent already calls markEventAsHandled
  const handlePointerDown = (e: React.PointerEvent) => {
    if (isTouch && e.pointerType !== 'pen') return

    const now = Date.now()
    if (now - lastTapTime.current < 400) {
      undoLastHighlight()
      lastTapTime.current = 0
      return
    }
    lastTapTime.current = now
    setDragStartY(e.clientY)
    setDragStartX(e.clientX)
    // Ghost the cross on pen-down even with no prior hover (touch pens):
    // both axes anchor here, so the origin cell is under the cursor.
    setCursorY(e.clientY)
    setCursorX(e.clientX)
    setDragging(false)
    setDragColorIdx(null)
    setDragToolIdx(null)
    ;(e.target as HTMLElement).setPointerCapture(e.pointerId)
  }

  const handlePointerMove = (e: React.PointerEvent) => {
    if (isTouch && e.pointerType !== 'pen') return
    setCursorY(e.clientY)
    setCursorX(e.clientX)
    const started = !dragging && dragStartY &&
      (Math.abs(e.clientY - dragStartY) > 6 || Math.abs(e.clientX - dragStartX) > 6)
    if (started) {
      setDragging(true)
      setShowHud(true)
      if (hudFadeRef.current) clearTimeout(hudFadeRef.current)
    }
    if (dragging || started) {
      // Both axes track the same gesture from the pen-down anchor; the move
      // that starts the drag already picks (state updates are async, so the
      // stale `dragging` value alone would skip it).
      const top = sliderTop(dragStartY, originColorIdx)
      setDragColorIdx(crossColorIdxForY(e.clientY, top, ROW_STEP))
      setDragToolIdx(crossToolIdxForX(e.clientX, dragStartX, originToolIdx, COL_STEP))
    }
  }

  const handlePointerUp = (e: React.PointerEvent) => {
    if (isTouch && e.pointerType !== 'pen') return
    ;(e.target as HTMLElement).releasePointerCapture(e.pointerId)
    if (dragging) {
      activateCell(displayCell)
    } else if (!dragging && dragStartY) {
      activateCell(crossToolCell(originTool, activeColorName))
    }
    setDragging(false)
    setDragColorIdx(null)
    setDragToolIdx(null)
    setDragStartY(0)
    setDragStartX(0)
    setCursorY(null)
    setCursorX(null)
    if (hudFadeRef.current) clearTimeout(hudFadeRef.current)
    hudFadeRef.current = setTimeout(() => setShowHud(false), 500)
  }

  const resetDrag = () => {
    if (hudFadeRef.current) { clearTimeout(hudFadeRef.current); hudFadeRef.current = null }
    setShowHud(false)
    setDragging(false)
    setDragColorIdx(null)
    setDragToolIdx(null)
    setDragStartY(0)
    setDragStartX(0)
    setCursorY(null)
    setCursorX(null)
  }

  const handlePointerCancel = (_e: React.PointerEvent) => {
    resetDrag()
  }

  const handlePointerEnter = (e: React.PointerEvent) => {
    if (isTouch && e.pointerType !== 'pen') return
    setCursorY(e.clientY)
    setCursorX(e.clientX)
  }

  const handlePointerLeave = (_e: React.PointerEvent) => {
    if (!dragging) { setCursorY(null); setCursorX(null) }
  }

  // The pick mapping stays anchored at pen-down; the drawn cross follows the
  // live pick, so the intersection is the pick cell and both axes track the
  // gesture. (Centering the live pick at the shifted cursor keeps the same
  // dot grid: the shift and the center index cancel out.)
  const displayY = dragging ? dragStartY + (liveColorIdx - originColorIdx) * ROW_STEP : cursorY
  const displayX = dragging ? dragStartX + (liveToolIdx - originToolIdx) * COL_STEP : cursorX
  const showSlider = displayY !== null && displayX !== null
  const top = displayY ? sliderTop(displayY, liveColorIdx) : 0
  const left = displayX ? sliderLeft(displayX, liveToolIdx) : 0
  const isPointing = dragStartY > 0
  const eraserSlot = ZONE_ROWS.find(s => s.id === 'eraser')
  const selectSlot = ZONE_ROWS.find(s => s.id === 'select')

  const dotOpacity = (highlighted: boolean) =>
    isPointing ? (highlighted ? 0.9 : 0.25) : 0.12

  return (
    <div
      className="desktop-hl-zone"
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      style={{
        position: 'absolute', right: 0, top: zoneTopForMode(buttonMode, tocBottom), bottom: '10%', width: zoneWidth,
        zIndex: 999, cursor: 'pointer', touchAction: 'none',
        pointerEvents: 'all',
      }}
    >
      {/* Cross at the cursor: color axis vertical, tool axis horizontal,
          intersecting at the current tool x color. The intersection dot is
          rendered once, on the color axis. */}
      {showSlider && (
        <>
          <div style={{
            position: 'fixed',
            left: (displayX as number) - DOT_SIZE / 2,
            top,
            display: 'flex', flexDirection: 'column', gap: DOT_GAP,
            alignItems: 'center', pointerEvents: 'none',
          }}>
            {CROSS_COLORS.map((slot, i) => {
              const highlighted = i === liveColorIdx
              const dotW = isPointing && highlighted ? DOT_SIZE + 6 : DOT_SIZE
              // The intersection shows the pick: a ring for a colorless tool,
              // else the live color with the picked tool's icon.
              if (highlighted && (resolvedTool === 'eraser' || resolvedTool === 'select')) {
                const pickSlot = resolvedTool === 'eraser' ? eraserSlot : selectSlot
                const dotColor = pickSlot?.color || '#888'
                return <CrossDot
                  key={slot.id}
                  size={dotW}
                  opacity={dotOpacity(highlighted)}
                  fill="none"
                  ring={dotColor}
                  maskUrl={pickSlot?.svgIcon || ''}
                  iconColor={dotColor}
                  blend="normal"
                />
              }
              const maskUrl = highlighted
                ? (resolvedTool === 'pencil' ? ZONE_PENCIL_MASK_URL : ZONE_HIGHLIGHT_MASK_URL)
                : colorAxisMaskUrl
              return <CrossDot
                key={slot.id}
                size={dotW}
                opacity={dotOpacity(highlighted)}
                fill={slot.color}
                ring={null}
                maskUrl={maskUrl}
                iconColor="white"
                blend="overlay"
              />
            })}
          </div>
          <div style={{
            position: 'fixed',
            left,
            top: (displayY as number) - DOT_SIZE / 2,
            display: 'flex', flexDirection: 'row', gap: COL_STEP - DOT_SIZE,
            alignItems: 'center', pointerEvents: 'none',
          }}>
            {CROSS_TOOL_ORDER.map((tool, i) => {
              // The pick cell renders once, on the color axis at the
              // intersection; the tool row keeps an empty slot so the four
              // columns never shift.
              if (i === liveToolIdx) return <div key={tool} style={{ width: DOT_SIZE, height: DOT_SIZE }} />
              // Tool-row dots never enlarge: the pick always shows at the
              // intersection on the color axis.
              const dotW = DOT_SIZE
              const opacity = dotOpacity(false)
              if (tool === 'pencil') {
                return <CrossDot key={tool} size={dotW} opacity={opacity}
                  fill={activeColorHex} ring={null}
                  maskUrl={ZONE_PENCIL_MASK_URL} iconColor="white" blend="overlay" />
              }
              if (tool === 'highlight') {
                return <CrossDot key={tool} size={dotW} opacity={opacity}
                  fill={activeColorHex} ring={null}
                  maskUrl={ZONE_HIGHLIGHT_MASK_URL} iconColor="white" blend="overlay" />
              }
              const slot = tool === 'eraser' ? eraserSlot : selectSlot
              const dotColor = slot?.color || '#888'
              return <CrossDot key={tool} size={dotW} opacity={opacity}
                fill="none" ring={dotColor}
                maskUrl={slot?.svgIcon || ''} iconColor={dotColor} blend="normal" />
            })}
          </div>
        </>
      )}
      {/* HUD is rendered by the shared ToolNameHud component (mounted in
          SvgDocument). The toolNameHud bus is driven from the effect below. */}
    </div>
  )
}
