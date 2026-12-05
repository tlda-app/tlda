import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'
import { createHostedDocuments } from './hosted-documents.mjs'
import { createHostedEvents, MCP_VERSION } from './hosted-events.mjs'
import { createHostedEventsRouter } from '../routes/hosted-events.mjs'
import { validateHostedEventsConfig } from '../../shared/hosted-events-config.mjs'

const source = ['---', 'title: Source identity check', '---', 'Current source bytes.', 'Last line.'].join('\n')
const project = 'teaching-chapter'
const recipientId = 'fleet:document-reader-test'
const token = 'a'.repeat(64)
function setup(t, scopes = {}, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-hosted-documents-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const calls = [], events = []
  const config = { namespace: 'unit', callbackOrigins: [], bindings: [{ recipientId, hostedThreadId: 'existing-thread', tokenEnv: 'DOC_TOKEN', ...scopes }] }
  const serverFetch = async (url, request) => {
    calls.push(url)
    if (url.includes('submission-private')) throw Object.assign(new Error('Existing document authorization refused this reader'), { status: 403 })
    if (url === '/api/projects') return { projects: [{ name: project, title: 'Teaching chapter' }, { name: 'another-project', archived: true }] }
    if (url.endsWith('/files')) return { files: options.files ?? ['chapter.qmd', 'chapter.solutions.qmd'], documents: [] }
    if (url.endsWith('/source-files')) return options.accepted ?? { sourceRevision: 'accepted-revision', files: ['chapter.qmd', 'chapter.solutions.qmd'] }
    if (url.endsWith('/shapes')) return options.shapes || []
    if (url.includes('/history/shadow/source?')) return { version: 'b'.repeat(40), content: 'Historical source bytes.\nSecond historical line.' }
    if (url.includes('/source/')) {
      assert.equal(request.raw, true)
      if (url.endsWith('/untracked.qmd')) throw Object.assign(new Error('File not found'), { status: 404 })
      return new Response(options.source ?? source, { headers: { 'X-TLDA-Source-Revision': 'exact-response-revision' } })
    }
    return { mainFile: 'chapter.qmd', documentRoots: [{ path: 'chapter.qmd', format: 'qmd' }], sourceRevision: 'earlier-info-revision', buildStatus: 'success', pageInfo: [
      { file: 'chapter.html', source: { file: 'chapter.qmd' }, build: { sourceRevision: 'rendered-revision', buildId: 'build-1' } },
      { file: 'chapter.solutions.html', variant: 'solutions' },
    ] }
  }
  const documents = createHostedDocuments({ serverUrl: 'https://app.example', configDir: root, environment: 'unit', uploadsDir: root,
    serverFetch,
    sendChat: async body => events.push(body), ...options })
  const fleetStore = { getAgent: async () => ({ id: recipientId }), getInboxDeliveriesLimited: async () => events,
    getInboxDeliveryCount: async () => events.length }
  const service = createHostedEvents(config, { fleetStore, environment: { DOC_TOKEN: token }, documents })
  return { root, calls, events, config, documents, service, binding: () => service.authenticate('Bearer ' + token) }
}

test('document access is absent by default and requests cannot grant it', async t => {
  const f = setup(t)
  const binding = await f.binding()
  assert.deepEqual(f.service.tools(binding).map(tool => tool.name), ['hosted_binding', 'inbox', 'ack_inbox', 'attachment', 'reply'])
  await assert.rejects(f.service.tool(binding, 'documents', {}), /not configured/)
  await assert.rejects(f.service.tool(binding, 'ref', { project, documentProjects: [project] }), /Invalid document arguments/)
  assert.deepEqual(f.calls, [])
  for (const bad of ['all', [], null]) assert.throws(() => validateHostedEventsConfig({ ...f.config, bindings: [{ ...f.config.bindings[0], documentRead: bad }] }))
})

