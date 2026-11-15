import { type ReactNode, useState, useEffect, useRef, useCallback, useContext, useMemo, useSyncExternalStore } from 'react'
import { setStopRecordingCallback, setFinishPlacementCallback } from './tools/VoiceNoteTool'
import { setVoiceTarget, clearVoiceTarget, setVoiceAccumulator, stopRecording, isRecording, toggleRecording, voiceTap } from './voice.mjs'
import { createPortal } from 'react-dom'
import { useEditor, useValue, stopEventPropagation, DefaultColorStyle } from 'tldraw'
import { toolNameHud } from './overlays/ToolNameHud'
import type { Editor, TLShapeId } from 'tldraw'
import { ProjectContext } from './PanelContext'
import { getRecorderState, isAppRecordingOn, setAppRecording, subscribeRecorder } from './recording/recorder'
import { endStickySession, getStickySession, requestStickyWrap, startSticky, subscribeStickySession } from './sticky/stickySession'
import { isSignalConnected, writeSignal, onAgentHeartbeat } from './useYjsSync'
import type { AgentHeartbeatSignal } from './useYjsSync'
import { CornerButtonSlider } from './CornerButtonSlider'
import { isPhoneViewport } from './phoneViewport'
import { log } from './logger'
import { getPref, subscribePref } from './preferences'

import './DocumentPanel.css'
import { HTML_PAGE_FORMATS } from '../shared/document-formats.mjs'

// ======================
// Ping button
// ======================

export function PingButton() {
  const editor = useEditor()
  const [state, setState] = useState<'idle' | 'sending' | 'success' | 'error'>('idle')

  const ping = useCallback(async () => {
    if (state === 'sending') return
    setState('sending')
    try {
      if (!isSignalConnected()) throw new Error('Signal not connected')
      const center = editor.getViewportScreenCenter()
      const pt = editor.screenToPage(center)
      writeSignal('signal:ping', {
        id: 'signal:ping',
        typeName: 'signal',
        type: 'ping',
        viewport: { x: pt.x, y: pt.y },
      })

      // Screenshot capture handled by ScreenshotCapture component (via signal:screenshot-request)

      setState('success')
      setTimeout(() => setState('idle'), 1500)
    } catch {
      setState('error')
      setTimeout(() => setState('idle'), 2000)
    }
  }, [editor, state])

  const portalRef = useRef<HTMLDivElement | null>(null)
  if (!portalRef.current) {
    portalRef.current = document.createElement('div')
    document.body.appendChild(portalRef.current)
  }
  useEffect(() => {
    return () => { portalRef.current?.remove(); portalRef.current = null }
  }, [])

  return createPortal(
    <button
      className={`ping-button-standalone ping-button-standalone--${state}`}
      onClick={ping}
      onPointerDown={stopEventPropagation}
      onPointerUp={stopEventPropagation}
      onTouchStart={stopEventPropagation}
      onTouchEnd={stopEventPropagation}
      disabled={state === 'sending'}
      title="Ping agent"
    >
      <TldaTittle size={27} fill="currentColor"/>
    </button>,
    portalRef.current,
  )
}

// ======================
// Main panel
// ======================

type Tab = 'document' | 'project' | 'prefs'

function PanelSearch({
  query,
  setQuery,
}: {
  query: string
  setQuery: (value: string) => void
}) {
  return (
    <div className="search-input-wrap">
      <input
        className="search-input"
        type="search"
        placeholder="Search..."
        value={query}
        onChange={event => setQuery(event.target.value)}
      />
    </div>
  )
}

