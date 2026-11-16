// One disposable course render, outside the writing server's event loop.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import lockfile from 'proper-lockfile'
import { createSourceGitStore } from './source-git-store.mjs'
import { frozenClassroomSource } from './classroom-handout.mjs'
import { materializeBuildInstance } from './build-instance.mjs'
import { cacheFromInstanceAsync } from './build-executor-cache.mjs'
import { generateSharedCode, stageRootOutput, withProjectPreRenderDisabled } from './build-quarto-project.mjs'
import { compileQuartoRoot } from './build-quarto-root.mjs'
import { assertCleanHandoutArchive, assertCleanStudentPage, stripStudentArtifacts } from './student-companions.mjs'
import { classroomDeliveryPath, isHomeworkMaster, readClassroomDelivery } from './classroom-delivery.mjs'

const exec = promisify(execFile)

export async function deriveClassroomDelivery(request, { signal } = {}) {
  const { cacheRoot, project, sourceRevision, root, gitDir, buildId } = request
  const target = classroomDeliveryPath(request)
  if (!isHomeworkMaster(root) || !gitDir || !buildId) throw new Error('Classroom delivery needs the recorded homework master and its Git repository')
  await mkdir(cacheRoot, { recursive: true })
  // One derivation per host, across the watcher, server hook and publisher.
  // Lock waiting does no rendering and cannot hold a Preview delivery open.
  let release
  while (!release) {
    signal?.throwIfAborted()
    // Agent shells and the watcher can have different TMPDIR values. Use a
    // fixed host rendezvous, as pane-input-lock does, for this cross-process lock.
    try { release = await lockfile.lock('/tmp/tlda-classroom-derivation', { realpath: false, stale: 120000, update: 15000 }) }
    catch (error) {
      if (error.code !== 'ELOCKED') throw error
      await delay(1000, undefined, { signal })
    }
  }
  let instance, staging, stagedPage
  const timings = {}
  const timed = async (name, action) => {
    signal?.throwIfAborted()
    const start = Date.now(); const value = await action(); timings[name] = Date.now() - start
    signal?.throwIfAborted()
    return value
  }
  try {
    const cached = await readClassroomDelivery(request)
    if (cached) return cached
    const git = createSourceGitStore({ gitDir })
    const lifecycle = {
      gitRepository: async () => git,
      readRevision: async id => ({ id, files: await git.readManifest(id) }),
      readRevisionFiles: git.readRevisionFiles,
    }
    const { buildTree } = await frozenClassroomSource(project, sourceRevision, async () => lifecycle)
    const itemDir = dirname(target)
    const compiler = join(itemDir, 'compiler')
    await mkdir(itemDir, { recursive: true })
    staging = await mkdtemp(join(itemDir, '.staging-'))
    instance = await timed('materializeMs', () => materializeBuildInstance({ name: project, sourceRevision, buildTree,
      lifecycle, seedProject: existsSync(compiler) ? compiler : null, seedOutput: true, materializeLinks: true,
      temporaryRoot: staging }))
    // This delivery also retains Quarto's freeze state, as well as the existing
    // instance cache's knitr files and companion figures. One compiler state per item.
    const frozen = join(compiler, 'source', '_freeze')
    if (existsSync(frozen)) await cp(frozen, join(instance.source, '_freeze'), { recursive: true })
    await timed('sharedCodeMs', () => generateSharedCode(instance.source, project, console.log))
    const stem = basename(root, '.qmd')
    await timed('generatorMs', () => exec('python3', ['bin/build-handouts.py', '--only', stem], { cwd: instance.source, maxBuffer: 32 * 1024 * 1024 }))
    const handoutRoot = root.replace(/\.qmd$/i, '.handout.qmd')
    const rendered = await timed('renderMs', () => withProjectPreRenderDisabled(instance.source,
      () => compileQuartoRoot({ projectDir: instance.source, root: handoutRoot, name: project }), handoutRoot, root))
    const archivePath = join(dirname(root), 'handouts', `${stem}-handout.zip`)
    const archive = join(instance.source, archivePath)
    await timed('stripAndCheckMs', async () => {
      await stripStudentArtifacts(instance.source, [rendered.outputPath, archive], root)
      assertCleanStudentPage(await readFile(rendered.outputPath, 'utf8'), root)
      assertCleanHandoutArchive(await readFile(archive), archivePath)
    })
    stagedPage = stageRootOutput(instance.source, root, rendered.outputPath, console.log, buildId)
    // Keep the handout's own rendered figures with its compiler cache. A knitr
    // hit does not recreate figures, so seeding only *_cache is insufficient.
    await rm(instance.output, { recursive: true, force: true })
    await cp(stagedPage, instance.output, { recursive: true })
    const nextCompiler = join(staging, 'compiler')
    await cacheFromInstanceAsync(nextCompiler, instance.project, sourceRevision)
    if (existsSync(join(instance.source, '_freeze'))) {
      await cp(join(instance.source, '_freeze'), join(nextCompiler, 'source', '_freeze'), { recursive: true })
    }
    const checked = join(staging, 'checked')
    const output = join(checked, 'output')
    await mkdir(checked)
    await cp(stagedPage, output, { recursive: true })
    await mkdir(dirname(join(output, archivePath)), { recursive: true })
    await cp(archive, join(output, archivePath))
    const receipt = { project, sourceRevision, root, buildTree, buildId, timings, checkedAt: new Date().toISOString() }
    await writeFile(join(checked, 'checked.json'), JSON.stringify(receipt) + '\n')
    signal?.throwIfAborted()
    // Exactly two completed revisions and one warm compiler state per item.
    const revisions = []
    for (const entry of await readdir(itemDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[a-f0-9]{40}$/.test(entry.name)) continue
      const receipt = JSON.parse(await readFile(join(itemDir, entry.name, 'checked.json'), 'utf8'))
      revisions.push({ name: entry.name, at: receipt.checkedAt })
    }
    revisions.sort((a, b) => b.at.localeCompare(a.at))
    // Make room before committing the new entry, so an eviction failure does
    // not leave an apparently successful cache hit above the retention limit.
    for (const old of revisions.slice(1)) await rm(join(itemDir, old.name), { recursive: true, force: true })
    await rm(compiler, { recursive: true, force: true })
    await rename(nextCompiler, compiler)
    signal?.throwIfAborted()
    await rename(checked, target)
    return { ...receipt, output: join(target, 'output') }
  } finally {
    try {
      const paths = [stagedPage, staging].filter(Boolean)
      const outcomes = await Promise.allSettled(paths.map(path => rm(path, { recursive: true, force: true })))
      const failures = outcomes.flatMap((result, index) => result.status === 'rejected' ? [new Error(`Classroom cleanup failed for ${paths[index]}: ${result.reason.message}`)] : [])
      if (failures.length) throw new AggregateError(failures, failures.map(error => error.message).join('; '))
    } finally { await release() }
  }
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const controller = new AbortController()
  const stop = signal => {
    if (controller.signal.aborted) return
    controller.abort(new Error(`Classroom derivation stopped by ${signal}`))
    // The launcher creates this process group; Quarto and R belong to it.
    // Killing descendants rejects the active render, which reaches finally.
    try { process.kill(-process.pid, signal) } catch (error) { if (error.code !== 'ESRCH') console.error(error) }
  }
  process.on('SIGTERM', () => stop('SIGTERM'))
  process.on('SIGINT', () => stop('SIGINT'))
  try {
    let input = ''
    for await (const chunk of process.stdin) input += chunk
    console.log(JSON.stringify(await deriveClassroomDelivery(JSON.parse(input), { signal: controller.signal })))
  } catch (error) { console.error(error.stack || error); process.exitCode = 1 }
}
