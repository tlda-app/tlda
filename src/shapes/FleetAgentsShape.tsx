/**
 * FleetAgentsShape — tldraw canvas shape showing fleet agents as a clean HTML table.
 *
 * Uses fleet-data.mjs (via adapter) for live SSE updates — no polling.
 * Agent names and label chips are draggable — on pointerdown, an ephemeral
 * fleet-pill shape is created and follows the pointer. Dropping on a
 * fleet-chat updates its filter; dropping on empty canvas creates a new chat.
 */
import {
  BaseBoxShapeUtil,
  atom,
  HTMLContainer,
  stopEventPropagation,
  useEditor,
  useValue,
  createShapeId,
  type Editor,
  type TLShapeId,
} from 'tldraw'
import { fleetAgentsProps } from '../../shared/shapes/fleet-panel-schema.mjs'
import { Fragment, useState, useCallback, useMemo, useRef, useEffect, memo, forwardRef, useContext, type CSSProperties } from 'react'
import { sameListItemProps, sortableAgent } from './fleet-agent-list-item'
// @ts-ignore — vanilla JS module
import { daemonCapabilityFor } from '../fleet/daemon-capabilities.mjs'
import { Virtuoso } from 'react-virtuoso'
import { useFleetAgents, useFleetAgentTotals, useFleetTasks, useFleetContext, useFleetProjectChoices, useFleetMintProjects, useFleetBookCollections, useFleetIdentity, resolveFleetAgentLabelIds, fleetEphemeral, fleetDurable, hibernateSession, spawnAgent, loadNextAgentsPage, loadAwakeFleetAgents } from '../fleet-data-adapter'
import { useFleetChatAgents } from '../fleet-data-adapter'
import { agentPanelSortDescription, clickColumn, fleetAgentProject, normalizeAgentsView, shouldPageMoreAgentRows, type AgentPanelSort, type AgentPanelView } from './fleet-agent-panel-order'
import { bookPickerRows } from '../../shared/project-picker.mjs'
import { dropPillOnTarget, openAgentChat } from './FleetPillShape'
import { deleteFleetPill } from './fleet-pill-forensics'
import { markFleetPillActive, markFleetPillInactive, transientFleetPillProps } from './fleet-pill-transient'
import { agentDisplayLabel, nudgeFleetPanelResize, nudgeFleetPanelTranslate } from './fleet-utils'
import { FleetPanelButtonGroup } from './FleetPanelChrome'
import { dragCoordinator } from './dragCoordinator'
import { watchDirectoryTouchGesture } from './directory-touch-drag.mjs'
import { FleetHudRenderGate, useIsInViewport } from './useIsInViewport'
import { fleetPointerEventPagePoint } from '../wm/fleet-interaction-frame'
import { useFleetInteractionFrame } from '../wm/useFleetInteractionFrame'
import { cancelWMDrop, finishWMDrop, updateWMDrop } from '../wm/drop-targets'
import { useAvailableSpawnModels } from '../fleet/useAvailableSpawnModels'
import { ProjectContext } from '../PanelContext'
import { activeMintToken, applyMintCandidate, parseMintInput } from '../fleet/mint-input'
import { getPref, setPref, subscribePref } from '../preferences'
import { getReadabilityProfile, readabilityStyleVars } from '../readabilityProfile'
import {
  FleetAgentDirectoryRow,
  fleetAgentCategory,
  fleetAgentLabelColor,
  formatFleetAgentModel,
  formatFleetAgentRelativeTime,
  getFleetAgentNickColor,
  projectFleetAgentDirectoryFolding,
  toFleetAgentDirectoryRow,
} from './FleetAgentDirectoryRow'
import { fleetAgentModelLabel, fleetAgentModelCatalogOrder, fleetTableDeadRowToAgent, orderFleetAgentDirectory, projectFleetAgentDirectoryContext } from './FleetAgentDirectoryModel'
import { FleetAgentHoverHost, useFleetAgentHoverActions } from './FleetAgentHoverCard'
import { getFleetHttpBase, getSpawnMailbox, ensureFleetAgentsHeld } from '../fleet/fleet-data.mjs'
import { confirmedMintAgent, mintOutcome, type MintOutcome } from '../fleet/mint-outcome'
import { AgentPanelFilterPicker, AgentFilterGlyph, MintGlyph, type AgentFilterField } from './AgentPanelFilterPicker'
import { EMPTY_AGENT_PANEL_FILTER, agentPanelFilterSummary, type AgentPanelFilter } from './agent-panel-filter'
import { useAgentPanelFilter } from './useAgentPanelFilter'


const SORT_COLUMNS: ReadonlyArray<readonly [AgentPanelSort, string, string]> = [
  ['name', 'fleet-agents-col-name', 'Agent'],
  ['model', 'fleet-agents-col-model', 'Model'],
  ['active', 'fleet-agents-col-seen', 'Active'],
  ['ctx', 'fleet-agents-col-ctx', 'Ctx'],
  ['task', 'fleet-agents-col-task', 'Task'],
  ['project', 'fleet-agents-col-labels', 'Label'],
]

const DEFAULT_W = 340
const DEFAULT_H = 400

const CAT_NAMES = [
  'whiskers', 'mittens', 'shadow', 'luna', 'mochi', 'pepper', 'nugget', 'biscuit',
  'pickles', 'waffles', 'noodle', 'tofu', 'gizmo', 'beans', 'ziggy', 'cleo',
  'fig', 'olive', 'pixel', 'sprout', 'taco', 'chai', 'dumpling', 'mango',
  'pebble', 'sage', 'jinx', 'kiwi', 'marble', 'rumble',
]

function completeSegment(typed: string, candidates: string[]): string {
  if (!typed) return ''
  const match = candidates.find(c => c.startsWith(typed) && c !== typed)
  return match ? match.slice(typed.length) : ''
}

type SpawnOptionSpec = { default: string; values: Record<string, { options?: Record<string, SpawnOptionSpec> }> }
type SpawnOptionSpecs = Record<string, SpawnOptionSpec>

function activeSpawnOptions(base: SpawnOptionSpecs, selected: Record<string, string | undefined>): SpawnOptionSpecs {
  const out: SpawnOptionSpecs = {}
  const visit = (options: SpawnOptionSpecs) => {
    for (const [name, spec] of Object.entries(options || {})) {
      out[name] = spec
      const value = selected[name] || spec.default
      const child = spec.values?.[value]?.options
      if (child) visit(child)
    }
  }
  visit(base)
  return out
}

function optionCandidates(prefix: string, optionSpecs: SpawnOptionSpecs): string[] {
  const colon = prefix.indexOf(':')
  if (colon < 0) {
    const lower = prefix.toLowerCase()
    return Object.keys(optionSpecs)
      .filter(name => !prefix || name.toLowerCase().startsWith(lower))
      .map(name => `${name}:`)
  }
  const key = prefix.slice(0, colon)
  const typed = prefix.slice(colon + 1)
  const values = Object.keys(optionSpecs[key]?.values || {})
  const lower = typed.toLowerCase()
  return values
    .filter(value => !typed || value.toLowerCase().startsWith(lower))
}

function getGhostCompletion(input: string, projects: string[], catName: string, defaultDoc: string, models: string[], defaultModel: string, optionSpecs: SpawnOptionSpecs): string {
  const defaults = [defaultDoc || projects[0] || 'doc', catName, defaultModel]
  if (!input) return defaults.join(' ')
  const { pos, prefix } = activeMintToken(input)
  const pool = pos === 1 ? projects : pos === 2 ? CAT_NAMES : pos === 3 ? models : optionCandidates(prefix, optionSpecs)
  const typed = pos === 4 ? (prefix.includes(':') ? prefix.slice(prefix.indexOf(':') + 1) : prefix) : prefix
  const completion = completeSegment(typed, pool)
  if (pos === 4) return completion
  const remaining = defaults.slice(pos)
  return completion + (remaining.length ? ` ${remaining.join(' ')}` : '')
}

// Staged Tab completion fills only the active positional or keyword token.
// Returns the string to append, including the separating space when advancing
// to the next positional token.
function getStagedTabCompletion(input: string, projects: string[], catName: string, defaultDoc: string, models: string[], defaultModel: string, optionSpecs: SpawnOptionSpecs): string {
  const defaults = [defaultDoc || projects[0] || 'doc', catName, defaultModel]
  const { pos, prefix } = activeMintToken(input)
  const pool = pos === 1 ? projects : pos === 2 ? CAT_NAMES : pos === 3 ? models : optionCandidates(prefix, optionSpecs)
  const typed = pos === 4 ? (prefix.includes(':') ? prefix.slice(prefix.indexOf(':') + 1) : prefix) : prefix
  const completion = typed ? completeSegment(typed, pool) : (pos <= 3 ? defaults[pos - 1] || '' : '')
  return pos < 3 ? `${completion} ` : completion
}

const SEG_LABELS = ['project', 'name', 'model', 'option']

