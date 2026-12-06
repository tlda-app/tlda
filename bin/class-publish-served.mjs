// The explicit item refresh copies served builds and derives homework handouts
// from the exact revision recorded by the served master.
// Schedule readiness controls links; selecting an item here is the posting action.
import { tmpdir } from 'node:os'
import { reviewCourseItem, reconcileCourseItem } from './reviewed-course-item.mjs'
import { inFleetWriterContext } from '../shared/reviewed-writer.mjs'
import { publicationNeedsApproval } from '../shared/protected-sites.mjs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CONFIG_DIR, getActiveEnvName, getReadToken, getServerUrl } from '../shared/config.mjs'
import { daemonStateSuffix } from '../shared/daemon-socket-path.mjs'
import { assertNoWalkthrough } from '../shared/deck-workflow.mjs'
import { bookGit, bookSourceBindings, localMountedPath } from '../cli/lib/book-path.mjs'
import { acquireDestinationCheckoutLock, isPendingPublicationAhead, stagePublishedTree } from '../cli/lib/publish-class-site.mjs'
import { injectPublicationBridge } from '../server/lib/html-injector.mjs'
import { refreshPublishedSiteReader } from '../server/lib/publish-copy.mjs'
import { QUARTO_CONFIG_NAMES, declaredEntriesOfRevision } from '../server/lib/build-quarto-project.mjs'
import { assertCleanHandoutArchive } from '../server/lib/student-companions.mjs'
import { assertNoTeachingNotes, stripTeachingNotes } from '../shared/teaching-notes-strip.mjs'
import { classroomDeliveryCache, isHomeworkMaster, readClassroomDelivery, startClassroomDelivery } from '../server/lib/classroom-delivery.mjs'

function qmdRootPaths(documentRoots) {
  return new Set((Array.isArray(documentRoots) ? documentRoots : [])
    .map(root => typeof root === 'string' ? root : root?.path)
    .filter(root => typeof root === 'string' && /\.qmd$/i.test(root)))
}

export function resolveQmdProjectRoots(bindings, project) {
  const matched = bindings.filter(row => row.name === project)
  if (!matched.length) throw new Error(`No existing book binding for ${project}`)
  const roots = qmdRootPaths(matched.flatMap(row => row.documentRoots || []))
  if (!roots.size) throw new Error(`${project} has no declared QMD roots`)
  return { matched, roots }
}

/**
 * The book's declared membership and order: `book.chapters`, walked by
 * `declaredEntriesOfRevision`, at a committed revision so an unsettled edit
 * cannot reorder the published book. The bound index item's HEAD while it is
 * active; otherwise the book's `main`, where completing the index merged it.
 */
export function committedBookEntries(allBindings, bindings) {
  // The same book: an item's checkout is `<book>/_projects/<item>`, so items
  // under one `_projects/` belong to one book; outside that layout, the same
  // repository.
  const repository = row => {
    let dir
    try { dir = realpathSync(localMountedPath(row.sourceDir)) } catch { return null }
    if (basename(dirname(dir)) === '_projects') return dirname(dirname(dir))
    try { return realpathSync(resolve(dir, bookGit(dir, ['rev-parse', '--git-common-dir']).trim())) } catch { return null }
  }
  const book = repository(bindings[0])
  if (!book) throw new Error(`${bindings[0].name}'s bound checkout ${bindings[0].sourceDir} is not a readable Git checkout on this machine, so the book's chapter order cannot be read; nothing placed`)
  const declaresIndex = row => row.documentRoots.some(root => (typeof root === 'string' ? root : root?.path) === 'index.qmd')
  const index = allBindings.find(row => declaresIndex(row) && repository(row) === book)
  const { entries, revision } = declaredBookEntriesAt(localMountedPath((index || bindings[0]).sourceDir), index ? 'HEAD' : 'main')
  return { entries, revision, from: index ? index.name : 'main' }
}

/**
 * `book.chapters` as committed at `ref` in the checkout `sourceDir`, walked by
 * `declaredEntriesOfRevision`: what `refreshPublishedSiteReader` takes as
 * `bookEntries`. Any publisher that knows the book's index checkout can pass
 * it this way.
 */
