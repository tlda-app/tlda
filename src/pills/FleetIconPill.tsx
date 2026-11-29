/**
 * FleetIconPill — basestar logo in the build-pills-row.
 *
 * Click  → toggle fleet shapes visible/hidden (body.fleet-shapes-hidden CSS class)
 * Drag   → horizontal preset fan; drag right to slide between 3-col / 2-col;
 *          release to apply.
 *
 * Matches BuildWarningPill's interaction pattern exactly:
 *   - onClick for click (with drag suppression via justDraggedRef)
 *   - onPointerDown={e => e.stopPropagation()} to prevent TLDraw from intercepting
 *   - Window-level pointermove/pointerup for drag tracking
 *
 * Inline SVG (fill="currentColor") so color-based opacity applies to icon + count together,
 * matching the single-color approach of .build-warning-badge.
 */
import React, { useState, useCallback, useEffect, useMemo, useRef } from 'react'
import { stopEventPropagation, useUniqueSafeId } from 'tldraw'
import type { Editor } from 'tldraw'
import { currentFleetAgents, currentFleetEvents, useAwakeFleetAgentCount, useFleetConnection, useFleetIdentity } from '../fleet-data-adapter'
import { getDeviceId } from '../fleet/fleet-data.mjs'
import { createFleetLayoutDetailed, getDocumentPageBounds, isFleetShapeForOwnerKey, type FleetLayoutCreateResult, type FleetLayoutVariant } from '../shapes/fleet-utils'
import { dispatchFleetHudReset, dispatchFleetHudToggle } from '../wm/editor-host-bridge'
import { isFleetHudHidden, writeFleetHudExpanded } from '../wm/fleet-hud-state'
import { log } from '../logger'
import { isUsableIdentityName, sanitizeIdentityName } from '../fleet/identity-persistence.mjs'
import { CornerButtonSlider, pickCornerSliderIndex } from '../CornerButtonSlider'
import { isPhoneFleetDefaultViewport, selectAutoFleetDefaultLayout } from './fleet-phone-default'
import { chromeConditionClass, useChromeConditionSeverity } from '../chrome/useChromeConditions'
import { clearChromeCondition, setChromeCondition } from '../chrome/conditions'
import './FleetIconPill.css'

// Basestar hull paths (drawn in a flipped coord system: translate(0,960) scale(1,-1)).
// Shared by the open (filled) and minimized (outline) renders.
const BASESTAR_PATHS = (
  <>
    <path d="M130 865 c0 -15 45 -94 111 -197 60 -94 116 -183 124 -197 14 -28 34 -131 60 -306 23 -161 21 -155 55 -155 35 0 29 -21 69 238 17 106 38 206 46 222 8 16 64 105 125 199 116 179 132 221 84 221 -18 0 -63 -33 -162 -120 -84 -74 -145 -120 -159 -120 -23 0 -36 9 -194 147 -76 66 -115 93 -133 93 -21 0 -26 -5 -26 -25z"/>
    <path d="M467 883 c-3 -5 -11 -45 -18 -91 -11 -73 -11 -85 3 -99 11 -10 25 -13 42 -9 30 7 33 31 13 135 -11 59 -27 85 -40 64z"/>
    <path d="M268 260 c-43 -76 -78 -144 -78 -149 0 -29 43 -3 114 68 l78 79 -12 71 c-6 39 -15 71 -18 71 -4 0 -42 -63 -84 -140z"/>
    <path d="M591 337 c-6 -35 -11 -68 -11 -73 0 -16 180 -175 191 -169 5 4 9 13 9 21 0 17 -161 284 -171 284 -4 0 -12 -28 -18 -63z"/>
  </>
)

export function FleetBasestarGlyph({ size = 20 }: { size?: number }) {
  return (
    <svg viewBox="0 0 960 960" width={size} height={size} aria-hidden="true"
      style={{ display: 'block', flexShrink: 0 }}>
      <g fill="currentColor">
        <g transform="translate(0,960) scale(1,-1)">{BASESTAR_PATHS}</g>
      </g>
    </svg>
  )
}

const FLEET_DISCONNECTED_CONDITION = 'fleet-socket-disconnected'