test("all-project discovery preserves the existing API's file inventory and document refusals", async t => {
  const f = setup(t, { documentRead: true })
  const binding = await f.binding()
  const index = await f.service.tool(binding, 'documents', { limit: 1 })
  assert.deepEqual(index.projects.map(row => row.project), [project])
  assert.equal(index.total, 2)
  assert.equal(index.nextOffset, 1)
  const files = await f.service.tool(binding, 'documents', { project, limit: 1 })
  assert.deepEqual(files.documents.map(row => row.file), ['chapter.qmd'])
  assert.equal(files.nextOffset, 1)
  const page = await f.service.tool(binding, 'documents', { project, offset: 1 })
  assert.deepEqual(page.documents.map(row => row.file), ['chapter.solutions.qmd', 'chapter.html', 'chapter.solutions.html'])
  await assert.rejects(f.service.tool(binding, 'ref', { project: 'submission-private' }), /HTTP 403/)
  for (const file of ['../private', '/etc/passwd']) {
    await assert.rejects(f.service.tool(binding, 'ref', { project, file }))
  }
  assert.equal(f.calls.some(url => url.includes('/source/')), false)
  const refused = await f.service.tool(binding, 'ref', { project, file: 'untracked.qmd' })
  assert.equal(refused.isError, true)
  assert.match(refused.content[0].text, /no readable file untracked\.qmd/)
})

test('accepted source remains discoverable and readable when checkout inventory is empty', async t => {
  const f = setup(t, { documentRead: true }, { files: [], accepted: { sourceRevision: 'accepted-revision', files: ['chapter.qmd'] } })
  const binding = await f.binding()
  const inventory = await f.service.tool(binding, 'documents', { project })
  assert.ok(inventory.documents.some(row => row.kind === 'source' && row.file === 'chapter.qmd'))
  const result = await f.service.toolResult(binding, 'ref', { project, file: 'chapter.qmd', lines: 2 })
  assert.equal(result.structuredContent.sourceRevision, 'exact-response-revision')
  assert.equal(result.structuredContent.content, source.split('\n').slice(0, 2).join('\n'))
  const historical = await f.service.toolResult(binding, 'ref', { project, version: 'b'.repeat(40) })
  assert.equal(historical.structuredContent.version, 'b'.repeat(40))
  assert.match(historical.structuredContent.content, /Historical source bytes/)
  const pinned = await f.service.toolResult(binding, 'ref', { project, sourceRevision: 'a'.repeat(40) })
  assert.equal(pinned.structuredContent.sourceRevision, 'exact-response-revision')
  assert.ok(f.calls.some(url => url.endsWith('?revision=' + 'a'.repeat(40))))
})

test('versioned reads and source searches retain project refusals and reject selector injection', async t => {
  const f = setup(t, { documentRead: true })
  const binding = await f.binding()
  for (const name of ['ref', 'document_search']) {
    const extra = name === 'document_search' ? { query: 'source' } : {}
    await assert.rejects(f.service.tool(binding, name, { project: 'submission-private', version: 'b'.repeat(40), ...extra }), /403/)
    await assert.rejects(f.service.tool(binding, name, { project, version: '../private', ...extra }), /Invalid version/)
    await assert.rejects(f.service.tool(binding, name, { project, version: 'a'.repeat(40), sourceRevision: 'b'.repeat(40), ...extra }), /Choose version/)
    const denied = setup(t)
    await assert.rejects(denied.service.tool(await denied.binding(), name, { project, ...extra }), /not configured/)
  }
  const found = await f.service.tool(binding, 'document_search', { project, query: 'Historical', version: 'b'.repeat(40), lines: 1 })
  assert.equal(found.version, 'b'.repeat(40))
  assert.deepEqual(found.matches, [{ line: 1, text: 'Historical source bytes.' }])
  assert.equal(found.nextLine, 2)
})

test('indirect source filenames cannot cross the project boundary', async t => {
  for (const file of ['../other/private.qmd', '/etc/passwd', '..\\other\\private.qmd']) {
    const calls = []
    const f = setup(t, { documentRead: true }, { serverFetch: async url => {
      calls.push(url)
      return { documentRoots: [{ path: file, format: 'qmd' }] }
    } })
    await assert.rejects(f.service.tool(await f.binding(), 'ref', { project, version: 'b'.repeat(40) }), /project-relative/)
    assert.deepEqual(calls, [`/api/projects/${project}`])
  }
})

