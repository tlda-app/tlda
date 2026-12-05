/**
 * Shadow repo: a per-project git repository that tracks source file snapshots.
 *
 * After every successful build, the current source files are committed here.
 * The commit hash IS the version ref. Time-based lookups use `git log --before`.
 *
 * Storage: server/projects/{name}/shadow-repo/
 */

import { owningFormat } from '../../shared/document-formats.mjs'
import { defaultTexTarget, firstDeclaredRoot } from '../../shared/document-roots.mjs'
import { execFile, exec as execCb } from 'child_process'
import { promisify } from 'util'
const execFileAsync = promisify(execFile)
const _execAsyncRaw = promisify(execCb)
const execAsync = (cmd, opts = {}) => _execAsyncRaw(cmd, { maxBuffer: 50 * 1024 * 1024, ...opts })

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, copyFileSync, renameSync, cpSync, rmSync, symlinkSync, lstatSync, statSync } from 'fs'
import { mkdtemp, readdir as readdirAsync, rm as rmAsync, cp as cpAsync, lstat as lstatAsync, readlink as readlinkAsync, readFile as readFileAsync } from 'fs/promises'
import { join, relative, basename, dirname, resolve } from 'path'
import lockfile from 'proper-lockfile'

// The ref the daemon maintains in the working copy and bundles on a move: the
// tip of that project's mirrored version history.
const SHADOW_HEAD_REF = 'refs/tlda/shadow/HEAD'
import { fileURLToPath } from 'url'

const SCRIPTS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../scripts')

// Ensure TeX binaries are on PATH (launchd doesn't inherit shell PATH).
for (const texbin of ['/Library/TeX/texbin', '/usr/local/texlive/2024/bin/x86_64-linux', '/usr/local/texlive/2025/bin/x86_64-linux']) {
  try {
    if (!process.env.PATH?.includes(texbin) && statSync(texbin).isDirectory()) {
      process.env.PATH = `${texbin}:${process.env.PATH || '/usr/bin:/bin'}`
    }
  } catch {}
}

// Protected compare refs — exempt from pruning while a compare is active.
// Set by the MCP doc_compare handler, cleared when compare is dismissed.
const _compareRefs = new Map()
export function setCompareRef(projectName, hash7) {
  if (hash7) _compareRefs.set(projectName, hash7)
  else _compareRefs.delete(projectName)
}
import { tmpdir } from 'os'
import { createHash } from 'crypto'
import { projectDir, liveProjectDir, sourceDir, outputDir, readProject, sourceLifecycleStore } from './project-store.mjs'
import { markdownVersionTriggerProjection } from '../../shared/markdown-volatile.mjs'
import { parseBuildTreeTrailer } from '../../shared/build-tree-trailers.mjs'
import { isOsMetadataPath } from '../../shared/source-manifest.mjs'

const GITIGNORE_CONTENT = `# Build artifacts
*.aux
*.log
*.out
*.synctex.gz
*.fls
*.fdb_latexmk
*.toc
*.lof
*.lot
*.bbl
*.blg
*.bb
*.bcf
*.run.xml
*.nav
*.snm
*.vrb
*.dvi
*.pdf
`

/**
 * The shadow repo is DURABLE state and must never resolve to a build instance.
 *
 * `projectDir` is overridden to the instance while a build runs
 * (`bin/build-worker.mjs` → `setProjectPathOverride`), and
 * `materializeBuildInstance` creates only `source/`, `output/` and the private
 * caches — there is no `shadow-repo` in an instance. So during a build this
 * resolved to a path that did not exist, `ensureShadowRepo` made a fresh empty
 * one, `commitSnapshot` committed into that, and the instance was removed in a
 * `finally`. **Every version recorded by a build was thrown away**, silently:
 * a brand-new shadow plus a full scope is a perfectly successful commit, so
 * nothing logged a failure.
 *
 * Only the parent-side bootstrap (`maybeBootstrapShadowFromProjectRepo`) wrote
 * to the real one, which is why projects have a seed commit and then nothing.
 *
 * Measured on a probe project 2026-08-24: three revisions all `build=built`,
 * the revision carrying both roots, and the live shadow still holding exactly
 * one commit — the bootstrap — with no error anywhere.
 *
 * NOT the whole story, and do not let this be read as such: build instances
 * landed in `db5895711` on 2026-08-20, and the freeze being investigated starts
 * 2026-08-17. This explains 08-20 onward. The three days before it do not have
 * an explanation yet.
 */
export function shadowRepoDir(name) {
  return join(liveProjectDir(name), 'shadow-repo')
}

export async function createShadowBundleBase64(name, hash) {
  const repoDir = shadowRepoDir(name)
  if (!existsSync(join(repoDir, '.git'))) {
    throw new Error(`Shadow repo not found for ${name}`)
  }
  const safeHash = String(hash || '').trim()
  if (!/^[0-9a-f]{40}$/i.test(safeHash)) {
    throw new Error(`Invalid shadow hash for ${name}: ${hash}`)
  }
  await execAsync(`git cat-file -e "${safeHash}^{commit}"`, { cwd: repoDir, timeout: 5000 })
  const bundlePath = join(tmpdir(), `tlda-shadow-${name}-${safeHash.slice(0, 7)}-${Date.now()}.bundle`)
  try {
    await execAsync(`git bundle create "${bundlePath}" --all`, { cwd: repoDir, timeout: 30000 })
    return readFileSync(bundlePath).toString('base64')
  } finally {
    rmSync(bundlePath, { force: true })
  }
}

/**
 * Initialize a shadow repo by filtering an existing project repo down to
 * paper-scope paths only. The filter operation is the canonical way to bring
 * an extant project repo into tlda's world: take its full git history,
 * keep only paths that pdflatex actually opened (plus bibtex + svg
 * augmentation per writeRelevantFiles), drop everything else.
 *
 * Existing dirty shadows are reset by the same operation: caller renames
 * the dirty shadow out of the way (e.g. shadow-repo-dirty), then calls this
 * to produce a clean shadow from the project's working-copy git.
 *
 * Requires `git-filter-repo` on PATH. paperScope is the list of paths
 * (relative to the project repo's root) to keep.
 *
 * Throws on failure. Returns the path of the new shadow repo.
 */
/**
 * Create a project's shadow repo if it does not exist. **This is the one place a
 * shadow comes into being.** The origin varies; the act does not.
 *
 *   no origin            a new repo — the project has no history to inherit
 *   { bundlePath }       another environment's shadow, moved as a git bundle
 *   { projectRepoPath, paperScope }
 *                        the project's own git history, filtered to paper scope
 *
 * A bundle and a repo are the same kind of thing to `git clone`, and "no origin"
 * is not a different path — it is this path with nothing to clone from. That
 * distinction is the whole point: an earlier version of this change deleted the
 * no-origin case as "the guesswork path", which measured as `bregman` recording
 * no versions at all, because a locally-linked project has no source repo on the
 * server and so has never had an origin to seed from.
 *
 * Every origin gets the same write guards, which the blank path alone used to
 * install — a cloned shadow came up with no commit-msg hook at all.
 */