const DRAG_THRESHOLD = 6   // px before drag activates
const ITEM_W = 44          // px width of each preset tile
const ITEM_GAP = 4         // px between tiles

type LayoutId = FleetLayoutVariant
type LayoutSource = 'badge-drag-release' | 'fan-preset' | 'url-auto' | 'phone-default'
const LAYOUT_PRESETS: { id: LayoutId; title: string }[] = [
  { id: 'single-chat', title: 'Chat: single inset chat' },
  { id: 'two-chat', title: 'Two chats: two chats side by side, nothing else' },
  { id: '3-col', title: 'Three-column: agents + search | chat | chat + docview' },
  { id: '2x2', title: '2×2: agents + search | four chats' },
  { id: 'big-chat', title: 'Big chat: large chat over source editor' },
  { id: 'both-margins', title: 'Both margins: chat + docview | document | source editor' },
  { id: 'writing', title: 'Writing: document viewer | source editor' },
]

/** Mini SVG diagram showing the layout arrangement */
function LayoutIcon({ id, size = 20 }: { id: LayoutId; size?: number }) {
  const s = size
  const g = 1 // gap
  const r = 0.5 // corner radius
  // All shapes use currentColor — opacity on the fan-item container handles visibility.
  // Differentiate shape types by opacity within the icon.
  const ap = 'currentColor'  // agents panel (full)
  const ch = 'currentColor'  // chat (full)
  const sr = 'currentColor'  // search
  const dv = 'currentColor'  // docview

  // Document: outlined rectangle with horizontal lines (looks like paper).
  // SAME size in every preset — fixed at right side.
  const docW = s * 0.22
  const docX = s - docW
  const docY = s * 0.05
  const docH = s * 0.9
  const lineGap = docH / 6
  const docEl = (x: number = docX) => (
    <g>
      <rect x={x} y={docY} width={docW} height={docH} stroke="currentColor" strokeWidth={0.5} fill="none" rx={r} />
      {[1,2,3,4,5].map(i => (
        <line key={i} x1={x + docW*0.15} y1={docY + lineGap*i} x2={x + docW*0.85} y2={docY + lineGap*i} stroke="currentColor" strokeWidth={0.35} opacity={0.45} />
      ))}
    </g>
  )

  const editorEl = (x: number, y: number, w: number, h: number) => (
    <g>
      <rect x={x} y={y} width={w} height={h} stroke="currentColor" strokeWidth={0.5} fill="currentColor" fillOpacity={0.25} rx={r} />
      {[1,2,3].map(i => (
        <line key={i} x1={x + w*0.18} y1={y + h*(i/4)} x2={x + w*0.82} y2={y + h*(i/4)} stroke="currentColor" strokeWidth={0.4} opacity={0.7} />
      ))}
    </g>
  )

  const layouts: Record<LayoutId, React.JSX.Element> = {
    'writing': (
      <>
        <rect x={0} y={0} width={s * 0.48} height={s} rx={r} fill={dv} opacity={0.5} />
        {editorEl(s * 0.52, 0, s * 0.48, s)}
      </>
    ),
    'single-chat': (
      <>
        <rect x={s*0.18} y={s*0.12} width={s*0.42} height={s*0.76} rx={r} fill={ch} />
        {docEl()}
      </>
    ),
    'two-chat': (
      // [chat] [chat] | DOC
      <>
        <rect x={0} y={0} width={s*0.29} height={s} rx={r} fill={ch} />
        <rect x={s*0.29+g} y={0} width={s*0.29} height={s} rx={r} fill={ch} />
        {docEl(s*0.6+g)}
      </>
    ),
    '3-col': (
      // [agents/search] [chat] [chat+docview] | DOC
      <>
        <rect x={0} y={0} width={s*0.16} height={s*0.55} rx={r} fill={ap} />
        <rect x={0} y={s*0.55+g} width={s*0.16} height={s*0.45-g} rx={r} fill={sr} />
        <rect x={s*0.16+g} y={0} width={s*0.22-g} height={s} rx={r} fill={ch} />
        <rect x={s*0.38+g} y={0} width={s*0.22-g} height={s*0.7} rx={r} fill={ch} />
        <rect x={s*0.38+g} y={s*0.7+g} width={s*0.22-g} height={s*0.3-g} rx={r} fill={dv} />
        {docEl()}
      </>
    ),
    'both-margins': (
      // [agents/search + chat/docview] | DOC | [editor sheet]
      <>
        <rect x={0} y={0} width={s*0.16} height={s*0.55} rx={r} fill={ap} />
        <rect x={0} y={s*0.55+g} width={s*0.16} height={s*0.45-g} rx={r} fill={sr} />
        <rect x={s*0.16+g} y={0} width={s*0.24-g} height={s*0.7} rx={r} fill={ch} />
        <rect x={s*0.16+g} y={s*0.7+g} width={s*0.24-g} height={s*0.3-g} rx={r} fill={dv} />
        {docEl(s*0.4+g)}
        {editorEl(s*0.62+g, 0, s*0.22-g, s)}
      </>
    ),
    'big-chat': (
      // [agents/search] [wide chat over editor sheet] | DOC
      <>
        <rect x={0} y={0} width={s*0.16} height={s*0.55} rx={r} fill={ap} />
        <rect x={0} y={s*0.55+g} width={s*0.16} height={s*0.45-g} rx={r} fill={sr} />
        <rect x={s*0.16+g} y={0} width={s*0.44-g} height={s*0.5-g/2} rx={r} fill={ch} />
        {editorEl(s*0.16+g, s*0.5+g/2, s*0.44-g, s*0.5-g/2)}
        {docEl()}
      </>
    ),
    '2x2': (
      // [agents/search] [2x2 chats] | DOC
      <>
        <rect x={0} y={0} width={s*0.16} height={s*0.55} rx={r} fill={ap} />
        <rect x={0} y={s*0.55+g} width={s*0.16} height={s*0.45-g} rx={r} fill={sr} />
        <rect x={s*0.16+g} y={0} width={s*0.22-g} height={s*0.5-g/2} rx={r} fill={ch} />
        <rect x={s*0.38+g} y={0} width={s*0.22-g} height={s*0.5-g/2} rx={r} fill={ch} />
        <rect x={s*0.16+g} y={s*0.5+g/2} width={s*0.22-g} height={s*0.5-g/2} rx={r} fill={ch} />
        <rect x={s*0.38+g} y={s*0.5+g/2} width={s*0.22-g} height={s*0.5-g/2} rx={r} fill={ch} />
        {docEl()}
      </>
    ),
  }

  return (
    <svg width={s} height={s} viewBox={`0 0 ${s} ${s}`} style={{ display: 'block' }}>
      {layouts[id]}
    </svg>
  )
}

