// The typed card has its own decision control. No terminal key is sent.
export function renderReviewedAction(m, esc, time, viewerIsHuman) {
  const { manifest, state, digest, decision, claim, result } = m._reviewedAction
  const guidance = manifest.kind === 'guidance'
  const { destination, source } = manifest
  const target = guidance
    ? [destination.machine, ...destination.targets].join(' · ')
    : [source.project, source.revision, destination.checkout, destination.remote, destination.url, destination.ref].join(' · ')
  const states = {
    pending: 'Awaiting decision', allowed: 'Allowed once · waiting to start',
    declined: 'Declined · nothing ran', stale: 'Changed since review · nothing ran. Review new diff.',
    running: guidance ? 'Applying… · outcome unconfirmed' : 'Publishing… · outcome unconfirmed',
    applied: 'Applied', pushed: 'Pushed · live page not yet verified',
    unknown: 'Outcome unknown · approval consumed', partial: 'Partial result · approval consumed',
  }
  const actions = state === 'pending' && viewerIsHuman
    ? '<button type="button" data-review-decision="allow">Allow once</button> <button type="button" data-review-decision="decline">Decline</button>' : ''
  return `<div class="chat-line" data-msg-id="${esc(m._dbId)}"><span class="chat-ts">${time}</span>
    <div class="lifecycle-card lc-attention" data-reviewed-kind="${esc(manifest.kind)}" data-reviewed-digest="${esc(digest)}">
    <strong>${guidance ? 'Agent wants to apply guidance' : 'Agent wants to publish a course item'}</strong>
    <div>${esc(target)}</div><details><summary>${guidance ? 'Show diff' : 'Show changes'}</summary>
    <pre>${esc(JSON.stringify(manifest, null, 2))}</pre></details>
    <div role="status">${esc(states[state] || 'Unrecognized operation status')}${decision ? ' · operator ' + esc(decision.at) : ''}</div>
    ${claim ? '<div>Writer ' + esc(claim.writer) + ' · ' + esc(claim.at) + '</div>' : ''}
    ${result ? '<div>' + esc(result.stage) + ' · ' + esc(result.at) + '</div><pre>' + esc(JSON.stringify(result.effects, null, 2)) + '</pre>' : ''}
    ${m._reviewedAction.observedDigest ? '<div>Observed digest ' + esc(m._reviewedAction.observedDigest) + '</div>' : ''}
    ${actions}</div></div>`
}

export async function clickReviewedDecision(button, request = fetch) {
  const card = button.closest('[data-reviewed-kind]')
  const id = card.closest('[data-msg-id]').dataset.msgId
  const status = card.querySelector('[role=status]')
  const controls = [...card.querySelectorAll('[data-review-decision]')]
  controls.forEach(control => { control.disabled = true })
  try {
    const response = await request('/api/fleet/reviewed-actions/' + encodeURIComponent(id) + '/decide', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: card.dataset.reviewedKind, digest: card.dataset.reviewedDigest, decision: button.dataset.reviewDecision }),
    })
    const result = await response.json()
    if (!response.ok) throw new Error(result.error || 'Decision refused')
    if (result.changed && result.state === 'allowed') status.textContent = 'Allowed once · waiting to start'
    else if (result.state === 'declined') status.textContent = 'Declined · nothing ran'
    else status.textContent = 'Already decided · ' + result.state
    controls.forEach(control => control.remove())
  } catch (error) {
    status.textContent = 'Decision unconfirmed · ' + error.message
    controls.forEach(control => { control.disabled = false })
  }
}