export async function ensureShadowRepo(name, { gitDir = null, gitRef = null, projectRepoPath = null, paperScope = null } = {}) {
  const repoDir = shadowRepoDir(name)
  if (existsSync(join(repoDir, '.git'))) return repoDir
  if (!existsSync(repoDir)) mkdirSync(repoDir, { recursive: true })

  if (gitDir && gitRef) {
    if (!existsSync(gitDir)) throw new Error(`Git repository not found: ${gitDir}`)
    await execAsync('git init', { cwd: repoDir, timeout: 10000 })
    // Fetching directly into `refs/heads/main` is refused when this machine's
    // Git defaults a new repository's unborn HEAD to main: Git treats it as the
    // checked-out branch even before the first commit. Land the immutable seed
    // under a private ref first, then move main locally after the fetch ends.
    const seedRef = 'refs/tlda/adopted/HEAD'
    await execAsync(`git fetch "${gitDir}" "${gitRef}:${seedRef}"`, { cwd: repoDir, timeout: 120000 })
    await execAsync(`git update-ref refs/heads/main "${seedRef}"`, { cwd: repoDir, timeout: 5000 })
    await execAsync('git symbolic-ref HEAD refs/heads/main', { cwd: repoDir, timeout: 5000 })
    await execAsync('git reset --hard', { cwd: repoDir, timeout: 30000 })
  } else if (projectRepoPath) {
    if (!existsSync(join(projectRepoPath, '.git'))) {
      throw new Error(`Project repo has no .git: ${projectRepoPath}`)
    }
    if (!Array.isArray(paperScope) || paperScope.length === 0) {
      throw new Error('paperScope must be a non-empty list of paths')
    }
    await execAsync(`git clone --no-local "${projectRepoPath}" "${repoDir}"`, { timeout: 120000 })
    // git-filter-repo refuses to run on a non-fresh clone by default.
    const pathArgs = paperScope.map(p => `--path "${p.replace(/"/g, '\\"')}"`).join(' ')
    await execAsync(`git-filter-repo ${pathArgs} --force`, { cwd: repoDir, timeout: 600000 })
  } else {
    await execAsync('git init', { cwd: repoDir, timeout: 10000 })
  }

  await execAsync('git config user.email "tlda@local"', { cwd: repoDir, timeout: 5000 })
  await execAsync('git config user.name "tlda"', { cwd: repoDir, timeout: 5000 })
  // Nothing should keep fetching from the origin: a bundle is a temp file about
  // to be deleted, and the project repo is not upstream of the shadow.
  try {
    await execAsync('git remote remove origin', { cwd: repoDir, timeout: 5000 })
  } catch {
    // no origin to remove — git errors when the remote is absent, and absent is
    // the state we are trying to reach, so there is nothing to recover from.
  }

  writeShadowGuardFiles(repoDir, name)

  // A repo with no commit has no HEAD, and callers read HEAD. Only the
  // no-origin case needs this; a clone already has history. Two builders can
  // arrive together on a fresh cache: both add, one commits, the other's
  // commit lands on nothing — which is fine if and only if HEAD exists
  // afterwards, so the empty-commit failure is tolerated and verified
  // rather than thrown.
  const { stdout: head } = await execAsync('git rev-parse --verify HEAD 2>/dev/null || true', { cwd: repoDir, timeout: 5000 })
  if (!head.trim()) {
    await execAsync('git add .gitignore CLAUDE.md && (git commit -m "init" || true)', { cwd: repoDir, timeout: 10000 })
    const { stdout: headAfter } = await execAsync('git rev-parse --verify HEAD 2>/dev/null || true', { cwd: repoDir, timeout: 5000 })
    if (!headAfter.trim()) throw new Error(`Could not create the shadow initial commit in ${repoDir}`)
  }

  installShadowCommitGuard(repoDir)

  return repoDir
}

/**
 * Seed a project's shadow from an immutable history ref already pushed into
 * the project's canonical Git repository. The ref is already scoped to the
 * document graph, so this copies the history without filtering it again.
 */
export async function initShadowFromGitRef(name, gitDir, gitRef) {
  const repoDir = shadowRepoDir(name)
  if (existsSync(join(repoDir, '.git'))) {
    throw new Error(`Shadow repo already exists at ${repoDir} — rename or delete first`)
  }
  return await ensureShadowRepo(name, { gitDir, gitRef })
}

export async function initShadowFromProjectRepo(name, projectRepoPath, paperScope) {
  const repoDir = shadowRepoDir(name)
  if (existsSync(repoDir)) {
    throw new Error(`Shadow repo already exists at ${repoDir} — rename or delete first`)
  }
  return await ensureShadowRepo(name, { projectRepoPath, paperScope })
}

/**
 * Install the shadow repo's write guards: the ignore list, the DO-NOT-WRITE
 * marker, and the commit-msg hook that blocks direct agent commits.
 *
 * These used to be installed only by the blank `git init` path, so a shadow
 * created by cloning the project repo came up with no hook and no marker —
 * protection depended on which creation path happened to run. There is now one
 * creation path, and it installs them here.
 */
function writeShadowGuardFiles(repoDir, name) {
  writeFileSync(join(repoDir, '.gitignore'), GITIGNORE_CONTENT)

  const claudeMd = `# DO NOT WRITE HERE\n\nThis directory is a server-managed mirror of the paper's source files.\n\n**Do not commit changes here.** Write in your project directory instead\n(e.g. \`~/work/${name}/\`). Use the MCP \`push\`\ntool to send changes to the server.\n\nChanges committed directly here **do not trigger builds** and will be\n**overwritten by the next successful build**.\n\nOnly touch this repo if the build pipeline itself has broken badly and you\nare debugging the server infrastructure directly.\n`
  writeFileSync(join(repoDir, 'CLAUDE.md'), claudeMd)
}

/**
 * The commit-msg hook rejects any message that is not `Build at …`, so it must
 * go in AFTER the seed commit — installing it first makes it reject our own
 * `init`, which is how the first version of this refactor failed.
 */
function installShadowCommitGuard(repoDir) {
  const commitMsgHook = `#!/bin/sh\n# Block agent commits to shadow repo — only the server's commitSnapshot should write here.\nmsg=$(cat "$1")\nif ! echo "$msg" | grep -qE "^Build at "; then\n  echo "ERROR: Direct commits to this shadow repo are blocked." >&2\n  echo "Write your changes in your project source directory instead." >&2\n  echo "See CLAUDE.md in this repo for details." >&2\n  exit 1\nfi\n`
  writeFileSync(join(repoDir, '.git', 'hooks', 'commit-msg'), commitMsgHook, { mode: 0o755 })
  return repoDir
}

/**
 * Read the paper-scope set from output/relevant-files.json.
 * Returns paths relative to srcDir, or null if relevant-files.json doesn't
 * exist or yields no files inside srcDir (callers should treat as bootstrap).
 *
 * The set is whatever pdflatex actually opened during the build (via the
 * .fls recorder), augmented in writeRelevantFiles() with bibtex inputs
 * (.bib/.bst) and svg siblings of pdf figures. Build artifacts are
 * filtered here.
 */
const BUILD_ARTIFACT_RE = /\.(aux|log|toc|bbl|blg|bb|fls|fdb_latexmk|out|synctex\.gz|nav|snm|vrb|dvi|lof|lot|bcf|run\.xml)$/

export function isGeneratedSvgCompanionPdf(rel, root) {
  if (typeof rel !== 'string' || !rel.endsWith('.pdf')) return false
  return existsSync(join(root, rel.replace(/\.pdf$/, '.svg')))
}

export function readPaperScope(name) {
  return diagnosePaperScope(name).scope
}

/**
 * readPaperScope, plus WHY it came out empty.
 *
 * An empty scope means the build recorded no version at all. Every caller
 * before this got a bare `null`, indistinguishable from "nothing changed" —
 * so that failure had no surface anywhere. The reason string is what makes a
 * skipped snapshot reportable; see commitSnapshot and finalizeBuildVersion.
 */
export function diagnosePaperScope(name) {
  const relPath = join(outputDir(name), 'relevant-files.json')
  if (!existsSync(relPath)) {
    return { scope: null, reason: `the build declared no paper scope (${relPath} does not exist)` }
  }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(relPath, 'utf8'))
  } catch (e) {
    throw new Error(`paper scope is corrupt (${relPath}): ${e.message}`)
  }
  // Scope entries are project-relative — the same string here and on the
  // author's machine. We join against this server's mirror.
  const files = Array.isArray(parsed?.files) ? parsed.files : []
  const srcDir = sourceDir(name)
  const out = new Set()
  let absent = 0
  for (const rel of files) {
    if (typeof rel !== 'string' || !rel) continue
    if (BUILD_ARTIFACT_RE.test(rel)) continue
    if (isGeneratedSvgCompanionPdf(rel, srcDir)) continue
    if (!existsSync(join(srcDir, rel))) { absent++; continue }
    out.add(rel)
  }
  if (out.size === 0) {
    return {
      scope: null,
      reason: files.length === 0
        ? `the build declared an empty paper scope (${relPath} lists no files)`
        : `none of the ${files.length} declared paper file(s) exist under ${srcDir} (${absent} absent)`,
    }
  }
  return { scope: [...out].sort(), reason: null }
}

