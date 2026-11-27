import {
  fleetFilterLabels,
} from '../../shared/filter-semantics.mjs'
import { fleetFilterForPillDrop } from './fleet-pill-drop-filter.ts'

export type FleetFilterDropRole = 'to' | 'from' | 'replace' | 'send' | 'group'
export type FleetFilterPreview = [string, string][][]

export type FleetFilterDropPreviewState = {
  toPreview: FleetFilterPreview | null
  fromPreview: FleetFilterPreview | null
  replacePreview: FleetFilterPreview | null
  sendTargetsPreview: string[] | null
  groupPreview: FleetFilterPreview | null
  activePaneRole: FleetFilterDropRole | null
}

export type FleetDropCommit =
  | { kind: 'sendTargets', targets: string[] }
  | { kind: 'filter', preview: FleetFilterPreview, clearSendTargets: boolean }

export type FleetFilterDropBounds = {
  x: number
  y: number
  w: number
  h: number
}

/** Live zone rects, all in one frame, as published by the open overlay. */
export type FleetDropZoneRects = Partial<Record<FleetFilterDropRole, FleetFilterDropBounds | null | undefined>>

/**
 * Release-point role resolution (fast-release repair): the drop location wins
 * over any hover-published role, so a fast release without hover-settle (role
 * null) or with a stale hovered role can never commit the wrong zone. Missing
 * rects, a missing point, or a point outside every zone refuses the commit
 * (null) instead of guessing a role.
 */
export function resolveReleaseRole(
  zoneRects: FleetDropZoneRects | null | undefined,
  point: { x: number; y: number } | null | undefined,
): FleetFilterDropRole | null {
  if (!zoneRects || !point) return null
  return hitTestFleetDropZone(zoneRects, point)
}

/**
 * Convert published client-frame zone rects into an editor's page frame, so
 * page-space release points hit-test exactly. Rects and point must agree on
 * the editor whose camera does the conversion.
 */
export function dropZoneRectsToPage(
  screenToPage: (x: number, y: number) => { x: number; y: number },
  zoneRects: FleetDropZoneRects | null | undefined,
): FleetDropZoneRects | null {
  if (!zoneRects) return null
  const out: FleetDropZoneRects = {}
  for (const [zone, r] of Object.entries(zoneRects)) {
    if (!r) continue
    const a = screenToPage(r.x, r.y)
    const b = screenToPage(r.x + r.w, r.y + r.h)
    out[zone as FleetFilterDropRole] = {
      x: Math.min(a.x, b.x), y: Math.min(a.y, b.y),
      w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y),
    }
  }
  return out
}

export function filterPreviewForDropRole(
  state: FleetFilterDropPreviewState,
  role: FleetFilterDropRole | null,
): FleetFilterPreview | null {
  if (role === 'replace') return state.replacePreview
  if (role === 'to') return state.toPreview
  if (role === 'from') return state.fromPreview
  if (role === 'group') return state.groupPreview
  // SEND commits a send list, never a filter: no filter preview for it, so
  // SEE falls back to the unchanged current filter.
  return null
}

/**
 * Resolve what a drop in `role` commits: a send list (SEND), a filter-only
 * write (TO/FROM), or a filter write that resets any explicit send list to
 * derived routing (GROUP/DM conversation switches). Null commits nothing.
 */
export function resolveDropCommit(
  state: FleetFilterDropPreviewState,
  role: FleetFilterDropRole | null,
): FleetDropCommit | null {
  if (role === 'send') {
    return state.sendTargetsPreview ? { kind: 'sendTargets', targets: state.sendTargetsPreview } : null
  }
  const preview = filterPreviewForDropRole(state, role)
  if (!preview) return null
  return { kind: 'filter', preview, clearSendTargets: role === 'group' || role === 'replace' }
}

/** Simplify a DNF expression: dedup within groups, dedup identical groups, absorption */
export function simplifyDnf(dnf: [string, string][][]): [string, string][][] {
  // Dedup within each AND group
  let groups = dnf.map(g => {
    const seen = new Set<string>()
    return g.filter(([r, l]) => {
      const key = `${r}\0${l}`
      if (seen.has(key)) return false
      seen.add(key); return true
    })
  })
  // Dedup identical OR groups
  const seenGroups = new Set<string>()
  groups = groups.filter(g => {
    const key = g.map(([r, l]) => `${r}\0${l}`).sort().join('\n')
    if (seenGroups.has(key)) return false
    seenGroups.add(key); return true
  })
  // Absorption: if group A ⊆ group B, drop B (A is less restrictive)
  return groups.filter((g, i) =>
    !groups.some((other, j) => i !== j && other.length < g.length &&
      other.every(([r, l]) => g.some(([gr, gl]) => gr === r && gl === l))))
}

