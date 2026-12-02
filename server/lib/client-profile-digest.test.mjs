import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { aggregateDay, renderDigest } from './client-profile-digest.mjs'
import { createSourceMapLookup } from './source-map-lookup.mjs'

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const vlq = n => { let v = n < 0 ? (-n << 1) | 1 : n << 1, out = ''; do { let d = v & 31; v >>>= 5; if (v) d |= 32; out += B64[d] } while (v); return out }
// One generated line: [genCol, source, origLine(0-based), origCol, name?] absolute, encoded relative.
function mappings(segments) {
  let col = 0, src = 0, line = 0, ocol = 0, name = 0
  return segments.map(([g, s, l, c, nm]) => {
    const out = vlq(g - col) + vlq(s - src) + vlq(l - line) + vlq(c - ocol) + (nm == null ? '' : vlq(nm - name))
    col = g; src = s; line = l; ocol = c; if (nm != null) name = nm
    return out
  }).join(',')
}
const SHA = 'abcdef0123456789abcdef0123456789abcdef01'
const MAP = {
  version: 3,
  sources: ['../src/shapes/FleetChatShape.tsx', '../node_modules/.pnpm/lib@1/node_modules/lib/x.js'],
  names: ['tailTop', 'leaf', 'e'],
  mappings: mappings([[0, 0, 9, 2, 0], [100, 1, 0, 0, 1], [200, 0, 19, 2, 2]]),
}
const SOURCE = Array.from({ length: 30 }, (_, i) => `// line ${i + 1}`)
SOURCE[19] = '  const reconcileRowHeights = useCallback(() => {'

// root(1) -> tailTop(2) -> lib leaf(3); root(1) -> minified `e`(4)
function profile({ visible = true, worst = 80 } = {}) {
  const frame = col => ({ functionName: 'x', scriptId: '1', url: 'https://app.test/assets/app-abc.js', lineNumber: 0, columnNumber: col })
  const nodes = [
    { id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: -1, columnNumber: -1 }, children: [2, 4] },
    { id: 2, callFrame: frame(0), children: [3] },
    { id: 3, callFrame: frame(100), children: [] },
    { id: 4, callFrame: frame(200), children: [] },
  ]
  // A 60 ms long task in tailTop's library callee, idle, then 20 ms in `e`.
  const samples = [3, 3, 3, 2, 2, 3, 1, 1, 4, 4, 1]
  return {
    nodes, samples, timeDeltas: samples.map(() => 10_000), startTime: 0, endTime: 110_000,
    tlda: { viewer: { id: 'fleet:skip' }, automated: false, loadedSha: SHA, worstTaskMs: worst,
      startVisibility: visible ? 'visible' : 'hidden', endVisibility: visible ? 'visible' : 'hidden' },
  }
}

test('the source map lookup finds the last mapping at or before a column', () => {
  const lookup = createSourceMapLookup(MAP)
  assert.deepEqual(lookup.originalPositionFor(1, 150), { source: '../node_modules/.pnpm/lib@1/node_modules/lib/x.js', line: 1, column: 0, name: 'leaf' })
  assert.equal(lookup.originalPositionFor(1, 0).name, 'tailTop')
  assert.equal(lookup.originalPositionFor(2, 0), null)
})