/**
 * Which files a revision versions. Git is asked, because git is the thing that
 * knows — a file is versioned here if it is versioned in the revision being
 * built, and nothing else decides.
 *
 * This replaced the "paper scope": the list a build wrote into
 * `relevant-files.json`, which was whatever pdflatex happened to OPEN during
 * that render. So a detail of how the render ran chose what history existed,
 * and anything the compiler did not open was silently never versioned. One
 * project's own root `.tex` was absent from all 736 of its recorded versions,
 * which made every one of them unopenable, and nothing anywhere reported it.
 *
 * No artifact filtering here either, for the same reason: git already knows
 * that `.synctex.gz` and `.bb` files are build output, because nobody added
 * them. A second opinion about that is a second thing to be wrong.
 */
async function versionedFiles(name, sourceRevision) {
  if (!sourceRevision) {
    return { scope: null, reason: 'no source revision was given to the snapshot, so git could not be asked what this build versions' }
  }
  const revision = await (await sourceLifecycleStore(name)).readRevision(sourceRevision)
  const files = revision?.manifest
  if (!Array.isArray(files) || files.length === 0) {
    return { scope: null, reason: `revision ${sourceRevision} carries no files in the source repository` }
  }
  return { scope: [...files].sort(), reason: null }
}

export async function readShadowSourceScope(name) {
  const out = new Set(readPaperScope(name) || [])
  const repoDir = shadowRepoDir(name)
  const srcDir = sourceDir(name)
  if (existsSync(join(repoDir, '.git'))) {
    const { stdout: commitsRaw } = await execAsync('git log --format=%H', { cwd: repoDir, timeout: 10000 })
    const commits = commitsRaw.split('\n').map(line => line.trim()).filter(Boolean)
    for (const commit of commits) {
      const { stdout: filesRaw } = await execAsync(`git ls-tree -rz --name-only "${commit}"`, { cwd: repoDir, timeout: 10000 })
      for (const rel of filesRaw.split('\0')) {
        if (!rel || rel === '.gitignore' || rel === 'CLAUDE.md') continue
        if (BUILD_ARTIFACT_RE.test(rel)) continue
        if (isGeneratedSvgCompanionPdf(rel, srcDir)) continue
        out.add(rel)
      }
    }
  }
  return out.size === 0 ? null : [...out].sort()
}

/**
 * Commit the revision's versioned files to the shadow repo.
 * Returns { hash, timestamp }.
 *
 * Which files: the ones git has in `sourceRevision`. See versionedFiles above
 * — nothing here selects a subset, and a build detail no longer decides what
 * history exists.
 *
 * Always returns an outcome, never null — the two ways to record nothing are
 * NOT the same event and callers must be able to tell them apart:
 *
 *   { status: 'committed', hash, timestamp }  a new version exists
 *   { status: 'unchanged' }                   correct: the source is identical
 *   { status: 'no-scope', reason }            a DEFECT: the build recorded no
 *                                             version, and the reason says why
 *
 * `no-scope` used to be a bare `null` that read exactly like `unchanged`, so a
 * build that versioned nothing was indistinguishable from one that had nothing
 * to version. That is how shadow commits froze for weeks after the 2026-06-14
 * persist-symlink migration without a single log line. Callers must report it.
 *
 * `forceEmpty` commits even when the tree is unchanged, with a message that
 * says the background drain completed. Only the end of a two-phase qmd
 * publication passes it: the visible unit's mid-queue commit already recorded
 * this source, and without the forced commit the end sentinel rewrite is a
 * same-hash no-op that strands the viewer on the intermediate state.
 */
/**
 * Stage the shadow tree, reporting what actually went wrong.
 *
 * `Command failed: git add -A` with empty stderr is what a timeout's SIGTERM
 * produces, and it is indistinguishable from a git error in the message — which
 * is how a 22.9 s staging operation read as a broken repository. A failure here
 * now says whether it was signalled, and carries git's own stderr when there is
 * any.
 */
async function stageEverything(repoDir) {
  try {
    await execAsync('git add -A', { cwd: repoDir })
  } catch (error) {
    const detail = error?.killed
      ? `terminated by ${error.signal || 'signal'} before it finished`
      : `exited ${error?.code ?? 'with no status'}`
    const stderr = String(error?.stderr || '').trim()
    throw new Error(
      `staging the version-history tree at ${repoDir} failed: git add -A ${detail}`
      + `${stderr ? `: ${stderr}` : ' and wrote nothing to stderr'}`,
    )
  }
}

const missing = error => {
  if (error?.code === 'ENOENT') return null
  throw error
}

// Same entry, as git would record it: a link with the same target, or a file
// with the same executable bit and the same bytes.
async function sameVersionedEntry(source, from, to) {
  const target = await lstatAsync(to).catch(missing)
  if (!target) return false
  if (source.isSymbolicLink()) return target.isSymbolicLink() && await readlinkAsync(from) === await readlinkAsync(to)
  if (!source.isFile() || !target.isFile() || source.size !== target.size) return false
  if (((source.mode ^ target.mode) & 0o111) !== 0) return false
  const [a, b] = await Promise.all([readFileAsync(from), readFileAsync(to)])
  return a.equals(b)
}

/**
 * Make `repoDir`'s tree (beside `.git` and `.gitignore`) hold exactly the
 * versioned files of `scope`, as `copyVersionedFiles` into an emptied tree
 * would, without rewriting files whose bytes are unchanged.
 *
 * Operating-system metadata (`._*`, `.DS_Store`) is never versioned, and a
 * file that vanishes between the listing and the copy (ENOENT) is skipped and
 * reported, not allowed to fail the whole build version at its last step.
 * Every stale path is removed before anything is written, so a link or file
 * left where the scope now needs a directory can never be written through.
 */
export async function syncVersionedFiles(scope, srcDir, repoDir) {
  const wanted = new Map()
  for (const rel of scope) if (!isOsMetadataPath(rel)) wanted.set(rel, null)
  // Directories the scope's files sit in. Kept as directories, never as links.
  const parents = new Set()
  for (const rel of wanted.keys()) {
    for (let at = rel.indexOf('/'); at !== -1; at = rel.indexOf('/', at + 1)) parents.add(rel.slice(0, at))
  }
  await Promise.all([...wanted.keys()].map(async rel => {
    wanted.set(rel, await lstatAsync(join(srcDir, rel)).catch(missing))
  }))
  const unchanged = new Set()
  async function prune(dir, prefix) {
    for (const entry of await readdirAsync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (!prefix && (entry.name === '.git' || entry.name === '.gitignore')) continue
      const path = join(dir, entry.name)
      if (entry.isDirectory() && parents.has(rel)) {
        await prune(path, rel)
        continue
      }
      const source = wanted.get(rel)
      if (source && await sameVersionedEntry(source, join(srcDir, rel), path)) {
        unchanged.add(rel)
        continue
      }
      await rmAsync(path, { recursive: true, force: true })
    }
  }
  await prune(repoDir, '')
  const skipped = []
  await Promise.all([...wanted].map(async ([rel, source]) => {
    if (unchanged.has(rel)) return
    if (!source) { skipped.push(rel); return }
    const to = join(repoDir, rel)
    mkdirSync(dirname(to), { recursive: true })
    try {
      await cpAsync(join(srcDir, rel), to, { recursive: true, verbatimSymlinks: true })
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      skipped.push(rel)
    }
  }))
  return { skipped: skipped.sort() }
}