export function DocumentPanel({ documentTab, projectTab, prefsTab }: {
  documentTab: (query: string) => ReactNode
  projectTab?: (query: string) => ReactNode
  prefsTab: (query: string) => ReactNode
}) {
  const doc = useContext(ProjectContext)
  const isHtml = HTML_PAGE_FORMATS.has(doc?.format || '')
  const [tab, setTab] = useState<Tab>('document')
  const [query, setQuery] = useState('')
  const projectContent = projectTab?.(query)
  const [open, setOpen] = useState(false)
  const [dragOpen, setDragOpen] = useState(false)
  const panelRef = useRef<HTMLDivElement>(null)
  const openRef = useRef(open)
  openRef.current = open
  // Exclusive open mode: button XOR hover. In button mode the hover trigger
  // strip is inert (see .doc-panel--button-mode in DocumentPanel.css); in
  // hover mode the button is not rendered (see PhoneOverlay below).
  const buttonMode = useSyncExternalStore(subscribePref, () => getPref('toc-button-mode'))

  // Close on a pointer outside, WHATEVER KIND OF POINTER IT IS.
  //
  // Skip, 2026-09-20: "they also apparently changed the fucking TOC behavior so
  // there is an x button instead of clicking off closing it", and on how it got
  // here: "it rode in on the restyle... it didn't borrow the one thing from the
  // mobile version it was meant to". The one thing was dismissal: deleting
  // `phone-toc-backdrop` took click-off-to-close with it.
  //
  // This used to early-return on `pointerType === 'mouse'`, reasoning that
  // "desktop hover handles this". It does not. Hover-out only closes a panel
  // hover opened; open it by CLICKING the button and there is no hover to leave,
  // so nothing closed it and the ✕ was the only way out. The ✕ was never a
  // feature somebody added — it is what was left after dismissal was removed.
  //
  // The general rule, which is the correction rather than this instance:
  // dismissal behaves identically for mouse, touch and pen. A device-typed
  // branch in a dismiss path is the bug, not the fix.
  useEffect(() => {
    if (!open) return
    function onPointerDown(e: PointerEvent) {
      // The toggle button is not "outside". These listeners are CAPTURE phase,
      // so they run before the button's own handler and its
      // `stopEventPropagation` (a bubble-phase guard) cannot reach them —
      // without this, clicking ✕ would close here and the button's click would
      // reopen it, and the control would look dead.
      if ((e.target as Element)?.closest?.('.phone-toc-btn')) return
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    // Pointer events inside a document iframe never reach the parent listener.
    // Its bridge reports the press without consuming the document interaction.
    function onFramePointerDown(e: MessageEvent) {
      if (e.data?.type !== 'tlda-pointerdown' || !e.source) return
      const frame = Array.from(document.querySelectorAll('iframe'))
        .find(frame => frame.contentWindow === e.source)
      if (!frame || !panelRef.current || panelRef.current.contains(frame)) return
      window.dispatchEvent(new CustomEvent('toc-toggle', { detail: { open: false } }))
    }
    window.addEventListener('message', onFramePointerDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('message', onFramePointerDown)
    }
  }, [open])

  // Auto-open panel when a fleet drag enters the window — close when drag stops
  const dragTimeout = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    function onDragOver(e: DragEvent) {
      const types = e.dataTransfer?.types
      if (!types?.includes('text/plain') && !types?.includes('application/x-chat-attachment')) return
      if (!dragOpen) { setDragOpen(true); setTab('document') }
      // Reset close timer on every dragover — if no dragover for 500ms, drag ended
      if (dragTimeout.current) clearTimeout(dragTimeout.current)
      dragTimeout.current = setTimeout(() => setDragOpen(false), 500)
    }
    function onDrop() { setDragOpen(false) }
    // Use window (not document) — TLDraw's capture-phase handlers on document
    // call stopImmediatePropagation, preventing same-target capture listeners
    window.addEventListener('dragover', onDragOver, true)
    window.addEventListener('drop', onDrop, true)
    return () => {
      window.removeEventListener('dragover', onDragOver, true)
      window.removeEventListener('drop', onDrop, true)
      if (dragTimeout.current) clearTimeout(dragTimeout.current)
    }
  }, [dragOpen])

  // TLDraw-native drop target: open panel when shapes are dragged to right edge
  useEffect(() => {
    function onTocHover(e: Event) {
      const active = (e as CustomEvent).detail?.active
      if (active) {
        setDragOpen(true)
        setTab('document')
      } else {
        setDragOpen(false)
      }
    }
    window.addEventListener('toc-drop-hover', onTocHover)
    return () => window.removeEventListener('toc-drop-hover', onTocHover)
  }, [])

  // Three-line button entry path: toggle the same panel hover opens.
  useEffect(() => {
    function onTocToggle(e: Event) {
      const detail = (e as CustomEvent).detail as { open?: boolean } | undefined
      const next = detail?.open ?? !openRef.current
      openRef.current = next
      setOpen(next)
      window.dispatchEvent(new CustomEvent('toc-open-change', { detail: { open: next } }))
    }
    window.addEventListener('toc-toggle', onTocToggle)
    return () => window.removeEventListener('toc-toggle', onTocToggle)
  }, [])

  // Report closes the button did not initiate so it renders again.
  // Mounted alongside the close-on-outside-touch effect above so both observe
  // the same pointerdown stream; this one only reports, never sets state.
  useEffect(() => {
    function onPointerDown(e: PointerEvent) {
      // Same two rules as the effect above, for the same reasons: every pointer
      // kind dismisses, and the toggle button is not outside. If these two
      // disagree about what closed the panel, the button stays hidden while the
      // panel is closed — which is the state this listener exists to prevent.
      if ((e.target as Element)?.closest?.('.phone-toc-btn')) return
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) {
        window.dispatchEvent(new CustomEvent('toc-open-change', { detail: { open: false } }))
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [])

  return (
    <>
      <div
        ref={panelRef}
        className={`doc-panel${(open || dragOpen) ? ' doc-panel-open' : ''}${isHtml ? ' doc-panel--html' : ''}${buttonMode ? ' doc-panel--button-mode' : ''}`}
        onPointerDown={(e) => {
          stopEventPropagation(e)
          // Touch tap on collapsed strip → open
          if ((e.nativeEvent as PointerEvent).pointerType !== 'mouse' && !open) {
            openRef.current = true
            setOpen(true)
            window.dispatchEvent(new CustomEvent('toc-open-change', { detail: { open: true } }))
          }
        }}
        onPointerUp={stopEventPropagation}
        onPointerMove={stopEventPropagation}
        onTouchStart={stopEventPropagation}
        onTouchEnd={stopEventPropagation}
      >
        <div className="doc-panel-tabs">
          <button className={`doc-panel-tab ${tab === 'document' ? 'active' : ''}`} onClick={() => setTab('document')}>
            Document
          </button>
          {projectContent && <button className={`doc-panel-tab ${tab === 'project' ? 'active' : ''}`} onClick={() => setTab('project')}>
            Project
          </button>}
          <button className={`doc-panel-tab doc-panel-tab--gear ${tab === 'prefs' ? 'active' : ''}`} onClick={() => setTab('prefs')}>
            <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor"><path d="M8 4.5a3.5 3.5 0 100 7 3.5 3.5 0 000-7zM6 8a2 2 0 114 0 2 2 0 01-4 0z"/><path d="M9.4 1.2a1.5 1.5 0 00-2.8 0l-.3.9a.5.5 0 01-.7.3l-.8-.5a1.5 1.5 0 00-2 2l.5.8a.5.5 0 01-.3.7l-.9.3a1.5 1.5 0 000 2.8l.9.3a.5.5 0 01.3.7l-.5.8a1.5 1.5 0 002 2l.8-.5a.5.5 0 01.7.3l.3.9a1.5 1.5 0 002.8 0l.3-.9a.5.5 0 01.7-.3l.8.5a1.5 1.5 0 002-2l-.5-.8a.5.5 0 01.3-.7l.9-.3a1.5 1.5 0 000-2.8l-.9-.3a.5.5 0 01-.3-.7l.5-.8a1.5 1.5 0 00-2-2l-.8.5a.5.5 0 01-.7-.3l-.3-.9z"/></svg>
          </button>
        </div>
        <PanelSearch query={query} setQuery={setQuery} />
        {tab === 'document' && documentTab(query)}
        {tab === 'project' && projectContent}
        {tab === 'prefs' && prefsTab(query)}
      </div>
    </>
  )
}

function usePhoneSizedViewport(): boolean {
  const [phone, setPhone] = useState(() => isPhoneViewport())
  useEffect(() => {
    if (typeof window === 'undefined') return
    const sizeMedia = window.matchMedia?.('(max-width: 600px), (max-height: 600px)')
    const coarseMedia = window.matchMedia?.('(pointer: coarse)')
    const anyCoarseMedia = window.matchMedia?.('(any-pointer: coarse)')
    const update = () => setPhone(isPhoneViewport())
    update()
    sizeMedia?.addEventListener?.('change', update)
    coarseMedia?.addEventListener?.('change', update)
    anyCoarseMedia?.addEventListener?.('change', update)
    window.addEventListener('resize', update)
    window.addEventListener('orientationchange', update)
    window.visualViewport?.addEventListener('resize', update)
    return () => {
      sizeMedia?.removeEventListener?.('change', update)
      coarseMedia?.removeEventListener?.('change', update)
      anyCoarseMedia?.removeEventListener?.('change', update)
      window.removeEventListener('resize', update)
      window.removeEventListener('orientationchange', update)
      window.visualViewport?.removeEventListener('resize', update)
    }
  }, [])
  return phone
}

function useVisualViewportControlAnchor(active: boolean) {
  useEffect(() => {
    if (!active || typeof window === 'undefined') return
    let raf = 0
    const root = document.documentElement
    const apply = () => {
      raf = 0
      const vv = window.visualViewport
      const right = vv ? Math.max(0, window.innerWidth - vv.width - vv.offsetLeft) : 0
      const bottom = vv ? Math.max(0, window.innerHeight - vv.height - vv.offsetTop) : 0
      const top = vv ? Math.max(0, vv.offsetTop) : 0
      root.style.setProperty('--tlda-vv-right', `${Math.round(right)}px`)
      root.style.setProperty('--tlda-vv-bottom', `${Math.round(bottom)}px`)
      root.style.setProperty('--tlda-vv-top', `${Math.round(top)}px`)
    }
    const schedule = () => {
      if (raf) cancelAnimationFrame(raf)
      raf = requestAnimationFrame(apply)
    }
    apply()
    window.addEventListener('resize', schedule)
    window.addEventListener('orientationchange', schedule)
    window.visualViewport?.addEventListener('resize', schedule)
    window.visualViewport?.addEventListener('scroll', schedule)
    return () => {
      if (raf) cancelAnimationFrame(raf)
      window.removeEventListener('resize', schedule)
      window.removeEventListener('orientationchange', schedule)
      window.visualViewport?.removeEventListener('resize', schedule)
      window.visualViewport?.removeEventListener('scroll', schedule)
      root.style.removeProperty('--tlda-vv-right')
      root.style.removeProperty('--tlda-vv-bottom')
      root.style.removeProperty('--tlda-vv-top')
    }
  }, [active])
}

const IS_TOUCH_DEVICE = (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0)
  || (typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches)
  || (typeof location !== 'undefined' && new URLSearchParams(location.search).has('forcetouch'))

function activateHlSlot(editor: Editor, idx: number) {
  const slot = PHONE_HL_SLOTS[idx]
  if (!slot) return
  if (slot.id === 'eraser') {
    editor.setCurrentTool('eraser')
  } else if (slot.id === 'select') {
    editor.setCurrentTool('select')
  } else if (slot.id === 'draw') {
    editor.setCurrentTool('draw')
  } else if (slot.id === 'hand') {
    editor.setCurrentTool('hand')
  } else {
    editor.setStyleForNextShapes(DefaultColorStyle, slot.id)
    editor.setCurrentTool('highlight')
  }
}

// ======================
// Phone / touch-tablet overlay
// ======================

import { HL_SLOTS, TLDRAW_ICON_BASE, hlMaskUrl, pickButtonHighlightSlot, type HlSlot } from './highlighterSlots'
import { chromeConditionClass, useChromeConditionSeverity } from './chrome/useChromeConditions'

const PHONE_HL_SLOTS: HlSlot[] = [
  ...HL_SLOTS,
  { id: 'hand', color: '#888', label: 'move', svgIcon: `${TLDRAW_ICON_BASE}#tool-hand` },
]

function PhoneHighlighterButton() {
  const editor = useEditor()
  const inputConditionSeverity = useChromeConditionSeverity('input')
  // Derive mode and colorIdx reactively from editor state — shared source of truth with zone-slider
  const activeToolId = useValue('toolId', () => editor.getCurrentToolId(), [editor])
  const activeColorName = useValue('color', () =>
    (editor.getInstanceState().stylesForNextShape?.['tldraw:color'] as string) || 'light-red',
    [editor]
  )
  const colorIdx = useMemo(() => {
    if (activeToolId === 'eraser') return HL_SLOTS.findIndex(s => s.id === 'eraser')
    if (activeToolId === 'draw') return HL_SLOTS.findIndex(s => s.id === 'draw')
    if (activeToolId === 'browse' || activeToolId === 'select') return HL_SLOTS.findIndex(s => s.id === 'select')
    const idx = HL_SLOTS.findIndex(s => s.id === activeColorName)
    return idx >= 0 ? idx : 4
  }, [activeToolId, activeColorName])
  const mode = activeToolId === 'highlight' ? 'highlight' : activeToolId === 'eraser' ? 'eraser' : 'hand'

  const [dragging, setDragging] = useState(false)
  const [dragMode, setDragMode] = useState<'color' | null>(null)
  const [dragSlot, setDragSlot] = useState<number | null>(null)
  const [dragPen, setDragPen] = useState(false)
  const dragPenRef = useRef(false)
  const pointerRef = useRef<number | null>(null)
  const [dragBtnRect, setDragBtnRect] = useState<DOMRect | null>(null)
  // Refs mirror the above for reliable reads in pointer handlers (state updates are async)
  const dragModeRef = useRef<'color' | null>(null)
  const dragSlotRef = useRef<number | null>(null)
  const dragBtnRectRef = useRef<DOMRect | null>(null)
  const colorIdxRef = useRef(0)
  const btnRef = useRef<HTMLButtonElement>(null)
  const lastTapRef = useRef(0)
  const singleTapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const suppressClickRef = useRef(false)
  const tapTraceRef = useRef<{
    pointerDownAt?: number
    pointerDownMono?: number
    pointerUpAt?: number
    pointerUpMono?: number
    pointerId?: number
    pointerType?: string
    clientX?: number
    clientY?: number
  }>({})
  const currentColorIdx = HL_SLOTS.findIndex(slot => slot.id === activeColorName)
  colorIdxRef.current = currentColorIdx >= 0 ? currentColorIdx : 4

  const activateSlot = useCallback((idx: number) => activateHlSlot(editor, idx), [editor])

  // Phone undo gesture: quick double-tap on the highlighter button.
  const undoLastAction = useCallback(() => {
    editor.undo()
  }, [editor])

  const performSingleTap = useCallback(() => {
    if (mode === 'hand') {
      // Switch to highlight with current color
      activateSlot(colorIdx)
    } else {
      editor.setCurrentTool('hand')
    }
  }, [editor, mode, colorIdx, activateSlot])

  const handleTap = useCallback(() => {
    const now = Date.now()
    const elapsed = now - lastTapRef.current
    lastTapRef.current = now

    // Double-tap: undo. Defer single-tap behavior so the first tap does not add
    // a competing tool-change history entry before the undo gesture lands.
    if (elapsed < 400) {
      if (singleTapTimerRef.current) {
        clearTimeout(singleTapTimerRef.current)
        singleTapTimerRef.current = null
      }
      lastTapRef.current = 0 // reset so triple-tap doesn't re-trigger
      undoLastAction()
      return
    }

    if (singleTapTimerRef.current) clearTimeout(singleTapTimerRef.current)
    const scheduledAt = Date.now()
    const scheduledMono = performance.now()
    const pointer = { ...tapTraceRef.current }
    singleTapTimerRef.current = setTimeout(() => {
      singleTapTimerRef.current = null
      const executedAt = Date.now()
      const executedMono = performance.now()
      const fromTool = editor.getCurrentToolId()
      performSingleTap()
      log.metric('phone-highlighter-telemetry', 'delayed single-tap toggle executed', {
        ...pointer,
        scheduledAt,
        scheduledMono,
        delayMs: executedMono - scheduledMono,
        executedAt,
        executedMono,
        fromTool,
        toTool: editor.getCurrentToolId(),
      })
    }, 260)
  }, [editor, performSingleTap, undoLastAction])

  // Drag handling — horizontal L/R for colors. Tap (no drag) toggles the tool.
  const dragStartX = useRef(0)
  const dragStartY = useRef(0)
  const handlePointerDown = useCallback((e: React.PointerEvent) => {
    e.stopPropagation()
    e.preventDefault()
    if (pointerRef.current !== null) return
    pointerRef.current = e.pointerId
    dragPenRef.current = false; setDragPen(false)
    dragStartX.current = e.clientX
    dragStartY.current = e.clientY
    tapTraceRef.current = {
      pointerDownAt: Date.now(),
      pointerDownMono: performance.now(),
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      clientX: e.clientX,
      clientY: e.clientY,
    }
    const btnRect = btnRef.current?.getBoundingClientRect() ?? null
    dragBtnRectRef.current = btnRect
    setDragBtnRect(btnRect)
    setDragging(false)
    dragModeRef.current = null; setDragMode(null)
    dragSlotRef.current = null; setDragSlot(null)
    e.currentTarget.setPointerCapture(e.pointerId)
  }, [])

  const handlePointerMove = useCallback((e: React.PointerEvent) => {
    if (pointerRef.current !== e.pointerId) return
    const dx = e.clientX - dragStartX.current
    const dy = e.clientY - dragStartY.current

    // Determine drag mode if not yet set — read ref (always current, state update may not have committed)
    let currentMode = dragModeRef.current
    if (currentMode === null) {
      if (Math.hypot(dx, dy) > 10) {
        if (singleTapTimerRef.current) clearTimeout(singleTapTimerRef.current)
        singleTapTimerRef.current = null
        lastTapRef.current = 0
        currentMode = 'color'
        dragModeRef.current = 'color'; setDragMode('color')
        setDragging(true)
      } else {
        return
      }
    }

    if (currentMode === 'color') {
      // Use absolute cursor position relative to button left edge (= slider right edge)
      const btnRect = dragBtnRectRef.current
      if (!btnRect) return
      const activeOrigIdx = colorIdxRef.current
      const filteredIndices = PHONE_HL_SLOTS.map((_, i) => i).filter(i => i !== activeOrigIdx)
      const { index: origIdx, pen } = pickButtonHighlightSlot(e.clientX, e.clientY, btnRect, filteredIndices, activeOrigIdx)
      dragSlotRef.current = origIdx; setDragSlot(origIdx)
      dragPenRef.current = pen; setDragPen(pen)
    }
  }, [])

  const handlePointerUp = useCallback((e: React.PointerEvent) => {
    if (pointerRef.current !== e.pointerId) return
    handlePointerMove(e)
    pointerRef.current = null
    tapTraceRef.current = {
      ...tapTraceRef.current,
      pointerUpAt: Date.now(),
      pointerUpMono: performance.now(),
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      clientX: e.clientX,
      clientY: e.clientY,
    }
    e.stopPropagation()
    e.currentTarget.releasePointerCapture(e.pointerId)
    // Read refs — always current even if state update hasn't committed yet
    const currentMode = dragModeRef.current
    const currentSlot = dragSlotRef.current
    suppressClickRef.current = true
    if (currentMode === 'color' && currentSlot !== null) {
      const slot = PHONE_HL_SLOTS[currentSlot]
      if (!slot.svgIcon && dragPenRef.current) {
        editor.setStyleForNextShapes(DefaultColorStyle, slot.id)
        editor.setCurrentTool('draw')
      } else activateSlot(currentSlot)
    } else if (currentMode === null) {
      handleTap()
    }
    dragModeRef.current = null; setDragging(false); setDragMode(null)
    dragSlotRef.current = null; setDragSlot(null)
    setDragBtnRect(null)
  }, [activateSlot, handleTap, handlePointerMove, editor])

  const handlePointerCancel = useCallback((e: React.PointerEvent) => {
    if (pointerRef.current !== e.pointerId) return
    pointerRef.current = null
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    dragModeRef.current = null; dragSlotRef.current = null
    setDragging(false); setDragMode(null); setDragSlot(null); setDragBtnRect(null)
  }, [])

  const handleClick = useCallback((e: React.MouseEvent<HTMLButtonElement>) => {
    stopEventPropagation(e)
    if (suppressClickRef.current) {
      suppressClickRef.current = false
      return
    }
    handleTap()
  }, [handleTap])

  // Clear slider if window loses focus (app switch, cmd-tab, tab hide, etc.)
  useEffect(() => {
    const reset = () => {
      pointerRef.current = null
      dragModeRef.current = null; dragSlotRef.current = null
      setDragging(false); setDragMode(null); setDragSlot(null); setDragBtnRect(null)
      if (singleTapTimerRef.current) {
        clearTimeout(singleTapTimerRef.current)
        singleTapTimerRef.current = null
      }
      toolNameHud.hide()
    }
    window.addEventListener('blur', reset)
    document.addEventListener('visibilitychange', reset)
    return () => {
      window.removeEventListener('blur', reset)
      document.removeEventListener('visibilitychange', reset)
      if (singleTapTimerRef.current) clearTimeout(singleTapTimerRef.current)
    }
  }, [])

  // Drive the shared ToolNameHud while dragging colors. The slider in
  // HighlighterSliderShape uses the same bus, so only one pill ever exists.
  useEffect(() => {
    if (dragging && dragMode === 'color' && dragSlot != null) {
      const slot = PHONE_HL_SLOTS[dragSlot]
      if (slot) toolNameHud.show(dragPen && !slot.svgIcon ? `${slot.label} pen` : slot.label, slot.color)
    } else {
      toolNameHud.hide()
    }
  }, [dragging, dragMode, dragSlot, dragPen])

  // Button color always reflects current selection (not the dragged preview slot)
  const btnSlotDef = HL_SLOTS[colorIdx]
  const btnColor = btnSlotDef?.id === 'draw'
    ? (HL_SLOTS.find(s => s.id === activeColorName)?.color || '#1d1d1d')
    : (btnSlotDef?.color || HL_SLOTS[1].color)
  const isActive = mode !== 'hand'
  const visibleRows = dragPen ? ['pen', 'highlight'] as const : ['highlight'] as const

  return (
    <>
      {/* Color slider popup — horizontal drag left.
          Position uses raw viewport coords (no zoom to compensate for). */}
      {dragging && dragMode === 'color' && dragBtnRect && (
        <div
          className="phone-hl-slider"
          style={{
            bottom: `${window.innerHeight - dragBtnRect.bottom}px`,
            right: `${window.innerWidth - dragBtnRect.left}px`,
          }}
          onPointerDown={stopEventPropagation}
          onTouchStart={stopEventPropagation}
        >
          {dragPen && <div
            className={`phone-hl-slot color phone-hl-current-pen${dragSlot === colorIdxRef.current ? ' active' : ''}`}
            style={{ '--hl-color': HL_SLOTS[colorIdxRef.current].color } as React.CSSProperties}
          ><span style={{ width: 20, height: 20, backgroundColor: 'currentColor', mask: `url("${TLDRAW_ICON_BASE}#tool-pencil") center / 100% no-repeat`, WebkitMask: `url("${TLDRAW_ICON_BASE}#tool-pencil") center / 100% no-repeat` }} /></div>}
          {!dragPen && <div className="phone-hl-slider-pen-tab" aria-hidden="true">
            <span className="phone-hl-slider-pen-tab-arrow">↑</span>
            <span className="phone-hl-slider-pen-tab-pencil" style={{
              WebkitMaskImage: `url("${TLDRAW_ICON_BASE}#tool-pencil")`,
              maskImage: `url("${TLDRAW_ICON_BASE}#tool-pencil")`,
              WebkitMaskSize: '100%', maskSize: '100%',
              WebkitMaskRepeat: 'no-repeat', maskRepeat: 'no-repeat',
              WebkitMaskPosition: 'center', maskPosition: 'center',
            }} />
          </div>}
          {visibleRows.map(row => <div className="phone-hl-slider-row" key={row}>
          {PHONE_HL_SLOTS.map((slot, i) => {
            if (i === colorIdxRef.current) return null // current color is the button
            const isToolSlot = !!slot.svgIcon // eraser, select, draw — ring style like inactive button
            const slotColor = slot.id === 'draw'
              ? (HL_SLOTS.find(s => s.id === activeColorName)?.color || '#1d1d1d')
              : slot.color
            return <div
              key={slot.id}
              className={`phone-hl-slot${isToolSlot ? ' tool' : ' color'}${i === dragSlot && (row === 'pen') === dragPen ? ' active' : ''}`}
              style={{ '--hl-color': slotColor } as React.CSSProperties}
            >
              <span style={{
                display: 'block',
                width: 20,
                height: 20,
                WebkitMaskImage: `url("${row === 'pen' && !isToolSlot ? `${TLDRAW_ICON_BASE}#tool-pencil` : hlMaskUrl(slot)}")`,
                maskImage: `url("${row === 'pen' && !isToolSlot ? `${TLDRAW_ICON_BASE}#tool-pencil` : hlMaskUrl(slot)}")`,
                WebkitMaskSize: '100%', maskSize: '100%',
                WebkitMaskRepeat: 'no-repeat', maskRepeat: 'no-repeat',
                WebkitMaskPosition: 'center', maskPosition: 'center',
                backgroundColor: 'currentColor',
              }} />
            </div>
          })}
          </div>)}
        </div>
      )}
      {/* Color label is rendered by the shared ToolNameHud component;
          driven via the toolNameHud bus in the effect below. */}
      <button
        ref={btnRef}
        className={`phone-hl-btn${isActive ? ' active' : ''}${chromeConditionClass(inputConditionSeverity)}`}
        style={{ '--hl-color': btnColor } as React.CSSProperties}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onLostPointerCapture={handlePointerCancel}
        onTouchStart={stopEventPropagation}
        onTouchEnd={stopEventPropagation}
        onClick={handleClick}
      >
        {(() => {
          const toolId = editor.getCurrentToolId()
          const iconSlot = HL_SLOTS.find(s =>
            (s.id === 'eraser' && toolId === 'eraser') ||
            (s.id === 'select' && (toolId === 'browse' || toolId === 'select')) ||
            (s.id === 'draw' && toolId === 'draw')
          )
          // When a color (not a tool) is active, key off the active color so the
          // light-violet "outline" highlighter shows its peeling-note glyph.
          const iconSlot2 = iconSlot ?? HL_SLOTS.find(s => s.id === activeColorName)
          const iconUrl = iconSlot2 ? hlMaskUrl(iconSlot2) : `${TLDRAW_ICON_BASE}#tool-highlight`
          return <span style={{
            display: 'block',
            width: 20,
            height: 20,
            WebkitMaskImage: `url("${iconUrl}")`,
            maskImage: `url("${iconUrl}")`,
            WebkitMaskSize: '100%', maskSize: '100%',
            WebkitMaskRepeat: 'no-repeat', maskRepeat: 'no-repeat',
            WebkitMaskPosition: 'center', maskPosition: 'center',
            backgroundColor: isActive ? 'white' : 'currentColor',
          }} />
        })()}
      </button>
    </>
  )
}

function PhonePageIndicator() {
  const editor = useEditor()
  const [pageInfo, setPageInfo] = useState<{ current: number; total: number } | null>(null)
  const [visible, setVisible] = useState(false)
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastCamY = useRef<number>(0)

  useEffect(() => {
    const update = () => {
      const cam = editor.getCamera()
      // Only show on meaningful vertical movement
      if (Math.abs(cam.y - lastCamY.current) < 0.5) return
      lastCamY.current = cam.y

      const pages = editor.getCurrentPageShapes()
        .filter(s => (s.type as string) === 'svg-page')
        .sort((a, b) => (a as any).y - (b as any).y)
      if (pages.length === 0) return

      const vp = editor.getViewportPageBounds()
      const vpMidY = vp.minY + vp.height / 2
      let closest = 0
      let minDist = Infinity
      for (let i = 0; i < pages.length; i++) {
        const py = (pages[i] as any).y + (pages[i].props as any).h / 2
        const d = Math.abs(py - vpMidY)
        if (d < minDist) { minDist = d; closest = i }
      }

      setPageInfo({ current: closest + 1, total: pages.length })
      setVisible(true)
      if (hideTimer.current) clearTimeout(hideTimer.current)
      hideTimer.current = setTimeout(() => setVisible(false), 1200)
    }
    editor.on('change', update)
    return () => {
      editor.off('change', update)
      if (hideTimer.current) clearTimeout(hideTimer.current)
    }
  }, [editor])

  if (!pageInfo) return null

  return (
    <div className={`phone-page-indicator${visible ? ' visible' : ''}`}>
      {pageInfo.current} / {pageInfo.total}
    </div>
  )
}

export function PhoneOverlay() {
  const doc = useContext(ProjectContext)
  const [menuOpen, setMenuOpen] = useState(false)
  const menuOpenRef = useRef(menuOpen)
  menuOpenRef.current = menuOpen
  const isPhone = usePhoneSizedViewport()
  const buttonMode = useSyncExternalStore(subscribePref, () => getPref('toc-button-mode'))
  const showTocButton = buttonMode || doc?.format === 'slides' || isPhone || IS_TOUCH_DEVICE
  useVisualViewportControlAnchor(showTocButton)
  useEffect(() => {
    if (!isPhone) return
    // Show toolbar when menu is open
    document.body.classList.toggle('phone-bar-visible', menuOpen)
  }, [isPhone, menuOpen])

  useEffect(() => {
    if (!isPhone) return
    document.body.classList.add('phone-mode')
    return () => { document.body.classList.remove('phone-mode') }
  }, [isPhone])

  useEffect(() => {
    if (!showTocButton || isPhone) return
    document.body.classList.add('touch-toc-mode')
    return () => { document.body.classList.remove('touch-toc-mode') }
  }, [showTocButton, isPhone])

  // The button toggles the hover-type DocumentPanel via a CustomEvent rather
  // than owning its state — the panel keeps touch-tap and drag opens, and the
  // button is the entry path in button mode (hover is gated off; see
  // .doc-panel--button-mode). Same shape as toc-drop-hover. The panel reports
  // back via toc-open-change so the button comes back on closes it did not
  // initiate (outside tap, hover handling) — it only renders while closed.
  useEffect(() => {
    if (!showTocButton) return
    function toggleToc() {
      const next = !menuOpenRef.current
      menuOpenRef.current = next
      setMenuOpen(next)
      window.dispatchEvent(new CustomEvent('toc-toggle', { detail: { open: next } }))
    }
    function onTocOpenChange(e: Event) {
      const next = (e as CustomEvent).detail?.open ?? false
      menuOpenRef.current = next
      setMenuOpen(next)
    }
    window.addEventListener('toc-button-toggle', toggleToc)
    window.addEventListener('toc-open-change', onTocOpenChange)
    return () => {
      window.removeEventListener('toc-button-toggle', toggleToc)
      window.removeEventListener('toc-open-change', onTocOpenChange)
    }
  }, [showTocButton])

  if (!showTocButton) return null

  return (
    <>
      {/* Menu toggle — top right, rendered only while the panel is closed.
          There is no ✕ state: dismissal is click-off (see the
          close-on-outside effect in DocumentPanel), so a close glyph would
          only sit on top of the tab bar it just opened. Skip, 2026-09-29. */}
      {!menuOpen && (
        <button
          className="phone-toc-btn"
          aria-label="Open table of contents"
          onClick={() => window.dispatchEvent(new CustomEvent('toc-button-toggle'))}
          onPointerDown={stopEventPropagation}
          onPointerUp={stopEventPropagation}
          onTouchStart={stopEventPropagation}
          onTouchEnd={stopEventPropagation}
        >
          ☰
        </button>
      )}

      {/* The bottom-right controls follow the control SCHEME, not the viewport
          width. showTocButton is already the condition for "this surface is
          driven by buttons rather than a toolbar" — slides, phone, or any touch
          device — and the menu toggle above uses it. These two were gated on
          isPhone alone, so a talk on a desktop or an iPad rendered neither, and
          the highlighter and the mic are exactly the primary controls that have
          to work without a keyboard. Measured on the deployed talk: at 390px
          both are present at the bottom right, at 1920px neither exists. */}
      {/* No gate. Skip: "I don't think we need any gating for this thing."
          The highlighter and the mic are primary controls that have to work
          without a keyboard, so there is no surface where the right answer is
          to hide them. They were gated on a phone-SIZED viewport, which is why
          a talk on an iPad had neither. */}
      {/* Mounted once, by SvgDocument, via the HighlighterButton /
          VoiceNoteButton exports below -- NOT here as well. They used to be
          rendered in both places: ungated here, and gated on `isPhone` there.
          On a phone the export nulled out and on a desktop prose doc this panel
          did, so each of those surfaces got exactly one. On an iPad, or any
          slides document, BOTH rendered -- two React instances of the same
          button, each with its own selected-mode state, stacked at the same
          fixed position. One painted, the other took the tap, and they stopped
          agreeing the moment a selection was made. Skip: "it seems like you
          overlaid the fucking new voice slider component on the fucking old
          one... there's a voice note state that shows a fucking voice and gives
          you a fucking voice note." */}
      {isPhone && (
        <>
          {/* Page number indicator — shows during scroll, fades out */}
          <PhonePageIndicator />
        </>
      )}
    </>
  )
}

// ======================
// Agent indicator (logo only, bottom-right)
// ======================

/** Tittle: circle with rotated-comma tail boolean-subtracted (no mask) */
const TITTLE_PATH = "M12.8,10.75c0,-1.76731 1.43269,-3.2 3.2,-3.2c1.76731,0 3.2,1.43269 3.2,3.2c0,1.61101 -1.19047,2.94396 -2.7397,3.16714c-0.02561,-0.04541 -0.03368,-0.10672 -0.0242,-0.18394c0.0689,-0.4218 0.2183,-0.8319 0.4482,-1.2303c0.2298,-0.3984 0.5171,-0.7265 0.8619,-0.9843c0.6206,-0.5155 0.7355,-0.9608 0.3448,-1.3358c-0.4137,-0.3983 -0.9424,-0.4101 -1.586,-0.0351c-1.1722,0.6562 -2.0686,1.6053 -2.6892,2.8473c-0.01089,0.02102 -0.02166,0.04203 -0.03231,0.06306c-0.6062,-0.5823 -0.98349,-1.40112 -0.98349,-2.30806z"

function TldaTittle({ size, className, fill = 'currentColor', stroke, strokeWidth }: {
  size: number, className?: string, fill?: string, stroke?: string, strokeWidth?: number
}) {
  return (
    <svg width={size} height={size} viewBox="12.3 7 7.4 7.4" className={className}>
      {stroke ? (
        <circle cx="16" cy="10.75" r="3.2" fill="none" stroke={stroke} strokeWidth={strokeWidth}/>
      ) : (
        <path d={TITTLE_PATH} fill={fill}/>
      )}
    </svg>
  )
}

type AgentState = 'offline' | 'listening' | 'thinking' | 'stale'

const STALE_MS = 30_000
const OFFLINE_MS = 60_000

export function AgentPill({ editor }: { editor: Editor }) {
  const [agentState, setAgentState] = useState<AgentState>('offline')
  const [agentName, setAgentName] = useState<string>('claude')
  const [pinging, setPinging] = useState(false)
  const lastHeartbeatRef = useRef<number>(0)
  const staleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const offlineTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    function resetTimers(signal: AgentHeartbeatSignal) {
      lastHeartbeatRef.current = signal.timestamp
      setAgentState(signal.state as AgentState)
      if (signal.agent) setAgentName(signal.agent)

      if (staleTimerRef.current) clearTimeout(staleTimerRef.current)
      if (offlineTimerRef.current) clearTimeout(offlineTimerRef.current)

      staleTimerRef.current = setTimeout(() => setAgentState('stale'), STALE_MS)
      offlineTimerRef.current = setTimeout(() => setAgentState('offline'), OFFLINE_MS)
    }

    const unsub = onAgentHeartbeat(resetTimers)
    return () => {
      unsub()
      if (staleTimerRef.current) clearTimeout(staleTimerRef.current)
      if (offlineTimerRef.current) clearTimeout(offlineTimerRef.current)
    }
  }, [])

  const handlePing = useCallback(async () => {
    if (pinging) return
    setPinging(true)
    try {
      if (!isSignalConnected()) throw new Error('Signal not connected')
      const center = editor.getViewportScreenCenter()
      const pt = editor.screenToPage(center)
      writeSignal('signal:ping', {
        id: 'signal:ping',
        typeName: 'signal',
        type: 'ping',
        viewport: { x: pt.x, y: pt.y },
      })

      // Screenshot capture handled by ScreenshotCapture component

      setTimeout(() => setPinging(false), 1500)
    } catch {
      setTimeout(() => setPinging(false), 2000)
    }
  }, [editor, pinging])

  return (
    <span
      className={`agent-indicator agent-${agentState}`}
      data-agent={agentName}
      onClick={handlePing}
      onPointerDown={e => e.stopPropagation()}
      onPointerUp={e => e.stopPropagation()}
      onTouchStart={e => e.stopPropagation()}
      onTouchEnd={e => e.stopPropagation()}
      title={
        agentState === 'offline' ? 'No agent connected' :
        agentState === 'listening' ? `${agentName === 'todd' ? 'Todd' : 'Claude'} listening — tap to ping` :
        agentState === 'thinking' ? `${agentName === 'todd' ? 'Todd' : 'Claude'} thinking` :
        'Agent may be disconnected — tap to ping'
      }
    >
      {agentState !== 'offline' && (
        <TldaTittle size={16} className="agent-indicator-logo"
          fill={agentState === 'stale' ? undefined : 'currentColor'}
          stroke={agentState === 'stale' ? 'currentColor' : undefined}
          strokeWidth={agentState === 'stale' ? 0.5 : undefined}
        />
      )}
    </span>
  )
}