// Candidate list for the token the cursor is currently in.
// Shows canonical values only (not shorthand aliases) so the dropdown stays readable.
function getSegmentCandidates(input: string, projects: string[], models: string[], optionSpecs: SpawnOptionSpecs): { pos: number; prefix: string; candidates: string[] } {
  const { pos, prefix } = activeMintToken(input)
  let pool: string[] = []
  if (pos === 1) pool = projects
  else if (pos === 2) pool = CAT_NAMES
  else if (pos === 3) pool = models
  else if (pos === 4) pool = optionCandidates(prefix, optionSpecs)
  const typed = pos === 4 ? (prefix.includes(':') ? prefix.slice(prefix.indexOf(':') + 1) : prefix) : prefix
  const lower = typed.toLowerCase()
  const candidates = typed
    ? pool.filter(c => c.toLowerCase().startsWith(lower) && c !== typed)
    : pool
  return { pos, prefix, candidates }
}

function moveToSpawnSegment(
  input: string,
  pos: number,
  defaults: [string, string, string],
): string {
  const parsed = parseMintInput(input)
  const positional = [parsed.project, parsed.name || '', parsed.model || '']
  for (let i = 0; i < pos - 1 && i < 3; i++) positional[i] ||= defaults[i] || ''
  if (pos <= 3) return positional.slice(0, pos).join(' ')
  const [optionName, optionValue] = Object.entries(parsed.options)[0] || ['effort', '']
  return `${positional.slice(0, 3).join(' ')} ${optionName}:${optionValue || ''}`
}

// The project that will actually be used: the typed first token, or — when
// the field is empty — the doc currently being viewed.
function effectiveProject(input: string, currentProject: string): string {
  return parseMintInput(input).project || currentProject
}

// True when a project is named but won't resolve to a known project. Used to
// flag the field and block submit, so a non-existent project (the `dot-claude`
// bug) can't silently produce a dead agent. Returns false while the project
// list is still loading, or while the typed prefix could still complete to a
// real project (so mid-typing doesn't flash red).
function projectUnresolvable(input: string, projects: string[], currentDoc: string): boolean {
  if (!projects.length) return false
  const project = effectiveProject(input, currentDoc)
  if (!project) return false
  if (projects.includes(project)) return false
  const lower = project.toLowerCase()
  const hasPrefixMatch = projects.some(p => p.toLowerCase().startsWith(lower))
  return !hasPrefixMatch
}

// A mint needs an active checkout on the caller's target machine.
function canSubmitSpawn(input: string, projects: string[], currentDoc: string): boolean {
  const project = effectiveProject(input, currentDoc)
  return !!project && projects.includes(project)
}

const currentConversationShape = atom<{ editor: Editor; id: TLShapeId } | null>('agents current conversation', null)

// --- Optimistic spawn card ---
// Appears immediately when the user submits a spawn; disappears when the real
// agent's own mailbox confirms its launch. Transient per-device
// state — kept in React component state, not shared via Yjs or shape props.
interface OptimisticAgent extends MintOutcome {
  optimisticId: string
  model: string        // alias as sent to spawn (e.g. 'opus48')
  project?: string
  name?: string        // friendly_name the real agent will register with
  effort?: string
  modelOptions?: Record<string, string>
  startedAt: number    // Date.now() at submit
}

type AgentListItem =
  | { type: 'optimistic'; opt: OptimisticAgent }
  | { type: 'agent'; agent: any }

function matchingAgentForOptimistic(opt: OptimisticAgent, agents: any[]): any | undefined {
  return confirmedMintAgent(opt, agents)
}

const FleetAgentsScroller = forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  function FleetAgentsScroller(props, ref) {
    const className = props.className ? `fleet-agents-body ${props.className}` : 'fleet-agents-body'
    return <div {...props} ref={ref} className={className} />
  },
)
const FLEET_AGENTS_VIRTUOSO_COMPONENTS = { Scroller: FleetAgentsScroller }

// agentDisplayLabel imported from ./fleet-utils — single source of truth so the
// panel and the chat target chip can't drift.

function getFleetStyleVars(): CSSProperties {
  return readabilityStyleVars() as CSSProperties
}

function useFleetStyleVars() {
  const [vars, setVars] = useState(getFleetStyleVars)
  useEffect(() => subscribePref(() => setVars(getFleetStyleVars())), [])
  return vars
}

// --- Shape definition ---


const ROW_CLOCK_MS = 10_000

type FleetAgentListItemProps = {
  agent: any
  capability: unknown
  spawnModels: any
  tasks: any[]
  contextPct: number | undefined
  expanded: boolean
  isChild?: boolean
  childCount: number
  childrenFolded: boolean
  knownProjects: readonly string[]
  clock: number
  onCycle: (agentId: string, expanded: boolean, childCount: number, childrenFolded: boolean) => void
  startDrag: (e: React.PointerEvent, pillType: 'agent' | 'label' | 'team', value: string, displayName: string, color: string, onTap?: (ev: PointerEvent) => void) => void
}

// One agent's row, re-rendered only when its agent, its tasks, its expand state
// or the row clock changes, not on every agents update.
const FleetAgentListItem = memo(function FleetAgentListItem({
  agent, capability, spawnModels, tasks, contextPct, expanded, isChild, childCount, childrenFolded, knownProjects, clock, onCycle, startDrag,
}: FleetAgentListItemProps) {
  const editor = useEditor()
  const frame = useFleetInteractionFrame()
  // The clock is a dependency so relative times are formatted afresh on its
  // tick, and the daemon entry so a daemon going down shows at once.
  const row = useMemo(() => toFleetAgentDirectoryRow(agent, { spawnModels }), [agent, capability, spawnModels, clock])
  const taskText = tasks[0]?.title || tasks[0]?.description || ''
  const cycle = useCallback(() => onCycle(agent.id, expanded, childCount, childrenFolded), [onCycle, agent.id, expanded, childCount, childrenFolded])
  const loadAccounts = useCallback(() => fleetEphemeral('agent-accounts', { agent: agent.id }), [agent.id])
  const moveAccount = useCallback((account: string) => fleetDurable('move-account', { agent: agent.id, account }), [agent.id])
  return (
    <FleetAgentDirectoryRow
      row={row}
      taskDesc={taskText}
      taskTitle={taskText}
      tasks={tasks}
      contextPct={contextPct}
      expanded={expanded}
      isChild={isChild}
      childCount={childCount}
      childrenFolded={childrenFolded}
      knownProjects={knownProjects}
      onCycleState={cycle}
      onControlPointerDown={childCount > 0 ? (e) => startDrag(
        e,
        'team',
        agent.id,
        `${agentDisplayLabel(agent)} + team`,
        getFleetAgentNickColor(agent.id),
        cycle,
      ) : undefined}
      onHibernate={() => hibernateSession(agent.id)}
      onLoadAccounts={loadAccounts}
      onMoveAccount={moveAccount}
      onAgentPointerDown={(e, r) => {
        e.stopPropagation()
        startDrag(e, 'agent', r.exactName, r.displayName, r.color, (ev) => {
          void openAgentChat(editor, r.exactName, { x: ev.clientX, y: ev.clientY }, frame)
        })
      }}
      onLabelPointerDown={(e, label) => startDrag(e, 'label', label, label, fleetAgentLabelColor(label))}
    />
  )
}, sameListItemProps)

export class FleetAgentsShapeUtil extends BaseBoxShapeUtil<any> {
  static override type = 'fleet-agents' as const
  static override props = fleetAgentsProps

  getDefaultProps() {
    return { w: DEFAULT_W, h: DEFAULT_H, userId: '', deviceId: '' }
  }

  override canEdit = () => false
  override canResize = () => true
  override onTranslate = (initial: any, current: any) => nudgeFleetPanelTranslate(this.editor, initial, current)
  override onResize = (shape: any, info: any) => nudgeFleetPanelResize(this.editor, shape, info)
  override canSnap = () => true
  override canBind = () => false
  override hideRotateHandle = () => true

  component(shape: any) {
    return <FleetHudRenderGate><FleetAgentsComponent shape={shape} /></FleetHudRenderGate>
  }

  getIndicatorPath() {
    return undefined
  }

  indicator() {
    return null
  }
}

// --- Drag-to-create-pill handler ---

interface DragState {
  pillId: string | null
  pillType: 'agent' | 'label' | 'team'
  value: string
  displayName: string
  color: string
  startX: number
  startY: number
  started: boolean
  onTap?: (e: PointerEvent) => void
}

const DRAG_THRESHOLD = 5
const TOUCH_DRAG_HOLD_MS = 220

export type FleetPillDropData = {
  editor: Editor
  pillId: string
  pillType: 'agent' | 'label' | 'team'
  value: string
  displayName: string
  pagePoint: { x: number; y: number }
}

