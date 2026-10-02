/**
 * HighlighterSlider — ghost cross tool/color picker in InFrontOfTheCanvas.
 *
 * A cross, not a grid: a vertical color axis crossed by a horizontal tool
 * axis, ghosted under the cursor with the current tool x color at the
 * intersection. Only pen and highlighter have color — eraser and browse are
 * tools on the tool axis. The tool axis intersects the color axis wherever
 * the cursor is (the current color). Pen-down ghosts the cross without
 * moving the cursor; drag along an axis to pick, release to commit.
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
  crossDominantAxis,
  crossColorCell,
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
  const [dragAxis, setDragAxis] = useState<'color' | 'tool' | null>(null)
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
      setDragAxis(null)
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

  // The displayed cell: the drag pick along the committed axis, else origin.
  const displayCell: { col: ZoneToolCol; row: number } =
    dragAxis === 'tool' && dragToolIdx !== null
      ? crossToolCell(CROSS_TOOL_ORDER[dragToolIdx], activeColorName)
      : dragAxis === 'color' && dragColorIdx !== null
        ? crossColorCell(CROSS_COLORS[dragColorIdx].id, currentIsDraw)
        : crossToolCell(originTool, activeColorName)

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
    setDragAxis(null)
    setDragColorIdx(null)
    setDragToolIdx(null)
    ;(e.target as HTMLElement).setPointerCapture(e.pointerId)
  }

  const handlePointerMove = (e: React.PointerEvent) => {
    if (isTouch && e.pointerType !== 'pen') return
    setCursorY(e.clientY)
    setCursorX(e.clientX)
    if (!dragging && dragStartY && (Math.abs(e.clientY - dragStartY) > 6 || Math.abs(e.clientX - dragStartX) > 6)) {
      setDragging(true)
      setShowHud(true)
      if (hudFadeRef.current) clearTimeout(hudFadeRef.current)
    }
    if (dragging) {
      const axis = crossDominantAxis(e.clientX - dragStartX, e.clientY - dragStartY)
      setDragAxis(axis)
      if (axis === 'color') {
        const top = sliderTop(dragStartY, originColorIdx)
        setDragColorIdx(crossColorIdxForY(e.clientY, top, ROW_STEP))
        setDragToolIdx(null)
      } else {
        setDragToolIdx(crossToolIdxForX(e.clientX, dragStartX, originToolIdx, COL_STEP))
        setDragColorIdx(null)
      }
    }
  }

  const handlePointerUp = (e: React.PointerEvent) => {
    if (isTouch && e.pointerType !== 'pen') return
    ;(e.target as HTMLElement).releasePointerCapture(e.pointerId)
    if (dragging && dragAxis === 'tool' && dragToolIdx !== null) {
      activateCell(crossToolCell(CROSS_TOOL_ORDER[dragToolIdx], activeColorName))
    } else if (dragging && dragAxis === 'color' && dragColorIdx !== null) {
      activateCell(crossColorCell(CROSS_COLORS[dragColorIdx].id, currentIsDraw))
    } else if (!dragging && dragStartY) {
      activateCell(crossToolCell(originTool, activeColorName))
    }
    setDragging(false)
    setDragAxis(null)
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
    setDragAxis(null)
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

  // While dragging the cross is anchored at the drag start on BOTH axes, so
  // the origin cell stays put and the pointer can leave it in any direction.
  const displayY = dragging ? dragStartY : cursorY
  const displayX = dragging ? dragStartX : cursorX
  const showSlider = displayY !== null && displayX !== null
  const top = displayY ? sliderTop(displayY, originColorIdx) : 0
  const left = displayX ? sliderLeft(displayX, originToolIdx) : 0
  // The live pick along the committed axis; off-axis stays at origin.
  const displayColorIdx = dragAxis === 'color' && dragColorIdx !== null ? dragColorIdx : originColorIdx
  const displayToolIdx = dragAxis === 'tool' && dragToolIdx !== null ? dragToolIdx : originToolIdx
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
              const highlighted = i === displayColorIdx && (dragAxis !== 'tool' || !dragging)
              const dotW = isPointing && highlighted ? DOT_SIZE + 6 : DOT_SIZE
              return <CrossDot
                key={slot.id}
                size={dotW}
                opacity={dotOpacity(highlighted)}
                fill={slot.color}
                ring={null}
                maskUrl={colorAxisMaskUrl}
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
              if (i === originToolIdx) return null
              const highlighted = i === displayToolIdx && (dragAxis !== 'color' || !dragging)
              const dotW = isPointing && highlighted ? DOT_SIZE + 6 : DOT_SIZE
              const opacity = dotOpacity(highlighted)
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