// Highlighter button — rendered on desktop AND iPad. Only suppressed on
// actual phones, where the PhoneOverlay renders its own copy. iPad is a
// touch device but not a phone, so it gets the same layout as desktop.
export function HighlighterButton() {
  if (typeof window === 'undefined') return null
  return <PhoneHighlighterButton />
}
export function SemanticHighlightPill() { return null }

// ======================
// Voice Note Button
// ======================

function useVoiceNoteController() {
  const editor = useEditor()
  const hiddenTARef = useRef<HTMLTextAreaElement | null>(null)
  const keepRef = useRef<TLShapeId[]>([])
  const [recording, setRecording] = useState(false)
  const isPlacing = useValue('voice-placing', () => editor.getCurrentToolId() === 'voice-note', [editor])

  useEffect(() => {
    if (!_isTouchDevice) return
    const onDown = () => { keepRef.current = editor.getSelectedShapeIds() }
    document.addEventListener('pointerdown', onDown, true)
    return () => document.removeEventListener('pointerdown', onDown, true)
  }, [editor])

  const cleanupPlacement = useCallback(({ stopVoice, resetTool }: { stopVoice: boolean; resetTool: boolean }) => {
    if (stopVoice && isRecording()) stopRecording()
    if (hiddenTARef.current) {
      clearVoiceTarget(hiddenTARef.current)
      hiddenTARef.current.remove()
      hiddenTARef.current = null
    }
    setStopRecordingCallback(null)
    setFinishPlacementCallback(null)
    setRecording(false)
    if (resetTool) editor.setCurrentTool('select')
  }, [editor])

  // initialPoint (page coords) seeds the ghost when there's no cursor — touch
  // passes a point just left of the button; mouse omits it and uses the cursor.
  const startPlacement = useCallback((initialPoint?: { x: number; y: number }) => {
    cleanupPlacement({ stopVoice: false, resetTool: false })
    const ta = document.createElement('textarea')
    ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none;width:1px;height:1px;top:-9999px'
    document.body.appendChild(ta)
    hiddenTARef.current = ta
    setVoiceTarget(ta, {
      getSendTargets: () => [],
      getAgentNames: () => ({}),
      getAgentColor: () => null,
    })
    if (!isRecording()) toggleRecording()
    setStopRecordingCallback(() => {
      cleanupPlacement({ stopVoice: true, resetTool: false })
    })
    setFinishPlacementCallback(() => {
      cleanupPlacement({ stopVoice: false, resetTool: false })
    })
    setRecording(true)
    editor.setCurrentTool('voice-note', initialPoint ? { initialPoint } : undefined)
  }, [cleanupPlacement, editor])

  // Desktop keeps the historical "voice-note button cancels/stops placement"
  // behavior. Touch uses the button as a note target as well, so stale
  // post-commit placement state must not turn the next tap into a pause.
  const cancelRecording = useCallback(() => {
    cleanupPlacement({ stopVoice: true, resetTool: true })
  }, [cleanupPlacement])

  const triggerFromElement = useCallback((source: HTMLElement) => {
    if (_isTouchDevice) {
      if (isPlacing) { cancelRecording(); return }
      if (recording) cleanupPlacement({ stopVoice: false, resetTool: false })

      const selectedIds = keepRef.current.length ? keepRef.current : editor.getSelectedShapeIds()
      if (selectedIds.length === 1) {
        const selected = editor.getShape(selectedIds[0]) as { type?: string } | undefined
        if (selected?.type === 'math-note') {
          reassertSelection(editor, selectedIds)
          if (!isRecording()) toggleRecording()
          return
        }
      }

      // No cursor on touch — seed the ghost just left of the button, in page
      // coords. The voice-note tool then tracks pencil hover and commits where
      // the pen taps (instead of dumping a note at viewport center).
      const r = source.getBoundingClientRect()
      const seed = editor.screenToPage({ x: r.left - 20, y: r.top + r.height / 2 })
      startPlacement(seed)
      return
    }
    if (recording || isPlacing) { cancelRecording(); return }
    startPlacement()
  }, [recording, isPlacing, cancelRecording, cleanupPlacement, startPlacement, editor])

  return { recording, isPlacing, triggerFromElement }
}

