import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { marked } from 'marked'
import { convertChatEvents } from '../src/fleet/convert-chat-event.mjs'
import { projectViewResults, activityRenderCacheIdentity } from '../src/fleet/view-result.mjs'
import { renderActivityGroup, dedupTools } from '../src/fleet/activity-render.mjs'
import { createFilterSubscriptions } from '../server/lib/filter-subscriptions.mjs'

const agent = 'fleet:watched'
const receipt = (id = 'one') => ({ id: `receipt-${id}`, type: 'activity', from: agent, recipients: [agent],
  metadata: { tool: 'tlda/view', status: 'completed', correlationId: `call-${id}`,
    prettyResult: `Started document-view for fixture.\nmailbox_id: mailbox:${id}\nPreparing selected views.` } })
const completion = (id = 'one', status = 'completed') => ({ id: `completion-${id}`, type: 'chat', from: agent,
  recipients: [agent], text: 'mailbox completion', metadata: {
    type: 'mailbox_complete', mailbox_kind: 'document-view', mailbox_id: `mailbox:${id}`, status,
    detail: { message: `![first](image#0)\n\n![second](image#1)\n\nrevision ${id} · build ${id}\n${'measured text\n'.repeat(20)}`,
      error: 'requested slide failed' },
    inline_attachments: [0, 1].map(n => ({ id: n, type: 'file', name: `${n}.png`, mimeType: 'image/png',
      url: `https://example.test/${id}/${n}.png` })),
  } })
const ctx = { agentLabel: id => id, getNickClass: () => '', getAgents: () => [], getTasks: () => [],
  renderMarkdown: text => marked.parse(text), langFromFilePath: () => '', highlightSyntax: text => text, preambleMacros: {} }
const project = rows => projectViewResults(convertChatEvents(rows))

test('watched-agent receipt becomes a completed tool card and invalidates cached pending HTML', async () => {
  const subscriptions = createFilterSubscriptions({ getAgentsByIds: async () => [{ id: agent, labels: [] }], loadMembershipSpans: async () => [] })
  subscriptions.subscribe({}, 'watch-agent', [[['from', agent]]])
  assert.equal((await subscriptions.match(receipt())).length, 1)
  assert.equal((await subscriptions.match(completion())).length, 1, 'existing self-addressed completion is already visible')
  const cache = new Map()
  const render = rows => {
    const items = project(rows)
    const key = items.map(activityRenderCacheIdentity).join(',')
    if (!cache.has(key)) cache.set(key, renderActivityGroup(items, ctx))
    return { items, html: cache.get(key), key }
  }
  const pending = render([receipt()])
  assert.equal(pending.items[0]._toolStatus, 'started')
  assert.match(pending.html, /Preparing selected views/)
  const ready = render([receipt(), completion()])
  assert.equal(ready.items.length, 1)
  assert.equal(ready.items[0]._dbId, pending.items[0]._dbId, 'same originating row')
  assert.equal(ready.items[0]._toolStatus, 'completed')
  assert.notEqual(ready.key, pending.key, 'same row ID must not retain cached receipt')
  const document = new JSDOM(ready.html).window.document
  assert.equal(document.querySelectorAll('img').length, 2)
  assert.equal(document.querySelectorAll('.code-collapsed img').length, 0, 'screenshots are outside the text fold')
  assert.match(document.body.textContent, /revision one · build one/)
  assert.doesNotMatch(document.body.textContent, /Preparing selected views/)
})

test('completion renders without receipt, then folds into receipt on backfill; history is identical', () => {
  const standalone = project([completion()])
  assert.equal(new JSDOM(renderActivityGroup(standalone, ctx)).window.document.querySelectorAll('img').length, 2)
  const backfill = project([completion(), receipt()])
  const history = project([receipt(), completion()])
  assert.equal(backfill.length, 1)
  assert.equal(renderActivityGroup(backfill, ctx), renderActivityGroup(history, ctx))
})

test('failures replace pending text; different captures stay separate and originals remain immutable', () => {
  const original = [receipt('one'), completion('one'), receipt('two'), completion('two', 'failed')]
  const saved = JSON.stringify(original)
  const rows = project(original)
  assert.equal(dedupTools(rows).length, 2, 'view calls with the same arguments are different captures')
  const document = new JSDOM(renderActivityGroup(rows, ctx)).window.document
  assert.match(document.body.textContent, /requested slide failed/)
  assert.match(document.body.textContent, /revision one/)
  assert.equal(document.querySelectorAll('img').length, 2)
  assert.equal(JSON.stringify(original), saved)
})

test('projection never joins another agent or fetches results absent from the watched stream', () => {
  const stranger = { ...completion(), from: 'fleet:other' }
  const rows = project([receipt(), stranger])
  assert.equal(rows.length, 2)
  assert.equal(rows[0]._toolStatus, 'started')
  assert.equal(project([receipt()])[0]._toolStatus, 'started')
})

test('the harness completion marker does not mark a pending async view done or add a second card', () => {
  const marker = { ...receipt(), id: 'marker', metadata: { ...receipt().metadata, prettyResult: undefined } }
  const pending = project([receipt(), marker])
  assert.equal(pending.length, 1)
  assert.equal(pending[0]._toolStatus, 'started')
  assert.equal(project([receipt(), marker, completion()]).length, 1)
})
