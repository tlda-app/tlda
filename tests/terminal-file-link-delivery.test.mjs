import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import { detectAttachments } from '../shared/message-processing.mjs'
import { hasExplicitLocalFileLink } from '../shared/chat-local-link-safety.mjs'
import { resolveActivityFileLinks, buildDaemonActivityRecord } from '../server/lib/daemon-activity-ingest.mjs'
import { convertChatEvent } from '../src/fleet/convert-chat-event.mjs'
import { renderActivityGroup } from '../src/fleet/activity-render.mjs'
import { eventUpdateFields } from '../src/fleet/event-update.mjs'
import { activityRenderCacheIdentity } from '../src/fleet/view-result.mjs'

test('terminal file link retains its label, sender path and uploaded address through the activity renderer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'terminal-link-'))
  try {
    const path = join(dir, 'examples.md')
    writeFileSync(path, '# Intended document\n')
    const text = `[Example search](${path}) saved and checked.`
    const original = { agent_id: 'fleet:writer', tool: '_text', arg: text }
    let calls = 0
    const resolved = await resolveActivityFileLinks(original, async params => {
      calls++
      assert.equal(params.agent_id, 'fleet:writer')
      assert.equal(params.text, text)
      const detected = detectAttachments(params.text, dir)
      detected.inlineAttachments[0].url = '/api/file?path=%2Fuploads%2Fexamples.md'
      return detected
    })
    assert.equal(calls, 1)
    const event = { ...buildDaemonActivityRecord(resolved), id: 123 }
    const item = convertChatEvent(event)
    const html = renderActivityGroup([item], {
      agentLabel: id => id, getNickClass: () => '', getAgents: () => [],
      renderMarkdown: text => text,
    })
    const doc = new JSDOM(html).window.document
    const link = doc.querySelector('a[data-url]')
    assert.ok(link, html)
    assert.match(link.textContent, /Example search/)
    assert.equal(link.getAttribute('href'), '/api/file?path=%2Fuploads%2Fexamples.md')
    assert.equal(link.dataset.path, path)
    assert.match(doc.body.textContent, /saved and checked/)
    assert.equal(doc.querySelector(`a[href="${path}"]`), null)
    assert.equal(event.id, 123)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('ordinary prose, quoted file examples, workspace and document routes do not request an upload', async () => {
  for (const arg of ['hello', '`[example](/tmp/example.md)`', '```md\n[x](/tmp/x.md)\n```', '[deck](/?project=deck)', '[place](/docs/deck/app/a.html#title)', '[file](/api/file?path=%2Fuploads%2Fa.md)']) {
    assert.equal(hasExplicitLocalFileLink(arg), false, arg)
    const msg = { tool: '_text', arg }
    assert.equal(await resolveActivityFileLinks(msg, () => { throw Error('unexpected upload') }), msg)
  }
})

test('correcting a terminal reference updates the text that its activity card reads', () => {
  const fields = eventUpdateFields({ id: 123, text: '{{att:0}} saved.', inline_attachments: [], metadata_patch: { tool: '_text', arg: '{{att:0}} saved.' } })
  assert.equal(fields._text, '{{att:0}} saved.')
  assert.equal(fields._toolArg, fields._text)
  assert.notEqual(activityRenderCacheIdentity({ _dbId: 123, _isText: true, _text: 'old local link' }), activityRenderCacheIdentity({ _dbId: 123, _isText: true, ...fields }))
})
