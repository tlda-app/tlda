import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  applyDeckOutline,
  checkoutDeckOutline,
  parseDeckOutlineArgs,
  parseMaterializedDeckOutline,
  serializeMaterializedDeckOutline,
  OUTLINE_EDIT_HELP,
  resolveDefaultOutlineOutPath,
  runDeckOutlineCli,
} from '../bin/tlda-deck-outline.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const TLDA_CLI_PATH = path.resolve(__dirname, '../cli/tlda.mjs')

function runNodeCliAsync(cliArgs) {
  return new Promise(resolve => {
    execFile(process.execPath, cliArgs, { encoding: 'utf8', timeout: 10000 }, (error, stdout, stderr) => {
      resolve({
        status: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        stdout: stdout || '',
        stderr: stderr || '',
      })
    })
  })
}

function sha1Hex(text) {
  return crypto.createHash('sha1').update(String(text)).digest('hex')
}

const SAMPLE_DECK_QMD = [
  '---',
  'title: "Conditioning and Independence"',
  'format: revealjs',
  '---',
  '',
  '# Warmup {#sec-warmup}',
  '',
  '## Coin flips {#slide-coins}',
  '',
  '```{r}',
  '#| label: fig-coins',
  '#| fig-cap: "Simulated coin frequencies"',
  'plot(1:10, (1:10) / 10)',
  '```',
  '',
  '- Fair coins land heads half the time. {#b-fair}',
  '- Conditioning narrows the sample space. {#b-narrow}',
  '',
  '::: {.notes}',
  'Pause on the sample-space diagram before advancing.',
  ':::',
  '',
  '## Locked theorem {#slide-locked .locked}',
  '',
  '- Law of total probability holds on every partition. {#b-ltp}',
  '',
  '## Extra example {#slide-extra}',
  '',
  '- Spare example slide we may move to library. {#b-extra}',
  '',
].join('\n')

const DONOR_DECK_QMD = [
  '---',
  'title: "Donor Deck"',
  'format: revealjs',
  '---',
  '',
  '# Donor Section {#sec-donor}',
  '',
  '## Bayes rule intuition {#slide-bayes}',
  '',
  '- Posterior odds equal prior odds times likelihood ratio. {#b-bayes}',
  '',
].join('\n')

