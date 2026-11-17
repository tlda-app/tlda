import assert from 'node:assert/strict'
import test from 'node:test'
import { createTerminalRpc } from './terminal-rpc.mjs'

function fixture(t) {
  const bindings = new Map()
  const ptys = []
  const calls = []
  const frames = []
  const rpc = createTerminalRpc({
    onSessionInventoryChanged() {},
    log: { info() {}, warn() {} },
    sendMsg: frame => frames.push(frame),
    stripAnsi: text => text,
    resolveTerminalAgent: ({ agentId }) => bindings.get(agentId),
    ptyModuleImpl: {
      spawn: () => {
        const pty = { kills: 0, error: null, onData(fn) { this.data = fn }, onExit(fn) { this.exit = fn },
          kill() { this.kills++; if (this.error) throw this.error }, resize() {} }
        ptys.push(pty)
        return pty
      },
    },
    execFileImpl: async (_cmd, args) => {
      calls.push(args)
      return { stdout: args.includes('display-message') ? '120 40' : '' }
    },
  })
  t.after(() => rpc.stopAllTerminalWatches())
  const bind = (id, session = id.replace(':', '-')) => bindings.set(id, { id, sessionId: `${id}-session`, tmuxSession: session })
  return { rpc, bindings, bind, ptys, calls, frames,
    start: id => rpc.handlers['start-terminal-watch']({ agent_id: id }),
    stop: id => rpc.handlers['stop-terminal-watch']({ agent_id: id }) }
}

test('unavailable terminal start still fails, but stopping its absent watch is a no-op', async t => {
  const f = fixture(t)
  await assert.rejects(f.start('fleet:subagent'), /terminal unavailable/)
  assert.deepEqual(f.stop('fleet:subagent'), { ok: true, already: true })
  f.bindings.set('fleet:subagent', { id: 'fleet:subagent', sessionId: null, tmuxSession: null })
  assert.deepEqual(f.stop('fleet:subagent'), { ok: true, already: true })
  assert.equal(f.ptys.length, 0)
  assert.equal(f.calls.length, 0)
})

test('stop cleans its watch after the terminal binding disappears and preserves another agent', async t => {
  const f = fixture(t)
  f.bind('fleet:first'); f.bind('fleet:other')
  await f.start('fleet:first'); await f.start('fleet:other')
  f.bindings.delete('fleet:first')
  assert.deepEqual(f.stop('fleet:first'), { ok: true })
  assert.equal(f.ptys[0].kills, 1)
  assert.equal(f.ptys[1].kills, 0)
  assert.equal(f.rpc.hasActiveWatch('fleet-first'), false)
  assert.equal(f.rpc.hasActiveWatch('fleet-other'), true)
  const before = f.frames.length
  f.ptys[0].data('late output')
  assert.equal(f.frames.length, before, 'stopped stream emits nothing')
  assert.deepEqual(f.stop('fleet:first'), { ok: true, already: true })
})

test('stop follows watch ownership even if the agent now resolves to a different terminal', async t => {
  const f = fixture(t)
  f.bind('fleet:first', 'old-terminal'); await f.start('fleet:first')
  f.bind('fleet:first', 'new-terminal'); await f.start('fleet:first')
  assert.deepEqual(f.stop('fleet:first'), { ok: true })
  assert.deepEqual(f.ptys.map(p => p.kills), [1, 1])
  assert.equal(f.rpc.hasActiveWatch('old-terminal'), false)
  assert.equal(f.rpc.hasActiveWatch('new-terminal'), false)
})

test('a real PTY stop failure stays visible and retains the watch for a retry', async t => {
  const f = fixture(t)
  f.bind('fleet:first'); await f.start('fleet:first')
  f.ptys[0].error = Object.assign(new Error('permission denied'), { code: 'EPERM' })
  assert.throws(() => f.stop('fleet:first'), /permission denied/)
  assert.equal(f.rpc.hasActiveWatch('fleet-first'), true)
  f.ptys[0].error = null
  assert.deepEqual(f.stop('fleet:first'), { ok: true })
  assert.equal(f.rpc.hasActiveWatch('fleet-first'), false)
})

test('an already-exited PTY is harmless; a missing agent id remains invalid', async t => {
  const f = fixture(t)
  f.bind('fleet:first'); await f.start('fleet:first')
  f.ptys[0].error = Object.assign(new Error('no such process'), { code: 'ESRCH' })
  assert.deepEqual(f.stop('fleet:first'), { ok: true })
  assert.equal(f.rpc.hasActiveWatch('fleet-first'), false)
  assert.throws(() => f.rpc.handlers['stop-terminal-watch']({}), /agent id required/)
})