export async function commitSnapshot(name, sourceRevision = null, { forceEmpty = false, snapshotSourceDir = null, expectedHistoryHead } = {}) {
  // The two halves are rooted DIFFERENTLY and that is deliberate, so nobody
  // "corrects" one to match the other:
  //
  //   repoDir  liveProjectDir  — the shadow is durable and outlives the build
  //   srcDir   projectDir      — the INSTANCE, which is the point: it holds the
  //                              bytes this build actually rendered from
  //
  // Snapshotting the live `source/` instead would race the publish swap and
  // could version content the build never saw.
  const repoDir = shadowRepoDir(name)
  const srcDir = snapshotSourceDir ?? sourceDir(name)

  if (!existsSync(srcDir)) {
    throw new Error(`Source directory not found: ${srcDir}`)
  }

  // One creation function, whatever the origin. Refusing to create one here was
  // measured on a real build and it is wrong: a locally-linked project has no
  // source git repo ON THE SERVER, so its shadow can only ever come from this
  // call. Refusing means such a project records no versions at all — and that is
  // every project Skip actually uses. His 177 `Build at …` versions exist
  // BECAUSE this path creates a shadow when there is nothing to seed from.
  await ensureShadowRepo(name)

  const { scope, reason } = await versionedFiles(name, sourceRevision)
  if (!scope) {
    return { status: 'no-scope', reason }
  }

  const project = await readProject(name)
  return withSnapshotLock(repoDir, async () => {
    if (expectedHistoryHead !== undefined) {
      const { stdout } = await execAsync('git rev-parse HEAD', { cwd: repoDir, timeout: 5000 })
      if (stdout.trim() !== expectedHistoryHead) {
        throw new Error(`History tip changed before recording ${name}: expected ${expectedHistoryHead}, found ${stdout.trim()}`)
      }
    }
    if (owningFormat(project) === 'markdown') {
      const { stdout } = await execAsync('git ls-tree -rz --name-only HEAD', { cwd: repoDir, timeout: 10000 })
      const previousFiles = stdout.split('\0').filter(rel => rel && rel !== '.gitignore' && rel !== 'CLAUDE.md')
      const mainFile = firstDeclaredRoot(project, 'markdown') || 'index.md'
      const previousProjection = await markdownVersionTriggerProjection({ root: repoDir, mainFile, files: previousFiles })
      const currentProjection = await markdownVersionTriggerProjection({ root: srcDir, mainFile, files: scope })
      if (
        previousProjection.length > 0 &&
        JSON.stringify(previousProjection) === JSON.stringify(currentProjection)
      ) {
        return { status: 'volatile-only' }
      }
    }

    // Make the shadow tree exactly the scope's bytes. Files whose bytes did not
    // change are left in place, so `git add -A` below reads their stat cache
    // instead of hashing every file again: deleting and re-copying the whole
    // tree on every build made each version re-hash the project.
    const { skipped } = await syncVersionedFiles(scope, srcDir, repoDir)
    if (skipped.length) {
      console.warn(`[shadow-repo] ${name}: ${skipped.length} file(s) vanished before they could be versioned and were skipped: ${skipped.slice(0, 5).join(', ')}${skipped.length > 5 ? ', …' : ''}`)
    }

    // Step 3: stage all changes (additions, modifications, deletions).
    //
    // NO TIME LIMIT ON THIS ONE, measured rather than assumed. The 10 000 ms it
    // carried killed a PROGRESSING `git add` on a real book: 445 files, 203 MB,
    // 22.9 s to completion. The failure arrived as `Command failed: git add -A`
    // with empty stderr, and the exact invocation reproduces that signature with
    // `killed: true, signal: SIGTERM` — a SIGTERM from the timeout, not a git
    // error. A larger fixed number is the same defect further out, since the cost
    // is proportional to the project.
    //
    // The caller's cancellation and serialization still bound this: the build
    // queue holds a stall watchdog and a time budget, so an actually wedged
    // `git add` is caught there rather than by a limit that cannot tell slow
    // from stuck. Its neighbours keep their limits — measured on the same tree,
    // `git status --porcelain` takes 202 ms of its 5 000 and the commit 789 ms,
    // so only this one was over budget.
    await stageEverything(repoDir)

    // Nothing changed? Don't make an empty commit — unless the caller is
    // closing a two-phase publication (see forceEmpty above), in which case
    // the empty commit is the record of the drain completing.
    const { stdout: status } = await execAsync('git status --porcelain', { cwd: repoDir, timeout: 5000 })
    const empty = !status.trim()
    if (empty && !forceEmpty) return { status: 'unchanged' }

    const timestamp = new Date().toISOString()
    const message = empty
      ? `Build at ${timestamp} (background drain complete)`
      : `Build at ${timestamp}`
    await execAsync(`git commit ${empty ? '--allow-empty ' : ''}-m "${message}"`, { cwd: repoDir, timeout: 15000 })

    const { stdout: hash } = await execAsync('git rev-parse HEAD', { cwd: repoDir, timeout: 5000 })
    return { status: 'committed', hash: hash.trim(), timestamp, ...(empty ? { empty: true } : {}) }
  })
}

/**
 * Serialize one shadow repo's clear-to-commit section across processes.
 *
 * WHY THIS EXISTS. Two builds of the same project can reach the snapshot
 * together — nothing serializes same-project builds, the executor forks a
 * worker per job, and a superseded build still snapshots before it learns
 * it lost. Two clear-and-copy loops on one worktree collide three ways,
 * measured 2026-09-29 when a three-commit burst killed the course build
 * four times: `cp` creates each destination non-atomically, so two copies
 * to one directory race `EEXIST mkdir` (the only directory-valued
 * destinations are materialized links-to-directories, which is why the
 * error always named `figs` or `chapters/data`); the clear's `rm` races
 * the other's copy into `ENOTEMPTY`; and a `git add` interleaved with the
 * other's clear commits a torn tree with no error at all. One writer at a
 * time removes all three.
 *
 * The lock is a directory under the shadow `.git`, so the clear preserves
 * it (it only removes non-`.git` entries) and git never stages it.
 * `stale` bounds a killed holder: a worker cancelled mid-snapshot leaves
 * its lock, the next waiter reclaims it, and the clear that opens every
 * holder's section discards whatever the dead one left behind. A holder
 * whose lock is stolen while it still runs throws rather than committing
 * a tree it no longer owns.
 */
async function withSnapshotLock(repoDir, fn) {
  let release = null
  let compromisedError = null
  try {
    release = await lockfile.lock(join(repoDir, '.git', 'snapshot'), {
      realpath: false,
      stale: 120000,
      update: 15000,
      retries: { retries: 80, minTimeout: 250, maxTimeout: 2000 },
      onCompromised: (err) => { compromisedError = err },
    })
  } catch (e) {
    throw new Error(`Could not acquire the shadow snapshot lock for ${repoDir}: ${e.message}`)
  }
  try {
    const result = await fn()
    if (compromisedError) throw compromisedError
    return result
  } finally {
    if (release) {
      try {
        await release()
      } catch {
        // The lock already went — stolen or removed under us. The stale
        // window reclaims it; failing a committed snapshot over lock
        // hygiene would be the worse outcome.
      }
    }
  }
}

/**
 * Return the current shadow HEAD version, or null if the shadow repo has no
 * committed version yet.
 */
export async function currentVersion(name) {
  const repoDir = shadowRepoDir(name)
  if (!existsSync(join(repoDir, '.git'))) return null

  try {
    const { stdout } = await execAsync(
      'git log --format="%H %at %s" -n 1',
      { cwd: repoDir, timeout: 10000 },
    )
    if (!stdout.trim()) return null

    const [hash, unixTime, ...msgParts] = stdout.trim().split(' ')
    return {
      hash,
      timestamp: parseInt(unixTime, 10) * 1000,
      message: msgParts.join(' '),
    }
  } catch {
    return null
  }
}

/**
 * Find the active version at a given time (latest commit before that time).
 * time can be ISO string, unix ms, or relative like "20 minutes ago".
 */
export async function versionAt(name, time) {
  const repoDir = shadowRepoDir(name)
  if (!existsSync(join(repoDir, '.git'))) return null

  // Normalize time
  let beforeArg
  if (typeof time === 'number') {
    beforeArg = new Date(time).toISOString()
  } else if (typeof time === 'string') {
    // Could be ISO string or relative like "20 minutes ago"
    beforeArg = time
  } else {
    throw new Error('time must be a number (unix ms) or string')
  }

  try {
    const { stdout } = await execAsync(
      `git log --format="%H %at %s" --before="${beforeArg}" -n 1`,
      { cwd: repoDir, timeout: 10000 },
    )
    if (!stdout.trim()) return null

    const [hash, unixTime, ...msgParts] = stdout.trim().split(' ')
    return {
      hash,
      timestamp: parseInt(unixTime, 10) * 1000,
      message: msgParts.join(' '),
    }
  } catch {
    return null
  }
}

/**
 * Get the oldest and newest build timestamps. Used to set the time-axis
 * range for the history scrubber without transferring the full version list.
 */
