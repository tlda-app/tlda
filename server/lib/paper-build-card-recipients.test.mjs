import assert from 'node:assert/strict'
import test from 'node:test'
import { buildCardRecipients } from './build-card-recipients.mjs'
import { sourceFormat } from '../../shared/document-formats.mjs'

// A paper's build card with nobody credited goes to its subscribers, not to
// every agent working on the project. A credited agent still gets it, and a
// non-paper project keeps the working-agent fallback.

const subscribers = [{ id: 'fleet:subscriber' }]
const projectAgentIds = ['fleet:nearby-a', 'fleet:nearby-b']
// Papers and decks as the server classifies them: the project's source format.
const paper = sourceFormat({ format: 'svg', mainFile: 'main.tex' }) === 'tex'
const deck = sourceFormat({ format: 'qmd', renderedFormat: 'slides', mainFile: 'deck.qmd' }) === 'tex'

test('the classification: a LaTeX project is a paper, a Quarto deck is not', () => {
  assert.equal(paper, true)
  assert.equal(deck, false)
})

test('a paper build card with nobody credited goes to subscribers only', () => {
  assert.deepEqual(buildCardRecipients({ subscribers, editedBy: null, projectAgentIds, paper }).sort(), ['fleet:subscriber'])
})

test('a paper build card credited to an agent goes to subscribers and that agent', () => {
  assert.deepEqual(buildCardRecipients({ subscribers, editedBy: 'fleet:author', projectAgentIds, paper }).sort(), ['fleet:author', 'fleet:subscriber'])
})

test('a deck build card with nobody credited still falls back to the project agents', () => {
  assert.deepEqual(buildCardRecipients({ subscribers, editedBy: null, projectAgentIds, paper: deck }).sort(), ['fleet:nearby-a', 'fleet:nearby-b', 'fleet:subscriber'])
})

// The server sends the working-agent fallback itself (unified-server.mjs build-card
// handler); this predicate gates that lookup, so a paper never runs it unattributed.
test('the working-agent lookup is skipped for an unattributed paper and kept otherwise', async () => {
  const { fallsBackToProjectAgents } = await import('./build-card-recipients.mjs')
  assert.equal(typeof fallsBackToProjectAgents, 'function', 'the server gates its working-agent lookup on fallsBackToProjectAgents')
  assert.equal(fallsBackToProjectAgents({ editedBy: null, paper: true }), false)
  assert.equal(fallsBackToProjectAgents({ editedBy: null, paper: false }), true)
  assert.equal(fallsBackToProjectAgents({ editedBy: 'fleet:author', paper: true }), false)
  assert.equal(fallsBackToProjectAgents({ editedBy: 'fleet:author', paper: false }), false)
  assert.equal(fallsBackToProjectAgents({ editedBy: 'fleet:person', editorIsHuman: true, paper: true }), true, "a person's save is attributed and keeps today's fallback")
})
