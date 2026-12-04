// Which seat a mint lands on, and what the seat-usage policy says about it, from
// a daemon's held reading. rpcMint enforces this; the `seat-usage` RPC answers it
// for a caller asking before it reserves anything. Same function, same answer.
import { seatMintVerdict } from '../shared/spawn-model-options.mjs'

// The seat a planned mint lands on: its harness, and for Claude the account it
// bills (none: the lane's login in place), or for agy non-Gemini models the 3p
// ("Claude and GPT models") quota group. A bot has no seat.
export function mintSeatOf(plan) {
  const harness = plan?.explicitKind || plan?.modelSpec?.harness || null
  if (!harness || harness === 'bot') return null
  if (harness === 'agy' && plan?.modelSpec?.id && !/^gemini/i.test(String(plan.modelSpec.id))) {
    return { harness: 'agy', account: '3p' }
  }
  return { harness, account: harness === 'claude' ? (plan.mintClaudeCenter ?? null) : null }
}

// A seat with no reading gives no verdict: an unread seat never refuses.
export function mintSeatVerdictFrom(plan, heldSeats, { force = false, now = Date.now() } = {}) {
  const seat = mintSeatOf(plan)
  if (!seat) return { seat: null, verdict: null }
  const reading = (heldSeats || []).find(s => s.harness === seat.harness && (s.account || null) === seat.account) || null
  const seatTag = seat.account
    ? (seat.harness === 'claude' ? ` (claude account ${seat.account})` : ` (${seat.harness} ${seat.account})`)
    : ''
  const label = `${plan.modelSpec?.alias || plan.modelSpec?.id || seat.harness}'s${seatTag}`
  return { seat, verdict: seatMintVerdict(reading, { force, label, now }) }
}
