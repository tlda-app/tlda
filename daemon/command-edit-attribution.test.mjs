import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createJsonlIngestor } from './jsonl-ingestor.mjs'
import { extractRecordOutputs } from '../bin/fleet-jsonl-ingester.mjs'

// 2026-11-10: a deck writer rewrote its deck with python from a shell. The
// daemon recorded no Edit/Write, stamped every save "no-observed-edit", and the
// build cards went to nobody but the server owner.
function ingestorFor(dir, agents, options = {}) {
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
    ...options,
  })
}

// Only the child transport is replaced. Records pass through the real Codex
// normalizer, qualification output and parent dispatch; commands stay inert.
async function qualificationHarness(t, harnessKind = 'codex') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-command-qualification-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const sessionId = '11111111-2222-4333-8444-555555555555'
  const agentId = 'fleet:writer'
  const launch = join(dir, 'workspace')
  const project = join(launch, 'items', 'project')
  for (const cwd of [launch, project]) {
    mkdirSync(join(cwd, 'decks'), { recursive: true })
    for (const name of ['deck.qmd', 'read.qmd']) writeFileSync(join(cwd, 'decks', name), 'original')
  }
  mkdirSync(join(dir, 'transcripts'))
  mkdirSync(join(dir, 'config'))
  const sessionPath = join(dir, 'transcripts', `${sessionId}.jsonl`)
  writeFileSync(sessionPath, '{}\n')
  writeFileSync(join(dir, 'config', 'cursors.json'), JSON.stringify({ [sessionId]: {
    inode: statSync(sessionPath).ino, offset: 3,
    owner: { state: 'mine', daemon_key: 'test:testing', fleet_id: agentId },
  } }))
  const sent = []
  const child = new EventEmitter()
  child.send = message => sent.push(message)
  child.kill = () => {}
  const agent = { id: agentId, cwd: launch, session_id: sessionId,
    session_path: sessionPath, tmux_session: 'test-writer' }
  const ingestor = ingestorFor(dir, [agent], {
    listSessions: async () => ({ sessions: ['test-writer'] }),
    selectAgentKind: () => harnessKind,
    harnessAdapters: { [harnessKind]: { activity: { kind: harnessKind, backfillSearch: false } } },
    forkProcess: () => child, watchTree: () => ({ close() {} }),
  })
  t.after(() => ingestor.shutdown())
  await ingestor.sync([agent])
  const watch = sent.find(message => message.type === 'watch')
  assert.ok(watch, 'owned live tail attached')
  return { ingestor, launch, project, agentId, dispatch(record) {
    const outputs = extractRecordOutputs({ agentId, sessionId, harnessKind }, record)
    assert.ok(outputs.some(output => output.type === 'qualification'))
    child.emit('message', { type: 'batch', watchId: watch.watchId, seq: 1, outputs })
    assert.equal(sent.at(-1).ok, true, 'qualification batch acknowledged')
  } }
}

const shellCall = input => ({ timestamp: '2026-01-01T00:00:00Z', type: 'response_item',
  payload: { type: 'function_call', name: 'exec_command', call_id: 'write-command', arguments: JSON.stringify(input) } })

for (const [name, input] of [
  ['Bash', { command: `python3 -c "open('decks/deck.qmd','w').write('updated')"` }],
  ['Bash', { command: `(cd decks && python3 -c "open('deck.qmd','w').write('updated')"); cat decks/read.qmd` }],
  ['Write', { file_path: 'decks/deck.qmd', content: 'updated' }],
]) {
  test(`Claude ${name} qualification retains the record's execution directory: ${JSON.stringify(input)}`, async t => {
    const h = await qualificationHarness(t, 'claude')
    h.dispatch({ type: 'assistant', cwd: h.project, timestamp: '2026-01-01T00:00:00Z',
      message: { content: [{ type: 'tool_use', name, id: 'claude-write', input }] } })
    assert.equal(h.ingestor.resolveEditor([join(h.project, 'decks/deck.qmd')])[0]?.agentId, h.agentId)
    assert.deepEqual(h.ingestor.resolveEditor([join(h.launch, 'decks/deck.qmd')]), [])
    assert.deepEqual(h.ingestor.resolveEditor([join(h.project, 'decks/read.qmd')]), [])
  })
}

