#!/usr/bin/env node
// Instrument-only stress test, not a chat rendering or device benchmark.
// node --expose-gc bin/perf-probe-retention-benchmark.mjs OUTPUT_PREFIX [GIT_REF]
import { Session } from 'node:inspector'
import { writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { stripTypeScriptTypes } from 'node:module'

const [output, ref] = process.argv.slice(2)
if (!output || !global.gc) throw new Error('Use node --expose-gc bin/perf-probe-retention-benchmark.mjs OUTPUT_PREFIX [GIT_REF]')
const session = new Session()
session.connect()
const post = (name) => new Promise((resolve, reject) => session.post(name, (error, result) => error ? reject(error) : resolve(result)))
globalThis.window = {
  location: { search: '?perf=chat', href: 'https://example.test/?perf=chat' },
  addEventListener() {},
  setTimeout() { return 1 }, // No transport or wall-clock timer in this isolated test.
}
globalThis.localStorage = { getItem() { return null } }
const source = ref ? execFileSync('git', ['show', `${ref}:src/perf-probe.ts`], {
  cwd: new URL('..', import.meta.url), encoding: 'utf8',
}) : null
const { probe } = source
  ? await import(`data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(source))}`)
  : await import('../src/perf-probe.ts')
global.gc()
const before = process.memoryUsage().heapUsed
await post('Profiler.enable')
await post('Profiler.start')
const cpu = process.cpuUsage()
const start = performance.now()
for (let i = 0; i < 100_000; i++) {
  probe.stop(probe.start('chat', 'chat-sort'), { eventCount: 2000, resultCount: 2000 })
}
const elapsedMs = performance.now() - start
const cpuUsed = process.cpuUsage(cpu)
const { profile } = await post('Profiler.stop')
global.gc()
const retainedBytes = process.memoryUsage().heapUsed - before
const timers = probe.frameTimers
const result = {
  ref: ref || 'working-tree', elapsedMs,
  cpuMs: (cpuUsed.user + cpuUsed.system) / 1000, retainedBytes,
  retainedTimers: timers instanceof Map ? timers.size : timers.length,
  samples: probe.dump().length,
}
writeFileSync(output + '.cpuprofile', JSON.stringify(profile))
writeFileSync(output + '.json', JSON.stringify(result, null, 2))
console.log(result)
session.disconnect()
