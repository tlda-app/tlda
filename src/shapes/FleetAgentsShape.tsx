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
import { useState, useCallback, useMemo, useRef, useEffect, useId, memo, forwardRef, useContext, type CSSProperties } from 'react'
import { sameListItemProps, sortableAgent } from './fleet-agent-list-item'
// @ts-ignore — vanilla JS module
import { daemonCapabilityFor } from '../fleet/daemon-capabilities.mjs'
import { Virtuoso } from 'react-virtuoso'
import { useFleetAgents, useFleetAgentTotals, useFleetTasks, useFleetContext, useFleetProjectChoices, useFleetMintProjects, useFleetBookCollections, useFleetIdentity, useFleetEvents, receiveFilterEvents, resolveFleetAgentLabelIds, fleetEphemeral, hibernateSession, spawnAgent, loadNextAgentsPage } from '../fleet-data-adapter'
import { subscribeChat } from '../fleet/chat-subscription.mjs'
import { useFleetChatAgents } from '../fleet-data-adapter'
import { fleetParticipantResolver } from '../fleet/participant-resolver'
import { agentPanelGroups, agentPanelPriority, agentPanelPriorityOrder, agentPanelActivityOrder, fleetAgentProject, shouldPageMoreAgentRows, type AgentPanelSort } from './fleet-agent-panel-order'
import { currentSpatialDocument, spatialWorldDocuments } from '../spatialDocumentWorld'
import { bookPickerRows } from '../../shared/project-picker.mjs'
import { dropPillOnTarget } from './FleetPillShape'
import { deleteFleetPill } from './fleet-pill-forensics'
import { markFleetPillActive, markFleetPillInactive, transientFleetPillProps } from './fleet-pill-transient'
import { agentDisplayLabel, nudgeFleetPanelResize, nudgeFleetPanelTranslate } from './fleet-utils'
import { FleetPanelButtonGroup } from './FleetPanelChrome'
import { dragCoordinator } from './dragCoordinator'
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
  isNativeFleetSubagent,
  projectFleetAgentDirectoryFolding,
  toFleetAgentDirectoryRow,
} from './FleetAgentDirectoryRow'
import { fleetTableDeadRowToAgent, projectFleetAgentDirectoryContext } from './FleetAgentDirectoryModel'
import { getFleetHttpBase, getSpawnMailbox, ensureFleetAgentsHeld } from '../fleet/fleet-data.mjs'
import { confirmedMintAgent, mintOutcome, type MintOutcome } from '../fleet/mint-outcome'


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

type SortKey = AgentPanelSort
const currentConversationShape = atom<{ editor: Editor; id: TLShapeId } | null>('agents current conversation', null)
const panelGroupOverrides = atom<Record<string, Record<string, boolean>>>('agents expanded groups', {})
const EMPTY_GROUP_OVERRIDES: Record<string, boolean> = {}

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
  | { type: 'group'; key: string; title: string; count: number; folded: boolean }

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
  childCount: number
  childrenFolded: boolean
  knownProjects: readonly string[]
  clock: number
  onCycle: (agentId: string, expanded: boolean, childCount: number, childrenFolded: boolean) => void
  startDrag: (e: React.PointerEvent, pillType: 'agent' | 'label' | 'team', value: string, displayName: string, color: string, onTap?: () => void) => void
}

