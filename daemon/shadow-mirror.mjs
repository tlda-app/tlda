import { execFile, spawn } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { promisify } from 'util'
import { walkTexDependencyClosure } from './disk-source-members.mjs'
import { markdownReferencedSeedPaths, scanMarkdownDependencyClosure } from '../shared/markdown-deps.mjs'
import { isQuartoRenderOutput, isSourceFilePath } from '../shared/source-manifest.mjs'

const execFileP = promisify(execFile)

// The ref mirrorShadowRef maintains in the working copy: the tip of this
// project's mirrored version history.
const SHADOW_HEAD_REF = 'refs/tlda/shadow/HEAD'

async function gitRetryOnLock(fn, retries = 3, delayMs = 500) {
  for (let i = 0; i < retries; i++) {
    try {
      return await fn()
    } catch (e) {
      if (i < retries - 1 && /index\.lock|Unable to create.*lock|cannot lock ref|unable to update local ref/i.test(e.message || '')) {
        await new Promise(resolve => setTimeout(resolve, delayMs))
        continue
      }
      throw e
    }
  }
}

export function createShadowMirror({ getSourceDir, log, beforePreserveUpdateRef = null }) {
  async function containsCommits({ sourceDir, hashes }) {
    const requested = [...new Set((hashes || []).map(String).filter(hash => /^[0-9a-f]{40}$/i.test(hash)))]
    if (requested.length !== (hashes || []).length) throw new Error('server history contained an invalid commit id')
    const { stdout } = await execFileP('git', ['rev-list', '--all'], { cwd: sourceDir, timeout: 120000, maxBuffer: 64 * 1024 * 1024 })
    const available = new Set(stdout.split('\n').filter(Boolean))
    return { ok: requested.every(hash => available.has(hash)), missing: requested.filter(hash => !available.has(hash)) }
  }

  /**
   * The ancestry-scoped half of the relink containment question.
   *
   * `containsCommits` asks whether the objects EXIST anywhere in the repo --
   * a fetch alone satisfies it. But the relink short-circuit built on it
   * promises CONTINUITY: the first settle must descend from the server head,
   * or every push dies as WrongHead and the combine dies refusing unrelated
   * histories. Objects present but unreachable from the link head satisfy the
   * letter and break the promise -- measured on testing 2026-09-24, a full
   * day of dead auto-settles behind it. This asks the question the promise
   * needs: every server version an ancestor of the revision being linked.
   */
  async function containsCommitsInHistory({ sourceDir, ref, hashes }) {
    const requested = [...new Set((hashes || []).map(String).filter(hash => /^[0-9a-f]{40}$/i.test(hash)))]
    if (requested.length !== (hashes || []).length) throw new Error('server history contained an invalid commit id')
    const { stdout } = await execFileP('git', ['rev-list', ref], { cwd: sourceDir, timeout: 120000, maxBuffer: 64 * 1024 * 1024 })
    const available = new Set(stdout.split('\n').filter(Boolean))
    return { ok: requested.every(hash => available.has(hash)), missing: requested.filter(hash => !available.has(hash)) }
  }

  // The commit a ref names right now, so an audit can be held to the commit
  // it checked rather than to a name that may move.
  async function resolveCommit({ sourceDir, ref }) {
    const { stdout } = await execFileP('git', ['rev-parse', '--verify', `${ref}^{commit}`], { cwd: sourceDir, timeout: 5000 })
    return stdout.trim()
  }

  async function mirrorShadowRef({ project, hash, bundleBase64, sourceScope, sourceRevision, acceptSeq, refusedRevision = null }) {
    if (!project) throw new Error('missing project')
    if (!/^[0-9a-f]{40}$/i.test(String(hash || ''))) throw new Error(`invalid shadow hash: ${hash}`)
    if (!bundleBase64) throw new Error('missing shadow bundle')

    const sourceDir = getSourceDir(project)
    if (!sourceDir) throw new Error(`project ${project} is not watched on this daemon`)

    try {
      await execFileP('git', ['rev-parse', '--git-dir'], { cwd: sourceDir, timeout: 5000 })
    } catch {
      throw new Error(`sourceDir is not a git repo: ${sourceDir}`)
    }

    const hash7 = hash.slice(0, 7)
    const bundlePath = path.join(os.tmpdir(), `tlda-shadow-${project}-${hash7}-${Date.now()}.bundle`)
    try {
      fs.writeFileSync(bundlePath, Buffer.from(bundleBase64, 'base64'))
      await execFileP('git', ['bundle', 'verify', bundlePath], { cwd: sourceDir, timeout: 10000 })
      await gitRetryOnLock(() => execFileP('git', ['fetch', bundlePath, `+${hash}:refs/tags/shadow/${hash7}`], { cwd: sourceDir, timeout: 30000 }))
      await execFileP('git', ['cat-file', '-e', `${hash}^{commit}`], { cwd: sourceDir, timeout: 5000 })
      const preservation = await preserveAuthorCommit({ sourceDir, project, hash, sourceScope, log, beforeUpdateRef: beforePreserveUpdateRef })
      await gitRetryOnLock(() => execFileP('git', ['update-ref', 'refs/tlda/shadow/HEAD', hash], { cwd: sourceDir, timeout: 5000 }))
      // A push the server refused is carried in the same bundle, and it gets a
      // ref here for one reason: so the person who made it can see it. Without
      // one it is an unreachable commit — not lost, but invisible to them and
      // one `git gc` from actually being lost.
      //
      // It is deliberately NOT merged, applied, or offered as a choice. The
      // refusal stands; this is `git diff HEAD refs/tlda/refused/HEAD` existing
      // at all, instead of their work sitting in a rejection payload on a
      // server where the one person who can fix it cannot look at it.
      let refused = null
      if (refusedRevision && /^[0-9a-f]{40}$/i.test(String(refusedRevision))) {
        try {
          // Fetched separately, because it is a SIBLING of the accepted commit
          // rather than an ancestor: the fetch above carries only what is
          // reachable from the head, so a refused push is in the bundle's
          // objects and reachable from nothing. Naming it in its own refspec is
          // what actually brings it across.
          await gitRetryOnLock(() => execFileP('git', ['fetch', bundlePath, `+${refusedRevision}:refs/tlda/refused/HEAD`], { cwd: sourceDir, timeout: 30000 }))
          refused = refusedRevision
        } catch (e) {
          // Never let this cost the mirror. The accepted revision reaching their
          // checkout is the thing that matters; a pointer to a refused one is
          // strictly extra, and failing the whole checkpoint over it would
          // trade the important half for the informative half.
          log.warn(`could not record refused ${project}@${String(refusedRevision).slice(0, 7)}: ${e.message}`)
        }
      }

      log.info(`mirrored ${project}@${hash7} into ${sourceDir}`)
      return { ok: true, project, hash, sourceRevision, acceptSeq, sourceDir, tag: `shadow/${hash7}`, preservation, refused }
    } finally {
      try {
        fs.rmSync(bundlePath, { force: true })
      } catch (e) {
        // Temporary bundle cleanup must not mask the mirror result.
        log.warn(`failed to remove temporary shadow bundle ${bundlePath}: ${e.message}`)
      }
    }
  }

  /**
   * The other direction. `mirrorShadowRef` writes the server's history into the
   * working copy on every build; this reads it back out, so a server that has
   * no history for a project can get it from the machine that does.
   *
   * That is what makes a project movable. A move re-links the paper to another
   * environment, and the new server starts with no history — but the working
   * copy has been accumulating it all along, under refs this daemon wrote. The
   * daemon pushes that history through the canonical authenticated Git HTTP
   * repository before it asks the server to promote the immutable ref.
   *
   * Returns `{ empty: true }` rather than throwing when the working copy holds
   * no shadow history: a paper that has never been built has none, and that is
   * an ordinary state, not a failure.
   */
  async function prepareHistorySeed({ project, sourceDir: explicitSourceDir = null, seedBranch = null, seedRevision = 'HEAD', documentRoots = [] }) {
    if (!project) throw new Error('missing project')
    // The caller may name the directory instead of letting us resolve it. A link
    // pushes this history BEFORE it writes the binding — so that a failed push
    // leaves nothing behind — and at that moment there is no binding to resolve.
    const sourceDir = explicitSourceDir || getSourceDir(project)
    if (!sourceDir) throw new Error(`project ${project} is not watched on this daemon`)

    let head
    try {
      const { stdout } = await execFileP('git', ['rev-parse', '--verify', SHADOW_HEAD_REF], { cwd: sourceDir, timeout: 5000 })
      head = stdout.trim()
    } catch {
      return prepareProjectHistorySeed({ project, sourceDir, seedBranch, seedRevision, documentRoots, log })
    }
    if (!/^[0-9a-f]{40}$/i.test(head)) return { ok: true, empty: true, project, sourceDir }
    return { ok: true, empty: false, project, sourceDir, head, repositoryDir: sourceDir, cleanup: async () => {} }
  }

  return { mirrorShadowRef, prepareHistorySeed, containsCommits, containsCommitsInHistory, resolveCommit }
}

