import {
  FLEET_TEAM_FROM_ROLE,
  FLEET_TEAM_TO_ROLE,
} from '../../shared/filter-semantics.mjs'

export type FleetPillDropFilter = [string, string][][]

export function fleetFilterForPillDrop(
  pillType: string | undefined,
  value: string,
): FleetPillDropFilter {
  if (!value) return []
  if (pillType === 'team') {
    return [
      [[FLEET_TEAM_TO_ROLE, value]],
      [[FLEET_TEAM_FROM_ROLE, value]],
    ]
  }
  return [
    [['to', value]],
    [['from', value]],
  ]
}

// One filter as a set of clauses, each a set of terms: `to:x | from:x` and
// `from:x | to:x` address the same conversation.
function filterSetKey(filter: FleetPillDropFilter) {
  return filter.map(clause => clause.map(([role, label]) => `${role}\0${label}`).sort().join('\n')).sort().join('\n\n')
}

/** The first of `chats` addressed exactly as `filter` is, whatever its clause order. */
export function chatWithFilter<T extends { props?: unknown }>(chats: T[], filter: FleetPillDropFilter): T | null {
  const key = filterSetKey(filter)
  return chats.find(chat => filterSetKey(((chat.props as { filter?: FleetPillDropFilter } | undefined)?.filter) || []) === key) || null
}