export async function getTimeBounds(name) {
  const repoDir = shadowRepoDir(name)
  if (!existsSync(join(repoDir, '.git'))) return null

  try {
    // Newest: most recent commit (default git log order)
    // Oldest: root commit — use rev-list with --max-parents=0 to find the
    // initial commit, since `git log --reverse -n 1` selects before reversing
    // and still returns the newest commit.
    const newestResult = await execAsync(
      `git log --format="%H %at" -n 1`,
      { cwd: repoDir, timeout: 10000 },
    )
    const rootHashResult = await execAsync(
      `git rev-list --max-parents=0 HEAD`,
      { cwd: repoDir, timeout: 10000 },
    )
    const rootHash = rootHashResult.stdout.trim().split('\n')[0]
    const oldestResult = rootHash
      ? await execAsync(`git log --format="%H %at" -n 1 "${rootHash}"`, { cwd: repoDir, timeout: 10000 })
      : newestResult

    const parseEntry = (stdout) => {
      const line = stdout.trim()
      if (!line) return null
      const [hash, unixTime] = line.split(' ')
      return { hash, timestamp: parseInt(unixTime, 10) * 1000 }
    }
    const newest = parseEntry(newestResult.stdout)
    const oldest = parseEntry(oldestResult.stdout)
    if (!newest || !oldest) return null
    return { newest, oldest }
  } catch {
    return null
  }
}

/**
 * Get the build immediately adjacent to a known hash.
 * dir='older' → the build just before this one in time.
 * dir='newer' → the build just after this one in time.
 * Returns null if already at the boundary.
 */
export async function adjacentVersion(name, hash, dir) {
  const repoDir = shadowRepoDir(name)
  if (!existsSync(join(repoDir, '.git'))) return null

  try {
    const { stdout: tsOut } = await execAsync(
      `git log --format="%at" -n 1 "${hash}"`,
      { cwd: repoDir, timeout: 10000 },
    )
    const ts = parseInt(tsOut.trim(), 10)
    if (isNaN(ts)) return null

    let result
    if (dir === 'older') {
      const before = new Date((ts - 1) * 1000).toISOString()
      result = await execAsync(
        `git log --format="%H %at" --before="${before}" -n 1`,
        { cwd: repoDir, timeout: 10000 },
      )
    } else {
      const after = new Date((ts + 1) * 1000).toISOString()
      result = await execAsync(
        `git log --format="%H %at" --after="${after}" --reverse -n 1`,
        { cwd: repoDir, timeout: 10000 },
      )
    }

    const line = result.stdout.trim()
    if (!line) return null
    const [adjHash, adjTs] = line.split(' ')
    return { hash: adjHash, timestamp: parseInt(adjTs, 10) * 1000 }
  } catch {
    return null
  }
}

/**
 * List recent commits. Returns [{hash, timestamp, message}].
 */
export async function listVersions(name, { limit = 20 } = {}) {
  const repoDir = shadowRepoDir(name)
  if (!existsSync(join(repoDir, '.git'))) return []

  try {
    const { stdout } = await execAsync(
      `git log --format="%H %at %s" -n ${limit}`,
      { cwd: repoDir, timeout: 10000 },
    )
    return stdout.trim().split('\n').filter(Boolean).map(line => {
      const [hash, unixTime, ...msgParts] = line.split(' ')
      return {
        hash,
        timestamp: parseInt(unixTime, 10) * 1000,
        message: msgParts.join(' '),
      }
    }).filter(v => v.message !== 'init')  // Skip the init commit
  } catch {
    return []
  }
}

/**
 * When one build happened, in epoch milliseconds. Null if the ref is unknown.
 *
 * The bridge needs the EARLIER endpoint's own time to bound its provenance
 * window, and that build is deliberately not in `listVersionRange`'s output.
 */
export async function versionTimestamp(name, ref) {
  const repoDir = shadowRepoDir(name)
  if (!existsSync(join(repoDir, '.git'))) return null
  if (!/^[0-9a-f]{7,40}$/i.test(ref)) return null
  try {
    const { stdout } = await execAsync(`git log -1 --format="%at" "${ref}"`, { cwd: repoDir, timeout: 5000 })
    const seconds = parseInt(stdout.trim(), 10)
    return Number.isFinite(seconds) ? seconds * 1000 : null
  } catch {
    return null
  }
}

/**
 * List the builds between two refs, oldest first, with the files each changed.
 *
 * This is the bridge's range question, and it is a different question from
 * `listVersions`: that one walks back from the tip by a count and deliberately
 * has no cursor, so it cannot answer "what happened between these two
 * versions" at all. Hence a second function rather than a wider first one.
 *
 * `from` is exclusive and `to` is inclusive -- the same convention as
 * `git log from..to` -- because `from` is a version the reader already has in
 * front of them in the left column. Its own changes are not part of what
 * happened between the two.
 *
 * Paths are project-relative, as the shadow repo stores them.
 */
export async function listVersionRange(name, from, to) {
  const repoDir = shadowRepoDir(name)
  if (!existsSync(join(repoDir, '.git'))) return []
  if (!/^[0-9a-f]{7,40}$/i.test(from) || !/^[0-9a-f]{7,40}$/i.test(to)) {
    throw new Error('from and to must be Git commit hashes')
  }

  // One call for the whole range, with the patch as well as the file list.
  // A build's PATCH is what says what it did, and the card is named for that;
  // a per-build `git diff` would be one invocation per build and a range over
  // a busy week is hundreds.
  //
  // Two separators, because the header and the body have to come apart
  // reliably: \x1e starts a commit, \x1f ends its header line. A commit
  // subject cannot contain either.
  //
  // `-U1` keeps one line of context. Zero context makes a pure insertion
  // indistinguishable from a replacement at the hunk boundary; more context
  // puts unchanged prose into the excerpt a person reads.
  // `-p` alone, NOT with `--name-only`. `--name-only` SUPPRESSES the patch --
  // measured on a real range: zero `diff --git` lines with it, eight without,
  // so every build summarised to "no textual change" while the history plainly
  // had changes in it. The file list comes out of the patch's own headers
  // instead, which is one source for both rather than two that can disagree.
  const { stdout } = await execAsync(
    `git log --reverse -p -U1 --format="%x1e%H %at %s%x1f" "${from}..${to}"`,
    { cwd: repoDir, timeout: 30000, maxBuffer: 64 * 1024 * 1024 },
  )

  return stdout.split('\x1e').filter(chunk => chunk.trim()).map(chunk => {
    const [header, body = ''] = chunk.split('\x1f')
    const [hash, unixTime, ...msgParts] = header.trim().split(' ')
    const diffAt = body.indexOf('diff --git')
    const patch = diffAt === -1 ? '' : body.slice(diffAt)
    // Files named by the patch itself. A commit that changed nothing textual
    // has no patch and therefore no files, which is the same answer the name
    // list gave and one fewer thing that can disagree with the change summary.
    const files = [...patch.matchAll(/^diff --git a\/.+ b\/(.+)$/gm)].map(match => match[1])
    return {
      hash,
      timestamp: parseInt(unixTime, 10) * 1000,
      message: msgParts.join(' '),
      files: [...new Set(files)],
      patch,
    }
  }).filter(v => v.message !== 'init')
}

/** True only when git reads this repository and finds `ref` as a commit. */
async function repoHasCommit(repoDir, ref) {
  try {
    await execAsync(`git -C "${repoDir}" cat-file -e "${ref}^{commit}"`, { timeout: 10000 })
    return true
  } catch {
    return false
  }
}

/**
 * Which repository holds a historical version of this project.
 *
 * **This is how far into the past the viewer can see.** Every historical
 * artifact -- the compare column's rendered pages, its measured page counts,
 * its SyncTeX lookup, and the deletion side of the latexdiff overlay -- is
 * extracted by `checkoutSource` below, so whichever repository that function
 * reads is the whole of the comparison's reach.
 *
 * The shadow repo is a record of builds, and a project's builds begin when it
 * was linked, not when its writing did. On `bregman-duality` the shadow
 * history reaches 2026-10-31 while the accepted source history reaches April,
 * so a manuscript revision from August was unreachable -- not because the
 * viewer lacked a way to draw the comparison, but because this lookup was
 * pointed at one of the two repositories.
 *
 * Asked in this order rather than assumed, so a ref the shadow repo holds is
 * still read from the shadow repo exactly as before: that tree is the bytes a
 * build actually rendered from, which an accepted revision's tree need not be.
 *
 * Throws naming both repositories and which answer each gave. A caller that
 * cannot find a version needs to know where it was looked for.
 */