// How many times to re-ask for a confirmation that never came. Each ask costs
// one `sendMsgWithReply` timeout, so this is a time budget expressed in asks
// rather than a count anyone tunes: four asks against the daemon's 15s reply
// timeout is a minute of waiting for a server that is behind.
export const HISTORY_ADOPTION_CONFIRM_ATTEMPTS = 4

/**
 * Put a project's history on the server and come back with it confirmed.
 *
 * **Only the confirmation is retried.** The seed is prepared once and pushed
 * once; if the answer does not arrive, this asks again for the SAME immutable
 * ref rather than rebuilding anything. Adopting a ref twice promotes the same
 * commit, so re-asking is safe — the bytes were already delivered and it was
 * only the answer that went missing.
 *
 * Failing the whole link instead is what this replaces, and it was expensive in
 * a way that made a slow server slower. `project link`'s CLI-side retry re-runs
 * the entire command, so every lost confirmation cost another
 * `prepareHistorySeed` — `git archive`, `tar -xf`, a filtered repository built
 * in a temp dir — and another `pushHistorySeed` to the server. Measured
 * 2026-08-27, against a server whose store queue was saturated: one `project
 * link` did six full seed-and-push cycles in eleven minutes and never
 * succeeded, and several such commands were running at once. The retry was
 * feeding the queue that was eating the confirmations.
 *
 * An ANSWER, including a negative one, is definitive and ends this immediately.
 * Only the absence of an answer is retried, because only the absence is the
 * thing re-asking can fix.
 */
