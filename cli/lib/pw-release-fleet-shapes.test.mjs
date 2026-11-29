// `tlda-dev pw release` removes the session's fleet shapes through the page and
// says what the server confirmed. These are its readings of the page's answer.
import assert from 'node:assert/strict'
import test from 'node:test'
import { fleetShapeReleaseLine } from './pw.mjs'

const answer = value => `### Result\n${JSON.stringify(JSON.stringify(value))}\n`

test('release says what was removed and what the server confirmed', () => {
  assert.equal(fleetShapeReleaseLine(answer({ userId: 'fleet:pw1', project: 'scratch', removed: 6, unconfirmed: [] })),
    'fleet shapes: removed 6 owned by fleet:pw1 on scratch; the server confirmed all 6 gone')
  assert.equal(fleetShapeReleaseLine(answer({ userId: 'fleet:pw1', project: 'scratch', removed: 6, unconfirmed: ['shape:a', 'shape:b'] })),
    'fleet shapes: removed 6 owned by fleet:pw1 on scratch, but after 15 s the server still had 2: shape:a, shape:b')
  assert.equal(fleetShapeReleaseLine(answer({ userId: 'fleet:pw1', project: 'scratch', removed: 0, unconfirmed: [] })), 'fleet shapes: fleet:pw1 on scratch owned none')
  assert.match(fleetShapeReleaseLine(answer({ missing: true })), /no release hook/)
  assert.match(fleetShapeReleaseLine('### Error\nTarget closed\n'), /^fleet shapes: the page gave no answer to the release check \("### Error/)
})
