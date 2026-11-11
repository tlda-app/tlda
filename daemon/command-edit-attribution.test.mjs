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

// 2026-11-10 23:32Z: `cd <project> && cat > main.tex <<'EOF'` from an agent
// whose working directory is elsewhere still went unattributed: the file is
// named relative to the directory the command changes into.
test('a command that changes directory and names the file relative to it attributes the save', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-command-attribution-cd-'))
  try {
    mkdirSync(join(dir, 'transcripts'), { recursive: true })
    const project = join(dir, 'project')
    const elsewhere = join(dir, 'elsewhere')
    mkdirSync(project, { recursive: true })
    mkdirSync(elsewhere, { recursive: true })
    const main = join(project, 'main.tex')
    writeFileSync(main, 'x')
    const ingestor = ingestorFor(dir, [{ id: 'fleet:writer', cwd: elsewhere }])
    ingestor.recordCommand('fleet:writer', `cd ${project} && cat > main.tex <<'EOF'\n\\\\documentclass{article}\nEOF`)
    assert.equal(ingestor.resolveEditor([main]).at(-1)?.agentId, 'fleet:writer')
    ingestor.recordCommand('fleet:other', `cd ${elsewhere} && cat > main.tex <<'EOF'\nx\nEOF`)
    assert.equal(ingestor.resolveEditor([main]).at(-1)?.agentId, 'fleet:writer', 'a command writing main.tex in another directory is not this save')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// 2026-11-11: card-wrap-owner ran `git log -- decks/deck.qmd` in a project and
// was credited with the next browser save there. A read writes nothing.
test('a read-only command that names the file does not attribute the save', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-command-attribution-read-'))
  try {
    mkdirSync(join(dir, 'transcripts'), { recursive: true })
    const project = join(dir, 'project')
    mkdirSync(join(project, 'decks'), { recursive: true })
    const deck = join(project, 'decks', 'deck.qmd')
    writeFileSync(deck, 'x')
    const ingestor = ingestorFor(dir, [{ id: 'fleet:reader', cwd: join(dir, 'elsewhere') }])
    ingestor.recordCommand('fleet:reader', `cd ${project} && git log --numstat -- decks/deck.qmd 2>/dev/null | sort | head`)
    ingestor.recordCommand('fleet:reader', `cat ${deck} | rg -n slide`)
    assert.deepEqual(ingestor.resolveEditor([deck]), [], 'reads credit nobody')
    ingestor.recordCommand('fleet:reader', `cd ${project} && sed -i '' 's/a/b/' decks/deck.qmd`)
    assert.equal(ingestor.resolveEditor([deck]).at(-1)?.agentId, 'fleet:reader', 'sed -i is a write')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