test('a day aggregates long-task time by app function, charging library time to its app caller, named stably across builds', async () => {
  const base = mkdtempSync(join(tmpdir(), 'digest-'))
  try {
    const dir = join(base, 'human')
    mkdirSync(dir)
    writeFileSync(join(dir, '2026-12-01T10-00-00-000Z-cpu-abcdef012-t.cpuprofile'), JSON.stringify(profile()))
    writeFileSync(join(dir, '2026-12-01T10-00-10-000Z-cpu-abcdef012-t.cpuprofile'), JSON.stringify(profile({ visible: false })))
    writeFileSync(join(dir, '2026-11-30T10-00-00-000Z-cpu-abcdef012-t.cpuprofile'), JSON.stringify(profile()))
    const day = await aggregateDay({ dir, day: '2026-12-01', keep: { longTaskMs: 0, busyMs: 0 },
      readMap: async (sha, bundle) => (sha === SHA && bundle === 'app-abc.js' ? MAP : null),
      readSource: async (sha, path) => (path === 'src/shapes/FleetChatShape.tsx' ? SOURCE.join('\n') : null) })
    assert.equal(day.windows, 1, 'the other day and the hidden window are not counted')
    assert.equal(day.hiddenWindows, 1)
    assert.equal(day.longTasks, 1)
    assert.equal(day.longTaskMs, 60)
    assert.equal(day.busyMs, 80)
    const tail = day.functions.find(f => f.key === 'src/shapes/FleetChatShape.tsx · tailTop')
    assert.ok(tail, JSON.stringify(day.functions))
    assert.equal(tail.longTaskMs, 60, 'the library leaf inside tailTop is charged to tailTop')
    assert.equal(tail.led, 1)
    assert.equal(tail.surface, 'chat')
    assert.ok(day.functions.some(f => f.key === 'src/shapes/FleetChatShape.tsx · reconcileRowHeights' && f.busyMs === 20),
      'a minified name is replaced by the declaration on its source line')
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('the digest ranks by long-task time and shows the change since the previous day', () => {
  const day = (d, ms) => ({ day: d, windows: 360, longTasks: 10, longTaskMs: ms + 1000, busyMs: ms * 3, unmappedMs: 0, mapsMissing: [],
    surfaces: { chat: { busyMs: ms * 2, longTaskMs: ms } },
    functions: [{ key: 'src/shapes/FleetChatShape.tsx · tailTop', surface: 'chat', longTaskMs: ms, busyMs: ms * 2, led: 4, callers: [['src/shapes/FleetChatShape.tsx · syncSensorExtent', 10]] }] })
  const text = renderDigest(day('2026-12-01', 49_000), day('2026-11-30', 795_000))
  assert.match(text, /\*\*Browser hot spots, 2026-12-01\*\* \(vs 2026-11-30\)/)
  // 360 windows = 1 visible hour; busyMs = 3 x the function's long-task ms.
  assert.match(text, /Main thread busy: 147 s per visible hour \(2,385 s; −2,238\)\./, 'busy time per visible hour, with its change')
  assert.match(text, /\| shapes\/FleetChatShape · tailTop \| chat \| 49 \| −746 \| 4 \| shapes\/FleetChatShape · syncSensorExtent \|/)
  assert.match(text, /Top 3 to work:\*\* \(1\) shapes\/FleetChatShape · tailTop/)
  assert.match(renderDigest(day('2026-12-01', 1000)), /\| new \|/, 'with no previous digest each row is new')
})

test('the schedule summarizes each past day without a digest, oldest first, and sends the newest digest', async () => {
  const { startProfileDigestSchedule, daysToSummarize, msUntil } = await import('./profile-digest-schedule.mjs')
  const base = mkdtempSync(join(tmpdir(), 'digest-'))
  try {
    const human = join(base, 'client-evidence', 'human')
    mkdirSync(human, { recursive: true })
    for (const d of ['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02']) writeFileSync(join(human, `${d}T01-00-00-000Z-cpu-nosha-t.cpuprofile`), '{}')
    mkdirSync(join(base, 'client-evidence', 'digests', 'human'), { recursive: true })
    writeFileSync(join(base, 'client-evidence', 'digests', 'human', '2026-11-29.json'), '{}')
    const now = () => new Date('2026-12-02T10:30:00Z')
    assert.deepEqual(await daysToSummarize({ baseDir: base, today: '2026-12-02' }), ['2026-11-30', '2026-12-01'], 'today and summarized days are skipped')
    const ran = [], sent = []
    const schedule = startProfileDigestSchedule({ baseDir: base, repo: '/repo', script: '/bin/digest', now,
      run: async ({ day }) => { ran.push(day); return `digest ${day}\n` }, send: async (text, meta) => { sent.push([text, meta]) }, log: { warn() {} } })
    try {
      await schedule.runOnce()
      assert.deepEqual(ran, ['2026-11-30', '2026-12-01'])
      assert.deepEqual(sent, [['digest 2026-12-01', { type: 'profile_digest', days: ['2026-11-30', '2026-12-01'] }]])
    } finally { schedule.stop() }
    const at = new Date('2026-12-02T03:00:00')
    assert.equal(msUntil(at, 5, 30), 2.5 * 3600_000)
    assert.equal(msUntil(new Date('2026-12-02T06:00:00'), 5, 30), 23.5 * 3600_000)
  } finally { rmSync(base, { recursive: true, force: true }) }
})