test('apply waits for accepted source before reporting Applied or advancing the outline pin', async t => {
  for (const outcome of ['accepted', 'pending', 'changed']) {
    await t.test(outcome, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outline-acceptance-'))
      const outlinePath = path.join(dir, 'deck.outline.md')
      const base = 'a'.repeat(40)
      const proposal = 'b'.repeat(40)
      const accepted = 'c'.repeat(40)
      let submitted = false
      let polls = 0
      let nextSource = null
      let stdout = ''
      let stderr = ''
      let editedOutline
      const fetchImpl = async (_url, init = {}) => {
        if (init.method === 'POST') {
          assert.equal(submitted, false, 'never resubmit a queued write')
          submitted = true
          nextSource = JSON.parse(init.body).files[0].content
          return Response.json({ ok: true, status: 'submitted', revision: proposal }, { status: 202 })
        }
        let source = SAMPLE_DECK_QMD
        let revision = base
        if (submitted) {
          polls++
          assert.equal(stdout, '', 'no Applied message while acceptance is pending')
          assert.equal(fs.readFileSync(outlinePath, 'utf8'), editedOutline, 'pending proposal must not refresh the outline')
          if (polls > 1 && outcome !== 'pending') {
            source = outcome === 'accepted' ? nextSource : `${SAMPLE_DECK_QMD}\nOther writer\n`
            revision = accepted
          }
        }
        return new Response(source, { headers: { 'x-tlda-source-revision': revision } })
      }
      try {
        await checkoutDeckOutline({ project: 'deck', file: 'deck.qmd', depth: 2, out: outlinePath, server: 'https://example.test', token: 'test' }, { fetchImpl })
        editedOutline = fs.readFileSync(outlinePath, 'utf8').replace('Coin flips', 'Coin flips revised')
        fs.writeFileSync(outlinePath, editedOutline)
        const code = await runDeckOutlineCli(['apply', outlinePath, '--token', 'test'], {
          fetchImpl, acceptTimeoutMs: 1000, acceptPollIntervalMs: 1,
          stdout: { write: text => { stdout += text } },
          stderr: { write: text => { stderr += text } },
        })
        assert.ok(polls > 1, 'observed the submitted-but-not-accepted interval')
        if (outcome === 'accepted') {
          assert.equal(code, 0, stderr)
          assert.match(stdout, /Applied outline/)
          assert.equal(parseMaterializedDeckOutline(fs.readFileSync(outlinePath, 'utf8')).meta.baseRevision, accepted)
        } else {
          assert.equal(code, 1)
          assert.equal(stdout, '')
          assert.match(stderr, outcome === 'pending' ? /not confirmed in accepted source/ : /accepted source changed to different text/)
          assert.equal(fs.readFileSync(outlinePath, 'utf8'), editedOutline)
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    })
  }
})

async function startMockTldaServer(initialProjects) {
  const projects = new Map()
  for (const [name, info] of Object.entries(initialProjects)) {
    const files = new Map(Object.entries(info.files))
    const rev = info.revision || sha1Hex([...files.entries()].map(([k, v]) => `${k}:${v}`).join('\n'))
    projects.set(name, {
      mainFile: info.mainFile,
      revision: rev,
      files,
      forceConflictOnCommit: null,
      commits: [],
    })
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const parts = url.pathname.split('/').filter(Boolean)

    // GET /api/projects/:name
    if (req.method === 'GET' && parts.length === 3 && parts[0] === 'api' && parts[1] === 'projects') {
      const name = decodeURIComponent(parts[2])
      const proj = projects.get(name)
      if (!proj) {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Project not found' }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ name, mainFile: proj.mainFile }))
      return
    }

    // GET /api/projects/:name/source/:file
    if (req.method === 'GET' && parts.length === 5 && parts[0] === 'api' && parts[1] === 'projects' && parts[3] === 'source') {
      const name = decodeURIComponent(parts[2])
      const file = decodeURIComponent(parts[4])
      const proj = projects.get(name)
      if (!proj || !proj.files.has(file)) {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'File not found' }))
        return
      }
      const rev = url.searchParams.get('revision') || proj.revision
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'X-TLDA-Source-Revision': rev,
      })
      res.end(proj.files.get(file))
      return
    }

    // POST /api/projects/:name/source-room/files
    if (
      req.method === 'POST' &&
      parts.length === 5 &&
      parts[0] === 'api' &&
      parts[1] === 'projects' &&
      parts[3] === 'source-room' &&
      parts[4] === 'files'
    ) {
      const name = decodeURIComponent(parts[2])
      const proj = projects.get(name)
      if (!proj) {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'Project not found' }))
        return
      }
      let rawBody = ''
      for await (const chunk of req) rawBody += chunk
      const payload = JSON.parse(rawBody || '{}')

      if (proj.forceConflictOnCommit) {
        res.writeHead(409, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: false,
            status: 'stale-base',
            sourceRevision: proj.forceConflictOnCommit,
            error: 'stale base',
          }),
        )
        return
      }

      if (payload.expectedRevision !== proj.revision) {
        res.writeHead(409, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: false,
            status: 'stale-base',
            sourceRevision: proj.revision,
            error: 'stale base',
          }),
        )
        return
      }

      for (const entry of payload.files || []) {
        proj.files.set(entry.path, entry.content)
      }
      proj.revision = sha1Hex(`${proj.revision}:${rawBody}`)
      proj.commits.push({ editedBy: payload.editedBy, revision: proj.revision, files: payload.files })

      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, status: 'committed', revision: proj.revision }))
      return
    }

    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: `Unhandled route: ${req.method} ${url.pathname}` }))
  })

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    projects,
    close: () => {
      server.closeAllConnections?.()
      return new Promise(resolve => server.close(resolve))
    },
  }
}

