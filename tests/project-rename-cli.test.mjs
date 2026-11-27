/**
 * **`tlda project rename --name` prints each phase, and the exact command
 * that finishes a rename that stopped.** A refusal that changed nothing
 * gets no re-run hint: its cause needs fixing first.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { renameCommand, renameFailureLines, renameReportLines } from '../cli/lib/project-rename.mjs'

test('each phase is printed, with what it did', () => {
  const lines = renameReportLines({ phases: [
    { phase: 'phase-0', state: 'start', checkouts: [{ daemonKey: 'mini:testing', sourceDir: '/work/course/_projects/deck-a' }] },
    { phase: 'phase-1', steps: [{ step: 'move-directory', action: 'moved' }, { step: 'build-artifacts', action: 'none' }], crossReferences: ['book'] },
    { phase: 'phase-2', followed: [{ daemonKey: 'mini:testing', sourceDir: '/work/course/_projects/deck-b' }] },
    { phase: 'phase-3' },
  ] })
  assert.deepEqual(lines, [
    'checked: 1 linked checkout(s): mini:testing /work/course/_projects/deck-a',
    'server renamed: move-directory moved; pointers in book',
    'checkouts followed: mini:testing /work/course/_projects/deck-b',
    'open clients told',
  ])
})

test('a rename that stopped after the server moved prints the command that finishes it', () => {
  const stopped = Object.assign(new Error('deck-a → deck-b: the server has renamed deck-a to deck-b, but the daemon mini:testing has not followed'), { body: { resumable: true } })
  assert.deepEqual(renameFailureLines(stopped, 'deck-a', 'deck-b'), [stopped.message, 'To finish it, run again: tlda project rename deck-a --name deck-b'])
  assert.equal(renameCommand('deck-a', 'deck-b'), 'tlda project rename deck-a --name deck-b')
})

test('a refusal that changed nothing gets no re-run hint', () => {
  const refused = Object.assign(new Error('"Bad Name" is not a project name'), { body: { resumable: false } })
  assert.deepEqual(renameFailureLines(refused, 'deck-a', 'Bad Name'), [refused.message])
  assert.deepEqual(renameFailureLines(new Error('Server not reachable'), 'a', 'b'), ['Server not reachable'])
})