export function declaredBookEntriesAt(sourceDir, ref = 'HEAD') {
  const revision = bookGit(sourceDir, ['rev-parse', '--verify', `${ref}^{commit}`]).trim()
  const configDir = mkdtempSync(join(tmpdir(), 'book-order-'))
  try {
    const present = bookGit(sourceDir, ['ls-tree', '--name-only', revision, '--', ...QUARTO_CONFIG_NAMES]).split('\n').filter(Boolean)
    for (const name of present) writeFileSync(join(configDir, name), bookGit(sourceDir, ['show', `${revision}:${name}`]))
    const entries = declaredEntriesOfRevision(configDir)
    if (!entries.length) throw new Error(`${sourceDir} at ${revision.slice(0, 12)} declares no book.chapters entries in ${present.join(', ') || 'any Quarto config'}; the book manifest cannot be ordered`)
    return { entries, revision }
  } finally {
    rmSync(configDir, { recursive: true, force: true })
  }
}

const git = (root, ...args) => execFileSync('git', ['-C', root, ...args], {
  encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
}).trim()

// A stage-only checkout may include pending local commits. Show the whole
// change from the observed remote ref, including those commits and the reader
// files the publisher generated after fetching the served inventory.
function stagedPublicationReview(target, remoteHead) {
  const tree = git(target, 'write-tree')
  const output = execFileSync('git', ['-C', target, 'diff-tree', '--no-commit-id',
    '--name-status', '--no-renames', '--ignore-submodules=none', '-r', '-z', remoteHead, tree], { maxBuffer: 64 * 1024 * 1024 })
  const fields = new TextDecoder('utf-8', { fatal: true }).decode(output).split('\0')
  fields.pop() // final NUL, including the empty diff
  const changes = []
  for (let i = 0; i < fields.length; i += 2) changes.push({ status: fields[i], path: fields[i + 1] })
  return { tree, changes }
}

function canDisplayPushAddress(address) {
  if (isAbsolute(address) || /^git@[\w.-]+:[\w./-]+$/.test(address)) return true
  if (!URL.canParse(address)) return false
  const url = new URL(address)
  if (!['https:', 'http:', 'file:', 'ssh:'].includes(url.protocol)) return false
  return !url.search && !url.hash && !url.password
    && (!url.username || (url.protocol === 'ssh:' && url.username === 'git'))
}

// Review errors may be shared. Leave paths, URLs and arbitrary inventory
// metadata out of them. Hash exactly the inventory string used for comparison.
function inventoryEvidence(inventory, fingerprint) {
  let sourceRevision = inventory.sourceRevision ?? null
  if (sourceRevision !== null && !(typeof sourceRevision === 'string' && /^[a-f0-9]{7,64}$/i.test(sourceRevision))) {
    sourceRevision = '[redacted]'
  }
  return {
    sourceRevision,
    files: inventory.files?.length ?? 0,
    homeworkInputs: inventory.homeworkInputs?.length ?? 0,
    fingerprintSha256: createHash('sha256').update(fingerprint).digest('hex'),
  }
}

function displayReviewRef(ref) {
  if (!ref) return null
  return /^refs\/heads\/[\w./-]+$/u.test(ref) && !ref.includes('//') ? ref : '[redacted]'
}

function readOptionalGitValue(root, ...args) {
  try { return git(root, ...args) } catch (error) {
    // --get-all and rev-parse --verify --quiet return 1 for a missing value.
    if (error.status === 1) return null
    throw error
  }
}

function staleReview(message, priorObservedAt, before, after) {
  return new Error(message + ' ' + JSON.stringify({
    producer: 'class-publish-served --stage-only', priorObservedAt, observedAt: new Date().toISOString(), before, after,
  }))
}