test('annotation reads withhold marks on unreadable embedded projects', async t => {
  const f = setup(t, { documentRead: true }, { shapes: [
    { typeName: 'shape', id: 'note', type: 'math-note', props: { text: 'Visible note' }, meta: { sourceAnchor: { file: 'chapter.qmd', line: 4 } } },
    { typeName: 'shape', id: 'private', type: 'highlight', meta: { onEmbedded: { project: 'submission-private' }, highlightText: 'secret embedded bytes' } },
    { typeName: 'shape', id: 'public', type: 'highlight', meta: { onEmbedded: { project: 'another-project' }, highlightText: 'Visible highlight' } },
    { typeName: 'shape', id: 'editor', type: 'fleet-source-editor', props: { text: 'not an annotation' } },
  ] })
  const result = await f.service.tool(await f.binding(), 'annotations', { project })
  assert.deepEqual(result.annotations.map(row => row.id), ['note', 'public'])
  assert.match(result.annotations[0].display, /L4.*chapter.qmd/)
  assert.doesNotMatch(JSON.stringify(result), /secret embedded bytes|not an annotation/)
  await assert.rejects(f.service.tool(await f.binding(), 'annotations', { project: 'submission-private' }), /403/)
})

test('source window returns exact response revision and complete line pagination', async t => {
  const f = setup(t, { documentRead: true })
  const result = await f.service.toolResult(await f.binding(), 'ref', { project, startLine: 2, lines: 2 })
  assert.equal(result.structuredContent.sourceRevision, 'exact-response-revision')
  assert.equal(result.structuredContent.content, source.split('\n').slice(1, 3).join('\n'))
  assert.equal(result.structuredContent.endLine, 3)
  assert.equal(result.structuredContent.hasMore, true)
  const long = setup(t, { documentRead: true }, { source: ['a'.repeat(40000), 'b'.repeat(40000)].join('\n') })
  const page = await long.service.toolResult(await long.binding(), 'ref', { project })
  assert.equal(page.structuredContent.endLine, 1)
  assert.equal(page.structuredContent.content, 'a'.repeat(40000))
  assert.equal(page.structuredContent.hasMore, true)
})

test('HTTP inbox returns verified native image bytes and refuses changed or arbitrary-path uploads', async t => {
  const f = setup(t, { documentRead: true })
  const bytes = readFileSync(new URL('../../docs/images/tlda-doc-view-ref.png', import.meta.url))
  const file = join(f.root, 'view.png'); writeFileSync(file, bytes)
  const attachment = { id: 0, type: 'file', name: 'view.png', mimeType: 'image/png', size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'), url: 'https://app.example/api/file?path=' + encodeURIComponent(file) }
  const completion = { id: 1, timestamp: '2026-09-01T23:59:59.000Z', from: recipientId, text: '![Captured chapter](image#0)', metadata: { type: 'mailbox_complete',
    detail: { origin: 'hosted-document-view', project }, inline_attachments: [attachment] } }
  f.events.push(completion)
  const app = express(); app.use(createHostedEventsRouter(f.service))
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve)); t.after(() => server.close())
  const response = await fetch(`http://127.0.0.1:${server.address().port}/mcp/hosted`, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'mcp-protocol-version': MCP_VERSION, 'mcp-method': 'tools/call', 'mcp-name': 'inbox' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'inbox', arguments: {}, _meta: {
      'io.modelcontextprotocol/protocolVersion': MCP_VERSION, 'io.modelcontextprotocol/clientInfo': { name: 'source-check', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} } } }),
  })
  assert.equal(response.status, 200)
  const result = (await response.json()).result
  assert.equal(result.content[1].type, 'image')
  assert.deepEqual(Buffer.from(result.content[1].data, 'base64'), bytes)
  completion.metadata.detail.project = 'submission-private'
  const forbiddenProject = await f.service.toolResult(await f.binding(), 'inbox', {})
  assert.equal(forbiddenProject.content.some(block => block.type === 'image'), false)
  completion.metadata.detail.project = project
  writeFileSync(file, 'changed bytes')
  const changed = await f.service.toolResult(await f.binding(), 'inbox', {})
  assert.equal(changed.content.some(block => block.type === 'image'), false)
  assert.match(JSON.stringify(changed.content), /sha256/i)
  attachment.url = 'https://app.example/api/file?path=' + encodeURIComponent('/etc/passwd')
  const denied = await f.service.toolResult(await f.binding(), 'inbox', {})
  assert.equal(denied.content.some(block => block.type === 'image'), false)
  assert.match(JSON.stringify(denied.content), /not a verified view upload/)
})

