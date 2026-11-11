import assert from 'node:assert/strict'
import test from 'node:test'
import { agoLabel, buildListModel } from './build-list-model.mjs'

const now = Date.parse('2026-11-11T05:40:00Z')
const nsw = {
  name: 'nsw-precision-nov05', title: 'nsw-precision-nov05', mainFile: 'decks/nsw-precision-nov05.qmd',
  documentRoots: [{ path: 'decks/nsw-precision-nov05.qmd' }, { path: 'homework/homework-nsw-power.qmd' }],
  lastBuild: '2026-11-11T05:31:46Z', lastBuildSuccess: '2026-11-11T03:52:05Z',
}
const candy = {
  name: 'candy-oct27', title: 'Candy — working draft', documentRoots: [{ path: 'decks/candy-oct27.qmd' }],
  lastBuild: '2026-11-11T05:22:52Z', lastBuildSuccess: '2026-11-11T05:22:52Z',
}
const old = { name: 'old-paper', lastBuild: '2026-11-01T00:00:00Z', lastBuildSuccess: '2026-11-01T00:00:00Z' }

test('this project lists each document, and a homework failure names the homework', () => {
  const model = buildListModel({
    projectName: 'nsw-precision-nov05', projects: [nsw, candy, old], now,
    errors: [{ file: 'homework/homework-nsw-power.qmd', message: 'generator not in the build tree' }],
  })
  assert.deepEqual(model.thisProject.documents.map(row => [row.label, row.state]), [
    ['nsw-precision-nov05', 'built'],
    ['homework-nsw-power', 'failed'],
  ])
  assert.equal(model.thisProject.documents[1].errors[0].message, 'generator not in the build tree')
})

test('an error carrying only a file name finds its root; one with no file is the main document\'s', () => {
  const model = buildListModel({
    projectName: 'nsw-precision-nov05', projects: [nsw], now,
    errors: [{ file: 'homework-nsw-power.qmd', line: 4, message: 'a' }, { message: 'b' }],
  })
  assert.deepEqual(model.thisProject.documents.map(row => row.errors.map(error => error.message)), [['b'], ['a']])
})

test('other projects come after, built in the last day, newest first, never this project', () => {
  const model = buildListModel({ projectName: 'nsw-precision-nov05', projects: [old, candy, nsw], now })
  assert.deepEqual(model.others.map(row => [row.name, row.state, row.documents]), [['candy-oct27', 'built', ['candy-oct27']]])
})

test('a project whose last build is newer than its last success reads as failed', () => {
  const model = buildListModel({ projectName: 'candy-oct27', projects: [candy, nsw], now })
  assert.equal(model.others[0].state, 'failed')
})

test('a build in progress shows on every document', () => {
  const model = buildListModel({ projectName: 'nsw-precision-nov05', projects: [nsw], building: true, now })
  assert.deepEqual(model.thisProject.documents.map(row => row.state), ['building', 'building'])
})

test('ages read like the Agents panel', () => {
  assert.equal(agoLabel(now - 30_000, now), 'now')
  assert.equal(agoLabel(now - 8 * 60_000, now), '8m')
  assert.equal(agoLabel(now - 3 * 3600_000, now), '3h')
})

test("with no live build signal the pill still says this project's last build", async () => {
  const { projectLastLabel } = await import('./build-list-model.mjs')
  const failed = buildListModel({ projectName: 'nsw-precision-nov05', projects: [nsw], now, errors: [{ file: 'homework/homework-nsw-power.qmd', message: 'x' }] })
  assert.equal(projectLastLabel(failed, now), 'Last: failed · homework-nsw-power · 8m')
  const built = buildListModel({ projectName: 'candy-oct27', projects: [candy], now })
  assert.equal(projectLastLabel(built, now), 'Last: built · Candy — working draft · 17m')
  assert.equal(projectLastLabel(buildListModel({ projectName: 'never-built', projects: [], now }), now), null)
})
