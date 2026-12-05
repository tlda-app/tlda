import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useEditor, useValue, type Editor, type TLShapeId } from 'tldraw'
import type { SlideLintIndicator } from './DeckNavControls'
import { DECK_FRAME_OUTSET, type DeckSlideRect } from './loaders/deckLayout'
import { docVersionHashFromRecord } from './hooks/docVersionReload'
import { sendMessage, useFleetIdentity } from './fleet-data-adapter'
import { getAgent } from './fleet/fleet-data.mjs'
import { subscribeChat } from './fleet/chat-subscription.mjs'
import {
  activeDeckLintFlags,
  deckLintPillPalette,
  flagDismissKey,
  lintExceptionMessage,
  metadataOf,
  newestHeldRowTimestamp,
  placeFlagsOnSlides,
  slideAtPoint,
  slideLintIndicator,
} from './deck-lint-flags.mjs'

// The slide linter is the grammar bot (docs/deck-lint-flags.md §1): its cards
// arrive as its own chat messages, so its history is where they are read.
const LINTER_BOT = 'grammar'
const HISTORY_WINDOW = 200
const PILL_SCREEN_HEIGHT = 22
const PILL_SCREEN_GAP = 4

type FleetRow = { id?: number; event_id?: number; timestamp?: string | number; from_id?: string; from?: string; recipients?: string[]; to_id?: string; to?: string; metadata?: unknown }
type DeckLintFlag = ReturnType<typeof activeDeckLintFlags>[number]

// Shared local dismissal store so clicking × on the slide rim immediately clears
// both the rim pill and the 6px indicator dot in SlidesNavigator before the
// lint_exception chat round-trips back over the wire.
let dismissedSnapshot: string[] = []
const dismissedListeners = new Set<() => void>()

function subscribeDismissed(listener: () => void) {
  dismissedListeners.add(listener)
  return () => {
    dismissedListeners.delete(listener)
  }
}

function getDismissedSnapshot() {
  return dismissedSnapshot
}

function addDismissedFlagKey(key: string) {
  if (!key || dismissedSnapshot.includes(key)) return
  dismissedSnapshot = [...dismissedSnapshot, key]
  for (const listener of dismissedListeners) listener()
}

function rowId(row: FleetRow): string | null {
  const id = row.id ?? row.event_id
  return id == null ? null : String(id)
}

/** Holds the rows of one chat subscription, merged by id across history and live pushes. */
function useSubscribedRows(filter: [string, string][][] | null, humanId: string | null, humanName: string | null, key: string): FleetRow[] {
  const filterKey = filter ? JSON.stringify(filter) : ''
  // Rows are held under the subscription they came from, so a new filter
  // starts empty without clearing state from inside the effect.
  const subscriptionKey = `${key}\n${filterKey}\n${humanId ?? ''}`
  const [held, setHeld] = useState<{ key: string; rows: Map<string, FleetRow> }>(() => ({ key: '', rows: new Map() }))
  // These rows live here, not in an event buffer, so the subscription is told
  // how to read its newest one: a reconnect after a restart asks for what came
  // after it instead of the whole window again.
  const heldRef = useRef(held)
  useEffect(() => { heldRef.current = held }, [held])
  useEffect(() => {
    if (!filterKey || !humanId) return
    const parsed = JSON.parse(filterKey) as [string, string][][]
    return subscribeChat(parsed, HISTORY_WINDOW, (events: readonly FleetRow[]) => {
      setHeld(prev => {
        const next = new Map(prev.key === subscriptionKey ? prev.rows : undefined)
        for (const row of events) {
          const id = rowId(row)
          if (id) next.set(id, { ...next.get(id), ...row })
        }
        return { key: subscriptionKey, rows: next }
      })
    }, {
      humanId, humanName, correlationKey: key,
      newestHeld: () => (heldRef.current.key === subscriptionKey ? newestHeldRowTimestamp([...heldRef.current.rows.values()]) : null),
    })
  }, [filterKey, humanId, humanName, key, subscriptionKey])
  return useMemo(() => (held.key === subscriptionKey ? [...held.rows.values()] : []), [held, subscriptionKey])
}

