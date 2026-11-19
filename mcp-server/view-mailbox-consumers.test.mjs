import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { marked } from 'marked'
import { JSDOM } from 'jsdom'

// No real agent, configuration, credentials, fleet connection or daemon.
const root = mkdtempSync(join(tmpdir(), 'view-mailbox-consumers-'))
process.env.TLDA_CONFIG_DIR = root
process.env.TLDA_INBOX_REFS_DIR = join(root, 'refs')
process.env.TLDA_ENV = 'fixture'
process.env.FLEET_ID = 'fleet:view-fixture'
process.env.FLEET_HARNESS = 'claude'
process.env.TLDA_TOKEN = ''
process.env.TLDA_TOKEN_READ = ''
writeFileSync(join(root, 'daemon.yaml'), 'environments:\n  default: fixture\n  values:\n    fixture:\n      database: http://127.0.0.1:1\n      store: http://127.0.0.1:1\n      licenseKey: ""\n')

const { uploadViewResult } = await import('./lib/view-result.mjs')
const { uploadBufferToServer } = await import('../shared/chat-file-processing.mjs')
const { sha256Buffer } = await import('../shared/inbox-reference-materialization.mjs')
const { __setFleetTransportForTest, startOperationMailbox, deliverOperationMailboxCompletion,
  resolveInboxMessage, resolveMarkdownImagesForMcp, formatInboxContent } = await import('./fleet-tools.mjs')
const { FleetStore } = await import('../server/lib/fleet-store.mjs')
const { convertChatEvent } = await import('../src/fleet/convert-chat-event.mjs')
const { renderChatLine } = await import('../src/fleet/chat-render.mjs')
const { renderActivityGroup } = await import('../src/fleet/activity-render.mjs')
const { projectViewResults } = await import('../src/fleet/view-result.mjs')
const { createFilterSubscriptions } = await import('../server/lib/filter-subscriptions.mjs')
const { operationMailboxStartedResult } = await import('./fleet-tools.mjs')
const { createActivityExtractor, parseSessionRecord } = await import('../agent-runtime/jsonl-event-extract.mjs')
const { activityEventMessage } = await import('../agent-runtime/activity-send.mjs')
const { buildDaemonActivityRecord } = await import('../server/lib/daemon-activity-ingest.mjs')