test('view returns a prompt receipt and addresses a failed completion only to its authenticated owner', async t => {
  const f = setup(t, { documentRead: true })
  const binding = await f.binding()
  const receipt = await f.service.toolResult(binding, 'view', { project })
  assert.match(receipt.content[0].text, /mailbox_id:/)
  for (let attempt = 0; attempt < 100 && !f.events.length; attempt++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(f.events.length, 1)
  assert.equal(f.events[0].to, recipientId)
  assert.equal(f.events[0].from, recipientId)
  assert.equal(f.events[0].metadata.status, 'failed')
  assert.equal(f.events[0].metadata.detail.project, project)
  assert.equal(f.events[0].metadata.detail.origin, 'hosted-document-view')
  assert.match(f.events[0].message, /select what to view/)
  await assert.rejects(f.service.tool(binding, 'view', { project, recipient_id: 'fleet:other' }), /Invalid document arguments/)
})


test('document search preserves reader failures through toolResult and authenticated HTTP', async t => {
  for (const fixture of [
    { name: 'missing history', selector: { version: 'b'.repeat(40) }, status: 404, message: 'Historical source not found' },
    { name: 'missing source revision', selector: { sourceRevision: 'a'.repeat(40) }, status: 404, message: 'Source revision not found' },
    { name: 'source forbidden after readable metadata', status: 403, message: 'Source read forbidden' },
    { name: 'oversized single line', source: 'x'.repeat(60001), message: 'exceeds the 60000-character response budget' },
  ]) {
    const f = setup(t, { documentRead: true }, { serverFetch: async url => {
      if (url.includes('/source/') || url.includes('/history/shadow/source?')) {
        if (fixture.status) throw Object.assign(new Error(fixture.message), { status: fixture.status })
        return new Response(fixture.source, { headers: { 'X-TLDA-Source-Revision': 'a'.repeat(40) } })
      }
      if (url.endsWith('/source-files')) return { sourceRevision: 'a'.repeat(40), files: ['chapter.qmd'] }
      return { mainFile: 'chapter.qmd', documentRoots: [{ path: 'chapter.qmd', format: 'qmd' }] }
    } })
    const args = { project, query: 'source', ...fixture.selector }
    const direct = await f.service.toolResult(await f.binding(), 'document_search', args)
    assert.equal(direct.isError, true, fixture.name)
    assert.ok(direct.content[0].text.includes(fixture.message), fixture.name)
    assert.equal(direct.structuredContent, undefined)
    const app = express(); app.use(createHostedEventsRouter(f.service))
    const server = app.listen(0, '127.0.0.1')
    await new Promise(resolve => server.once('listening', resolve)); t.after(() => server.close())
    const response = await fetch(`http://127.0.0.1:${server.address().port}/mcp/hosted`, {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'mcp-protocol-version': MCP_VERSION, 'mcp-method': 'tools/call', 'mcp-name': 'document_search' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'document_search', arguments: args, _meta: {
        'io.modelcontextprotocol/protocolVersion': MCP_VERSION, 'io.modelcontextprotocol/clientInfo': { name: 'source-check', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} } } }),
    })
    assert.equal(response.status, 200)
    assert.deepEqual((await response.json()).result, { resultType: 'complete', ...direct }, fixture.name)
  }
})

