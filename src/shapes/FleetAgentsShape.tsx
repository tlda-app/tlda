/**
 * FleetAgentsShape — tldraw canvas shape showing fleet agents as a clean HTML table.
 *
 * Uses fleet-data.mjs (via adapter) for live SSE updates — no polling.
 * Agent names and label chips are draggable — on pointerdown, an ephemeral
 * fleet-pill shape is created and follows the pointer. Dropping on a
 * fleet-chat updates its filter; dropping on empty canvas creates a new chat.
 */
import { PersistentCornerButtonSlider } from '../CornerButtonSlider'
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
// @ts-ignore — shared vanilla module used by server + frontend.
import { seatMintVerdict, seatUsageSummary } from '../../shared/spawn-model-options.mjs'
import { Fragment, useState, useCallback, useMemo, useRef, useEffect, useLayoutEffect, memo, forwardRef, useContext, type CSSProperties } from 'react'
import { sameListItemProps, sortableAgent } from './fleet-agent-list-item'
import { useHeldOrder } from './held-order'

const agentId = (agent: any) => String(agent.id)
// @ts-ignore — vanilla JS module
import { daemonCapabilityFor } from '../fleet/daemon-capabilities.mjs'
import { Virtuoso } from 'react-virtuoso'
import { useFleetAgents, useFleetAgentTotals, useFleetTasks, useFleetProjectChoices, useFleetMintProjects, useFleetBookCollections, useFleetIdentity, resolveFleetAgentLabelIds, fleetEphemeral, fleetDurable, hibernateSession, spawnAgent, loadNextAgentsPage, loadAwakeFleetAgents } from '../fleet-data-adapter'
import { useFleetChatAgents } from '../fleet-data-adapter'
import { agentPanelSortDescription, clickColumn, fleetAgentProject, normalizeAgentsView, shouldPageMoreAgentRows, type AgentPanelSort, type AgentPanelView } from './fleet-agent-panel-order'
import { bookPickerRows, currentProjectFirst } from '../../shared/project-picker.mjs'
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
import { useConnectedDaemons } from '../fleet/useConnectedDaemons'
import { ProjectContext } from '../PanelContext'
import { activeMintToken, applyMintCandidate, focusMintOption, mintOptionCandidates, mintOptionLabels, mintOptionSpecs, parseMintInput, splitMintOptions } from '../fleet/mint-input'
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
import { familyPlacementLeads, fleetAgentModelLabel, fleetAgentModelCatalogOrder, fleetAgentVisibleName, fleetTableDeadRowToAgent, orderFleetAgentDirectory, placedActivityCell, projectFleetAgentDirectoryContext } from './FleetAgentDirectoryModel'
import { FleetAgentHoverHost, useFleetAgentHoverActions } from './FleetAgentHoverCard'
import { getSpawnMailbox, ensureFleetAgentsHeld } from '../fleet/fleet-data.mjs'
import { confirmedMintAgent, mintOutcome, type MintOutcome } from '../fleet/mint-outcome'
import { AgentPanelFilterPicker, AgentFilterGlyph, MintGlyph, type AgentFilterField } from './AgentPanelFilterPicker'
import { EMPTY_AGENT_PANEL_FILTER, agentPanelFilterSummary, awakeCountLabel, initialAgentPanelFilter, isProjectOnlyFilter, type AgentPanelFilter } from './agent-panel-filter'
import { useAgentPanelFilter } from './useAgentPanelFilter'
import { useOutsidePointerDown, within } from '../outside-pointerdown'