export async function historicalRepoDir(name, ref) {
  const shadowDir = shadowRepoDir(name)
  const shadowPresent = existsSync(join(shadowDir, '.git'))
  if (shadowPresent && await repoHasCommit(shadowDir, ref)) return shadowDir

  let sourceGitDir
  try {
    sourceGitDir = (await (await sourceLifecycleStore(name)).gitRepository()).gitDir
  } catch (error) {
    throw new Error(
      `No version ${ref} for ${name}: the build history at ${shadowDir} ` +
      `${shadowPresent ? 'does not contain it' : 'does not exist'}, and its accepted ` +
      `source history could not be opened (${error.message})`,
    )
  }
  if (await repoHasCommit(sourceGitDir, ref)) return sourceGitDir

  throw new Error(
    `No version ${ref} for ${name}: not in the build history at ${shadowDir} ` +
    `(${shadowPresent ? 'read, ref absent' : 'absent'}), and not in the accepted ` +
    `source history at ${sourceGitDir}`,
  )
}

/**
 * Which file was this document's root at a historical version.
 *
 * **A document that was renamed becomes unreadable in its own history without
 * this.** The historical compile is handed the project's *current* `mainFile`,
 * so at any revision older than a rename that file does not exist, latexmk
 * reports `Could not find file 'main.tex'`, and the viewer shows `Shadow
 * unavailable` with an empty compare column -- while the manuscript sits in
 * the checked-out tree the whole time under its former name. Measured on
 * `bregman-duality`, whose `main.tex` was carried in from
 * `bregman-lower-bound.tex` on 30 October: every revision before that, back to
 * 9 April, rendered nothing.
 *
 * Asked, not guessed. The tree is already checked out, so the first question
 * is whether today's root is simply there -- true for every revision after the
 * rename, and no git call. Only when it is absent does this walk the rename
 * chain git itself reports for that path, and the name it picks still has to
 * exist in the tree before it is used.
 *
 * No similarity threshold, and deliberately so. Rename *detection* compares
 * contents and needs a cutoff: across this rename plus the edits that followed
 * it the two files are 35% similar, under git's 50% default, so a detector
 * would miss it and a lowered cutoff would be a number nobody can justify.
 * Asking which of the document's own former names is present asks a question
 * with one answer. Measured over all 2,256 revisions of `bregman-duality`:
 * 2,255 carry exactly one of the two names, none carries both, and the one
 * carrying neither is an empty tree with no document to render at all.
 */
export async function historicalMainFile(name, version, mainFile, srcDir) {
  if (existsSync(join(srcDir, mainFile))) return mainFile

  // The names this root has had, newest rename first. Walked from the accepted
  // head rather than from `version`, because `--follow` needs to start where
  // the path exists and at `version` it does not.
  const tried = [mainFile]
  let renames = []
  try {
    const git = await (await sourceLifecycleStore(name)).gitRepository()
    const head = await git.head(name)
    if (head) {
      const { stdout } = await execAsync(
        `git --git-dir "${git.gitDir}" log --follow --diff-filter=R --name-status --format=%x00 "${head}" -- "${mainFile}"`,
        { timeout: 15000 },
      )
      renames = stdout.split('\n')
        .map(line => line.split('\t'))
        .filter(parts => parts.length === 3 && /^R\d*$/.test(parts[0]))
        .map(parts => parts[1])
    }
  } catch (error) {
    throw new Error(
      `Cannot resolve the document root for ${name}@${version}: ${mainFile} is not in that revision, ` +
      `and its earlier names could not be read from the accepted source history (${error.message})`,
    )
  }

  for (const former of renames) {
    tried.push(former)
    if (existsSync(join(srcDir, former))) return former
  }

  throw Object.assign(new Error(
    `No document root in ${name}@${version}: tried ${tried.join(', ')}, and the extracted tree holds none of them. ` +
    `It carries ${readdirSync(srcDir).length} top-level entries.`,
  ), { code: 'HISTORICAL_DOCUMENT_ABSENT' })
}

/**
 * Get the source files at a given ref. Extracts via git archive into a temp dir.
 * Returns the temp dir path. Caller is responsible for cleanup.
 *
 * The ref may name a build in the shadow repo or a revision in the project's
 * accepted source history; see `historicalRepoDir`.
 */
export async function checkoutSource(name, ref) {
  const repoDir = await historicalRepoDir(name, ref)

  return extractHistoricalTree(name, repoDir, ref)
}

// Rendering may require a fuller tree than the version's own projection.
// Restore/revert continue to extract the selected revision itself.
export async function historicalRenderInput(name, ref) {
  if (!/^[a-f0-9]{7,40}$/i.test(ref)) throw new Error(`Invalid historical version: ${ref}`)
  const repoDir = await historicalRepoDir(name, ref)
  const { stdout } = await execFileAsync('git', ['show', '-s', '--format=%H%n%at%n%B', ref], { cwd: repoDir })
  const newline = stdout.indexOf('\n')
  const revision = stdout.slice(0, newline)
  const dateEnd = stdout.indexOf('\n', newline + 1)
  const timestamp = Number(stdout.slice(newline + 1, dateEnd)) * 1000
  let named = parseBuildTreeTrailer(stdout.slice(dateEnd + 1))
  let sourceRevision = revision
  let producerAcceptSeq
  if (!named && repoDir === shadowRepoDir(name)) {
    const lifecycle = await sourceLifecycleStore(name)
    const rows = lifecycle.listRevisionLifecycles(name).filter(row =>
      row.version?.state === 'versioned' && row.version.result?.shadowVersion === revision)
    if (rows.length) {
      // recordVersion's commit path records buildReadyAt and forceEmpty. Its
      // reuse path records a disposition as well. A reused stamp cannot
      // attribute the original history entry to the later accepted revision.
      const origins = rows.filter(({ version: { result } }) => result.disposition === 'committed' ||
        (result.disposition == null && Number.isFinite(result.buildReadyAt) && typeof result.forceEmpty === 'boolean'))
      if (origins.length !== 1) {
        throw new Error(`Historical version ${revision}: producing build unresolved (${origins.length} originating version records, ${rows.length} matching records)`)
      }
      producerAcceptSeq = origins[0].acceptSeq
      sourceRevision = origins[0].sourceRevision
      const git = await lifecycle.gitRepository()
      const meta = await git.readCommitMeta(sourceRevision)
      if (!meta) throw new Error(`Historical version ${revision}: accepted revision ${sourceRevision} unavailable`)
      named = parseBuildTreeTrailer(meta.message)
      if (!named) {
        throw new Error(`Historical version ${revision}: its originating accepted revision ${sourceRevision} does not name a Tlda-Build-Tree. The producing render input is unresolved.`)
      }
    }
  }
  // Older ordinary snapshots remain inspectable as recorded. Their projection
  // cannot prove that an absent file was absent from the producing build.
  if (!named) return { revision, repoDir, input: revision, named: false, timestamp }
  try {
    const inputRepo = await historicalRepoDir(name, named)
    return { revision, sourceRevision, ...(producerAcceptSeq && { producerAcceptSeq }), repoDir: inputRepo, input: named, named: true, timestamp }
  } catch (cause) {
    throw new Error(`Historical version ${revision} names unavailable Tlda-Build-Tree ${named}: ${cause.message}`, { cause })
  }
}

export async function checkoutHistoricalRenderInput(name, ref, onInput) {
  const selected = await historicalRenderInput(name, ref)
  onInput?.(selected)
  const { repoDir, input } = selected
  return extractHistoricalTree(name, repoDir, input)
}

async function extractHistoricalTree(name, repoDir, ref) {
  const tmpDir = await mkdtemp(join(tmpdir(), `tlda-shadow-${name}-${ref.slice(0, 7)}-`))
  try {
    // tar can accept a complete stream even when git reports a late failure.
    // Prefer the producer's status when both stages fail.
    await execFileAsync('/bin/bash', ['-c', [
      'git -C "$1" archive "$2" | tar x -C "$3"',
      'status=("${PIPESTATUS[@]}")',
      'if (( status[0] != 0 )); then exit "${status[0]}"; fi',
      'exit "${status[1]}"',
    ].join('\n'), 'extract-historical-tree', repoDir, ref, tmpDir], { timeout: 30000 })
  } catch (error) {
    // Creation failure must not litter: the caller never receives the path,
    // so nothing else can release it.
    await rmAsync(tmpDir, { recursive: true, force: true })
    throw error
  }

  return tmpDir
}

