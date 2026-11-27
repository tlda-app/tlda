import assert from 'node:assert/strict'
import test from 'node:test'
import { checkLabelInsert, labelKeysIn } from './label-insert.mjs'

const main = [
  '\\section{Bias}\\label{sec:bias}',
  '\\begin{equation}\\label{eq:bias}',
  '  \\mathbb{E}\\hat\\theta - \\theta = 0.',
  '\\end{equation}',
  '% \\label{eq:commented} is not a label',
  'A literal \\% then \\label{eq:after-escaped-percent}',
].join('\n')
const sub = '\\begin{align}a &= b \\label{eq:sub}\\end{align}\n'
const sources = [{ path: 'paper.tex', text: main }, { path: 'sections/sub.tex', text: sub }]

test('labelKeysIn finds labels with their lines and skips comments but not an escaped percent', () => {
  const keys = labelKeysIn(main)
  assert.deepEqual([...keys.keys()].sort(), ['eq:after-escaped-percent', 'eq:bias', 'sec:bias'])
  assert.deepEqual(keys.get('eq:bias'), [2])
  assert.equal(keys.has('eq:commented'), false)
})

test('a fresh key is accepted', () => {
  assert.deepEqual(checkLabelInsert('\\label{eq:new-step}', sources), { ok: true, key: 'eq:new-step' })
})

test('a key used in any file of the project is refused, naming every use', () => {
  const inMain = checkLabelInsert('\\label{eq:bias}', sources)
  assert.equal(inMain.ok, false)
  assert.match(inMain.error, /paper\.tex:2/)
  const inSub = checkLabelInsert('\\label{eq:sub}', sources)
  assert.match(inSub.error, /sections\/sub\.tex:1/)
})

test('a key that only appears in a comment is free', () => {
  assert.equal(checkLabelInsert('\\label{eq:commented}', sources).ok, true)
})

test('anything but exactly one \\label{key} is refused', () => {
  for (const text of ['', 'eq:x', '\\label{eq:x} ', ' \\label{eq:x}', '\\label{eq:x}\\label{eq:y}', '\\label{}', '\\label{eq x}', '\\label{eq:{x}}', '\\ref{eq:x}']) {
    assert.equal(checkLabelInsert(text, sources).ok, false, JSON.stringify(text))
  }
})
