import assert from 'node:assert/strict'
import test from 'node:test'
import { eventBodyMarkdown } from '../src/fleet/thread-markdown.mjs'

const event = metadata => ({ type: 'activity', metadata: { tool: 'Read', ...metadata } })

test('thread exposes recorded errors, outcome locators and read ranges without a pretty result', () => {
  for (const result of [
    { error: 'file does not exist' },
    { error: 'Command exited with code 127.' },
    { line: 'Output saved to file:///workspace/output.txt' },
    { read: { file: '/workspace/notes.md', start: 1, end: 80, total: 120 } },
  ]) {
    const body = eventBodyMarkdown(event({ status: result.error ? 'error' : 'completed', result }))
    assert.ok(body.includes(JSON.stringify(result, null, 1)))
    assert.match(body, /result digest:/)
    assert.doesNotMatch(body, /not present/)
  }
})

test('digest rendering observes the caller limit and fences recorded Markdown literally', () => {
  const result = { error: '```\n# recorded text\n```' }
  const body = eventBodyMarkdown(event({ result }))
  assert.ok(body.includes('````json\n' + JSON.stringify(result, null, 1) + '\n````'))
  const bounded = eventBodyMarkdown(event({ result: { line: 'x'.repeat(100) } }), { limits: { result: 30 } })
  assert.match(bounded, /\[truncated \d+ chars\]/)
  assert.ok(!bounded.includes('x'.repeat(100)))
})

test('a full export renders the digest once while preserving other metadata', () => {
  const body = eventBodyMarkdown(event({ result: { error: 'missing file' }, sourceFile: 'notes.md' }), { full: true })
  assert.equal(body.split('missing file').length - 1, 1)
  assert.match(body, /"sourceFile": "notes.md"/)
})

test('pretty results retain precedence, including empty and false values', () => {
  for (const prettyResult of ['rendered output', '', 0, false]) {
    const row = event({ status: 'completed', prettyResult, result: { line: 'digest output' } })
    const body = eventBodyMarkdown(row)
    assert.match(body, /\nresult:\n/)
    assert.doesNotMatch(body, /digest output|not present/)
    assert.ok(eventBodyMarkdown(row, { full: true }).includes('digest output'))
  }
})

test('genuinely absent results remain absent rather than inferred from completion', () => {
  assert.match(eventBodyMarkdown(event({ status: 'completed' })), /result: not present in this recorded event/)
  assert.doesNotMatch(eventBodyMarkdown(event({ status: 'started' })), /result:/)
  assert.match(eventBodyMarkdown(event({ result: null }), { full: true }), /"result": null/)
})
