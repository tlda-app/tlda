import { useEffect, useState } from 'react'

import type { UsageLimitedTarget } from '../fleet/usage-limited-target'
import { usageLimitPeriod, usageLimitReset } from '../fleet/usage-limit-text'

type Reply = { ok?: boolean; queued?: boolean; error?: string; reason?: string; action?: string; usage_limit_move?: string | null } | null | undefined
type MoveState = { key: string; state: 'pending' | 'done' | 'error'; message: string }

export type FleetUsageLimitNoticeProps = {
  target: UsageLimitedTarget | null
  loadOffer: (agentId: string) => Promise<Reply>
  move: (agentId: string, account: string) => Promise<Reply>
}

// Local time, with the date only when it is not the day of `reference`.
const clockTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })
const datedTime = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
function localTime(ms: number, reference: number) {
  return (new Date(ms).toDateString() === new Date(reference).toDateString() ? clockTime : datedTime).format(ms)
}

export function FleetUsageLimitNotice({ target, loadOffer, move }: FleetUsageLimitNoticeProps) {
  const [offer, setOffer] = useState<{ key: string; account: string } | null>(null)
  // Why no account can be offered, when the owning daemon says so: an agent
  // with no recorded account has no known current account to move away from.
  const [offerError, setOfferError] = useState<{ key: string; message: string } | null>(null)
  const [moveState, setMoveState] = useState<MoveState | null>(null)
  // "Today" for the observation's date, fixed when the notice first shows.
  const [shownAt] = useState(() => Date.now())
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
  const period = target ? usageLimitPeriod(target.text) : null
  const reset = target ? usageLimitReset(target.text, target.at) : null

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

  // One paragraph, written from what is known: who, when, when it resets,
  // and the move on offer.
  return (
    <div className={'fleet-dead-agent-notice fleet-usage-limit-notice' + (activeMove?.state === 'error' ? ' fleet-dead-agent-notice-error' : '')}>
      {target && (
        <>
          {target.name} hit its {period ? `${period} ` : ''}usage limit
          {Number.isFinite(observed) && <> at <time dateTime={target.at}>{localTime(observed, shownAt)}</time></>}
          {reset?.kind === 'time'
            ? <>; it resets at <time dateTime={new Date(reset.atMs).toISOString()}>{localTime(reset.atMs, observed)}</time>.</>
            : reset?.kind === 'stated'
              ? <>; Claude says it resets {reset.text}.</>
              : <>; its reset time was not stated.</>}
        </>
      )}
      {account && (!activeMove || activeMove.state === 'error') && (
        <>
          {' '}You can{' '}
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
          >move it to {account}</span>
          {' '}now; remaining usage on {account} is unknown.
        </>
      )}
      {!account && !activeMove && noOffer && <> <span className="fleet-dead-reanimate-status">No account move can be offered: {noOffer}</span></>}
      {activeMove && <> <span className="fleet-dead-reanimate-status">{activeMove.message}</span></>}
    </div>
  )
}
