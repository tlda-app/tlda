/**
 * A report or delegation reads as itself in the thread, and no argument line
 * ends in an ellipsis that cannot be opened.
 *
 * Skip, 2026-11-10 6:01 PM (chat#10307754-10307760), reading prec-scribe's
 * thread: "the report. i couldnt read it / the task delegation / i couldnt
 * read it / it's not there in raw form / the fucking top of some json garbage
 * is readable".
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

import { renderActivityGroup } from '../src/fleet/activity-render.mjs'

const CTX = {
  agentLabel: () => 'prec-scribe',
  getNickClass: () => '',
  getAgents: () => [],
  renderMarkdown: value => value,
  highlightSyntax: value => value,
  langFromFilePath: () => '',
}

const render = group => new JSDOM(renderActivityGroup(group, CTX)).window.document
const summary = "Dan's five-slide package is applied and built (nsw-precision-nov05 build 8cb8c3, all five slides checked against his list, nothing left open)."

test("a closing report shows its whole summary", () => {
  const doc = render([{ from: 'fleet:scribe', _toolName: 'mcp__tlda__report', _toolInput: { task_id: 'fleet:a4f6-mwb95q6y', close: true, summary }, _toolStatus: 'completed' }])
  const block = doc.querySelector('.tool-pretty-markdown')
  assert.ok(block, 'the report renders a body')
  assert.ok(block.textContent.includes(summary), 'with the whole summary, not 80 characters of it')
})

test('a delegation with a message shows the whole brief', () => {
  const brief = 'Redesign the calculation slides.\n\nRead the thread first.\n'.repeat(5)
  const doc = render([{ from: 'fleet:scribe', _toolName: 'mcp__tlda__delegate', _toolInput: { agent: 'nsw-calc-argon', message: brief }, _toolStatus: 'completed' }])
  assert.ok(doc.querySelector('.tool-pretty-markdown').textContent.includes('Read the thread first.'))
})

test('a delegation whose brief is a file mounts the task it created', () => {
  const doc = render([{
    from: 'fleet:scribe', _toolName: 'mcp__tlda__delegate', _toolStatus: 'completed',
    _toolInput: { mint: { name: 'nsw-calc-argon', model: 'argon' }, file: 'nsw-calc-redesign-brief.md', selector: 'brief' },
    _prettyResult: 'Minted nsw-calc-argon and delegated [fleet:7340-mw9o6fq2] to fleet:734068af',
  }])
  const mount = doc.querySelector('.task-brief-body')
  assert.ok(mount, 'the row mounts the task brief')
  assert.deepEqual(JSON.parse(mount.getAttribute('data-semantic-operation')), { kind: 'task', task_id: 'fleet:7340-mw9o6fq2' })
})

test('a clipped argument line opens to every argument in full', () => {
  const doc = render([{ from: 'fleet:scribe', _toolName: 'mcp__tlda__task-append', _toolInput: { task_id: 'fleet:a4f6-mwb95q6y', message: summary }, _toolStatus: 'completed' }])
  const line = doc.querySelector('.tool-arg').textContent
  assert.ok(line.includes('…'), 'the one-line call is clipped')
  const full = doc.querySelector('.tool-full-args')
  assert.ok(full, 'so the row has the full arguments behind a click')
  assert.ok(full.textContent.includes(summary))
})

test('a short call has no full-arguments control', () => {
  const doc = render([{ from: 'fleet:scribe', _toolName: 'mcp__tlda__inbox', _toolInput: { view: 'recent' }, _toolStatus: 'completed' }])
  assert.equal(doc.querySelector('.tool-full-args'), null)
})

test("a report's row says the act, and a delegation by file reads its task from the result's task id", () => {
  const report = render([{ from: 'fleet:scribe', _toolName: 'mcp__tlda__report', _toolInput: { task_id: 'fleet:a4f6-mwb95q6y', close: true, verified: true, summary }, _toolStatus: 'completed' }])
  assert.equal(report.querySelector('.tool-arg').textContent, 'closed task fleet:a4f6-mwb95q6y (verified)')
  assert.equal((report.body.textContent.match(/five-slide package/g) || []).length, 2, 'the summary below, and once more only behind "show all arguments"')

  const mint = render([{
    from: 'fleet:scribe', _toolName: 'mcp__tlda__delegate', _toolStatus: 'completed', _resultTaskId: 'fleet:7340-mw9o6fq2',
    _toolInput: { mint: { name: 'nsw-calc-argon', model: 'argon', effort: 'high' }, description: 'Redesign NSW calculation slides', file: 'brief.md', selector: 'brief' },
  }])
  assert.equal(mint.querySelector('.tool-arg').textContent, 'minted nsw-calc-argon (argon, high) → Redesign NSW calculation slides [fleet:7340-mw9o6fq2]')
  assert.deepEqual(JSON.parse(mint.querySelector('.task-brief-body').getAttribute('data-semantic-operation')), { kind: 'task', task_id: 'fleet:7340-mw9o6fq2' })
})