export async function seedAndConfirmHistory({
  project,
  prepareSeed,
  pushSeed,
  confirmAdoption,
  attempts = HISTORY_ADOPTION_CONFIRM_ATTEMPTS,
  log = console,
}) {
  const history = await prepareSeed()
  try {
    if (history.empty) return { seeded: false, history }
    const pushed = await pushSeed(history)
    let unanswered = null
    for (let attempt = 1; attempt <= attempts; attempt++) {
      let adopted
      try {
        adopted = await confirmAdoption({ head: history.head, ref: pushed.ref }, { attempt, attempts })
      } catch (error) {
        unanswered = error
        log.warn?.(`${project}: history adoption unconfirmed (ask ${attempt}/${attempts}): ${error.message}; asking again for the ref already pushed`)
        continue
      }
      if (!adopted?.ok) throw new Error(`${project} was not linked: the server did not confirm its history`)
      // DO NOT GATE ON `adopted.versions`. It looks like the confirmation that
      // history landed and it is not one: the server fills it from
      // `listVersions`, which runs `git log -n <limit>` and then drops entries
      // whose message is exactly `init` AFTER that limit. `init` is an ordinary
      // first-commit message, so an ordinary repository adopts correctly and
      // reports 0. Measured 2026-08-27 on a disposable repo committed with
      // `-m init`: the server logged "adopted <head> — 0 version(s)" for a
      // history that had in fact landed.
      //
      // `adoptShadowHistoryRef` already makes the real check, by asking git for
      // HEAD in the shadow repo and throwing when the ref landed no commit —
      // and it takes care NOT to ask listVersions, for this exact reason. A
      // gate here would re-break what that avoided.
      return { seeded: true, adopted, history, pushed }
    }
    throw unanswered
  } finally {
    await history.cleanup?.()
  }
}

/**
 * The pushes a first link makes, in order. The filtered head first — adoption
 * promotes it into shadow history — then the unfiltered prime when the seed
 * carries one, so the first proposal negotiates against it. A seed without a
 * prime (existing shadow history, or a caller that settled its own revision)
 * pushes once, exactly as before.
 */
export function historySeedPushSpecs(history) {
  const specs = [{ repositoryDir: history.repositoryDir, revision: history.head }]
  if (history.prime) specs.push({ repositoryDir: history.prime.repositoryDir, revision: history.prime.revision })
  return specs
}

/**
 * Extract `seed`'s tree into `treeDir` by piping `git archive` into `tar -x`, so
 * no tar file is written. The tar was a second full copy of the tree on disk
 * (0.74 GB for one course) that existed only to be unpacked.
 */
