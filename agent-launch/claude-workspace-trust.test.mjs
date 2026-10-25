import test from 'node:test'
import assert from 'node:assert/strict'
import { claudeStartupDialogAction, dismissDevchannels } from './tmux.mjs'

// Measured startup wording, with the private workspace path replaced. The
// default was No, not Yes.
const cwd = '/workspace/paper'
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
  const sent = []
  const tmuxExec = async (_socket, command, ...args) => {
    if (command === 'capture-pane') return { stdout: pane }
    const key = args.at(-1); sent.push(key)
    if (key === 'Down') { selected = 'Yes'; pane = dialog(cwd, selected) }
    if (key === 'Enter' && stage === 'trust') {
      assert.equal(selected, 'Yes'); stage = 'development'
      pane = 'WARNING: Loading development-channels\n❯ 1. I am using this for local development\n2. Exit\nEnter to confirm'
    } else if (key === 'C-m' && stage === 'development') pane = 'Claude ready\n❯ '
    return { stdout: '' }
  }
  assert.equal(await dismissDevchannels('test', { cwd, tmuxExec, sleep: async () => {}, timeoutMs: 1000 }), true)
  assert.deepEqual(sent, ['Down', 'Enter', '1', 'C-m'])
})

test('a mismatched workspace names the path and receives no keypress', async () => {
  const sent = []
  await assert.rejects(dismissDevchannels('test', {
    cwd, timeoutMs: 1000, sleep: async () => {},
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
    cwd, timeoutMs: 1000, sleep: async () => {},
    tmuxExec: async (_s, command, ...args) => {
      if (command === 'capture-pane') return { stdout: pane }
      sent.push(args.at(-1)); pane = dialog('/other/project', 'Yes'); return { stdout: '' }
    },
  }), /displayed "\/other\/project"/)
  assert.deepEqual(sent, ['Down'])
})