const EMPTY_PLACED: Map<number, DeckLintFlag[]> = new Map()
const EMPTY_INDICATORS: ReadonlyMap<number, SlideLintIndicator> = new Map()

/**
 * Shared subscription and placement for active deck lint flags on `project` at
 * the currently displayed build hash, used by both `DeckLintFlagPills` (active
 * slide rim) and `SlidesNavigator` (6px row indicator dots).
 */
export function usePlacedDeckLintFlags({
  editor,
  project,
  slides,
  enabled = true,
  keySuffix = 'nav',
}: {
  editor: Editor | null
  project: string
  slides: ReadonlyArray<{ index: number; title?: string }>
  enabled?: boolean
  keySuffix?: string
}): { placed: Map<number, DeckLintFlag[]>; dismissFlag: (flag: DeckLintFlag) => void } {
  const identity = useFleetIdentity()
  const humanId = identity.id
  const active = Boolean(enabled && project && slides.length > 0 && editor?.store?.get)

  const buildHash = useValue(
    `deck-lint-build-${keySuffix}`,
    () => (active && editor?.store?.get
      ? docVersionHashFromRecord(editor.store.get('shape:doc-version--sentinel' as TLShapeId))
      : null),
    [editor, active],
  )

  const cardsFilter = useMemo(
    () => (active ? ([[['from', LINTER_BOT]]] as [string, string][][]) : null),
    [active],
  )
  const cards = useSubscribedRows(cardsFilter, humanId, identity.name, `deck-lint:${project}:${keySuffix}:cards`)
  const projectCards = useMemo(() => cards.filter(row => {
    const meta = metadataOf(row)
    return meta?.type === 'lint_card' && meta.project === project
  }), [cards, project])

  // The exceptions are this reviewer's own messages to the agents the cards went to.
  const recipients = useMemo(
    () => [...new Set(projectCards.map(row => row.recipients?.[0] || row.to_id || row.to).filter((r): r is string => !!r))].sort(),
    [projectCards],
  )
  const exceptionFilter = active && humanId && recipients.length
    ? recipients.map(r => [['from', humanId], ['to', r]] as [string, string][])
    : null
  const exceptions = useSubscribedRows(exceptionFilter, humanId, identity.name, `deck-lint:${project}:${keySuffix}:exceptions`)

  const dismissed = useSyncExternalStore(subscribeDismissed, getDismissedSnapshot, getDismissedSnapshot)
  const flags = useMemo(
    () => (active
      ? activeDeckLintFlags({ events: [...projectCards, ...exceptions], project, buildHash, ownerId: humanId, dismissed })
      : []),
    [active, projectCards, exceptions, project, buildHash, humanId, dismissed],
  )
  const placed = useMemo(
    () => (active && flags.length > 0 ? (placeFlagsOnSlides(flags, slides as Array<{ index: number; title?: string }>) as Map<number, DeckLintFlag[]>) : EMPTY_PLACED),
    [active, flags, slides],
  )

  const dismissFlag = useCallback((flag: DeckLintFlag) => {
    const key = flagDismissKey(flag)
    if (key) addDismissedFlagKey(key)
    const { to, text, metadata } = lintExceptionMessage(flag)
    if (to) void sendMessage(to, text, { metadata })
  }, [])

  return { placed, dismissFlag }
}

/**
 * Per-slide 6px dot indicators (`#d97706` amber for `forbidden`, `#64748b` slate
 * for `discouraged`) for `SlidesNavigator` (docs/deck-lint-flags.md §3.2).
 */
export function useSlideLintIndicators({
  editor,
  project,
  slides,
  enabled = true,
}: {
  editor: Editor | null
  project: string
  slides: ReadonlyArray<{ index: number; title?: string }>
  enabled?: boolean
}): ReadonlyMap<number, SlideLintIndicator> {
  const { placed } = usePlacedDeckLintFlags({ editor, project, slides, enabled, keySuffix: 'outline' })
  return useMemo(() => {
    if (placed.size === 0) return EMPTY_INDICATORS
    const map = new Map<number, SlideLintIndicator>()
    for (const [idx, slideFlags] of placed.entries()) {
      const ind = slideLintIndicator(slideFlags) as SlideLintIndicator | null
      if (ind) map.set(idx, ind)
    }
    return map
  }, [placed])
}

