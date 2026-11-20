#!/usr/bin/env node
/**
 * `tlda project add` puts a file into a project by putting it on the project's
 * branch — staged, declared additively, and submitted.
 *
 * Skip, 2026-09-02 02:28:21 EDT: *"do we not need an add when we want to like,
 * pull a new file from main into our tlda project?"*
 *
 * The additive write must preserve the existing roots and each file's format.
 * It must not unlink or reseed — the project's tlda branch and its history are what
 * `tlda project merge` maps back out — and it must stage an untracked file,
 * because the settle carries tracked changes only. An existing local selection
 * must retain its roots and include each added document. An explicit Quarto
 * relink carries the root declaration read before the operation as its base.
 * Relinking without roots preserves the formats of a mixed declaration.
 *
 * The express router from server/routes/projects.mjs is
 * mounted and listening, the project store is initialised the way a server
 * initialises it, the checkout is a real git repository with a real
 * `tlda/<project>` branch, a socket answers the daemon lifecycle protocol at
 * the path the CLI computes, recording submissions and local selections, and
 * the CLI is the real binary as a subprocess.
 * Calling the append helper directly would prove the append and nothing about
 * whether the command reaches it.
 *
 * Run: node bin/project-add-expands-roots-test.mjs
 */

import express from 'express'
import { execFileSync, spawn } from 'node:child_process'
import { createServer as createNetServer } from 'node:net'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { hostname, tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { daemonLifecycleSocketPath, daemonStateSuffix } from '../shared/daemon-socket-path.mjs'
import { installCliTestTeachingRuntime } from '../server/lib/test-support/cli-teaching-runtime.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLI = resolve(HERE, '../cli/tlda.mjs')
const ENV_NAME = 'add-proof'

// realpath, because `inferProjectName` compares `resolve('.')` in the CHILD —
// which is `process.cwd()`, already symlink-free — against the path in the
// binding file. On macOS `mkdtemp` hands back `/var/folders/…` and the child
// reports `/private/var/folders/…`, so a rig that writes the un-resolved path
// records the checkout as bound to a directory nothing matches, and every story
// reports `project add` as unable to infer the project.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-project-add-')))
const home = join(root, 'home')
const config = join(home, '.config', 'tlda')
const projectsDir = join(root, 'projects')
const authorRepo = join(root, 'author')
const projectName = 'a-throwaway-project'
mkdirSync(config, { recursive: true })
mkdirSync(projectsDir, { recursive: true })

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

// The author's repository, with the branch layout a linked checkout has: their
// own `main`, and the daemon-managed `tlda/<project>` they stand on.
mkdirSync(authorRepo, { recursive: true })
git(authorRepo, 'init', '-q', '-b', 'main')
git(authorRepo, 'config', 'user.email', 'test@local')
git(authorRepo, 'config', 'user.name', 'Test')
writeFileSync(join(authorRepo, 'main.tex'), '\\documentclass{article}\\begin{document}One\\end{document}\n')
git(authorRepo, 'add', 'main.tex')
git(authorRepo, 'commit', '-qm', 'Start the paper')
// A file that exists only on `main` — the "pull a new file from main" case.
writeFileSync(join(authorRepo, 'notes.md'), '# Notes\n')
git(authorRepo, 'add', 'notes.md')
git(authorRepo, 'commit', '-qm', 'Add notes on main')
git(authorRepo, 'branch', 'tlda/a-throwaway-project', 'HEAD~1')
git(authorRepo, 'checkout', '-q', 'tlda/a-throwaway-project')

const branchTipBefore = git(authorRepo, 'rev-parse', 'refs/heads/tlda/a-throwaway-project')
const branchLogBefore = git(authorRepo, 'log', '--format=%H %s', 'refs/heads/tlda/a-throwaway-project')

const { initProjectStore, closeProjectStore } = await import('../server/lib/project-store.mjs')
await initProjectStore(projectsDir)
const projectRoutes = (await import('../server/routes/projects.mjs')).default

// Every write the CLI makes to the record goes through the real router, and
// this counts them, because "it never writes the declaration" is checked
// against what the command actually did rather than against a reading of the
// source.
let documentRootPatches = 0
const relinkRequests = []
const app = express()
app.use(express.json({ limit: '10mb' }))
app.use((req, _res, next) => {
  if (req.method === 'PATCH' && /\/document-roots$/.test(req.path)) documentRootPatches++
  if (req.method === 'POST' && req.path === '/api/projects' && req.body?.relink) relinkRequests.push(req.body)
  next()
})
app.use('/api/projects', projectRoutes)
const server = await new Promise(res => {
  const s = app.listen(0, '127.0.0.1', () => res(s))
})
const serverUrl = `http://127.0.0.1:${server.address().port}`

const created = await fetch(`${serverUrl}/api/projects`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    name: projectName,
    title: 'A throwaway project',
    mainFile: 'main.tex',
    documentRoots: [{ path: 'main.tex', format: 'svg' }],
  }),
})
if (!created.ok) {
  // A rig that could not create the project would report every story below as a
  // defect in `project add`. Fail on the setup instead, saying what the server
  // said, so the two are never confused.
  console.error(`setup: could not create the project (${created.status}): ${await created.text()}`)
  process.exit(1)
}

