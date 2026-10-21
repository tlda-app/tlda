import test from 'node:test'
import assert from 'node:assert/strict'
import { describeSyncRefusal } from './git-sync-manager.mjs'

// 2026-10-20: every save of Skip's deck was refused WrongHead for two and a
// half hours and the only words anywhere were the status name. The sentence
// has to carry both revisions, say that nothing has built, and give the
// command. This pins that.
test('a WrongHead refusal names both revisions, the consequence, and the merge command', () => {
  const sourceDir = '/Users/skip/work/teaching/qtm285-materials/_projects/chapter-quality-assurance-slides'
  const head = '095a37fccff2eefe1b37eba95783540b554fa72b'
  const revision = 'eab6b074a19c95cbe2e5bcddeb8f554bd0880649'
  const text = describeSyncRefusal({ project: 'quality-assurance-deck', sourceDir, result: { status: 'WrongHead', head, revision } })
  assert.match(text, /quality-assurance-deck: your edits are not reaching the project/)
  assert.match(text, /accepted revision is 095a37f/)
  assert.match(text, /eab6b07 does not descend from it/)
  assert.match(text, /Nothing saved here since then has been built/)
  assert.ok(text.includes(`git -C ${sourceDir} merge ${head}`), text)
})

test('a refusal that composed its own reason keeps it; one without a reason reports the status', () => {
  assert.equal(describeSyncRefusal({ project: 'p', sourceDir: '/x', result: { status: 'not-on-work-branch', reason: 'p: on main, must be on tlda/p' } }), 'p: on main, must be on tlda/p')
  assert.equal(describeSyncRefusal({ project: 'p', sourceDir: '/x', result: { status: 'conflict-held' } }), 'p: proposal not accepted: conflict-held')
  assert.equal(describeSyncRefusal({ project: 'p', sourceDir: '/x', result: { status: 'WrongHead' } }), 'p: proposal not accepted: WrongHead')
})
