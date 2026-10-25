import { isRuntimeAwake } from '../../shared/fleet-runtime-status.mjs'

// Which rows of an `agents-delta` this tab takes. The server broadcasts every
// changed agent to every browser, and after a server restart that is the whole
// agent table: Skip's tab went from 100 agents to 3,384 twelve seconds after a
// restart (2026-10-24) and kept them, so every later reconnect re-read and
// re-rendered all of them. A tab holds what a fresh load gives it: the roster
// pages it has loaded and the agents its filters name. A delta updates those,
// and adds an agent the tab does not hold only when it is a human (presence) or
// an awake AI agent (a new mint appears at once). Hibernating and dead agents
// the tab never loaded come in through the roster pager or a filter lookup.
export function agentDeltaRowsToHold(changed, isHeld) {
  return (changed || []).filter(agent => agent && (
    isHeld(agent.id) || agent.human === true || (!agent.dead && isRuntimeAwake(agent))
  ))
}