// The daemon. It records every op it is asked for, which is how "it never
// unlinks" is checked against what the command actually did rather than
// against a reading of the source.
const daemonOps = []
const socketPath = daemonLifecycleSocketPath(config, ENV_NAME)
const daemon = createNetServer({ allowHalfOpen: true }, socket => {
  let raw = ''
  socket.setEncoding('utf8')
  socket.on('data', chunk => { raw += chunk })
  socket.on('end', () => {
    let request = {}
    try { request = JSON.parse(raw) } catch { /* recorded below as an unparseable op */ }
    daemonOps.push({ op: request.op || null, params: request.params || {} })
    if (request.op === 'project-source-link' && Array.isArray(request.params?.documentRoots)) {
      const file = join(config, `source-bindings${daemonStateSuffix(ENV_NAME)}.json`)
      const bindings = JSON.parse(readFileSync(file, 'utf8'))
      bindings[projectName].documentRoots = request.params.documentRoots
      writeFileSync(file, JSON.stringify(bindings))
    }
    socket.end(`${JSON.stringify({ ok: true, result: { ok: true, submission: { revision: 'a'.repeat(40), dropped: [] } } })}\n`)
  })
})
await new Promise(res => daemon.listen(socketPath, res))

// The environment has to be DECLARED, not merely named: `getActiveEnvName`
// resolves through `resolveStrictEnvironmentAuthority`, so an undeclared
// `TLDA_ENV` does not select an environment and the CLI computes the default
// suffix — which puts the binding file and the daemon socket at paths it never
// looks at, and the command reports the checkout as unlinked.
writeFileSync(join(config, 'server.yaml'), '')
writeFileSync(
  join(config, 'daemon.yaml'),
  `machineId: ${hostname().split('.')[0]}\nenvironments:\n  default: ${ENV_NAME}\n  values:\n    ${ENV_NAME}:\n      database: ${serverUrl}\n      store: ${serverUrl}\n      licenseKey: ""\n`,
)

installCliTestTeachingRuntime(config, ENV_NAME)

// The binding file `inferProjectName` reads, so the first story can run with no
// `--project` at all — which is how a person in their own checkout runs it.
writeFileSync(
  join(config, `source-bindings${daemonStateSuffix(ENV_NAME)}.json`),
  JSON.stringify({ [projectName]: { sourceDir: authorRepo, bindingId: 'binding-1', documentRoots: ['main.tex'] } }),
)

