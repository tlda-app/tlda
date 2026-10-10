import test from 'node:test'
import assert from 'node:assert/strict'
import { addChatMark, removeChatMark, restatusChatMark, formatChatMarks } from './chat-marks.mjs'

const text = 'the matrix slide goes. ok the spread slide: same center different widths. the spread slide again'

test('a mark covers the quoted span', () => {
  const r = addChatMark([], { text, quote: 'same center different widths', status: 'live', by: 'agent-a' })
  assert.equal(r.error, undefined)
  assert.equal(text.slice(r.mark.start, r.mark.end), 'same center different widths')
  assert.equal(formatChatMarks(text, r.marks).includes('⟦live: same center different widths⟧'), true)
})

test('a quote that is not in the message is refused, with the text', () => {
  const r = addChatMark([], { text, quote: 'the bias slide', status: 'live', by: 'agent-a' })
  assert.match(r.error, /does not occur/)
  assert.match(r.error, /the matrix slide goes/)
})

test('occurrence picks the nth match', () => {
  const r = addChatMark([], { text, quote: 'the spread slide', occurrence: 2, status: 'cut', by: 'agent-a' })
  assert.equal(r.mark.start, text.lastIndexOf('the spread slide'))
  assert.match(addChatMark([], { text, quote: 'the spread slide', occurrence: 3, status: 'cut', by: 'a' }).error, /occurs 2 time/)
})

test('a new mark replaces the marks it overlaps', () => {
  const a = addChatMark([], { text, quote: 'the matrix slide', status: 'live', by: 'agent-a' })
  const b = addChatMark(a.marks, { text, quote: 'matrix slide goes', status: 'cut', by: 'agent-b' })
  assert.equal(b.marks.length, 1)
  assert.equal(b.marks[0].status, 'cut')
})

test("a person's mark wins: an agent cannot replace or remove it", () => {
  const a = addChatMark([], { text, quote: 'the matrix slide', status: 'cut', by: 'skip', byHuman: true })
  const b = addChatMark(a.marks, { text, quote: 'matrix', status: 'live', by: 'agent-a' })
  assert.match(b.error, /skip marked "the matrix slide" as cut/)
  assert.match(removeChatMark(a.marks, { id: a.mark.id }).error, /not removed by an agent/)
  const c = addChatMark(a.marks, { text, quote: 'matrix', status: 'live', by: 'skip', byHuman: true })
  assert.equal(c.marks.length, 1)
  assert.equal(formatChatMarks(text, c.marks).includes('⟦live✎: matrix⟧'), true)
})

test('a person can remove an agent mark', () => {
  const a = addChatMark([], { text, quote: 'the matrix slide', status: 'live', by: 'agent-a' })
  const r = removeChatMark(a.marks, { id: a.mark.id, byHuman: true })
  assert.deepEqual(r.marks, [])
})

test('a mark whose span no longer matches the text is not printed', () => {
  const a = addChatMark([], { text, quote: 'the matrix slide', status: 'live', by: 'agent-a' })
  assert.equal(formatChatMarks('different text entirely', a.marks), 'different text entirely')
})

test('restatus changes that mark in place and makes it a person\'s', () => {
  const a = addChatMark([], { text, quote: 'the spread slide', occurrence: 2, status: 'live', by: 'agent-a' })
  const r = restatusChatMark(a.marks, { id: a.mark.id, status: 'cut', by: 'skip', byHuman: true })
  assert.equal(r.mark.start, text.lastIndexOf('the spread slide'))
  assert.equal(r.mark.status, 'cut')
  assert.equal(r.mark.human, true)
  assert.match(restatusChatMark(r.marks, { id: a.mark.id, status: 'live', by: 'agent-a' }).error, /not changed by an agent/)
})