// qtm285-book, 2026-11-09: the checkout listing was empty, so the hosted
// listing showed only the main file while ref read files it never listed.
test('the source listing is the accepted revision: every file ref can read, and none it cannot', async t => {
  const f = setup(t, { documentRead: true }, { files: ['untracked.qmd'],
    accepted: { sourceRevision: 'accepted-revision', files: ['chapter.qmd', 'instructor-handoff.md', 'skills/writer/SKILL.md'] } })
  const binding = await f.binding()
  const listing = await f.service.tool(binding, 'documents', { project })
  const sources = listing.documents.filter(row => row.kind === 'source').map(row => row.file)
  assert.deepEqual(sources, ['chapter.qmd', 'instructor-handoff.md', 'skills/writer/SKILL.md'])
  assert.equal(listing.sourceRevision, 'accepted-revision')
  assert.deepEqual((await f.service.tool(binding, 'documents', { project, query: 'skill' })).documents.map(row => row.file), ['skills/writer/SKILL.md'])
  const none = setup(t, { documentRead: true }, { accepted: { sourceRevision: null, files: null } })
  const unrevisioned = await none.service.tool(await none.binding(), 'documents', { project })
  assert.deepEqual(unrevisioned.documents.filter(row => row.kind === 'source'), [])
})

test('ref reads only the files the source listing names, at the accepted revision and at any older one', async t => {
  const f = setup(t, { documentRead: true }, { accepted: { sourceRevision: 'accepted-revision', files: ['chapter.qmd'] } })
  const binding = await f.binding()
  const root = await f.service.tool(binding, 'ref', { project, file: 'chapter.qmd' })
  assert.equal(root.isError, undefined)
  assert.match(root.content[0].text, /Current source bytes/)
  for (const selector of [{}, { sourceRevision: 'a'.repeat(40) }, { version: 'b'.repeat(40) }]) {
    for (const tool of ['ref', 'document_search']) {
      const before = f.calls.length
      const refused = await f.service.tool(binding, tool, { project, file: 'projects/private/MEMORY.md', ...selector, ...(tool === 'document_search' && { query: 'memory' }) })
      assert.equal(refused.isError, true, `${tool} ${JSON.stringify(selector)}`)
      assert.match(refused.content[0].text, /no readable file projects\/private\/MEMORY\.md\. At accepted source revision accepted-revision/)
      assert.equal(f.calls.slice(before).some(url => url.includes('/source/') || url.includes('/history/')), false, 'the refused file is never fetched')
    }
  }
})

test('a document read the server itself fails names the failure instead of an internal error', async t => {
  // A project search during a restart: the server's own API is unreachable.
  const down = setup(t, { documentRead: true }, { serverFetch: async () => { throw new Error('Server not reachable at http://127.0.0.1:5176 (ECONNREFUSED)') } })
  await assert.rejects(down.service.tool(await down.binding(), 'documents', { query: 'Lecture6' }), error => {
    assert.equal(error.code, -32603); assert.equal(error.status, 502)
    assert.equal(error.message, 'Document read documents failed: Server not reachable at http://127.0.0.1:5176 (ECONNREFUSED)')
    assert.deepEqual(error.data, { tool: 'documents' })
    return true
  })
  const failing = setup(t, { documentRead: true }, { serverFetch: async () => { throw Object.assign(new Error('Project index unavailable'), { status: 503 }) } })
  await assert.rejects(failing.service.tool(await failing.binding(), 'documents', {}), error => {
    assert.equal(error.message, 'Document read documents failed (HTTP 503): Project index unavailable')
    assert.deepEqual(error.data, { tool: 'documents', upstream_status: 503 })
    return true
  })
  // A refusal stays a refusal.
  const missing = setup(t, { documentRead: true }, { serverFetch: async () => { throw Object.assign(new Error('not found'), { status: 404 }) } })
  await assert.rejects(missing.service.tool(await missing.binding(), 'documents', {}), error => error.code === -32602 && /refused \(HTTP 404\)/.test(error.message))
})