type VoiceButtonMode = 'dictate-selection' | 'voice-note' | 'toggle-recording' | 'av-sticky'

const VOICE_BUTTON_MODE_KEY = 'tlda-phone-voice-button-mode'

function readVoiceButtonMode(): VoiceButtonMode {
  try {
    const stored = localStorage.getItem(VOICE_BUTTON_MODE_KEY)
    return stored === 'dictate-selection' || stored === 'toggle-recording' || stored === 'av-sticky' ? stored : 'voice-note'
  } catch {
    return 'voice-note'
  }
}

function VoiceNoteButtonInner() {
  const { recording, isPlacing, triggerFromElement } = useVoiceNoteController()
  const doc = useContext(ProjectContext)
  const lectureRecording = useSyncExternalStore(subscribeRecorder, () => getRecorderState().requested)
  const stickyOpen = useSyncExternalStore(subscribeStickySession, () => getStickySession().status !== 'idle')
  const voiceConditionSeverity = useChromeConditionSeverity('voice')
  const btnRef = useRef<HTMLButtonElement>(null)
  const suppressClickRef = useRef(false)
  const dragStartRef = useRef<{ x: number; y: number } | null>(null)
  const dragAnchorRef = useRef<DOMRect | null>(null)
  const dragSlotRef = useRef<number | null>(null)
  const [dragging, setDragging] = useState(false)
  const [dragAnchor, setDragAnchor] = useState<DOMRect | null>(null)
  const [dragSlot, setDragSlot] = useState<number | null>(null)
  const [selectedMode, setSelectedMode] = useState<VoiceButtonMode>(readVoiceButtonMode)

  const voiceSlots = useMemo(() => [
    {
      id: 'dictate-selection',
      // State-aware action label: says what tapping will DO given the current
      // transcription state (resolved live at HUD-show time in onPointerMove).
      label: 'Toggle transcription on',
      color: '#7ab8a0',
      action: voiceTap,
      render: () => (
        <svg width="20" height="20" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          <rect x="6.5" y="2" width="5" height="8" rx="2.5" fill="currentColor" stroke="none" />
          <path d="M3.5 8.5a5.5 5.5 0 0 0 11 0" />
          <line x1="9" y1="14" x2="9" y2="16" />
        </svg>
      ),
    },
    {
      id: 'voice-note',
      label: 'voice note',
      color: '#d7b950',
      action: () => btnRef.current && triggerFromElement(btnRef.current),
      render: () => (
        <svg width="20" height="20" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
          <path d="M11.5 2.5H4.2A1.7 1.7 0 0 0 2.5 4.2V13.8A1.7 1.7 0 0 0 4.2 15.5H13.8A1.7 1.7 0 0 0 15.5 13.8V6.5Z" />
          <path d="M11.5 2.5V6.5H15.5" />
          <rect x="7.6" y="6" width="2.8" height="4" rx="1.4" fill="currentColor" stroke="none" />
          <path d="M6.3 9.2a2.7 2.7 0 0 0 5.4 0" strokeWidth="1.1" />
        </svg>
      ),
    },
    {
      // The whole of the opt-in. Skip: "just like we already have the like
      // audio shit menu: voice note, toggle dictation. add toggle recording?"
      // Outside a classroom nothing reaches for the microphone until this is
      // pressed, and pressing it is the asking.
      id: 'toggle-recording',
      label: lectureRecording ? 'stop recording' : 'toggle recording',
      color: '#d9342b',
      action: () => setAppRecording(!isAppRecordingOn(), doc?.projectName ?? null, { userInitiated: true }),
      // The face says which way the next press goes: filled while recording,
      // an empty ring while not. Same mark either way, so it reads as one
      // control in two states rather than two controls.
      render: () => (
        <svg width="20" height="20" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.3">
          <circle cx="9" cy="9" r="6.5" />
          {lectureRecording && <circle cx="9" cy="9" r="3.2" fill="currentColor" stroke="none" />}
        </svg>
      ),
    },
    {
      // Write on a layer of your own, with your voice, then wrap it into one
      // object. See docs/layer-to-frame.md. The same press wraps it.
      id: 'av-sticky',
      label: stickyOpen ? 'wrap sticky' : 'AV sticky',
      color: '#c46a1f',
      action: () => {
        if (getStickySession().status === 'idle') {
          const projectName = doc?.projectName
          if (projectName) void startSticky(projectName)
          else endStickySession('This view has no project, and a sticky\'s recording is stored under one; open a project to write a sticky.')
        } else {
          requestStickyWrap()
        }
      },
      render: () => (
        <svg width="20" height="20" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2.5" y="2.5" width="13" height="13" rx="2" strokeDasharray={stickyOpen ? undefined : '2 1.6'} />
          <path d="M5 11.5c1.5-3 3-3 4 0s2.5 3 4 0" />
        </svg>
      ),
    },
  ], [triggerFromElement, doc?.projectName, lectureRecording, stickyOpen])

  // A second instance of the highlighter's slider behaviour, with voice slots.
  // Skip: "make the voice notes slider a second instance of that same
  // component", and on what that means: "there are always two on the slider
  // instead of one fucking replacing the other."
  //
  // So the same contract the highlighter button has: the SELECTED slot is the
  // button's face, the slider offers only the others, drag selects and a plain
  // tap acts. Never both -- the old code called selectMode() and the slot's
  // action() together on pointer-up, which is why choosing "voice note" also
  // fired it.
  const selectedSlot = Math.max(0, voiceSlots.findIndex(slot => slot.id === selectedMode))
  const selectedSlotRef = useRef(selectedSlot)
  selectedSlotRef.current = selectedSlot

  const selectMode = useCallback((mode: VoiceButtonMode) => {
    setSelectedMode(mode)
    try { localStorage.setItem(VOICE_BUTTON_MODE_KEY, mode) } catch { /* private mode */ }
  }, [])

  const resetDrag = useCallback(() => {
    dragStartRef.current = null
    dragAnchorRef.current = null
    dragSlotRef.current = null
    setDragging(false)
    setDragAnchor(null)
    setDragSlot(null)
    toolNameHud.hide()
  }, [])

  const handleClick = useCallback(() => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false
      return
    }
    voiceSlots[selectedSlot]?.action()
  }, [selectedSlot, voiceSlots])

  const handlePointerDown = useCallback((e: React.PointerEvent<HTMLButtonElement>) => {
    stopEventPropagation(e)
    // A drag may end outside the button without producing a click. Only its
    // own click is suppressed; the next intentional tap must always act.
    suppressClickRef.current = false
    dragStartRef.current = { x: e.clientX, y: e.clientY }
    dragAnchorRef.current = e.currentTarget.getBoundingClientRect()
    dragSlotRef.current = null
    setDragSlot(null)
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
  }, [])

  const handlePointerMove = useCallback((e: React.PointerEvent<HTMLButtonElement>) => {
    const start = dragStartRef.current
    const anchor = dragAnchorRef.current
    if (!start || !anchor) return
    const dx = e.clientX - start.x
    const dy = e.clientY - start.y
    if (!dragging && Math.hypot(dx, dy) <= 8) return
    if (!dragging) {
      setDragging(true)
      setDragAnchor(anchor)
    }
    // The highlighter's snap math, on the highlighter's rule that the active
    // slot is the button and therefore not in the slider. `pickCornerSliderIndex`
    // floored the distance and inverted it, so anything under one slot's travel
    // -- including a drag to the right, which clamped -- resolved to the LAST
    // slot, voice-note, whatever he aimed at.
    const distFromBtnLeft = anchor.left - e.clientX
    const slotW = 48
    const slotPos = Math.round((distFromBtnLeft - slotW / 2) / slotW)
    const others = voiceSlots.map((_, i) => i).filter(i => i !== selectedSlotRef.current)
    const clamped = Math.max(0, Math.min(others.length - 1, slotPos))
    const idx = others[others.length - 1 - clamped] ?? selectedSlotRef.current
    dragSlotRef.current = idx
    setDragSlot(idx)
    const slot = voiceSlots[idx]
    if (slot) {
      const label = slot.id === 'dictate-selection'
        ? (isRecording() ? 'Toggle transcription off' : 'Toggle transcription on')
        : slot.id === 'toggle-recording'
          ? (isAppRecordingOn() ? 'Stop recording' : 'Start recording')
          : slot.id === 'av-sticky'
            ? (getStickySession().status === 'idle' ? 'AV sticky' : 'Wrap sticky')
            : slot.label
      toolNameHud.show(label, slot.color)
    }
  }, [dragging, voiceSlots])

  const handlePointerUp = useCallback((e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
    const slot = dragSlotRef.current
    if (dragging && slot !== null) {
      // Drag SELECTS only. The tap that follows is what acts -- same split the
      // highlighter uses, and the reason a chosen slot no longer fires itself.
      suppressClickRef.current = true
      const selected = voiceSlots[slot]
      if (selected) selectMode(selected.id as VoiceButtonMode)
      resetDrag()
      return
    }
    resetDrag()
  }, [dragging, resetDrag, selectMode, voiceSlots])

  const handlePointerCancel = useCallback((e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
    resetDrag()
  }, [resetDrag])

  const cls = `voice-note-btn${recording ? ' recording' : ''}${isPlacing ? ' placing' : ''}${chromeConditionClass(voiceConditionSeverity)}`

  return (
    <>
      {dragging && dragAnchor && (
        <CornerButtonSlider
          anchorRect={dragAnchor}
          className="voice-action-slider"
          options={voiceSlots.filter((_, i) => i !== selectedSlot)}
          activeIndex={Math.max(0, voiceSlots.filter((_, i) => i !== selectedSlot)
            .findIndex(o => o.id === voiceSlots[dragSlot ?? selectedSlot]?.id))}
        />
      )}
      <button
        ref={btnRef}
        className={cls}
        onClick={handleClick}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onTouchStart={stopEventPropagation}
        onTouchEnd={stopEventPropagation}
        aria-label={selectedMode === 'av-sticky' ? (stickyOpen ? 'Wrap AV sticky' : 'Start AV sticky') : undefined}
        title={selectedMode === 'av-sticky'
          ? (stickyOpen ? 'Wrap AV sticky' : 'AV sticky: record voice and writing. Drag left to choose a voice mode.')
          : selectedMode === 'toggle-recording'
          ? (lectureRecording ? 'Stop recording' : 'Start recording')
          : _isTouchDevice
            ? (selectedMode === 'dictate-selection' ? 'Toggle transcription' : 'New voice note')
            : (recording ? 'Stop recording' : isPlacing ? 'Cancel placement' : 'Voice note. Drag left for AV sticky and other voice modes.')}
      >
        {voiceSlots[selectedSlot]?.render()}
      </button>
    </>
  )
}