const MAX_CACHE_BYTES = 100 * 1024 * 1024  // ~100 MB

function historyDir(name) {
  return join(projectDir(name), 'history')
}

function fileHash(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

/**
 * Cache the SVGs for this version.
 * 1. Copy SVGs from output/ into history/{hash7}/
 * 2. Compare each SVG against the previous cached version using file hash
 * 3. If identical, replace the OLDER version's file with a forward-pointing symlink to the newer one
 * 4. Prune old cached versions to stay under ~20 MB
 */
export async function cacheSvgSnapshot(name, commitHash) {
  const outDir = outputDir(name)
  if (!existsSync(outDir)) return

  const svgs = readdirSync(outDir).filter(f => /page-\d+\.svg$/.test(f))
  if (svgs.length === 0) return

  const hash7 = commitHash.slice(0, 7)
  const histDir = historyDir(name)
  const cacheDir = join(histDir, `shadow-${hash7}`)
  mkdirSync(cacheDir, { recursive: true })

  // Copy current SVGs into cache dir
  for (const svg of svgs) {
    copyFileSync(join(outDir, svg), join(cacheDir, svg))
  }

  // Find the most recent previously-cached shadow version (not this one)
  const allCached = readdirSync(histDir)
    .filter(d => d.startsWith('shadow-') && d !== `shadow-${hash7}`)
    .sort()  // lexicographic sort of hash prefixes; we just need any previous one

  if (allCached.length > 0) {
    const prevDir = join(histDir, allCached[allCached.length - 1])

    // For each SVG, compare against the previous version
    for (const svg of svgs) {
      const prevFile = join(prevDir, svg)
      const newFile = join(cacheDir, svg)

      // Skip if prev doesn't exist or is already a symlink
      if (!existsSync(prevFile)) continue
      try {
        const prevStat = lstatSync(prevFile)
        if (prevStat.isSymbolicLink()) continue
      } catch { continue }

      // Compare content hashes
      const prevHash = fileHash(prevFile)
      const newHash = fileHash(newFile)

      if (prevHash === newHash) {
        // Replace the OLDER version's file with a forward-pointing symlink to the newer one
        const relPath = relative(prevDir, newFile)
        rmSync(prevFile)
        symlinkSync(relPath, prevFile)
      }
    }
  }

  // Prune old cached versions to stay under ~20 MB
  pruneShadowCache(name)
}

/**
 * Calculate total size of shadow cache (follows symlinks = false, counts real files only).
 */
function shadowCacheSize(name) {
  const histDir = historyDir(name)
  if (!existsSync(histDir)) return 0

  let total = 0
  const dirs = readdirSync(histDir).filter(d => d.startsWith('shadow-'))
  for (const dir of dirs) {
    const dirPath = join(histDir, dir)
    try {
      for (const file of readdirSync(dirPath)) {
        const filePath = join(dirPath, file)
        const st = lstatSync(filePath)
        if (st.isFile() && !st.isSymbolicLink()) {
          total += st.size
        }
      }
    } catch { /* skip broken dirs */ }
  }
  return total
}

/**
 * Prune oldest shadow cache dirs until under MAX_CACHE_BYTES.
 * Evicting old dirs is safe because symlinks point forward (old → new).
 */
function pruneShadowCache(name) {
  const histDir = historyDir(name)
  if (!existsSync(histDir)) return

  // Exempt the actively-compared version from pruning.
  // The compare ref is set by setCompareRef() (called from the MCP tool handler).
  const protectedHash = _compareRefs.get(name) || null

  let dirs = readdirSync(histDir)
    .filter(d => d.startsWith('shadow-'))

  // Use directory mtime for ordering instead of hash prefix
  dirs = dirs.map(d => ({
    name: d,
    path: join(histDir, d),
    mtime: lstatSync(join(histDir, d)).mtimeMs,
  })).sort((a, b) => a.mtime - b.mtime)

  while (shadowCacheSize(name) > MAX_CACHE_BYTES && dirs.length > 1) {
    const oldest = dirs[0]
    // Don't prune the actively-compared version
    if (protectedHash && oldest.name === `shadow-${protectedHash}`) {
      dirs.shift()
      continue
    }
    dirs.shift()
    rmSync(oldest.path, { recursive: true, force: true })
  }
}

/**
 * Get the shadow repo directory path (for direct git commands like diff).
 */
export function getShadowRepoDir(name) {
  return shadowRepoDir(name)
}

// ── On-demand shadow page generation ─────────────────────────────────────────

// Active DVI compiles: "name:hash7" → Promise<void>
// First request for a hash7 starts the compile; all subsequent requests wait on the same promise.
const _activeDviBuilds = new Map()

// Single source of truth for the historical-build pretex. Used by every
// shadow compile path so they can't drift apart (they used to each carry
// their own copy — one even omitted the hyperref hook).
export const SHADOW_PRETEX = '\\PassOptionsToPackage{draft}{graphics}\\PassOptionsToPackage{draft}{graphicx}\\PassOptionsToPackage{hypertex,hidelinks}{hyperref}\\AddToHook{begindocument/before}{\\RequirePackage{hyperref}}'

/**
 * Compile a checked-out historical source tree to a DVI — the ONE place that
 * runs latexmk for a shadow/historical version. Directory-aware: latexmk runs
 * in the directory that actually contains the main tex, because `mainFile` may
 * live in a subdirectory (e.g. `revision/supplementary_appendix.tex`). The
 * live build (`build-runner.compileLaTeX`) already does this via its texDir;
 * the shadow paths used to hardcode the checkout root, which silently produced
 * no DVI for any subdir-main doc.
 *
 * Fails LOUD: if no DVI is produced it throws with the tail of the latexmk log
 * (or the exec error). Callers must NOT swallow this — a blank shadow column
 * is exactly the failure mode we're eliminating.
 *
 * @param {{ srcDir: string, mainFile: string }} args
 *   srcDir  — root of the checked-out source tree
 *   mainFile — repo-relative path to the main tex (may include a subdir)
 * @returns {{ texBase, compileDir, dviPath, synctexPath, logPath }}
 */
export async function compileHistoricalDvi({ srcDir, mainFile }) {
  const texBase = basename(mainFile, '.tex')
  const compileDir = join(srcDir, dirname(mainFile))

  // The scratch AUTHORING path was deleted deliberately -- see commit
  // ff6674937. This stays so historical checkouts whose paper contains
  // \inputscratch{} sections still compile. Do not "finish" the cut by
  // removing it; that breaks real, already-written papers.
  //
  // The doc's preamble does \input{.tlda/scratch/scratch-template}. In a live
  // build, build-runner injects its own scratch-template into buildDir (first
  // on TEXINPUTS), so that path is a build artifact and is deliberately kept
  // OUT of the paper scope / shadow repo. That means a historical checkout may
  // not contain scratch-template at all (older commits) — and the versions
  // that do contain it carry the author's marker version, whose \inputscratch
  // pulls in scratch CONTENT files that were never versioned either. Both cases
  // break the historical compile. Mirror the live build's injection, but as a
  // no-op: define \inputscratch to expand to nothing so the paper itself
  // compiles and renders its real text; scratch sections are simply omitted
  // from historical views (their content isn't versioned anyway).
  try {
    const scratchDir = join(compileDir, '.tlda', 'scratch')
    mkdirSync(scratchDir, { recursive: true })
    writeFileSync(
      join(scratchDir, 'scratch-template.tex'),
      '% historical no-op scratch-template (shadow build override)\n' +
      '\\newcommand{\\inputscratch}[3]{}\n',
    )
  } catch (e) {
    // Non-fatal: if we can't write the override, the compile below will fail
    // loud on the missing \input. Surface why so it's diagnosable.
    console.warn(`[shadow] could not write scratch-template override in ${compileDir}: ${e.message}`)
  }

  let execErr = null
  try {
    await execAsync(
      `latexmk -dvi -synctex=1 -f -interaction=nonstopmode -pretex='${SHADOW_PRETEX}' "${texBase}.tex"`,
      { cwd: compileDir, timeout: 180000 },
    )
  } catch (e) { execErr = e }

  const dviPath = join(compileDir, `${texBase}.dvi`)
  const logPath = join(compileDir, `${texBase}.log`)
  if (!existsSync(dviPath)) {
    let detail
    if (existsSync(logPath)) {
      detail = readFileSync(logPath, 'utf8').split('\n').slice(-40).join('\n')
    } else {
      detail = execErr?.message || 'latexmk produced no log and no DVI'
    }
    throw new Error(
      `Historical LaTeX compile produced no DVI (cwd=${compileDir}, main=${mainFile}):\n${detail}`,
    )
  }

  const synctexPath = join(compileDir, `${texBase}.synctex.gz`)
  // USE THESE PATHS. Do not rebuild one from the project's `mainFile` or
  // `texBase`: every name here is derived from the root this compile was
  // actually handed, which across a rename is NOT the document's current
  // name. Five defects came from callers reconstructing a name instead --
  // the reconstructed path does not exist, and each consumer's `existsSync`
  // guard turned that into silence: a skipped SyncTeX lookup leaving the
  // compare column unaligned, a null page count leaving it no layout, a
  // warned-and-swallowed extraction, and a `.bbl` read that reported a
  // bibliography missing when it was there under its former name.
  return {
    texBase,
    compileDir,
    dviPath,
    synctexPath: existsSync(synctexPath) ? synctexPath : null,
    logPath: existsSync(logPath) ? logPath : null,
  }
}

/**
 * Compile shadow source at hash7 to a DVI file cached at
 * history/shadow-{hash7}/<texBase>.dvi. No-op if DVI already exists.
 * Serializes concurrent callers for the same hash7.
 */
export async function ensureShadowDvi(name, hash7) {
  const project = await readProject(name)
  const mainFile = defaultTexTarget(project)?.mainFile || 'main.tex'
  const texBase = basename(mainFile, '.tex')

  const cacheDir = join(historyDir(name), `shadow-${hash7}`)
  const dviFile = join(cacheDir, `${texBase}.dvi`)
  if (existsSync(dviFile)) return

  const key = `${name}:${hash7}`
  if (!_activeDviBuilds.has(key)) {
    const promise = (async () => {
      if (existsSync(dviFile)) return

      console.log(`[shadow] Compiling ${name}@${hash7}...`)
      const tmpSrc = await checkoutHistoricalRenderInput(name, hash7)
      try {
        mkdirSync(cacheDir, { recursive: true })
        // Directory-aware, loud-on-failure compile (shared with ensure.mjs).
        // The root as this revision names it: today's name when it is there,
        // its former name across a rename. The artifacts this writes into the
        // cache keep TODAY's basename, because that is what every reader of
        // this cache asks for; only the names read out of the compile
        // directory follow the historical root.
        const historicalRoot = await historicalMainFile(name, hash7, mainFile, tmpSrc)
        const historicalBase = basename(historicalRoot, '.tex')
        const { dviPath, synctexPath, logPath, compileDir } = await compileHistoricalDvi({ srcDir: tmpSrc, mainFile: historicalRoot })
        // Delete any preserved .bbl BEFORE the new DVI lands (same atomic-pair
        // reasoning as the live publish): a failure or crash between the copies
        // must leave a missing .bbl for the recipe to backfill, never the
        // previous render's bytes next to new geometry. Only a measured ENOENT
        // is ignored; any other delete failure throws and stops this build.
        const staleBbl = join(cacheDir, `${texBase}.bbl`)
        try {
          rmSync(staleBbl)
        } catch (e) {
          if (e?.code !== 'ENOENT') {
            throw new Error(`Cannot remove stale ${texBase}.bbl at ${staleBbl} for ${name}@${hash7}: ${e.message}`)
          }
        }
        copyFileSync(dviPath, dviFile)

        // Preserve the generated bibliography alongside the DVI (same
        // contract as buildHistoricalDvi in ensure.mjs): .bbl-only regions
        // compare .bbl bytes with .bbl-line geometry. Bib-less targets
        // produce no .bbl; nothing is written for them.
        const bblSrc = join(compileDir, `${historicalBase}.bbl`)
        if (existsSync(bblSrc)) {
          // Atomic tmp+rename (same shape as ensure.mjs): a failed copy
          // must never leave truncated bytes at the final path.
          const bblDest = join(cacheDir, `${texBase}.bbl`)
          copyFileSync(bblSrc, `${bblDest}.partial`)
          renameSync(`${bblDest}.partial`, bblDest)
        }

        let pages = null
        if (logPath && existsSync(logPath)) {
          const m = readFileSync(logPath, 'utf8').match(/Output written on .+?\((\d+) pages?\)/)
          if (m) pages = parseInt(m[1], 10)
        }
        writeFileSync(join(cacheDir, 'meta.json'), JSON.stringify({ pages, hash7, compiledAt: Date.now() }))
        console.log(`[shadow] DVI ready: ${name}@${hash7} (${pages ?? '?'} pages)`)

        const lookupPath = join(cacheDir, `${texBase}-lookup.json`)
        if (synctexPath && !existsSync(lookupPath)) {
          try {
            // The checked-out root under the name THIS revision gives it.
            // With today's name across a rename this path does not exist, the
            // extractor fails, and the catch below downgrades it to a warning
            // -- the lookup silently absent and the column unaligned.
            const texFilePath = join(tmpSrc, historicalRoot)
            await execAsync(
              `node "${join(SCRIPTS_DIR, 'extract-synctex-lookup.mjs')}" "${texFilePath}" "${lookupPath}"`,
              { timeout: 30000 },
            )
            // Save synctex.gz alongside lookup so ensure recipes find it.
            copyFileSync(synctexPath, join(cacheDir, `${texBase}.synctex.gz`))
            console.log(`[shadow] ${texBase}-lookup.json ready for ${name}@${hash7}`)
          } catch (e) {
            console.warn(`[shadow] lookup generation failed for ${name}@${hash7}:`, e.message)
          }
        }
      } finally {
        rmSync(tmpSrc, { recursive: true, force: true })
      }
    })()
    _activeDviBuilds.set(key, promise)
    promise.finally(() => {
      if (_activeDviBuilds.get(key) === promise) _activeDviBuilds.delete(key)
    })
  }

  await _activeDviBuilds.get(key)
}

/**
 * Build and return the path to a shadow history page SVG.
 * Cascade: cached SVG → generate from cached DVI → compile DVI then generate.
 * Throws if the page cannot be produced.
 *
 * `texBase` says WHICH target's page this is, and the caller always knows: the
 * URL is `<texBase>-page-N.svg`, so it is parsed out of the request.
 *
 * It used to be re-derived here from `project.mainFile` instead, which threw
 * the requested target away — so on a project with more than one document root,
 * asking for the second root's history compiled the first one and served that.
 * The route's own comment said texBase was required; the value was captured
 * from the URL and then not passed.
 */
export async function buildShadowPage(name, hash7, pageNum, texBase) {
  const { ensure, historicalCtx } = await import('./ensure.mjs')
  if (!texBase) throw new Error(`buildShadowPage requires a texBase: which target's page ${pageNum} of ${name}@${hash7} is this?`)
  const ctx = historicalCtx(name, hash7, texBase)
  return ensure(ctx, `${texBase}-page-${pageNum}.svg`)
}

export async function buildCurrentPage(name, pageNum, texBase, options = {}) {
  const { ensure, currentCtx } = await import('./ensure.mjs')
  // No mainFile fallback here. Its one caller parses texBase out of the request
  // path (`<texBase>-page-N.svg`) and 404s an unknown target before reaching
  // this, so the fallback was unreachable — and had it ever run it would have
  // rendered the project's first root under another root's name, which is the
  // defect 1cad2011b fixed in buildShadowPage.
  if (!texBase) throw new Error(`buildCurrentPage requires a texBase: which target's page ${pageNum} of ${name} is this?`)
  const ctx = { ...currentCtx(name, texBase), coldPageRender: options.coldPageRender === true }
  return ensure(ctx, `${texBase}-page-${pageNum}.svg`)
}
