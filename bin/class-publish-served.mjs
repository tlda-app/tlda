// The explicit item refresh copies served builds and derives homework handouts
// from the exact revision recorded by the served master.
// Schedule readiness controls links; selecting an item here is the posting action.
import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { CONFIG_DIR, getActiveEnvName, getReadToken, getServerUrl } from '../shared/config.mjs'
import { daemonStateSuffix } from '../shared/daemon-socket-path.mjs'
import { bookGit, bookSourceBindings, localMountedPath } from '../cli/lib/book-path.mjs'
import { stagePublishedTree } from '../cli/lib/publish-class-site.mjs'
import { refreshPublishedSiteReader } from '../server/lib/publish-copy.mjs'
import { stripTeachingNotes } from '../shared/teaching-notes-strip.mjs'
import { classroomDeliveryCache, isHomeworkMaster, readClassroomDelivery, startClassroomDelivery } from '../server/lib/classroom-delivery.mjs'

const [site, remote, ref, url, project, ...flags] = process.argv.slice(2)
const git = (root, ...args) => execFileSync('git', ['-C', root, ...args], {
  encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
}).trim()
let staging
try {
  if (!site || !remote || !ref?.startsWith('refs/heads/') || !url || !project
    || flags.length > 1 || flags.some(flag => !['--dry-run', '--stage-only'].includes(flag))) {
    throw new Error('Invalid item refresh arguments; use class-publish')
  }
  const environment = getActiveEnvName() || 'default'
  const bindings = bookSourceBindings(CONFIG_DIR, daemonStateSuffix(environment)).filter(row => row.name === project)
  if (!bindings.length) throw new Error(`No existing book binding for ${project}`)
  const roots = new Set(bindings.flatMap(row => row.documentRoots).map(root => typeof root === 'string' ? root : root?.path))
  if (!roots.size || [...roots].some(root => typeof root !== 'string' || !/\.qmd$/i.test(root))) {
    throw new Error(`${project} has no declared QMD roots`)
  }
  const base = getServerUrl(environment).replace(/\/$/, '')
  const headers = { authorization: `Bearer ${getReadToken()}` }
  const read = async path => {
    const response = await fetch(base + path, { headers })
    if (!response.ok) throw new Error(`${base}${path} answered HTTP ${response.status}: ${await response.text()}`)
    return response.json()
  }
  const record = await read(`/api/projects/${encodeURIComponent(project)}?include=page-info`)
  if (!roots.has(record.mainFile)) throw new Error(`${project}: served main file differs from its existing binding`)
  const inventoryPath = `/api/projects/${encodeURIComponent(project)}/published-tree?tree=rendered&deriveHomework=1`
  const inventory = await read(inventoryPath)
  if (!inventory.files?.length && !inventory.homeworkInputs?.length) throw new Error(`${project} has no served build to post`)
  let files = inventory.files
  let pages = files.filter(file => /\.html?$/.test(file.path)).map(file => `static/book/${file.path}`)
  if (!pages.length && !inventory.homeworkInputs?.length) throw new Error(`${project} has no served HTML page`)
  const destination = resolve(site)
  const before = { head: git(destination, 'rev-parse', 'HEAD'), branch: git(destination, 'symbolic-ref', 'HEAD') }
  const verifyDestination = () => {
    if (git(destination, 'rev-parse', 'HEAD') !== before.head || git(destination, 'symbolic-ref', 'HEAD') !== before.branch
      || git(destination, 'status', '--porcelain') || git(destination, 'remote', 'get-url', '--push', '--all', remote) !== url) {
      throw new Error('The selected publication checkout changed while fetching the build; nothing placed')
    }
    const advertised = git(destination, 'ls-remote', '--exit-code', url, ref).split('\n')
    const [remoteHead, remoteRef] = advertised[0]?.split('\t') || []
    const localReview = flags.includes('--stage-only') && remoteHead
      && git(destination, 'merge-base', remoteHead, before.head) === remoteHead
    if (advertised.length !== 1 || remoteRef !== ref || (remoteHead !== before.head && !localReview)) {
      throw new Error('The selected publication destination moved while fetching the build; nothing placed')
    }
  }
  verifyDestination()
  const prepared = await stagePublishedTree({ serverUrl: base, project, files: inventory.files, headers, half: '' })
  staging = prepared.staging
  const fingerprint = value => JSON.stringify({ files: (value.files || []).map(file => `${file.path}:${file.sha256}`).sort(), homeworkInputs: value.homeworkInputs || [] })
  if (fingerprint(await read(inventoryPath)) !== fingerprint(inventory)) {
    throw new Error(`${project}'s served build changed while being fetched; nothing placed`)
  }
  verifyDestination()
  // The page's recorded revision, never the binding's current tip, supplies
  // the course generator. The public command and posting selection stay the same.
  for (const root of [...roots].filter(isHomeworkMaster)) {
    const master = inventory.homeworkInputs?.find(input => input.root === root)
    if (!master) throw new Error(`${project}: served homework master has no recorded build provenance`)
    const binding = bindings.find(row => row.documentRoots.some(value => (typeof value === 'string' ? value : value?.path) === root))
    const sourceDir = localMountedPath(binding.sourceDir)
    const gitDir = localMountedPath(bookGit(sourceDir, ['rev-parse', '--absolute-git-dir']).trim())
    const request = { cacheRoot: classroomDeliveryCache(destination), project, root, gitDir,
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
  console.log(`Refresh ${project}: ${files.length} files from its served build${[...roots].some(isHomeworkMaster) ? ' and checked classroom handout' : '; no rendering'}`)
  for (const page of pages) console.log(`page ${page}`)
  if (flags.includes('--dry-run')) {
    console.log('dry run: served files fetched and verified; no source or website files changed, no commit or push')
  } else {
    let target = destination
    if (flags.includes('--stage-only')) {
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
      // Presenter notes and .discussion blocks are the author's, never the
      // students'. A build may have carried them (a deck keeps its notes for
      // the presenter view), so every posted page is stripped here, on every
      // run, before anything is added.
      if (/\.html?$/i.test(file.path)) {
        const { html, removed } = stripTeachingNotes(await readFile(output, 'utf8'))
        if (removed) {
          await writeFile(output, html)
          console.log(`stripped ${removed} presenter note / .discussion block(s) from static/book/${file.path}`)
        }
      }
    }
    // The course's own strip and gate, when its publisher names one
    // (CLASS_PUBLISH_STRIP), run on the placed bytes too, before anything is
    // added, so the review checkout of `--stage-only` and the commit of a real
    // post are the same bytes. The course's publisher used to strip only in
    // its stage-only branch: on 2026-11-14 the stage of nsw-precision-nov05 was
    // clean and the real post (site commit d554964, reverted) carried 7 notes
    // asides and 26 discussion blocks. A caller that names none is still
    // stripped, above.
    const stripScript = process.env.CLASS_PUBLISH_STRIP
    if (stripScript) {
      const placedPages = placed.filter(path => /\.html?$/i.test(path)).map(path => join(target, path))
      const strip = (...args) => execFileSync('python3', [stripScript, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
      process.stdout.write(strip('--strip', '--strip-notes', ...placedPages))
      process.stdout.write(strip('--strip-site', target, ...roots))
      try {
        strip('--check', '--check-notes', ...placedPages)
        strip('--check-site', target, ...roots)
      } catch {
        throw new Error('discussion/notes gate failed on the placed pages; nothing committed or pushed')
      }
      console.log(`discussion/notes gate: clean (${placedPages.length} page(s))`)
    }
    git(target, 'add', '--', ...placed)
    const reader = await refreshPublishedSiteReader(target, { decorateFiles: pages })
    if (reader.files.length) git(target, 'add', '--', ...reader.files)
    const allowed = new Set([...placed, ...reader.files])
    const changed = git(target, 'diff', '--cached', '--name-only', '-z').split('\0').filter(Boolean)
    if (changed.some(file => !allowed.has(file)) || git(target, 'diff', '--name-only')) {
      throw new Error('Publication checkout changed outside the selected item and reader metadata; nothing committed or pushed')
    }
    if (!changed.length) console.log('The served build is already posted; no changes')
    else if (flags.includes('--stage-only')) console.log(`Staged ${changed.length} files; nothing committed or pushed`)
    else {
      if (git(target, 'rev-parse', 'HEAD') !== before.head || git(target, 'symbolic-ref', 'HEAD') !== before.branch
        || git(target, 'remote', 'get-url', '--push', '--all', remote) !== url
        || git(target, 'ls-remote', '--exit-code', url, ref) !== `${before.head}\t${ref}`) {
        throw new Error('Publication destination changed after placement; nothing committed or pushed')
      }
      git(target, 'commit', '-m', `Post served ${project}`)
      execFileSync('git', ['-C', target, '-c', 'http.postBuffer=524288000', 'push', remote, `HEAD:${ref}`], { stdio: 'inherit' })
      console.log(`Posted ${project} via ${remote}`)
    }
  }
} catch (error) {
  console.error(`class-publish: ${error.message}`)
  process.exitCode = 1
} finally {
  if (staging) await rm(staging, { recursive: true, force: true })
}
