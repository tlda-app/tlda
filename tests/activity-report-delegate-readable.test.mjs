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
import { marked } from 'marked'

import { renderActivityGroup, taskCallActLine } from '../src/fleet/activity-render.mjs'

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

// 2026-11-11 (chat#10344028): a report or delegation that happened is read in
// its card, drawn from the report or delegate event. The call that made it is
// the same act again, so it draws nothing; showing the brief there made every
// Codex delegation appear twice, the second time as "sloppy garbage".
test('a report or delegation that happened is left to its card', () => {
  for (const call of [
    { _toolName: 'mcp__tlda__report', _toolInput: { task_id: 'fleet:a4f6-mwb95q6y', close: true, summary } },
    { _toolName: 'mcp__tlda__delegate', _toolInput: { agent: 'nsw-calc-argon', message: 'Redesign the calculation slides.' } },
    { _toolName: 'tlda/delegate', _toolInput: { agent: 'guidance', message: 'Investigate.' } },
  ]) {
    assert.equal(renderActivityGroup([{ from: 'fleet:scribe', _toolStatus: 'completed', ...call }], CTX), '', call._toolName)
  }
})

test('alongside other work the group keeps the other rows and drops only the delegation', () => {
  const doc = render([
    { from: 'fleet:scribe', _toolName: 'Read', _toolInput: { file_path: '/x/brief.md' }, _toolStatus: 'completed' },
    { from: 'fleet:scribe', _toolName: 'tlda/delegate', _toolInput: { agent: 'guidance', message: 'Investigate.' }, _toolStatus: 'completed' },
  ])
  const names = [...doc.querySelectorAll('.tool-line')].map(line => line.dataset.toolName)
  assert.deepEqual(names, ['Read'])
})

test('a delegation that failed made no card, so its row shows what it tried', () => {
  const brief = 'Redesign the calculation slides.\n\nRead the thread first.\n'
  const doc = render([{ from: 'fleet:scribe', _toolName: 'mcp__tlda__delegate', _toolInput: { agent: 'nsw-calc-argon', message: brief }, _toolStatus: 'error', _toolResult: { error: true, line: 'Delegate failed: no such agent' } }])
  assert.equal(doc.querySelector('.task-call-action').textContent, 'Delegating failed')
  assert.ok(doc.querySelector('.task-call-card .pretty-msg-body').textContent.includes('Read the thread first.'))
})

test('a clipped argument line stays passive without a show-all-arguments toggle box', () => {
  const doc = render([{ from: 'fleet:scribe', _toolName: 'mcp__tlda__annotations', _toolInput: { project: 'nsw-precision-nov05', note: summary }, _toolStatus: 'completed' }])
  const line = doc.querySelector('.tool-arg').textContent
  assert.ok(line.includes('…'), 'the one-line call is clipped')
  assert.equal(doc.querySelector('.tool-full-args'), null)
})

test('a short call has no full-arguments control', () => {
  const doc = render([{ from: 'fleet:scribe', _toolName: 'mcp__tlda__inbox', _toolInput: { view: 'recent' }, _toolStatus: 'completed' }])
  assert.equal(doc.querySelector('.tool-full-args'), null)
})

test("the act line names what a report or delegation did (used when the call failed and has no card)", () => {
  assert.equal(taskCallActLine('mcp__tlda__report', { task_id: 'fleet:a4f6-mwb95q6y', close: true, verified: true, summary }), 'closed task fleet:a4f6-mwb95q6y (verified)')
  assert.equal(
    taskCallActLine('mcp__tlda__delegate', { mint: { name: 'nsw-calc-argon', model: 'argon', effort: 'high' }, description: 'Redesign NSW calculation slides', file: 'brief.md', selector: 'brief' }, 'fleet:7340-mw9o6fq2'),
    'minted nsw-calc-argon (argon, high) → Redesign NSW calculation slides [fleet:7340-mw9o6fq2]',
  )
})

test('the group badge counts the rows it draws, not a delegation left to its card', () => {
  const doc = render([
    { from: 'fleet:scribe', _toolName: 'Read', _toolInput: { file_path: '/x/a.md' }, _toolStatus: 'completed' },
    { from: 'fleet:scribe', _toolName: 'Bash', _toolInput: { command: 'ls' }, _toolStatus: 'completed' },
    { from: 'fleet:scribe', _toolName: 'tlda/delegate', _toolInput: { agent: 'guidance', message: 'Investigate.' }, _toolStatus: 'completed' },
  ])
  assert.equal([...doc.querySelectorAll('.activity-count')].map(badge => badge.textContent).every(count => count === '2'), true)
})

// Trust review of aaf4bdeb6: the suppression also hid a delegate or report
// still running or with no status, so a pending or failed one showed nothing.
test('a delegate or report that has not completed stays visible until its card exists', () => {
  for (const status of ['started', undefined, 'error']) {
    const doc = render([{ from: 'fleet:scribe', _toolName: 'tlda/delegate', _toolInput: { agent: 'guidance', message: 'Investigate.' }, _toolStatus: status }])
    assert.deepEqual([...doc.querySelectorAll('.tool-line')].map(line => line.dataset.toolName), ['tlda/delegate'], String(status))
  }
})

