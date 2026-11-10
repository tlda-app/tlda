import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createJsonlIngestor } from './jsonl-ingestor.mjs'

// 2026-11-10: a deck writer rewrote its deck with python from a shell. The
// daemon recorded no Edit/Write, stamped every save "no-observed-edit", and the
// build cards went to nobody but the server owner.
function ingestorFor(dir, agents) {
  return createJsonlIngestor({
    configDir: join(dir, 'config'), cursorsFile: join(dir, 'config', 'cursors.json'),
    projectsDir: dir, jsonlTranscriptRoots: [join(dir, 'transcripts')],
    daemonDir: fileURLToPath(new URL('../bin', import.meta.url)),
    log: { info() {}, warn() {}, error() {} },
    sendMsg: () => true, sendMsgWithReply: async () => ({}),
    isConnected: () => true, isServerReady: () => true,
    getAgents: () => agents, listSessions: async () => ({ sessions: [] }),
    selectAgentKind: () => 'claude',
    harnessAdapters: { claude: { activity: { kind: 'claude', backfillSearch: false } } },
    bufferActivity: () => true, extractActivityEvents: () => [],
    daemonKey: 'test:testing',
  })
}

test('a shell command that names a saved file attributes the save to its agent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-command-attribution-'))
  try {
    mkdirSync(join(dir, 'transcripts'), { recursive: true })
    const project = join(dir, 'project')
    mkdirSync(join(project, 'decks'), { recursive: true })
    const deck = join(project, 'decks', 'deck.qmd')
    const other = join(project, 'decks', 'other.qmd')
    writeFileSync(deck, 'x')
    writeFileSync(other, 'y')
    const agents = [{ id: 'fleet:writer', cwd: project }, { id: 'fleet:editor', cwd: project }]
    const ingestor = ingestorFor(dir, agents)

    assert.deepEqual(ingestor.resolveEditor([deck]), [], 'nothing recorded, nobody credited')

    ingestor.recordCommand('fleet:writer', "python3 - <<'EOF'\np='decks/other.qmd'\nEOF")
    assert.deepEqual(ingestor.resolveEditor([deck]), [], 'a command naming a different file credits nobody')

    ingestor.recordCommand('fleet:writer', "python3 - <<'EOF'\np='decks/deck.qmd'\nopen(p,'w').write('z')\nEOF")
    assert.equal(ingestor.resolveEditor([deck]).at(-1)?.agentId, 'fleet:writer')

    ingestor.recordEdit('fleet:editor', deck)
    assert.equal(ingestor.resolveEditor([deck]).at(-1)?.agentId, 'fleet:editor', 'an Edit/Write record is preferred to a command')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
