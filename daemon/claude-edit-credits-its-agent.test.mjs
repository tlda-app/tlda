import assert from 'node:assert/strict'
import test from 'node:test'
import { execFile as execFileCb } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createJsonlIngestor } from './jsonl-ingestor.mjs'
import { createGitProjectSync } from './git-project-sync.mjs'
import { EditOperationStore } from './edit-operation-store.mjs'
import { parseSessionLine } from '../agent-runtime/jsonl-event-extract.mjs'

// A Claude `Edit` replaces a snippet. Its record hashed the snippet's lines as
// though they were whole lines, so an edit to part of a line (most edits)
// matched no line of the committed file, and the settle stamped
// `Tlda-Actor-Unknown: no-observed-edit` over the agent who made it.

const execFile = promisify(execFileCb)
const git = (cwd, args) => execFile('git', args, { cwd, encoding: 'utf8', timeout: 30000 })
const quiet = { info() {}, warn() {}, error() {} }

async function harness(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-claude-edit-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const remote = join(root, 'server.git')
  const checkout = join(root, 'checkout')
  mkdirSync(join(root, 'config'))
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  mkdirSync(join(checkout, 'part/appendix'), { recursive: true })
  writeFileSync(join(checkout, 'main.tex'), '\\input{part/appendix/appendix_e}\n')
  const file = join(checkout, 'part/appendix/appendix_e.tex')
  writeFileSync(file, 'Intro.\nA line with the old word in it.\nSecond line.\nEnd.\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'base'])
  const store = new EditOperationStore(join(root, 'edit-operations.sqlite'))
  t.after(() => store.close())
  const ingestor = createJsonlIngestor({
    configDir: join(root, 'config'), cursorsFile: join(root, 'config', 'cursors.json'),
    projectsDir: root, jsonlTranscriptRoots: [join(root, 'transcripts')],
    daemonDir: fileURLToPath(new URL('../bin', import.meta.url)),
    log: quiet, sendMsg: () => true, sendMsgWithReply: async () => ({}),
    isConnected: () => true, isServerReady: () => true,
    getAgents: () => [{ id: 'fleet:agent-x', cwd: checkout }], listSessions: async () => ({ sessions: [] }),
    selectAgentKind: () => 'claude',
    harnessAdapters: { claude: { activity: { kind: 'claude', backfillSearch: false } } },
    bufferActivity: () => true, extractActivityEvents: () => [],
    daemonKey: 'test:testing', editOperationStore: store,
  })
  const sync = createGitProjectSync({
    sourceDir: checkout, project: 'paper', daemonId: 'daemon-a', bindingId: 'binding-a', remote, log: quiet,
    resolveActor: async (members, readContent) => {
      const agent = await ingestor.resolveCommittedEditor(checkout, members, readContent)
      return agent ? { actor: agent } : { unknown: 'no-observed-edit' }
    },
    settleActor: (members, readContent, revision) => ingestor.settleCommittedEdits(checkout, members, readContent, revision),
    onSubmitted: async () => {},
  })
  // A Claude transcript line for an Edit, parsed by the real extractor and
  // recorded as the daemon records it (bin/fleet-daemon.mjs bufferActivity):
  // operation id scoped to the agent, paths project-relative.
  let calls = 0
  const claudeEdit = (agentId, oldString, newString, { apply = true } = {}) => {
    const line = JSON.stringify({
      type: 'assistant', cwd: checkout, sessionId: 'session-1',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${++calls}`, name: 'Edit', input: { file_path: file, old_string: oldString, new_string: newString, replace_all: false } }] },
    })
    const operation = parseSessionLine(line).blocks[0].input.edit_operation
    if (apply) writeFileSync(file, readFileSync(file, 'utf8').replace(oldString, newString))
    const rel = relative(checkout, file)
    ingestor.recordEdit(agentId, file, {
      ...operation, operation_id: `${agentId}:${operation.operation_id}`, files: [{ path: rel }],
      changes: operation.changes.map(change => ({ ...change, path: rel })),
    })
  }
  const settle = async () => {
    const result = await sync.submitCurrent({ explicitOperation: 'edit' })
    assert.equal(result.ok, true, JSON.stringify(result))
    const trailers = (await git(checkout, ['log', '-1', '--format=%(trailers:only,unfold)', result.revision])).stdout
    return { actor: trailers.match(/^Tlda-Actor: (.+)$/m)?.[1] || null, unknown: trailers.match(/^Tlda-Actor-Unknown: (.+)$/m)?.[1] || null }
  }
  return { file, claudeEdit, settle }
}

test('a Claude Edit to part of a line in a nested file credits its agent', async t => {
  const h = await harness(t)
  h.claudeEdit('fleet:agent-x', 'the old word', 'the new word')
  assert.deepEqual(await h.settle(), { actor: 'fleet:agent-x', unknown: null })
})

test('a Claude Edit spanning lines from mid-line credits its agent', async t => {
  const h = await harness(t)
  h.claudeEdit('fleet:agent-x', 'old word in it.\nSecond line.\nEnd', 'new word in it.\nA whole new line.\nSecond line.\nThe end')
  assert.deepEqual(await h.settle(), { actor: 'fleet:agent-x', unknown: null })
})

test('a multi-line Claude Edit whose whole lines are not committed credits nobody', async t => {
  const h = await harness(t)
  // Recorded, but the file on disk never received it: its interior line is absent.
  h.claudeEdit('fleet:agent-x', 'Intro.\nA line', 'Intro.\nA line that never landed.\nA line', { apply: false })
  writeFileSync(h.file, 'Written by nobody the daemon saw.\n')
  assert.deepEqual(await h.settle(), { actor: null, unknown: 'no-observed-edit' })
})
