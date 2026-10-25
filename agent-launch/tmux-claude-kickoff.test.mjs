import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { injectClaudePrompt } from './tmux.mjs'
import { markMcpToolsListed } from '../shared/mcp-ready.mjs'

// Claude's composer as Claude draws it: a box of rules with the footer below.
const RULE = '─'.repeat(40)
const claudePane = (composer = '', { above = '', footer = '? for shortcuts' } = {}) =>
  `${above}\n${RULE}\n❯ ${composer}\n${RULE}\n  ${footer}\n`
const runningTurn = (prompt) => claudePane('', { above: `❯ ${prompt}\n\n✻ Thinking…`, footer: 'esc to interrupt' })

// Fresh Claude mints carry the kickoff on argv, so only wake and resume reach
// this path. It used to `return true` immediately after the keypress, having
// looked at nothing -- which made a kickoff parked in the composer report as
// delivered and left the caller with no way to tell.

test('Claude prompt injection confirms the submission before reporting delivery', async () => {
  const prompt = 'Call login() and check your inbox.'
  let composer = ''
  const pane = () => claudePane(composer)
  let enterCount = 0
  const tmuxExec = async (_socket, command, ...args) => {
    if (command === 'capture-pane') return { stdout: pane() }
    assert.equal(command, 'send-keys')
    if (args.at(-1) === 'C-u') composer = ''
    else if (args.at(-1) === 'Enter') {
      enterCount += 1
      composer = ''
    } else if (args.at(-1) === prompt) composer = prompt
    return { stdout: '' }
  }

  const delivered = await injectClaudePrompt('fleet-agent', prompt, {
    timeoutMs: 2000,
    tmuxExec,
    dialogGraceMs: 0,
    sleep: async () => {},
  })

  assert.equal(delivered, true)
  assert.equal(enterCount, 1)
})

test('Claude prompt injection that cannot confirm submission leaves no prompt in the composer', async () => {
  const prompt = 'Call login() and check your inbox.'
  // Enter never submits: the kickoff stays in the composer however often we try.
  let composer = ''
  const pane = () => claudePane(composer)
  let enterCount = 0
  const tmuxExec = async (_socket, command, ...args) => {
    if (command === 'capture-pane') return { stdout: pane() }
    assert.equal(command, 'send-keys')
    if (args.at(-1) === 'C-u') composer = ''
    else if (args.at(-1) === 'Enter') enterCount += 1
    else if (args.at(-1) === prompt) composer = prompt
    return { stdout: '' }
  }

  const delivered = await injectClaudePrompt('fleet-agent', prompt, {
    timeoutMs: 1200,
    tmuxExec,
    dialogGraceMs: 0,
  })

  assert.equal(delivered, false, 'an unconfirmed submission is not a delivery')
  assert.ok(enterCount >= 1, 'it did try to submit')
  assert.equal(composer, '', 'the composer was cleared rather than left holding the kickoff')
})

test('Claude prompt injection reports delivery when the harness starts working', async () => {
  const prompt = 'Call login() and check your inbox.'
  let pane = claudePane()
  const tmuxExec = async (_socket, command, ...args) => {
    if (command === 'capture-pane') return { stdout: pane }
    assert.equal(command, 'send-keys')
    if (args.at(-1) === prompt) pane = claudePane(prompt)
    // The composer keeps the text on screen and the harness starts below it.
    if (args.at(-1) === 'Enter') pane = runningTurn(prompt)
    return { stdout: '' }
  }

  const delivered = await injectClaudePrompt('fleet-agent', prompt, {
    timeoutMs: 2000,
    tmuxExec,
    dialogGraceMs: 0,
    sleep: async () => {},
  })

  assert.equal(delivered, true)
})