// One agent's row, re-rendered only when its agent, its tasks, its expand state
// or the row clock changes, not on every agents update.
const FleetAgentListItem = memo(function FleetAgentListItem({
  agent, capability, spawnModels, tasks, contextPct, expanded, childCount, childrenFolded, knownProjects, clock, onCycle, startDrag,
}: FleetAgentListItemProps) {
  // The clock is a dependency so relative times are formatted afresh on its
  // tick, and the daemon entry so a daemon going down shows at once.
  const row = useMemo(() => toFleetAgentDirectoryRow(agent, { spawnModels }), [agent, capability, spawnModels, clock])
  const taskText = tasks[0]?.title || tasks[0]?.description || ''
  const cycle = useCallback(() => onCycle(agent.id, expanded, childCount, childrenFolded), [onCycle, agent.id, expanded, childCount, childrenFolded])
  return (
    <FleetAgentDirectoryRow
      row={row}
      taskDesc={taskText}
      taskTitle={taskText}
      tasks={tasks}
      contextPct={contextPct}
      expanded={expanded}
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
      onAgentPointerDown={(e, r) => { e.stopPropagation(); startDrag(e, 'agent', r.exactName, r.displayName, r.color) }}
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

  const cancelDrag = useCallback(() => {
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
  }, [editor])

  const startDrag = useCallback((
    e: React.PointerEvent,
    pillType: 'agent' | 'label' | 'team',
    value: string,
    displayName: string,
    color: string,
    onTap?: (e: PointerEvent) => void,
  ) => {
    stopEventPropagation(e)
    e.preventDefault()
    dragRef.current = {
      pillId: null, pillType, value, displayName, color,
      startX: e.clientX, startY: e.clientY, started: false, onTap,
    }

    // Claim the shared drag coordinator — one global listener pair handles
    // move/up events, eliminating capture-phase registration races.
    dragCoordinator.claim(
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
  }, [cancelDrag, editor, frame])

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

  const [view, setView] = useState(() => getPref('fleet-agents-view'))
  useEffect(() => subscribePref(() => setView(getPref('fleet-agents-view'))), [])
  const sortKey = view.sort
  const setSortKey = (sort: SortKey) => setPref('fleet-agents-view', { ...view, sort })
  const [settingsOpen, setSettingsOpen] = useState(false)
  const settingsId = useId()
  const groupOverrides = useValue('agents expanded groups', () => panelGroupOverrides.get()[shape.id] || EMPTY_GROUP_OVERRIDES, [shape.id])
  const [sortAsc, setSortAsc] = useState(false)

  // Show-dead toggle (tail-11): hiding the dead is a panel option, default
  // off, not the query. On, the panel merges a dead snapshot — the 200 most
  // recently seen dead rows — under the live SSE list, which stays the
  // authority: a reanimated agent renders from the live row, never twice.
  // Snapshot, not subscription: death is terminal, so nothing on this list
  // changes except by reanimate-then-retoggle.
  const [showDead, setShowDead] = useState(false)
  const [deadAgents, setDeadAgents] = useState<any[]>([])
  const [deadTotal, setDeadTotal] = useState<number | null>(null)
  useEffect(() => {
    if (!showDead) {
      setDeadAgents([])
      setDeadTotal(null)
      return
    }
    let cancelled = false
    fetch(`${getFleetHttpBase()}/api/fleet-table?filter=${encodeURIComponent('dead')}&limit=200`)
      .then((res) => res.json())
      .then((data: any) => {
        if (cancelled) return
        setDeadAgents(Array.isArray(data?.agents) ? data.agents.map(fleetTableDeadRowToAgent) : [])
        setDeadTotal(typeof data?.matched === 'number' ? data.matched : null)
      })
      .catch(() => {
        if (cancelled) return
        setDeadAgents([])
        setDeadTotal(null)
      })
    return () => { cancelled = true }
  }, [showDead])
  const listedAgents = useMemo(() => {
    if (!showDead || deadAgents.length === 0) return agents
    const liveIds = new Set(agents.map((a: any) => a.id))
    return [...agents, ...deadAgents.filter((a: any) => a && !liveIds.has(a.id))]
  }, [agents, showDead, deadAgents])
  const directoryContext = useMemo(() => projectFleetAgentDirectoryContext(listedAgents, showDead), [listedAgents, showDead])
  useEffect(() => {
    if (!frameId?.startsWith('shape:')) ensureFleetAgentsHeld(directoryContext.missingParentIds)
  }, [directoryContext, frameId])

  // Spawn input — always visible, fetches projects for autocomplete.
  // Starts empty/ghosted; the ghost shows the currently viewed project.
  const [spawnDoc, setSpawnDoc] = useState('')
  const { id: userId, name: userName } = useFleetIdentity()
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
  const viewedDocument = useValue('agents-viewed-document', () => {
    const node = currentSpatialDocument(editor, spatialWorldDocuments(editor, currentDoc))
    return JSON.stringify({ document: node?.documentRef.path || currentDoc, documentAuthor: node?.documentRef.authorId })
  }, [editor, currentDoc])
  const usesContactOrder = sortKey === 'contact' || sortKey === 'priority'
  const contactFilter = useMemo<[string, string][][] | null>(() =>
    usesContactOrder && userId ? [[['to', userId], ['type', 'chat']]] : null, [usesContactOrder, userId])
  const contactBuffer = contactFilter ? `chat:agent-contacts:${shape.id}` : null
  const contactEvents = useFleetEvents(contactFilter, frameId, contactBuffer)
  const [contactHistory, setContactHistory] = useState<Array<{ agentId: string; timestamp: string }>>([])
  const [contactError, setContactError] = useState('')
  useEffect(() => {
    if (!contactFilter || frameId?.startsWith('shape:')) return
    let cancelled = false
    setContactHistory([])
    setContactError('')
    fleetEphemeral('agent-contacts', {}).then((result: any) => {
      if (!cancelled) setContactHistory(result.contacts)
    }).catch((error: Error) => { if (!cancelled) setContactError(error.message) })
    return () => { cancelled = true }
  }, [contactFilter, frameId])
  useEffect(() => {
    if (!contactFilter || !contactBuffer) return
    return subscribeChat(contactFilter, 200, (rows, meta) => receiveFilterEvents(contactBuffer, rows, meta),
      { humanId: userId, humanName: userName, correlationKey: contactBuffer })
  }, [contactFilter, contactBuffer, userId, userName])
  const resolveContact = useMemo(() => fleetParticipantResolver(chatAgents, userId, userName || ''),
    [chatAgents, userId, userName])
  const contacts = useMemo(() => {
    const result = new Map(contactHistory.map(row => [row.agentId, Date.parse(row.timestamp) || 0]))
    for (const event of contactEvents) {
      if (event.type !== 'chat') continue
      const id = resolveContact(event.from || event.from_id || event.agent)
      if (id && id !== userId) result.set(id, Math.max(result.get(id) || 0, Date.parse(event.ts || event.timestamp) || 0))
    }
    return result
  }, [contactEvents, contactHistory, resolveContact, userId])
  useEffect(() => {
    if (frameId?.startsWith('shape:')) return
    if (usesContactOrder || conversation.size > 0) {
      ensureFleetAgentsHeld([...contacts.keys(), ...conversation])
    }
  }, [contacts, conversation, frameId, usesContactOrder])
  // Live project list — re-fetches on the server's `projects-updated` event so a
  // newly-created project shows up here without a manual reload.
  const allProjectChoices = useFleetProjectChoices()
  const { projects: projectChoices, loading: mintProjectsLoading, error: mintProjectsError, refresh: refreshMintProjects } = useFleetMintProjects(userId)
  const projectList = useMemo(() => projectChoices.map(project => project.name), [projectChoices])
  const projectContextKey = useMemo(() => allProjectChoices.map(project => project.name).join('\0'), [allProjectChoices])
  const projectContextNames = useMemo(() => projectContextKey ? projectContextKey.split('\0') : [], [projectContextKey])
  const defaultMintProject = projectList.includes(currentDoc) ? currentDoc : ''
  const orderKeyCacheRef = useRef<{
    knownProjects: readonly string[]
    byAgent: WeakMap<object, { project: string; name: string }>
  }>({ knownProjects: [], byAgent: new WeakMap() })
  const orderKeys = useMemo(() => {
    if (orderKeyCacheRef.current.knownProjects !== projectContextNames) {
      orderKeyCacheRef.current = { knownProjects: projectContextNames, byAgent: new WeakMap() }
    }
    const cache = orderKeyCacheRef.current.byAgent
    const projects = new Map<string, string>()
    const names = new Map<string, string>()
    for (const agent of listedAgents) {
      let entry = cache.get(agent)
      if (!entry) {
        entry = {
          project: fleetAgentProject(agent, projectContextNames),
          name: agentDisplayLabel(agent),
        }
        cache.set(agent, entry)
      }
      projects.set(agent.id, entry.project)
      names.set(agent.id, entry.name)
    }
    return { projects, names }
  }, [listedAgents, projectContextNames])
  const priorityCacheRef = useRef<{
    project: string
    viewedDocument: string
    conversation: ReadonlySet<string>
    knownProjects: readonly string[]
    byAgent: WeakMap<object, number>
  }>({
    project: '',
    viewedDocument: '',
    conversation: new Set(),
    knownProjects: [],
    byAgent: new WeakMap(),
  })
  const priority = useMemo(() => {
    const prev = priorityCacheRef.current
    if (
      prev.project !== currentDoc ||
      prev.viewedDocument !== viewedDocument ||
      prev.conversation !== conversation ||
      prev.knownProjects !== projectContextNames
    ) {
      priorityCacheRef.current = {
        project: currentDoc,
        viewedDocument,
        conversation,
        knownProjects: projectContextNames,
        byAgent: new WeakMap(),
      }
    }
    const cache = priorityCacheRef.current.byAgent
    const context = { project: currentDoc, ...JSON.parse(viewedDocument), conversation, knownProjects: projectContextNames }
    const result = new Map<string, number>()
    for (const agent of listedAgents) {
      let score = cache.get(agent)
      if (score === undefined) {
        score = agentPanelPriority(agent, context, orderKeys.projects.get(agent.id))
        cache.set(agent, score)
      }
      result.set(agent.id, score)
    }
    return result
  }, [listedAgents, currentDoc, viewedDocument, conversation, projectContextNames, orderKeys])
  const projectParents = useMemo(() => Object.fromEntries(projectChoices.map(project => [project.name, project.pickerParent])), [projectChoices])
  const bookCollections = useFleetBookCollections()
  const parsedSpawn = useMemo(() => parseMintInput(spawnDoc), [spawnDoc])
  const spawnAvailabilityProject = parsedSpawn.project || currentDoc
  const spawnModelInfo = useAvailableSpawnModels(userId, { project: spawnAvailabilityProject })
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

  const sortedAgents = useMemo(() => {
    const now = Date.now()
    const liveIds = new Set<string>()
    const list: any[] = []
    for (const a of directoryContext.agents) {
      const ts = a.last_active ? new Date(a.last_active).getTime() : 0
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
    const dir = sortAsc ? 1 : -1
    const name = (agent: any) => orderKeys.names.get(agent.id) || ''
    list.sort((a, b) => {
      if (sortKey === 'priority') return agentPanelPriorityOrder(a, b, priority, contacts, name)
      if (sortKey === 'project') return (orderKeys.projects.get(a.id) || '').localeCompare(orderKeys.projects.get(b.id) || '')
        || name(a).localeCompare(name(b))
      if (sortKey === 'contact') return (contacts.get(b.id) || 0) - (contacts.get(a.id) || 0)
        || name(a).localeCompare(name(b))
      if (sortKey === 'name') return dir * name(a).localeCompare(name(b))
      if (sortKey === 'status') {
        const order: Record<string, number> = { awake: 0, hibernating: 1 }
        const ca = order[fleetAgentCategory(a)] ?? 2
        const cb = order[fleetAgentCategory(b)] ?? 2
        return dir * (ca - cb) || name(a).localeCompare(name(b))
      }
      // "Active": stable sort keyed on the displayed time bucket. Different
      // buckets order by recency (the coarse continuum); within the SAME bucket,
      // keep order stable by entry time, so a freshly-jumped agent lands on top
      // and nothing else reshuffles while the display is identical.
      return agentPanelActivityOrder(a, b, dir) || a.id.localeCompare(b.id)
    })
    const byId = new Map(list.map(agent => [agent.id, agent]))
    const childrenByParent = new Map<string, any[]>()
    for (const agent of list) {
      if (!isNativeFleetSubagent(agent) || !byId.has(agent.parent_agent_id)) continue
      const children = childrenByParent.get(agent.parent_agent_id) || []
      children.push(agent)
      childrenByParent.set(agent.parent_agent_id, children)
    }
    const visited = new Set<string>()
    const families: any[][] = []
    const appendFamily = (agent: any, family: any[]) => {
      if (!agent || visited.has(agent.id)) return
      visited.add(agent.id)
      family.push(agent)
      for (const child of childrenByParent.get(agent.id) || []) appendFamily(child, family)
    }
    for (const agent of list) {
      if (isNativeFleetSubagent(agent) && byId.has(agent.parent_agent_id)) continue
      const family: any[] = []
      appendFamily(agent, family)
      families.push(family)
    }
    // Keep malformed/cyclic lineage visible instead of dropping rows.
    for (const agent of list) {
      if (visited.has(agent.id)) continue
      const family: any[] = []
      appendFamily(agent, family)
      families.push(family)
    }
    return families.flat()
  }, [directoryContext, sortKey, sortAsc, priority, contacts, orderKeys])

  // Playback has its own fixed roster; live panels use server-provided totals
  // that remain stable as virtualized pages materialize.
  const playbackCounts = useMemo(() => ({
    hibernating: sortedAgents.filter(a => fleetAgentCategory(a) === 'hibernating').length,
    awake: sortedAgents.filter(a => fleetAgentCategory(a) === 'awake').length,
  }), [sortedAgents])
  const hibernatingCount = frameId?.startsWith('shape:') ? playbackCounts.hibernating : agentTotals.hibernating
  const awakeCount = frameId?.startsWith('shape:') ? playbackCounts.awake : agentTotals.awake

  const [childFoldOverrides, setChildFoldOverrides] = useState<Record<string, boolean>>({})
  const childFolding = useMemo(
    () => projectFleetAgentDirectoryFolding(sortedAgents, childFoldOverrides),
    [sortedAgents, childFoldOverrides],
  )

  const contextPercent = useFleetContext(null, frameId)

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
    const unfoldingItems = optimisticAgents.map((opt): AgentListItem => {
      if (opt.agentId && opt.status !== 'unconfirmed') unfoldedAgentIds.add(opt.agentId)
      const agent = matchingAgentForOptimistic(opt, agents)
      if (!agent) return { type: 'optimistic', opt }
      unfoldedAgentIds.add(agent.id)
      return { type: 'agent', agent }
    })
    return [
      ...unfoldingItems,
      ...agentPanelGroups(childFolding.visibleAgents.filter(agent => !unfoldedAgentIds.has(agent.id)), {
        sort: sortKey, foldProjects: view.foldProjects, project: currentDoc,
        knownProjects: projectContextNames, priority, overrides: groupOverrides,
        projects: orderKeys.projects,
      }).flatMap((group): AgentListItem[] => [
        ...(group.title ? [{ type: 'group' as const, key: group.key, title: group.title, count: group.agents.length, folded: group.folded }] : []),
        ...(group.folded ? [] : group.agents.map(agent => ({ type: 'agent' as const, agent }))),
      ]),
    ]
  }, [optimisticAgents, agents, childFolding.visibleAgents, sortKey, view.foldProjects, currentDoc, projectContextNames, priority, groupOverrides, orderKeys])

  const lastPagedRowCountRef = useRef(-1)
  useEffect(() => {
    lastPagedRowCountRef.current = -1
  }, [sortKey, view.foldProjects, groupOverrides, currentDoc, showDead])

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
        <FleetPanelButtonGroup editor={editor} shape={shape}>
          <button className={`fleet-layout-btn${settingsOpen ? ' active' : ''}`}
            title={settingsOpen ? 'Back to agents' : 'Sort and fold agents'}
            aria-label={settingsOpen ? 'Back to agents' : 'Sort and fold agents'}
            aria-expanded={settingsOpen} aria-controls={settingsId}
            onClick={() => setSettingsOpen(open => !open)}>{settingsOpen ? '▢' : '≡'}</button>
        </FleetPanelButtonGroup>
        {settingsOpen && <div id={settingsId} className="docview-sources-overlay"
          style={{ overflowY: 'auto' }} onPointerDown={stopEventPropagation}
          onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); setSettingsOpen(false) } }}>
          <div className="docview-sources-header">
            <span>Sort and fold</span>
            <button className="docview-sources-back" onClick={() => setSettingsOpen(false)}>Back to agents</button>
          </div>
          <div role="radiogroup" aria-label="Sort agents">
            {([
              ['priority', 'Priority'], ['project', 'Project'], ['contact', 'Contacted you recently'],
              ['active', 'Acted recently'], ['name', 'Name'], ['status', 'Status'],
            ] as const).map(([value, label]) => (
              <label key={value} className="docview-source-row">
                <input type="radio" name={`${settingsId}-sort`} value={value} checked={sortKey === value}
                  onChange={() => { setSortKey(value); setSortAsc(false) }} />
                <span className="docview-source-label">{label}</span>
              </label>
            ))}
          </div>
          <label className="docview-source-row"><input type="checkbox" checked={view.foldProjects}
            onChange={e => setPref('fleet-agents-view', { ...view, foldProjects: e.target.checked })} />
            <span className="docview-source-label">Fold by project</span>
          </label>
          {!frameId?.startsWith('shape:') && <label className="docview-source-row">
            <input type="checkbox" checked={showDead} onChange={e => setShowDead(e.target.checked)} />
            <span className="docview-source-label">Show dead agents{showDead && deadTotal != null ? ` (${deadAgents.length}/${deadTotal})` : ''}</span>
          </label>}
          {usesContactOrder && contactError && <span role="status">Contact order unavailable: {contactError}</span>}
        </div>}

        {/* Keep the roster mounted so switching views preserves its scroll position. */}
        <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0,
          visibility: settingsOpen ? 'hidden' : 'visible' }}>
        {/* Header with sort toggle */}
        <div
          className="fleet-agents-header"
          onPointerDown={(e) => stopEventPropagation(e)}
        >
          <span className="fleet-agents-unread-dot" />
          <span className="fleet-agents-row-controls" />
          <span className="fleet-agents-col-name fleet-agents-sort-header"
            onPointerUp={(e) => { e.stopPropagation(); if (sortKey === 'name') setSortAsc(p => !p); else { setSortKey('name'); setSortAsc(false) } }}
            style={{ cursor: 'pointer' }}
          >Agent {sortKey === 'name' ? (sortAsc ? '▴' : '▾') : ''}</span>
          <span className="fleet-agents-col-model">Model</span>
          <span className="fleet-agents-col-seen fleet-agents-sort-header"
            onPointerUp={(e) => { e.stopPropagation(); if (sortKey === 'active') setSortAsc(p => !p); else { setSortKey('active'); setSortAsc(false) } }}
            style={{ cursor: 'pointer' }}
          >Active {sortKey === 'active' ? (sortAsc ? '▴' : '▾') : ''}</span>
          <span className="fleet-agents-col-ctx">Ctx</span>
          <span className="fleet-agents-col-task fleet-agents-sort-header"
            onPointerUp={(e) => { e.stopPropagation(); if (sortKey === 'status') setSortAsc(p => !p); else { setSortKey('status'); setSortAsc(false) } }}
            style={{ cursor: 'pointer' }}
          >Task {sortKey === 'status' ? (sortAsc ? '▴' : '▾') : ''}</span>
          <span className="fleet-agents-col-labels">Label</span>
        </div>

        {/* Agent rows — scrollable flat list */}
        {sortedAgents.length === 0 && optimisticAgents.length === 0 ? (
          <div className="fleet-agents-body">
            <div className="fleet-agents-empty">No agents</div>
          </div>
        ) : (
          <Virtuoso
            data={rowItems}
            components={FLEET_AGENTS_VIRTUOSO_COMPONENTS}
            style={{ flex: 1, minHeight: 0 }}
            overscan={240}
            endReached={() => {
              if (!shouldPageMoreAgentRows(rowItems, lastPagedRowCountRef.current)) return
              lastPagedRowCountRef.current = rowItems.length
              void loadNextAgentsPage()
            }}
            itemContent={(_, item) => (
              item.type === 'group' ? (
                <button className="fleet-agents-group" aria-expanded={!item.folded}
                  onPointerDown={stopEventPropagation}
                  onClick={() => panelGroupOverrides.set({ ...panelGroupOverrides.get(),
                    [shape.id]: { ...panelGroupOverrides.get()[shape.id], [item.key]: !item.folded } })}>
                  {item.folded ? '▸' : '▾'} {item.title} ({item.count})
                </button>
              ) : item.type === 'optimistic' ? (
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

        {/* Footer */}
        <div className="fleet-agents-footer">
          <span>
            <span
              style={{ cursor: 'grab' }}
              onPointerDown={(e) => { e.stopPropagation(); startDrag(e, 'label', 'awake', 'awake', fleetAgentLabelColor('awake')) }}
            >{awakeCount} awake</span>
            {hibernatingCount > 0 && (
              <span style={{ marginLeft: 6 }}>·{' '}
                <span
                  style={{ cursor: 'grab' }}
                  onPointerDown={(e) => { e.stopPropagation(); startDrag(e, 'label', 'hibernating', 'hibernating', fleetAgentLabelColor('hibernating')) }}
                >{hibernatingCount} hibernating</span>
              </span>
            )}
          </span>
          <span className={'fleet-agents-spawn-btns' + (spawnFocused ? ' is-open' : '')} onPointerDown={stopEventPropagation}>
            {spawnFocused && (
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
                className={'fleet-agents-spawn-search' + (spawnInvalid ? ' is-invalid' : '')}
                value={spawnDoc}
                title={spawnTooltip}
                aria-invalid={spawnInvalid || undefined}
                aria-describedby={spawnInvalid ? 'fleet-agents-spawn-error' : undefined}
                autoCapitalize="off"
                autoComplete="off"
                autoCorrect="off"
                name="tlda-fleet-agent-spawn-target"
                spellCheck={false}
                onFocus={() => { setSpawnFocused(true); void refreshMintProjects() }}
                onBlur={(e) => {
                  if (e.currentTarget.closest('.fleet-agents-spawn-btns')?.contains(e.relatedTarget as Node | null)) return
                  setSpawnFocused(false)
                  setDropdownIdx(-1)
                }}
                onChange={(e) => { setSpawnDoc(e.target.value); setSpawnError(''); setSpawnNotice(''); setDropdownIdx(-1); setDropdownDismissed(false) }}
                onKeyDown={(e) => {
                  e.stopPropagation()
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
                placeholder={spawnFocused ? '' : 'mint a new agent'}
              />
              {spawnFocused && <span className="fleet-agents-spawn-ghost"><span style={{ visibility: 'hidden' }}>{spawnDoc}</span>{getGhostCompletion(spawnDoc, projectList, catName, defaultMintProject, spawnModels, defaultSpawnModel, activeOptionSpecs)}</span>}
              {(spawnInvalid || spawnNotice) && (
                <span id="fleet-agents-spawn-error" className={'fleet-agents-spawn-error' + (!spawnInvalid ? ' fleet-agents-spawn-notice' : '')} role={spawnInvalid ? 'alert' : 'status'}>
                  {spawnInvalid ? spawnTooltip : spawnNotice}
                </span>
              )}
            </span>
            <button
              className={'fleet-agents-spawn-btn' + (spawnInvalid ? ' is-disabled' : '')}
              title={spawnTooltip}
              onClick={(e) => {
                e.stopPropagation()
                submitSpawn()
              }}
            >+</button>
          </span>
        </div>
        </div>
      </div>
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
