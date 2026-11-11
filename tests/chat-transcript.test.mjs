import test from 'node:test'
import assert from 'node:assert/strict'
import { readChatRange, chatTranscriptMarkdown } from '../src/fleet/chat-transcript.mjs'

test('exports a complete chat range across bounded pages and equal timestamps', async () => {
  const rows = Array.from({ length: 1100 }, (_, id) => ({ id, timestamp: new Date(1000 + Math.floor(id / 2)).toISOString(), text: `message ${id}` }))
  const search = async (_query, limit, filter) => {
    const [, start, end] = filter.filterExpression.match(/since:(\S+) & before:(\S+)/)
    return rows.filter(row => row.timestamp > filter.since && row.timestamp <= filter.before && row.timestamp >= start && row.timestamp < end).slice(0, limit)
  }
  assert.deepEqual(await readChatRange(search, { filter: 'me <> agent', since: new Date(0).toISOString(), until: new Date(2000).toISOString() }), rows)
  assert.deepEqual(await readChatRange(search, { filter: 'me <> agent', since: new Date(1000).toISOString(), until: new Date(1001).toISOString() }), rows.slice(0, 2))
})

test('an unpageable instant refuses instead of writing a partial document', async () => {
  const rows = Array.from({ length: 500 }, (_, id) => ({ id, timestamp: new Date(1000).toISOString() }))
  await assert.rejects(readChatRange(async () => rows, { filter: 'me', since: new Date(1000).toISOString(), until: new Date(1001).toISOString() }), /completely/)
})

test('exports full prose and attribution with amendments distinguished', () => {
  const text = 'full message '.repeat(1000)
  const markdown = chatTranscriptMarkdown([{ id: 3, timestamp: '2026-10-10T04:00:00Z', type: 'amend', fromName: 'Author', toNames: ['Reader'], text }])
  assert.ok(markdown.includes(text))
  assert.match(markdown, /Author → Reader · amendment/)
})
