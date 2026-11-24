import { useEffect, useState } from 'react'

import type { UsageLimitedTarget } from '../fleet/usage-limited-target'

// The dead-agent notice's usage-limit variant: the same element and classes,
// offering to move a usage-limited Claude agent to another account. The server
// names the account (agent-accounts with usage_limit_move) or names none, and
// then nothing is shown: no Claude-native session, or no other account with
// usage. The click is the agents panel's move-account: hibernate, then resume
// the same session on that account.

type Reply = { ok?: boolean; queued?: boolean; error?: string; reason?: string; usage_limit_move?: string | null } | null | undefined
type MoveState = { state: 'pending' | 'done' | 'error'; message?: string }

export type FleetUsageLimitNoticeProps = {
  target: UsageLimitedTarget | null
  loadOffer: (agentId: string) => Promise<Reply>
  move: (agentId: string, account: string) => Promise<Reply>
}

export function FleetUsageLimitNotice({ target, loadOffer, move }: FleetUsageLimitNoticeProps) {
  // Both are keyed by the limit they answer (agent and refusal time), so a new
  // target or a new limit never shows an answer given for another.
  const [offer, setOffer] = useState<null | { key: string; agentId: string; name: string; account: string }>(null)
  const [moveState, setMoveState] = useState<null | (MoveState & { key: string })>(null)
  const targetId = target?.id || ''
  const targetAt = target?.at || ''
  const targetName = target?.name || ''
  const targetKey = target ? `${targetId}\n${targetAt}` : ''
  useEffect(() => {
    if (!targetKey) return
    let live = true
    loadOffer(targetId).then((reply) => {
      if (live) setOffer(reply?.usage_limit_move ? { key: targetKey, agentId: targetId, name: targetName, account: reply.usage_limit_move } : null)
    }).catch(() => { if (live) setOffer(null) /* no offer: the composer stays as it is */ })
    return () => { live = false }
  }, [targetKey, targetId, targetName, loadOffer])
  const activeMove = offer && moveState?.key === offer.key ? moveState : null
  // A move in flight or finished keeps its line after its limit clears: the
  // move's own lifecycle event is what clears it.
  if (!offer || (offer.key !== targetKey && (!activeMove || activeMove.state === 'error'))) return null
  const pending = activeMove?.state === 'pending'
  const trigger = () => {
    if (pending || activeMove?.state === 'done') return
    const key = offer.key
    setMoveState({ key, state: 'pending' })
    move(offer.agentId, offer.account).then((reply) => {
      if (reply?.ok === true) setMoveState({ key, state: 'done', message: `restarted on ${offer.account}` })
      else if (reply?.queued) setMoveState({ key, state: 'error', message: 'queued' })
      else setMoveState({ key, state: 'error', message: reply?.error || reply?.reason || 'move-account returned no result' })
    }).catch((err: unknown) => {
      setMoveState({ key, state: 'error', message: err instanceof Error ? err.message : String(err || 'move-account failed') })
    })
  }
  return (
    <div className={'fleet-dead-agent-notice' + (activeMove?.state === 'error' ? ' fleet-dead-agent-notice-error' : '')}>
      <span>{offer.name} hit its usage limit</span>
      {activeMove?.state !== 'done' && (
        <span
          className={'fleet-dead-reanimate' + (pending ? ' is-pending' : '')}
          role="button"
          onPointerUp={(e) => {
            e.stopPropagation()
            trigger()
          }}
        >{pending ? 'moving...' : `move to ${offer.account}?`}</span>
      )}
      {activeMove?.message && <span className="fleet-dead-reanimate-status">{activeMove.message}</span>}
    </div>
  )
}
