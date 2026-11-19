import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { injectFileAppSwitch } from '../server/lib/presentation-switch.mjs'
import { markAppReaderShell } from '../server/lib/app-link-access.mjs'
import { publishedAppRedirects } from '../server/lib/course-publication-build.mjs'
import { publicationDestinationConfig, renderPublishedShell } from '../server/lib/publish-copy.mjs'
import { CONFIG_DIR } from '../shared/config.mjs'

const block = /<!--tlda-file-app-switch-->[\s\S]*?<!--\/tlda-file-app-switch-->/g
const marker = /<meta\b[^>]*\bname=["']tlda-app-reader["'][^>]*>/gi
const hash = value => createHash('sha256').update(value).digest('hex')
export const siteGit = (root, ...args) => execFileSync('git', ['-C', root, ...args], {
  encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
}).trim()

/** Fingerprint the actual checkout, index, branch and selected push destination. */
export function appLinksSiteState(root, remote) {
  const index = siteGit(root, 'ls-files', '--stage', '-z')
  const files = new Map()
  for (const row of index.split('\0').filter(Boolean)) {
    const match = row.match(/^(\d+) ([a-f0-9]+) 0\t(.+)$/s)
    if (!match) throw new Error('Site index contains an unresolved entry')
    const file = match[3], path = join(root, file), stat = lstatSync(path)
    if (!stat.isFile() && !stat.isSymbolicLink()) throw new Error(`Unsupported tracked publication entry: ${file}`)
    const bytes = stat.isSymbolicLink() ? readlinkSync(path) : readFileSync(path)
    files.set(file, `${stat.mode & 0o777}:${hash(bytes)}`)
  }
  return {
    head: siteGit(root, 'rev-parse', 'HEAD'), branch: siteGit(root, 'symbolic-ref', 'HEAD'),
    mergeRef: siteGit(root, 'config', '--get-all', `branch.${siteGit(root, 'symbolic-ref', '--short', 'HEAD')}.merge`),
    url: siteGit(root, 'remote', 'get-url', '--push', '--all', remote),
    status: siteGit(root, 'status', '--porcelain', '--untracked-files=all'), index, files,
  }
}

const sameFiles = (left, right) => left.size === right.size
  && [...left].every(([file, value]) => right.get(file) === value)
const changedFiles = (left, right) => [...new Set([...left.keys(), ...right.keys()])]
  .filter(file => left.get(file) !== right.get(file)).join(', ') || 'none'

export function assertAppLinksState(root, remote, before) {
  const now = appLinksSiteState(root, remote)
  if (now.head !== before.head || now.branch !== before.branch || now.mergeRef !== before.mergeRef || now.url !== before.url
    || now.index !== before.index || now.status !== before.status || !sameFiles(now.files, before.files)) {
    throw new Error(`Publication inputs changed during App-link preparation: files ${changedFiles(before.files, now.files)}; HEAD ${before.head} -> ${now.head}; branch, index, status and destination also compared. Nothing committed or pushed`)
  }
}

/** Change only existing controls and the marker; never regenerate document metadata. */
export function preparePublishedAppLinks(root, remote) {
  const before = appLinksSiteState(root, remote)
  if (before.status) throw new Error('Site has local changes; App-link refresh requires a clean checkout')
  const text = file => {
    if (!before.files.has(file) || !lstatSync(join(root, file)).isFile()) {
      throw new Error(`App-link input is not an existing tracked ordinary file: ${file}`)
    }
    const bytes = readFileSync(join(root, file)), value = bytes.toString('utf8')
    if (hash(bytes) !== before.files.get(file).split(':')[1]) throw new Error(`Publication input changed while being read: ${file}`)
    if (!Buffer.from(value).equals(bytes)) throw new Error(`App-link input is not UTF-8: ${file}`)
    return value
  }
  const shell = text('app.html')
  // This operation preserves the fixed publication configuration verbatim. It
  // neither evaluates shell scripts nor substitutes the operator's config.
  const configs = [...shell.matchAll(/<script>window\.__TLDA_CONFIG__=([^<]*)<\/script>/g)]
  if (configs.length !== 1 || shell.includes('data-tlda-publication')) {
    throw new Error('App-link refresh requires the existing fixed reader configuration')
  }
  const config = JSON.parse(configs[0][1])
  if (config.pages !== 'files' || typeof config.basePath !== 'string' || !config.basePath
    || !config.database?.http || !config.store?.http) throw new Error('Installed reader configuration is incomplete or is not files mode')
  const manifest = JSON.parse(text('manifest.json'))
  const documents = Object.values(manifest.documents || {})
  if (documents.length !== 1 || typeof documents[0].classroomCourseId !== 'string'
    || !documents[0].classroomCourseId.trim()) throw new Error('Publication must declare one existing classroom document')
  const pages = JSON.parse(text('page-info.json'))
  if (!Array.isArray(pages) || !pages.length) throw new Error('Publication has no declared pages')
  const files = pages.map(page => page.file)
  const documentManifest = JSON.parse(text('document-manifest.json'))
  if (new Set(files).size !== files.length || documents[0].pages !== files.length
    || JSON.stringify(documents[0].pageFiles) !== JSON.stringify(files)
    || JSON.stringify(documentManifest.pages?.map(page => page.file)) !== JSON.stringify(files)) {
    throw new Error('Publication page inventories disagree; App-link refresh will not reconcile them')
  }
  const updates = new Map()
  for (const file of files) {
    if (typeof file !== 'string' || !/^static\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.html$/.test(file)
      || file.split('/').some(part => part === '.' || part === '..')) throw new Error(`Unsafe declared publication page: ${file}`)
    const source = text(file)
    if ([...source.matchAll(block)].length !== 1) throw new Error(`Expected one existing App-control block: ${file}`)
    const updated = injectFileAppSwitch(source, file, documents[0].classroomCourseId)
    if (source.replace(block, '') !== updated.replace(block, '')) throw new Error(`App-link refresh changed document or bridge bytes: ${file}`)
    if (updated !== source) updates.set(file, updated)
  }
  const redirects = publishedAppRedirects(files, {
    courseId: documents[0].classroomCourseId,
    hasStaticIndex: before.files.has('static/index.html'),
    hasBookIndex: before.files.has('static/book/index.html'),
  })
  for (const [appFile, stub] of redirects) {
    if (!before.files.has(appFile) || text(appFile) !== stub) updates.set(appFile, stub)
  }
  if ([...shell.matchAll(marker)].length > 1 || !shell.includes('</head>')) throw new Error('Reader shell has ambiguous marker placement')
  // Stamp the existing shell without reserializing config or rebasing assets.
  const tag = markAppReaderShell('</head>', config.pages, config.basePath, [config]).replace('</head>', '')
  const updatedShell = marker.test(shell) ? shell.replace(marker, tag) : shell.replace('</head>', `${tag}</head>`)
  if (shell.replace(marker, '') !== updatedShell.replace(marker, '')) throw new Error('App-link refresh changed the reader shell outside its marker')
  if (updatedShell !== shell) updates.set('app.html', updatedShell)
  assertAppLinksState(root, remote, before)
  return { before, updates, removals: new Set(), pages: files.length }
}

/**
 * Replace the reader shell with the destination's declared Classroom frontend.
 *
 * The destination is the one the site's own shell names: its configuration is
 * `<config>/publication/<name>`. Only a destination declaring `frontend:
 * classroom` changes; any other keeps the existing shell. The page and assets
 * come from the app checkout's existing `dist/`, built with relative asset
 * references so one build serves every base path. Nothing is built here.
 *
 * `assets/` becomes exactly that build: a file from an earlier build is removed,
 * and precompressed `.gz`/`.br` copies are not posted, since Pages serves
 * neither. Adding every build and deleting none is what took the course test
 * site past Pages' 1 GiB limit on 2026-11-09. Only the app page references
 * `assets/`, and it is replaced in the same commit.
 */
export async function prepareClassroomAppPage(root, plan, { app, configRoot = CONFIG_DIR }) {
  const shell = readFileSync(join(root, 'app.html'), 'utf8')
  const name = JSON.parse(shell.match(/<script>window\.__TLDA_CONFIG__=([^<]*)<\/script>/)[1]).name
  if (typeof name !== 'string' || !/^[A-Za-z0-9._-]+$/.test(name)) throw new Error('The site shell names no publication destination')
  const configDir = join(configRoot, 'publication', name)
  if (!existsSync(join(configDir, 'daemon.yaml'))) throw new Error(`The site shell names destination ${name}, but ${configDir}/daemon.yaml does not exist`)
  const config = await publicationDestinationConfig(configDir)
  if (config.frontend !== 'classroom') return { name, frontend: config.frontend || 'tlda', files: 0 }
  if (config.pages !== 'files' || !config.basePath) throw new Error(`Destination ${name} must declare pages: files and its basePath`)
  const dist = join(app, 'dist'), source = join(dist, 'classroom.html')
  if (!existsSync(source)) throw new Error(`${dist} holds no classroom.html; build it in ${app} with: VITE_BASE_PATH=./ pnpm exec vite build`)
  const page = readFileSync(source, 'utf8')
  const references = [...page.matchAll(/\b(?:src|href)=["']([^"']*)["']/g)].map(match => match[1])
  if (!references.some(reference => reference.startsWith('./assets/')) || references.some(reference => reference.startsWith('/assets/'))) {
    throw new Error(`${source} uses root-relative assets; build it in ${app} with: VITE_BASE_PATH=./ pnpm exec vite build`)
  }
  const updates = new Map([['app.html', renderPublishedShell(page, config)]])
  const walk = directory => readdirSync(join(dist, directory), { withFileTypes: true }).flatMap(entry => {
    const file = `${directory}/${entry.name}`
    if (entry.isDirectory()) return walk(file)
    return entry.isFile() && !/\.(?:map|gz|br)$/.test(file) && entry.name !== '.DS_Store' ? [file] : []
  })
  const built = new Set(walk('assets'))
  for (const file of built) {
    const bytes = readFileSync(join(dist, file))
    if (plan.before.files.get(file)?.split(':')[1] !== hash(bytes)) updates.set(file, bytes)
  }
  if (updates.get('app.html') === shell) updates.delete('app.html')
  for (const [file, value] of updates) plan.updates.set(file, value)
  const stale = [...plan.before.files.keys()].filter(file => file.startsWith('assets/') && !built.has(file))
  for (const file of stale) plan.removals.add(file)
  return { name, frontend: 'classroom', files: updates.size, removed: stale.length }
}

/** The existing publisher owns the destination; this branch stages exact paths. */
export function stagePublishedAppLinks(root, remote, plan) {
  assertAppLinksState(root, remote, plan.before)
  for (const [file, value] of plan.updates) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), value)
  }
  if (plan.updates.size) siteGit(root, 'add', '--', ...plan.updates.keys())
  if (plan.removals.size) siteGit(root, 'rm', '--quiet', '--', ...plan.removals)
  assertStagedAppLinks(root, remote, plan)
}

export function assertStagedAppLinks(root, remote, plan) {
  const now = appLinksSiteState(root, remote), expected = new Map(plan.before.files)
  for (const [file, value] of plan.updates) {
    expected.set(file, `${plan.before.files.get(file)?.split(':')[0] ?? 0o666 & ~process.umask()}:${hash(value)}`)
  }
  for (const file of plan.removals) expected.delete(file)
  const staged = siteGit(root, 'diff', '--cached', '--no-renames', '--name-only', '-z').split('\0').filter(Boolean).sort()
  if (now.head !== plan.before.head || now.branch !== plan.before.branch || now.mergeRef !== plan.before.mergeRef || now.url !== plan.before.url
    || !sameFiles(now.files, expected) || siteGit(root, 'diff', '--name-only')
    || siteGit(root, 'ls-files', '--others', '--exclude-standard')
    || JSON.stringify(staged) !== JSON.stringify([...plan.updates.keys(), ...plan.removals].sort())) {
    throw new Error(`Site changed during App-link staging: files ${changedFiles(expected, now.files)}; expected staged paths ${[...plan.updates.keys(), ...plan.removals].join(', ')}; actual staged paths ${staged.join(', ')}. Prepared diff retained, nothing committed or pushed`)
  }
}
