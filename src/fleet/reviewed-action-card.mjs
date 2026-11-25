// The typed card has its own decision control. No terminal key is sent.
export function renderReviewedAction(m, esc, time, viewerIsHuman) {
  const { manifest, state, digest, decision, claim, result } = m._reviewedAction
  const guidance = manifest.kind === 'guidance'
  const { destination, source } = manifest
  const target = guidance
    ? [
        destination.machine,
        destination.targets.length === 1 ? destination.targets[0] : destination.targets.length + ' harness targets',
      ].join(' · ')
    : [
        source.project,
        source.revision || 'Output tree ' + manifest.tree,
        destination.checkout,
        destination.remote,
        destination.url,
        destination.ref,
        ...(destination.pages || []).slice(0, 2),
        ...(destination.pages?.length > 2 ? ['+' + (destination.pages.length - 2) + ' pages'] : []),
      ].join(' · ')
  const states = {
    pending: 'Awaiting decision',
    allowed: 'Allowed once · waiting to start',
    declined: 'Declined · nothing ran',
    stale: 'Changed since review · nothing ran. Review new diff.',
    running: guidance ? 'Applying… · outcome unconfirmed' : 'Publishing… · outcome unconfirmed',
    applied: 'Applied',
    pushed: 'Pushed · live page not yet verified',
    reconciled: 'Current state verified · original approval consumed',
    unknown: 'Outcome unknown · approval consumed',
    partial: 'Partial result · approval consumed',
  }
  const actions =
    state === 'pending' && viewerIsHuman
      ? '<button type="button" data-review-decision="allow">Allow once</button> <button type="button" data-review-decision="decline">Decline</button>'
      : ''
  return `<div class="chat-line" data-msg-id="${esc(m._dbId)}"><span class="chat-ts">${time}</span>
    <div class="lifecycle-card lc-attention" data-reviewed-kind="${esc(manifest.kind)}" data-reviewed-digest="${esc(digest)}">
    <strong>${guidance ? 'Agent wants to apply guidance' : 'Agent wants to publish a course item'}</strong>
    <div>${esc(target)}</div><details><summary data-review-summary>${guidance ? 'Show diff' : 'Show changes'}</summary>
    <div data-review-changes></div></details>
    <div role="status">${esc(states[state] || 'Unrecognized operation status')}${decision ? ' · operator ' + esc(decision.at) : ''}</div>
    ${claim ? '<div>Writer ' + esc(claim.writer) + ' · ' + esc(claim.at) + '</div>' : ''}
    ${m._reviewedAction.pushHead ? '<div>Reviewed push head ' + esc(m._reviewedAction.pushHead.head) + '</div>' : ''}
    ${result ? '<div>' + esc(result.stage) + ' · ' + esc(result.at) + '</div><pre>' + esc(JSON.stringify(result.effects, null, 2)) + '</pre>' : ''}
    ${m._reviewedAction.observedDigest ? '<div>Observed digest ' + esc(m._reviewedAction.observedDigest) + '</div>' : ''}
    ${m._reviewedAction.reconciliation ? '<div>Observed ' + esc(m._reviewedAction.reconciliation.at) + ' · previous ' + esc(m._reviewedAction.reconciliation.previousState) + '</div><pre>' + esc(JSON.stringify(m._reviewedAction.reconciliation.observation, null, 2)) + '</pre>' : ''}
    ${m._reviewedAction.differences?.length ? '<pre>' + esc(JSON.stringify(m._reviewedAction.differences, null, 2)) + '</pre>' : ''}
    ${actions}</div></div>`
}

// Expand on demand. Incoming chat traffic never serializes the complete
// diff anew just to display a collapsed card.
export function showReviewChanges(details, manifest) {
  const body = details.querySelector('[data-review-changes]')
  if (!body || body.childElementCount) return
  const document = body.ownerDocument
  function add(tag, content, container = body) {
    const el = document.createElement(tag)
    el.textContent = content
    container.append(el)
    return el
  }
  add(
    'pre',
    JSON.stringify({ source: manifest.source, destination: manifest.destination, prior: manifest.prior }, null, 2)
  )
  if (manifest.kind === 'course') {
    add(
      'p',
      'Reviewed tree ' +
        manifest.tree +
        ' · ' +
        (manifest.commit?.existing
          ? 'pending commit ' + manifest.commit.existing
          : 'commit parent ' + manifest.prior.head)
    )
    for (const commit of manifest.pendingCommits)
      add('pre', 'Pending commit ' + commit.commit + '\n' + JSON.stringify(commit.changes, null, 2))
  }
  for (const change of manifest.changes) {
    const item = add('details', '')
    add(
      'summary',
      change.move ? 'Move ' + change.move + ' → ' + change.to : [change.status, change.path].filter(Boolean).join(' '),
      item
    )
    add('pre', JSON.stringify(change, null, 2), item)
    for (const [label, entry] of [
      ['Before', change.before],
      ['After', change.after],
    ]) {
      const text = manifest.texts?.[entry?.sha256]
      if (typeof text === 'string') {
        add('strong', label, item)
        add('pre', text, item)
      }
    }
  }
}

export function handleReviewedCardClick(event, rows, fleetApi, request = fetch) {
  const summary = event.target.closest('[data-review-summary]')
  if (summary) {
    const id = summary.closest('[data-msg-id]').dataset.msgId
    const row = rows.find((message) => String(message._dbId) === id)
    if (row?._reviewedAction) showReviewChanges(summary.parentElement, row._reviewedAction.manifest)
    return true
  }
  const button = event.target.closest('[data-review-decision]')
  if (!button) return false
  event.stopPropagation()
  return clickReviewedDecision(button, (path, init) => request(fleetApi + path, init))
}

async function clickReviewedDecision(button, request = fetch) {
  const card = button.closest('[data-reviewed-kind]')
  const id = card.closest('[data-msg-id]').dataset.msgId
  const status = card.querySelector('[role=status]')
  const controls = [...card.querySelectorAll('[data-review-decision]')]
  controls.forEach((control) => {
    control.disabled = true
  })
  try {
    const response = await request('/api/fleet/reviewed-actions/' + encodeURIComponent(id) + '/decide', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: card.dataset.reviewedKind,
        digest: card.dataset.reviewedDigest,
        decision: button.dataset.reviewDecision,
      }),
    })
    const result = await response.json()
    if (!response.ok) throw new Error(result.error || 'Decision refused')
    if (result.changed && result.state === 'allowed') status.textContent = 'Allowed once · waiting to start'
    else if (result.state === 'declined') status.textContent = 'Declined · nothing ran'
    else status.textContent = 'Already decided · ' + result.state
    controls.forEach((control) => control.remove())
  } catch (error) {
    status.textContent = 'Decision unconfirmed · ' + error.message
    controls.forEach((control) => {
      control.disabled = false
    })
  }
}
