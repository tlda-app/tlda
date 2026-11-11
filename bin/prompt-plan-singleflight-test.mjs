import assert from 'node:assert/strict'
import test from 'node:test'

import { createPromptPlan } from '../daemon/prompt-plan.mjs'

test('prompt auto-accept sweep does not overlap fleet-wide captures', async () => {
  let captureCalls = 0
  let releaseCapture
  const firstCapture = new Promise(resolve => {
    releaseCapture = () => resolve({ stdout: '' })
  })
  const intervals = []
  const promptPlan = createPromptPlan({
    getAgents: () => [{
      id: 'fleet:prompt-singleflight',
      tmux_session: 'fleet-prompt-singleflight',
      dead: false,
      human: false,
      hibernating: false,
      metadata: {},
    }],
    isArmed: () => true,
    hasActiveTerminalWatch: () => false,
    autoAcceptPrompt: async () => {},
    sendMsg: () => true,
    log: { info: () => {}, warn: () => {}, error: () => {} },
    execFileP: async () => {
      captureCalls += 1
      return firstCapture
    },
    setIntervalFn: (fn, ms) => {
      intervals.push({ fn, ms })
      return { unref() {} }
    },
  })

  promptPlan.startAutoAcceptSweep()
  intervals[0].fn()
  intervals[0].fn()
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(captureCalls, 1)
  assert.equal(intervals.length, 1)

  releaseCapture()
  await new Promise(resolve => setImmediate(resolve))
})

test('a batched prompt is reread before accepting, and a changed prompt is left alone', async () => {
  const prompt = 'Update available!\nPress enter to continue'
  const accepted = []
  let tick
  let fresh = 'Allow this action? (y/n)'
  const plan = createPromptPlan({
    getAgents: () => [{ id: 'fleet:a', tmux_session: 'a', dead: false, human: false, hibernating: false, metadata: {} }],
    isArmed: () => true, hasActiveTerminalWatch: () => false,
    autoAcceptPrompt: async (...args) => accepted.push(args), sendMsg() {},
    log: { info() {}, warn() {}, error() {} },
    execFileP: async (_file, args) => {
      if (!args.includes('if-shell')) return { stdout: fresh }
      const command = args.at(-1)
      const begin = command.match(/tlda-pane-[^']+:begin/)[0]
      const end = command.match(/tlda-pane-[^']+:end/)[0]
      return { stdout: `${begin}\n${prompt}\n${end}\n` }
    },
    setIntervalFn: fn => { tick = fn; return { unref() {} } },
  })
  plan.startAutoAcceptSweep()
  tick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(accepted.length, 0)
  fresh = prompt
  tick()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(accepted, [['a', 'codex update continuation', 'Enter']])
})