const SORT_COLUMNS: ReadonlyArray<readonly [AgentPanelSort, string, string]> = [
  ['name', 'fleet-agents-col-name', 'Agent'],
  ['model', 'fleet-agents-col-model', 'Model'],
  ['active', 'fleet-agents-col-seen', 'Active'],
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

function completeSegment(typed: string, candidates: string[], keepExactProject: boolean): string {
  if (!typed || (keepExactProject && candidates.includes(typed))) return ''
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
  const completion = completeSegment(typed, pool, pos === 1)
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
  const completion = typed ? completeSegment(typed, pool, pos === 1) : (pos <= 3 ? defaults[pos - 1] || '' : '')
  return pos < 3 ? `${completion} ` : completion
}

const SEG_LABELS = ['project', 'name', 'model', 'option']

// Candidate list for the token the cursor is currently in.
// Shows primary models when untyped (hiding pinned/aliased version entries
// like fable51/fable52); typing searches the full model list so exact versions
// remain one keystroke away.
function getSegmentCandidates(input: string, projects: string[], models: string[], optionSpecs: SpawnOptionSpecs, primaryModels: string[] = models): { pos: number; prefix: string; candidates: string[] } {
  const { pos, prefix } = activeMintToken(input)
  const typed = pos === 4 ? (prefix.includes(':') ? prefix.slice(prefix.indexOf(':') + 1) : prefix) : prefix
  let pool: string[] = []
  if (pos === 1) pool = projects
  else if (pos === 2) pool = CAT_NAMES
  else if (pos === 3) pool = typed ? models : (primaryModels.length ? primaryModels : models)
  else if (pos === 4) pool = mintOptionCandidates(prefix, optionSpecs)
  const lower = typed.toLowerCase()
  const candidates = typed
    ? pool.filter(c => c.toLowerCase().startsWith(lower) && (pos === 1 || c !== typed))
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
  force?: boolean      // minted onto an exhausted seat with "Mint anyway"
  machine?: string     // the connected daemon chosen in the panel; absent, the usual route
  seat?: string        // the Claude account chosen in the panel; absent, the daemon's choice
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
  expanded: boolean
  isChild?: boolean
  childCount: number
  childrenFolded: boolean
  knownProjects: readonly string[]
  clock: number
  /** Under the Active sort, the subagent whose activity placed this parent's group. */
  placedByTs?: number
  placedByName?: string
  onCycle: (agentId: string, expanded: boolean, childCount: number, childrenFolded: boolean) => void
  startDrag: (e: React.PointerEvent, pillType: 'agent' | 'label' | 'team', value: string, displayName: string, color: string, onTap?: (ev: PointerEvent) => void) => void
}

// One agent's row, re-rendered only when its agent, its tasks, its expand state
// or the row clock changes, not on every agents update.
const FleetAgentListItem = memo(function FleetAgentListItem({
  agent, capability, spawnModels, tasks, expanded, isChild, childCount, childrenFolded, knownProjects, clock, placedByTs, placedByName, onCycle, startDrag,
}: FleetAgentListItemProps) {
  const editor = useEditor()
  const frame = useFleetInteractionFrame()
  // The clock is a dependency so relative times are formatted afresh on its
  // tick, and the daemon entry so a daemon going down shows at once.
  // A parent placed by a subagent shows the time that placed it, starred, so the
  // order reads as it is: "1m*" above a sibling at "1m", not "27m" above it.
  const row = useMemo(() => {
    const base = toFleetAgentDirectoryRow(agent, { spawnModels })
    const placed = placedByTs ? placedActivityCell(base.ago, placedByTs, placedByName || '') : null
    return placed ? { ...base, ago: placed.text, agoStarred: placed.starred, agoTitle: placed.title } : base
  }, [agent, capability, spawnModels, clock, placedByTs, placedByName])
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
  // True from a press on a name until the drag ends or is cancelled: a person
  // holding a name, whom the list must not move out from under.
  const [grabbing, setGrabbing] = useState(false)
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
    setGrabbing(false)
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
    setGrabbing(true)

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
        setGrabbing(false)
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

  return { startDrag, grabbing }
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
  const totals = useFleetAgentTotals(frameId)
  const awakeCount = useMemo(() => frameId?.startsWith('shape:')
    ? agents.filter(agent => fleetAgentCategory(agent) === 'awake').length
    : totals.awake, [agents, frameId, totals.awake])
  const chatAgents = useFleetChatAgents(frameId)
  const tasks = useFleetTasks(frameId)
  const { startDrag, grabbing } = usePillDrag()
  // Pointer over the panel: the rows hold their places while it is.
  const [panelHovered, setPanelHovered] = useState(false)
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
    spawnAgent(opt.model || undefined, opt.project, opt.name, opt.modelOptions || {}, { force: opt.force === true, machine: opt.machine || null, claudeCenter: opt.seat || null })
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

  // Headers own the table's sort; awake/hibernating state never gates rows.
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

  const { id: userId } = useFleetIdentity()
  // A filter the person set or cleared is stored and seeds every mount; until
  // they make one, the panel follows the default scope for the current doc.
  const seedPanelFilter = () => initialAgentPanelFilter(getPref('fleet-agents-filter'), currentDoc, getPref('fleet-agents-default-scope'))
  const [panelFilter, setPanelFilter] = useState<AgentPanelFilter>(seedPanelFilter)
  const panelFilterRef = useRef(panelFilter)
  panelFilterRef.current = panelFilter
  const updatePanelFilter = useCallback((next: AgentPanelFilter | ((current: AgentPanelFilter) => AgentPanelFilter)) => {
    const value = typeof next === 'function' ? next(panelFilterRef.current) : next
    setPanelFilter(value)
    setPref('fleet-agents-filter', value)
  }, [])
  useEffect(() => {
    setPanelFilter(seedPanelFilter())
    return subscribePref(() => setPanelFilter(seedPanelFilter()))
  }, [currentDoc])
  // The field is a filter, as Skip specified (chat#10975481): the mint button
  // switches it to mint only until the mint is made or the field closes.
  const [fieldMode, setFieldMode] = useState<'mint' | 'filter'>('filter')
  const [fieldOpen, setFieldOpen] = useState(false)
  const filterOpen = fieldOpen && fieldMode === 'filter'
  const spawnFocused = fieldOpen && fieldMode === 'mint'
  // The open picker sits above the footer, over the agent list, so its height
  // is the room from the panel's top to the footer, measured while it is open.
  const footerRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const footer = footerRef.current
    const panel = footer?.offsetParent
    if (!fieldOpen || !footer || !panel) return
    const measure = () => footer.style.setProperty('--fleet-agents-mint-room', `${footer.offsetTop}px`)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(panel)
    return () => observer.disconnect()
  }, [fieldOpen])
  const [filterField, setFilterField] = useState<AgentFilterField>('name')
  const [filterQuery, setFilterQuery] = useState('')
  const filteredRoster = useAgentPanelFilter(panelFilter, userId || '', false, filterOpen, !!frameId?.startsWith('shape:'))
  const filterOptions = useMemo(() => {
    const options = filteredRoster.options
    if (!currentDoc || !options.projects.includes(currentDoc)) return options
    return { ...options, projects: [currentDoc, ...options.projects.filter(project => project !== currentDoc)] }
  }, [filteredRoster.options, currentDoc])
  const filterSummary = agentPanelFilterSummary(panelFilter)
  const scopedToCurrentProject = isProjectOnlyFilter(panelFilter, currentDoc)
  const listedAgents = useMemo(() => {
    if (filteredRoster.active) {
      const heldById = new Map(agents.map((agent: any) => [agent.id, agent]))
      return filteredRoster.rows.map(row => heldById.get(row.id) || fleetTableDeadRowToAgent(row))
    }
    return agents
  }, [agents, filteredRoster.active, filteredRoster.rows])
  const directoryContext = useMemo(() => projectFleetAgentDirectoryContext(listedAgents, false, { tasks }), [listedAgents, tasks])
  const awakeLabel = useMemo(() => awakeCountLabel(
    awakeCount,
    filteredRoster.active ? listedAgents.filter((agent: any) => fleetAgentCategory(agent) === 'awake').length : null,
    filteredRoster.active && filteredRoster.hasMore,
  ), [awakeCount, filteredRoster.active, filteredRoster.hasMore, listedAgents])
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
  // The machine a mint launches on. null is the usual route (sends no
  // machine); a key is a connected daemon the person picked, which then
  // decides the projects, models and seats offered, as delegate's mint.machine does.
  const { machines: connectedDaemons, refresh: refreshConnectedDaemons } = useConnectedDaemons()
  // The machine is a mint option like effort and seat: `machine:<key>` in the
  // mint text, offered when more than one daemon is connected.
  const typedMintMachine = useMemo(() => parseMintInput(spawnDoc).options.machine || null, [spawnDoc])
  const mintMachine = typedMintMachine && connectedDaemons.includes(typedMintMachine) ? typedMintMachine : null
  const { projects: projectChoices, loading: mintProjectsFetching, error: mintProjectsError, refresh: refreshMintProjects } = useFleetMintProjects(userId, mintMachine)
  // Waiting only when there is nothing to choose from yet: a background
  // refetch keeps the list it has and leaves Mint usable.
  const mintProjectsLoading = mintProjectsFetching && !projectChoices.length
  const rawProjectList = useMemo(() => projectChoices.map(project => project.name), [projectChoices])
  const projectParents = useMemo(() => Object.fromEntries(projectChoices.map(project => [project.name, project.pickerParent])), [projectChoices])
  const bookCollections = useFleetBookCollections()
  const projectList = useMemo(
    () => currentProjectFirst(bookPickerRows(rawProjectList, projectParents, bookCollections), currentDoc).map(row => row.project),
    [rawProjectList, projectParents, bookCollections, currentDoc],
  )
  const projectContextKey = useMemo(() => allProjectChoices.map(project => project.name).join('\0'), [allProjectChoices])
  const projectContextNames = useMemo(() => projectContextKey ? projectContextKey.split('\0') : [], [projectContextKey])
  const defaultMintProject = projectList.includes(currentDoc) ? currentDoc : ''
  const parsedSpawn = useMemo(() => parseMintInput(spawnDoc), [spawnDoc])
  const spawnAvailabilityProject = parsedSpawn.project || currentDoc
  const spawnModelInfo = useAvailableSpawnModels(userId, { project: spawnAvailabilityProject, machine: mintMachine })
  // The usual route's daemon, as the server last resolved it with none chosen.
  // Picking it again goes back to sending no machine at all.
  const [usualMintMachine, setUsualMintMachine] = useState<string | null>(null)
  useEffect(() => {
    if (!mintMachine && !spawnModelInfo.loading) setUsualMintMachine(spawnModelInfo.daemonKey)
  }, [mintMachine, spawnModelInfo.loading, spawnModelInfo.daemonKey])
  const shownMintMachine = mintMachine || usualMintMachine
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
  const primarySpawnModels = useMemo(() => {
    const primary = spawnModelInfo.models.filter(model => !model.pinned && !model.aliasedBy).map(model => model.alias)
    return primary.length ? primary : spawnModels
  }, [spawnModelInfo.models, spawnModels])
  const modelByAlias = useMemo(
    () => new Map(spawnModelInfo.models.map(model => [model.alias, model])),
    [spawnModelInfo.models],
  )
  const defaultSpawnModel = spawnModelInfo.defaultAlias
  const [catName] = useState(() => CAT_NAMES[Math.floor(Math.random() * CAT_NAMES.length)])
  const spawnInputRef = useRef<HTMLInputElement>(null)
  const fieldSelectorRef = useRef<HTMLSpanElement>(null)
  const [dropdownIdx, setDropdownIdx] = useState(-1) // -1 = nothing highlighted
  const [dropdownDismissed, setDropdownDismissed] = useState(false)
  const closeFieldSelector = useCallback(() => {
    setFieldOpen(false)
    setFieldMode('filter')
    setDropdownIdx(-1)
    setDropdownDismissed(true)
    if (fieldSelectorRef.current?.contains(document.activeElement)) {
      (document.activeElement as HTMLElement).blur()
    }
  }, [])
  useOutsidePointerDown(fieldOpen, within(fieldSelectorRef), closeFieldSelector)
  useEffect(() => {
    if (spawnFocused) { void refreshMintProjects(); refreshConnectedDaemons() }
  }, [spawnFocused, refreshMintProjects, refreshConnectedDaemons])
  const openFieldSelector = (action: string) => {
    if (action !== 'filter' && action !== 'mint') return
    if (fieldOpen && fieldMode === action) { closeFieldSelector(); return }
    setFieldMode(action)
    setFieldOpen(true)
    spawnInputRef.current?.focus()
  }

  const selectedModelOptions = useMemo(
    () => spawnModelInfo.models.find(model => model.alias === (parsedSpawn.model || defaultSpawnModel))?.options || {},
    [spawnModelInfo.models, parsedSpawn.model, defaultSpawnModel],
  )
  const activeOptionSpecs = useMemo(
    () => activeSpawnOptions(selectedModelOptions, parsedSpawn.options || {}),
    [selectedModelOptions, parsedSpawn.options],
  )
  const selectedModelKind = spawnModelInfo.models.find(model => model.alias === (parsedSpawn.model || defaultSpawnModel))?.kind || null
  // Machine, the model's own options, seat: every option the mint offers, in row order.
  const mintOptions = useMemo(() => mintOptionSpecs({
    modelOptions: activeOptionSpecs,
    machines: connectedDaemons,
    defaultMachine: shownMintMachine,
    accounts: selectedModelKind === 'claude' ? spawnModelInfo.claudeAccounts.map(account => account.name) : [],
    defaultAccount: spawnModelInfo.defaultClaudeAccount,
  }), [activeOptionSpecs, connectedDaemons, shownMintMachine, selectedModelKind, spawnModelInfo.claudeAccounts, spawnModelInfo.defaultClaudeAccount])
  const mintLabels = useMemo(() => mintOptionLabels(mintOptions, parsedSpawn.options || {}), [mintOptions, parsedSpawn.options])
  const { pos: segPos, candidates: rawCandidates } = useMemo(
    () => getSegmentCandidates(spawnDoc, projectList, spawnModels, mintOptions, primarySpawnModels),
    [spawnDoc, projectList, spawnModels, mintOptions, primarySpawnModels],
  )
  const activeOptionKey = segPos === 4 ? (activeMintToken(spawnDoc).prefix.split(':')[0] || null) : null
  const accountUsage = (name: string) => spawnModelInfo.claudeAccounts.find(account => account.name === name)?.usage
  const projectCandidateRows = useMemo(
    () => {
      const rows = bookPickerRows(rawProjectList, projectParents, bookCollections, project => rawCandidates.includes(project))
      return rawCandidates.includes(currentDoc) ? currentProjectFirst(rows, currentDoc) : rows
    },
    [rawProjectList, projectParents, bookCollections, rawCandidates, currentDoc],
  )
  // Each model's seat: remaining allowance and reset, from the daemon's probe.
  const seatLine = (alias: string) => seatUsageSummary(spawnModelInfo.models.find(model => model.alias === alias)?.usage)
  const selectedSpawnModel = parsedSpawn.model || defaultSpawnModel
  // What minting on that seat does (the rule the daemon's mint enforces): an
  // exhausted seat needs "Mint anyway", a low one says so, an unread one is silent.
  const chosenSeat = splitMintOptions(parsedSpawn.options || {}).seat
  const seatIsDeclared = Boolean(chosenSeat && mintOptions.seat?.values?.[chosenSeat])
  const selectedSeatVerdict = seatIsDeclared
    ? seatMintVerdict(accountUsage(chosenSeat!), { label: `seat ${chosenSeat}'s` })
    : selectedSpawnModel
    ? seatMintVerdict(spawnModelInfo.models.find(model => model.alias === selectedSpawnModel)?.usage, {
        // A Claude model with no seat chosen launches on the daemon's default seat: name it.
        label: selectedModelKind === 'claude' && spawnModelInfo.defaultClaudeAccount
          ? `seat ${spawnModelInfo.defaultClaudeAccount}'s`
          : `${selectedSpawnModel}'s`,
      })
    : null
  const segCandidates = segPos === 1 ? projectCandidateRows.filter(row => rawCandidates.includes(row.project)).map(row => row.project) : rawCandidates
  const selectedMintProject = parsedSpawn.project || defaultMintProject
  const highlightedCandidate = segCandidates[dropdownIdx] ?? (segPos === 1 ? selectedMintProject : undefined)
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
  const submitSpawn = useCallback((opts?: { force?: boolean }) => {
    const force = opts?.force === true
    if (selectedSeatVerdict?.refuse && !force) {
      // Refused here, before an optimistic card: the alert below offers "Mint anyway".
      spawnInputRef.current?.focus()
      return
    }
    if (!canSubmitSpawn(spawnDoc, projectList, currentDoc)) {
      setSpawnError(`Project '${effectiveProject(spawnDoc, currentDoc)}' is unavailable on the mint machine`)
      spawnInputRef.current?.focus()
      return
    }
    const { project, name, model } = parsedSpawn
    const { modelOptions: options } = splitMintOptions(parsedSpawn.options || {})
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
      ...(force ? { force: true } : {}),
      ...(mintMachine ? { machine: mintMachine } : {}),
      ...(seatIsDeclared ? { seat: chosenSeat } : {}),
      startedAt: Date.now(),
      status: 'spawning',
    }
    setOptimisticAgents(prev => [...prev, optimistic])

    requestMint(optimistic)
    closeFieldSelector()
  }, [spawnDoc, projectList, currentDoc, parsedSpawn, defaultSpawnModel, requestMint, closeFieldSelector, selectedSeatVerdict, mintMachine, seatIsDeclared, chosenSeat])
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

  // Build task lookup: agent id → active task (indexed once per activeTasks change,
  // avoiding an O(N_agents * log N * N_tasks) filter scan during directory sorting).
  const activeTasks = useMemo(() => {
    return tasks.filter((t: any) => t.status === 'pending' || t.status === 'in_progress')
  }, [tasks])

  const activeTasksByShortId = useMemo(() => {
    const byExact = new Map<string, any[]>()
    const byShort = new Map<string, any[]>()
    for (const t of activeTasks) {
      const assignee = String(t.agent || t.assignee || '')
      if (!assignee) continue
      let exactList = byExact.get(assignee)
      if (!exactList) { exactList = []; byExact.set(assignee, exactList) }
      exactList.push(t)
      const dash = assignee.indexOf('-')
      const shortId = dash === -1 ? assignee : assignee.slice(0, dash)
      let shortList = byShort.get(shortId)
      if (!shortList) { shortList = []; byShort.set(shortId, shortList) }
      shortList.push(t)
    }
    return { byExact, byShort }
  }, [activeTasks])

  const getTasksForAgent = useCallback((agentId: string): any[] => {
    const dash = agentId.indexOf('-')
    const shortId = dash === -1 ? agentId : agentId.slice(0, dash)
    const byShort = activeTasksByShortId.byShort.get(shortId)
    if (byShort && byShort.length > 0) return byShort
    const byExact = activeTasksByShortId.byExact.get(agentId)
    return byExact && byExact.length > 0 ? byExact : []
  }, [activeTasksByShortId])

  // Each agent's sortable copy, kept while its row object and bucket are the same.
  const sortableRef = useRef<WeakMap<object, any>>(new WeakMap())

  const sortedAgents = useMemo(() => {
    const list: any[] = []
    for (const a of directoryContext.agents) {
      // The same time the Active column shows (toFleetAgentDirectoryRow).
      const raw = a.last_active || a.last_seen || a.registered_at
      const parsed = raw ? new Date(raw).getTime() : 0
      const ts = Number.isFinite(parsed) ? parsed : 0
      // The displayed time bucket: it decides when the row's copy is renewed,
      // not where the row sorts (agentPanelActivityOrder reads `ts`).
      const band = formatFleetAgentRelativeTime(ts)
      list.push(sortableAgent(sortableRef.current, a, ts, band, ts))
    }
    const taskOf = (agent: any) => {
      const task = getTasksForAgent(agent.id)[0]
      if (!task) return null
      return { rank: fleetAgentCategory(agent) === 'awake' ? 0 : 1, text: String(task.title || task.description || '') }
    }
    return orderFleetAgentDirectory(list, view, {
      name: agent => orderKeys.names.get(agent.id) || '',
      model: agent => orderKeys.models.get(agent.id) || '',
      modelCatalog: agent => orderKeys.modelCatalog.get(agent.id) || null,
      task: taskOf,
      project: agent => orderKeys.projects.get(agent.id) || '',
    }, { tasks })
  }, [directoryContext, view, orderKeys, tasks, getTasksForAgent])

  const [childFoldOverrides, setChildFoldOverrides] = useState<Record<string, boolean>>({})
  // While the panel is hovered or a name is held, rows keep their places and
  // their values refresh in place; an explicit sort still reorders at once, and
  // rows a filter edit adds take their sorted slot. Passive order resumes when
  // the interaction ends.
  const shownAgents = useHeldOrder(sortedAgents, panelHovered || grabbing, `${view.sort}:${view.asc}`, agentId)
  const childFolding = useMemo(
    () => projectFleetAgentDirectoryFolding(shownAgents, childFoldOverrides, { tasks }),
    [shownAgents, childFoldOverrides, tasks],
  )
  // Under the Active sort a family sorts at its most recent member; the parent
  // row then shows that member's time (FleetAgentListItem).
  const placementLeads = useMemo(
    () => view.sort === 'active' ? familyPlacementLeads(shownAgents, childFolding.parentByChildId, view.asc) : new Map<string, any>(),
    [view.sort, view.asc, shownAgents, childFolding.parentByChildId],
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
  }, [view])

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
        onPointerEnter={() => setPanelHovered(true)}
        onPointerLeave={() => setPanelHovered(false)}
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
        {/* Column headers select the order; a second click reverses it. */}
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

        {/* Agent rows — scrollable flat list */}
        {rowItems.length === 0 ? (
          <div className="fleet-agents-body">
            <div className="fleet-agents-empty">
              <span>{filteredRoster.error || (filteredRoster.loading ? 'Searching agents…' : filteredRoster.hasMore ? 'More agents to search' : scopedToCurrentProject ? `No agents in ${currentDoc}` : filteredRoster.active ? 'No agents match' : 'No agents')}</span>
              {scopedToCurrentProject && !filteredRoster.loading && !filteredRoster.error && (
                <button
                  type="button"
                  className="fleet-agents-scope-btn"
                  style={{ marginLeft: 6 }}
                  onPointerDown={stopEventPropagation}
                  onClick={() => updatePanelFilter({ ...EMPTY_AGENT_PANEL_FILTER })}
                >Show all</button>
              )}
            </div>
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
                  expanded={expandedId === item.agent.id}
                  isChild={childFolding.parentByChildId.has(item.agent.id)}
                  childCount={childFolding.childCounts.get(item.agent.id) || 0}
                  childrenFolded={childFolding.foldedParentIds.has(item.agent.id)}
                  knownProjects={projectContextNames}
                  clock={rowClock}
                  placedByTs={placementLeads.get(item.agent.id)?._ts}
                  placedByName={placementLeads.has(item.agent.id) ? fleetAgentVisibleName(placementLeads.get(item.agent.id)) : undefined}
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

        <div ref={footerRef} className="fleet-agents-footer" onPointerDown={stopEventPropagation} onTouchStart={stopEventPropagation} onTouchEnd={stopEventPropagation}>
          <span ref={fieldSelectorRef} className={'fleet-agents-spawn-btns' + (fieldOpen ? ' is-open' : '')} onPointerDown={stopEventPropagation}
            onBlur={e => {
              if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
              closeFieldSelector()
            }}
            onKeyDownCapture={e => {
              if (e.key !== 'Escape' || !fieldOpen) return
              e.preventDefault()
              e.stopPropagation()
              closeFieldSelector()
            }}>
            {filterOpen && <AgentPanelFilterPicker filter={panelFilter} field={filterField} query={filterQuery}
              options={filterOptions} currentProject={currentDoc} loading={filteredRoster.loading} error={filteredRoster.error}
              onField={field => { setFilterField(field); setFilterQuery(''); spawnInputRef.current?.focus() }}
              onChange={updatePanelFilter} onClose={closeFieldSelector} />}
            {spawnFocused && !filterOpen && (
              <div className="fleet-agents-mint-picker" onPointerDown={stopEventPropagation}>
                {mintLabels.length > 0 && (
                  <div className="fleet-agents-mint-options" aria-label="mint options">
                    {mintLabels.map(({ key, value, typed }, index) => (
                      <span key={key} className="fleet-agents-mint-option-wrap">
                        {index > 0 && <span className="fleet-agents-mint-option-sep" aria-hidden="true">·</span>}
                        <button
                          type="button"
                          className={'fleet-agents-mint-option' + (activeOptionKey === key ? ' is-active' : '') + (typed ? ' is-typed' : '')}
                          title={`Choose ${key}`}
                          onMouseDown={e => {
                            e.preventDefault()
                            setSpawnDoc(current => focusMintOption(current, key, spawnDefaults))
                            setDropdownIdx(-1)
                            setDropdownDismissed(false)
                            spawnInputRef.current?.focus()
                          }}
                        ><span className="fleet-agents-mint-option-key">{key}:</span> {value || '—'}</button>
                      </span>
                    ))}
                  </div>
                )}
                <div className="fleet-agents-mint-fields" aria-label="mint agent fields">
                  {SEG_LABELS.slice(0, Object.keys(mintOptions).length ? 4 : 3).map((label, index) => (
                    <button
                      key={label}
                      type="button"
                      className={'fleet-agents-mint-field' + (segPos === index + 1 ? ' is-active' : '')}
                      onMouseDown={(e) => { e.preventDefault(); chooseSpawnField(index + 1) }}
                    >{label}</button>
                  ))}
                  <button type="button" className="fleet-agents-mint-field" disabled={spawnInvalid} title={spawnTooltip}
                    onMouseDown={e => e.preventDefault()} onClick={() => submitSpawn()}>Mint agent ↵</button>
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
                      className={'fleet-agents-mint-choice' + (highlightedCandidate === candidate ? ' is-active' : '')}
                      aria-pressed={segPos === 1 ? selectedMintProject === candidate : undefined}
                      style={segPos === 1 ? { marginLeft: depth * 14, flexBasis: `calc(100% - ${depth * 14}px)` } : undefined}
                      disabled={!rawCandidates.includes(candidate)}
                      onMouseEnter={() => setDropdownIdx(segCandidates.indexOf(candidate))}
                      onMouseDown={(e) => { e.preventDefault(); acceptCandidate(candidate) }}
                    >{segPos === 4 && /:./.test(candidate) ? <span className="fleet-agents-mint-option-value">{candidate.slice(candidate.indexOf(':') + 1)}</span> : candidate}{segPos === 3 && modelByAlias.get(candidate)?.aliasOf && (
                      <span className="fleet-agents-mint-seat" title={modelByAlias.get(candidate)?.id || undefined}> → {modelByAlias.get(candidate)!.aliasOf}</span>
                    )}{segPos === 4 && (activeOptionKey === 'seat' || candidate.startsWith('seat:')) && seatUsageSummary(accountUsage(candidate.replace(/^seat:/, ''))) && (
                      <span className="fleet-agents-mint-seat"> · {seatUsageSummary(accountUsage(candidate.replace(/^seat:/, '')))!.text}</span>
                    )}{segPos === 3 && seatLine(candidate) && (
                      <span className={'fleet-agents-mint-seat' + (seatLine(candidate)!.exhausted ? ' is-exhausted' : '')}
                        title={seatLine(candidate)!.detail}> · {seatLine(candidate)!.text}</span>
                    )}</button>
                  )) : (
                    <span className="fleet-agents-mint-empty">type to narrow</span>
                  )}
                </div>
                {selectedSeatVerdict && (
                  <div className="fleet-agents-mint-seat-warning" role="alert">
                    {/* The panel is short: the seat and its reset, with the full reading on hover. */}
                    {selectedSeatVerdict.refuse
                      ? <span title={selectedSeatVerdict.refuse.replace(' Pass force to mint anyway.', '')}>{seatIsDeclared ? `Seat ${chosenSeat}` : selectedModelKind === 'claude' && spawnModelInfo.defaultClaudeAccount ? `Seat ${spawnModelInfo.defaultClaudeAccount}` : `${selectedSpawnModel}'s seat`} is {selectedSeatVerdict.seat.text}. </span>
                      : selectedSeatVerdict.warn}
                    {selectedSeatVerdict.refuse && (
                      <button type="button" className="fleet-agents-mint-anyway"
                        onMouseDown={e => { e.preventDefault(); submitSpawn({ force: true }) }}>Mint anyway</button>
                    )}
                  </div>
                )}
              </div>
            )}
            <span className="fleet-agents-spawn-input-wrap">
              <input
                ref={spawnInputRef}
                className={'fleet-agents-spawn-search' + (spawnFocused && !filterOpen && spawnInvalid ? ' is-invalid' : '')}
                value={fieldMode === 'filter' ? filterQuery : spawnDoc}
                title={filterOpen ? 'Type to narrow filter values' : spawnFocused ? spawnTooltip : undefined}
                aria-label={!fieldOpen ? 'Filter agents' : fieldMode === 'filter' ? `Find ${filterField} filter values` : 'Mint agent'}
                aria-invalid={(spawnFocused && !filterOpen && spawnInvalid) || undefined}
                aria-describedby={spawnFocused && !filterOpen && spawnInvalid ? 'fleet-agents-spawn-error' : undefined}
                autoCapitalize="off"
                autoComplete="off"
                autoCorrect="off"
                name="tlda-fleet-agent-spawn-target"
                spellCheck={false}
                onFocus={() => setFieldOpen(true)}
                onChange={(e) => { if (fieldMode === 'filter') { setFilterQuery(e.target.value); return }; setSpawnDoc(e.target.value); setSpawnError(''); setSpawnNotice(''); setDropdownIdx(-1); setDropdownDismissed(false) }}
                onKeyDown={(e) => {
                  e.stopPropagation()
                  if (filterOpen) {
                    if (e.key === 'Enter' && ['name', 'model', 'project'].includes(filterField)) {
                      e.preventDefault()
                      const pool = filterField === 'name' ? filterOptions.names : filterField === 'model' ? filterOptions.models : filterOptions.projects
                      const value = filterField === 'project' && !filterQuery ? panelFilter.project
                        : pool.find(value => value.toLowerCase() === filterQuery.toLowerCase()) || pool.find(value => value.toLowerCase().includes(filterQuery.toLowerCase()))
                      if (value !== undefined) {
                        updatePanelFilter(current => ({ ...current, [filterField]: value }))
                        closeFieldSelector()
                      }
                    }
                    return
                  }
                  if (!spawnFocused) return
                  if (e.key === 'ArrowDown') {
                    e.preventDefault()
                    setDropdownDismissed(false)
                    if (segCandidates.length) setDropdownIdx(i => Math.min(i + 1, segCandidates.length - 1))
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault()
                    setDropdownIdx(i => Math.max(i - 1, -1))
                  } else if (e.key === 'Tab') {
                    if (dropdownOpen && dropdownIdx >= 0) {
                      e.preventDefault()
                      acceptCandidate(segCandidates[dropdownIdx])
                    } else {
                      // Staged: complete one token per Tab.
                      const seg = getStagedTabCompletion(spawnDoc, projectList, catName, defaultMintProject, spawnModels, defaultSpawnModel, mintOptions)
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
                // At rest the field shows the filter it applies, as ghost text.
                placeholder={!fieldOpen ? (filteredRoster.active ? filterSummary : 'filter agents') : filterOpen ? `find ${filterField}` : ''}
              />
              {/* The chat composer's own buttons, at the field's left, at rest too:
                  they switch the field's mode whether or not it is open. */}
              <PersistentCornerButtonSlider className="fleet-composer-gutter fleet-agents-field-actions" onSelect={openFieldSelector}>
                <button type="button" className="fleet-agents-field-button"
                  data-composer-rail-action="mint" data-composer-rail-label="Mint"
                  title="Mint" aria-label="Mint" aria-expanded={spawnFocused && !filterOpen}
                  onClick={e => { if (e.detail === 0) openFieldSelector('mint') }}><MintGlyph /></button>
                <button type="button" className="fleet-agents-field-button"
                  data-composer-rail-action="filter" data-composer-rail-label="Filter"
                  title="Filter agents" aria-label="Filter agents" aria-expanded={filterOpen}
                  onClick={e => { if (e.detail === 0) openFieldSelector('filter') }}><AgentFilterGlyph /></button>
              </PersistentCornerButtonSlider>
              {/* The footer is the field (chat#10978782): the awake count sits inside it,
                  on the right, and gives way when the field is clicked into. When a filter
                  is active, a 1-click × sits beside it so clearing never requires opening the picker. */}
              {!fieldOpen && (
                <span className="fleet-agents-awake-count">
                  {filteredRoster.active && (
                    <button
                      type="button"
                      className="fleet-agents-clear-filter-btn"
                      aria-label="Clear agent filter"
                      title={`Clear filter (${filterSummary})`}
                      onMouseDown={e => e.preventDefault()}
                      onClick={e => { e.stopPropagation(); updatePanelFilter({ ...EMPTY_AGENT_PANEL_FILTER }) }}
                    >×</button>
                  )}
                  <span
                    className="fleet-agents-label-chip fleet-agents-awake-pill"
                    title="Drag onto a chat to address or filter awake agents"
                    onMouseDown={e => e.preventDefault()}
                    onPointerDown={(e) => {
                      e.stopPropagation()
                      startDrag(e, 'label', 'awake', 'awake', fleetAgentLabelColor('awake'))
                    }}
                  >{awakeLabel}</span>
                </span>
              )}
              {spawnFocused && !filterOpen && <span className="fleet-agents-spawn-ghost"><span style={{ visibility: 'hidden' }}>{spawnDoc}</span>{getGhostCompletion(spawnDoc, projectList, catName, defaultMintProject, spawnModels, defaultSpawnModel, mintOptions)}</span>}
              {spawnFocused && !filterOpen && (spawnInvalid || spawnNotice) && (
                <span id="fleet-agents-spawn-error" className={'fleet-agents-spawn-error' + (!spawnInvalid ? ' fleet-agents-spawn-notice' : '')} role={spawnInvalid ? 'alert' : 'status'}>
                  {spawnInvalid ? spawnTooltip : spawnNotice}
                </span>
              )}
            </span>
          </span>
          {/* The filter itself is the field's ghost text; only a failure to apply it needs a line. */}
          {filteredRoster.error && <div className="fleet-agents-applied-filter" role="alert" title={filterSummary}>
            <span>{filterSummary} · {filteredRoster.error}</span>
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
