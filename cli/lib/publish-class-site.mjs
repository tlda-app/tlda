/**
 * Send what the app is serving to the class site.
 *
 * Skip's definition, 2026-09-19: *"'publishing' means preview — which matches
 * testing which, daemon not being broken, matches disk — gets sent to the class
 * site."* So this takes THE BUILT TREE THE SERVER IS ALREADY SERVING and puts
 * those bytes on the site. It does not render, it does not rebuild from a
 * committed revision, and it does not read a release contract. Each of those is
 * an indirection between what he looked at and what his class gets, and the gap
 * inside one of them is where stale solutions lived.
 *
 * The bytes come from the addresses that already serve them —
 * `/docs/<project>/static/<path>` — checked against the hashes the server
 * reports for its own files. Nothing here is a second way to obtain a published
 * page, because a second way is a second answer to what is published.
 */

import { execFile as execFileCb, execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, rm, cp, readFile, writeFile, readdir, lstat, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'

import { promisify } from 'node:util'
import { parse as parseYaml } from 'yaml'
import { gitBlobId } from '../../shared/git-blob-id.mjs'

const execFileAsync = promisify(execFileCb)

const PUBLICATION_COMMIT_SUBJECT = /^(?:Post (?:served |ready course materials: )?\S|Publish \S.* to the class site$|Refresh published App-link controls$)/

function isProcessDead(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error?.code === 'ESRCH'
  }
}

/**
 * Acquire an exclusive cross-process lock inside `<git-common-dir>/tlda-class-publish.lock`
 * so concurrent `class-publish` runs serialize cleanly instead of mutating the
 * destination checkout in place, while keeping the working tree completely clean.
 */