// A read-only SVG inspection followed by sed was credited with another
// writer's deck saves. These are inert commands through the real normalizer.
test('a Python inspection does not qualify a following deck read', async t => {
  const h = await qualificationHarness(t)
  const deck = join(h.project, 'decks/deck.qmd')
  h.dispatch(shellCall({ cmd: `python3 - <<'PY'
import urllib.request as u,xml.etree.ElementTree as ET, collections
for url in ('https://example.invalid/figure.svg',):
 try:
  s=ET.fromstring(u.urlopen(url,timeout=12).read()); print(s.attrib,collections.Counter(x.get('r') for x in s.iter() if x.tag.endswith('circle')))
 except Exception as e: print(e)
PY
sed -n '1382,1450p' '${deck}'`, workdir: h.launch }))
  assert.deepEqual(h.ingestor.resolveEditor([deck]), [])
})

for (const cmd of [
  `rg -n 'python|node|sed -i|[^>]*>' decks/deck.qmd | head -10`,
  `sed -n '1,9p' decks/deck.qmd\nprintf '%s' '<div></div>' | rg -o '<div[^>]*>'`,
  `python3 -c 'print("inspection; only")'; sed -n '1,9p' decks/deck.qmd`,
  `cat decks/deck.qmd | python3 -c 'import sys; print(sys.stdin.read())'`,
  `sed -n '1,9p' decks/deck.qmd # python3 > deck.qmd`,
  `touch decks/read.qmd; cat decks/deck.qmd`,
  `cat decks/deck.qmd > decks/read.qmd`,
  `if test -f decks/deck.qmd; then touch decks/read.qmd; fi`,
  `{ cat decks/deck.qmd; touch decks/read.qmd; }`,
  `python3.12 -c 'print("inspection")'; cat decks/deck.qmd`,
]) {
  test(`read arguments cannot borrow a write cue: ${cmd}`, async t => {
    const h = await qualificationHarness(t)
    h.dispatch(shellCall({ cmd, workdir: h.project }))
    assert.deepEqual(h.ingestor.resolveEditor([join(h.project, 'decks/deck.qmd')]), [])
  })
}

test('a later reader cannot replace an observed shell writer', async t => {
  const h = await qualificationHarness(t)
  const deck = join(h.project, 'decks/deck.qmd')
  h.ingestor.recordCommand('fleet:actual-writer', `python3 -c "open('${deck}', 'w').write('text')"`)
  h.dispatch(shellCall({ cmd: `python3 -c 'print(1)'; cat '${deck}'`, workdir: h.project }))
  assert.equal(h.ingestor.resolveEditor([deck])[0]?.agentId, 'fleet:actual-writer')
})

for (const cmd of [
  `printf '%s' text > decks/deck.qmd`,
  `cat decks/read.qmd >> decks/deck.qmd`,
  `node -e "require('fs').writeFileSync('decks/deck.qmd', 'one; two')"`,
  `python3 - <<'PY'\nfrom pathlib import Path\nPath('decks/deck.qmd').write_text('one; two')\nPY\ncat decks/read.qmd`,
  `cat > decks/deck.qmd <<'EOF'\npython3; cd elsewhere\nEOF\ncat decks/read.qmd`,
  `sed -i '' 's/a/b/' decks/deck.qmd; cat decks/read.qmd`,
  `env MODE=edit python3 -c "open('decks/deck.qmd','w').write('text')"`,
  `bash -lc 'touch decks/deck.qmd; cat decks/read.qmd'`,
  `cat > ./decks/deck.qmd <<-EOF\n\ttext\n\tEOF`,
  `if test -f decks/deck.qmd; then sed -i '' 's/Hello/World/' decks/deck.qmd; fi; cat decks/read.qmd`,
  `{ touch decks/deck.qmd; }; cat decks/read.qmd`,
  `python3.12 -c "open('decks/deck.qmd','w').write('World')"; cat decks/read.qmd`,
]) {
  test(`write stays qualified without crediting a neighboring read: ${cmd}`, async t => {
    const h = await qualificationHarness(t)
    h.dispatch(shellCall({ cmd, workdir: h.project }))
    assert.equal(h.ingestor.resolveEditor([join(h.project, 'decks/deck.qmd')])[0]?.agentId, h.agentId)
    assert.deepEqual(h.ingestor.resolveEditor([join(h.project, 'decks/read.qmd')]), [])
  })
}

