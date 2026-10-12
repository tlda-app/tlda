import test from 'node:test'
import assert from 'node:assert/strict'
import { addChatMark, removeChatMark, restatusChatMark, formatChatMarks, formatChatPlan, YANK } from './chat-marks.mjs'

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

test('a mark carries its slide, shown inline', () => {
  const r = addChatMark([], { text, quote: 'the matrix slide', status: 'cut', by: 'a', slide: { deck: 'rv', id: 'matrix', n: 4, title: 'Matrix' } })
  assert.equal(formatChatMarks(text, r.marks).includes('⟦cut → slide #matrix "Matrix": the matrix slide⟧'), true)
  const moved = restatusChatMark(r.marks, { id: r.mark.id, by: 'skip', byHuman: true, slide: { deck: 'rv', id: 'spread', n: 5 } })
  assert.equal(moved.mark.status, 'cut')
  assert.equal(moved.mark.slide.id, 'spread')
})

test('the plan groups marks by slide in deck order, then unplaced, for one deck', () => {
  const m1 = { id: 1, timestamp: '2026-10-10T01:00:00Z', text, metadata: { context: { doc: 'rv' }, chat_marks: [
    addChatMark([], { text, quote: 'the spread slide', status: 'live', by: 'a', slide: { deck: 'rv', id: 'spread', n: 7, title: 'Spread' } }).mark,
    addChatMark([], { text, quote: 'the matrix slide', status: 'cut', by: 'a', slide: { deck: 'rv', id: 'matrix', n: 4 } }).mark,
  ] } }
  const m2 = { id: 2, timestamp: '2026-10-10T02:00:00Z', text, metadata: { context: { doc: 'rv' }, chat_marks: [
    addChatMark([], { text, quote: 'same center different widths', status: 'question', by: 'a' }).mark,
  ] } }
  const other = { id: 3, timestamp: '2026-10-10T03:00:00Z', text, metadata: { context: { doc: 'hw4' }, chat_marks: [
    addChatMark([], { text, quote: 'goes', status: 'live', by: 'a' }).mark,
  ] } }
  const plan = formatChatPlan([m2, other, m1], { deck: 'rv' })
  assert.equal(plan, [
    'slide #matrix', '  cut  chat#1  "the matrix slide"',
    'slide #spread "Spread"', '  live  chat#1  "the spread slide"',
    'unplaced', '  question  chat#2  "same center different widths"',
  ].join('\n'))
  assert.equal(formatChatPlan([other], { deck: 'rv' }), null)
})

test('current deck order handles slide_id-only marks and stale stored numbers', () => {
  const later = addChatMark([], {
    text, quote: 'the spread slide', status: 'live', by: 'a',
    slide: { deck: 'rv', id: 'spread', title: 'Spread' },
  }).mark
  const earlier = addChatMark([], {
    text, quote: 'the matrix slide', status: 'cut', by: 'a',
    slide: { deck: 'rv', id: 'matrix', title: 'Matrix' },
  }).mark
  assert.equal(Object.hasOwn(later.slide, 'n'), false)
  assert.equal(Object.hasOwn(earlier.slide, 'n'), false)

  const message = { id: 4, timestamp: '2026-10-10T04:00:00Z', text, metadata: { chat_marks: [later, earlier] } }
  const currentOrder = ['matrix', 'spread']
  const expected = [
    'slide #matrix "Matrix"', '  cut  chat#4  "the matrix slide"',
    'slide #spread "Spread"', '  live  chat#4  "the spread slide"',
  ].join('\n')
  assert.equal(formatChatPlan([message], { deck: 'rv', slideOrder: currentOrder }), expected)

  const stale = {
    ...message,
    metadata: { chat_marks: [
      { ...later, slide: { ...later.slide, n: 1 } },
      { ...earlier, slide: { ...earlier.slide, n: 2 } },
    ] },
  }
  assert.equal(formatChatPlan([stale], { deck: 'rv', slideOrder: currentOrder }), expected)
})

test('marks on the same slide id group together even if its number changed', () => {
  const before = addChatMark([], { text, quote: 'the spread slide', status: 'cut', by: 'a', slide: { deck: 'rv', n: 6, id: 'spread', title: 'Spread' } }).mark
  const after = addChatMark([], { text, quote: 'same center different widths', status: 'live', by: 'a', slide: { deck: 'rv', n: 7, id: 'spread', title: 'Spread' } }).mark
  const matrix = addChatMark([], { text, quote: 'the matrix slide', status: 'live', by: 'a', slide: { deck: 'rv', n: 4, id: 'matrix' } }).mark
  const msgs = [
    { id: 1, timestamp: '2026-10-10T01:00:00Z', text, metadata: { chat_marks: [before] } },
    { id: 2, timestamp: '2026-10-10T02:00:00Z', text, metadata: { chat_marks: [after, matrix] } },
  ]
  assert.equal(formatChatPlan(msgs, { deck: 'rv' }), [
    'slide #matrix', '  live  chat#2  "the matrix slide"',
    'slide #spread "Spread"', '  cut  chat#1  "the spread slide"', '  live  chat#2  "same center different widths"',
  ].join('\n'))
})

test('a yank is placed at the offset it was copied from', () => {
  const second = text.lastIndexOf('the spread slide')
  const r = addChatMark([], { text, quote: 'the spread slide', start: second, status: YANK, by: 'skip', byHuman: true })
  assert.equal(r.error, undefined)
  assert.equal(r.mark.start, second)
  assert.match(addChatMark([], { text, quote: 'the spread slide', start: 3, status: YANK, by: 'skip', byHuman: true }).error, /not at offset 3/)
})

test('a yank and a planning mark over the same words both stay', () => {
  const live = addChatMark([], { text, quote: 'the matrix slide', status: 'live', by: 'skip', byHuman: true })
  const yanked = addChatMark(live.marks, { text, quote: 'matrix slide goes', start: 4, status: YANK, by: 'skip', byHuman: true })
  assert.deepEqual(yanked.marks.map(m => m.status).sort(), ['live', 'yank'])
  const recut = addChatMark(yanked.marks, { text, quote: 'the matrix slide', status: 'cut', by: 'skip', byHuman: true })
  assert.deepEqual(recut.marks.map(m => m.status).sort(), ['cut', 'yank'])
})

test('a yank is not part of the plan', () => {
  const r = addChatMark([], { text, quote: 'the matrix slide', start: 0, status: YANK, by: 'skip', byHuman: true })
  assert.equal(formatChatPlan([{ id: 1, timestamp: '2026-10-11', text, metadata: { chat_marks: r.marks } }]), null)
})