test('completed view survives mailbox persistence and renders/consumes the exact uploaded PNG', async () => {
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
  let corrupted = false
  const uploads = new Map()
  const http = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, undefined)
    if (req.method === 'POST' && req.url === '/api/upload') {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const url = `/images/${uploads.size}.png`
      uploads.set(url, Buffer.concat(chunks))
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ url }))
    } else if (uploads.has(req.url)) {
      res.setHeader('content-type', 'image/png')
      res.end(corrupted ? Buffer.from('wrong bytes') : uploads.get(req.url))
    } else { res.statusCode = 404; res.end() }
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${http.address().port}`
  const store = new FleetStore(join(root, 'fleet.db'), { taskDoc: false })
  try {
    let persisted
    const delivered = new Promise(resolve => { persisted = resolve })
    // Seam: the network chat dispatcher is replaced by its documented
    // metadata-to-event mapping; mailbox producer, DB, consumers are real.
    __setFleetTransportForTest({
      ephemeral: async () => { throw new Error('unexpected fleet read') },
      durable: async (operation, payload) => {
        assert.equal(operation, 'chat')
        const row = await store.insertEventRecord({ type: 'chat', from: payload.from, to: [payload.to],
          text: payload.message, metadata: { ...payload.metadata, inline_attachments: payload.inline_attachments },
        }, { notify: false })
        persisted(store.getEventById(row.id))
      },
    })
    const original = { content: [{ type: 'text', text: 'Chapter view\nrevision old · build old\nObserved reader state: {"tab":"B"}' },
      { type: 'image', mimeType: 'image/png', data: bytes.toString('base64') }],
    provenance: { artifactId: 'fixture-artifact', identity: { sourceRevision: 'old', buildId: 'old' }, selection: { heading: 'Example' }, observedState: { tab: 'B' } } }
    const detail = await uploadViewResult(original, (buf, name) => uploadBufferToServer(buf, name, baseUrl))
    const mailbox = startOperationMailbox('document-view', { label: 'fixture' })
    deliverOperationMailboxCompletion(mailbox, 'completed', detail)
    const event = await delivered
    assert.equal(event.metadata.type, 'mailbox_complete')
    assert.equal(event.metadata.status, 'completed')
    assert.equal(event.metadata.detail.resultId, detail.resultId)
    assert.deepEqual(event.metadata.detail.observedState, { tab: 'B' })
    const attachment = event.metadata.inline_attachments[0]
    assert.equal(attachment.sha256, sha256Buffer(bytes))

    const rendered = renderChatLine(convertChatEvent(event), {
      agentLabel: id => id, getNickClass: () => '', isHumanId: () => true,
      getAgents: () => [], getTasks: () => [], tldaToken: null,
      renderMarkdown: text => marked.parse(text),
    })
    const image = new JSDOM(rendered).window.document.querySelector('img')
    assert.ok(image, 'actual chat renderer must emit an image')
    assert.equal(image.src, attachment.url)
    assert.equal(sha256Buffer(Buffer.from(await (await fetch(image.src)).arrayBuffer())), sha256Buffer(bytes))

    // Watch the calling agent's existing chat, including its self-addressed
    // mailbox. No human-directed send or DM subscription is involved.
    const agentId = 'fleet:view-fixture'
    const subscriptions = createFilterSubscriptions({ getAgentsByIds: async () => [{ id: agentId, labels: [] }], loadMembershipSpans: async () => [] })
    subscriptions.subscribe({}, 'watch-agent', [[['from', agentId]]])
    const timestamp = new Date().toISOString()
    const records = [parseSessionRecord({ type: 'assistant', timestamp, message: { content: [
      { type: 'tool_use', id: 'view-call', name: 'mcp__tlda__view', input: { project: 'fixture' } },
    ] } }), parseSessionRecord({ type: 'user', timestamp, message: { content: [
      { type: 'tool_result', tool_use_id: 'view-call', content: operationMailboxStartedResult(mailbox).content },
    ] } })]
    const activityRows = []
    for (const extracted of createActivityExtractor().extractActivityEvents(records)) {
      const row = await store.share(buildDaemonActivityRecord(activityEventMessage(agentId, extracted)))
      activityRows.push(store.getEventById(row.id))
    }
    const watched = [...activityRows, event]
    for (const row of watched) assert.equal((await subscriptions.match(row)).length, 1)
    const projected = projectViewResults(watched.map(convertChatEvent))
    assert.equal(projected.length, 1, 'receipt, harness marker and completion render as one view')
    const card = renderActivityGroup(projected, {
      agentLabel: id => id, getNickClass: () => '', getAgents: () => [], getTasks: () => [],
      renderMarkdown: text => marked.parse(text), langFromFilePath: () => '', highlightSyntax: text => text, preambleMacros: {},
    })
    const cardImage = new JSDOM(card).window.document.querySelector('img')
    assert.ok(cardImage)
    assert.equal(sha256Buffer(Buffer.from(await (await fetch(cardImage.src)).arrayBuffer())), attachment.sha256,
      'watched-agent view card displays the same PNG delivered to the agent')

    const resolvers = { resolveChipTokens: async text => ({ text, images: [] }), resolveTheoremRefs: text => text,
      resolveImages: (text, opts) => resolveMarkdownImagesForMcp(text, { ...opts, tmpDir: root }) }
    const consumed = await resolveInboxMessage(event, resolvers)
    const blocks = formatInboxContent({ text: consumed.line, messages: [consumed] })
    const images = blocks.filter(block => block.type === 'image')
    assert.equal(images.length, 1, 'typed attachment and markdown must not duplicate pixels')
    assert.equal(sha256Buffer(Buffer.from(images[0].data, 'base64')), attachment.sha256)
    assert.match(consumed.line, /revision old/)
    assert.match(consumed.line, /Attached images: 1 of 1/)
    const localFile = JSON.parse(consumed.line.match(/File on this machine: (".*")/)[1])
    assert.equal(sha256Buffer(readFileSync(localFile)), attachment.sha256)

    // Under FLEET_HARNESS=agy (hydratesMcpImages: false), resolveInboxMessage
    // still materializes and SHA-verifies the exact local PNG path inline for
    // read_file while omitting redundant base64 MCP image blocks that spill
    // inbox() into output.txt.
    const previousHarness = process.env.FLEET_HARNESS
    process.env.FLEET_HARNESS = 'agy'
    try {
      const agyConsumed = await resolveInboxMessage(event, resolvers)
      const agyBlocks = formatInboxContent({ text: agyConsumed.line, messages: [agyConsumed] })
      assert.equal(agyBlocks.filter(block => block.type === 'image').length, 0,
        'AGY must not receive redundant base64 MCP image blocks that trigger output.txt truncation')
      assert.match(agyConsumed.line, /Attached images: 1 of 1 \(inspect pixels with read_file on each local file path below\)/)
      const agyLocalFile = JSON.parse(agyConsumed.line.match(/File on this machine: (".*")/)[1])
      assert.equal(sha256Buffer(readFileSync(agyLocalFile)), attachment.sha256)
    } finally {
      if (previousHarness === undefined) delete process.env.FLEET_HARNESS
      else process.env.FLEET_HARNESS = previousHarness
    }

    const saved = JSON.stringify(event)
    await uploadViewResult({ ...original, provenance: { ...original.provenance, identity: { sourceRevision: 'new', buildId: 'new' } } },
      (buf, name) => uploadBufferToServer(buf, name, baseUrl))
    assert.equal(JSON.stringify(store.getEventById(event.id)), saved)

    // Positive control: corrupt upload bytes cannot sneak into MCP via the
    // legacy markdown image resolver after typed-attachment verification fails.
    corrupted = true
    const rejected = await resolveInboxMessage({ ...event, id: event.id + 100 }, resolvers)
    assert.match(rejected.line, /sha256 mismatch/)
    assert.match(rejected.line, /Attached images: 0 of 1/)
    assert.doesNotMatch(rejected.line, /File on this machine:/)
    assert.equal(formatInboxContent({ text: rejected.line, messages: [rejected] }).filter(b => b.type === 'image').length, 0)
  } finally {
    await store.close()
    await new Promise(resolve => http.close(resolve))
    rmSync(root, { recursive: true, force: true })
  }
})