export function usePillDrag() {
  const editor = useEditor()
  const frame = useFleetInteractionFrame()
  const dragRef = useRef<DragState | null>(null)
  const pendingTouchCleanupRef = useRef<(() => void) | null>(null)
  const heldTouchActionRef = useRef<{ el: HTMLElement; prev: string } | null>(null)
  const directoryTouchCleanupRef = useRef<(() => void) | null>(null)

  const clearDirectoryTouch = useCallback(() => {
    directoryTouchCleanupRef.current?.()
    directoryTouchCleanupRef.current = null
  }, [])

  const restoreHeldTouchAction = useCallback(() => {
    const held = heldTouchActionRef.current
    if (!held) return
    held.el.style.touchAction = held.prev
    heldTouchActionRef.current = null
  }, [])

  const cancelDrag = useCallback(() => {
    clearDirectoryTouch()
    pendingTouchCleanupRef.current?.()
    restoreHeldTouchAction()
    const drag = dragRef.current
    dragRef.current = null
    cancelWMDrop()
    if (drag?.pillId) {
      // Delete (and so record) before clearing ACTIVE, so the record shows the
      // pill went out from under a live drag. Nothing else runs between.
      editor.run(() => {
        deleteFleetPill(editor, drag.pillId as TLShapeId, 'drag-cancel', { surface: 'roster' })
      }, { history: 'ignore' })
      markFleetPillInactive(String(drag.pillId))
    }
  }, [editor, restoreHeldTouchAction, clearDirectoryTouch])

  const claimActiveDrag = useCallback((initialDrag: DragState) => {
    dragRef.current = initialDrag

    // Claim the shared drag coordinator — one global listener pair handles
    // move/up events, eliminating capture-phase registration races.
    return dragCoordinator.claim(
      // onMove
      (ev: PointerEvent) => {
        const drag = dragRef.current
        if (!drag) return

        const dx = ev.clientX - drag.startX
        const dy = ev.clientY - drag.startY

        if (!drag.started) {
          if (Math.abs(dx) < DRAG_THRESHOLD && Math.abs(dy) < DRAG_THRESHOLD) return
          drag.started = true

          const pagePos = fleetPointerEventPagePoint(editor, frame, ev)
          const measureEl = document.createElement('span')
          measureEl.style.cssText = "position:absolute;visibility:hidden;font:500 9px 'SF Mono',Menlo,Consolas,monospace;white-space:nowrap;padding:1px 6px;border:1px solid transparent"
          measureEl.textContent = drag.displayName
          document.body.appendChild(measureEl)
          const pw = measureEl.offsetWidth
          const ph = measureEl.offsetHeight
          document.body.removeChild(measureEl)
          const pillId = createShapeId()
          editor.run(() => {
            editor.createShape({
              id: pillId,
              type: 'fleet-pill' as any,
              x: pagePos.x - pw / 2,
              y: pagePos.y - ph / 2,
              props: transientFleetPillProps({ w: pw, h: ph, pillType: drag.pillType, value: drag.value, displayName: drag.displayName, color: drag.color }),
            })
          }, { history: 'ignore' })
          drag.pillId = pillId as unknown as string
          markFleetPillActive(String(pillId))
          editor.cancel()
          updateWMDrop({
            kind: 'fleet-pill',
            data: { editor, pillId: String(pillId), pillType: drag.pillType, value: drag.value, displayName: drag.displayName, pagePoint: pagePos },
          }, { x: ev.clientX, y: ev.clientY })
          return
        }

        if (drag.pillId) {
          const pagePos = fleetPointerEventPagePoint(editor, frame, ev)
          updateWMDrop({
            kind: 'fleet-pill',
            data: { editor, pillId: drag.pillId, pillType: drag.pillType, value: drag.value, displayName: drag.displayName, pagePoint: pagePos },
          }, { x: ev.clientX, y: ev.clientY })
          const pillShape = editor.getShape(drag.pillId as any) as any
          const pw = pillShape?.props?.w || 70
          const ph = pillShape?.props?.h || 18
          editor.run(() => {
            editor.updateShape({
              id: drag.pillId as any,
              type: 'fleet-pill' as any,
              x: pagePos.x - pw / 2,
              y: pagePos.y - ph / 2,
            })
          }, { history: 'ignore' })
        }
      },
      // onUp
      (ev: PointerEvent) => {
        clearDirectoryTouch()
        restoreHeldTouchAction()
        const drag = dragRef.current
        dragRef.current = null
        if (!drag) return
        if (!drag.started || !drag.pillId) {
          drag.onTap?.(ev)
          return
        }
        markFleetPillInactive(String(drag.pillId))

        const pagePos = fleetPointerEventPagePoint(editor, frame, ev)
        const handled = finishWMDrop({
          kind: 'fleet-pill',
          data: { editor, pillId: drag.pillId, pillType: drag.pillType, value: drag.value, displayName: drag.displayName, pagePoint: pagePos },
        }, { x: ev.clientX, y: ev.clientY })
        if (!handled) {
          dropPillOnTarget(editor, drag.pillId as TLShapeId, drag.value, pagePos, frame)
        }
        editor.run(() => {
          try {
            deleteFleetPill(editor, drag.pillId as TLShapeId, 'drag-drop', { surface: 'roster' })
          } catch {
            // The drop already ran; leftover transient preview cleanup has no
            // owned non-modal surface in this drag coordinator.
          }
        }, { history: 'ignore' })
      },
      cancelDrag,
    )
  }, [cancelDrag, editor, frame, restoreHeldTouchAction, clearDirectoryTouch])

  const startDrag = useCallback((
    e: React.PointerEvent,
    pillType: 'agent' | 'label' | 'team',
    value: string,
    displayName: string,
    color: string,
    onTap?: (e: PointerEvent) => void,
  ) => {
    if (e.button !== 0) return
    if (e.pointerType === 'touch' && e.isPrimary === false) return
    stopEventPropagation(e)
    pendingTouchCleanupRef.current?.()
    const initialDrag: DragState = {
      pillId: null, pillType, value, displayName, color,
      startX: e.clientX, startY: e.clientY, started: false, onTap,
    }

    // Directory rows have an explicit scroll lane. Names and label handles
    // can therefore drag immediately; other pills retain hold-to-drag.
    const directoryTouch = e.pointerType === 'touch'
      && window.matchMedia('(any-pointer: coarse)').matches
      && e.currentTarget instanceof HTMLElement
      && e.currentTarget.closest('.fleet-agents-shape .fleet-agents-body .fleet-agents-row-main, .fleet-chat-shape .fleet-filter-choices .fleet-agents-row-main')
    if (directoryTouch) {
      const cancelClaim = claimActiveDrag(initialDrag)
      directoryTouchCleanupRef.current = watchDirectoryTouchGesture(cancelClaim)
      return
    }

    // On touch inside scrollable directory lists, wait for a brief hold before
    // claiming pointer capture so vertical thumb swipes scroll the list cleanly
    // while a quick tap invokes onTap and a hold-and-move still drags a pill.
    if (e.pointerType === 'touch') {
      const pointerId = e.pointerId
      const targetEl = e.currentTarget instanceof HTMLElement ? e.currentTarget : null
      let holdTimer: ReturnType<typeof window.setTimeout> | null = null
      const cleanupPending = () => {
        if (holdTimer !== null) {
          window.clearTimeout(holdTimer)
          holdTimer = null
        }
        window.removeEventListener('pointermove', onPendingMove, true)
        window.removeEventListener('pointerup', onPendingUp, true)
        window.removeEventListener('pointercancel', onPendingCancel, true)
        if (pendingTouchCleanupRef.current === cleanupPending) {
          pendingTouchCleanupRef.current = null
        }
      }
      const onPendingMove = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return
        const dx = ev.clientX - initialDrag.startX
        const dy = ev.clientY - initialDrag.startY
        if (Math.abs(dx) >= DRAG_THRESHOLD || Math.abs(dy) >= DRAG_THRESHOLD) {
          cleanupPending()
        }
      }
      const onPendingUp = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return
        cleanupPending()
        onTap?.(ev)
      }
      const onPendingCancel = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return
        cleanupPending()
      }
      pendingTouchCleanupRef.current = cleanupPending
      window.addEventListener('pointermove', onPendingMove, true)
      window.addEventListener('pointerup', onPendingUp, true)
      window.addEventListener('pointercancel', onPendingCancel, true)
      holdTimer = window.setTimeout(() => {
        holdTimer = null
        cleanupPending()
        if (targetEl) {
          heldTouchActionRef.current = { el: targetEl, prev: targetEl.style.touchAction }
          targetEl.style.touchAction = 'none'
        }
        claimActiveDrag(initialDrag)
      }, TOUCH_DRAG_HOLD_MS)
      return
    }

    e.preventDefault()
    claimActiveDrag(initialDrag)
  }, [claimActiveDrag])

  return { startDrag }
}