test('default --out writes under <boundSourceDir>/.tlda/outline with .gitignore and keeps git status clean', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-outline-path-'))
  const configDir = path.join(tmpRoot, 'config')
  const boundDir = path.join(tmpRoot, 'bound-worktree')
  const unboundCwd = path.join(tmpRoot, 'unbound-cwd')
  fs.mkdirSync(configDir, { recursive: true })
  fs.mkdirSync(boundDir, { recursive: true })
  fs.mkdirSync(unboundCwd, { recursive: true })

  // Initialize a real git repo in boundDir to prove checkout leaves `git status --porcelain` empty.
  execFileSync('git', ['-C', boundDir, 'init', '-q'])
  fs.writeFileSync(path.join(boundDir, 'deck.qmd'), SAMPLE_DECK_QMD, 'utf8')
  execFileSync('git', ['-C', boundDir, 'add', 'deck.qmd'])
  execFileSync('git', ['-C', boundDir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'init'])

  fs.writeFileSync(
    path.join(configDir, 'source-bindings.testing.json'),
    JSON.stringify({
      'conditioning-deck': {
        sourceDir: boundDir,
        documentRoots: [{ path: 'deck.qmd', format: 'qmd' }],
      },
    }),
    'utf8',
  )

  const mock = await startMockTldaServer({
    'conditioning-deck': {
      mainFile: 'deck.qmd',
      files: { 'deck.qmd': SAMPLE_DECK_QMD },
    },
  })

  try {
    const resolvedBound = resolveDefaultOutlineOutPath({
      project: 'conditioning-deck',
      depth: 3,
      configDir,
      envName: 'testing',
      cwd: unboundCwd,
    })
    assert.equal(resolvedBound, path.join(boundDir, '.tlda', 'outline', 'conditioning-deck-d3.outline.md'))
    assert.ok(!resolvedBound.startsWith('/tmp/tlda-outline-'), 'must not default into root /tmp')
    assert.ok(!resolvedBound.includes(`${path.sep}.git${path.sep}`), 'must not place outline inside .git/')

    const resolvedUnbound = resolveDefaultOutlineOutPath({
      project: 'other-deck',
      depth: 2,
      configDir,
      envName: 'testing',
      cwd: unboundCwd,
    })
    assert.equal(resolvedUnbound, path.join(unboundCwd, '.tlda', 'outline', 'other-deck-d2.outline.md'))

    const checked = await checkoutDeckOutline(
      { project: 'conditioning-deck', depth: 3, server: mock.baseUrl, token: 'rw-test' },
      { configDir, envName: 'testing', cwd: unboundCwd },
    )
    assert.equal(checked.outPath, resolvedBound)
    assert.ok(fs.existsSync(checked.outPath))
    assert.equal(fs.readFileSync(path.join(boundDir, '.tlda', 'outline', '.gitignore'), 'utf8'), '*\n')

    const porcelain = execFileSync('git', ['-C', boundDir, 'status', '--porcelain'], { encoding: 'utf8' }).trim()
    assert.equal(porcelain, '', 'git status in bound worktree must remain completely clean after outline checkout')
  } finally {
    await mock.close()
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})