// Ten minutes: a whole course tree is 0.74 GB, and a backup or build sharing the
// disk made the first 120 s bound too tight (measured 2026-10-20, the link of the
// QA deck failed at 120 s). Still a bound: a stuck pipe fails the link.
export function extractSeedTree({ sourceDir, seed, treeDir, timeout = 600000 }) {
  return new Promise((resolve, reject) => {
    const archive = spawn('git', ['archive', '--format=tar', seed], { cwd: sourceDir, stdio: ['ignore', 'pipe', 'pipe'] })
    // Give tar the native descriptor. Pumping the archive through this event
    // loop makes extraction stop whenever unrelated daemon work occupies it.
    const extract = spawn('tar', ['-x', '-C', treeDir], { stdio: [archive.stdout, 'ignore', 'pipe'] })
    // Tar owns its duplicate; the parent must not keep the read end alive.
    archive.stdout.destroy()
    let archiveErr = ''
    let extractErr = ''
    let settled = false
    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) { archive.kill(); extract.kill(); reject(error) } else resolve()
    }
    const timer = setTimeout(() => finish(new Error(`git archive | tar -x of ${seed.slice(0, 7)} timed out after ${timeout}ms`)), timeout)
    archive.stderr.on('data', chunk => { archiveErr += chunk })
    extract.stderr.on('data', chunk => { extractErr += chunk })
    archive.on('error', finish)
    extract.on('error', finish)
    let archiveDone = false
    let extractDone = false
    let archiveSignalled = false
    archive.on('close', (code, signal) => {
      // Killed by a signal (SIGPIPE) after tar stopped reading: tar's own exit
      // is the real error, so let its close report it instead of naming git.
      if (code === null && signal && !extractDone) { archiveSignalled = true; return }
      if (code !== 0) return finish(new Error(`git archive ${seed.slice(0, 7)} exited ${code ?? signal}: ${archiveErr.trim()}`))
      archiveDone = true
      if (extractDone) finish()
    })
    extract.on('close', code => {
      if (code !== 0) return finish(new Error(`tar -x into ${treeDir} exited ${code}: ${extractErr.trim()}`))
      extractDone = true
      if (archiveSignalled) return finish(new Error(`git archive ${seed.slice(0, 7)} was killed before tar finished: ${archiveErr.trim()}`))
      if (archiveDone) finish()
    })
  })
}

/**
 * Make the filtered repository stand on its own after it was cloned with
 * borrowed objects. `git-filter-repo` keeps what it wrote locally and leaves
 * the unchanged objects (most of the blobs) in the source clone, reached through
 * `objects/info/alternates`. Repack every reachable object into this
 * repository, drop the alternates, and check that nothing the head needs is missing. What is
 * pushed from here, and what survives once the source checkout is retired, then
 * carries every object it needs.
 */
export async function makeRepositoryStandalone(repositoryDir, head) {
  await execFileP('git', ['repack', '-a', '-d', '-q'], { cwd: repositoryDir, timeout: 300000 })
  await fs.promises.rm(path.join(repositoryDir, '.git', 'objects', 'info', 'alternates'), { force: true })
  // Walk everything the head needs; a missing object is an error here, not a
  // silent gap. (A whole-repository fsck would also trip over the dangling
  // refs/remotes/origin/HEAD that git-filter-repo leaves behind.)
  await execFileP('git', ['rev-list', '--objects', '--missing=error', head], { cwd: repositoryDir, timeout: 300000, maxBuffer: 256 * 1024 * 1024 })
}