// The badge counts rows as drawn: dedupTools folds consecutive reads of
// different files into one row, so four reads draw one row.
test('the badge counts rows after repeated calls are merged', () => {
  const doc = render([
    ...['a', 'b', 'c', 'd'].map(name => ({ from: 'fleet:scribe', _toolName: 'Read', _toolArg: `/x/${name}.md`, _toolInput: { file_path: `/x/${name}.md` }, _toolStatus: 'completed' })),
    { from: 'fleet:scribe', _toolName: 'Bash', _toolArg: 'ls', _toolInput: { command: 'ls' }, _toolStatus: 'completed' },
  ])
  const rows = doc.querySelectorAll('.tool-line').length
  assert.equal(rows, 2)
  assert.equal([...doc.querySelectorAll('.activity-count')].map(badge => badge.textContent).every(count => count === String(rows)), true)
})

// Skip, 2026-11-13 (chat#10453908): the row for delegate(help: true) showed
// "listed delegation choices" and one line, "agy: gemini-flash -> ...", and
// he could not tell whether that was the answer or a clipped rendering of it.
const HELP = [
  'agy [effort low|medium|high, default medium]: opus-agy -> claude-opus-5-5',
  'claude [effort low|medium|high, default medium]: fable -> claude-fable-5-1, opus -> claude-opus-5-5, sonnet',
  'codex: astra -> gpt-6-astra [effort low|medium|high|max, default medium], luna -> gpt-6-luna [effort low|medium|high|max, default max]',
  'deepseek [effort low|medium|high|max, default max]: deepseek -> deepseek-flash[1m]',
  'gemini: argon -> gemini-4-argon [effort low|medium|high, default high], hydrogen -> gemini-4-hydrogen [effort low|medium|high|xhigh, default high]',
  'goose [effort low|medium|high, default medium]: glm -> z-ai/glm-5.2',
  'muse [effort low|medium|high|max, default max]: muse -> muse-spark-1.3-contributor',
  'Default: muse',
  'Permission profiles: app-dev, writer',
  'Machines: mini, air',
  'Mint targets your own machine by default; an operator sets spawn_machine_id per minter.',
].join('\n')

test('saved delegate help shows one model per row with no duplicate heading or digest', () => {
  for (const call of [
    { _toolName: 'mcp__tlda__delegate', _toolInput: { help: true } },
    { _toolName: 'call_mcp_tool', _toolInput: { ServerName: 'tlda', ToolName: 'delegate', Arguments: { help: true } } },
  ]) {
    // A fold height below the help's line count proves the block is not folded
    // rather than merely short enough to escape the fold.
    const html = renderActivityGroup([{ from: 'fleet:scribe', _toolStatus: 'completed', ...call,
      _toolResult: { line: HELP.split('\n')[0] }, _prettyResult: HELP }], {
      ...CTX, renderMarkdown: value => marked.parse(value, { breaks: true }), foldHeights: { toolMarkdown: 4 },
    })
    const doc = new JSDOM(html).window.document
    const block = doc.querySelector('.tool-pretty-markdown')
    assert.ok(block, call._toolName)
    assert.equal(block.querySelector('.code-block-lang'), null)
    assert.equal(block.querySelector('.fold-body').classList.contains('code-collapsed'), false, 'not folded')
    assert.equal(block.querySelector('.code-block-toggle'), null, 'no show-all control')
    assert.deepEqual([...block.querySelectorAll('strong')].map(el => el.textContent), [
      'agy', 'opus-agy', 'claude', 'fable', 'opus', 'sonnet', 'codex', 'astra', 'luna',
      'deepseek', 'deepseek', 'gemini', 'argon', 'hydrogen', 'goose', 'glm', 'muse', 'muse',
    ])
    for (const line of ['muse · effort low|medium|high|max · default max', 'Machines: mini, air', 'Mint targets your own machine']) {
      assert.ok(block.textContent.includes(line), `${call._toolName}: ${line}`)
    }
    assert.equal(doc.querySelectorAll('.tool-detail').length, 0, 'the first line is not repeated as a digest')
    assert.equal(doc.body.textContent.split('opus-agy → claude-opus-5-5').length - 1, 1)
  }
})

test('delegate help keeps pending, failed and empty results legible', () => {
  const call = { from: 'fleet:scribe', _toolName: 'tlda/delegate', _toolInput: { help: true } }
  assert.equal(render([{ ...call, _toolStatus: 'started' }]).querySelector('.tool-pretty-result'), null)

  const failed = render([{ ...call, _toolStatus: 'error', _toolResult: { error: 'Cannot delegate: not logged in.' } }])
  assert.equal(failed.querySelector('.tool-error').textContent, '✗ Cannot delegate: not logged in.')

  const emptyResult = `No spawn models found.\n${HELP.split('\n').slice(-3).join('\n')}`
  const empty = render([{ ...call, _toolStatus: 'completed', _prettyResult: emptyResult }])
  assert.equal(empty.querySelector('.fold-body').textContent, emptyResult)
  assert.equal(empty.querySelector('.code-block-lang'), null)
})

test('a help row whose result did not cross keeps its one-line digest', () => {
  const doc = render([{ from: 'fleet:scribe', _toolName: 'mcp__tlda__delegate', _toolInput: { help: true }, _toolStatus: 'completed', _toolResult: { line: 'agy: opus-agy -> claude-opus-5-5' } }])
  assert.equal(doc.querySelector('.tool-detail').textContent, 'agy: opus-agy -> claude-opus-5-5')
})