function isFleetHidden() {
  return isFleetHudHidden()
}

function isTouchLayoutControl() {
  if (typeof window === 'undefined') return false
  return document.body.classList.contains('phone-mode') ||
    window.matchMedia?.('(pointer: coarse)').matches ||
    navigator.maxTouchPoints > 0 ||
    new URLSearchParams(window.location.search).has('forcetouch')
}

function currentViewportSize() {
  const vv = window.visualViewport
  return {
    width: vv?.width || window.innerWidth || screen.width,
    height: vv?.height || window.innerHeight || screen.height,
  }
}

function stopControlEvent(e: React.SyntheticEvent | Event) {
  stopEventPropagation(e)
}

function logLayoutTelemetry(msg: string, data: Record<string, any>) {
  const metric = (log as any).metric
  if (typeof metric === 'function') {
    metric('fleet-layout', msg, data)
    return
  }
  log.warn('fleet-layout', msg, data)
}

function cleanUrlName(name: string | null) {
  const clean = sanitizeIdentityName(name)
  return isUsableIdentityName(clean) ? clean : ''
}

function setFleetHudExpanded(expanded: boolean) {
  writeFleetHudExpanded(expanded)
  dispatchFleetHudToggle({ expanded })
}

function applyFleetLayoutPreset({
  mainEditor,
  agents,
  presetId,
  source,
  onShown,
}: {
  mainEditor: Editor
  agents: any[]
  presetId: LayoutId
  source: LayoutSource
  onShown?: () => void
}) {
  const deadline = Date.now() + 5000
  let rafId: number | null = null
  let unsub: (() => void) | null = null
  let completed = false
  let lastResult: FleetLayoutCreateResult | null = null
  logLayoutTelemetry('explicit layout trigger fired', {
    source,
    presetId,
    touchControl: isTouchLayoutControl(),
    pointerCoarse: window.matchMedia?.('(pointer: coarse)').matches || false,
    maxTouchPoints: navigator.maxTouchPoints || 0,
    userAgent: navigator.userAgent,
  })
  const cleanup = () => {
    if (rafId !== null) cancelAnimationFrame(rafId)
    rafId = null
    unsub?.()
    unsub = null
  }
  const applyWhenReady = async () => {
    // createFleetLayoutDetailed is async (awaits whenDeviceReady before stamping
    // ownership) — must await so `created` is the boolean result, not a Promise.
    const result = await createFleetLayoutDetailed(mainEditor, agents, presetId, currentFleetEvents())
    lastResult = result
    if (result.created) {
      completed = true
      cleanup()
      logLayoutTelemetry('explicit layout created', { source, presetId, result })
      if (isFleetHidden()) {
        setFleetHudExpanded(true)
        onShown?.()
      }
      requestAnimationFrame(() => {
        dispatchFleetHudReset()
      })
      return
    }
    if (Date.now() >= deadline) {
      completed = true
      cleanup()
      const result = lastResult ?? {
        created: false,
        reason: 'document-bounds-missing',
        variant: presetId,
        userId: '',
        deviceId: '',
        shapeCount: 0,
        ownedFleetShapeCount: 0,
        documentPageCount: 0,
        documentPagesWithBounds: 0,
      }
      logLayoutTelemetry('explicit layout timed out', { source, presetId, result })
      console.warn('[FleetLayout] Timed out waiting for layout prerequisites', result)
      return
    }
    rafId = requestAnimationFrame(applyWhenReady)
  }
  applyWhenReady()
  if (!completed && !unsub) {
    unsub = mainEditor.store.listen(({ changes }) => {
      const hasPageChange =
        Object.values(changes.added).some((r: any) => r.typeName === 'shape' && (r.type === 'svg-page' || r.type === 'html-page')) ||
        Object.values(changes.updated).some((pair: any) => {
          const r = pair[1]
          return r?.typeName === 'shape' && (r.type === 'svg-page' || r.type === 'html-page')
        })
      if (hasPageChange) applyWhenReady()
    }, { source: 'all', scope: 'document' })
  }
}