function FleetAgentsInner({ shape }: { shape: any }) {
  const editor = useEditor()
  const { w, h } = shape.props
  const styleVars = useFleetStyleVars()
  const [readabilityProfile, setReadabilityProfile] = useState(getReadabilityProfile)
  useEffect(() => subscribePref(() => setReadabilityProfile(getReadabilityProfile())), [])
  const containerRef = useRef<HTMLDivElement>(null)
  const isSelectedRef = useRef(false)
  isSelectedRef.current = useValue('isSelected', () => editor.getSelectedShapeIds().includes(shape.id), [editor, shape.id])

  // Capture-phase pointerdown: fires before tldraw's tl-container listener
  // can intercept. Marks non-drag clicks as handled so tldraw skips
  // setPointerCapture (which would steal the event from shape content).
  useEffect(() => {
    const el = containerRef.current
    if (!el) return

    function onPointerDown(e: PointerEvent) {
      const target = e.target as HTMLElement
      if (!el!.contains(target)) return
      // If shape is selected for drag/resize, let tldraw handle everything
      if (isSelectedRef.current) return
      // Let pill-drag elements handle their own events (they call stopEventPropagation)
      const isDraggable = target.closest('.fleet-agents-pill, .fleet-agents-label-chip')
      if (isDraggable) return
      // Mark handled on BOTH this editor and the main editor — each editor
      // tracks handled events independently, and the main editor's capture
      // listener fires before the overlay editor's (higher in DOM tree).
      editor.markEventAsHandled(e)
    }

    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [editor])

  const frameId = shape.parentId as string | undefined
  const docCtx = useContext(ProjectContext)
  const currentDoc = docCtx?.projectName || ''
  const agents = useFleetAgents(frameId)
  const chatAgents = useFleetChatAgents(frameId)
  const agentTotals = useFleetAgentTotals(frameId)
  const tasks = useFleetTasks(frameId)
  const { startDrag } = usePillDrag()
  const [expandedId, setExpandedId] = useState<string | null>(null)

  // Optimistic spawn cards — transient per-device state, not shared.
  const [optimisticAgents, setOptimisticAgents] = useState<OptimisticAgent[]>([])
  const [spawnNotice, setSpawnNotice] = useState('')
  const pendingMints = JSON.stringify(optimisticAgents
    .filter(opt => opt.status === 'spawning' && opt.mailboxId)
    .map(opt => [opt.optimisticId, opt.mailboxId]))
  useEffect(() => {
    const pending: [string, string][] = JSON.parse(pendingMints)
    if (!pending.length) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      await Promise.all(pending.map(async ([optimisticId, mailboxId]) => {
        try {
          const result = mintOutcome(await getSpawnMailbox(mailboxId))
          if (cancelled || result.status === 'spawning') return
          if (result.status === 'error') setSpawnError(result.errorMessage || 'Mint failed before the agent joined.')
          setOptimisticAgents(rows => rows.map(row => row.optimisticId === optimisticId ? { ...row, ...result } : row))
        } catch (error: any) {
          if (cancelled) return
          setOptimisticAgents(rows => rows.map(row => row.optimisticId === optimisticId
            ? { ...row, errorMessage: `Awaiting launch confirmation: ${error?.message || error}` } : row))
        }
      }))
      if (!cancelled) timer = setTimeout(poll, 2000)
    }
    void poll()
    return () => { cancelled = true; clearTimeout(timer) }
  }, [pendingMints])

  const requestMint = useCallback((opt: OptimisticAgent) => {
    spawnAgent(opt.model || undefined, opt.project, opt.name, opt.modelOptions || {})
      .then((result: any) => {
        const outcome = mintOutcome(result)
        if (outcome.status === 'error') setSpawnError(outcome.errorMessage || 'Mint failed before the agent joined.')
        setOptimisticAgents(rows => rows.map(row => row.optimisticId === opt.optimisticId
          ? { ...row, ...outcome } : row))
      })
      .catch((error: any) => {
        const message = String(error?.message || error || 'Mint failed')
        setSpawnError(message)
        setOptimisticAgents(rows => rows.map(row => row.optimisticId === opt.optimisticId
          ? { ...row, status: 'error', errorMessage: message } : row))
      })
  }, [])

  // Reconcile: drop an optimistic card when a matching real agent arrives.
  // Runs on every agents update and when optimistic rows change. Only writes
  // state when at least one row reconciles, so the effect settles after one pass.
  useEffect(() => {
    if (optimisticAgents.length === 0) return
    let notice = ''
    let changed = false
    const remaining = optimisticAgents.filter(opt => {
      const matchingNewAgent = matchingAgentForOptimistic(opt, agents)
      if (matchingNewAgent) {
        if (opt.name && matchingNewAgent.friendly_name && matchingNewAgent.friendly_name !== opt.name) {
          notice = `"${opt.name}" was taken; minted "${matchingNewAgent.friendly_name}"`
        }
        changed = true
        return false
      }
      return true
    })
    if (!changed) return
    setOptimisticAgents(remaining)
    if (notice) setSpawnNotice(notice)
  }, [agents, optimisticAgents])

  // The table's own state: the sorted column and its direction, and whether it
  // lists everyone or only the awake. Set by clicking a header or the footer's
  // filter, nowhere else.
  const [view, setView] = useState<AgentPanelView>(() => normalizeAgentsView(getPref('fleet-agents-view')))
  useEffect(() => subscribePref(() => setView(normalizeAgentsView(getPref('fleet-agents-view')))), [])
  const updateView = (next: AgentPanelView) => { setView(next); setPref('fleet-agents-view', next) }
  const sortBy = (sort: AgentPanelSort) => updateView(clickColumn(view, sort))
  // Every awake agent, held at once: the first live page of the roster does
  // not reach everyone awake in a large fleet, and an awake agent missing from
  // the panel is the one being looked for.
  useEffect(() => {
    if (frameId?.startsWith('shape:')) return
    loadAwakeFleetAgents().catch((error: Error) => console.warn('[fleet] awake agents unavailable:', error.message))
  }, [frameId])

  // Show-dead toggle (tail-11): hiding the dead is a panel option, default
  // off, not the query. On, the panel merges a dead snapshot — the 200 most
  // recently seen dead rows — under the live SSE list, which stays the
  // authority: a reanimated agent renders from the live row, never twice.
  // Snapshot, not subscription: death is terminal, so nothing on this list
  // changes except by reanimate-then-retoggle.
  const [showDead, setShowDead] = useState(false)
  const { id: userId } = useFleetIdentity()
  const [panelFilter, setPanelFilter] = useState<AgentPanelFilter>({ ...EMPTY_AGENT_PANEL_FILTER })
  const [filterOpen, setFilterOpen] = useState(false)
  const [filterField, setFilterField] = useState<AgentFilterField>('name')
  const [filterQuery, setFilterQuery] = useState('')
  const filteredRoster = useAgentPanelFilter(panelFilter, userId || '', showDead, filterOpen, !!frameId?.startsWith('shape:'))
  const filterSummary = agentPanelFilterSummary(panelFilter)
  const [deadAgents, setDeadAgents] = useState<any[]>([])
  useEffect(() => {
    if (!showDead) {
      setDeadAgents([])
      return
    }
    let cancelled = false
    fetch(`${getFleetHttpBase()}/api/fleet-table?filter=${encodeURIComponent('dead')}&limit=200`)
      .then((res) => res.json())
      .then((data: any) => {
        if (cancelled) return
        setDeadAgents(Array.isArray(data?.agents) ? data.agents.map(fleetTableDeadRowToAgent) : [])
      })
      .catch(() => {
        if (cancelled) return
        setDeadAgents([])
      })
    return () => { cancelled = true }
  }, [showDead])
  const listedAgents = useMemo(() => {
    if (filteredRoster.active) {
      const heldById = new Map(agents.map((agent: any) => [agent.id, agent]))
      return filteredRoster.rows.map(row => heldById.get(row.id) || fleetTableDeadRowToAgent(row))
    }
    if (!showDead || deadAgents.length === 0) return agents
    const liveIds = new Set(agents.map((a: any) => a.id))
    return [...agents, ...deadAgents.filter((a: any) => a && !liveIds.has(a.id))]
  }, [agents, showDead, deadAgents, filteredRoster.active, filteredRoster.rows])
  const directoryContext = useMemo(() => projectFleetAgentDirectoryContext(listedAgents, showDead, { tasks }), [listedAgents, showDead, tasks])
  useEffect(() => {
    if (!frameId?.startsWith('shape:')) ensureFleetAgentsHeld(directoryContext.missingParentIds)
  }, [directoryContext, frameId])

  // Spawn input — always visible, fetches projects for autocomplete.
  // Starts empty/ghosted; the ghost shows the currently viewed project.
  const [spawnDoc, setSpawnDoc] = useState('')
  useEffect(() => {
    const rememberChat = (event: Event) => {
      const target = event.target instanceof Element ? event.target : null
      const chat = target?.closest('.fleet-chat-shape')?.closest('[data-shape-id]')
      if (chat) currentConversationShape.set({ editor, id: chat.getAttribute('data-shape-id') as TLShapeId })
    }
    document.addEventListener('pointerdown', rememberChat, true)
    document.addEventListener('focusin', rememberChat, true)
    return () => {
      document.removeEventListener('pointerdown', rememberChat, true)
      document.removeEventListener('focusin', rememberChat, true)
    }
  }, [editor])
  const conversationFilter = useValue('agents-current-conversation', () => {
    const current = currentConversationShape.get()
    const chat: any = current?.editor === editor && editor.getShape(current.id)
    return JSON.stringify(chat?.props?.filter || [])
  }, [editor])
  const conversationKey = useMemo(() => (
    [...new Set(
      (JSON.parse(conversationFilter) as string[][][]).flat()
        .filter(([role]) => role === 'to' || role === 'from')
        .flatMap(([, value]) => resolveFleetAgentLabelIds(value))
        .filter(id => id !== userId),
    )].sort().join('\0')
  ), [conversationFilter, chatAgents, userId])
  const conversation = useMemo(() => new Set<string>(
    conversationKey ? conversationKey.split('\0') : [],
  ), [conversationKey])
  // The agents in the conversation being viewed are held, so a reply's sender
  // is in the table even when it is past the roster's first page.
  useEffect(() => {
    if (frameId?.startsWith('shape:') || conversation.size === 0) return
    ensureFleetAgentsHeld([...conversation])
  }, [conversation, frameId])
  // Live project list — re-fetches on the server's `projects-updated` event so a
  // newly-created project shows up here without a manual reload.
  const allProjectChoices = useFleetProjectChoices()
  const { projects: projectChoices, loading: mintProjectsFetching, error: mintProjectsError, refresh: refreshMintProjects } = useFleetMintProjects(userId)
  // Waiting only when there is nothing to choose from yet: a background
  // refetch keeps the list it has and leaves Mint usable.
  const mintProjectsLoading = mintProjectsFetching && !projectChoices.length
  const rawProjectList = useMemo(() => projectChoices.map(project => project.name), [projectChoices])
  const projectParents = useMemo(() => Object.fromEntries(projectChoices.map(project => [project.name, project.pickerParent])), [projectChoices])
  const bookCollections = useFleetBookCollections()
  const projectList = useMemo(
    () => bookPickerRows(rawProjectList, projectParents, bookCollections).map(row => row.project),
    [rawProjectList, projectParents, bookCollections],
  )
  const projectContextKey = useMemo(() => allProjectChoices.map(project => project.name).join('\0'), [allProjectChoices])
  const projectContextNames = useMemo(() => projectContextKey ? projectContextKey.split('\0') : [], [projectContextKey])
  const defaultMintProject = projectList.includes(currentDoc) ? currentDoc : ''
  const parsedSpawn = useMemo(() => parseMintInput(spawnDoc), [spawnDoc])
  const spawnAvailabilityProject = parsedSpawn.project || currentDoc
  const spawnModelInfo = useAvailableSpawnModels(userId, { project: spawnAvailabilityProject })
  const orderKeyCacheRef = useRef<{
    knownProjects: readonly string[]
    spawnModels: typeof spawnModelInfo.models
    byAgent: WeakMap<object, { project: string; name: string; model: string; modelCatalog: ReturnType<typeof fleetAgentModelCatalogOrder> }>
  }>({ knownProjects: [], spawnModels: [], byAgent: new WeakMap() })
  const orderKeys = useMemo(() => {
    if (orderKeyCacheRef.current.knownProjects !== projectContextNames || orderKeyCacheRef.current.spawnModels !== spawnModelInfo.models) {
      orderKeyCacheRef.current = { knownProjects: projectContextNames, spawnModels: spawnModelInfo.models, byAgent: new WeakMap() }
    }
    const cache = orderKeyCacheRef.current.byAgent
    const projects = new Map<string, string>()
    const names = new Map<string, string>()
    const models = new Map<string, string>()
    const modelCatalog = new Map<string, ReturnType<typeof fleetAgentModelCatalogOrder>>()
    for (const agent of listedAgents) {
      let entry = cache.get(agent)
      if (!entry) {
        entry = {
          project: fleetAgentProject(agent, projectContextNames),
          name: agentDisplayLabel(agent),
          model: fleetAgentModelLabel(agent, { spawnModels: spawnModelInfo.models }),
          modelCatalog: fleetAgentModelCatalogOrder(agent, { spawnModels: spawnModelInfo.models }),
        }
        cache.set(agent, entry)
      }
      projects.set(agent.id, entry.project)
      names.set(agent.id, entry.name)
      models.set(agent.id, entry.model)
      modelCatalog.set(agent.id, entry.modelCatalog)
    }
    return { projects, names, models, modelCatalog }
  }, [listedAgents, projectContextNames, spawnModelInfo.models])
  const agentHover = useFleetAgentHoverActions()
  useEffect(() => {
    agentHover.setSpawnModels(spawnModelInfo.models)
  }, [agentHover, spawnModelInfo.models])
  const spawnModels = spawnModelInfo.aliases
  const defaultSpawnModel = spawnModelInfo.defaultAlias
  const [catName] = useState(() => CAT_NAMES[Math.floor(Math.random() * CAT_NAMES.length)])
  const spawnInputRef = useRef<HTMLInputElement>(null)
  const [spawnFocused, setSpawnFocused] = useState(false)
  const [dropdownIdx, setDropdownIdx] = useState(-1) // -1 = nothing highlighted
  const [dropdownDismissed, setDropdownDismissed] = useState(false)
  const selectedModelOptions = useMemo(
    () => spawnModelInfo.models.find(model => model.alias === (parsedSpawn.model || defaultSpawnModel))?.options || {},
    [spawnModelInfo.models, parsedSpawn.model, defaultSpawnModel],
  )
  const activeOptionSpecs = useMemo(
    () => activeSpawnOptions(selectedModelOptions, parsedSpawn.options || {}),
    [selectedModelOptions, parsedSpawn.options],
  )
  const { pos: segPos, candidates: rawCandidates } = useMemo(
    () => getSegmentCandidates(spawnDoc, projectList, spawnModels, activeOptionSpecs),
    [spawnDoc, projectList, spawnModels, activeOptionSpecs],
  )
  // Grouped by the BOOK, not by the directory that happens to enclose each
  // item's checkout: the book leads the list and its items follow in manifest
  // order. Outside the book the directory rule still applies.
  const projectCandidateRows = useMemo(
    () => bookPickerRows(projectList, projectParents, bookCollections, project => rawCandidates.includes(project)),
    [projectList, projectParents, bookCollections, rawCandidates],
  )
  const segCandidates = segPos === 1 ? projectCandidateRows.filter(row => rawCandidates.includes(row.project)).map(row => row.project) : rawCandidates
  const projectInvalid = useMemo(
    () => projectUnresolvable(spawnDoc, projectList, currentDoc),
    [spawnDoc, projectList, currentDoc],
  )
  // spawnError holds a real spawn FAILURE (set in submitSpawn's catch), shown
  // briefly in the tooltip. Name-collision pre-checking is intentionally not
  // done here — friendly-name uniqueness is a separate concern handled server-side.
  const [spawnError, setSpawnError] = useState('')
  const spawnValidationError = projectInvalid
    ? `Project '${effectiveProject(spawnDoc, currentDoc)}' is unavailable on the mint machine`
    : ''
  const spawnInvalid = projectInvalid || !!spawnError || mintProjectsLoading || !!mintProjectsError || !projectList.length
  const spawnTooltip = spawnError || mintProjectsError || spawnValidationError || (mintProjectsLoading ? 'Loading mint projects' : !projectList.length ? 'No active projects bound on the mint machine' : 'Mint agent')
  const submitSpawn = useCallback(() => {
    if (!canSubmitSpawn(spawnDoc, projectList, currentDoc)) {
      setSpawnError(`Project '${effectiveProject(spawnDoc, currentDoc)}' is unavailable on the mint machine`)
      spawnInputRef.current?.focus()
      return
    }
    const { project, name, model, options } = parsedSpawn
    setSpawnError('')
    setSpawnNotice('')
    setDropdownDismissed(true)

    // Add optimistic card immediately — the real agent will reconcile it away.
    const optimisticId = `opt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    const effectiveModel = model || defaultSpawnModel
    const optimistic: OptimisticAgent = {
      optimisticId,
      model: effectiveModel,
      project: project || currentDoc || undefined,
      name: name || undefined,
      effort: options.effort || undefined,
      modelOptions: options,
      startedAt: Date.now(),
      status: 'spawning',
    }
    setOptimisticAgents(prev => [...prev, optimistic])

    requestMint(optimistic)
  }, [spawnDoc, projectList, currentDoc, parsedSpawn, defaultSpawnModel, requestMint])
  const dropdownOpen = spawnFocused && !dropdownDismissed && segCandidates.length > 0
  const spawnDefaults = useMemo<[string, string, string]>(() => [
    defaultMintProject || projectList[0] || '',
    catName,
    defaultSpawnModel,
  ], [defaultMintProject, projectList, catName, defaultSpawnModel])
  const chooseSpawnField = useCallback((pos: number) => {
    setSpawnDoc(current => moveToSpawnSegment(current, pos, spawnDefaults))
    setDropdownIdx(-1)
    setDropdownDismissed(false)
    requestAnimationFrame(() => spawnInputRef.current?.focus())
  }, [spawnDefaults])
  const acceptCandidate = useCallback((candidate: string) => {
    setSpawnDoc(applyMintCandidate(spawnDoc, candidate))
    setDropdownIdx(-1)
    setDropdownDismissed(true)
    spawnInputRef.current?.focus()
  }, [spawnDoc])

  // Build task lookup: agent id → active task
  const activeTasks = useMemo(() => {
    return tasks.filter((t: any) => t.status === 'pending' || t.status === 'in_progress')
  }, [tasks])

  const getTasksForAgent = useCallback((agentId: string): any[] => {
    const shortId = agentId.replace(/-.*$/, '')
    const matches = activeTasks.filter((t: any) => {
      const assignee = t.agent || t.assignee || ''
      if (assignee === agentId) return true
      return assignee.replace(/-.*$/, '') === shortId
    })
    // Prefer non-synthetic tasks, but include all
    return matches.length > 0 ? matches : []
  }, [activeTasks])

  // Per-agent state for the "Active" sort: the agent's current *displayed* time
  // bucket ("now"/"1m"/"2m"/…) and WHEN it entered it. The Active sort is a stable
  // sort keyed on that displayed bucket — agents in the same bucket keep their
  // order (no reshuffling while everyone reads "now"), and an agent only moves
  // when its displayed value actually ticks over, jumping to the TOP of the new
  // bucket.
  const bandStateRef = useRef<Map<string, { band: string; enteredAt: number }>>(new Map())
  // Each agent's sortable copy, kept while its row object and bucket are the same.
  const sortableRef = useRef<WeakMap<object, any>>(new WeakMap())

  const contextPercent = useFleetContext(null, frameId)

  const sortedAgents = useMemo(() => {
    const now = Date.now()
    const liveIds = new Set<string>()
    const list: any[] = []
    for (const a of directoryContext.agents) {
      if (view.scope === 'awake' && fleetAgentCategory(a) !== 'awake') continue
      // The same time the Active column shows (toFleetAgentDirectoryRow).
      const raw = a.last_active || a.last_seen || a.registered_at
      const parsed = raw ? new Date(raw).getTime() : 0
      const ts = Number.isFinite(parsed) ? parsed : 0
      // The band IS the displayed time bucket — same value the row shows.
      const band = formatFleetAgentRelativeTime(ts)
      liveIds.add(a.id)
      const prev = bandStateRef.current.get(a.id)
      if (!prev) {
        bandStateRef.current.set(a.id, { band, enteredAt: ts })
      } else if (prev.band !== band) {
        bandStateRef.current.set(a.id, { band, enteredAt: band === 'now' ? Math.max(now, ts) : ts })
      }
      const enteredAt = bandStateRef.current.get(a.id)!.enteredAt
      list.push(sortableAgent(sortableRef.current, a, ts, band, enteredAt))
    }
    // Drop state for agents that have left the list so the map doesn't grow.
    for (const id of bandStateRef.current.keys()) if (!liveIds.has(id)) bandStateRef.current.delete(id)
    const taskOf = (agent: any) => {
      const task = getTasksForAgent(agent.id)[0]
      if (!task) return null
      return { rank: fleetAgentCategory(agent) === 'awake' ? 0 : 1, text: String(task.title || task.description || '') }
    }
    return orderFleetAgentDirectory(list, view, {
      name: agent => orderKeys.names.get(agent.id) || '',
      model: agent => orderKeys.models.get(agent.id) || '',
      modelCatalog: agent => orderKeys.modelCatalog.get(agent.id) || null,
      ctx: agent => contextPercent.get(agent.id),
      task: taskOf,
      project: agent => orderKeys.projects.get(agent.id) || '',
    }, { tasks })
  }, [directoryContext, view, orderKeys, tasks, contextPercent, getTasksForAgent])

  // Playback has its own fixed roster; live panels use server-provided totals
  // that remain stable as virtualized pages materialize.
  const playbackCounts = useMemo(() => ({
    awake: sortedAgents.filter(a => fleetAgentCategory(a) === 'awake').length,
  }), [sortedAgents])
  const awakeCount = frameId?.startsWith('shape:') ? playbackCounts.awake : agentTotals.awake

  const [childFoldOverrides, setChildFoldOverrides] = useState<Record<string, boolean>>({})
  const childFolding = useMemo(
    () => projectFleetAgentDirectoryFolding(sortedAgents, childFoldOverrides, { tasks }),
    [sortedAgents, childFoldOverrides, tasks],
  )

  // Rows are memoized (FleetAgentListItem), so they no longer re-render on every
  // agents update; their relative times ("now", "3m", "activity unavailable:45s")
  // advance on this clock instead.
  const [rowClock, setRowClock] = useState(() => Date.now())
  useEffect(() => {
    const id = window.setInterval(() => setRowClock(Date.now()), ROW_CLOCK_MS)
    return () => window.clearInterval(id)
  }, [])

  // One stable handler for every row's expand/fold control; each row passes its
  // own state.
  const cycleAgentState = useCallback((agentId: string, expanded: boolean, childCount: number, childrenFolded: boolean) => {
    if (expanded) {
      if (childCount > 0) {
        setChildFoldOverrides(current => ({ ...current, [agentId]: true }))
      }
      setExpandedId(null)
      return
    }
    if (childCount > 0 && childrenFolded) {
      setChildFoldOverrides(current => ({ ...current, [agentId]: false }))
      setExpandedId(null)
      return
    }
    if (childCount > 0) {
      setChildFoldOverrides(current => ({ ...current, [agentId]: false }))
    }
    setExpandedId(agentId)
  }, [])
  const rowItems = useMemo<AgentListItem[]>(() => {
    const unfoldedAgentIds = new Set<string>()
    const unfoldingItems = (filteredRoster.active ? [] : optimisticAgents).map((opt): AgentListItem => {
      if (opt.agentId && opt.status !== 'unconfirmed') unfoldedAgentIds.add(opt.agentId)
      const agent = matchingAgentForOptimistic(opt, agents)
      if (!agent) return { type: 'optimistic', opt }
      unfoldedAgentIds.add(agent.id)
      return { type: 'agent', agent }
    })
    return [
      ...unfoldingItems,
      ...childFolding.visibleAgents
        .filter(agent => !unfoldedAgentIds.has(agent.id))
        .map((agent): AgentListItem => ({ type: 'agent', agent })),
    ]
  }, [optimisticAgents, agents, childFolding, filteredRoster.active])

  const lastPagedRowCountRef = useRef(-1)
  useEffect(() => {
    lastPagedRowCountRef.current = -1
  }, [view, showDead])

  // Clean up any permanent pill shapes that were children of this panel (legacy)
  const cleanedRef = useRef(false)
  if (!cleanedRef.current) {
    cleanedRef.current = true
    const orphanPills = editor.getCurrentPageShapes()
      .filter((s: any) => s.type === 'fleet-pill' && s.parentId === shape.id)
    for (const orphan of orphanPills) {
      deleteFleetPill(editor, orphan.id, 'legacy-orphan', { surface: 'roster' })
    }
  }

  return (
    <HTMLContainer
      style={{
        width: w,
        height: h,
        pointerEvents: 'all',
        overflow: 'hidden',
      }}
    >
      <div
        ref={containerRef}
        className={`fleet-shape fleet-agents-shape${readabilityProfile.faint ? ' fleet-faint' : ''}`}
        style={{
          ...styleVars,
          width: '100%',
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          borderRadius: 0,
          fontSize: 'calc(var(--fleet-base-font, 11px) * 0.818182)',
          overflow: 'hidden',
          fontFamily: "'SF Mono', 'Menlo', 'Consolas', monospace",
          position: 'relative',
        }}
      >
        <FleetPanelButtonGroup editor={editor} shape={shape} />

        <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
        {/* Column headers select the order; Model also cycles through catalog order. */}
        <div
          className="fleet-agents-header"
          onPointerDown={(e) => stopEventPropagation(e)}
        >
          <span className="fleet-agents-unread-dot" />
          <span className="fleet-agents-row-controls" />
          {SORT_COLUMNS.map(([sort, className, label]) => (
            <Fragment key={sort}>
            {sort === 'active' && <span className="fleet-directory-scroll-blank" aria-hidden="true" />}
            <button
              key={sort}
              type="button"
              className={`${className} fleet-agents-sort-header${view.sort === sort ? ' is-sorted' : ''}`}
              aria-sort={view.sort === sort ? (view.asc ? 'ascending' : 'descending') : 'none'}
              title={(view.sort === sort ? `Sorted by ${agentPanelSortDescription(view)}. ` : '')
                + `Click to sort by ${agentPanelSortDescription(clickColumn(view, sort))}.`
                + (filteredRoster.hasMore ? ' Sorts loaded matches; more agents remain to search.' : '')}
              aria-label={view.sort === sort ? `Sorted by ${agentPanelSortDescription(view)}` : `Sort by ${label}`}
              onClick={(e) => { e.stopPropagation(); sortBy(sort) }}
            >{label}{view.sort === sort ? (view.asc ? ' ▴' : ' ▾') : ''}</button>
            </Fragment>
          ))}
        </div>
        <div className="fleet-agents-sort-description" aria-live="polite">
          Sort: {agentPanelSortDescription(view)}{filteredRoster.hasMore ? ' · loaded matches' : ''}
        </div>

        {/* Agent rows — scrollable flat list */}
        {rowItems.length === 0 ? (
          <div className="fleet-agents-body">
            <div className="fleet-agents-empty">{filteredRoster.error || (filteredRoster.loading ? 'Searching agents…' : filteredRoster.hasMore ? 'More agents to search' : filteredRoster.active ? 'No agents match' : 'No agents')}</div>
          </div>
        ) : (
          <Virtuoso
            data={rowItems}
            components={FLEET_AGENTS_VIRTUOSO_COMPONENTS}
            style={{ flex: 1, minHeight: 0 }}
            overscan={240}
            endReached={() => {
              if (filteredRoster.active) return
              if (!shouldPageMoreAgentRows(rowItems, lastPagedRowCountRef.current)) return
              lastPagedRowCountRef.current = rowItems.length
              void loadNextAgentsPage()
            }}
            itemContent={(_, item) => (
              item.type === 'optimistic' ? (
                <OptimisticAgentRow
                  opt={item.opt}
                  onStartDrag={startDrag}
                  onDismiss={() => {
                    setOptimisticAgents(prev => prev.filter(o => o.optimisticId !== item.opt.optimisticId))
                  }}
                  onRetry={() => {
                    const retry: OptimisticAgent = { ...item.opt, status: 'spawning', agentId: undefined, mailboxId: undefined, assignedName: undefined, errorMessage: undefined }
                    setOptimisticAgents(prev => prev.map(o =>
                      o.optimisticId === item.opt.optimisticId ? retry : o
                    ))
                    requestMint(retry)
                  }}
                />
              ) : (
                <FleetAgentListItem
                  agent={item.agent}
                  capability={daemonCapabilityFor(item.agent)}
                  spawnModels={spawnModelInfo.models}
                  tasks={getTasksForAgent(item.agent.id)}
                  contextPct={contextPercent.get(item.agent.id)}
                  expanded={expandedId === item.agent.id}
                  isChild={childFolding.parentByChildId.has(item.agent.id)}
                  childCount={childFolding.childCounts.get(item.agent.id) || 0}
                  childrenFolded={childFolding.foldedParentIds.has(item.agent.id)}
                  knownProjects={projectContextNames}
                  clock={rowClock}
                  onCycle={cycleAgentState}
                  startDrag={startDrag}
                />
              )
            )}
          />
        )}

        {filteredRoster.active && filteredRoster.hasMore && <button type="button" className="fleet-agents-scope-btn"
          onPointerDown={stopEventPropagation} disabled={filteredRoster.loading} onClick={filteredRoster.loadMore}
          title="Search the next candidates; column headers sort the matches loaded so far">
          {filteredRoster.loading ? 'Searching agents…' : 'Search more agents'}
        </button>}

        {/* Footer: which agents the table lists. A tap on "awake" lists only
            the awake and a drag still drops the awake pill onto a chat. */}
        <div className="fleet-agents-footer">
          <span className="fleet-agents-scope" role="group" aria-label="Show agents" onPointerDown={stopEventPropagation}>
            <button
              type="button"
              className={'fleet-agents-scope-btn' + (view.scope === 'awake' ? ' is-active' : '')}
              aria-pressed={view.scope === 'awake'}
              title="Show only awake agents (drag onto a chat to address them)"
              style={{ touchAction: 'none' }}
              onPointerDown={(e) => { e.stopPropagation(); startDrag(e, 'label', 'awake', 'awake', fleetAgentLabelColor('awake'), () => updateView({ ...view, scope: view.scope === 'awake' ? 'all' : 'awake' })) }}
            >{awakeCount} awake</button>
            <button
              type="button"
              className={'fleet-agents-scope-btn' + (view.scope === 'all' ? ' is-active' : '')}
              aria-pressed={view.scope === 'all'}
              title="Show all agents"
              onClick={() => updateView({ ...view, scope: 'all' })}
            >all</button>
            {!frameId?.startsWith('shape:') && (
              <button
                type="button"
                className={'fleet-agents-scope-btn' + (showDead ? ' is-active' : '')}
                aria-pressed={showDead}
                title="Also list the 200 most recently seen dead agents"
                onClick={() => setShowDead(on => !on)}
              >dead</button>
            )}
          </span>
          <span className={'fleet-agents-spawn-btns' + (spawnFocused || filterOpen ? ' is-open' : '')} onPointerDown={stopEventPropagation}>
            {filterOpen && <AgentPanelFilterPicker filter={panelFilter} field={filterField} query={filterQuery}
              options={filteredRoster.options} loading={filteredRoster.loading} error={filteredRoster.error}
              onField={field => { setFilterField(field); setFilterQuery(''); spawnInputRef.current?.focus() }}
              onChange={setPanelFilter} onClose={() => { setFilterOpen(false); spawnInputRef.current?.blur() }} />}
            {spawnFocused && !filterOpen && (
              <div className="fleet-agents-mint-picker" onPointerDown={stopEventPropagation}>
                <div className="fleet-agents-mint-fields" aria-label="mint agent fields">
                  {SEG_LABELS.slice(0, Object.keys(activeOptionSpecs).length ? 4 : 3).map((label, index) => (
                    <button
                      key={label}
                      type="button"
                      className={'fleet-agents-mint-field' + (segPos === index + 1 ? ' is-active' : '')}
                      onMouseDown={(e) => { e.preventDefault(); chooseSpawnField(index + 1) }}
                    >{label}</button>
                  ))}
                  <button type="button" className="fleet-agents-mint-field" disabled={spawnInvalid} title={spawnTooltip}
                    onMouseDown={e => e.preventDefault()} onClick={submitSpawn}>Mint agent ↵</button>
                </div>
                <div className="fleet-agents-mint-choices" aria-label={`${SEG_LABELS[segPos - 1] || 'field'} choices`}>
                  {segPos === 1 && (mintProjectsLoading || mintProjectsError) ? (
                    <span className="fleet-agents-mint-empty">{mintProjectsError || 'Loading mint projects…'}</span>
                  ) : spawnModelInfo.loading && segPos === 3 ? (
                    <span className="fleet-agents-mint-empty">asking daemon…</span>
                  ) : spawnModelInfo.error && segPos === 3 ? (
                    <span className="fleet-agents-mint-empty">models unavailable</span>
                  ) : segCandidates.length ? (segPos === 1 ? projectCandidateRows : segCandidates.map(project => ({ project, depth: 0 }))).map(({ project: candidate, depth }) => (
                    <button
                      key={candidate}
                      type="button"
                      className={'fleet-agents-mint-choice' + (segCandidates[dropdownIdx] === candidate ? ' is-active' : '')}
                      style={segPos === 1 ? { marginLeft: depth * 14, flexBasis: `calc(100% - ${depth * 14}px)` } : undefined}
                      disabled={!rawCandidates.includes(candidate)}
                      onMouseEnter={() => setDropdownIdx(segCandidates.indexOf(candidate))}
                      onMouseDown={(e) => { e.preventDefault(); acceptCandidate(candidate) }}
                    >{candidate}</button>
                  )) : (
                    <span className="fleet-agents-mint-empty">type to narrow</span>
                  )}
                </div>
              </div>
            )}
            <span className="fleet-agents-spawn-input-wrap">
              <input
                ref={spawnInputRef}
                className={'fleet-agents-spawn-search' + (!filterOpen && spawnInvalid ? ' is-invalid' : '')}
                value={filterOpen ? filterQuery : spawnDoc}
                title={filterOpen ? 'Type to narrow filter values' : spawnTooltip}
                aria-label={filterOpen ? `Find ${filterField} filter values` : 'Mint agent'}
                aria-invalid={(!filterOpen && spawnInvalid) || undefined}
                aria-describedby={!filterOpen && spawnInvalid ? 'fleet-agents-spawn-error' : undefined}
                autoCapitalize="off"
                autoComplete="off"
                autoCorrect="off"
                name="tlda-fleet-agent-spawn-target"
                spellCheck={false}
                onFocus={() => { if (!filterOpen) { setSpawnFocused(true); void refreshMintProjects() } }}
                onBlur={(e) => {
                  if (e.currentTarget.closest('.fleet-agents-spawn-btns')?.contains(e.relatedTarget as Node | null)) return
                  setSpawnFocused(false)
                  setFilterOpen(false)
                  setDropdownIdx(-1)
                }}
                onChange={(e) => { if (filterOpen) { setFilterQuery(e.target.value); return }; setSpawnDoc(e.target.value); setSpawnError(''); setSpawnNotice(''); setDropdownIdx(-1); setDropdownDismissed(false) }}
                onKeyDown={(e) => {
                  e.stopPropagation()
                  if (filterOpen) {
                    if (e.key === 'Escape') { setFilterOpen(false); spawnInputRef.current?.blur() }
                    if (e.key === 'Enter' && ['name', 'model', 'project'].includes(filterField)) {
                      e.preventDefault()
                      const pool = filterField === 'name' ? filteredRoster.options.names : filterField === 'model' ? filteredRoster.options.models : filteredRoster.options.projects
                      const value = pool.find(value => value.toLowerCase() === filterQuery.toLowerCase()) || pool.find(value => value.toLowerCase().includes(filterQuery.toLowerCase()))
                      if (value) setPanelFilter(current => ({ ...current, [filterField]: value }))
                    }
                    return
                  }
                  if (e.key === 'ArrowDown') {
                    e.preventDefault()
                    setDropdownDismissed(false)
                    if (segCandidates.length) setDropdownIdx(i => Math.min(i + 1, segCandidates.length - 1))
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault()
                    setDropdownIdx(i => Math.max(i - 1, -1))
                  } else if (e.key === 'Escape') {
                    e.preventDefault()
                    setDropdownDismissed(true)
                    setDropdownIdx(-1)
                    setSpawnFocused(false)
                    spawnInputRef.current?.blur()
                  } else if (e.key === 'Tab') {
                    if (dropdownOpen && dropdownIdx >= 0) {
                      e.preventDefault()
                      acceptCandidate(segCandidates[dropdownIdx])
                    } else {
                      // Staged: complete one token per Tab.
                      const seg = getStagedTabCompletion(spawnDoc, projectList, catName, defaultMintProject, spawnModels, defaultSpawnModel, activeOptionSpecs)
                      if (seg) { e.preventDefault(); setSpawnDoc(spawnDoc + seg); setDropdownDismissed(true) }
                    }
                  } else if (e.key === 'Enter') {
                    e.preventDefault()
                    if (dropdownOpen && dropdownIdx >= 0) {
                      acceptCandidate(segCandidates[dropdownIdx])
                    } else {
                      submitSpawn()
                    }
                  }
                }}
                placeholder={filterOpen ? `find ${filterField}` : spawnFocused ? '' : 'mint a new agent'}
              />
              <span className="fleet-agents-field-actions">
                <button type="button" className={'fleet-agents-field-button' + (filterOpen || filteredRoster.active ? ' is-active' : '')}
                  title="Filter agents" aria-label="Filter agents" aria-expanded={filterOpen}
                  onMouseDown={e => e.preventDefault()} onClick={() => {
                    setFilterOpen(open => !open); setSpawnFocused(false); setFilterQuery('')
                    if (!filterOpen) requestAnimationFrame(() => spawnInputRef.current?.focus())
                  }}><AgentFilterGlyph /></button>
                <button type="button" className={'fleet-agents-field-button' + (spawnFocused && !filterOpen ? ' is-active' : '')}
                  title="Mint" aria-label="Mint" aria-expanded={spawnFocused && !filterOpen}
                  onMouseDown={e => e.preventDefault()} onClick={() => { setFilterOpen(false); setSpawnFocused(true); void refreshMintProjects(); requestAnimationFrame(() => spawnInputRef.current?.focus()) }}><MintGlyph /></button>
              </span>
              {spawnFocused && !filterOpen && <span className="fleet-agents-spawn-ghost"><span style={{ visibility: 'hidden' }}>{spawnDoc}</span>{getGhostCompletion(spawnDoc, projectList, catName, defaultMintProject, spawnModels, defaultSpawnModel, activeOptionSpecs)}</span>}
              {!filterOpen && (spawnInvalid || spawnNotice) && (
                <span id="fleet-agents-spawn-error" className={'fleet-agents-spawn-error' + (!spawnInvalid ? ' fleet-agents-spawn-notice' : '')} role={spawnInvalid ? 'alert' : 'status'}>
                  {spawnInvalid ? spawnTooltip : spawnNotice}
                </span>
              )}
            </span>
          </span>
          {filteredRoster.active && <div className="fleet-agents-applied-filter" title={filterSummary}>
            <span role={filteredRoster.error ? 'alert' : 'status'}>{filterSummary}{filteredRoster.error ? ` · ${filteredRoster.error}` : filteredRoster.loading ? ' · Loading…' : filteredRoster.hasMore ? ' · More agents to search' : ''}</span>
            <button type="button" title="Clear agent filter" aria-label="Clear agent filter" onClick={() => setPanelFilter({ ...EMPTY_AGENT_PANEL_FILTER })}>×</button>
          </div>}
        </div>
        </div>
      </div>
      <FleetAgentHoverHost />
    </HTMLContainer>
  )
}

const FleetAgentsComponent = memo(function FleetAgentsComponent({ shape }: { shape: any }) {
  const { w, h } = shape.props as { w: number; h: number }
  const isInViewport = useIsInViewport(shape.id)
  if (!isInViewport) {
    return <HTMLContainer id={shape.id}><div style={{ width: w, height: h }} /></HTMLContainer>
  }
  return <FleetAgentsInner shape={shape} />
}, (prev, next) => prev.shape.props === next.shape.props)

// Ghost row shown while a spawn is in flight. Matches the directory row column layout
// but is visually dimmed and shows a small spinning indicator instead of a name.
// In error state, hovering reveals dismiss (×) and retry controls.
function OptimisticAgentRow({
  opt,
  onDismiss,
  onRetry,
  onStartDrag,
}: {
  opt: OptimisticAgent
  onDismiss: () => void
  onRetry: () => void
  onStartDrag: (e: React.PointerEvent, pillType: 'agent' | 'label' | 'team', value: string, displayName: string, color: string) => void
}) {
  const isError = opt.status === 'error'
  const unconfirmed = opt.status === 'unconfirmed'
  const nameText = opt.assignedName || opt.name || '…'
  // Only the server-reserved identity is a real chat target.
  const canDrag = !isError && !!opt.agentId
  const dragColor = getFleetAgentNickColor(opt.name || opt.optimisticId, false)
  const modelStr = formatFleetAgentModel(opt.model)
  const [hovered, setHovered] = useState(false)
  const showActions = (isError || unconfirmed || opt.status === 'completed') && hovered
  return (
    <div
      className={`fleet-agents-row fleet-agents-row--optimistic${isError ? ' fleet-agents-row--spawn-error' : ''}`}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
    >
      <div
        className="fleet-agents-row-main"
        style={{ opacity: isError || unconfirmed ? 1 : 0.45, cursor: 'default' }}
        onPointerDown={(e) => stopEventPropagation(e)}
      >
        <span className="fleet-agents-unread-dot" />
        {/* dismiss button replaces kill-btn slot in error+hover state */}
        <button
          className={`fleet-agents-kill-btn fleet-agents-opt-dismiss${showActions ? ' is-visible' : ''}`}
          style={{ visibility: showActions ? 'visible' : 'hidden' }}
          onPointerDown={(e) => { stopEventPropagation(e); e.preventDefault() }}
          onClick={(e) => { e.stopPropagation(); onDismiss() }}
          aria-label="Dismiss"
        >×</button>
        <span
          className="fleet-agents-col-name"
          style={{ display: 'flex', alignItems: 'center', gap: 3, ...(canDrag ? { cursor: 'grab', touchAction: 'none' } : null) }}
          onPointerDown={canDrag ? (e) => { e.stopPropagation(); onStartDrag(e, 'agent', opt.agentId!, nameText, dragColor) } : undefined}
        >
          {opt.status === 'spawning' && <span className="fleet-agents-spawn-spinner" aria-hidden="true" />}
          {isError && <span className="fleet-agents-opt-error-icon" aria-hidden="true">✗</span>}
          <span style={{ opacity: 0.75 }}>{nameText}</span>
        </span>
        <span className="fleet-agents-col-model">{modelStr}</span>
        <span className="fleet-directory-scroll-cell fleet-directory-scroll-blank" aria-hidden="true" />
        <span className="fleet-agents-col-seen">now</span>
        <span className="fleet-agents-col-ctx" />
        <span className="fleet-agents-col-task" style={{ opacity: isError || unconfirmed ? 1 : 0.6 }} title={opt.errorMessage} role={isError ? 'alert' : undefined}>
          {(isError || unconfirmed) && (opt.errorMessage || 'Launch not confirmed')}
          {showActions && isError && (
            <button
              className="fleet-agents-opt-retry"
              onPointerDown={(e) => { stopEventPropagation(e); e.preventDefault() }}
              onClick={(e) => { e.stopPropagation(); onRetry() }}
            >Retry</button>
          )}
          {opt.status === 'spawning' && (opt.errorMessage || `spawning ${modelStr}`)}
          {opt.status === 'completed' && 'Launched; waiting for roster'}
        </span>
        <span className="fleet-agents-col-labels" />
      </div>
    </div>
  )
}
