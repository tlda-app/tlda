import test from 'node:test'
import assert from 'node:assert/strict'
import { courseLockRows } from './course-lock-rows.mjs'

const collections = [{
  owner: 'qtm285-book',
  primary: true,
  members: [{ name: 'homework-07', state: 'linked' }, { name: 'chapter-bootstrap', state: 'linked' }],
}]
const knownProjects = ['qtm285-book', 'homework-07', 'chapter-bootstrap', 'nested-in-course', 'balancing-act', 'tlda']
// The directory rule from the bindings: a checkout under the course nests under it.
const parents = { 'nested-in-course': 'qtm285-book' }
const agent = (id, project, extra = {}) => ({ id, labels: project ? [`project:${project}`] : [], metadata: {}, route_daemon_key: 'mini:testing', ...extra })

test('course agents are the book and everything under it in the Agents filter hierarchy', () => {
  const rows = courseLockRows({
    daemonKey: 'mini:testing', courseProject: 'qtm285-book', knownProjects, parents, collections,
    agents: [
      agent('fleet:book', 'qtm285-book'),
      agent('fleet:hw', 'homework-07'),
      agent('fleet:chapter', null, { metadata: { project: 'chapter-bootstrap' } }),
      agent('fleet:nested', 'nested-in-course'),
      agent('fleet:talk', 'balancing-act'),
      agent('fleet:app', 'tlda'),
      agent('fleet:none', null),
      agent('fleet:fresh', 'homework-07', { route_daemon_key: undefined, metadata: { spawn_daemon_key: 'mini:testing' } }),
      agent('fleet:elsewhere', 'homework-07', { route_daemon_key: 'laptop:testing' }),
      agent('fleet:human', 'homework-07', { human: true }),
    ],
  })
  assert.deepEqual(rows, [
    { fleetId: 'fleet:book', course: true },
    { fleetId: 'fleet:hw', course: true },
    { fleetId: 'fleet:chapter', course: true },
    { fleetId: 'fleet:nested', course: true },
    { fleetId: 'fleet:talk', course: false },
    { fleetId: 'fleet:app', course: false },
    { fleetId: 'fleet:none', course: false },
    { fleetId: 'fleet:fresh', course: true },
  ])
})

test('with no primary book configured nobody is a course agent, and every agent of the daemon still gets a row', () => {
  const rows = courseLockRows({ daemonKey: 'mini:testing', courseProject: null, knownProjects, parents, collections,
    agents: [agent('fleet:hw', 'homework-07'), agent('fleet:app', 'tlda')] })
  assert.deepEqual(rows, [{ fleetId: 'fleet:hw', course: false }, { fleetId: 'fleet:app', course: false }])
})