export async function prepareProjectHistorySeed({ project, sourceDir, seedBranch = null, seedRevision = 'HEAD', documentRoots = [], log = console }) {
  const roots = [...new Set(documentRoots.map(value => String(value || '').replace(/\\/g, '/').replace(/^\/+/, '')).filter(Boolean))]
  if (!roots.length) return { ok: true, empty: true, project, sourceDir }

  const { stdout: seedOut } = await execFileP('git', ['rev-parse', '--verify', `${seedRevision}^{commit}`], { cwd: sourceDir, timeout: 5000 })
  const seed = seedOut.trim()
  const seedPaths = (await execFileP(
    'git', ['ls-tree', '-r', '--name-only', seed],
    { cwd: sourceDir, timeout: 30000, maxBuffer: 64 * 1024 * 1024 },
  )).stdout.split('\n').filter(Boolean)
  if (seedBranch) {
    const { stdout: branchOut } = await execFileP('git', ['rev-parse', '--verify', `${seedBranch}^{commit}`], { cwd: sourceDir, timeout: 5000 })
    const branch = branchOut.trim()
    try {
      await execFileP('git', ['merge-base', '--is-ancestor', seed, branch], { cwd: sourceDir, timeout: 5000 })
    } catch {
      throw new Error(`${project}: ${seedRevision} is not on branch ${seedBranch}`)
    }
  }
  const workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), `tlda-history-seed-${project}-`))
  const treeDir = path.join(workDir, 'tree')
  const filteredDir = path.join(workDir, 'filtered')
  try {
    await fs.promises.mkdir(treeDir)
    await extractSeedTree({ sourceDir, seed, treeDir })

    const members = new Set()
    const qmdRoots = roots.filter(file => /\.qmd$/i.test(file))
    // A PDF a chapter includes is a member by reference (the tex rule), not
    // junk: without these the everything-rule below drops every PDF figure.
    const qmdReferenced = qmdRoots.length ? markdownReferencedSeedPaths(qmdRoots, treeDir, seedPaths) : []
    const qmdFiles = qmdRoots.length
      ? seedPaths.filter(file =>
          isSourceFilePath(file, { format: 'qmd', mainFile: qmdRoots[0], referencedRoots: qmdReferenced })
          && !qmdRoots.some(root => isQuartoRenderOutput(file, root)))
        : []
    for (const root of roots) {
      // A QMD ROOT ABSENT FROM THE TREE MUST THROW, like every other format here.
      // This arm returned `missing: []` unconditionally, so a root that is not in the
      // settled tree sailed through and the seed filtered on a path that matches
      // nothing. Measured 2026-10-04: a 715-character run-on root (20 paths joined by
      // a shell that did not split them) reached `git-filter-repo --path` and produced
      // an EMPTY history, which then failed much later as `configured document root is
      // absent: index.qmd` — a true message about the wrong file, pointing at the one
      // root that was fine.
      //
      // The existence check matches the fallback arm below rather than inventing one.
      const closure = /\.qmd$/i.test(root)
        ? {
            files: qmdFiles,
            missing: fs.existsSync(path.join(treeDir, root)) ? [] : [{ path: root }],
          }
        : /\.tex$/i.test(root)
          ? await walkTexDependencyClosure(root, treeDir)
          : /\.(?:md|markdown)$/i.test(root)
            ? scanMarkdownDependencyClosure(root, treeDir)
            : { files: [root], missing: fs.existsSync(path.join(treeDir, root)) ? [] : [{ path: root }] }
      if (closure.missing.length) {
        throw new Error(`${project}: ${root} has missing dependencies at ${seed.slice(0, 7)}: ${closure.missing.map(item => item.path).join(', ')}`)
      }
      for (const file of closure.files) members.add(file)
    }

    // The extracted tree only served the dependency closure above. Free it
    // before the clone and the filter, so the two never share the disk with it
    // (0.74 GB for one course).
    await fs.promises.rm(treeDir, { recursive: true, force: true })
    // --shared borrows the source's objects instead of copying its whole pack
    // (814 MB for one course); makeRepositoryStandalone below takes the few the
    // filtered history needs back into this repository.
    await execFileP('git', ['clone', '--shared', '--no-checkout', '--', sourceDir, filteredDir], { timeout: 120000 })
    const refs = (await execFileP('git', ['for-each-ref', '--format=%(refname)'], { cwd: filteredDir, timeout: 10000 })).stdout.split('\n').filter(Boolean)
    for (const ref of refs) await execFileP('git', ['update-ref', '-d', ref], { cwd: filteredDir, timeout: 5000 })
    await execFileP('git', ['update-ref', 'refs/heads/main', seed], { cwd: filteredDir, timeout: 5000 })
    await execFileP('git', ['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: filteredDir, timeout: 5000 })
    const filterArgs = [...members].sort().flatMap(file => ['--path', file])
    await execFileP('git-filter-repo', [...filterArgs, '--force'], { cwd: filteredDir, timeout: 600000 })
    const { stdout: headOut } = await execFileP('git', ['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: filteredDir, timeout: 5000 })
    const head = headOut.trim()
    await execFileP('git', ['update-ref', SHADOW_HEAD_REF, head], { cwd: filteredDir, timeout: 5000 })
    await makeRepositoryStandalone(filteredDir, head)
    log.info(`prepared ${project}@${head.slice(0, 7)} project history from ${seed.slice(0, 7)} (${members.size} member(s))`)
    // The negotiation prime: the unfiltered tip this filtered history was cut
    // from, pushed from the source checkout under its own seed ref. The
    // filtered head rewrites its SHAs, so without this the server holds no
    // base the first proposal descends from and that push must carry full
    // ancestry inside its 10s budget — measured 336MB at 2381 commits. With
    // it the proposal negotiates the settled delta instead. Adoption still
    // takes the filtered head; the prime only deposits objects.
    return {
      ok: true, empty: false, project, sourceDir, head, seed, roots, members: [...members].sort(), repositoryDir: filteredDir,
      prime: { repositoryDir: sourceDir, revision: seed },
      cleanup: () => fs.promises.rm(workDir, { recursive: true, force: true }),
    }
  } catch (error) {
    await fs.promises.rm(workDir, { recursive: true, force: true })
    throw error
  }
}

async function preserveAuthorCommit({ sourceDir, project, hash, sourceScope, log, beforeUpdateRef = null }) {
  const hash7 = hash.slice(0, 7)
  const { stdout: headRefRaw } = await execFileP('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: sourceDir, timeout: 5000 })
  const headRef = headRefRaw.trim()
  if (!headRef) throw new Error(`cannot preserve ${project}@${hash7}: source repo is detached`)

  const { stdout: baseRaw } = await execFileP('git', ['rev-parse', 'HEAD'], { cwd: sourceDir, timeout: 5000 })
  const base = baseRaw.trim()
  const scopedPaths = normalizeSourceScope(sourceScope, project, hash7)

  const entries = []
  for (const rel of scopedPaths) {
    const baseEntry = await treeEntryOrNull(sourceDir, base, rel)
    const shadowEntry = await treeEntryOrNull(sourceDir, hash, rel)
    if (entriesMatch(baseEntry, shadowEntry)) continue

    if (!shadowEntry) {
      // The scope is HISTORICAL: readShadowSourceScope unions every path that has
      // ever appeared in ANY commit of the shadow repo, then we compare it against
      // ONE commit. So a file that legitimately left the paper's build scope — an
      // input no longer \input{}, a scratch file the author keeps — is in scope,
      // absent from this shadow tree, and still present in the checkout.
      //
      // Throwing there aborts the whole checkpoint, so every OTHER file in the
      // build loses its preservation commit too, permanently and on every build.
      // balancing-act was stuck on `.scratchinputs/scratch-template.tex` from
      // 2026-07-20: tracked in HEAD, unmodified since May, and absent from a
      // shadow tree that carries no `.scratchinputs` at all.
      //
      // Skipping is strictly safer than throwing and preserves the guard's actual
      // purpose. The guard exists so we never stage the deletion of a file that
      // exists locally — and skipping does not stage it. The path simply keeps
      // whatever HEAD already had, which is the author's own file. We only record
      // a deletion when the working copy agrees the file is gone.
      if (fs.existsSync(path.join(sourceDir, rel))) {
        log.info(`preserve ${project}@${hash7}: ${rel} is outside this build's shadow tree but present locally; leaving it untouched`)
        continue
      }
      entries.push({ path: rel, deleted: true })
      continue
    }

    const localEntry = await worktreeEntry(sourceDir, rel)
    if (!localEntry) throw new Error(`cannot preserve ${project}@${hash7}: local ${rel} is missing`)
    if (localEntry.blob !== shadowEntry.blob) {
      // The author edited during the build, so the working copy no longer matches
      // what was rendered. That is the normal state of a paper someone is actively
      // writing, and it used to abort the entire checkpoint — which is why
      // eiv-paper had NEVER mirrored and balancing-act-jose stopped on 2026-08-04.
      //
      // Skip ruled on this directly, 2026-08-11 19:41:53 EDT, asked in plain terms
      // whether the saved snapshot should record the version that was built or
      // skip the file: "The version that was built, please."
      //
      // Recording it cannot touch their edit. This function commits through a TEMP
      // index (GIT_INDEX_FILE) via read-tree/update-index/write-tree/commit-tree,
      // then a compare-and-swap `update-ref <ref> <new> <base>`. Nothing writes the
      // working tree, and the CAS fails rather than clobbers if the branch moved.
      // Their newer text stays on disk and reads as an uncommitted modification,
      // which is the truth: they changed it after the build.
      //
      // validateTargetIndex still refuses separately when the author has STAGED a
      // conflicting change — that guard is untouched and still tested.
      log.info(`preserve ${project}@${hash7}: ${rel} changed after the build; recording the built version and leaving the working copy alone`)
    }
    if (localEntry.mode !== shadowEntry.mode) {
      throw new Error(`cannot preserve ${project}@${hash7}: local ${rel} mode ${localEntry.mode} differs from shadow ${shadowEntry.mode}`)
    }
    entries.push({ path: rel, mode: shadowEntry.mode, blob: shadowEntry.blob, deleted: false })
  }
  if (entries.length === 0) return { committed: false, reason: 'already preserved', files: [] }

  const tmpIndex = path.join(os.tmpdir(), `tlda-preserve-${project}-${hash7}-${process.pid}-${Date.now()}.index`)
  const env = { ...process.env, GIT_INDEX_FILE: tmpIndex }
  try {
    await execFileP('git', ['read-tree', 'HEAD'], { cwd: sourceDir, env, timeout: 5000 })
    for (const entry of entries) {
      if (entry.deleted) {
        await execFileP('git', ['update-index', '--force-remove', '--', entry.path], { cwd: sourceDir, env, timeout: 5000 })
      } else {
        await execFileP('git', ['update-index', '--add', '--cacheinfo', `${entry.mode},${entry.blob},${entry.path}`], { cwd: sourceDir, env, timeout: 5000 })
      }
    }
    const { stdout: treeRaw } = await execFileP('git', ['write-tree'], { cwd: sourceDir, env, timeout: 5000 })
    const tree = treeRaw.trim()
    const { stdout: headTreeRaw } = await execFileP('git', ['rev-parse', 'HEAD^{tree}'], { cwd: sourceDir, timeout: 5000 })
    if (tree === headTreeRaw.trim()) return { committed: false, reason: 'already preserved', files: entries.map(e => e.path) }

    await validateTargetIndex(sourceDir, entries, { base, project, hash7 })
    const message = await preservationCommitMessage(sourceDir, hash)
    const commitEnv = {
      ...process.env,
      GIT_INDEX_FILE: tmpIndex,
      GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || 'tlda-preservation',
      GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || 'tlda-preservation@local',
      GIT_COMMITTER_NAME: 'tlda-preservation',
      GIT_COMMITTER_EMAIL: 'tlda-preservation@local',
    }
    const { stdout: commitRaw } = await execFileP('git', ['commit-tree', tree, '-p', base, '-m', message], { cwd: sourceDir, env: commitEnv, timeout: 10000 })
    const commit = commitRaw.trim()
    if (beforeUpdateRef) await beforeUpdateRef({ sourceDir, project, hash, base, commit })
    await gitRetryOnLock(() => execFileP('git', ['update-ref', headRef, commit, base], { cwd: sourceDir, timeout: 5000 }))
    await refreshRealIndex(sourceDir, entries, { commit, project, hash7 })
    log.info(`preserved ${project}@${hash7} as ${commit.slice(0, 7)} on ${headRef}`)
    return { committed: true, commit, ref: headRef, files: entries.map(e => e.path) }
  } finally {
    try {
      fs.rmSync(tmpIndex, { force: true })
    } catch (e) {
      // Cleanup-only: the temporary index is not reused, so preserve the mirror result.
      log.warn(`failed to remove temporary preserve index ${tmpIndex}: ${e.message}`)
    }
  }
}

async function validateTargetIndex(sourceDir, entries, { base, project, hash7 }) {
  for (const entry of entries) {
    const staged = await indexEntry(sourceDir, entry.path)
    const baseEntry = await treeEntryOrNull(sourceDir, base, entry.path)
    const stagedMatchesBase = entriesMatch(staged, baseEntry)
    if (entry.deleted) {
      if (staged && !stagedMatchesBase) {
        throw new Error(`cannot preserve ${project}@${hash7}: staged ${entry.path} differs from shadow deletion`)
      }
    } else if (staged && !stagedMatchesBase && !entriesMatch(staged, entry)) {
      throw new Error(`cannot preserve ${project}@${hash7}: staged ${entry.path} differs from shadow`)
    }
  }
}

async function refreshRealIndex(sourceDir, entries, { commit, project, hash7 }) {
  const { stdout: headNowRaw } = await execFileP('git', ['rev-parse', 'HEAD'], { cwd: sourceDir, timeout: 5000 })
  if (headNowRaw.trim() !== commit) {
    throw new Error(`cannot refresh preserve index for ${project}@${hash7}: branch advanced concurrently`)
  }
  await updateIndexInfo(sourceDir, entries)
}

async function indexEntry(cwd, rel) {
  const { stdout } = await execFileP('git', ['ls-files', '-s', '-z', '--', rel], { cwd, encoding: 'buffer', timeout: 5000 })
  const line = stdout.toString('utf8').replace(/\0$/, '')
  if (!line) return null
  const match = line.match(/^(\d+)\s+([0-9a-f]{40})\s+\d+\t/)
  if (!match) return null
  return { mode: match[1], blob: match[2] }
}

function normalizeSourceScope(sourceScope, project, hash7) {
  if (!Array.isArray(sourceScope) || sourceScope.length === 0) {
    throw new Error(`cannot preserve ${project}@${hash7}: missing source scope`)
  }
  const scoped = new Set()
  for (const raw of sourceScope) {
    if (typeof raw !== 'string') continue
    const parts = raw.split(/[\\/]+/).filter(Boolean)
    const rel = parts.join('/')
    if (!rel || parts.includes('..') || path.isAbsolute(raw) || /^[A-Za-z]:/.test(raw)) {
      throw new Error(`cannot preserve ${project}@${hash7}: invalid source scope path ${raw}`)
    }
    scoped.add(rel)
  }
  if (scoped.size === 0) throw new Error(`cannot preserve ${project}@${hash7}: empty source scope`)
  return [...scoped].sort()
}

async function treeEntry(cwd, hash, rel) {
  const { stdout } = await execFileP('git', ['ls-tree', '-z', hash, '--', rel], { cwd, encoding: 'buffer', timeout: 5000 })
  const line = stdout.toString('utf8').replace(/\0$/, '')
  const match = line.match(/^(\d+)\s+blob\s+([0-9a-f]{40})\t/)
  if (!match) throw new Error(`shadow commit does not contain ${rel}`)
  return { mode: match[1], blob: match[2] }
}

async function treeEntryOrNull(cwd, hash, rel) {
  try {
    return await treeEntry(cwd, hash, rel)
  } catch {
    return null
  }
}

async function worktreeEntry(cwd, rel) {
  const full = path.join(cwd, rel)
  let stat
  try {
    stat = fs.lstatSync(full)
  } catch (e) {
    if (e?.code === 'ENOENT') return null
    throw e
  }
  if (stat.isSymbolicLink()) {
    const link = fs.readlinkSync(full)
    const blob = await gitHashObject(cwd, Buffer.from(link))
    return { mode: '120000', blob }
  }
  if (!stat.isFile()) throw new Error(`not a regular source file: ${rel}`)
  const { stdout: blobRaw } = await execFileP('git', ['hash-object', full], { cwd, timeout: 5000 })
  return { mode: (stat.mode & 0o111) ? '100755' : '100644', blob: blobRaw.trim() }
}

async function gitHashObject(cwd, input) {
  const { stdout } = await execFileWithInput('git', ['hash-object', '--stdin'], { cwd, input, timeout: 5000 })
  return stdout.trim()
}

async function updateIndexInfo(cwd, entries) {
  const input = entries.map(entry => {
    if (entry.deleted) return `0 0000000000000000000000000000000000000000\t${entry.path}\n`
    return `${entry.mode} ${entry.blob}\t${entry.path}\n`
  }).join('')
  await gitRetryOnLock(() => execFileWithInput('git', ['update-index', '--index-info'], { cwd, input, timeout: 10000 }))
}

function execFileWithInput(command, args, { cwd, input, timeout = 10000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] })
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      reject(new Error(`${command} ${args.join(' ')} timed out after ${timeout}ms`))
    }, timeout)
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (code === 0) resolve({ stdout, stderr })
      else {
        const err = new Error(`${command} ${args.join(' ')} failed${signal ? ` (${signal})` : ''}: ${stderr || stdout}`)
        err.code = code
        err.signal = signal
        err.stdout = stdout
        err.stderr = stderr
        reject(err)
      }
    })
    child.stdin.end(input)
  })
}

function entriesMatch(a, b) {
  if (!a && !b) return true
  if (!a || !b) return false
  return a.mode === b.mode && a.blob === b.blob
}

async function preservationCommitMessage(cwd, hash) {
  const { stdout } = await execFileP('git', ['log', '-1', '--format=%s', hash], { cwd, timeout: 5000 })
  const subject = stdout.trim()
  if (subject) return `Preserve tlda ${subject}`
  return `Preserve tlda build ${hash.slice(0, 7)}`
}