test('each write uses its own sequential cd directory', async t => {
  const h = await qualificationHarness(t)
  h.dispatch(shellCall({ cmd: `cd '${h.project}' && cd decks && touch deck.qmd\ncd '${h.launch}' && cat decks/deck.qmd`, workdir: h.launch }))
  assert.equal(h.ingestor.resolveEditor([join(h.project, 'decks/deck.qmd')])[0]?.agentId, h.agentId)
  assert.deepEqual(h.ingestor.resolveEditor([join(h.launch, 'decks/deck.qmd')]), [])
})

test('absolute writes and subshell directories do not lend attribution to reads', async t => {
  const h = await qualificationHarness(t)
  const deck = join(h.project, 'decks/deck.qmd')
  h.dispatch(shellCall({ cmd: `(cd '${h.project}' && touch decks/deck.qmd); cat decks/deck.qmd`, workdir: h.launch }))
  assert.equal(h.ingestor.resolveEditor([deck])[0]?.agentId, h.agentId)
  assert.deepEqual(h.ingestor.resolveEditor([join(h.launch, 'decks/deck.qmd')]), [])
  h.dispatch(shellCall({ cmd: `touch '${join(h.launch, 'decks/read.qmd')}'`, workdir: h.project }))
  assert.equal(h.ingestor.resolveEditor([join(h.launch, 'decks/read.qmd')])[0]?.agentId, h.agentId)
  assert.deepEqual(h.ingestor.resolveEditor([join(h.project, 'decks/read.qmd')]), [])
})

test('native file-change qualification still overrides a shell attribution', async t => {
  const h = await qualificationHarness(t)
  const deck = join(h.project, 'decks/deck.qmd')
  h.ingestor.recordCommand('fleet:shell-writer', `touch '${deck}'`)
  h.dispatch({ timestamp: '2026-01-01T00:00:00Z', type: 'event_msg', payload: {
    type: 'item_completed', item: { type: 'FileChange', id: 'native-edit', status: 'completed',
      changes: { [deck]: { unified_diff: '-before\n+after' } }, stdout: 'Updated', stderr: '' },
  } })
  assert.equal(h.ingestor.resolveEditor([deck])[0]?.agentId, h.agentId)
})

test('completed shell qualification uses execution cwd, not the same-named launch file', async t => {
  const h = await qualificationHarness(t)
  const cmd = "python3 - <<'PY'\nfrom pathlib import Path\nPath('decks/deck.qmd').write_text('text')\nPY"
  h.dispatch({ timestamp: '2026-01-01T00:00:00Z', type: 'event_msg', payload: {
    type: 'item_completed', item: { type: 'CommandExecution', id: 'completed-command',
      command: ['/bin/sh', '-c', cmd], cwd: pathToFileURL(h.project).href,
      status: 'completed', exit_code: 0, aggregated_output: '' },
  } })
  assert.equal(h.ingestor.resolveEditor([join(h.project, 'decks/deck.qmd')])[0]?.agentId, h.agentId)
  assert.deepEqual(h.ingestor.resolveEditor([join(h.launch, 'decks/deck.qmd')]), [])
  h.ingestor.recordEdit('fleet:direct-editor', join(h.project, 'decks/deck.qmd'))
  assert.equal(h.ingestor.resolveEditor([join(h.project, 'decks/deck.qmd')])[0]?.agentId, 'fleet:direct-editor')
})

for (const form of ['absolute', 'relative', 'absent', 'null', 'empty']) {
  test(`shell call qualification preserves ${form} workdir semantics`, async t => {
    const h = await qualificationHarness(t)
    const workdir = { absolute: h.project, relative: 'items/project', null: null, empty: '' }[form]
    h.dispatch(shellCall({ cmd: "python3 -c \"open('decks/deck.qmd','w').write('text')\"", workdir }))
    const overridden = form === 'absolute' || form === 'relative'
    const target = overridden ? h.project : h.launch
    const other = overridden ? h.launch : h.project
    assert.equal(h.ingestor.resolveEditor([join(target, 'decks/deck.qmd')])[0]?.agentId, h.agentId)
    assert.deepEqual(h.ingestor.resolveEditor([join(other, 'decks/deck.qmd')]), [])
    const expired = Date.now() + 10 * 60 * 1000 + 1
    t.mock.method(Date, 'now', () => expired)
    assert.deepEqual(h.ingestor.resolveEditor([join(target, 'decks/deck.qmd')]), [], 'command attribution expires')
  })
}

