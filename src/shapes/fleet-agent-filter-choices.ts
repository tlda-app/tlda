import {
  buildFleetAgentFilter,
  buildFleetDmFilter,
} from '../../shared/filter-semantics.mjs'

export type FleetAgentFilterChoiceMode = 'dm' | 'agent'
export type FleetChatDefaultMode = 'dm-chat' | 'dm-quiet' | 'dm' | 'agent'
export type FleetChatTrafficMode = 'normal' | 'quiet' | 'chat'

export type FleetFilterUpdate = {
  filter: [string, string][][]
  trafficMode: FleetChatTrafficMode
}

export function fleetChatTargetForMode(
  humanLabel: string,
  agentLabel: string,
  mode: FleetChatDefaultMode = 'dm',
): FleetFilterUpdate {
  if (!agentLabel) return { filter: [], trafficMode: 'normal' }
  const filter = mode === 'agent'
    ? buildFleetAgentFilter(agentLabel) as [string, string][][]
    : buildFleetDmFilter(humanLabel, agentLabel) as [string, string][][]
  const trafficMode: FleetChatTrafficMode =
    mode === 'dm-quiet' ? 'quiet'
    : mode === 'dm-chat' ? 'chat'
    : 'normal'
  return { filter, trafficMode }
}

export function fleetAgentFilterChoiceUpdate(
  humanLabel: string,
  label: string,
  mode: FleetAgentFilterChoiceMode,
  preserveTrafficMode?: FleetChatTrafficMode,
): FleetFilterUpdate {
  const filter = mode === 'dm'
    ? buildFleetDmFilter(humanLabel, label) as [string, string][][]
    : buildFleetAgentFilter(label) as [string, string][][]
  const trafficMode: FleetChatTrafficMode = mode === 'dm' && preserveTrafficMode ? preserveTrafficMode : 'normal'
  return { filter, trafficMode }
}
