import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { claudeStartupDialogAction, dismissDevchannels } from './tmux.mjs'

// Measured startup wording, with the private workspace path replaced. The
// default was No, not Yes.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-workspace-trust-'))
const cwd = path.join(root, 'paper')
fs.mkdirSync(cwd)
after(() => fs.rmSync(root, { recursive: true, force: true }))
const paneId = '%123'
const dialog = (workspace = cwd, selected = 'No') => `
 Accessing workspace:

 ${workspace}

 Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source
 project, or work from your team). If not, take a moment to review what's in this folder first.

 Claude Code'll be able to read, edit, and execute files here.

 Security guide

 ${selected === 'No' ? '❯' : ' '} No, exit
 ${selected === 'Yes' ? '❯' : ' '} Yes, I trust this folder

 Enter to confirm · Esc to cancel
`

test('measured workspace question requires the exact mint cwd', () => {
  assert.equal(claudeStartupDialogAction(dialog(), { cwd }), 'workspace-trust')
  assert.throws(() => claudeStartupDialogAction(dialog('/other/project'), { cwd }), /displayed "\/other\/project"/)
  assert.throws(() => claudeStartupDialogAction(dialog()), /expected mint cwd null/)
  assert.equal(claudeStartupDialogAction('Some other question: Enter to confirm', { cwd }), null)
})

test('trust selects Yes and still dismisses the later development-channels warning', async () => {
  let pane = dialog(), selected = 'No', stage = 'trust'
  const sent = [], operations = []
  const tmuxExec = async (_socket, command, ...args) => {
    assert.equal(args[args.indexOf('-t') + 1], paneId, 'a session-current-pane switch cannot change the target')
    if (command === 'capture-pane') { operations.push('capture'); return { stdout: pane } }
    const key = args.at(-1); sent.push(key)
    if (key === 'Enter') assert.equal(operations.at(-1), 'capture', 'no sleep or other operation follows the final screen read')
    operations.push(key)
    if (key === 'Down') { selected = 'Yes'; pane = dialog(cwd, selected) }
    if (key === 'Enter' && stage === 'trust') {
      assert.equal(selected, 'Yes'); stage = 'development'
      pane = 'WARNING: Loading development-channels\n❯ 1. I am using this for local development\n2. Exit\nEnter to confirm'
    } else if (key === 'C-m' && stage === 'development') pane = 'Claude ready\n❯ '
    return { stdout: '' }
  }
  assert.equal(await dismissDevchannels('test', { cwd, paneId, tmuxExec, sleep: async () => { operations.push('sleep') }, timeoutMs: 1000 }), true)
  assert.deepEqual(sent, ['Down', 'Enter', '1', 'C-m'])
})

test('a mismatched workspace names the path and receives no keypress', async () => {
  const sent = []
  await assert.rejects(dismissDevchannels('test', {
    cwd, paneId, timeoutMs: 1000, sleep: async () => {},
    tmuxExec: async (_s, command, ...args) => {
      if (command === 'capture-pane') return { stdout: dialog('/other/project') }
      sent.push(args.at(-1)); return { stdout: '' }
    },
  }), /displayed "\/other\/project", expected mint cwd/)
  assert.deepEqual(sent, [])
})

test('a changed path after selecting Yes is refused before confirmation', async () => {
  let pane = dialog(); const sent = []
  await assert.rejects(dismissDevchannels('test', {
    cwd, paneId, timeoutMs: 1000, sleep: async () => {},
    tmuxExec: async (_s, command, ...args) => {
      if (command === 'capture-pane') return { stdout: pane }
      sent.push(args.at(-1)); pane = dialog('/other/project', 'Yes'); return { stdout: '' }
    },
  }), /displayed "\/other\/project"/)
  assert.deepEqual(sent, ['Down'])
})

test('workspace comparison uses realpath, including a symlinked mint cwd', () => {
  const alias = path.join(root, 'paper-alias')
  fs.symlinkSync(cwd, alias)
  assert.equal(claudeStartupDialogAction(dialog(fs.realpathSync(cwd)), { cwd: alias }), 'workspace-trust')
  const different = path.join(root, 'other-paper'); fs.mkdirSync(different)
  assert.throws(() => claudeStartupDialogAction(dialog(different), { cwd: alias }), /workspace trust refused/)
})

test('only the last contiguous live dialog supplies its workspace path', () => {
  const stale = dialog('/other/project')
  assert.equal(claudeStartupDialogAction(stale + '\n' + dialog(), { cwd }), 'workspace-trust')
  assert.throws(() => claudeStartupDialogAction(dialog() + '\n' + stale, { cwd }), /displayed "\/other\/project"/)
  assert.equal(claudeStartupDialogAction(dialog() + '\nClaude ready\n❯ ', { cwd }), null, 'an old dialog above a live composer is not current')
  assert.equal(claudeStartupDialogAction('Accessing workspace:\n/other/project\n\n' + dialog(), { cwd }), 'workspace-trust')
  assert.equal(claudeStartupDialogAction('Accessing workspace:\n/other/project\n\nSome unrelated question\nNo, exit\nYes, I trust this folder\nEnter to confirm', { cwd }), null)
  assert.equal(claudeStartupDialogAction('Loading development-channels\nI am using this for local development\nAccessing workspace:\n/other/project\nEnter to confirm', { cwd }), null, 'an incomplete workspace question never borrows an old dialog action')
})

test('switching the session current pane cannot redirect trust captures or keys', async () => {
  let current = paneId, own = dialog(), done = false
  const keys = []
  const tmuxExec = async (_s, command, ...args) => {
    const target = args[args.indexOf('-t') + 1]
    if (command === 'capture-pane') {
      const shown = target === paneId ? own : dialog('/other/project')
      current = '%999' // A user selects another pane after the first observation.
      return { stdout: shown }
    }
    keys.push({ target, key: args.at(-1) })
    assert.notEqual(current, paneId)
    if (args.at(-1) === 'Down') own = dialog(cwd, 'Yes')
    if (args.at(-1) === 'Enter') { done = true; own = 'Claude ready\n❯ ' }
    return { stdout: '' }
  }
  await dismissDevchannels('test', { cwd, paneId, tmuxExec, sleep: async () => {}, noDialogGraceMs: -1, timeoutMs: 1000 })
  assert.equal(done, true)
  assert.deepEqual(keys, [{ target: paneId, key: 'Down' }, { target: paneId, key: 'Enter' }])
})