test('malformed workdirs do not poison qualification or credit either directory', async t => {
  const h = await qualificationHarness(t)
  const cmd = "python3 -c \"open('decks/deck.qmd','w').write('text')\""
  for (const workdir of [true, {}, 123, []]) {
    assert.doesNotThrow(() => h.dispatch(shellCall({ cmd, workdir })))
    assert.deepEqual(h.ingestor.resolveEditor([join(h.launch, 'decks/deck.qmd')]), [])
    assert.deepEqual(h.ingestor.resolveEditor([join(h.project, 'decks/deck.qmd')]), [])
  }
  h.dispatch(shellCall({ cmd, workdir: h.project }))
  assert.equal(h.ingestor.resolveEditor([join(h.project, 'decks/deck.qmd')])[0]?.agentId, h.agentId)
  assert.deepEqual(h.ingestor.resolveEditor([join(h.launch, 'decks/deck.qmd')]), [])
})

test('relative cd starts from supplied workdir and read-only commands remain excluded', async t => {
  const h = await qualificationHarness(t)
  h.dispatch(shellCall({ cmd: 'cat decks/read.qmd', workdir: h.project }))
  assert.deepEqual(h.ingestor.resolveEditor([join(h.project, 'decks/read.qmd')]), [])
  h.dispatch(shellCall({ cmd: "cd decks && sed -i 's/old/new/' deck.qmd", workdir: h.project }))
  assert.equal(h.ingestor.resolveEditor([join(h.project, 'decks/deck.qmd')])[0]?.agentId, h.agentId)
  assert.deepEqual(h.ingestor.resolveEditor([join(h.launch, 'decks/deck.qmd')]), [])
})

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

// 2026-11-24: idio-mgr-fable-jr wrote fix_coldread.py through a heredoc and ran
// it; the script rewrote appendix_e.tex and the settle went uncredited. The
// creation names only the script — its body names the settled files.
test('a heredoc-created script attributes the files its body writes', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-command-attribution-heredoc-')))
  try {
    mkdirSync(join(dir, 'transcripts'), { recursive: true })
    const project = join(dir, 'project')
    mkdirSync(join(project, 'revision', 'appendix_folder'), { recursive: true })
    const appendix = join(project, 'revision', 'appendix_folder', 'appendix_e.tex')
    writeFileSync(appendix, 'x')
    const scratch = join(dir, 'scratch')
    mkdirSync(scratch, { recursive: true })
    const ingestor = ingestorFor(dir, [{ id: 'fleet:writer', cwd: scratch }])
    ingestor.recordCommand('fleet:writer', `cat > fix_coldread.py <<'PYEOF'\nE='${appendix}'\ns=open(E).read()\nopen(E,'w').write(s)\nPYEOF`, scratch)
    assert.equal(ingestor.resolveEditor([appendix]).at(-1)?.agentId, 'fleet:writer')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a heredoc creating a non-script keeps naming only its outputs', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-command-attribution-heredoc-plain-')))
  try {
    mkdirSync(join(dir, 'transcripts'), { recursive: true })
    const project = join(dir, 'project')
    mkdirSync(project, { recursive: true })
    const appendix = join(project, 'appendix_e.tex')
    writeFileSync(appendix, 'x')
    writeFileSync(join(project, 'notes.md'), 'x')
    const ingestor = ingestorFor(dir, [{ id: 'fleet:writer', cwd: project }])
    // The body is the note's content, which merely mentions the settled file.
    ingestor.recordCommand('fleet:writer', `cat > notes.md <<'EOF'\nsee ${appendix} for details\nEOF`, project)
    assert.deepEqual(ingestor.resolveEditor([appendix]), [], 'content mentions credit nobody')
    assert.equal(ingestor.resolveEditor([join(project, 'notes.md')]).at(-1)?.agentId, 'fleet:writer', 'the created file still matches')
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
