import { useEffect, useState } from 'react'

import type { UsageLimitedTarget } from '../fleet/usage-limited-target'

type Reply = { ok?: boolean; queued?: boolean; error?: string; reason?: string; action?: string; usage_limit_move?: string | null } | null | undefined
type MoveState = { key: string; state: 'pending' | 'done' | 'error'; message: string }

export type FleetUsageLimitNoticeProps = {
  target: UsageLimitedTarget | null
  loadOffer: (agentId: string) => Promise<Reply>
  move: (agentId: string, account: string) => Promise<Reply>
}

const observationTime = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
})

export function FleetUsageLimitNotice({ target, loadOffer, move }: FleetUsageLimitNoticeProps) {
  const [offer, setOffer] = useState<{ key: string; account: string } | null>(null)
  // Why no account can be offered, when the owning daemon says so: an agent
  // with no recorded account has no known current account to move away from.
  const [offerError, setOfferError] = useState<{ key: string; message: string } | null>(null)
  const [moveState, setMoveState] = useState<MoveState | null>(null)
  const targetId = target?.id
  const targetKey = target ? `${target.id}\n${target.at}` : ''
  useEffect(() => {
    if (!targetId) return
    let live = true
    loadOffer(targetId).then(reply => {
      if (!live) return
      setOffer(reply?.usage_limit_move && reply.ok !== false ? { key: targetKey, account: reply.usage_limit_move } : null)
      setOfferError(reply?.ok === false && reply.error ? { key: targetKey, message: reply.error } : null)
    }).catch(() => { if (live) { setOffer(null); setOfferError(null) } })
    return () => { live = false }
  }, [targetKey, targetId, loadOffer])

  // A successful restart can clear the refusal before the move reply arrives.
  const activeMove = !target || moveState?.key === targetKey ? moveState : null
  if (!target && (!activeMove || activeMove.state === 'error')) return null
  const account = target && offer?.key === targetKey ? offer.account : null
  const noOffer = target && offerError?.key === targetKey ? offerError.message : null
  const observed = target ? Date.parse(target.at) : NaN

  const trigger = async () => {
    if (!target || !account || (activeMove && activeMove.state !== 'error')) return
    const pending: MoveState = { key: targetKey, state: 'pending', message: `Moving ${target.name} to ${account}…` }
    setMoveState(pending)
    const finish = (state: 'done' | 'error', message: string) =>
      setMoveState(current => current === pending ? { key: targetKey, state, message } : current)
    try {
      const reply = await move(target.id, account)
      if (reply?.ok === true) {
        finish('done', reply.action === 'unchanged' ? `${target.name} is already on ${account}` : `${target.name} restarted on ${account}`)
      } else {
        finish('error', reply?.queued ? 'queued' : reply?.error || reply?.reason || 'move-account returned no result')
      }
    } catch (err) {
      finish('error', err instanceof Error ? err.message : String(err || 'move-account failed'))
    }
  }

  return (
    <div className={'fleet-dead-agent-notice' + (activeMove?.state === 'error' ? ' fleet-dead-agent-notice-error' : '')}>
      {target && (
        <span>
          {target.name} hit its usage limit. {Number.isFinite(observed)
            ? <>Observed <time dateTime={target.at}>{observationTime.format(observed)}</time>.</>
            : 'Observation time unknown.'} Reset time unknown.
        </span>
      )}
      {account && (!activeMove || activeMove.state === 'error') && (
        <>
          <span>Remaining usage on {account} is unknown.</span>
          <span
            className="fleet-dead-reanimate"
            role="button"
            tabIndex={0}
            onPointerUp={e => {
              e.stopPropagation()
              if (e.button === 0) void trigger()
            }}
            onKeyDown={e => {
              if (e.key !== 'Enter' && e.key !== ' ') return
              e.preventDefault()
              e.stopPropagation()
              if (!e.repeat) void trigger()
            }}
          >move to {account}?</span>
        </>
      )}
      {!account && !activeMove && noOffer && <span className="fleet-dead-reanimate-status">No account move can be offered: {noOffer}</span>}
      {activeMove && <span className="fleet-dead-reanimate-status">{activeMove.message}</span>}
    </div>
  )
}