function runCli(argv, cwd = authorRepo) {
  return new Promise(res => {
    const child = spawn(process.execPath, [CLI, ...argv, '--server', serverUrl], {
      cwd,
      env: {
        ...process.env,
        HOME: home,
        TLDA_CONFIG_DIR: config,
        TLDA_ENV: ENV_NAME,
        TLDA_TOKEN: 'test-token',
      },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    child.on('close', status => res({ status, stdout, stderr }))
  })
}

async function roots() {
  const answer = await fetch(`${serverUrl}/api/projects/${projectName}`).then(r => r.json())
  return ((answer?.project || answer)?.documentRoots || []).map(r => `${r.path}:${r.format}`)
}

const tracked = () => git(authorRepo, 'ls-files').split('\n').filter(Boolean)

let failures = 0
function ok(name, cond, detail = '') {
  if (cond) { console.log(`  ok  ${name}`); return }
  failures++
  console.log(`  FAIL ${name}${detail ? `\n       ${detail}` : ''}`)
}

try {
  console.log('\na new file in the checkout joins the project by its branch')
  writeFileSync(join(authorRepo, 'appendix.tex'), '\\section{Appendix}\n')
  const added = await runCli(['project', 'add', 'appendix.tex'])
  ok('the CLI succeeds', added.status === 0, `exit ${added.status}\n${added.stdout}\n${added.stderr}`)
  ok('the untracked file was staged', tracked().includes('appendix.tex'), tracked().join(' '))
  ok('it said so', /staged appendix\.tex/.test(added.stdout), added.stdout)
  ok('it submitted through the daemon', /Submitted/.test(added.stdout), added.stdout)
  ok('nothing wrote the stored declaration', documentRootPatches === 0,
    `${documentRootPatches} patch(es) reached the record`)
  ok('the existing local selection includes the new document',
    JSON.stringify(daemonOps.at(-1)?.params.documentRoots) === JSON.stringify(['main.tex', 'appendix.tex']),
    JSON.stringify(daemonOps.map(o => o.params.documentRoots)))
  ok('the stored declaration preserves the original root and adds the document',
    (await roots()).join(', ') === 'main.tex:svg, appendix.tex:svg', (await roots()).join(', '))

  console.log('\nthe project keeps the branch and history it already had')
  ok('the tlda branch is at the same commit',
    git(authorRepo, 'rev-parse', 'refs/heads/tlda/a-throwaway-project') === branchTipBefore)
  ok('its history is unchanged, commit for commit',
    git(authorRepo, 'log', '--format=%H %s', 'refs/heads/tlda/a-throwaway-project') === branchLogBefore)
  ok('nothing was unlinked',
    !daemonOps.some(op => op.op === 'project-source-unlink'),
    JSON.stringify(daemonOps.map(o => o.op)))
  ok('the daemon was asked for the same checkout it already had',
    daemonOps.every(op => !op.params.sourceDir || op.params.sourceDir === authorRepo),
    JSON.stringify(daemonOps.map(o => o.params.sourceDir)))
  ok('no history seed was requested',
    daemonOps.every(op => op.params.seedRevision == null && op.params.seedBranch == null),
    JSON.stringify(daemonOps.map(o => ({ b: o.params.seedBranch, r: o.params.seedRevision }))))

  console.log('\nrunning it again adds nothing')
  const again = await runCli(['project', 'add', 'appendix.tex', '--project', projectName])
  ok('the second run succeeds', again.status === 0, `${again.stdout}\n${again.stderr}`)
  ok('it still wrote nothing to the record', documentRootPatches === 0,
    `${documentRootPatches} patch(es) reached the record`)
  ok('repeating the addition does not duplicate roots', (await roots()).join(', ') === 'main.tex:svg, appendix.tex:svg', (await roots()).join(', '))

  console.log('\n--from pulls a file that is only on another branch')
  const pulled = await runCli(['project', 'add', 'notes.md', '--from', 'main', '--project', projectName])
  ok('the CLI succeeds', pulled.status === 0, `exit ${pulled.status}\n${pulled.stdout}\n${pulled.stderr}`)
  ok('it says where it took the file from', /took notes\.md from main/.test(pulled.stdout), pulled.stdout)
  ok('the file is in the working tree and tracked', tracked().includes('notes.md'), tracked().join(' '))
  ok('the tlda branch still has not moved',
    git(authorRepo, 'rev-parse', 'refs/heads/tlda/a-throwaway-project') === branchTipBefore)
  ok('adding another document preserves the previous local selection',
    JSON.stringify(daemonOps.at(-1)?.params.documentRoots) === JSON.stringify(['main.tex', 'appendix.tex', 'notes.md']),
    JSON.stringify(daemonOps.at(-1)?.params.documentRoots))
  ok('the Markdown addition retains its own format', (await roots()).join(', ') === 'main.tex:svg, appendix.tex:svg, notes.md:markdown', (await roots()).join(', '))

  console.log('\nwhat it refuses')
  const patchesBeforeRefusals = documentRootPatches
  writeFileSync(join(authorRepo, 'figure.png'), 'not really a png')
  const notADocument = await runCli(['project', 'add', 'figure.png', '--project', projectName])
  ok('a non-document is refused', notADocument.status !== 0, notADocument.stdout)
  ok('it says why', /cannot be inferred/.test(notADocument.stderr), notADocument.stderr)
  ok('the refused file was not staged', !tracked().includes('figure.png'))

  const missing = await runCli(['project', 'add', 'nowhere.tex', '--project', projectName])
  ok('a file that is not here is refused', missing.status !== 0)
  ok('it names --from as the way to take it from another branch',
    /--from <branch>/.test(missing.stderr), missing.stderr)

  const clobber = await runCli(['project', 'add', 'notes.md', '--from', 'main', '--project', projectName])
  ok('--from over a file that is already here is refused', clobber.status !== 0)
  ok('it says it would overwrite', /would overwrite/.test(clobber.stderr), clobber.stderr)

  const outside = await runCli(['project', 'add', '../outside.tex', '--project', projectName])
  ok('a path outside the working copy is refused', outside.status !== 0)
  ok('it says why', /outside/.test(outside.stderr), outside.stderr)

  ok('no refusal wrote to the record', documentRootPatches === patchesBeforeRefusals,
    `${documentRootPatches} patches, expected ${patchesBeforeRefusals}`)
  ok('and none of them unlinked anything',
    !daemonOps.some(op => op.op === 'project-source-unlink'),
    JSON.stringify(daemonOps.map(o => o.op)))

  console.log('\na generic relink without --format replaces roots against its current base')
  const genericBefore = await fetch(`${serverUrl}/api/projects/${projectName}`).then(r => r.json())
  const genericRequestsBefore = relinkRequests.length
  const redeclare = await runCli(['project', 'link', projectName, 'appendix.tex', 'notes.md'])
  ok('the generic replacement succeeds', redeclare.status === 0, `${redeclare.stdout}\n${redeclare.stderr}`)
  ok('the CLI submitted the replacement', relinkRequests.length === genericRequestsBefore + 1)
  ok('the replacement carries the base it read', JSON.stringify(relinkRequests.at(-1)?.expectedDocumentRoots) === JSON.stringify(genericBefore.documentRoots), JSON.stringify(relinkRequests.at(-1)))
  ok('the old root is removed and the sibling format retained', (await roots()).join(', ') === 'appendix.tex:svg, notes.md:markdown', (await roots()).join(', '))
  ok('the generic replacement requests a rebuild', daemonOps.at(-1)?.params.forceRebuild === true)

  console.log('\nadding an already typed root does not require a recognized extension')
  const typedBase = await fetch(`${serverUrl}/api/projects/${projectName}`).then(r => r.json())
  const typedRoots = [...typedBase.documentRoots, { path: 'README', format: 'markdown' }, { path: 'note.custom', format: 'qmd' }]
  const typedSetup = await fetch(`${serverUrl}/api/projects`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: projectName, relink: true, documentRoots: typedRoots, expectedDocumentRoots: typedBase.documentRoots }),
  })
  ok('the typed-root setup is accepted', typedSetup.ok, await typedSetup.text())
  for (const path of ['README', 'note.custom']) {
    writeFileSync(join(authorRepo, path), '# Typed document\n')
    for (let attempt = 0; attempt < 2; attempt++) {
      const added = await runCli(['project', 'add', path, '--project', projectName])
      ok(`typed ${path} add ${attempt + 1} succeeds`, added.status === 0, `${added.stdout}\n${added.stderr}`)
      ok(`typed ${path} keeps the whole declaration`, JSON.stringify(await roots()) === JSON.stringify(typedRoots.map(root => `${root.path}:${root.format}`)), (await roots()).join(', '))
    }
    ok(`typed ${path} was staged and submitted`, tracked().includes(path) && daemonOps.at(-1)?.params.documentRoots.includes(path))
  }
  writeFileSync(join(authorRepo, 'UNTYPED'), '# Unknown new document\n')
  const unknown = await runCli(['project', 'add', 'UNTYPED', '--project', projectName])
  ok('a new no-extension root still refuses', unknown.status !== 0 && /cannot be inferred/.test(unknown.stderr), unknown.stderr)
  ok('the new unknown root was not staged', !tracked().includes('UNTYPED'))

  console.log('\nan explicit Quarto relink carries its current base before removing roots')
  writeFileSync(join(authorRepo, 'deck.qmd'), '# Deck\n')
  git(authorRepo, 'add', 'deck.qmd')
  const beforeRelink = await fetch(`${serverUrl}/api/projects/${projectName}`).then(r => r.json())
  const relinked = await runCli(['project', 'link', projectName, 'deck.qmd'])
  ok('the CLI relink succeeds', relinked.status === 0, `${relinked.stdout}\n${relinked.stderr}`)
  ok('the caller sends the base it read', JSON.stringify(relinkRequests.at(-1)?.expectedDocumentRoots) === JSON.stringify(beforeRelink.documentRoots), JSON.stringify(relinkRequests.at(-1)))
  ok('an intentional current-base replacement removes the old roots', (await roots()).join(', ') === 'deck.qmd:qmd', (await roots()).join(', '))

  console.log('\na no-argument relink preserves a Quarto deck and a filed Markdown note')
  const noteAdded = await runCli(['project', 'add', 'notes.md', '--project', projectName])
  ok('the Markdown note is added beside the deck', noteAdded.status === 0, `${noteAdded.stdout}\n${noteAdded.stderr}`)
  ok('the declaration has both original formats', (await roots()).join(', ') === 'deck.qmd:qmd, notes.md:markdown', (await roots()).join(', '))
  const mixedBefore = await fetch(`${serverUrl}/api/projects/${projectName}`).then(r => r.json())
  const requestsBefore = relinkRequests.length
  const relinkAgain = await runCli(['project', 'link', projectName])
  ok('the no-argument relink succeeds', relinkAgain.status === 0, `${relinkAgain.stdout}\n${relinkAgain.stderr}`)
  ok('the CLI actually submitted the relink', relinkRequests.length === requestsBefore + 1)
  ok('the relink sends the unchanged typed declaration', JSON.stringify(relinkRequests.at(-1)?.documentRoots) === JSON.stringify(mixedBefore.documentRoots), JSON.stringify(relinkRequests.at(-1)))
  ok('the relink sends its current base', JSON.stringify(relinkRequests.at(-1)?.expectedDocumentRoots) === JSON.stringify(mixedBefore.documentRoots), JSON.stringify(relinkRequests.at(-1)))
  ok('the stored Markdown note remains Markdown', (await roots()).join(', ') === 'deck.qmd:qmd, notes.md:markdown', (await roots()).join(', '))

  console.log('\nan explicit mixed replacement preserves existing types and infers the new note independently')
  writeFileSync(join(authorRepo, 'new.markdown'), '# Another note\n')
  const explicitBefore = await fetch(`${serverUrl}/api/projects/${projectName}`).then(r => r.json())
  const explicitRequestsBefore = relinkRequests.length
  const explicitMixed = await runCli(['project', 'link', projectName, 'deck.qmd', 'notes.md', 'new.markdown'])
  ok('the explicit mixed relink succeeds', explicitMixed.status === 0, `${explicitMixed.stdout}\n${explicitMixed.stderr}`)
  ok('the CLI submitted the explicit replacement', relinkRequests.length === explicitRequestsBefore + 1)
  ok('the replacement supplies its current base', JSON.stringify(relinkRequests.at(-1)?.expectedDocumentRoots) === JSON.stringify(explicitBefore.documentRoots), JSON.stringify(relinkRequests.at(-1)))
  ok('the request formats both notes as Markdown', JSON.stringify(relinkRequests.at(-1)?.documentRoots) === JSON.stringify([
    { path: 'deck.qmd', format: 'qmd' },
    { path: 'notes.md', format: 'markdown' },
    { path: 'new.markdown', format: 'markdown' },
  ]), JSON.stringify(relinkRequests.at(-1)))
  ok('the stored mixed replacement keeps both note formats', (await roots()).join(', ') === 'deck.qmd:qmd, notes.md:markdown, new.markdown:markdown', (await roots()).join(', '))

  console.log('\nexplicit primary format survives without stamping sibling notes')
  writeFileSync(join(authorRepo, 'authored.md'), '# Authored\n')
  const override = await runCli(['project', 'link', projectName, 'notes.md', 'authored.md', '--main', 'authored.md', '--format', 'qmd'])
  ok('explicit Markdown-as-Quarto relink succeeds', override.status === 0, `${override.stdout}\n${override.stderr}`)
  ok('the chosen second root is Quarto and its sibling stays Markdown', (await roots()).join(', ') === 'notes.md:markdown, authored.md:qmd', (await roots()).join(', '))
  const noArgsOverride = await runCli(['project', 'link', projectName, '--format', 'markdown'])
  ok('no-argument explicit format succeeds', noArgsOverride.status === 0, `${noArgsOverride.stdout}\n${noArgsOverride.stderr}`)
  ok('the no-argument relink targets the stored primary, not the first root', relinkRequests.at(-1)?.mainFile === 'authored.md', JSON.stringify(relinkRequests.at(-1)))
  ok('the stored primary gets the new explicit format', (await roots()).join(', ') === 'notes.md:markdown, authored.md:markdown', (await roots()).join(', '))
  const mainOverride = await runCli(['project', 'link', projectName, '--main', 'notes.md', '--format', 'qmd'])
  ok('no-argument --main override succeeds', mainOverride.status === 0, `${mainOverride.stdout}\n${mainOverride.stderr}`)
  ok('only the overridden primary changes', (await roots()).join(', ') === 'notes.md:qmd, authored.md:markdown', (await roots()).join(', '))

  writeFileSync(join(authorRepo, 'deck.html'), '<!doctype html><html><head><title>Deck</title></head><body><h1>Deck</h1></body></html>')
  const slides = await runCli(['project', 'link', projectName, 'deck.html', 'new.markdown', '--format', 'slides'])
  ok('explicit HTML-as-slides relink succeeds', slides.status === 0, `${slides.stdout}\n${slides.stderr}`)
  ok('only the HTML primary becomes slides', (await roots()).join(', ') === 'deck.html:slides, new.markdown:markdown', (await roots()).join(', '))
  const svg = await runCli(['project', 'link', projectName, 'main.tex', 'new.markdown', '--format', 'svg'])
  ok('explicit format also reaches the generic relink branch', svg.status === 0, `${svg.stdout}\n${svg.stderr}`)
  ok('the generic relink preserves the sibling type', (await roots()).join(', ') === 'main.tex:svg, new.markdown:markdown', (await roots()).join(', '))
  ok('the generic format relink still requests the existing-project rebuild', daemonOps.at(-1)?.params.forceRebuild === true)

  console.log('\na no-argument generic relink preserves an explicitly empty declaration')
  const beforeEmpty = await fetch(`${serverUrl}/api/projects/${projectName}`).then(r => r.json())
  const emptySetup = await fetch(`${serverUrl}/api/projects`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: projectName, relink: true, mainFile: 'main.tex', documentRoots: [], expectedDocumentRoots: beforeEmpty.documentRoots }),
  })
  ok('the empty declaration is accepted', emptySetup.ok, await emptySetup.text())
  const emptyRelink = await runCli(['project', 'link', projectName])
  ok('the no-argument generic relink succeeds', emptyRelink.status === 0, `${emptyRelink.stdout}\n${emptyRelink.stderr}`)
  ok('it leaves the stored declaration empty', (await roots()).length === 0, (await roots()).join(', '))
  ok('its request and base are both empty', JSON.stringify(relinkRequests.at(-1)?.documentRoots) === '[]' && JSON.stringify(relinkRequests.at(-1)?.expectedDocumentRoots) === '[]', JSON.stringify(relinkRequests.at(-1)))
} finally {
  await new Promise(res => server.close(res))
  await new Promise(res => daemon.close(res))
  await closeProjectStore().catch(() => {})
  rmSync(root, { recursive: true, force: true })
}

console.log(failures ? `\n${failures} check(s) failed` : '\nPASS project add puts the file on the branch')
process.exit(failures ? 1 : 0)
