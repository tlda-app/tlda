import { test } from 'node:test'
import assert from 'node:assert/strict'
import { itemKind, moveInOutline, parseMoveOperands, resolveSelector, parseOutlineNodes } from './deck-outline-move.mjs'

const OUTLINE = `# Randomizing Looks Like Sampling {#randomizing}

## Coin Flip Randomization {#coin-flip}
- [Frame 1] [figure] #coin-before {#coin-flip:1}
- Each person gets their own coin. {#coin-flip:2}
- The differences don't vanish. {#coin-flip:3}

## Activity {#activity}
- We roll the die. {#activity:1}
  - That picks one of you. {#activity:1:1}
- We flip the coin. {#activity:2}

# Surveying Two Groups the Same Way {#surveying}

## What Ordinary Sampling Is {#ordinary}
- [figure] #georgia-map {#ordinary:1}
- It's ordinary. {#ordinary:2}

## The Caveat {#caveat}
- [figure] #small-samples {#caveat:1}
- For n = 40 the shapes differ. {#caveat:2}
`

const ids = body => parseOutlineNodes(body).nodes.map(n => n.id)

test('a slide moves after another slide, across sections, keeping its beats', () => {
  const out = moveInOutline(OUTLINE, { whats: ['#activity'], how: 'after', where: '#caveat' })
  assert.deepEqual(ids(out), [
    'randomizing', 'coin-flip', 'coin-flip:1', 'coin-flip:2', 'coin-flip:3',
    'surveying', 'ordinary', 'ordinary:1', 'ordinary:2', 'caveat', 'caveat:1', 'caveat:2',
    'activity', 'activity:1', 'activity:1:1', 'activity:2',
  ])
  assert.match(out, /\n\n## Activity \{#activity\}\n- We roll the die/)
})

test('slides are named by title, or a unique start of it', () => {
  const out = moveInOutline(OUTLINE, { whats: ['"The Caveat"'], how: 'before', where: '"what ordinary"' })
  assert.deepEqual(ids(out).slice(9, 14), ['surveying', 'caveat', 'caveat:1', 'caveat:2', 'ordinary'])
})

test('a beat moves onto another slide, at its end, with its sub-bullets', () => {
  const out = moveInOutline(OUTLINE, { whats: ['#activity:1'], how: 'onto', where: '#coin-flip' })
  const order = ids(out)
  assert.deepEqual(order.slice(1, 7), ['coin-flip', 'coin-flip:1', 'coin-flip:2', 'coin-flip:3', 'activity:1', 'activity:1:1'])
  assert.match(out, /\n- We roll the die\. \{#activity:1\}\n  - That picks one of you\./)
})

test('a figure moved onto a slide lands on top', () => {
  const out = moveInOutline(OUTLINE, { whats: ['"The Caveat" > figure'], how: 'onto', where: '"Activity"' })
  assert.match(out, /## Activity \{#activity\}\n- \[figure\] #small-samples \{#caveat:1\}\n- We roll the die/)
})

test('kinds and positions select beats within a slide', () => {
  const { nodes } = parseOutlineNodes(OUTLINE)
  assert.equal(nodes[resolveSelector(nodes, '"Coin Flip" > bullet:last')].id, 'coin-flip:3')
  assert.equal(nodes[resolveSelector(nodes, '"Coin Flip" > :nth(2)')].id, 'coin-flip:2')
  assert.equal(itemKind('[Frame 1] [figure] #x'), 'frame')
})

test('an ambiguous or empty selector is refused with the candidates', () => {
  const { nodes } = parseOutlineNodes(OUTLINE)
  assert.throws(() => resolveSelector(nodes, '"Coin Flip" > bullet'), /matches 2 things[\s\S]*#coin-flip:2[\s\S]*#coin-flip:3/)
  assert.throws(() => resolveSelector(nodes, '"No Such Slide"'), /matches nothing/)
})

test('onto library marks slides .library in place', () => {
  const out = moveInOutline(OUTLINE, { whats: ['#caveat'], how: 'onto', where: 'library' })
  assert.match(out, /## The Caveat \{#caveat \.library\}/)
  assert.deepEqual(ids(out), ids(OUTLINE))
})

test('mismatched kinds are refused', () => {
  assert.throws(() => moveInOutline(OUTLINE, { whats: ['#activity:1'], how: 'after', where: '#caveat' }), /can only go after another beat/)
  assert.throws(() => moveInOutline(OUTLINE, { whats: ['#activity'], how: 'onto', where: '#coin-flip:2' }), /onto a slide/)
})

test('operands split at the verb', () => {
  assert.deepEqual(parseMoveOperands(['#a', '#b', 'after', '#c']), { whats: ['#a', '#b'], how: 'after', where: '#c' })
  assert.throws(() => parseMoveOperands(['#a', '#c']), /Expected/)
})

test('titles work without quote characters, as the shell passes them', () => {
  const { nodes } = parseOutlineNodes(OUTLINE)
  assert.equal(nodes[resolveSelector(nodes, 'The Caveat')].id, 'caveat')
  assert.equal(nodes[resolveSelector(nodes, 'The Caveat > figure')].id, 'caveat:1')
  assert.equal(nodes[resolveSelector(nodes, 'Coin Flip > bullet:last')].id, 'coin-flip:3')
  const out = moveInOutline(OUTLINE, { whats: ['Activity'], how: 'after', where: 'The Caveat' })
  assert.equal(ids(out).at(-4), 'activity')
})
