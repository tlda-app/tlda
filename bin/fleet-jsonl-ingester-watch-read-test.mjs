import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { spawnSync } from 'node:child_process'
import { appendFileSync, createReadStream, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import chokidar from 'chokidar'

import { rawNotificationMatchesTail, WatchReadTailFile } from './fleet-jsonl-ingester.mjs'

function onceEvent(emitter, event) {
  return new Promise(resolve => emitter.once(event, resolve))
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function settles(promise, ms, label) {
  let timer
  try {
    await Promise.race([
      promise.then(() => 'settled', () => 'settled'),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

test('watch-read JSONL tail stats once at idle and reads only after chokidar events', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-watch-read-tail-'))
  const jsonlPath = join(dir, 'rollout-watch-read.jsonl')
  writeFileSync(jsonlPath, '')
  const watcher = new EventEmitter()
  watcher.close = async () => {}
  let statCalls = 0
  let watchOptions = null
  const chunks = []
  const tail = new WatchReadTailFile(jsonlPath, {
    watch(path, options) {
      assert.equal(path, jsonlPath)
      watchOptions = options
      return watcher
    },
    stat: async path => {
      assert.equal(path, jsonlPath)
      statCalls += 1
      return statSync(path)
    },
    readStream: (path, options) => createReadStream(path, options),
  })
  tail.on('data', chunk => chunks.push(chunk.toString('utf8')))
  try {
    const initialFlush = onceEvent(tail, 'flush')
    await tail.start()
    await initialFlush
    assert.equal(statCalls, 1)
    assert.equal(watchOptions.usePolling, false)
    assert.equal(watchOptions.awaitWriteFinish, false)

    await wait(75)
    assert.equal(statCalls, 1)

    appendFileSync(jsonlPath, '{"type":"assistant","message":{"content":"heard"}}\n')
    const changeFlush = onceEvent(tail, 'flush')
    watcher.emit('raw', 'change', basename(jsonlPath), { watchedPath: jsonlPath })
    const flushed = await changeFlush
    assert.equal(flushed.lastReadPosition, statSync(jsonlPath).size)
    assert.equal(chunks.join(''), '{"type":"assistant","message":{"content":"heard"}}\n')
    assert.equal(statCalls, 2)

    await wait(75)
    assert.equal(statCalls, 2)
  } finally {
    await tail.quit()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('raw notification selection requires the exact file or immediate-directory metadata', () => {
  const file = join(tmpdir(), 'raw-target', 'session.jsonl')
  const parent = dirname(file)
  for (const watchedPath of [file, parent]) {
    for (const eventPath of [basename(file), file]) {
      assert.equal(rawNotificationMatchesTail(file, 'change', eventPath, { watchedPath }), true)
      assert.equal(rawNotificationMatchesTail(file, 'rename', eventPath, { watchedPath }), true)
    }
  }
  for (const event of ['change', 'rename']) {
    for (const eventPath of [null, undefined]) {
      assert.equal(rawNotificationMatchesTail(file, event, eventPath, { watchedPath: file }), true)
      assert.equal(rawNotificationMatchesTail(file, event, eventPath, { watchedPath: parent }), false)
    }
  }
  for (const [event, eventPath, details] of [
    ['change', 'sibling.jsonl', { watchedPath: parent }],
    ['change', 'sibling.jsonl', { watchedPath: file }],
    ['change', file, { watchedPath: join(parent, 'other') }],
    ['change', basename(file), {}],
    ['change', basename(file), { watchedPath: 'relative' }],
    ['change', basename(file), { watchedPath: parent + '/child/..' }],
    ['change', '', { watchedPath: file }],
    ['change', null, {}],
    ['change', undefined, { watchedPath: 'relative' }],
    ['change', Buffer.from(basename(file)), { watchedPath: file }],
    ['change', `./${basename(file)}`, { watchedPath: parent }],
    ['change', `child/../${basename(file)}`, { watchedPath: parent }],
    ['change', file + '/..', { watchedPath: file }],
    ['unknown', basename(file), { watchedPath: file }],
  ]) assert.equal(rawNotificationMatchesTail(file, event, eventPath, details), false)
})

test('installed Chokidar adapter delivers a final append with a null native filename', t => {
  // Isolate the native callback stub from every other test and the live app.
  // Chokidar, stat, range reads and the tail are real in this child process.
  const script = `
    import assert from 'node:assert/strict'
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    import { EventEmitter, once } from 'node:events'
    import { join } from 'node:path'
    import { tmpdir } from 'node:os'
    const callbacks = new Map()
    fs.watch = (filename, options, callback) => {
      callbacks.set(String(filename), callback)
      const watcher = new EventEmitter()
      watcher.close = () => callbacks.delete(String(filename))
      return watcher
    }
    syncBuiltinESMExports()
    const { WatchReadTailFile } = await import(process.argv[1])
    const dir = fs.mkdtempSync(join(tmpdir(), 'tlda-null-filename-'))
    const file = join(dir, 'session.jsonl')
    fs.writeFileSync(file, '')
    const tail = new WatchReadTailFile(file, { startPos: 0 })
    const chunks = [], errors = [], raw = []
    tail.on('data', chunk => chunks.push(chunk))
    tail.on('tail_error', error => errors.push(String(error)))
    try {
      const initial = once(tail, 'flush')
      const starting = tail.start()
      const ready = once(tail.watcher, 'ready')
      tail.watcher.on('raw', (event, eventPath, details) => raw.push({ event, eventPath, details }))
      await Promise.all([starting, initial, ready])
      fs.appendFileSync(file, 'final\\n')
      assert.equal(typeof callbacks.get(file), 'function')
      callbacks.get(file)('change', null)
      await new Promise(resolve => setTimeout(resolve, 100))
      const result = { raw, size: fs.statSync(file).size, offset: tail.offset,
        received: Buffer.concat(chunks).toString(), errors }
      console.log(JSON.stringify(result))
      assert.equal(result.offset, result.size)
      assert.equal(result.received, 'final\\n')
      assert.deepEqual(result.errors, [])
      assert.ok(raw.some(r => r.eventPath === null && r.details.watchedPath === file))
    } finally {
      await tail.quit()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script,
    new URL('./fleet-jsonl-ingester.mjs', import.meta.url).href], { encoding: 'utf8', timeout: 5000 })
  t.diagnostic(result.stdout)
  assert.equal(result.status, 0, `${result.error || ''}\n${result.stderr}\n${result.stdout}`)
})

test('installed Chokidar file/directory metadata selects the target and ignores sibling changes', async t => {
  for (const scope of ['file', 'directory']) {
    const dir = mkdtempSync(join(tmpdir(), 'tlda-raw-metadata-'))
    const file = join(dir, 'target.jsonl')
    const sibling = join(dir, 'sibling.jsonl')
    if (scope === 'file') writeFileSync(file, '')
    writeFileSync(sibling, '')
    const records = []
    let statCalls = 0
    let ready
    const watcherReady = new Promise(resolve => { ready = resolve })
    const tail = new WatchReadTailFile(file, {
      startPos: 0,
      watch(filename, options) {
        const watcher = chokidar.watch(scope === 'file' ? filename : dirname(filename), options)
        watcher.once('ready', ready)
        watcher.on('raw', (event, eventPath, details) => records.push({ event, eventPath,
          watchedPath: details?.watchedPath, matches: rawNotificationMatchesTail(filename, event, eventPath, details) }))
        return watcher
      },
      stat: async filename => { statCalls++; return statSync(filename) },
    })
    tail.on('data', () => {})
    try {
      const initial = scope === 'file' ? onceEvent(tail, 'flush') : null
      await tail.start()
      if (initial) await initial
      await settles(watcherReady, 2000, 'installed watcher ready')
      appendFileSync(sibling, 'sibling\n')
      await wait(75)
      assert.equal(tail.offset, 0)
      assert.equal(statCalls, 1, 'unrelated native sibling event does not stat the tail')
      const read = onceEvent(tail, 'flush')
      // On macOS an existing directory's raw event is a rename/add, while
      // content changes are reported by its per-file watch. Exercise the
      // installed directory metadata with a naturally created target.
      appendFileSync(file, 'target\n')
      await settles(read, 2000, 'target read from installed raw metadata')
      assert.equal(tail.offset, 7)
      const matching = records.filter(r => r.matches)
      assert.ok(matching.length > 0)
      assert.ok(matching.every(r => r.watchedPath === file || r.watchedPath === dir))
      if (scope === 'directory') {
        assert.ok(records.some(r => r.eventPath === basename(sibling) && !r.matches))
        assert.ok(matching.some(r => r.watchedPath === dir), 'actual directory raw metadata was exercised')
      } else assert.ok(matching.some(r => r.watchedPath === file), 'actual file raw metadata was exercised')
      t.diagnostic(JSON.stringify({ scope, matching, ignoredSibling: records.filter(r => r.eventPath === basename(sibling)) }))
    } finally {
      await tail.quit()
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('target raw events during a read coalesce through the existing pending flag; unidentified/sibling events do not schedule reads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-raw-coalesced-'))
  const file = join(dir, 'target.jsonl')
  writeFileSync(file, '')
  const watcher = new EventEmitter()
  watcher.close = async () => {}
  let calls = 0
  let release
  const held = new Promise(resolve => { release = resolve })
  const tail = new WatchReadTailFile(file, {
    startPos: 0, watch: () => watcher,
    stat: async filename => {
      calls++
      const snapshot = statSync(filename)
      if (calls === 2) await held
      return snapshot
    },
  })
  const chunks = []
  tail.on('data', c => chunks.push(c))
  try {
    const initial = onceEvent(tail, 'flush')
    await tail.start()
    await initial
    appendFileSync(file, 'A\n')
    watcher.emit('raw', 'change', basename(file), { watchedPath: file })
    assert.equal(tail.reading, true)
    appendFileSync(file, 'B\n')
    for (let i = 0; i < 10; i++) watcher.emit('raw', 'change', basename(file), { watchedPath: dirname(file) })
    assert.equal(tail.pendingRead, true)
    release()
    // Complete existing reads, without requesting another one.
    await settles(new Promise(resolve => {
      tail.on('flush', ({ lastReadPosition }) => { if (lastReadPosition === 4) resolve() })
    }), 2000, 'coalesced target read')
    assert.equal(Buffer.concat(chunks).toString(), 'A\nB\n')
    assert.equal(calls, 3, 'ten notifications during one read request only one next stat')
    watcher.emit('raw', 'change', 'sibling.jsonl', { watchedPath: dirname(file) })
    watcher.emit('raw', 'change', null, { watchedPath: dirname(file) })
    watcher.emit('raw', 'change', basename(file), {})
    await wait(75)
    assert.equal(calls, 3)
    await tail.quit()
    watcher.emit('raw', 'change', basename(file), { watchedPath: file })
    assert.equal(calls, 3, 'late native callback after quit cannot read')
  } finally {
    release()
    await tail.quit()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a tail quit while stat is in flight writes nothing after end', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-watch-read-quit-stat-'))
  const jsonlPath = join(dir, 'rollout-quit-stat.jsonl')
  writeFileSync(jsonlPath, '{"type":"assistant","message":{"content":"before"}}\n')
  const watcher = new EventEmitter()
  watcher.close = async () => {}
  const errors = []
  const tail = new WatchReadTailFile(jsonlPath, {
    startPos: 0,
    watch: () => watcher,
    stat: async path => {
      await wait(150)
      return statSync(path)
    },
    readStream: (path, options) => createReadStream(path, options),
  })
  tail.on('data', () => {})
  tail.on('error', e => errors.push(e))
  try {
    const started = tail.start()
    await wait(20)
    await tail.quit()
    await settles(started, 5000, 'start() after quit during stat')
    await wait(100)
    assert.equal(errors.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a tail quit while blocked on backpressure settles without writing after end', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-watch-read-quit-drain-'))
  const jsonlPath = join(dir, 'rollout-quit-drain.jsonl')
  writeFileSync(jsonlPath, `{"type":"assistant","message":{"content":"${'p'.repeat(200000)}"}}\n`)
  const watcher = new EventEmitter()
  watcher.close = async () => {}
  const errors = []
  const tail = new WatchReadTailFile(jsonlPath, {
    startPos: 0,
    watch: () => watcher,
    stat: async path => statSync(path),
    readStream: (path, options) => createReadStream(path, options),
  })
  // No data listener and never resumed: the PassThrough buffers until
  // backpressure, so the read loop parks in its drain wait.
  tail.on('error', e => errors.push(e))
  try {
    const started = tail.start()
    await wait(100)
    await tail.quit()
    await settles(started, 5000, 'start() after quit during drain wait')
    await wait(100)
    assert.equal(errors.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