// Target-follows-tap: tapping a note makes it the voice/dictation target —
// exactly like tapping a chat. The sink is a shape-prop accumulator: spoken
// text is written to the note's `text` prop via editor.updateShape, which
// re-renders the note live. NO edit mode is forced and selection is left
// untouched — the only thing a tap changes is where voice goes. Independent of
// recording state (the mic button owns on/off). When a note IS open in edit
// mode, its CodeMirror owns the sink instead (MathNoteShape), so we skip it
// here. Touch-only; desktop keeps its hidden-textarea placement flow.
function VoiceTargetFollowsSelection() {
  const editor = useEditor()
  const selectedIds = useValue('voice-sel', () => editor.getSelectedShapeIds(), [editor])
  const editingId = useValue('voice-editing', () => editor.getEditingShapeId(), [editor])
  // Stable accumulator callbacks per note id. A stable callback lets
  // setVoiceAccumulator's same-ref guard no-op on re-render (so it never resets
  // an in-progress dictation), while still re-registering after a chat focus
  // stole the sink, and switching notes registers the other note's callback.
  const accumsRef = useRef<Map<string, { applyEdit: (from: number, to: number, insert: string) => void; getCursor: () => number }>>(new Map())
  useEffect(() => {
    if (!_isTouchDevice) return
    if (selectedIds.length !== 1) return
    const id = selectedIds[0]
    const s = editor.getShape(id) as any
    if (!s || s.type !== 'math-note') return
    if (editingId === id) return // edit mode: CodeMirror owns the sink
    let a = accumsRef.current.get(id)
    if (!a) {
      // One edit, computed by voice.mjs, spliced into the note's text.
      //
      // This used to hold a `base` — the note's text when the session started —
      // and write `base + wholeSpokenText` on every update. `base` was frozen
      // for the session, so anything the recognizer revised or re-partitioned
      // rewrote every word dictated since. Measured: text already on his screen
      // changing about twenty times a minute. There is no `base` now, because
      // deciding what may be overwritten is not this sink's job.
      const applyEdit = (from: number, to: number, insert: string) => {
        const cur = ((editor.getShape(id) as any)?.props?.text as string) || ''
        const f = Math.max(0, Math.min(from, cur.length))
        const t = Math.max(f, Math.min(to, cur.length))
        editor.updateShape({ id, type: 'math-note' as any, props: { text: cur.slice(0, f) + insert + cur.slice(t) } })
      }
      // No caret in a note that is selected rather than open, so dictation
      // starts after whatever is already written.
      const getCursor = () => (((editor.getShape(id) as any)?.props?.text as string) || '').length
      a = { applyEdit, getCursor }
      accumsRef.current.set(id, a)
    }
    setVoiceAccumulator({ applyEdit: a.applyEdit, getCursor: a.getCursor, label: 'note' })
  }, [editor, selectedIds, editingId])
  return null
}

