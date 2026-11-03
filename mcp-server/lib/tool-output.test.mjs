import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { withOutputOption, withToolOutput, outputResult } from './tool-output.mjs'

async function directory(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'tlda-output-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}
const text = 'Accepted — café e\u0301\r\n\t  spaces stay  \n\0last'
const image = { type: 'image', mimeType: 'image/png', data: 'AA==' }

test('context is unchanged; file preserves exact UTF-8 blocks and images without duplicating structured text', async t => {
  const dir = await directory(t)
  const result = { content: [{ type: 'text', text }, image, { type: 'text', text: '\nsecond' }], structuredContent: { text }, isError: false }
  const requests = []
  const handler = withToolOutput(async request => { requests.push(request); return result })
  const call = output => handler({ params: { name: 'thread', arguments: { message_id: 12, ...(output === undefined ? {} : { output }) } } })
  assert.equal(await call(), result)
  assert.equal(await call('context'), result)
  const destination = path.join(dir, 'accepted.md')
  await writeFile(destination, 'previous longer version '.repeat(20))
  const saved = await call(destination)
  assert.deepEqual(await readFile(destination), Buffer.from(text + '\nsecond'))
  assert.deepEqual(saved, { isError: false, content: [{ type: 'text', text: destination }, image] })
  assert.ok(requests.every(request => !('output' in request.params.arguments)))
  assert.deepEqual(await readdir(dir), ['accepted.md'])
})

test('write failures name path and reason, with no text or structured-content fallback', async t => {
  const dir = await directory(t)
  await mkdir(path.join(dir, 'directory'))
  await writeFile(path.join(dir, 'file'), 'keep')
  for (const destination of [path.join(dir, 'missing', 'out'), path.join(dir, 'directory'), path.join(dir, 'file', 'out')]) {
    const result = await outputResult({ content: [{ type: 'text', text }], structuredContent: { text } }, destination)
    assert.equal(result.isError, true)
    assert.ok(result.content[0].text.includes(destination))
    assert.match(result.content[0].text, /ENOENT|EISDIR|ENOTDIR/)
    assert.ok(!JSON.stringify(result).includes('Accepted'))
  }
  assert.equal(await readFile(path.join(dir, 'file'), 'utf8'), 'keep')
  assert.deepEqual((await readdir(dir)).sort(), ['directory', 'file'])
})

test('invalid and hosted file destinations refuse before tool side effects', async () => {
  let calls = 0
  const handler = async () => { calls++; return { content: [] } }
  for (const output of ['', null, 3, {}, 'bad\0path']) {
    const result = await withToolOutput(handler)({ params: { name: 'inbox', arguments: { output } } })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /Cannot write output/)
  }
  for (const name of ['hosted_binding', 'inbox', 'ack_inbox', 'thread', 'search', 'tasks', 'roster', 'documents', 'document_search', 'ref', 'view', 'annotations', 'chat']) {
    const result = await withToolOutput(handler, { hosted: true })({ params: { name, arguments: { output: '/requested/path' } } })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /\/requested\/path.*hosted MCP has no access/)
  }
  assert.equal(calls, 0)
})

test('tool errors remain visible and never overwrite a destination', async t => {
  const dir = await directory(t), destination = path.join(dir, 'accepted')
  await writeFile(destination, 'keep')
  const error = { isError: true, content: [{ type: 'text', text: 'read failed' }] }
  assert.equal(await outputResult(error, destination), error)
  assert.equal(await readFile(destination, 'utf8'), 'keep')
})

test('explicit deck check file output retains a complete FAIL report and its failure verdict', async t => {
  const dir = await directory(t), destination = path.join(dir, 'deck-check.md')
  const report = `deck_read check: FAIL\n${Array.from({ length: 400 }, (_, i) => `- violation ${i + 1}: ${'wrapped text '.repeat(3)}\n`).join('')}FULL_REPORT_END\n`
  const result = {
    isError: true,
    content: [{ type: 'text', text: report }, image],
    structuredContent: {
      status: 'FAIL',
      identity: { project: 'deck' },
      selection: { slides: [8], stateCount: 4 },
      issues: [{ kind: 'violation', rule: 'text-wrapping' }],
    },
  }
  let receivedArgs
  const handler = withToolOutput(async request => {
    receivedArgs = request.params.arguments
    return result
  })
  const saved = await handler({ params: { name: 'deck_read', arguments: {
    project: 'deck', slideId: 'detecting-success', check: true, output: destination,
  } } })

  assert.deepEqual(receivedArgs, { project: 'deck', slideId: 'detecting-success', check: true })
  assert.equal(report.length > 4072, true)
  assert.deepEqual(await readFile(destination), Buffer.from(report))
  assert.equal(saved.isError, true)
  assert.deepEqual(saved.content, [{ type: 'text', text: destination }, image])
  assert.equal('structuredContent' in saved, false)
})

test('deck-check file output does not replace accepted bytes for ordinary errors or missing proof', async t => {
  const dir = await directory(t), destination = path.join(dir, 'accepted-deck-check.md')
  const accepted = Buffer.from('previous accepted report\n')
  await writeFile(destination, accepted)
  const results = [
    { isError: true, content: [{ type: 'text', text: 'HTTP 503 fetching deck metadata' }] },
    {
      isError: true,
      content: [{ type: 'text', text: 'deck_read check: MISSING_PROOF\nno reusable capture\n' }],
      structuredContent: {
        status: 'MISSING_PROOF',
        identity: { project: 'deck' },
        selection: { slides: [8], stateCount: 0 },
        issues: [{ kind: 'missing-proof', rule: 'capture-coverage' }],
      },
    },
  ]

  for (const result of results) {
    const handler = withToolOutput(async () => result)
    const delivered = await handler({ params: { name: 'deck_read', arguments: {
      project: 'deck', slideId: 'detecting-success', check: true, output: destination,
    } } })
    assert.equal(delivered, result)
    assert.deepEqual(await readFile(destination), accepted)
  }
})

test('schemas keep required arguments and share the same optional output contract', () => {
  const tool = { name: 'ref', inputSchema: { type: 'object', additionalProperties: false, required: ['project'], properties: { project: { type: 'string' } } } }
  const decorated = withOutputOption(tool)
  assert.deepEqual(decorated.inputSchema.required, ['project'])
  assert.equal(decorated.inputSchema.additionalProperties, false)
  assert.equal(decorated.inputSchema.properties.output.type, 'string')
  assert.equal(tool.inputSchema.properties.output, undefined)
})
