import assert from 'node:assert/strict'
import test from 'node:test'
import { execFile as execFileCb } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createGitProjectSync } from './git-project-sync.mjs'
import { parseActorTrailers } from '../shared/revision-actor-trailers.mjs'

// Git reads trailers from a message's final paragraph only. A revision whose
// actor stamp sat in a paragraph above `Tlda-Source-Operation: edit` read, to
// `%(trailers)` and `interpret-trailers`, as carrying no actor and no unknown.
// Every Tlda-* trailer is one block, so git and the line-wise parsers agree.

const execFile = promisify(execFileCb)
const git = (cwd, args) => execFile('git', args, { cwd, encoding: 'utf8', timeout: 30000 })
const quiet = { info() {}, warn() {}, error() {} }

async function harness(t, resolveActor) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-trailer-block-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const remote = join(root, 'server.git')
  const checkout = join(root, 'checkout')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  writeFileSync(join(checkout, 'main.tex'), 'base\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'base'])
  const admitted = []
  const sync = createGitProjectSync({
    sourceDir: checkout, project: 'paper', daemonId: 'daemon-a', bindingId: 'binding-a', remote, log: quiet,
    resolveActor, onSubmitted: async event => { admitted.push(event) },
  })
  // What git itself reports as the revision's trailers, key -> value.
  const gitTrailers = async revision => {
    const out = (await git(checkout, ['log', '-1', '--format=%(trailers:only,unfold)', revision])).stdout
    return Object.fromEntries(out.split('\n').filter(Boolean).map(line => {
      const at = line.indexOf(':')
      return [line.slice(0, at), line.slice(at + 1).trim()]
    }))
  }
  const message = async revision => (await git(checkout, ['log', '-1', '--format=%B', revision])).stdout
  return { checkout, sync, admitted, gitTrailers, message }
}

test('an edit settled by agent X carries Tlda-Actor: X where git reads trailers, and its admission names X', async t => {
  const h = await harness(t, async () => ({ actor: 'fleet:agent-x' }))
  writeFileSync(join(h.checkout, 'main.tex'), 'edited by x\n')
  const result = await h.sync.submitCurrent({ explicitOperation: 'edit' })
  assert.equal(result.ok, true, JSON.stringify(result))
  const trailers = await h.gitTrailers(result.revision)
  assert.equal(trailers['Tlda-Actor'], 'fleet:agent-x', JSON.stringify(await h.message(result.revision)))
  assert.equal(trailers['Tlda-Actor-Unknown'], undefined)
  assert.equal(trailers['Tlda-Source-Operation'], 'edit')
  assert.match(trailers['Tlda-Build-Tree'] || '', /^[0-9a-f]{40}$/)
  assert.equal(parseActorTrailers(await h.message(result.revision)).actor, 'fleet:agent-x')
  assert.deepEqual(h.admitted.map(event => event.actor), ['fleet:agent-x'], 'the admission editedBy is the trailer actor')
})

test('an edit with no observed actor carries Tlda-Actor-Unknown: no-observed-edit where git reads trailers', async t => {
  const h = await harness(t, async () => null)
  writeFileSync(join(h.checkout, 'main.tex'), 'edited by nobody seen\n')
  const result = await h.sync.submitCurrent({ explicitOperation: 'edit' })
  assert.equal(result.ok, true, JSON.stringify(result))
  const trailers = await h.gitTrailers(result.revision)
  assert.equal(trailers['Tlda-Actor'], undefined)
  assert.equal(trailers['Tlda-Actor-Unknown'], 'no-observed-edit', JSON.stringify(await h.message(result.revision)))
  assert.equal(trailers['Tlda-Source-Operation'], 'edit')
  assert.deepEqual(h.admitted.map(event => event.actor), [null])
})

for (const operation of ['rebuild', 'relink', 'base-propagation']) {
  test(`a ${operation} revision keeps its actor stamp in git's trailer block`, async t => {
    const h = await harness(t, async () => ({ unknown: 'no-members' }))
    writeFileSync(join(h.checkout, 'main.tex'), `${operation}\n`)
    const result = await h.sync.submitCurrent({ explicitOperation: operation })
    assert.equal(result.ok, true, JSON.stringify(result))
    const trailers = await h.gitTrailers(result.revision)
    assert.equal(trailers['Tlda-Actor-Unknown'], 'no-members', JSON.stringify(await h.message(result.revision)))
    assert.equal(trailers['Tlda-Source-Operation'], operation)
  })
}

test('a source-room file submission by agent X carries Tlda-Actor: X where git reads trailers', async t => {
  const h = await harness(t, async () => ({ actor: 'fleet:agent-x' }))
  const result = await h.sync.submitRoomFiles({ files: [{ path: 'main.tex', content: Buffer.from('room edit by x\n') }], deletedFiles: [] })
  assert.equal(result.ok, true, JSON.stringify(result))
  const trailers = await h.gitTrailers(result.revision)
  assert.equal(trailers['Tlda-Actor'], 'fleet:agent-x', JSON.stringify(await h.message(result.revision)))
  assert.deepEqual(h.admitted.map(event => event.actor), ['fleet:agent-x'])
})
