/**
 * HighlighterSlider — ghost 2D color/tool grid rendered in InFrontOfTheCanvas.
 *
 * Columns are tools (highlighter, pencil), rows are colors. Eraser and browse
 * are rows present in BOTH columns. The origin column is always rendered at
 * the cursor with the other tool one step left, so moving left always switches
 * tool while keeping the color (purple highlighter -> purple pencil).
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
  ZONE_PENCIL_MASK_URL,
  hlMaskUrl,
  zoneOriginRow,
  zoneOriginCol,
  zoneOtherCol,
  zoneRowForY,
  zoneColForX,
  zoneCellLabel,
  applyZoneCell,
  zoneTopForMode,
  type ZoneToolCol,
} from '../highlighterSlots'

const isTouch = typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches
const DOT_SIZE = 14
const DOT_GAP = 6
const ROW_STEP = DOT_SIZE + DOT_GAP
// Column pitch: wider than the row pitch so the enlarged active dot (20px)
// never touches its neighbor column.
const COL_STEP = 30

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
  const originRow = useMemo(
    () => zoneOriginRow(activeToolId, activeColorName),
    [activeToolId, activeColorName]
  )
  const originCol: ZoneToolCol = useMemo(
    () => zoneOriginCol(activeToolId),
    [activeToolId]
  )

  const [cursorY, setCursorY] = useState<number | null>(null)
  const [cursorX, setCursorX] = useState<number | null>(null)
  const [dragging, setDragging] = useState(false)
  const [dragRow, setDragRow] = useState<number | null>(null)
  const [dragCol, setDragCol] = useState<ZoneToolCol | null>(null)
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
      setDragRow(null)
      setDragCol(null)
      setDragStartY(0)
      setDragStartX(0)
      setCursorY(null)
      setCursorX(null)
      toolNameHud.hide()
    }
    window.addEventListener('blur', onBlur)
    return () => window.removeEventListener('blur', onBlur)
  }, [])

  // Drive shared ToolNameHud while dragging — replaces the inline pill that
  // used to render here. PhoneHighlighterButton uses the same bus. Must
  // come BEFORE the early returns (hooks rule).
  const _displayRowForHud = dragRow ?? originRow
  const _displayColForHud = dragCol ?? originCol
  useEffect(() => {
    if (!showHud) { toolNameHud.hide(); return }
    const slot = ZONE_ROWS[_displayRowForHud]
    if (!slot) { toolNameHud.hide(); return }
    if (dragging) {
      toolNameHud.show(zoneCellLabel(_displayColForHud, _displayRowForHud), slot.color || '#888')
    } else {
      toolNameHud.fade()
    }
  }, [showHud, _displayRowForHud, _displayColForHud, dragging])

  // Only show when zone mode is enabled and not in embed mode
  if (isEmbed) return null
  if (!zoneEnabled) return null
  if (isTouch && !isPenMode) return null

  const activateCell = (col: ZoneToolCol, row: number) => {
    applyZoneCell(
      col,
      row,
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

  const sliderTop = (cy: number, centerRow: number) =>
    cy - centerRow * ROW_STEP - DOT_SIZE / 2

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
    setCursorX(e.clientX)
    setDragging(false)
    setDragRow(null)
    setDragCol(null)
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
      const top = sliderTop(dragStartY, originRow)
      setDragRow(zoneRowForY(e.clientY, top, ROW_STEP))
      setDragCol(zoneColForX(e.clientX, dragStartX, originCol, COL_STEP))
    }
  }

  const handlePointerUp = (e: React.PointerEvent) => {
    if (isTouch && e.pointerType !== 'pen') return
    ;(e.target as HTMLElement).releasePointerCapture(e.pointerId)
    if (dragging && dragRow !== null && dragCol !== null) {
      activateCell(dragCol, dragRow)
    } else if (!dragging && dragStartY) {
      activateCell(originCol, originRow)
    }
    setDragging(false)
    setDragRow(null)
    setDragCol(null)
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
    setDragRow(null)
    setDragCol(null)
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

  const displayRow = dragRow ?? originRow
  const displayCol = dragCol ?? originCol
  // While dragging the grid is anchored at the drag start on BOTH axes, so the
  // origin cell stays put and the pointer can leave it in any direction.
  const displayY = dragging ? dragStartY : cursorY
  const displayX = dragging ? dragStartX : cursorX
  const showSlider = displayY !== null && displayX !== null
  const top = displayY ? sliderTop(displayY, originRow) : 0
  const otherCol = zoneOtherCol(originCol)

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
      {/* Grid dots at cursor position — origin column at the cursor, other tool one step left */}
      {showSlider && (
        <>
          {([otherCol, originCol] as ZoneToolCol[]).map((col) => (
            <div key={col} style={{
              position: 'fixed',
              left: (col === originCol ? (displayX as number) : (displayX as number) - COL_STEP) - DOT_SIZE / 2,
              top,
              display: 'flex', flexDirection: 'column', gap: DOT_GAP,
              alignItems: 'center', pointerEvents: 'none',
            }}>
              {ZONE_ROWS.map((slot, i) => {
                const isPointing = dragStartY > 0
                const highlighted = i === displayRow && col === displayCol
                const dotColor = slot.color
                const isToolSlot = !!slot.svgIcon
                const dotW = isPointing && highlighted ? DOT_SIZE + 6 : DOT_SIZE
                // Pencil-column colors get the pencil glyph; everything else keeps its own icon.
                const maskUrl = col === 'pencil' && !isToolSlot ? ZONE_PENCIL_MASK_URL : hlMaskUrl(slot)
                return <div key={slot.id} style={{
                  position: 'relative',
                  width: dotW, height: dotW,
                  borderRadius: '50%',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  boxSizing: 'border-box',
                  transition: 'all 0.08s',
                  opacity: isPointing ? (highlighted ? 0.9 : 0.25) : 0.12,
                  // Color slots: filled circle; tool slots: ring
                  background: isToolSlot ? 'none' : dotColor,
                  boxShadow: isToolSlot ? `inset 0 0 0 1.5px ${dotColor}` : 'none',
                }}>
                  {/* Icon — color slots: white overlay-blended; tool slots: colored */}
                  <span style={{
                    display: 'block',
                    width: dotW * 0.7, height: dotW * 0.7,
                    WebkitMaskImage: `url("${maskUrl}")`,
                    maskImage: `url("${maskUrl}")`,
                    WebkitMaskSize: '100%', maskSize: '100%',
                    WebkitMaskRepeat: 'no-repeat', maskRepeat: 'no-repeat',
                    WebkitMaskPosition: 'center', maskPosition: 'center',
                    backgroundColor: isToolSlot ? dotColor : 'white',
                    mixBlendMode: isToolSlot ? 'normal' : 'overlay',
                    opacity: isToolSlot ? 1 : 0.8,
                  }} />
                </div>
              })}
            </div>
          ))}
        </>
      )}
      {/* HUD is rendered by the shared ToolNameHud component (mounted in
          SvgDocument). The toolNameHud bus is driven from the effect below. */}
    </div>
  )
}
