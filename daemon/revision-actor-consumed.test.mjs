import assert from 'node:assert/strict'
import test from 'node:test'
import { execFile as execFileCb } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createJsonlIngestor } from './jsonl-ingestor.mjs'
import { createGitProjectSync } from './git-project-sync.mjs'
import { EditOperationStore } from './edit-operation-store.mjs'
import { editOperation, textChange } from '../agent-runtime/edit-operation.mjs'
import { parseActorTrailers } from '../shared/revision-actor-trailers.mjs'

// An edit record credits the one settle that committed its content. Before
// this, a record stayed `pending` and matched by file for ten minutes, so one
// agent's edit was stamped on another agent's separate settles of that file.

const execFile = promisify(execFileCb)
const git = (cwd, args) => execFile('git', args, { cwd, encoding: 'utf8', timeout: 30000 })
const quiet = { info() {}, warn() {}, error() {} }

async function harness(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-actor-consumed-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const remote = join(root, 'server.git')
  const checkout = join(root, 'checkout')
  mkdirSync(join(root, 'config'))
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  writeFileSync(join(checkout, 'main.tex'), 'base\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'base'])
  const store = new EditOperationStore(join(root, 'edit-operations.sqlite'))
  t.after(() => store.close())
  const agents = [{ id: 'fleet:agent-a', cwd: checkout }, { id: 'fleet:agent-b', cwd: checkout }]
  const ingestor = createJsonlIngestor({
    configDir: join(root, 'config'), cursorsFile: join(root, 'config', 'cursors.json'),
    projectsDir: root, jsonlTranscriptRoots: [join(root, 'transcripts')],
    daemonDir: fileURLToPath(new URL('../bin', import.meta.url)),
    log: quiet, sendMsg: () => true, sendMsgWithReply: async () => ({}),
    isConnected: () => true, isServerReady: () => true,
    getAgents: () => agents, listSessions: async () => ({ sessions: [] }),
    selectAgentKind: () => 'claude',
    harnessAdapters: { claude: { activity: { kind: 'claude', backfillSearch: false } } },
    bufferActivity: () => true, extractActivityEvents: () => [],
    daemonKey: 'test:testing', editOperationStore: store,
  })
  const admitted = []
  // The daemon's wiring (bin/fleet-daemon.mjs resolveProposalActor and
  // settleProposalActor, threaded by git-sync-manager), against the real
  // ingester and store.
  const sync = createGitProjectSync({
    sourceDir: checkout, project: 'paper', daemonId: 'daemon-a', bindingId: 'binding-a', remote, log: quiet,
    resolveActor: async (members, readContent) => {
      if (!members.length) return { unknown: 'no-members' }
      const agent = await ingestor.resolveCommittedEditor(checkout, members, readContent)
      return agent ? { actor: agent } : { unknown: 'no-observed-edit' }
    },
    settleActor: (members, readContent, revision) => ingestor.settleCommittedEdits(checkout, members, readContent, revision),
    onSubmitted: async event => { admitted.push(event) },
  })
  const file = join(checkout, 'main.tex')
  const edit = (agentId, id, before, after) => {
    writeFileSync(file, after)
    ingestor.recordEdit(agentId, file, editOperation('edit', `${agentId}:${id}`, [file], [textChange(file, before, after)]))
  }
  const settle = async () => {
    const result = await sync.submitCurrent()
    assert.equal(result.ok, true, JSON.stringify(result))
    const trailers = parseActorTrailers((await git(checkout, ['log', '-1', '--format=%B', result.revision])).stdout)
    return { revision: result.revision, actor: trailers.actor, unknown: trailers.unknown }
  }
  return { checkout, file, store, ingestor, admitted, edit, settle }
}

test('two agents edit one file and settle separately: each settle names only its own editor', async t => {
  const h = await harness(t)
  h.edit('fleet:agent-a', 'op-1', 'base\n', 'alpha\n')
  const first = await h.settle()
  assert.equal(first.actor, 'fleet:agent-a')
  assert.deepEqual(h.store.state('fleet:agent-a:op-1'), { state: 'settled', disposition_key: first.revision, disposition_reason: 'settled' })

  // Agent B rewrites the same file from a shell, inside the ten minutes.
  writeFileSync(h.file, 'beta\n')
  h.ingestor.recordCommand('fleet:agent-b', 'python3 rewrite.py main.tex', h.checkout)
  const second = await h.settle()
  assert.equal(second.actor, 'fleet:agent-b', "agent A's consumed edit must not credit agent B's settle")

  // And again with B recorded as an Edit.
  h.edit('fleet:agent-b', 'op-2', 'beta\n', 'gamma\n')
  const third = await h.settle()
  assert.equal(third.actor, 'fleet:agent-b')
  assert.deepEqual(h.admitted.map(event => event.actor), ['fleet:agent-a', 'fleet:agent-b', 'fleet:agent-b'],
    'the admission names the actor the revision trailer names')
})

test('an unrecorded edit settled after a recorded one is unknown, not the earlier agent', async t => {
  const h = await harness(t)
  h.edit('fleet:agent-a', 'op-1', 'base\n', 'alpha\n')
  assert.equal((await h.settle()).actor, 'fleet:agent-a')
  writeFileSync(h.file, 'written by nobody the daemon saw\n')
  const later = await h.settle()
  assert.equal(later.actor, null)
  assert.equal(later.unknown, 'no-observed-edit')
})

test('of two records on one file, the settle credits and consumes only the one whose content it committed', async t => {
  const h = await harness(t)
  h.edit('fleet:agent-a', 'op-1', 'base\n', 'alpha\n')
  // B replaces A's line before anything settles: A's content is not committed.
  h.edit('fleet:agent-b', 'op-2', 'alpha\n', 'beta\n')
  const settled = await h.settle()
  assert.equal(settled.actor, 'fleet:agent-b')
  assert.equal(h.store.state('fleet:agent-b:op-2').state, 'settled')
  assert.equal(h.store.state('fleet:agent-a:op-1').state, 'pending', 'an uncommitted record is not consumed')
  // A's record still credits nothing whose content it is not in.
  writeFileSync(h.file, 'delta\n')
  assert.equal((await h.settle()).unknown, 'no-observed-edit')
})

test('a record that added only boilerplate does not take a settle from the agent whose content it committed', async t => {
  const h = await harness(t)
  // A adds a real list; B, later, adds an empty one. Both added `\end{itemize}`,
  // B's indented, and every line B added is boilerplate.
  writeFileSync(h.file, 'base\n\\begin{itemize}\n\\item A real point.\n\\end{itemize}\n')
  h.ingestor.recordEdit('fleet:agent-a', h.file, editOperation('edit', 'fleet:agent-a:op-1', [h.file],
    [textChange(h.file, 'base', 'base\n\\begin{itemize}\n\\item A real point.\n\\end{itemize}')]))
  writeFileSync(h.file, 'base\n\\begin{itemize}\n\\item A real point.\n\\end{itemize}\n\\begin{itemize}\n  \\end{itemize}\n')
  h.ingestor.recordEdit('fleet:agent-b', h.file, editOperation('edit', 'fleet:agent-b:op-2', [h.file],
    [textChange(h.file, '', '\\begin{itemize}\n  \\end{itemize}')]))
  const settled = await h.settle()
  assert.equal(settled.actor, 'fleet:agent-a', "boilerplate lines alone must not credit agent B")
  // B's record landed by file, as a hashless record does: it is consumed with
  // this settle and credits no later one.
  assert.equal(h.store.state('fleet:agent-b:op-2').state, 'settled')
  assert.equal(h.store.state('fleet:agent-a:op-1').state, 'settled')
})
