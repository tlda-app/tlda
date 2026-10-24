import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { latestProjectBuildCard, projectBuildLogUrl } from '../src/pills/build-panel-diagnostics.mjs'
import { chatCardMarkdown } from '../src/fleet/chat-card-markdown.mjs'
import { queueDetailSections, reduceQueueSignal, initialQueueState } from '../src/pills/build-queue-label.mjs'

const card = (timestamp, fields = {}) => ({ timestamp, metadata: { type: 'build_result', name: 'paper', hash: 'abc123', ...fields } })

test('panel preserves the existing chat-card diagnostics without truncating the cause', () => {
  const event = card(1000, {
    buildFailed: 'Render failed', errors: [{ message: 'ERROR: missing input\nsecond line of cause' }],
    warnings: ['warning detail'], summary: 'Build summary', lintFindings: [{ text: 'lint detail' }],
    buildFiles: ['chapters/main.qmd'], lastBuildSuccess: '2026-10-01T12:00:00Z',
  })
  const result = latestProjectBuildCard([event], 'paper')
  assert.equal(result.markdown, chatCardMarkdown(event, event.metadata).markdown)
  for (const text of ['missing input', 'second line of cause', 'warning detail', 'Build summary', 'lint detail', 'chapters/main.qmd', 'remains served']) {
    assert.ok(result.markdown.includes(text), text)
  }
  assert.equal(result.label, 'Last recorded build: failed')
})

test('latest card is project-scoped and time-ordered, including success after failure', () => {
  const newest = card('2026-10-24T12:00:00Z', { warnings: ['still useful'] })
  const events = [newest, card(1, { buildFailed: 'old failure' }), card(Date.now(), { name: 'other' }), card('invalid')]
  const result = latestProjectBuildCard(events, 'paper')
  assert.equal(result.timestamp, Date.parse(newest.timestamp))
  assert.equal(result.label, 'Last recorded build: done')
  assert.ok(!result.markdown.includes('old failure'))
  assert.match(result.markdown, /still useful/)
  assert.equal(latestProjectBuildCard(events, 'absent'), null)
})

test('runtime and mirror failures are not presented as successful builds', () => {
  for (const field of ['runtimeError', 'mirrorFailed', 'katexError']) {
    assert.equal(latestProjectBuildCard([card(1, { [field]: 'cause' })], 'paper').label, 'Last recorded build: failed')
  }
})

test('log reference uses the existing authenticated current-status route, never a card hash', () => {
  assert.equal(projectBuildLogUrl('a b/#'), '/api/projects/a%20b%2F%23/build/status')
  const route = readFileSync(new URL('../server/routes/projects.mjs', import.meta.url), 'utf8')
  assert.match(route, /router.get\('\/:name\/build\/status', requireRead/)
  const status = route.slice(route.indexOf("router.get('/:name/build/status'"), route.indexOf("router.get('/:name/build/errors'"))
  assert.match(status, /log: buildLog/)
  assert.match(status, /logModified,/)
  assert.match(status, /logMissing,/)
})

test('terminal queue result clears in-flight state independently of recorded card diagnostics', () => {
  const started = reduceQueueSignal(initialQueueState(), { stage: 'started', revision: 'source-revision', acceptSeq: 2, timestamp: 1000 })
  const terminal = reduceQueueSignal(started, { stage: 'terminal', revision: 'source-revision', acceptSeq: 2, disposition: 'failed', timestamp: 2000 })
  assert.equal(terminal.current, null)
  assert.equal(queueDetailSections(terminal).now.state, 'idle')
  assert.match(queueDetailSections(terminal).last.lines[0], /failed/)
  const source = readFileSync(new URL('../src/pills/BuildProgressPill.tsx', import.meta.url), 'utf8')
  assert.match(source, /case 'done':\s+label = 'done'/)
  assert.match(source, /Latest recorded build card/)
  assert.match(source, /Current project build log and status \(JSON\)/)
  assert.match(source, /\{buildCard.markdown\}/, 'render diagnostics as escaped React text')
})