// Claude draws its prompt seconds before it has listed the tlda MCP's tools,
// and a kickoff typed in between runs without them (shared/mcp-ready.mjs).
test('Claude prompt injection types nothing until the MCP has had its tools listed', async () => {
  const prompt = 'Call login() and check your inbox.'
  const readyFile = path.join(mkdtempSync(path.join(tmpdir(), 'mcp-ready-')), 'session.json')
  const typed = []
  let polls = 0
  const tmuxExec = async (_socket, command, ...args) => {
    if (command === 'capture-pane') return { stdout: typed.includes(prompt) ? runningTurn(prompt) : claudePane() }
    typed.push(args.at(-1))
    return { stdout: '' }
  }
  const sleep = async () => {
    polls += 1
    if (polls === 5) {
      assert.deepEqual(typed, [], 'nothing typed while the tools are unlisted')
      markMcpToolsListed(readyFile)
    }
  }
  const report = {}
  const delivered = await injectClaudePrompt('fleet-agent', prompt, { timeoutMs: 2000, tmuxExec, dialogGraceMs: 0, sleep, mcpReadyFile: readyFile, report })
  assert.equal(delivered, true)
  assert.ok(polls >= 5, 'it waited for the listing')
  assert.ok(typed.includes(prompt), 'it typed once the listing was recorded')
  assert.equal(report.stage, 'submitted')
})

test('Claude prompt injection reports a tool listing that never came', async () => {
  const prompt = 'Call login() and check your inbox.'
  const readyFile = path.join(mkdtempSync(path.join(tmpdir(), 'mcp-ready-')), 'session.json')
  const typed = []
  const tmuxExec = async (_socket, command, ...args) => {
    if (command === 'capture-pane') return { stdout: claudePane() }
    typed.push(args.at(-1))
    return { stdout: '' }
  }
  const report = {}
  const delivered = await injectClaudePrompt('fleet-agent', prompt, { timeoutMs: 600, tmuxExec, dialogGraceMs: 0, mcpReadyFile: readyFile, report })
  assert.equal(delivered, false)
  assert.equal(report.stage, 'mcp-tools-not-listed')
  assert.deepEqual(typed, [], 'a toolless session was never given the kickoff')
})

// A dev-channels `1` that landed after the dialog closed, then two newlines:
// the composer a wake on the Mini was left with. The kickoff goes in alone.
test('Claude prompt injection clears a stray multi-row composer before typing', async () => {
  const prompt = 'Call login() and check your inbox.'
  let rows = ['1', '', '']
  let submitted = null
  const tmuxExec = async (_socket, command, ...args) => {
    if (command === 'capture-pane') return { stdout: submitted ? runningTurn(submitted) : `${RULE}\n❯ ${rows.join('\n')}\n${RULE}\n  ? for shortcuts\n` }
    const keys = args.at(-1)
    if (keys === 'C-u') rows = rows.length > 1 ? rows.slice(0, -1) : ['']
    else if (keys === 'Enter') submitted = rows.join('\n')
    else rows[rows.length - 1] += keys
    return { stdout: '' }
  }
  const report = {}
  const delivered = await injectClaudePrompt('fleet-agent', prompt, { timeoutMs: 2000, tmuxExec, dialogGraceMs: 0, sleep: async () => {}, report })
  assert.equal(delivered, true)
  assert.equal(submitted, prompt)
})

test('Claude prompt injection leaves a draft alone and types nothing', async () => {
  const prompt = 'Call login() and check your inbox.'
  const typed = []
  const tmuxExec = async (_socket, command, ...args) => {
    if (command === 'capture-pane') return { stdout: claudePane('draft a person is writing') }
    typed.push(args.at(-1))
    return { stdout: '' }
  }
  const report = {}
  const delivered = await injectClaudePrompt('fleet-agent', prompt, { timeoutMs: 600, tmuxExec, dialogGraceMs: 0, report })
  assert.equal(delivered, false)
  assert.equal(report.stage, 'composer-occupied')
  assert.equal(report.composerChars, 'draft a person is writing'.length)
  assert.equal(JSON.stringify(report).includes('draft'), false, 'the draft text is not reported')
  assert.deepEqual(typed, [], 'not even C-u went to a draft')
})

test('Claude prompt injection does not type when a turn starts while the residue is cleared', async () => {
  const prompt = 'Call login() and check your inbox.'
  let rows = ['1']
  let busy = false
  const typed = []
  const tmuxExec = async (_socket, command, ...args) => {
    if (command === 'capture-pane') return { stdout: busy ? runningTurn('something else') : `${RULE}\n❯ ${rows.join('\n')}\n${RULE}\n  ? for shortcuts\n` }
    typed.push(args.at(-1))
    if (args.at(-1) === 'C-u') {
      rows = ['']
      busy = true
    }
    return { stdout: '' }
  }
  const report = {}
  const delivered = await injectClaudePrompt('fleet-agent', prompt, { timeoutMs: 600, tmuxExec, dialogGraceMs: 0, report })
  assert.equal(delivered, false)
  assert.deepEqual(typed, ['C-u'], 'nothing typed into a running turn')
})