export async function runServedPublish(argv) {
  // Each phase's wall time goes to stderr, so a real post reports where its
  // minutes went without changing what stdout says.
  let mark = performance.now()
  const phase = name => {
    const now = performance.now()
    console.error(`timing ${name} ${((now - mark) / 1000).toFixed(2)}s`)
    mark = now
  }
  const [site, remote, ref, url, project, ...flags] = argv
  let staging
  let reviewRoot
  let releaseLock = null
  if (!site || !remote || !ref?.startsWith('refs/heads/') || !url || !project
    || flags.length > 1 || flags.some(flag => !['--dry-run', '--stage-only'].includes(flag))) {
    throw new Error('Invalid item refresh arguments; use class-publish')
  }
  const dryRun = flags.includes('--dry-run')
  const stageOnly = flags.includes('--stage-only')
  const guarded = !dryRun && !stageOnly && publicationNeedsApproval(url)
  if (guarded && !canDisplayPushAddress(url)) throw new Error('The push address cannot be reviewed safely')
  const environment = getActiveEnvName() || 'default'
  const readback = process.env.TLDA_COURSE_REVIEW_READBACK
  if (readback) {
    if (flags.length || !inFleetWriterContext()) throw new Error('Use the original supported writer for readback')
    return reconcileCourseItem({ id: readback, project, environment, destination: resolve(site), remote, ref, url })
  }
  const allBindings = bookSourceBindings(CONFIG_DIR, daemonStateSuffix(environment))
  const { matched: bindings, roots } = resolveQmdProjectRoots(allBindings, project)
  // Every post republishes the book's order, so read it before anything is fetched.
  const book = committedBookEntries(allBindings, bindings)
  console.log(`book order: ${book.entries.length} declared entries from ${book.from} at ${book.revision.slice(0, 12)}`)
  const base = getServerUrl(environment).replace(/\/$/, '')
  const headers = { authorization: `Bearer ${getReadToken()}` }
  const read = async path => {
    const response = await fetch(base + path, { headers })
    if (!response.ok) throw new Error(`${base}${path} answered HTTP ${response.status}: ${await response.text()}`)
    return response.json()
  }
  const projectInfoPath = `/api/projects/${encodeURIComponent(project)}?include=page-info`
  const record = await read(projectInfoPath)
  const servedRoots = qmdRootPaths(record.documentRoots)
  if (servedRoots.size !== roots.size || [...roots].some(root => !servedRoots.has(root))) {
    throw new Error(`${project}: served QMD roots differ from the existing binding. `
      + `The project API reported ${JSON.stringify(record.documentRoots ?? null)} at ${new Date().toISOString()}; `
      + `the local binding lists ${JSON.stringify([...roots])} as QMD roots.`)
  }
  const inventoryPath = `/api/projects/${encodeURIComponent(project)}/published-tree?tree=rendered&deriveHomework=1`
  const inventory = await read(inventoryPath)
  const inventoryObservedAt = stageOnly ? new Date().toISOString() : null
  if (!inventory.files?.length && !inventory.homeworkInputs?.length) throw new Error(`${project} has no served build to post`)
  phase('inventory')
  let files = inventory.files
  let pages = files.filter(file => /\.html?$/.test(file.path)).map(file => `static/book/${file.path}`)
  if (!pages.length && !inventory.homeworkInputs?.length) throw new Error(`${project} has no served HTML page`)
  const destination = resolve(site)
  try {
    if (guarded) {
      reviewRoot = await mkdtemp(join(tmpdir(), 'course-item-review-'))
    } else if (!dryRun && !stageOnly) {
      releaseLock = await acquireDestinationCheckoutLock(destination)
    }
    const before = { head: git(destination, 'rev-parse', 'HEAD'), branch: git(destination, 'symbolic-ref', 'HEAD') }
    const verifyDestination = ({ allowStaged = false } = {}) => {
      const dirty = !stageOnly && (allowStaged
        ? Boolean(git(destination, 'diff', '--name-only') || git(destination, 'ls-files', '--others', '--exclude-standard'))
        : Boolean(git(destination, 'status', '--porcelain')))
      if (git(destination, 'rev-parse', 'HEAD') !== before.head || git(destination, 'symbolic-ref', 'HEAD') !== before.branch
        || dirty || git(destination, 'remote', 'get-url', '--push', '--all', remote) !== url) {
        throw new Error('The selected publication checkout changed while fetching the build; nothing placed')
      }
      const advertised = git(destination, 'ls-remote', '--exit-code', url, ref).split('\n')
      const [remoteHead, remoteRef] = advertised[0]?.split('\t') || []
      const localReview = stageOnly && remoteHead
        && git(destination, 'merge-base', remoteHead, before.head) === remoteHead
      const pendingAhead = Boolean(remoteHead && isPendingPublicationAhead(destination, remoteHead, before.head))
      if (advertised.length !== 1 || remoteRef !== ref || (remoteHead !== before.head && !localReview && !pendingAhead)) {
        throw new Error('The selected publication destination moved while fetching the build; nothing placed')
      }
      return { remoteHead, pendingAhead }
    }
    const initialDestination = verifyDestination()
    const destinationObservedAt = stageOnly ? new Date().toISOString() : null
    phase('destination')
    const prepared = await stagePublishedTree({ serverUrl: base, project, files: inventory.files, headers, half: '' })
    staging = prepared.staging
    phase(`fetch(${inventory.files.length} files)`)
    const fingerprint = value => JSON.stringify({ files: (value.files || []).map(file => `${file.path}:${file.sha256}`).sort(), homeworkInputs: value.homeworkInputs || [] })
    if (fingerprint(await read(inventoryPath)) !== fingerprint(inventory)) {
      throw new Error(`${project}'s served build changed while being fetched; nothing placed`)
    }
    verifyDestination()
    phase('recheck')
    // The page's recorded revision, never the binding's current tip, supplies
    // the course generator. The public command and posting selection stay the same.
    for (const root of [...roots].filter(isHomeworkMaster)) {
      const master = inventory.homeworkInputs?.find(input => input.root === root)
      if (!master) throw new Error(`${project}: served homework master has no recorded build provenance`)
      const binding = bindings.find(row => row.documentRoots.some(value => (typeof value === 'string' ? value : value?.path) === root))
      const sourceDir = localMountedPath(binding.sourceDir)
      const gitDir = localMountedPath(bookGit(sourceDir, ['rev-parse', '--absolute-git-dir']).trim())
      const request = { cacheRoot: guarded ? join(reviewRoot, 'delivery') : classroomDeliveryCache(destination), project, root, gitDir,
        sourceRevision: master.sourceRevision, buildId: master.buildId }
      let checked = await readClassroomDelivery(request)
      if (!checked) {
        const started = performance.now()
        console.log(`Refresh ${project}: no checked classroom cache for ${root}; rendering the student page and download now`)
        try {
          checked = await startClassroomDelivery(request)
          console.log(`Refresh ${project}: classroom render completed in ${((performance.now() - started) / 1000).toFixed(1)} s`)
        } catch (error) {
          console.error(`Refresh ${project}: classroom render failed after ${((performance.now() - started) / 1000).toFixed(1)} s`)
          throw error
        }
      }
      await cp(checked.output, staging, { recursive: true, force: true })
      const archiveRel = join(dirname(root), 'handouts', `${basename(root, '.qmd')}-handout.zip`)
      assertCleanHandoutArchive(await readFile(join(staging, archiveRel)), archiveRel)
    }
    // Include the derived page, its actual resources and editable download in
    // the existing placement loop. The fetched inventory was checked above.
    if ([...roots].some(isHomeworkMaster)) {
      const { readdir } = await import('node:fs/promises')
      async function paths(dir, prefix = '') {
        const found = []
        for (const entry of await readdir(dir, { withFileTypes: true })) {
          const path = prefix ? `${prefix}/${entry.name}` : entry.name
          if (entry.isDirectory()) found.push(...await paths(join(dir, entry.name), path))
          else found.push({ path })
        }
        return found
      }
      files = await paths(staging)
      pages = files.filter(file => /\.html?$/.test(file.path)).map(file => `static/book/${file.path}`)
      verifyDestination()
    }
    phase('classroom')
    console.log(`Refresh ${project}: ${files.length} files from its served build${[...roots].some(isHomeworkMaster) ? ' and checked classroom handout' : '; no rendering'}`)
    for (const page of pages) console.log(`page ${page}`)
    if (dryRun) {
      console.log('dry run: served files fetched and verified; no source or website files changed, no commit or push')
    } else {
      let target = destination
      if (guarded) {
        target = join(reviewRoot, 'site')
        execFileSync('git', ['clone', '--quiet', '--no-local', '--no-checkout', '--', destination, target])
        git(target, 'checkout', '--quiet', '--detach', before.head)
      } else if (stageOnly) {
        const parent = join(dirname(destination), 'worktrees')
        await mkdir(parent, { recursive: true })
        target = await mkdtemp(join(parent, 'class-publish-'))
        git(destination, 'worktree', 'add', '--quiet', '--detach', target, before.head)
        console.log(`Review checkout: ${target}`)
      }
      const placed = files.map(file => `static/book/${file.path}`)
      for (const file of files) {
        const output = join(target, 'static/book', file.path)
        await mkdir(dirname(output), { recursive: true })
        await cp(join(staging, file.path), output)
        // Bridge (fold .library slides & unstretch figures) and strip presenter
        // notes, .discussion blocks, .agent-new spans, and non-tlda HTML comments
        // before anything is added.
        if (/\.html?$/i.test(file.path)) {
          const rawHtml = await readFile(output, 'utf8')
          const bridged = injectPublicationBridge(rawHtml)
          const { html, removed } = stripTeachingNotes(bridged)
          if (html !== rawHtml) await writeFile(output, html)
          if (removed) {
            console.log(`stripped ${removed} student-output annotation/note/comment item(s) from static/book/${file.path}`)
          }
        }
      }
      git(target, 'add', '--', ...placed)
      phase('place')
      const reader = await refreshPublishedSiteReader(target, { decorateFiles: pages, bookEntries: book.entries })
      phase('reader')
      const stripScript = process.env.CLASS_PUBLISH_STRIP
      const placedPages = placed.filter(path => /\.html?$/i.test(path))
      if (stripScript) {
        const absPages = placedPages.map(path => join(target, path))
        const strip = (...args) => execFileSync('python3', [stripScript, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
        process.stdout.write(strip('--strip', '--strip-notes', ...absPages))
        process.stdout.write(strip('--strip-site', target, ...roots))
        try {
          strip('--check', '--check-notes', ...absPages)
          strip('--check-site', target, ...roots)
        } catch {
          throw new Error('discussion/notes gate failed on the placed pages; nothing committed or pushed')
        }
        console.log(`discussion/notes gate: clean (${absPages.length} page(s))`)
      }
      for (const relPage of placedPages) {
        const checkedHtml = await readFile(join(target, relPage), 'utf8')
        assertNoWalkthrough(checkedHtml)
        assertNoTeachingNotes(checkedHtml, relPage)
      }
      for (const relZip of placed.filter(path => /-handout\.zip$/i.test(path))) {
        assertCleanHandoutArchive(await readFile(join(target, relZip)), relZip)
      }
      phase('gates')
      git(target, 'add', '--', ...placed, ...reader.files)
      const allowed = new Set([...placed, ...reader.files])
      const changed = git(target, 'diff', '--cached', '--name-only', '-z').split('\0').filter(Boolean)
      if (changed.some(file => !allowed.has(file)) || git(target, 'diff', '--name-only')) {
        throw new Error('Publication checkout changed outside the selected item and reader metadata; nothing committed or pushed')
      }
      if (guarded) {
        const bindingIdentity = rows => rows.map(({ sourceDir, documentRoots }) => ({ sourceDir, documentRoots }))
        return await reviewCourseItem({ target, destination, remote, ref, url, project, environment, documentRoots: [...servedRoots].sort(),
          inventory, before, pages, sourceBinding: bindingIdentity(bindings), remoteHead: initialDestination.remoteHead, acquireLock: acquireDestinationCheckoutLock,
          readInventory: () => read(inventoryPath),
          readDocumentRoots: async () => [...qmdRootPaths((await read(projectInfoPath)).documentRoots)].sort(),
          readBinding: () => bindingIdentity(resolveQmdProjectRoots(bookSourceBindings(CONFIG_DIR, daemonStateSuffix(environment)), project).matched),
        })
      }
      if (stageOnly) {
        const latestInventory = await read(inventoryPath)
        const priorInputs = fingerprint(inventory)
        const latestInputs = fingerprint(latestInventory)
        if (latestInventory.sourceRevision !== inventory.sourceRevision || latestInputs !== priorInputs) {
          throw staleReview('The served inputs changed during staging.', inventoryObservedAt,
            inventoryEvidence(inventory, priorInputs), inventoryEvidence(latestInventory, latestInputs))
        }
        const { remoteHead } = verifyDestination()
        const branchName = before.branch.slice('refs/heads/'.length)
        const configuredRef = readOptionalGitValue(destination, 'config', '--get-all', `branch.${branchName}.merge`)
        const reviewHead = readOptionalGitValue(target, 'rev-parse', '--verify', '--quiet', 'HEAD')
        if (remoteHead !== initialDestination.remoteHead || configuredRef !== ref || reviewHead !== before.head) {
          throw staleReview('The destination ref changed during staging.', destinationObservedAt,
            { requestedRef: displayReviewRef(ref), remoteHead: initialDestination.remoteHead, checkoutHead: before.head },
            { configuredRef: displayReviewRef(configuredRef), remoteHead, reviewHead })
        }
        // A review is routinely shared. Only record an address that can be
        // displayed intact without disclosing embedded transport credentials.
        if (canDisplayPushAddress(url)) {
          console.log('Staged publication review: ' + JSON.stringify({
            project, sourceEnvironment: environment, reportedSourceRevision: inventory.sourceRevision ?? null,
            inputFiles: inventory.files.map(({ path, sha256 }) => ({ path, sha256 })),
            homeworkInputs: (inventory.homeworkInputs || []).map(({ root, sourceRevision, buildId }) => ({ root, sourceRevision, buildId })),
            destination: { checkout: destination, remote, url, ref, remoteHead, checkoutHead: before.head },
            ...stagedPublicationReview(target, remoteHead),
          }))
        } else {
          console.log('Publication review unavailable: the configured push address cannot be displayed safely.')
        }
      }
      if (!changed.length) {
        if (!stageOnly) {
          const { remoteHead, pendingAhead } = verifyDestination({ allowStaged: true })
          if (pendingAhead && remoteHead === initialDestination.remoteHead && remoteHead !== before.head) {
            execFileSync('git', ['-C', target, '-c', 'http.postBuffer=524288000', 'push', remote, `HEAD:${ref}`], { stdio: 'inherit' })
            console.log(`Pushed pending publication commit(s) for ${project} via ${remote}`)
          } else {
            console.log('The served build is already posted; no changes')
          }
        } else {
          console.log('No new changes staged against the local checkout')
        }
      } else if (stageOnly) {
        console.log(`Staged ${changed.length} files; nothing committed or pushed`)
      } else {
        const { remoteHead, pendingAhead } = verifyDestination({ allowStaged: true })
        if (git(target, 'rev-parse', 'HEAD') !== before.head || git(target, 'symbolic-ref', 'HEAD') !== before.branch
          || git(target, 'remote', 'get-url', '--push', '--all', remote) !== url
          || remoteHead !== initialDestination.remoteHead
          || (remoteHead !== before.head && !pendingAhead)) {
          throw new Error('Publication destination changed after placement; nothing committed or pushed')
        }
        git(target, 'commit', '-m', `Post served ${project}`)
        execFileSync('git', ['-C', target, '-c', 'http.postBuffer=524288000', 'push', remote, `HEAD:${ref}`], { stdio: 'inherit' })
        phase('commit+push')
        console.log(`Pushed ${project} via ${remote}; not live until its Pages deploy is checked`)
      }
    }
  } finally {
    if (reviewRoot) await rm(reviewRoot, { recursive: true, force: true })
    if (staging) await rm(staging, { recursive: true, force: true })
    if (releaseLock) await releaseLock()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await runServedPublish(process.argv.slice(2))
  } catch (error) {
    console.error(`class-publish: ${error.message}`)
    process.exitCode = 1
  }
}