export async function acquireDestinationCheckoutLock(checkout, {
  timeoutMs = Number(process.env.TLDA_PUBLISH_LOCK_TIMEOUT_MS || 180000),
  pollMs = 150,
  pid = process.pid,
} = {}) {
  const root = resolve(checkout)
  const { stdout } = await execFileAsync('git', ['-C', root, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' })
  const commonDir = resolve(root, stdout.trim())
  const lockDir = join(commonDir, 'tlda-class-publish.lock')
  const ownerPath = join(lockDir, 'owner.json')
  const deadline = Date.now() + timeoutMs
  while (true) {
    try {
      await mkdir(lockDir)
      const owner = { pid, startedAt: new Date().toISOString(), checkout: root }
      await writeFile(ownerPath, `${JSON.stringify(owner)}\n`)
      let released = false
      return async () => {
        if (released) return
        released = true
        await rm(lockDir, { recursive: true, force: true })
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      let owner = null
      try {
        owner = JSON.parse(await readFile(ownerPath, 'utf8'))
      } catch {
        owner = null
      }
      if (owner?.pid && isProcessDead(owner.pid)) {
        await rm(lockDir, { recursive: true, force: true })
        continue
      }
      if (!owner) {
        try {
          const info = await stat(lockDir)
          if (info.mtimeMs < Date.now() - 5000) {
            await rm(lockDir, { recursive: true, force: true })
            continue
          }
        } catch {
          continue
        }
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Publication checkout ${root} is locked by another class-publish process `
          + `(pid ${owner?.pid ?? 'unknown'}, started ${owner?.startedAt ?? 'unknown'}, observed ${new Date().toISOString()} at ${lockDir}); nothing written`,
        )
      }
      await new Promise(r => setTimeout(r, pollMs))
    }
  }
}

/**
 * True when local `head` is strictly a linear fast-forward descendant of
 * `remoteHead` consisting solely of prior unpushed publication commit(s) that
 * did not touch `.github/`. Refuses when remote moved ahead, histories diverged,
 * or arbitrary commits exist.
 */
export function isPendingPublicationAhead(checkout, remoteHead, head) {
  if (!/^[a-f0-9]{40}$/.test(String(remoteHead || '')) || !/^[a-f0-9]{40}$/.test(String(head || '')) || remoteHead === head) {
    return false
  }
  try {
    execFileSync('git', ['-C', checkout, 'merge-base', '--is-ancestor', remoteHead, head], { stdio: 'ignore' })
    const merges = execFileSync('git', ['-C', checkout, 'rev-list', '--min-parents=2', `${remoteHead}..${head}`], { encoding: 'utf8' }).trim()
    if (merges) return false
    const subjects = execFileSync('git', ['-C', checkout, 'log', '--format=%s', `${remoteHead}..${head}`], { encoding: 'utf8' })
      .split('\n').map(line => line.trim()).filter(Boolean)
    if (!subjects.length || subjects.some(subject => !PUBLICATION_COMMIT_SUBJECT.test(subject))) return false
    const workflowChanges = execFileSync('git', ['-C', checkout, 'diff', '--name-only', `${remoteHead}..${head}`, '--', '.github'], { encoding: 'utf8' }).trim()
    if (workflowChanges) return false
    return true
  } catch {
    return false
  }
}

const STAGE_FETCH_CONCURRENCY = 8

/**
 * Stage the whole published tree, verified, before the class site is touched.
 *
 * Nothing is written to the site until every file has arrived and matched its
 * hash. A half-written site is worse than an old one — it is an old one with
 * holes in it, in front of a class — and a checkout is not a transaction.
 */
export async function stagePublishedTree({ serverUrl, project, files, fetchImpl = fetch, headers = {}, half = 'static', layout = path => path, fileBaseUrl = null }) {
  const staging = await mkdtemp(join(tmpdir(), `tlda-publish-${project}-`))
  // Which half of the publication the inventory's paths are relative to. A
  // single-half inventory lists `book/index.html` and the half is the prefix; a
  // both-halves inventory lists `static/book/index.html` and carries its own, so
  // adding one here would ask for `static/static/…`.
  const prefix = half ? `${encodeURIComponent(half)}/` : ''
  try {
    for (const file of files) {
      if (typeof file.path !== 'string' || /[\\\0]/.test(file.path) || file.path.split('/').some(part => !part || part === '.' || part === '..')) {
        throw new Error('The publication inventory contains an unsafe relative path; nothing published')
      }
    }
    // A deck is ~160 files (figures, reveal libs) and each request is a round
    // trip to the server, so one at a time made the fetch the whole cost of a
    // one-deck post. A few in flight at once; every worker settles before the
    // staging directory is removed on failure.
    let next = 0
    let failure = null
    const worker = async () => {
      while (!failure && next < files.length) {
        const file = files[next++]
        try { await fetchOne(file) } catch (error) { failure ??= error }
      }
    }
    await Promise.all(Array.from({ length: Math.min(STAGE_FETCH_CONCURRENCY, files.length) }, worker))
    if (failure) throw failure
    return { staging, files: files.length }
  } catch (error) {
    await rm(staging, { recursive: true, force: true })
    throw error
  }

  async function fetchOne(file) {
    const path = file.path.split('/').map(encodeURIComponent).join('/')
    const url = fileBaseUrl
      ? `${fileBaseUrl.replace(/\/$/, '')}/${path}?_tldaPublishRaw=1`
      : `${serverUrl.replace(/\/$/, '')}/docs/${encodeURIComponent(project)}/${prefix}${path}?_tldaPublishRaw=1`
    const response = await fetchImpl(url, fileBaseUrl ? { credentials: 'omit', redirect: 'error' } : { headers })
    if (!response.ok) throw new Error(`${file.path}: the server lists this file and serves ${response.status} for it at ${url}`)
    const bytes = Buffer.from(await response.arrayBuffer())
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (digest !== file.sha256) {
      throw new Error(`${file.path}: served bytes are not the file the server listed (${digest.slice(0, 12)} against ${file.sha256.slice(0, 12)})`)
    }
    const target = join(staging, ...layout(file.path).split('/'))
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, bytes)
  }
}

/** The finished file-host tree is copied without selection, rebuild or patch. */
export async function publishFilePreview({ fileBaseUrl, project, fetchImpl = fetch, ...destination }) {
  const base = new URL(fileBaseUrl)
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash || !base.pathname.endsWith('/')) {
    throw new Error('The file preview must name its explicit HTTP(S) publication base ending in /')
  }
  const readInventory = async () => {
    const response = await fetchImpl(new URL('.tlda-preview-manifest.json', base).href, { credentials: 'omit', redirect: 'error', cache: 'no-store' })
    if (!response.ok) throw new Error(`The file preview cannot list its served tree: HTTP ${response.status} at ${base.href}`)
    const inventory = await response.json()
    if (inventory.version !== 1 || !Array.isArray(inventory.files) || !inventory.files.length) throw new Error('The file preview has no complete version-1 file inventory')
    const files = inventory.files.map(({ path, size, sha256 }) => ({ path, size, sha256 }))
    if (files.some(file => typeof file.path !== 'string' || !Number.isSafeInteger(file.size) || file.size < 0 || !/^[0-9a-f]{64}$/.test(file.sha256))
      || new Set(files.map(file => file.path)).size !== files.length
      || createHash('sha256').update(JSON.stringify(files)).digest('hex') !== inventory.rootSha256) throw new Error('The file preview inventory is incomplete or has a mismatched root hash')
    return inventory
  }
  const inventory = await readInventory()
  const { staging } = await stagePublishedTree({ project, files: inventory.files, fileBaseUrl: base.href, fetchImpl, half: '' })
  try {
    const recheck = await readInventory()
    if (recheck.rootSha256 !== inventory.rootSha256) throw new Error(`The file preview changed during publication: ${inventory.rootSha256} to ${recheck.rootSha256}; nothing written`)
    const result = await publishReviewedClassSite({ ...destination, staging, project, revision: inventory.rootSha256 })
    return { ...result, root: inventory.rootSha256, files: inventory.files.length }
  } finally { await rm(staging, { recursive: true, force: true }) }
}

/**
 * Identify a student-facing destination before publication.
 *
 * Publishing there requires Skip's explicit authorization. The CLI checks this
 * result and requires --yes-the-class-site to record that authorization for
 * this invocation; it still checks the course's configured destination.
 *
 * The guard exists BECAUSE the command is short. The manual crossing this
 * replaces took a build, a copy and a push, and every one of those was a place
 * to notice you were on the wrong repository. One command has none, so the
 * noticing has to be here.
 */
const CLASS_SITE_REPOSITORIES = [/qtm285\.github\.io/i]

/**
 * The repository the course says it publishes to.
 *
 * Configured, not passed in. Skip: he thought the publication remote was
 * configured somewhere, and it is — `course-release.json` carries
 * `publication.repository`, and `build-site.py` already refuses to assemble
 * into a repository the course does not name. Reading the SAME field means the
 * two producers refuse the same way instead of holding two opinions about where
 * this course publishes.
 *
 * His "plan is junk on the fs" ruling was about the plan — the stage-then-
 * deploy contract, the release ids, the per-artifact CHANGE rows. `publication`
 * is not that. It is two strings naming a destination, and a second place to
 * record the destination is how a status display and a publish command come to
 * disagree about what "published" means.
 */
export function configuredPublicationTarget(courseRelease) {
  const repository = courseRelease?.publication?.repository
  if (typeof repository !== 'string' || !repository) return null
  return { repository, url: courseRelease.publication.url || null,
    ...(courseRelease.publication.workflow ? { workflow: courseRelease.publication.workflow } : {}) }
}

/** The existing destination workflow declares which tracked files are inputs. */
export async function publicationWorkflowInputs({ checkout, workflow }) {
  if (typeof workflow !== 'string' || !/^\.github\/workflows\/[^/]+\.ya?ml$/.test(workflow)) {
    throw new Error('Whole publication requires its explicit destination workflow path')
  }
  const { stdout } = await execFileAsync('git', ['-C', checkout, 'show', `HEAD:${workflow}`], { encoding: 'utf8' })
  const document = parseYaml(stdout)
  const inputs = JSON.parse(document?.env?.TLDA_PUBLICATION_REPOSITORY_INPUTS || 'null')
  if (!Array.isArray(inputs) || inputs.some(value => typeof value !== 'string' || !value || /[/\\\0]/.test(value) || value === '.' || value === '..' || value === '.git')) {
    throw new Error('The publication workflow must declare exact repository input roots as a JSON array')
  }
  return [...new Set(['.github', ...inputs])]
}

const underRoot = (path, root) => path === root || path.startsWith(`${root}/`)
const overlaps = (a, b) => underRoot(a, b) || underRoot(b, a)

async function repositoryPaths(checkout, ...args) {
  const { stdout } = await execFileAsync('git', ['-C', checkout, 'ls-files', '-z', ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return stdout.split('\0').filter(Boolean)
}

/** Exact tracked public changes; local files are never a deletion candidate. */
export async function wholePublicationPlan({ staging, checkout, repositoryInputs, resumeReviewed = false }) {
  const incoming = await filesUnder(staging)
  const tracked = await repositoryPaths(checkout, '--cached')
  const local = [...await repositoryPaths(checkout, '--others', '--exclude-standard'),
    ...await repositoryPaths(checkout, '--others', '--ignored', '--exclude-standard')]
  const publicPaths = tracked.filter(path => !repositoryInputs.some(root => underRoot(path, root)))
  const paths = [...new Set([...publicPaths, ...incoming])].sort()
  let matchesReviewed = false
  if (resumeReviewed) {
    try {
      matchesReviewed = JSON.stringify(await publicationFileInventory(staging, incoming)) === JSON.stringify(await publicationFileInventory(checkout, paths))
    } catch (error) { if (error.code !== 'EISDIR' && error.code !== 'ENOTDIR') throw error }
  }
  for (const path of incoming) {
    if (path === '.git' || path.startsWith('.git/') || repositoryInputs.some(root => overlaps(path, root))) throw new Error(`Incoming publication collides with repository input ${path}; nothing written`)
    const collision = local.find(other => overlaps(path, other) && !(matchesReviewed && other === path))
    if (collision) throw new Error(`Incoming publication ${path} collides with local file ${collision}; nothing written`)
    const parts = path.split('/')
    for (let depth = 1; depth <= parts.length; depth++) {
      const current = parts.slice(0, depth).join('/')
      let info
      try { info = await lstat(join(checkout, current)) } catch (error) { if (error.code === 'ENOENT') continue; throw error }
      if (info.isSymbolicLink() || (depth < parts.length ? !info.isDirectory() : !info.isFile())) {
        throw new Error(`Incoming publication ${path} has a file/directory conflict at ${current}; nothing written`)
      }
    }
  }
  // An ignored new filename would be copied but omitted from the Git upload.
  const check = execFileAsync('git', ['-C', checkout, 'check-ignore', '--no-index', '-z', '--stdin'], { encoding: 'utf8' })
  check.child.stdin.end(incoming.join('\0') + '\0')
  let ignored = ''
  try { ignored = (await check).stdout } catch (error) { if (error.code !== 1) throw error }
  if (ignored) throw new Error(`Publication path is ignored by the destination: ${ignored.split('\0').filter(Boolean).join(', ')}; nothing written`)
  const removed = publicPaths.filter(path => !incoming.includes(path))
  for (const path of removed) {
    let info
    try { info = await lstat(join(checkout, path)) } catch (error) { if (error.code === 'ENOENT') continue; throw error }
    if (!info.isFile() && !info.isSymbolicLink()) throw new Error(`Withdrawn publication file ${path} is now a directory; nothing written`)
  }
  return { incoming, trackedPublic: publicPaths, removed, paths, matchesReviewed }
}

export async function publicationFileInventory(root, paths, { gitObjects = false } = {}) {
  const files = []
  for (const path of [...new Set(paths ?? await filesUnder(root))].sort()) {
    let content
    try { content = await readFile(join(root, path)) } catch (error) { if (error.code === 'ENOENT') continue; throw error }
    files.push({ path, sha256: createHash('sha256').update(content).digest('hex'), ...(gitObjects ? { blob: gitBlobId(content) } : {}) })
  }
  return files
}

export async function repositoryInputInventory(checkout, repositoryInputs) {
  const tracked = await repositoryPaths(checkout, '--cached')
  return publicationFileInventory(checkout, tracked.filter(path => repositoryInputs.some(root => underRoot(path, root))))
}

/** Whether a checkout's remote is the repository the course names. */
export function remoteIsConfiguredTarget(remoteUrl, repository) {
  if (!remoteUrl || !repository) return false
  const owner = repository.replace(/\.git$/, '').toLowerCase()
  return remoteUrl.replace(/\.git$/, '').toLowerCase().endsWith(owner)
}

export function classSiteRefusal(remoteUrl) {
  if (!remoteUrl) return null
  return CLASS_SITE_REPOSITORIES.some(pattern => pattern.test(remoteUrl))
    ? `${remoteUrl} is the site his students read. Publishing there requires Skip's explicit authorization; --yes-the-class-site records that authorization for this invocation.`
    : null
}

export async function checkoutRemoteUrl(checkout, remote = 'origin') {
  try {
    const { stdout } = await execFileAsync('git', ['-C', checkout, 'remote', 'get-url', remote], { encoding: 'utf8' })
    return stdout.trim()
  } catch {
    return null
  }
}

async function filesUnder(root, prefix = '', topEntries = null) {
  const found = []
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') return found
    throw error
  }
  for (const entry of entries) {
    if (topEntries && !topEntries.has(entry.name)) continue
    const path = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) found.push(...await filesUnder(join(root, entry.name), path))
    else if (entry.isFile()) found.push(path)
  }
  return found
}

const REFERENCE = /(?:href|src)\s*=\s*(['"])([^'"]+)\1/gi

/** Every local path an HTML file points at, resolved against its own location. */
function referencesFrom(html, fromPath) {
  const base = fromPath.includes('/') ? fromPath.slice(0, fromPath.lastIndexOf('/')) : ''
  const found = new Set()
  for (const [, , raw] of html.matchAll(REFERENCE)) {
    const target = raw.split(/[?#]/, 1)[0]
    if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//') || target.startsWith('/')) continue
    let decoded
    try { decoded = decodeURIComponent(target) } catch { continue }
    const parts = base ? base.split('/') : []
    for (const segment of decoded.split('/')) {
      if (segment === '.' || segment === '') continue
      if (segment === '..') parts.pop()
      else parts.push(segment)
    }
    found.add(parts.join('/'))
  }
  return found
}

async function readIfHtml(root, path) {
  if (!/\.html?$/i.test(path)) return null
  try { return await readFile(join(root, ...path.split('/')), 'utf8') } catch { return null }
}

/**
 * Split what this publish would remove into what is safe to drop and what
 * would be a loss.
 *
 * THE RULE IS REACHABILITY, not declaration: is the file still pointed at by
 * something. `deploy-currency` found this by trying to build the fixture for
 * the declaration rule I was going to write, and it is better — it sidesteps
 * `output-file:` renames, solutions pages sharing a master, and decks living
 * outside the chapter tree, because it never asks what produced a file, only
 * whether anything still points at it. A withdrawal is then exactly "nothing
 * references it", which is mechanically true of a page Skip withdrew and
 * mechanically false of a page a producer failed to make.
 *
 * Their instance is the one a source mapping would have missed: four figures
 * under `chapter-sampling-without-replacement_files/` are referenced by
 * `chapter-bootstrap.html`, a different chapter. The declaration is fine either
 * way; only following the actual references sees it.
 *
 * IT RUNS TO FIXPOINT, and that is their catch rather than mine. A refused
 * page's own assets are referenced only by it, so on one pass they look
 * unreachable and get dropped — which would quietly discard the figures of
 * exactly the page just protected. So anything refused is then read for what
 * IT points at, and those are refused too, until nothing new is added.
 */
export async function deletionsFromPublish({ staging, checkout, subdirectory, rootEntries = null }) {
  const destination = resolve(checkout, subdirectory)
  const incoming = new Set(await filesUnder(staging))
  const removed = (await filesUnder(destination, '', rootEntries)).filter(path => !incoming.has(path))
  if (removed.length === 0) return { lost: [], droppable: [] }

  const candidates = new Set(removed)
  const lost = new Set()
  // Seed: anything the NEW tree still points at is live, whatever this build
  // failed to produce.
  let frontier = []
  for (const path of incoming) {
    const html = await readIfHtml(staging, path)
    if (html) frontier.push(...referencesFrom(html, path))
  }
  while (frontier.length > 0) {
    const next = []
    for (const target of frontier) {
      if (!candidates.has(target) || lost.has(target)) continue
      lost.add(target)
      // Fixpoint: what this kept file points at is kept with it.
      const html = await readIfHtml(destination, target)
      if (html) next.push(...referencesFrom(html, target))
    }
    frontier = next
  }
  return {
    lost: [...lost].sort(),
    droppable: removed.filter(path => !lost.has(path)).sort(),
  }
}

/**
 * Replace the class site's published tree with the staged one.
 *
 * WHOLESALE, not a merge. A page he withdrew has to disappear from the site;
 * copying over the top leaves it there, serving itself to the class — the same
 * failure as a stale solution, arriving by omission instead of by age.
 *
 * But the site is assembled by SEVERAL producers — the book build, the decks
 * build, the solutions render — and this command carries what ONE of them is
 * serving, so a wholesale replacement can wholesale-delete what the others put
 * there. On this course that set is not hypothetical: it is the solutions pages
 * Skip asked not to vanish "until the app works consistently for my students",
 * and the bootstrap deck from the 62-deletion incident. So wholesale is kept
 * and the removals are SPLIT: see `deletionsFromPublish`.
 */
export async function writePublishedTree({ staging, checkout, subdirectory, allowDeletions = false, wholeTreeInputs = null, resumeReviewed = false }) {
  if (!existsSync(join(checkout, '.git'))) {
    throw new Error(`${checkout} is not a git checkout — publishing commits and pushes, so it needs one`)
  }
  const destination = resolve(checkout, subdirectory)
  const checkoutRoot = resolve(checkout)
  if (wholeTreeInputs) {
    if (destination !== checkoutRoot) throw new Error('Whole publication must target the checkout root')
    const plan = await wholePublicationPlan({ staging, checkout, repositoryInputs: wholeTreeInputs, resumeReviewed })
    const preserved = await repositoryInputInventory(checkout, wholeTreeInputs)
    const expected = await publicationFileInventory(staging, plan.incoming)
    for (const path of plan.removed) await rm(join(checkout, path), { force: true })
    for (const path of plan.incoming) {
      await mkdir(dirname(join(checkout, path)), { recursive: true })
      await cp(join(staging, path), join(checkout, path))
    }
    const actual = await publicationFileInventory(checkout, plan.paths)
    const afterInputs = await repositoryInputInventory(checkout, wholeTreeInputs)
    if (JSON.stringify(expected) !== JSON.stringify(actual) || JSON.stringify(preserved) !== JSON.stringify(afterInputs)) {
      throw new Error('Written publication differs from reviewed public files or changed repository inputs; nothing committed')
    }
    return { destination, removed: plan.removed.length, paths: plan.paths }
  }
  if (destination !== checkoutRoot && !destination.startsWith(`${checkoutRoot}${sep}`)) {
    throw new Error(`${subdirectory} resolves outside ${checkout}; nothing was written`)
  }
  const rootEntries = destination === checkoutRoot ? new Set(await readdir(staging)) : null
  if (rootEntries && [...rootEntries].some(entry => entry.startsWith('.'))) {
    throw new Error('The staged publication contains repository metadata; nothing was written')
  }
  // Only a LOSS stops the publish. A file nothing points at any more is a
  // withdrawal and goes quietly, which is what keeps the override flag from
  // becoming the daily path and therefore meaningless — `deploy-currency` hit
  // exactly that deadlock, where their guard could refuse to publish but could
  // never take anything down.
  const { lost, droppable } = await deletionsFromPublish({ staging, checkout, subdirectory, rootEntries })
  if (lost.length > 0 && !allowDeletions) {
    const shown = lost.slice(0, 10).map(path => `  ${path}`).join('\n')
    throw new Error(
      `publishing would remove ${lost.length} file(s) that pages on the site still point at:\n${shown}` +
      `${lost.length > 10 ? `\n  …and ${lost.length - 10} more` : ''}\n` +
      `Something still links these, so they are missing from this build rather than withdrawn.`,
    )
  }
  if (rootEntries) {
    for (const entry of rootEntries) {
      await rm(join(destination, entry), { recursive: true, force: true })
      await cp(join(staging, entry), join(destination, entry), { recursive: true })
    }
  } else {
    await rm(destination, { recursive: true, force: true })
    await cp(staging, destination, { recursive: true })
  }
  return { destination, entries: (await readdir(destination)).length, removed: lost.length + droppable.length, withdrawn: droppable.length }
}

/** Write and commit a complete staged publication, never merge after preview. */
export async function publishReviewedClassSite({ staging, checkout, subdirectory, allowDeletions = false, repositoryInputs = null, ...commitOptions }) {
  const releaseLock = await acquireDestinationCheckoutLock(checkout)
  try {
    return await publishReviewedClassSiteUnlocked({ staging, checkout, subdirectory, allowDeletions, repositoryInputs, ...commitOptions })
  } finally {
    await releaseLock()
  }
}

async function publishReviewedClassSiteUnlocked({ staging, checkout, subdirectory, allowDeletions = false, repositoryInputs = null, ...commitOptions }) {
  const prefix = relative(resolve(checkout), resolve(checkout, subdirectory)).split(sep).join('/')
  if (prefix === '..' || prefix.startsWith('../') || !prefix && !Array.isArray(repositoryInputs)) {
    throw new Error('Reviewed publication requires a directory inside the checkout or declared repository inputs for the whole root. Nothing written.')
  }
  const isPublic = path => prefix ? underRoot(path, prefix) : !repositoryInputs.some(root => underRoot(path, root))
  const destinationPath = path => prefix ? `${prefix}/${path}` : path
  const git = async (...args) => (await execFileAsync('git', ['-C', checkout, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })).stdout
  const reviewed = await publicationFileInventory(staging, undefined, { gitObjects: true })
  if (!reviewed.length) throw new Error('The reviewed publication is empty; nothing written')
  const tracked = (await repositoryPaths(checkout, '--cached')).filter(isPublic)
  const incoming = reviewed.map(file => destinationPath(file.path))
  const paths = [...new Set([...tracked, ...incoming])].sort()
  const dirty = (await git('diff', 'HEAD', '--name-only', '--no-renames', '-z')).split('\0').filter(path => path && isPublic(path))
  const local = [...await repositoryPaths(checkout, '--others', '--exclude-standard'),
    ...await repositoryPaths(checkout, '--others', '--ignored', '--exclude-standard')].filter(isPublic)
  const staged = (await git('diff', '--cached', '--name-only', '-z')).split('\0').filter(Boolean)
  if (dirty.length || local.length || staged.length) {
    throw new Error(`Publication checkout has unreviewed changes: ${[...new Set([...dirty, ...local, ...staged])].join(', ')}. Nothing written or staged.`)
  }
  // A symlinked destination parent must not redirect the writer outside Git.
  const parts = prefix ? prefix.split('/') : []
  for (let depth = 1; depth <= parts.length; depth++) {
    const path = parts.slice(0, depth).join('/')
    let info
    try { info = await lstat(join(checkout, path)) } catch (error) { if (error.code === 'ENOENT') continue; throw error }
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Publication directory conflicts with ${path}; nothing written`)
  }
  const ignoredCheck = execFileAsync('git', ['-C', checkout, 'check-ignore', '--no-index', '-z', '--stdin'], { encoding: 'utf8' })
  ignoredCheck.child.stdin.end(incoming.join('\0') + '\0')
  let ignored = ''
  try { ignored = (await ignoredCheck).stdout } catch (error) { if (error.code !== 1) throw error }
  if (ignored) throw new Error(`Reviewed publication paths are ignored: ${ignored.split('\0').filter(Boolean).join(', ')}; nothing written`)
  const expected = reviewed.map(file => ({ ...file, path: destinationPath(file.path) }))
  await writePublishedTree({ staging, checkout, subdirectory, allowDeletions, wholeTreeInputs: prefix ? null : repositoryInputs })
  // Retained pages are already in reviewed. Destination-only bytes cannot be
  // adopted here, including a change between writing and Git staging.
  return commitAndPushClassSite({ ...commitOptions, checkout, subdirectory, lockHeld: true,
    exactPaths: paths, publicationTree: expected,
    ...(!prefix ? { publicationInputs: repositoryInputs,
      publicationRoot: createHash('sha256').update(JSON.stringify(expected)).digest('hex') } : {}) })
}

/**
 * Commit and push the class site, reported in terms of the site rather than of
 * git.
 *
 * An unchanged site is reported as unchanged and is not an error: publishing
 * again is how somebody checks the first one worked. Everything else throws,
 * because a publish that did not publish must never read like one that did.
 */
export async function commitAndPushClassSite({ checkout, subdirectory, project, revision, remote = 'origin', branch = 'main', push = true, exactPaths = null, publicationRoot = null, publicationInputs = null, publicationTree = null, lockHeld = false }) {
  const releaseLock = lockHeld ? null : await acquireDestinationCheckoutLock(checkout)
  try {
    return await commitAndPushClassSiteUnlocked({ checkout, subdirectory, project, revision, remote, branch, push, exactPaths, publicationRoot, publicationInputs, publicationTree })
  } finally {
    if (releaseLock) await releaseLock()
  }
}

async function commitAndPushClassSiteUnlocked({ checkout, subdirectory, project, revision, remote = 'origin', branch = 'main', push = true, exactPaths = null, publicationRoot = null, publicationInputs = null, publicationTree = null }) {
  const git = async (...args) => (await execFileAsync('git', args, { cwd: checkout, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })).stdout
  const prefix = relative(resolve(checkout), resolve(checkout, subdirectory)).split(sep).join('/')
  if (publicationTree) {
    if (!exactPaths || prefix === '..' || prefix.startsWith('../') || !prefix && !publicationRoot) throw new Error('Reviewed publication requires exact paths and a publication subdirectory or whole-root inventory')
    if (publicationRoot && (!publicationInputs || !/^[a-f0-9]{64}$/.test(publicationRoot))) throw new Error('Whole publication requires exact reviewed paths, inputs, bytes and root')
    const rootFiles = publicationRoot ? [...await repositoryPaths(checkout, '--cached'),
      ...await repositoryPaths(checkout, '--others', '--exclude-standard'),
      ...await repositoryPaths(checkout, '--others', '--ignored', '--exclude-standard')].filter(path => !publicationInputs.some(root => underRoot(path, root))) : undefined
    const actual = await publicationFileInventory(publicationRoot ? checkout : resolve(checkout, subdirectory), rootFiles, { gitObjects: true })
    const rows = files => files.map(({ path, sha256, blob }) => ({ path, sha256, blob })).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
    const actualRows = rows(actual.map(file => ({ ...file, path: publicationRoot ? file.path : `${prefix}/${file.path}` })))
    const expectedRows = rows(publicationTree)
    if (JSON.stringify(actualRows) !== JSON.stringify(expectedRows)) {
      const before = new Map(expectedRows.map(file => [file.path, file]))
      const after = new Map(actualRows.map(file => [file.path, file]))
      const changed = [...new Set([...before.keys(), ...after.keys()])].filter(path => JSON.stringify(before.get(path)) !== JSON.stringify(after.get(path)))
      throw new Error(`Destination public bytes differ from the exact reviewed tree at ${changed.join(', ')}; nothing staged or committed`)
    }
  }
  let pendingCommit = null
  if (publicationRoot) {
    if (!exactPaths || !publicationInputs || !publicationTree || !/^[a-f0-9]{64}$/.test(publicationRoot)) throw new Error('Whole publication requires exact reviewed paths, inputs, bytes and root')
    if (push) {
      const remoteHead = (await git('ls-remote', remote, `refs/heads/${branch}`)).trim().split(/\s+/)[0]
      if (!/^[a-f0-9]{40}$/.test(remoteHead)) throw new Error(`Cannot identify remote ${branch}; nothing committed or pushed`)
      const head = (await git('rev-parse', 'HEAD')).trim()
      if (head !== remoteHead) {
        const parents = (await git('show', '-s', '--format=%P', 'HEAD')).trim().split(/\s+/)
        const message = await git('show', '-s', '--format=%B', 'HEAD')
        const changes = (await git('diff-tree', '--no-commit-id', '--name-only', '--no-renames', '-r', '-z', 'HEAD')).split('\0').filter(Boolean)
        if (parents.length !== 1 || parents[0] !== remoteHead || !message.split('\n').includes(`Tlda-Publication-Root: ${publicationRoot}`)
          || changes.some(path => publicationInputs.some(root => underRoot(path, root)))) {
          throw new Error(`Local HEAD ${head} differs from remote ${remoteHead} and is not the single exact reviewed publication commit; nothing committed or pushed`)
        }
        pendingCommit = head
      }
    }
  } else if (push) {
    let remoteLine = ''
    try {
      remoteLine = (await git('ls-remote', remote, `refs/heads/${branch}`)).trim()
    } catch {
      remoteLine = ''
    }
    const remoteHead = remoteLine ? remoteLine.split(/\s+/)[0] : ''
    const head = (await git('rev-parse', 'HEAD')).trim()
    if (/^[a-f0-9]{40}$/.test(remoteHead) && head !== remoteHead) {
      if (!isPendingPublicationAhead(checkout, remoteHead, head)) {
        throw new Error(`Local HEAD ${head} differs from remote ${remoteHead} and is not a fast-forward publication commit; nothing committed or pushed`)
      }
      pendingCommit = head
    }
  }
  const verifyCommittedPublication = async (tree = 'HEAD') => {
    if (!publicationTree) return
    const records = (await git('ls-tree', '-r', '--full-tree', '-z', tree)).split('\0').filter(Boolean)
    const actual = records.map(record => {
      const split = record.indexOf('\t')
      const [mode, type, blob] = record.slice(0, split).split(' ')
      return { path: record.slice(split + 1), blob, type, mode }
    }).filter(file => publicationRoot ? !publicationInputs.some(root => underRoot(file.path, root)) : underRoot(file.path, prefix))
    if (actual.some(file => file.type !== 'blob' || file.mode !== '100644' && file.mode !== '100755')) throw new Error('Committed publication contains a link or non-file; nothing pushed')
    const sort = (a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0
    const expected = publicationTree.map(({ path, blob }) => ({ path, blob })).sort(sort)
    const committed = actual.map(({ path, blob }) => ({ path, blob })).sort(sort)
    if (JSON.stringify(expected) !== JSON.stringify(committed)) throw new Error('Committed public bytes differ from the exact reviewed destination tree; nothing pushed')
  }
  if (exactPaths) {
    const alreadyStaged = (await git('diff', '--cached', '--name-only', '-z')).split('\0').filter(Boolean)
    if (alreadyStaged.some(path => !exactPaths.includes(path))) throw new Error('Unreviewed paths are staged; nothing committed')
    const temporary = await mkdtemp(join(tmpdir(), 'tlda-publication-paths-'))
    try {
      const pathspec = join(temporary, 'paths')
      await writeFile(pathspec, exactPaths.map(path => `:(literal)${path}`).join('\0') + '\0')
      await git('add', '--all', `--pathspec-from-file=${pathspec}`, '--pathspec-file-nul')
    } finally { await rm(temporary, { recursive: true, force: true }) }
    const allStaged = (await git('diff', '--cached', '--name-only', '-z')).split('\0').filter(Boolean)
    if (allStaged.some(path => !exactPaths.includes(path))) throw new Error('Unreviewed paths are staged; nothing committed')
  } else await git('add', '--all', '--', subdirectory)
  if (publicationTree) await verifyCommittedPublication((await git('write-tree')).trim())
  const staged = (await git('diff', '--cached', '--name-only', '--', subdirectory)).split('\n').filter(Boolean)
  if (staged.length === 0) {
    await verifyCommittedPublication()
    if (pendingCommit) {
      await git('push', remote, `HEAD:${branch}`)
      return { changed: false, files: 0, commit: pendingCommit, pushed: true }
    }
    return { changed: false, files: 0, commit: null, pushed: false }
  }
  if (pendingCommit && publicationRoot) throw new Error('The pending reviewed publication has additional changes; nothing committed or pushed')
  const stamp = revision ? `@${revision.slice(0, 7)}` : ''
  await git('commit', '--quiet', '--message', `Publish ${project}${stamp} to the class site${publicationRoot ? `\n\nTlda-Publication-Root: ${publicationRoot}` : ''}`)
  const commit = (await git('rev-parse', 'HEAD')).trim()
  await verifyCommittedPublication()
  if (!push) return { changed: true, files: staged.length, commit, pushed: false }
  await git('push', remote, `HEAD:${branch}`)
  return { changed: true, files: staged.length, commit, pushed: true }
}

/**
 * Put the staged tree on the preview box.
 *
 * The preview destination is not a git checkout, so none of the class-site
 * machinery above applies to it: nothing is committed, nothing is pushed to a
 * remote, and there is no second producer whose files a wholesale replacement
 * could delete. It is a directory on a Fly volume that one dumb file server
 * serves, and replacing it wholesale is the whole operation.
 *
 * TAR OVER `fly ssh console`, BECAUSE THE BOX HAS NO `rsync`. Measured on
 * tlda-pic-static 2026-09-21: `which rsync` finds nothing, `tar` and `node` are
 * present, and `fly ssh console -C` forwards stdin — a 261MB tree crossed in 32
 * seconds. Installing rsync would change the image every deployment shares, for
 * a transport that is already fast enough.
 *
 * THE SWAP IS SEPARATE FROM THE TRANSFER, so a connection that dies halfway
 * leaves the old site serving rather than half of the new one. The unpack lands
 * beside the served directory and only a rename puts it in front of anyone —
 * the same reason the server's own publication swaps rather than copying over
 * the top.
 */

/**
 * `fly ssh console -C` takes the remote command as ONE argument and splits it
 * itself, so a script reaching it has to survive that split. These scripts are
 * therefore written without a single quote in them and wrapped in single
 * quotes, and the directory is refused unless it is a plain path — the
 * alternative is nesting three levels of quoting through two parsers, which is
 * a thing that works until the day a path has a space in it.
 */
const PLAIN_PATH = /^\/[A-Za-z0-9._\-/]*$/

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`
}

function runShell(spawnImpl, command) {
  return new Promise((resolve, reject) => {
    // bash rather than sh for `pipefail`: without it the pipeline reports tar's
    // consumer and a producer that died mid-tree reads as a clean transfer.
    const child = spawnImpl('bash', ['-o', 'pipefail', '-c', command], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => resolve({ code, stdout, stderr }))
  })
}

function flyRemote(app, machine, script) {
  const target = `-a ${shellQuote(app)}${machine ? ` --machine ${shellQuote(machine)}` : ''}`
  return `fly ssh console ${target} -C ${shellQuote(`sh -lc '${script}'`)}`
}

export async function pushTreeToPreviewBox({ staging, app, machine, directory, spawnImpl = spawn }) {
  if (!PLAIN_PATH.test(directory)) {
    throw new Error(
      `the preview directory has to be a plain absolute path and ${JSON.stringify(directory)} is not. ` +
      'It is spliced into a shell command on the box, and this refuses rather than quoting it three times over.',
    )
  }
  const incoming = `${directory}.incoming`

  // THE PIPE IS A SHELL PIPE ON PURPOSE. Piping tar's stdout into `fly` from
  // node stalls: measured 2026-09-21, a 261MB tree reached 211MB and stopped,
  // twice, where the identical shell pipeline moved the same tree in 32
  // seconds. Whatever `fly ssh console` wants from its stdin, a real pipe
  // gives it and a node socket does not.
  const transfer = await runShell(spawnImpl,
    `tar czf - -C ${shellQuote(staging)} . | ` +
    flyRemote(app, machine, `rm -rf ${incoming} && mkdir -p ${incoming} && tar xzf - -C ${incoming}`),
  )
  if (transfer.code !== 0) {
    throw new Error(
      `the staged tree did not reach ${app}:${incoming} — the transfer exited ${transfer.code}. ` +
      `It said: ${transfer.stderr.trim() || transfer.stdout.trim() || '(nothing)'}. ` +
      `Nothing was swapped, so ${directory} is still serving what it was.`,
    )
  }

  // One rename in, one rename out, then the retired copy is dropped. The file
  // server resolves every request from the path and holds no directory handle,
  // so nothing is reading out of the tree being replaced.
  const swap = await runShell(spawnImpl, flyRemote(app, machine,
    `set -e; rm -rf ${directory}.previous; ` +
    `if [ -d ${directory} ]; then mv ${directory} ${directory}.previous; fi; ` +
    `mv ${incoming} ${directory}; ` +
    `rm -rf ${directory}.previous; ` +
    `echo SERVED; ls -A ${directory} | wc -l; du -sk ${directory} | cut -f1`,
  ))
  if (swap.code !== 0) {
    throw new Error(
      `the tree reached ${app} but was not put in front of the file server — fly exited ${swap.code}. ` +
      `It said: ${swap.stderr.trim() || swap.stdout.trim() || '(nothing)'}. ` +
      `${incoming} holds the transferred copy; ${directory} is whatever was there before.`,
    )
  }
  const lines = swap.stdout.split('\n').map(line => line.trim()).filter(Boolean)
  const marker = lines.indexOf('SERVED')
  const entries = Number(lines[marker + 1])
  const kilobytes = Number(lines[marker + 2])
  if (marker < 0 || !Number.isFinite(entries) || !Number.isFinite(kilobytes)) {
    throw new Error(
      `the swap on ${app} completed but said nothing countable about ${directory}, so this cannot report what is ` +
      `being served. It printed: ${JSON.stringify(swap.stdout.trim().slice(0, 400))}`,
    )
  }
  return { app, directory, entries, kilobytes }
}

/**
 * Which machine of the preview app to push to, resolved rather than assumed.
 *
 * `fly ssh console` without `--machine` picks one for you, and on an app that
 * has an edge process it picks the edge — a machine with no volume and no file
 * server, where the tree would land somewhere nothing serves and the publish
 * would still report success. So this asks, and refuses to guess when the
 * answer is not one machine.
 */
export async function resolvePreviewMachine(app, execFileImpl = execFileAsync) {
  const { stdout } = await execFileImpl('fly', ['machines', 'list', '-a', app, '--json'], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
  const machines = JSON.parse(stdout)
  const started = machines.filter(machine => machine.state === 'started')
  if (started.length === 1) return started[0].id
  if (started.length === 0) {
    throw new Error(
      `${app} has no started machine to publish to. ` +
      `It has ${machines.length}: ${machines.map(m => `${m.id} (${m.state})`).join(', ') || 'none at all'}.`,
    )
  }
  throw new Error(
    `${app} has ${started.length} started machines — ${started.map(m => `${m.id} (${m.region})`).join(', ')} — ` +
    'so which one serves the preview is not something this can pick. Name it with --to-preview-machine.',
  )
}
