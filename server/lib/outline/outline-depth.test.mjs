// Chosen depth inside a display: rows, equalities, right-hand sides, labels,
// and the one-opened-token edit that may change only that span. Synthetic TeX.
import assert from 'node:assert/strict'
import test from 'node:test'
import { displayParts, regionFromSpan, regionOffsetsFromSpan, splitsSurrogatePair } from './outline.mjs'
import { openedEdit, checkOpenedEdit, buildModel, check } from './model.mjs'

const SRC = [
  'We now bound the error. % the key step',
  'By convexity,',
  '\\begin{align}',
  '  f(x) &= \\frac{a=b}{2} + \\text{if } y = 0 \\label{eq:first} \\\\',
  '       &\\le g(x) % loose',
  '\\end{align}',
  'and the claim follows.',
  '\\[ h \\coloneqq \\left< u, v \\right> \\]',
  '',
].join('\n')

const at = (needle, from = 0) => {
  const i = SRC.indexOf(needle, from)
  assert.ok(i >= 0, `fixture lacks ${needle}`)
  return i
}
const slice = (s) => SRC.slice(s.start, s.end)

test('an align splits into rows, each with its own relation, sides and label or attachment point', () => {
  const start = at('\\begin{align}')
  const end = at('\\end{align}') + '\\end{align}'.length
  const d = displayParts(SRC, start, end)
  assert.equal(d.env, 'align')
  assert.equal(d.rows.length, 2)
  const [r1, r2] = d.rows
  assert.equal(slice(r1.lhs), 'f(x)')
  assert.equal(r1.relation.text, '=')
  // The `=` inside \frac{…} and inside \text{…}'s neighbour are not split points:
  // the first top-level relation is the aligned one.
  assert.equal(slice(r1.rhs), '\\frac{a=b}{2} + \\text{if } y = 0')
  assert.deepEqual({ key: r1.label.key, text: slice(r1.label) }, { key: 'eq:first', text: '\\label{eq:first}' })
  assert.equal(r1.attach, null)
  assert.equal(slice(r2.lhs), '')
  assert.equal(r2.relation.text, '\\le')
  assert.equal(slice(r2.rhs), 'g(x)')
  assert.equal(r2.label, null)
  // No label: the attachment point is right after the row's last content,
  // before the trailing comment.
  assert.equal(SRC.slice(r2.attach - 4, r2.attach), 'g(x)')
  assert.ok(SRC.slice(r2.attach).startsWith(' % loose'))
})

test('a \\[ \\] display: \\left< is not a relation and \\coloneqq is', () => {
  const start = at('\\[')
  const end = at('\\]') + 2
  const d = displayParts(SRC, start, end)
  assert.equal(d.rows.length, 1)
  assert.equal(d.rows[0].relation.text, '\\coloneqq')
  assert.equal(slice(d.rows[0].lhs), 'h')
  assert.equal(slice(d.rows[0].rhs), '\\left< u, v \\right>')
})

test('a span that is not a display has no parts', () => {
  assert.equal(displayParts(SRC, 0, 20), null)
})

test('opening one right-hand side changes only its bytes; comments, whitespace and the label stay byte-identical', () => {
  const start = at('\\begin{align}')
  const end = at('\\end{align}') + '\\end{align}'.length
  const rhs = displayParts(SRC, start, end).rows[1].rhs
  const ed = openedEdit(SRC, rhs, 'g(x) + \\varepsilon')
  assert.equal(ed.before, 'g(x)')
  assert.equal(checkOpenedEdit(SRC, ed.text, rhs).violations.length, 0)
  assert.equal(ed.text.slice(0, rhs.start), SRC.slice(0, rhs.start))
  assert.equal(ed.text.slice(ed.newSpan.end), SRC.slice(rhs.end))
  assert.ok(ed.text.includes('&\\le g(x) + \\varepsilon % loose\n'))
  assert.ok(ed.text.includes('\\label{eq:first}'))
  // Undo is the inverse opened edit on the new span, and restores the exact bytes.
  const undone = openedEdit(ed.text, ed.newSpan, ed.before)
  assert.equal(undone.text, SRC)
})

test('a change outside the opened token is refused, before or after it', () => {
  const start = at('\\begin{align}')
  const end = at('\\end{align}') + '\\end{align}'.length
  const rhs = displayParts(SRC, start, end).rows[1].rhs
  const ed = openedEdit(SRC, rhs, 'g(y)')
  const touchedComment = ed.text.replace('% loose', '%  loose')
  assert.match(checkOpenedEdit(SRC, touchedComment, rhs).violations.join('\n'), /after the opened token changed/)
  const touchedHead = ed.text.replace('We now', 'We  now')
  assert.match(checkOpenedEdit(SRC, touchedHead, rhs).violations.join('\n'), /before the opened token changed/)
})

test('counterfactual: today\'s move-only model check refuses the same edit as a rewrite', () => {
  const region = SRC
  const leaves = [{ start: at('\\begin{align}'), end: at('\\end{align}') + 11, level: 1, kind: 'display', body: 'display' }]
  const model = buildModel(region, leaves)
  const verdict = check(model, [{ id: 'l1', shownText: 'display with g(x) + epsilon' }])
  assert.match(verdict.violations.join('\n'), /TEXT REWRITTEN/)
})

test('regionFromSpan is unchanged and agrees with the offsets it is now built on', () => {
  const o = regionOffsetsFromSpan(SRC, 2, 3, 2, 9)
  assert.equal(regionFromSpan(SRC, 2, 3, 2, 9), SRC.slice(o.start, o.end))
  assert.equal(regionFromSpan(SRC, 2, 3, 2, 9), 'convexity')
})

test('offsets are UTF-16 code units: a column inside an astral character widens to the whole character', () => {
  const text = 'Let 𝔼 be fixed.'
  const inside = text.indexOf('𝔼') + 1 // between the two halves of the pair
  assert.equal(splitsSurrogatePair(text, inside), true)
  // Counterfactual: slicing there would split the character and encode as U+FFFD.
  assert.equal(Buffer.from(text.slice(0, inside), 'utf8').subarray(-3).toString('hex'), 'efbfbd')
  const o = regionOffsetsFromSpan(text, 1, inside, 1, text.length)
  assert.equal(text.slice(o.start, o.end), '𝔼 be fixed.')
  const o2 = regionOffsetsFromSpan(text, 1, 0, 1, inside)
  assert.equal(text.slice(o2.start, o2.end), 'Let 𝔼')
  assert.ok(Buffer.from(text.slice(o2.start, o2.end), 'utf8').equals(Buffer.from('Let 𝔼', 'utf8')))
})

test('an opened span that would split an astral character is refused', () => {
  const text = 'a &= 𝔼[X] \\\\'
  const at = text.indexOf('𝔼')
  assert.throws(() => openedEdit(text, { start: at + 1, end: text.length }, 'Y'), /inside a surrogate pair/)
  const ok = openedEdit(text, { start: at, end: at + '𝔼[X]'.length }, '𝔼[Y]')
  assert.equal(ok.text, 'a &= 𝔼[Y] \\\\')
})