test('checkout, dry-run, apply roundtrip (preserving R chunks + notes + refreshing baseRevision), external import, library vs delete-removed, locked, and stale-base', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-outline-e2e-'))
  const outlinePath = path.join(tmpDir, 'deck.outline.md')

  const mock = await startMockTldaServer({
    'conditioning-deck': {
      mainFile: 'decks/conditioning.qmd',
      files: { 'decks/conditioning.qmd': SAMPLE_DECK_QMD },
    },
    'donor-deck': {
      mainFile: 'donor.qmd',
      files: { 'donor.qmd': DONOR_DECK_QMD },
    },
  })

  try {
    // 1. Checkout via `tlda deck-outline checkout` CLI subprocess
    const checkoutProc = await runNodeCliAsync([
      TLDA_CLI_PATH,
      'deck-outline',
      'checkout',
      'conditioning-deck',
      '--depth',
      '3',
      '--out',
      outlinePath,
      '--server',
      mock.baseUrl,
      '--token',
      'rw-test',
    ])
    assert.equal(checkoutProc.status, 0, `checkout failed: ${checkoutProc.stderr}`)
    assert.match(checkoutProc.stdout, /Checked out conditioning-deck\/decks\/conditioning\.qmd \(depth 3\)/)

    const initialRevision = mock.projects.get('conditioning-deck').revision
    const parsedInitial = parseMaterializedDeckOutline(fs.readFileSync(outlinePath, 'utf8'))
    assert.equal(parsedInitial.meta.baseRevision, initialRevision)
    assert.equal(parsedInitial.meta.file, 'decks/conditioning.qmd')
    assert.equal(parsedInitial.meta.depth, 3)

    // 2. Edit the materialized outline:
    //    - Rewrite a bullet on #slide-coins
    //    - Omit #slide-extra (should become {.library} by default!)
    //    - Import #slide-bayes (and its depth-3 beat) from donor-deck
    let edited = fs.readFileSync(outlinePath, 'utf8')
    assert.match(edited, /Fair coins land heads half the time\./)
    edited = edited.replace(
      'Fair coins land heads half the time.',
      'Fair coins land heads with probability 1/2.',
    )
    edited = edited.replace(
      /\n## Extra example \{#slide-extra\}[\s\S]*$/,
      '\n## Bayes rule intuition {#slide-bayes from=donor-deck}\n- Posterior odds equal prior odds times likelihood ratio. {#slide-bayes:1}\n',
    )
    fs.writeFileSync(outlinePath, edited, 'utf8')

    // 3. Dry-run via CLI subprocess: zero warnings from header comment, no server commit
    const dryProc = await runNodeCliAsync([
      TLDA_CLI_PATH,
      'deck-outline',
      'apply',
      outlinePath,
      '--dry-run',
      '--approval-id', '7',
      '--token',
      'rw-test',
    ])
    assert.equal(dryProc.status, 0, `dry-run failed: ${dryProc.stderr}`)
    assert.match(dryProc.stdout, /Dry-run OK/)
    assert.doesNotMatch(dryProc.stdout, /neither a heading nor a bullet/, 'header comment must be stripped cleanly')
    assert.equal(mock.projects.get('conditioning-deck').commits.length, 0)

    // 4. Apply for real via CLI subprocess
    const applyProc = await runNodeCliAsync([
      TLDA_CLI_PATH,
      'deck-outline',
      'apply',
      outlinePath,
      '--by',
      'agent-test',
      '--approval-id', '7',
      '--token',
      'rw-test',
    ])
    assert.equal(applyProc.status, 0, `apply failed: ${applyProc.stderr}`)
    assert.match(applyProc.stdout, /Applied outline to conditioning-deck\/decks\/conditioning\.qmd/)

    const projState = mock.projects.get('conditioning-deck')
    assert.equal(projState.commits.length, 1)
    assert.equal(projState.commits[0].editedBy, process.env.FLEET_ID || 'agent-test')
    const committedQmd = projState.files.get('decks/conditioning.qmd')

    // Untouched R chunk and speaker notes preserved verbatim!
    assert.match(committedQmd, /label: fig-coins/)
    assert.match(committedQmd, /plot\(1:10, \(1:10\) \/ 10\)/)
    assert.match(committedQmd, /Pause on the sample-space diagram before advancing\./)
    // Updated bullet applied:
    assert.match(committedQmd, /Fair coins land heads with probability 1\/2\./)
    // Donor slide imported with body:
    assert.match(committedQmd, /## Bayes rule intuition/)
    assert.match(committedQmd, /Posterior odds equal prior odds times likelihood ratio\./)
    // Omitted #slide-extra preserved under # Library {.library} by default:
    assert.match(committedQmd, /# Library \{[^\n]*\.library\}[\s\S]*## Extra example \{#slide-extra\}/)

    // Outline file on disk was refreshed with the new baseRevision!
    const refreshed = parseMaterializedDeckOutline(fs.readFileSync(outlinePath, 'utf8'))
    assert.equal(refreshed.meta.baseRevision, projState.revision)
    assert.notEqual(refreshed.meta.baseRevision, initialRevision)

    // 5. Locked slide protection: editing #slide-locked fails without --allow-locked, succeeds with --allow-locked
    const lockedAttempt = fs.readFileSync(outlinePath, 'utf8').replace(
      'Law of total probability holds on every partition.',
      'Mutating a locked theorem without permission.',
    )
    fs.writeFileSync(outlinePath, lockedAttempt, 'utf8')

    let errOut = ''
    const lockFailCode = await runDeckOutlineCli(['apply', outlinePath, '--token', 'rw-test'], {
      stdout: { write() {} },
      stderr: { write(s) { errOut += s } },
    })
    assert.equal(lockFailCode, 1)
    assert.match(errOut, /Locked slide "Locked theorem"/)
    assert.equal(projState.commits.length, 1, 'locked violation must not commit')

    const lockOverrideRes = await applyDeckOutline({
      outlineFile: outlinePath,
      allowLocked: true,
      token: 'rw-test',
    })
    assert.equal(lockOverrideRes.ok, true)
    assert.equal(lockOverrideRes.lockOverridden, true)
    assert.match(projState.files.get('decks/conditioning.qmd'), /Mutating a locked theorem without permission\./)

    // 6. --delete-removed deletes omitted slides completely instead of keeping {.library}
    const withoutBayesAndLibrary = fs
      .readFileSync(outlinePath, 'utf8')
      .replace(/\n## Bayes rule intuition[^\n]*\n(?:[ \t]*-[^\n]*\n)*/, '\n')
      .replace(/\n# Library[^\n]*\n[\s\S]*$/, '\n')
    fs.writeFileSync(outlinePath, withoutBayesAndLibrary, 'utf8')
    await applyDeckOutline({
      outlineFile: outlinePath,
      deleteRemoved: true,
      approvalId: 7,
      token: 'rw-test',
    })
    assert.doesNotMatch(projState.files.get('decks/conditioning.qmd'), /Bayes rule intuition/)
    assert.doesNotMatch(projState.files.get('decks/conditioning.qmd'), /Extra example/)

    // 7. Stale-base refusal (both pre-check mismatch and 409 POST race)
    const beforeConflictCommits = projState.commits.length
    const minorEdit = fs.readFileSync(outlinePath, 'utf8').replace(
      'Conditioning narrows the sample space.',
      'Conditioning restricts the sample space.',
    )
    fs.writeFileSync(outlinePath, minorEdit, 'utf8')

    // (a) Simulate concurrent commit race returning 409 stale-base on POST /source-room/files
    const raceRev = sha1Hex('concurrent-writer')
    projState.forceConflictOnCommit = raceRev
    await assert.rejects(
      () => applyDeckOutline({ outlineFile: outlinePath, token: 'rw-test' }),
      err => err.stale === true && err.currentRevision === raceRev && /stale-base/.test(err.message),
    )
    projState.forceConflictOnCommit = null
    assert.equal(projState.commits.length, beforeConflictCommits)

    // (b) Simulate live server advancing its revision ahead of outline's baseRevision
    projState.revision = sha1Hex('server-moved-ahead')
    const staleProc = await runNodeCliAsync([
      TLDA_CLI_PATH,
      'deck-outline',
      'apply',
      outlinePath,
      '--token',
      'rw-test',
    ])
    assert.equal(staleProc.status, 1)
    assert.match(staleProc.stderr, /stale-base/)
    assert.equal(projState.commits.length, beforeConflictCommits)
  } finally {
    await mock.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('moving a locked slide keeps its source and a subsequent edit is refused', async t => {
  const project = 'staged-deck'
  const file = 'deck.qmd'
  const receiver = await startMockTldaServer({ [project]: { mainFile: file, files: { [file]: SAMPLE_DECK_QMD } } })
  t.after(() => receiver.close())
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'locked-deck-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const out = path.join(dir, 'deck.outline.md')
  const args = ['--server', receiver.baseUrl, '--token', 'rw-test']
  const cli = (...words) => runNodeCliAsync([TLDA_CLI_PATH, 'deck-outline', ...words])
  const state = receiver.projects.get(project)
  const moved = await cli('move', project, '#slide-locked', 'before', '#slide-coins', ...args)
  assert.equal(moved.status, 0, moved.stderr)
  assert.equal(state.commits.length, 1)
  const committed = state.files.get(file)
  const block = SAMPLE_DECK_QMD.slice(SAMPLE_DECK_QMD.indexOf('## Locked theorem'), SAMPLE_DECK_QMD.indexOf('## Extra example'))
  const expected = SAMPLE_DECK_QMD.replace(block, '').replace('## Coin flips', block + '## Coin flips')
  assert.equal(committed, expected)

  const checkout = await cli('checkout', project, '--out', out, '--depth', '3', ...args)
  assert.equal(checkout.status, 0, checkout.stderr)
  const edited = fs.readFileSync(out, 'utf8').replace('Law of total probability', 'Changed theorem')
  assert.match(edited, /Changed theorem/)
  fs.writeFileSync(out, edited)
  const refused = await cli('apply', out, '--token', 'rw-test')
  assert.notEqual(refused.status, 0)
  assert.match(refused.stderr, /locked/i)
  assert.equal(state.commits.length, 1)
  assert.equal(state.files.get(file), expected)
})

test('parseDeckOutlineArgs reads move operands and flags', () => {
  const opts = parseDeckOutlineArgs(['move', 'my-deck', '"Two Calls"', 'after', '#ordinary', '--dry-run', '--by', 'agent'])
  assert.equal(opts.subcommand, 'move')
  assert.equal(opts.project, 'my-deck')
  assert.deepEqual(opts.operands, ['"Two Calls"', 'after', '#ordinary'])
  assert.equal(opts.dryRun, true)
  assert.equal(opts.by, 'agent')
  assert.throws(() => parseDeckOutlineArgs(['move', 'my-deck', '#a']), /requires <project> <what>/)
})

function runShell(command, cwd) {
  return new Promise(resolve => {
    execFile('/bin/sh', ['-c', command], { encoding: 'utf8', timeout: 20000, cwd }, (error, stdout, stderr) => {
      resolve({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: stdout || '', stderr: stderr || '' })
    })
  })
}

test('move runs the documented commands through a real shell: bare titles, quoted child selectors, a real write', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-outline-move-'))
  const mock = await startMockTldaServer({
    'conditioning-deck': {
      mainFile: 'decks/conditioning.qmd',
      files: { 'decks/conditioning.qmd': SAMPLE_DECK_QMD },
    },
  })
  const cli = `"${process.execPath}" "${TLDA_CLI_PATH}" deck-outline move conditioning-deck`
  const tail = `--server ${mock.baseUrl} --token rw-test`
  try {
    // A slide title the shell passes without its quotes.
    const dry = await runShell(`${cli} "Extra example" before "Coin flips" --dry-run ${tail}`, tmpDir)
    assert.equal(dry.status, 0, dry.stderr)
    assert.match(dry.stdout, /Dry-run OK[\s\S]*1 reordered[\s\S]*## Extra example\n\s*## Coin flips/)

    // A child selector, quoted whole as the docs say.
    const child = await runShell(`${cli} "Coin flips > bullet:last" onto "Extra example" --dry-run ${tail}`, tmpDir)
    assert.equal(child.status, 0, child.stderr)
    assert.match(child.stdout, /1 moved/)

    // An ambiguous selector names its candidates and fails.
    const ambiguous = await runShell(`${cli} "Coin flips > bullet" onto "Extra example" --dry-run ${tail}`, tmpDir)
    assert.notEqual(ambiguous.status, 0)
    assert.match(ambiguous.stderr, /matches 2 things[\s\S]*Fair coins[\s\S]*Conditioning narrows/)

    // A real write lands through the source room, keeping the R chunk and notes.
    const real = await runShell(`${cli} "Extra example" before "Coin flips" ${tail}`, tmpDir)
    assert.equal(real.status, 0, real.stderr)
    const source = mock.projects.get('conditioning-deck').files.get('decks/conditioning.qmd')
    assert.ok(source.indexOf('## Extra example') < source.indexOf('## Coin flips'))
    assert.match(source, /#\| label: fig-coins[\s\S]*Pause on the sample-space diagram/)
    assert.equal(fs.readdirSync(tmpDir).filter(f => f.endsWith('.outline.md')).length, 0)
  } finally {
    await mock.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('a checked-out outline carries its edit help, and the help is not read as outline', () => {
  const meta = { project: 'demo', file: 'deck.qmd', depth: 3, baseRevision: 'a'.repeat(40), server: 'https://tlda.example' }
  const outlineMarkdown = '# Part {#part}\n\n## Slide {#slide}\n- A beat {#slide:1}\n'
  const file = serializeMaterializedDeckOutline({ meta, outlineMarkdown })
  assert.ok(file.includes(OUTLINE_EDIT_HELP))
  assert.equal(parseMaterializedDeckOutline(file).outlineMarkdown, outlineMarkdown)
  const withoutHelp = file.replace(`${OUTLINE_EDIT_HELP}\n`, '')
  assert.equal(parseMaterializedDeckOutline(withoutHelp).outlineMarkdown, outlineMarkdown)
})
