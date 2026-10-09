import assert from 'node:assert/strict'
import test from 'node:test'

import { buildDeckReloadDetail } from '../src/deckReloadTelemetry.ts'

const trigger = {
  commitHash: 'b168ea8abc123',
  buildReadyAt: 1791499784417,
  sourceRevision: 'dd6575f108a5',
  acceptSeq: 78257,
  tFire: 1000,
  wallFire: 1791499790000,
}

function report(overrides = {}) {
  return {
    trigger,
    previousCount: 20,
    freshCount: 23,
    puts: [{ shapeId: 'shape:deck', token: '1791499790123' }],
    refreshed: 1,
    rendered: [
      {
        shapeId: 'shape:deck',
        slideCount: 23,
        titles: ['Power, Bias, and Coverage', 'Revisiting the NSW Study'],
        readyState: 'complete',
        links: 15,
        nullLinks: 0,
        rules: 1343,
        geomW: 45795,
        geomH: 1598,
        unreadable: false,
      },
    ],
    tPuts: 1050,
    tSettled: 2400,
    wallSettled: 1791499792400,
    outcome: 'ok',
    error: null,
    ...overrides,
  }
}

test('deck-reload detail carries wheel value, puts, rendered identity, and spans', () => {
  const detail = buildDeckReloadDetail(report())
  assert.deepEqual(detail.trigger, {
    commitHash: 'b168ea8',
    buildReadyAt: 1791499784417,
    sourceRevision: 'dd6575f108a5',
    acceptSeq: 78257,
  })
  assert.deepEqual(detail.slides, { previous: 20, fresh: 23 })
  assert.deepEqual(detail.puts, [{ shapeId: 'shape:deck', token: '99790123' }])
  assert.equal(detail.refreshed, 1)
  assert.equal(detail.rendered.length, 1)
  assert.equal(detail.rendered[0].slideCount, 23)
  assert.deepEqual(detail.rendered[0].titles, ['Power, Bias, and Coverage', 'Revisiting the NSW Study'])
  assert.deepEqual(detail.timingMs, { fireToPuts: 50, putsToSettled: 1350, publishToRendered: 7983 })
  assert.equal(detail.outcome, 'ok')
  assert.equal(detail.error, null)
})

test('deck-reload detail tolerates missing trigger fields and unreadable frames', () => {
  const detail = buildDeckReloadDetail(report({
    trigger: { ...trigger, commitHash: null, buildReadyAt: null, sourceRevision: null, acceptSeq: null },
    puts: [{ shapeId: 'shape:deck', token: null }],
    rendered: [{
      shapeId: 'shape:deck',
      slideCount: null,
      titles: null,
      readyState: null,
      links: null,
      nullLinks: null,
      rules: null,
      geomW: null,
      geomH: null,
      unreadable: true,
    }],
    tPuts: null,
    tSettled: null,
    wallSettled: null,
    outcome: 'no-shapes',
  }))
  assert.deepEqual(detail.trigger, {
    commitHash: null,
    buildReadyAt: null,
    sourceRevision: null,
    acceptSeq: null,
  })
  assert.deepEqual(detail.puts, [{ shapeId: 'shape:deck', token: null }])
  assert.equal(detail.rendered[0].unreadable, true)
  assert.deepEqual(detail.timingMs, { fireToPuts: null, putsToSettled: null, publishToRendered: null })
  assert.equal(detail.outcome, 'no-shapes')
})

test('deck-reload detail caps titles and clamps negative spans', () => {
  const longTitle = 'x'.repeat(100)
  const detail = buildDeckReloadDetail(report({
    rendered: [{
      shapeId: 'shape:deck',
      slideCount: 1,
      titles: Array.from({ length: 50 }, () => longTitle),
      readyState: 'complete',
      links: 1,
      nullLinks: 0,
      rules: 5,
      geomW: 100,
      geomH: 100,
      unreadable: false,
    }],
    tPuts: 900,
    tSettled: 800,
  }))
  assert.equal(detail.rendered[0].titles.length, 40)
  assert.equal(detail.rendered[0].titles[0].length, 60)
  assert.deepEqual(detail.timingMs, { fireToPuts: 0, putsToSettled: 0, publishToRendered: 7983 })
})
