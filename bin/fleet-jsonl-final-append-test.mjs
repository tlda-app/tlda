import assert from 'node:assert/strict'
import test from 'node:test'
import { fork } from 'node:child_process'
import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { performance } from 'node:perf_hooks'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const line = id => JSON.stringify({ timestamp: '2026-01-01T00:00:00Z', type: 'response_item', payload: {
  type: 'custom_tool_call', name: 'exec_command', call_id: id, input: '{"cmd":"CONTROL ONLY"}',
} }) + '\n'

for (const spacing of [0, 250]) {
  test(`${spacing ? 'spaced' : 'rapid final'} append reaches actual child parser/ACK/read position during silence without another append`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'tlda-final-append-'))
    const file = join(dir, 'session.jsonl')
    writeFileSync(file, '')
    const child = fork(new URL('./fleet-jsonl-ingester.mjs', import.meta.url), [], {
      execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    })
    const messages = []
    const clocks = []
    const acks = []
    let stderr = ''
    const start = performance.now()
    const note = (kind, data = {}) => clocks.push({ kind, at: new Date().toISOString(), elapsedMs: performance.now() - start, ...data })
    child.stderr.on('data', c => { stderr += c })
    child.on('message', m => {
      messages.push(m)
      if (m.type === 'batch') {
        note('parser-batch', { seq: m.seq, ids: m.outputs.filter(o => o.type === 'activity').flatMap(o => o.events.map(e => e.id)),
          extractionAtMs: m.outputs.filter(o => o.type === 'activity').flatMap(o => o.events.map(e => e.daemonReceivedAtMs)) })
        child.send({ type: 'ack', watchId: 'control', seq: m.seq, ok: true })
        acks.push(m.seq)
        note('ack-sent', { seq: m.seq })
      } else if (m.type === 'flush') note('read-position', { offset: m.offset })
    })
    t.after(async () => {
      if (child.exitCode === null) {
        const exited = once(child, 'exit')
        child.kill()
        await exited
      }
      rmSync(dir, { recursive: true, force: true })
    })
    async function get(predicate) {
      const until = performance.now() + 5000
      while (!messages.some(predicate)) {
        if (child.exitCode !== null) throw new Error(`child exited: ${stderr}`)
        if (performance.now() > until) throw new Error(`initial read deadline: ${JSON.stringify(clocks)}`)
        await wait(2)
      }
    }
    await get(m => m.type === 'ready')
    child.send({ type: 'watch', watchId: 'control', agentId: 'fleet:control', sessionId: 'session', jsonlPath: file,
      startOffset: 0, harnessKind: 'codex', terminalChat: false, backfillSearch: false })
    await get(m => m.type === 'flush' && m.offset === 0)
    appendFileSync(file, line('A'))
    const aAt = performance.now()
    note('append-returned', { id: 'A', size: statSync(file).size })
    const aSize = statSync(file).size
    await get(m => m.type === 'flush' && m.offset === aSize)
    if (spacing) await wait(spacing)
    appendFileSync(file, line('B'))
    const bAt = performance.now()
    note('append-returned', { id: 'B', size: statSync(file).size })
    if (!spacing) assert.ok(bAt - aAt < 50, `rapid control input missed the throttle window: ${bAt - aAt}ms`)
    // Producer now stops. There is no C, forced read, injected event, watcher
    // restart, extra observer, or periodic file-stat monitor to release B.
    await wait(700)
    const finalSize = statSync(file).size
    const finalOffset = messages.filter(m => m.type === 'flush').at(-1)?.offset
    const ids = clocks.filter(c => c.kind === 'parser-batch').flatMap(c => c.ids)
    const evidence = { spacingMs: spacing, actualAppendGapMs: bAt - aAt, silenceMs: 700,
      finalSize, finalOffset, ids, acks, clocks, stderr }
    t.diagnostic(JSON.stringify(evidence))
    assert.deepEqual(ids, ['A', 'B'], `complete final append stalled: ${JSON.stringify(evidence)}`)
    assert.equal(finalOffset, finalSize)
    assert.deepEqual(acks, [1, 2])
    assert.equal(messages.some(m => ['error', 'start-failed'].includes(m.type)), false)
  })
}