export function VoiceTargetFollower() {
  if (typeof window === 'undefined') return null
  return <VoiceTargetFollowsSelection />
}

export function VoiceNoteButton() {
  if (typeof window === 'undefined') return null
  return <VoiceNoteButtonInner />
}

// ======================
// Mic Toggle Button
// ======================
// Dictation is normally toggled by tapping Right Shift (voice.mjs). The iPad
// keyboard has no Right Shift, so this button exposes the same tap-to-toggle:
// tap to start dictating into the focused chat, tap again to stop. Lives in the
// bottom-right corner stack directly above the voice-note button.

// maxTouchPoints (not pointer:coarse) — a Magic Keyboard/trackpad makes the
// iPad's primary pointer "fine", which would wrongly disable note dictation.
const _isTouchDevice = IS_TOUCH_DEVICE

// tldraw clears the selection when an InFrontOfTheCanvas button is clicked — it
// reads the tap as an empty-canvas click, and the clear is deferred so it lands
// AFTER our onClick handler. Re-assert the selection we want across a few frames
// so it wins that race. Without this, tapping the mic / voice-note button
// deselects the targeted note.
function reassertSelection(editor: Editor, ids: TLShapeId[]) {
  // tldraw's post-click deselect lands within a couple hundred ms, so re-assert
  // immediately and again past that window (a select at ~250ms reliably sticks).
  const apply = () => editor.setSelectedShapes(ids)
  apply()
  requestAnimationFrame(apply)
  setTimeout(apply, 150)
  setTimeout(apply, 300)
}

export function MicToggleButton() {
  if (typeof window === 'undefined') return null
  return null
}