/**
 * The reviewer's lint flag on the active slide of a deck: a quiet pill on the
 * frame's outside top-right rim, `<rule> · sent to <agent> [×]`. The × sends
 * the `lint_exception` chat to the agent the card went to and hides the flag
 * at once. Mounted only on the authoring surface (see HtmlPageShape).
 */
export function DeckLintFlagPills({ shapeId, project, rects }: { shapeId: TLShapeId; project: string; rects: DeckSlideRect[] }) {
  const editor = useEditor()
  // The active slide, and where the viewport's top edge sits in the shape's own
  // coordinates with the zoom, so the pill can keep a constant screen size and
  // stay on screen.
  const view = useValue(
    `deck-lint-view-${shapeId}`,
    () => {
      const shape = editor.getShape(shapeId)
      if (!shape) return null
      const bounds = editor.getViewportPageBounds()
      return {
        activeIndex: slideAtPoint(rects, { x: bounds.center.x - shape.x, y: bounds.center.y - shape.y }),
        viewportTop: bounds.minY - shape.y,
        zoom: editor.getZoomLevel(),
      }
    },
    [editor, shapeId, rects],
  )

  const { placed, dismissFlag } = usePlacedDeckLintFlags({
    editor,
    project,
    slides: rects,
    enabled: rects.length > 0,
    keySuffix: String(shapeId),
  })

  if (view?.activeIndex == null) return null
  const rect = rects.find(r => r.index === view.activeIndex)
  const here = placed.get(view.activeIndex)
  if (!rect || !here?.length) return null
  // Outside the frame's top-right rim. When the navigator's fit puts the rim at
  // the viewport's top edge there is no room above it, and the pill drops just
  // inside the viewport rather than sit off screen.
  const zoom = view.zoom > 0 ? view.zoom : 1
  const pillHeight = PILL_SCREEN_HEIGHT / zoom
  const gap = PILL_SCREEN_GAP / zoom
  const top = Math.max(rect.y - DECK_FRAME_OUTSET - gap - pillHeight, view.viewportTop + gap)

  return (
    <div
      className="deck-lint-flags"
      style={{
        position: 'absolute',
        left: rect.x + rect.width + DECK_FRAME_OUTSET,
        top,
        height: PILL_SCREEN_HEIGHT,
        transform: `translateX(-100%) scale(${1 / zoom})`,
        transformOrigin: 'top right',
        display: 'flex',
        gap: 6,
        pointerEvents: 'auto',
        zIndex: 4,
      }}
    >
      {here.map(flag => {
        const agentName = flag.recipientName || (flag.recipient ? getAgent(flag.recipient)?.friendly_name : null) || flag.recipient || 'the author'
        const palette = deckLintPillPalette(flag.severity)
        return (
          <span
            key={`${flag.rule}:${flag.slideKey}`}
            className="deck-lint-flag"
            data-rule={flag.rule}
            data-severity={flag.severity}
            title={flag.summary || flag.rule}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              padding: '2px 4px 2px 8px',
              borderRadius: 999,
              border: `1px solid ${palette.border}`,
              color: palette.color,
              background: palette.background,
              fontFamily: '-apple-system, sans-serif',
              fontSize: 11,
              lineHeight: '16px',
              whiteSpace: 'nowrap',
              opacity: 0.65,
              transition: 'opacity 120ms',
            }}
            onPointerEnter={e => { e.currentTarget.style.opacity = '1' }}
            onPointerLeave={e => { e.currentTarget.style.opacity = '0.65' }}
          >
            <span>{flag.rule} · sent to {agentName}</span>
            <button
              type="button"
              aria-label={`Mark an exception for ${flag.rule} and tell ${agentName} to leave it`}
              title={`Exception: tell ${agentName} to leave this as is`}
              onPointerDown={e => e.stopPropagation()}
              onClick={e => { e.stopPropagation(); dismissFlag(flag) }}
              style={{
                border: 'none',
                background: 'transparent',
                color: 'inherit',
                cursor: 'pointer',
                padding: '0 4px',
                fontSize: 13,
                lineHeight: '16px',
              }}
            >
              ×
            </button>
          </span>
        )
      })}
    </div>
  )
}