test('Claude prompt injection types nothing once the owned pane holds another process', async () => {
  const prompt = 'Call login() and check your inbox.'
  const owned = { session: 'fleet-agent', sessionId: '$4', paneId: '%7', panePid: 900, panePidStart: 'start' }
  const typed = []
  const targets = new Set()
  const tmuxExec = async (_socket, command, ...args) => {
    targets.add(args[args.indexOf('-t') + 1])
    if (command === 'display-message') return { stdout: '$4 %7 901\n' }
    if (command === 'capture-pane') return { stdout: claudePane() }
    typed.push(args.at(-1))
    return { stdout: '' }
  }
  const report = {}
  const delivered = await injectClaudePrompt('fleet-agent', prompt, { timeoutMs: 600, tmuxExec, dialogGraceMs: 0, sleep: async () => {}, owned, listProcesses: async () => '901 1 later\n', report })
  assert.equal(delivered, false)
  assert.equal(report.stage, 'runtime-not-owned')
  assert.deepEqual(typed, [])
  assert.deepEqual([...targets], ['%7'], 'every read went to the owned pane')
})

// The pane's process was replaced and the new one shows a lone `1` -- the
// residue a launch would clear on its own runtime. On another it is input.
test('Claude prompt injection sends no key of any kind to a replacement process', async () => {
  const prompt = 'Call login() and check your inbox.'
  const owned = { session: 'fleet-agent', sessionId: '$4', paneId: '%7', panePid: 900, panePidStart: 'start' }
  const typed = []
  const tmuxExec = async (_socket, command, ...args) => {
    if (command === 'display-message') return { stdout: '$4 %7 901\n' }
    if (command === 'capture-pane') return { stdout: `${RULE}\n❯ 1\n\n${RULE}\n  ? for shortcuts\n` }
    typed.push(args.at(-1))
    return { stdout: '' }
  }
  const report = {}
  const delivered = await injectClaudePrompt('fleet-agent', prompt, { timeoutMs: 600, tmuxExec, dialogGraceMs: 0, sleep: async () => {}, owned, listProcesses: async () => '901 1 later\n', report })
  assert.equal(delivered, false)
  assert.equal(report.stage, 'runtime-not-owned')
  assert.deepEqual(typed, [], 'not even C-u')
})

test('Claude prompt injection answers no dialog on a replacement process', async () => {
  const prompt = 'Call login() and check your inbox.'
  const owned = { session: 'fleet-agent', sessionId: '$4', paneId: '%7', panePid: 900, panePidStart: 'start' }
  const typed = []
  const tmuxExec = async (_socket, command, ...args) => {
    if (command === 'display-message') return { stdout: '$4 %7 901\n' }
    if (command === 'capture-pane') return { stdout: 'WARNING: Loading development channels\n❯ 1. I am using this for local development\n  2. Exit\nEnter to confirm\n' }
    typed.push(args.at(-1))
    return { stdout: '' }
  }
  const report = {}
  const delivered = await injectClaudePrompt('fleet-agent', prompt, { timeoutMs: 600, tmuxExec, dialogGraceMs: 0, sleep: async () => {}, owned, listProcesses: async () => '901 1 later\n', report })
  assert.equal(delivered, false)
  assert.equal(report.stage, 'runtime-not-owned')
  assert.deepEqual(typed, [])
})

test('Claude prompt injection types into an idle resumed session whose history says Working', async () => {
  const prompt = 'Call login() and check your inbox.'
  let submitted = false
  const tmuxExec = async (_socket, command, ...args) => {
    if (command === 'capture-pane') return { stdout: submitted ? runningTurn(prompt) : claudePane('', { above: '● Working on it. Thinking it over.\n✻ Churned for 0s' }) }
    if (args.at(-1) === 'Enter') submitted = true
    return { stdout: '' }
  }
  assert.equal(await injectClaudePrompt('fleet-agent', prompt, { timeoutMs: 2000, tmuxExec, dialogGraceMs: 0, sleep: async () => {} }), true)
})
