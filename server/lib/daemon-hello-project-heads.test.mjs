import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile as execFileCallback } from 'node:child_process'
import { promisify } from 'node:util'
import { sendDaemonHelloProjectHeads } from './daemon-hello-project-heads.mjs'
import { createSourceGitStore } from './source-git-store.mjs'

const execFile = promisify(execFileCallback)

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

function setup(count = 12) {
  const sent = []
  const started = []
  const timings = []
  const pending = new Map()
  let blocking = true
  let active = 0
  let peak = 0
  const ws = { readyState: 1, send: data => sent.push(JSON.parse(data)) }
  const daemonKey = 'test:testing'
  const daemonConnections = new Map([[daemonKey, ws]])
  const projectRows = Array.from({ length: count }, (_, index) => ({ name: `project-${index}` }))
  const options = {
    ws, daemonKey, daemonConnections, projectRows,
    sourceBindings: projectRows.map(project => ({ project: project.name })),
    projectsDir: '/example/projects',
    createGitStore: () => ({
      async head(project) {
        started.push(project)
        active++
        peak = Math.max(peak, active)
        try {
          if (blocking) {
            const gate = deferred()
            pending.set(project, gate)
            await gate.promise
          }
          return `head-${project}`
        } finally {
          active--
        }
      },
    }),
    startTiming: (project, index) => () => timings.push({ project, index }),
  }
  return {
    options, ws, sent, started, timings, pending,
    peak: () => peak,
    releaseAll() { blocking = false; for (const gate of pending.values()) gate.resolve() },
  }
}

test('four reads run at once and a completed head is sent while its peers remain blocked', async () => {
  const f = setup()
  let settled = false
  const work = sendDaemonHelloProjectHeads(f.options).finally(() => { settled = true })
  try {
    await setImmediate()
    assert.equal(f.started.length, 4, 'exactly four reads may start before a slot is released')
    assert.equal(settled, false)
    f.pending.get('project-2').resolve()
    await setImmediate()
    assert.deepEqual(f.sent, [{ type: 'head-changed', project: 'project-2', revision: 'head-project-2' }])
    assert.equal(f.started.length, 5, 'only the freed slot starts another read')
    assert.equal(settled, false, 'hello still awaits its unfinished reads')
  } finally {
    f.releaseAll()
    await work
  }
  assert.equal(f.peak(), 4)
  assert.equal(new Set(f.started).size, 12)
  assert.equal(f.started.length, 12)
  assert.equal(f.sent.length, 12)
  assert.equal(f.timings.length, 12)
})

test('only bound server projects are read once, retaining their original trace indices', async () => {
  const f = setup(4)
  f.releaseAll()
  f.options.sourceBindings = [{ project: 'project-1' }, { project: 'project-1' }, { project: 'project-3' }, { project: 'absent' }, null]
  await sendDaemonHelloProjectHeads(f.options)
  assert.deepEqual(f.started.sort(), ['project-1', 'project-3'])
  assert.deepEqual(f.timings.sort((a, b) => a.index - b.index), [{ project: 'project-1', index: 1 }, { project: 'project-3', index: 3 }])
  assert.equal(f.sent.length, 2)
})

for (const state of ['replaced', 'closed']) {
  test(`${state} socket starts no queued reads and sends no in-flight result`, async () => {
    const f = setup()
    const work = sendDaemonHelloProjectHeads(f.options)
    await setImmediate()
    const inFlight = [...f.started]
    if (state === 'replaced') f.options.daemonConnections.set(f.options.daemonKey, { readyState: 1 })
    else f.ws.readyState = 3
    f.releaseAll()
    await work
    assert.deepEqual(f.started, inFlight)
    assert.equal(f.sent.length, 0)
    assert.equal(f.timings.length, inFlight.length)
  })
}

test('a socket already replaced before hello work starts reads and sends nothing', async () => {
  const f = setup()
  f.options.daemonConnections.set(f.options.daemonKey, { readyState: 1 })
  f.releaseAll()
  await sendDaemonHelloProjectHeads(f.options)
  assert.deepEqual(f.started, [])
  assert.deepEqual(f.sent, [])
})

test('send failure stops queued work and is reported only after in-flight reads drain', async () => {
  const f = setup()
  const failure = new Error('socket send failed')
  f.ws.send = () => { throw failure }
  let settled = false
  let observedError
  const work = sendDaemonHelloProjectHeads(f.options).then(
    () => { settled = true },
    error => { settled = true; observedError = error },
  )
  try {
    await setImmediate()
    assert.equal(f.started.length, 4)
    f.pending.get('project-0').resolve()
    await setImmediate()
    assert.equal(settled, false, 'a rejected worker must not detach its peers from hello')
    assert.equal(f.started.length, 4)
  } finally {
    f.releaseAll()
    await work
  }
  assert.equal(observedError, failure)
  assert.equal(f.started.length, 4)
})

test('the real Git helper publishes an existing head and skips a missing ref', async t => {
  const projectsDir = await mkdtemp(join(tmpdir(), 'hello-heads-'))
  t.after(() => rm(projectsDir, { recursive: true, force: true }))
  for (const project of ['present', 'missing']) {
    const gitDir = join(projectsDir, project, '.source-lifecycle', 'git')
    await mkdir(gitDir, { recursive: true })
    await execFile('git', ['init', '--bare', gitDir])
    await execFile('git', ['--git-dir', gitDir, 'config', 'user.name', 'Test'])
    await execFile('git', ['--git-dir', gitDir, 'config', 'user.email', 'test@example.invalid'])
  }
  const git = createSourceGitStore({ gitDir: join(projectsDir, 'present', '.source-lifecycle', 'git') })
  const head = await git.acceptRevision({ project: 'present', files: [{ path: 'chapter.md', content: 'A chapter.\n' }] })
  await git.advanceHead('present', head, null)
  const sent = []
  const ws = { readyState: 1, send: data => sent.push(JSON.parse(data)) }
  await sendDaemonHelloProjectHeads({
    ws, daemonKey: 'test:testing', daemonConnections: new Map([['test:testing', ws]]),
    projectsDir,
    projectRows: [{ name: 'present' }, { name: 'missing' }, { name: 'unbound' }],
    sourceBindings: [{ project: 'present' }, { project: 'missing' }],
  })
  assert.deepEqual(sent, [{ type: 'head-changed', project: 'present', revision: head }])
})
