import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServerPerfHistory } from './server-perf-history.mjs'

test('timestamped events survive recreation and preserve their order', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'perf-history-'))
  try {
    const first = createServerPerfHistory({ dir })
    await first.record({ ts: '2026-11-11T00:00:00Z', type: 'server-stopping' })
    const second = createServerPerfHistory({ dir })
    await second.record({ ts: '2026-11-11T00:01:00Z', type: 'server-started' })
    const events = (await readFile(join(dir, 'server-events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
    assert.deepEqual(events.map(e => e.type), ['server-stopping', 'server-started'])
    assert.equal(events[0].ts, '2026-11-11T00:00:00Z')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('a failed disk write is reported, never counted as retained evidence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'perf-history-fail-'))
  try {
    const file = join(dir, 'not-a-directory')
    await writeFile(file, '')
    const errors = []
    const history = createServerPerfHistory({ dir: file, log: { error: message => errors.push(message) } })
    await history.record({ type: 'control-event' })
    assert.equal(history.snapshot().written, 0)
    assert.ok(history.snapshot().failures > 0)
    assert.ok(errors.some(message => message.includes(file)))
  } finally { await rm(dir, { recursive: true, force: true }) }
})