/** Build preview DNF: add a new term at andGroupIdx (AND) or as new OR clause (andGroupIdx < 0) */
export function buildFilterPreview(
  filter: [string, string][][],
  role: string,
  value: string,
  andGroupIdx: number,
): [string, string][][] {
  const newTerm: [string, string] = [role, value]
  if (filter.length === 0) return [[newTerm]]
  // Already exists in the target group?
  if (andGroupIdx >= 0 && filter[andGroupIdx]) {
    if (filter[andGroupIdx].some(([r, l]) => r === role && l === value)) return filter
    const result = filter.map((cl, i) => i === andGroupIdx ? [...cl, newTerm] : cl)
    return simplifyDnf(result)
  }
  // New OR clause
  return simplifyDnf([...filter, [newTerm]])
}

/**
 * GROUP preview: union the current filter with the candidate's conversation
 * (both directions), reusing the existing pill-drop term mapping. Only
 * existing term types, committed through the existing filter path.
 */
export function groupPreviewForDrop(
  filter: FleetFilterPreview,
  pillType: string | undefined,
  value: string,
): FleetFilterPreview {
  if (!value) return filter
  return simplifyDnf([...filter, ...fleetFilterForPillDrop(pillType, value)])
}

/** SEE: the read expression a drop in `role` would leave behind. */
export function seePreviewForRole(
  previews: FleetFilterDropPreviewState,
  role: FleetFilterDropRole | null,
  currentFilter: FleetFilterPreview,
): FleetFilterPreview {
  return filterPreviewForDropRole(previews, role) ?? currentFilter
}

/**
 * Keys (`role\\0label`) of the terms a drop would ADD: preview minus current
 * filter. SEE dashes exactly these; a no-op drop dashes nothing.
 */
export function addedPreviewTerms(
  filter: FleetFilterPreview,
  preview: FleetFilterPreview,
): Set<string> {
  const before = new Set(filter.flatMap(clause => clause.map(([r, l]) => `${r}\0${l}`)))
  const added = new Set<string>()
  for (const clause of preview) {
    for (const [r, l] of clause) {
      const key = `${r}\0${l}`
      if (!before.has(key)) added.add(key)
    }
  }
  return added
}

/** SEND zone display: current recipients plus the held candidate, plain names. */
export function sendZoneNames(sendTargets: string[], candidate: string): string[] {
  if (!candidate) return [...sendTargets]
  return sendTargets.includes(candidate) ? [...sendTargets] : [...sendTargets, candidate]
}

/**
 * GROUP zone display: the filter's current partner labels plus the held
 * candidate. Synthetic `descendant-of:` labels never leak into plain names.
 */
export function groupZoneNames(filter: FleetFilterPreview, candidate: string): string[] {
  const names: string[] = []
  for (const label of fleetFilterLabels(filter)) {
    if (typeof label !== 'string' || !label) continue
    if (label.startsWith('descendant-of:')) continue
    if (!names.includes(label)) names.push(label)
  }
  if (candidate && !names.includes(candidate)) names.push(candidate)
  return names
}

/** ENTER tolerance for R6 zone hit-testing (matches the legacy overlay pad). */
export const FLEET_DROP_ENTER_PAD = 8

// Left column first (preserves the legacy left-first bias), then top-first
// within each column. The DM zone publishes the legacy 'replace' role.
const DROP_ZONE_HIT_ORDER: FleetFilterDropRole[] = ['group', 'replace', 'send', 'to', 'from']

/**
 * R6 zone hit test over live DOM rects. Pure: rects in, zone out. The SEE
 * strip owns no hits — the panes tile beneath it, so a point on the divider
 * band still resolves to a pane (pads overlap; order decides ties).
 */
export function hitTestFleetDropZone(
  rects: Partial<Record<FleetFilterDropRole, FleetFilterDropBounds | null | undefined>>,
  point: { x: number; y: number } | null | undefined,
  pad: number = FLEET_DROP_ENTER_PAD,
): FleetFilterDropRole | null {
  if (!point) return null
  for (const zone of DROP_ZONE_HIT_ORDER) {
    const r = rects[zone]
    if (!r) continue
    if (point.x >= r.x - pad && point.x <= r.x + r.w + pad &&
      point.y >= r.y - pad && point.y <= r.y + r.h + pad) return zone
  }
  return null
}