// ── FleetIconPill ────────────────────────────────────────────────────────────

interface FleetIconPillProps { mainEditor: Editor }

export function FleetIconPill({ mainEditor }: FleetIconPillProps) {
  const countMaskId = useUniqueSafeId('fleet-count-mask')
  const badgeRef = useRef<HTMLSpanElement>(null)
  const identity = useFleetIdentity()
  const [hidden, setHidden] = useState(() => isFleetHidden())
  const [dragging, setDragging] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [selectedIdx, setSelectedIdx] = useState<number | null>(null)
  const [sliderAnchor, setSliderAnchor] = useState<DOMRect | null>(null)

  const aliveCount = useAwakeFleetAgentCount()
  const conditionSeverity = useChromeConditionSeverity('fleet')
  const fleetConnected = useFleetConnection()

  // The fleet socket carries chat and every fleet panel's updates. Yjs already
  // says so bottom-left when its own connection drops; this is the same
  // statement for the fleet socket, on the button that owns it. Clearing on
  // reconnect is the effect cleanup, so there is one path in and one out.
  useEffect(() => {
    if (fleetConnected) return
    setChromeCondition({
      id: FLEET_DISCONNECTED_CONDITION,
      topic: 'fleet',
      severity: 'severe',
      text: 'Connection lost — chat and fleet updates paused',
    })
    return () => clearChromeCondition(FLEET_DISCONNECTED_CONDITION)
  }, [fleetConnected])

  // Refs for closure-stable drag state (used inside window listeners)
  const justDraggedRef = useRef(false)
  const dragStartRef = useRef<{ x: number; y: number } | null>(null)
  const isDragRef = useRef(false)
  const selectedIdxRef = useRef<number | null>(null)
  const autoLayoutAppliedRef = useRef<string | null>(null)
  const identifyingForUrlRef = useRef<string | null>(null)

  const applyPreset = useCallback((idx: number, source: LayoutSource = 'fan-preset') => {
    const preset = LAYOUT_PRESETS[idx]
    applyFleetLayoutPreset({
      mainEditor,
      agents: currentFleetAgents(),
      presetId: preset.id,
      source,
      onShown: () => setHidden(false),
    })
    setPickerOpen(false)
    setSliderAnchor(null)
  }, [mainEditor])

  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const requested = params.get('fleetLayout') as LayoutId | null
    if (requested) {
      const idx = LAYOUT_PRESETS.findIndex(p => p.id === requested)
      if (idx < 0) return

      const requestedName = cleanUrlName(params.get('name'))
      if (requestedName && identity.name !== requestedName) {
        if (!identity.id && !identity.needsIdentity) return
        if (identifyingForUrlRef.current === requestedName) return
        identifyingForUrlRef.current = requestedName
        identity.login(requestedName)
          .catch(() => identity.register(requestedName))
          .finally(() => {
            if (identifyingForUrlRef.current === requestedName) identifyingForUrlRef.current = null
          })
        return
      }

      if (!identity.id) return
      const applyKey = `${requested}|${identity.id}`
      if (autoLayoutAppliedRef.current === applyKey) return
      autoLayoutAppliedRef.current = applyKey
      applyPreset(idx, 'url-auto')
      return
    }

    if (!identity.id) return
    const userId = identity.id

    let cancelled = false
    let rafId: number | null = null
    let unsub: (() => void) | null = null

    const tryApplyVacuumDefault = () => {
      if (cancelled) return
      const viewport = currentViewportSize()
      const deviceId = getDeviceId()
      if (!deviceId) return
      const ownerDeviceId = deviceId
      const ownedFleetShapeCount = mainEditor.getCurrentPageShapes().filter((shape: any) =>
        isFleetShapeForOwnerKey(shape, userId, ownerDeviceId),
      ).length
      // A pooled-browser session (`pw=1`, which `tlda-dev pw goto` and
      // `pwSetupUrl` set on every URL the pool opens) is an automated session:
      // it gets the layout a phone gets at a phone viewport, and `3-col` at any
      // other size, which a desktop person is not given by default (Skip,
      // 2026-11-29: "the app obviously should give a test session a layout").
      //
      // The layout writes fleet shapes into the project's synced room under a
      // fresh identity each launch (eleven launches once left sixty-six shapes
      // in a room other people read), so `tlda-dev pw release` removes them
      // through `__tldaReleaseFleetShapes` below before it parks the tab.
      //
      // "Is this automated" is also answered in `src/cameraLink.ts` and
      // `src/main.tsx`, both still `navigator.webdriver || pw === '1'`.
      const pooledBrowserSession = new URLSearchParams(window.location.search).get('pw') === '1'
      if (pooledBrowserSession) {
        // For `tlda-dev pw release`: remove this session's fleet shapes from the
        // room and say which the server has confirmed gone. Parking the tab
        // closes its sync client, which cancels unsent changes rather than
        // flushing them, so each removal is confirmed by the server (404 on the
        // shape) before release parks it.
        ;(window as unknown as { __tldaReleaseFleetShapes?: () => Promise<unknown> }).__tldaReleaseFleetShapes = async () => {
          const ids = mainEditor.store.allRecords()
            .filter(record => record.typeName === 'shape' && isFleetShapeForOwnerKey(record, userId, ownerDeviceId))
            .map(record => record.id)
          if (ids.length) mainEditor.store.remove(ids)
          const project = new URLSearchParams(window.location.search).get('project') || ''
          let unconfirmed: string[] = ids.map(String)
          const deadline = Date.now() + 15_000
          while (unconfirmed.length && project && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 500))
            const still: string[] = []
            for (const id of unconfirmed) {
              const response = await fetch(`/api/projects/${encodeURIComponent(project)}/shapes/${encodeURIComponent(id)}`).catch(() => null)
              if (response?.status !== 404) still.push(id)
            }
            unconfirmed = still
          }
          return { userId, deviceId: ownerDeviceId, project, removed: ids.length, unconfirmed }
        }
      }
      const defaultLayout = selectAutoFleetDefaultLayout({
        automatedSession: navigator.webdriver || pooledBrowserSession,
        phoneViewport: isPhoneFleetDefaultViewport({
          ...viewport,
          pointerCoarse: window.matchMedia?.('(pointer: coarse)').matches || false,
          maxTouchPoints: navigator.maxTouchPoints || 0,
        }),
        ownedFleetShapeCount,
      })
      if (!defaultLayout) return
      if (!getDocumentPageBounds(mainEditor)) return
      const applyKey = `${defaultLayout}|${userId}|${ownerDeviceId}|vacuum`
      if (autoLayoutAppliedRef.current === applyKey) return
      const idx = LAYOUT_PRESETS.findIndex(p => p.id === defaultLayout)
      if (idx < 0) return
      autoLayoutAppliedRef.current = applyKey
      applyPreset(idx, 'phone-default')
    }

    const schedule = () => {
      if (rafId !== null) cancelAnimationFrame(rafId)
      rafId = requestAnimationFrame(() => {
        rafId = null
        tryApplyVacuumDefault()
      })
    }

    schedule()
    unsub = mainEditor.store.listen(schedule, { source: 'all', scope: 'document' })
    window.visualViewport?.addEventListener('resize', schedule)
    window.addEventListener('resize', schedule)

    return () => {
      cancelled = true
      if (rafId !== null) cancelAnimationFrame(rafId)
      unsub?.()
      window.visualViewport?.removeEventListener('resize', schedule)
      window.removeEventListener('resize', schedule)
    }
  }, [applyPreset, identity.id, identity.name, identity.needsIdentity, identity.login, identity.register, mainEditor])

  const layoutSliderOptions = useMemo(() => LAYOUT_PRESETS.map(preset => ({
    id: preset.id,
    label: preset.title,
    render: () => <LayoutIcon id={preset.id} size={20} />,
  })), [])

  /** Click handler — desktop toggles HUD; touch opens the reachable layout slider. */
  const handleClick = useCallback((e: React.MouseEvent) => {
    stopControlEvent(e)
    if (justDraggedRef.current) {
      justDraggedRef.current = false
      return
    }
    if (isTouchLayoutControl()) {
      const rect = badgeRef.current?.getBoundingClientRect() ?? null
      setSliderAnchor(rect)
      setPickerOpen(open => !open)
      return
    }
    const wasHidden = isFleetHidden()
    setFleetHudExpanded(wasHidden)
    setHidden(!wasHidden)
  }, [])

  /** Pointer down — stop propagation (prevents TLDraw interference) and set up drag listeners. */
  const handlePointerDown = useCallback((e: React.PointerEvent) => {
    stopControlEvent(e)
    // A release over the layout fan need not send a click to the badge. Its
    // suppression belongs to that gesture, never to the next pointer press.
    justDraggedRef.current = false

    const start = { x: e.clientX, y: e.clientY }
    dragStartRef.current = start
    isDragRef.current = false
    selectedIdxRef.current = null
    setSliderAnchor(badgeRef.current?.getBoundingClientRect() ?? null)

    const onMove = (ev: PointerEvent) => {
      const s = dragStartRef.current
      const anchor = badgeRef.current?.getBoundingClientRect()
      if (!s) return
      const dx = ev.clientX - s.x
      const dy = ev.clientY - s.y
      const dist = Math.sqrt(dx * dx + dy * dy)
      if (!isDragRef.current && dist > DRAG_THRESHOLD) {
        isDragRef.current = true
        setDragging(true)
      }
      if (isDragRef.current) {
        stopControlEvent(ev)
        if (!anchor) return
        setSliderAnchor(anchor)
        const idx = pickCornerSliderIndex({
          clientX: ev.clientX,
          anchorRect: anchor,
          count: LAYOUT_PRESETS.length,
          slotWidth: ITEM_W,
          gap: ITEM_GAP,
        })
        selectedIdxRef.current = idx
        setSelectedIdx(idx)
      }
    }

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove, true)
      window.removeEventListener('pointerup', onUp, true)
      window.removeEventListener('pointercancel', onCancel, true)
      isDragRef.current = false
      dragStartRef.current = null
      selectedIdxRef.current = null
      setDragging(false)
      setSelectedIdx(null)
      setSliderAnchor(null)
    }

    const onUp = (ev: PointerEvent) => {
      stopControlEvent(ev)
      const anchor = badgeRef.current?.getBoundingClientRect() ?? null
      if (isDragRef.current) {
        const idx = selectedIdxRef.current
        if (idx !== null) {
          applyPreset(idx, 'badge-drag-release')
        }
        justDraggedRef.current = true  // suppress the upcoming onClick
        cleanup()
        return
      }
      cleanup()
      if (isTouchLayoutControl()) {
        setSliderAnchor(anchor)
        setPickerOpen(open => !open)
        justDraggedRef.current = true  // suppress the upcoming onClick
      }
    }

    const onCancel = () => { cleanup() }

    // TLDraw and fleet panels can stop bubble propagation. Capture-phase
    // listeners keep layout release working when the finger lifts over a panel.
    window.addEventListener('pointermove', onMove, true)
    window.addEventListener('pointerup', onUp, true)
    window.addEventListener('pointercancel', onCancel, true)
  }, [applyPreset])

  return (
    <div
      className={'fleet-icon-pill-container' + (hidden ? ' fleet-icon-pill--hidden' : '')}
      title={hidden ? 'Fleet shapes hidden — click to show' : 'Fleet — click to hide, drag for layout'}
    >
      <span
        ref={badgeRef}
        className={'fleet-icon-pill-badge' + chromeConditionClass(conditionSeverity)}
        onClick={handleClick}
        onPointerDown={handlePointerDown}
        onPointerUp={stopControlEvent}
        onTouchStart={stopControlEvent}
        onTouchEnd={stopControlEvent}
        role="button"
        aria-label={`Fleet: ${aliveCount} agent${aliveCount !== 1 ? 's' : ''}`}
        style={{ touchAction: 'none' }}
      >
        {/* Basestar SVG. Open = filled hull (agent count knocked out via mask).
            Minimized = hollow outline of the same hull — a form difference, not a
            brightness one, so the toggle state reads at a glance. In the hollow
            state the count is drawn as a solid glyph (no fill to knock it out of). */}
        <svg viewBox="0 0 960 960" width={20} height={20} aria-hidden="true"
          style={{ display: 'block', flexShrink: 0 }}>
          {hidden ? (
            <>
              <g fill="none" stroke="currentColor" strokeWidth={26} strokeLinejoin="round">
                <g transform="translate(0,960) scale(1,-1)">{BASESTAR_PATHS}</g>
              </g>
              {aliveCount > 0 && (
                <text x="480" y="560" textAnchor="middle" dominantBaseline="central"
                  fill="currentColor" fontSize={aliveCount >= 10 ? 190 : 220}
                  fontFamily="-apple-system, BlinkMacSystemFont, sans-serif"
                  fontWeight="700">{aliveCount}</text>
              )}
            </>
          ) : (
            <>
              <defs>
                <mask id={countMaskId}>
                  {/* White = visible, black = knocked out */}
                  <rect width="960" height="960" fill="white" />
                  {aliveCount > 0 && (
                    <text x="480" y="580" textAnchor="middle" dominantBaseline="central"
                      fill="black" fontSize={aliveCount >= 10 ? 210 : 240}
                      fontFamily="-apple-system, BlinkMacSystemFont, sans-serif"
                      fontWeight="700">{aliveCount}</text>
                  )}
                </mask>
              </defs>
              <g mask={`url(#${countMaskId})`} fill="currentColor">
                <g transform="translate(0,960) scale(1,-1)">{BASESTAR_PATHS}</g>
              </g>
            </>
          )}
        </svg>
      </span>

      {(dragging || pickerOpen) && sliderAnchor && (
        <CornerButtonSlider
          anchorRect={sliderAnchor}
          className="fleet-layout-slider"
          options={layoutSliderOptions}
          activeIndex={selectedIdx}
          onSelect={applyPreset}
        />
      )}
    </div>
  )
}
