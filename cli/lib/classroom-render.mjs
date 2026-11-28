import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import YAML from 'yaml'
import { metadataChainFor } from '../../shared/quarto-project-config.mjs'
import { scanQuartoConfigInputs } from '../../shared/qmd-doc-closure.mjs'
import { deriveCourseBookSpec } from '../../shared/course-book-spec.mjs'
import { qmdChunkSourcedFiles, qmdDeckRenderRoots } from '../../shared/qmd-deck-roots.mjs'
import { handoutDocumentReferences } from '../../server/lib/classroom-handout-references.mjs'

// The exact records classroom setup sends after rendering and linking.
export function classroomSetupRecords({ rendered, assignmentId, assignmentTitle, dueAt,
  solutionsDocKey, solutionsVersion, sourceDocKey, handoutDocKey, handoutFilter, solutionFilter }) {
  return {
    assignment: {
      id: assignmentId,
      title: assignmentTitle,
      dueAt,
      solutionsDocKey,
      ...(solutionsVersion ? { solutionsVersion } : {}),
      sourceDocKey,
      handoutDocKey,
      bookPageFile: rendered.solutionOutput,
      handoutFilter,
      solutionFilter,
    },
    template: {
      templateDocKey: sourceDocKey, templateFile: rendered.handoutSource, templateSourceFile: rendered.homeworkPath,
    },
  }
}

function readText(file) {
  return fs.readFileSync(file, 'utf8')
}

const QUARTO_CONFIG_FILE = /^_(?:quarto(?:[-.][^/]*)?|metadata)\.ya?ml$/

function copyFile(root, out, relativePath) {
  const source = path.join(root, relativePath)
  const destination = path.join(out, relativePath)
  fs.mkdirSync(path.dirname(destination), { recursive: true })
  fs.copyFileSync(source, destination)
}

// Staging dereferences links. Keep each spelling traversed before the copy
// erases it, including links in a resource's directory path.
function resourceProvenance(sourceRoot, resource) {
  const root = fs.realpathSync(sourceRoot)
  const namedRoot = path.resolve(sourceRoot)
  let current = path.normalize(resource)
  const paths = []
  for (;;) {
    if (paths.includes(current)) throw new Error(`project resource link cycle: ${[...paths, current].join(' -> ')}`)
    paths.push(current)
    const parts = current.split(path.sep)
    const index = parts.findIndex((_, i) => fs.lstatSync(path.join(root, ...parts.slice(0, i + 1))).isSymbolicLink())
    if (index < 0) return paths
    const link = path.join(root, ...parts.slice(0, index + 1))
    let target = path.resolve(path.dirname(link), fs.readlinkSync(link))
    if (target.startsWith(`${namedRoot}${path.sep}`)) target = path.join(root, path.relative(namedRoot, target))
    if (!target.startsWith(`${root}${path.sep}`)) throw new Error(`project resource escapes the source root: ${resource}`)
    current = path.join(path.relative(root, target), ...parts.slice(index + 1))
  }
}

function copyTree(root, out, relativePath, copiedFiles = null) {
  const source = path.join(root, relativePath)
  if (!fs.existsSync(source)) return false
  let copiedAny = false
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const child = path.join(relativePath, entry.name)
    if (entry.isDirectory()) copiedAny = copyTree(root, out, child, copiedFiles) || copiedAny
    else {
      copyFile(root, out, child)
      copiedFiles?.add(child)
      copiedAny = true
    }
  }
  return copiedAny
}

function flattenChapters(entries = [], found = []) {
  for (const entry of entries) {
    if (typeof entry === 'string') found.push(entry)
    else if (entry && typeof entry === 'object') {
      if (typeof entry.part === 'string') found.push(entry.part)
      flattenChapters(entry.chapters || [], found)
    }
  }
  return found
}

function qmdIncludes(source) {
  return [...source.matchAll(/\{\{<\s*include\s+([^>\s]+)\s*>\}\}/g)]
    .map(match => match[1].replace(/^['"]|['"]$/g, ''))
}

function includeClosure(root, start, { relativeOnly = false } = {}) {
  const pending = [start]
  const copied = new Set()
  while (pending.length) {
    const relativePath = pending.shift()
    if (copied.has(relativePath)) continue
    copied.add(relativePath)
    const source = readText(path.join(root, relativePath))
    const base = path.dirname(relativePath)
    for (const include of qmdIncludes(source)) {
      if (relativeOnly && include.startsWith('/')) continue
      pending.push(path.normalize(include.startsWith('/') ? include.slice(1) : path.join(base, include)))
    }
  }
  return [...copied].sort()
}

// The files handout derivation will carry out of the staged source project,
// read the way it reads them (handoutDocumentReferences): each document's
// images, includes, filters, header files and R literal loads, following
// included documents. The derivation walks the generated handout, which the
// master's chunks and includes survive into, so walking the master stages
// what it will look for. A reference that names nothing, or whose path as
// written leaves the course, is left for the derivation, which names it when
// it refuses. One that is inside the course as written but resolves outside it
// through a link is refused here by name, like a project resource: staging
// copies bytes, so the outside file would arrive as course content.
function handoutReferenceFiles(sourceRoot, start) {
  const root = path.resolve(sourceRoot)
  const realRoot = fs.realpathSync(root)
  const inside = relativePath => !relativePath.startsWith('..') && !path.isAbsolute(relativePath)
  const files = new Set()
  const take = relativePath => {
    if (!inside(relativePath)) return false
    const absolute = path.join(root, relativePath)
    if (!fs.existsSync(absolute)) return false
    const actual = fs.realpathSync(absolute)
    if (!actual.startsWith(`${realRoot}${path.sep}`)) {
      throw new Error(`handout reference escapes the source root through a link: ${relativePath} -> ${actual}`)
    }
    if (!fs.statSync(actual).isFile()) return false
    files.add(relativePath)
    return true
  }
  const pending = [start]
  const walked = new Set()
  while (pending.length) {
    const document = pending.shift()
    if (walked.has(document)) continue
    walked.add(document)
    const base = path.dirname(document)
    const beside = ref => path.normalize(path.join(base, ref))
    const fromRoot = ref => path.normalize(ref.replace(/^\/+/, ''))
    const refs = handoutDocumentReferences(readText(path.join(root, document)))
    for (const ref of new Set([...refs.images, ...refs.includes])) {
      const relativePath = ref.startsWith('/') ? fromRoot(ref) : beside(ref)
      if (take(relativePath) && refs.includes.includes(ref) && /\.qmd$/i.test(relativePath)) pending.push(relativePath)
    }
    for (const ref of refs.headers) take(fromRoot(ref))
    for (const ref of [...refs.filters, ...refs.rFiles]) take(beside(ref))
    for (const selection of refs.rDirectories) {
      const directory = beside(selection.dir)
      if (!inside(directory) || !fs.existsSync(path.join(root, directory))) continue
      const carries = name => (selection.allFiles || !name.startsWith('.')) && (!selection.pattern || selection.pattern.test(name))
      const walk = relativeDir => {
        for (const entry of fs.readdirSync(path.join(root, relativeDir), { withFileTypes: true })) {
          const relativePath = path.join(relativeDir, entry.name)
          if (entry.isDirectory()) {
            if (selection.recursive && (selection.allFiles || !entry.name.startsWith('.'))) walk(relativePath)
          } else if (carries(entry.name)) take(relativePath)
        }
      }
      walk(directory)
    }
  }
  files.delete(start)
  return [...files].sort()
}

// A course may reach one directory by two names: `chapters/shared` is a symlink to
// `../shared`. Quarto resolves an include through whichever name the including file
// used, and a project-absolute include (`/shared/x`) lands under the input file's own
// directory when a build renders that file as a single document, which is the link's
// name. Staging copies bytes and never links, so a file that belongs to a linked
// directory is staged under its real path and under every name that reaches it;
// otherwise a sibling the closure found only through the other name (`shared-style.qmd`,
// included by `shared-code.qmd`) is missing from the name the build asks for.
function withLinkedNames(sourceRoot, files) {
  const root = fs.realpathSync(sourceRoot)
  const within = absolute => absolute === root || absolute.startsWith(root + path.sep)
  const names = new Set(files)
  const links = new Map() // link directory -> the real directory it names, both relative to the root
  for (const file of files) {
    const parts = path.dirname(file).split(path.sep).filter(part => part && part !== '.')
    for (let depth = 1; depth <= parts.length; depth++) {
      const link = parts.slice(0, depth).join(path.sep)
      const absolute = path.join(sourceRoot, link)
      if (!fs.lstatSync(absolute).isSymbolicLink()) continue
      const real = fs.realpathSync(absolute)
      if (within(real)) links.set(link, path.relative(root, real))
    }
    const real = fs.realpathSync(path.join(sourceRoot, file))
    if (within(real)) names.add(path.relative(root, real))
  }
  for (const [link, target] of links) {
    for (const name of [...names]) {
      if (name.startsWith(target + path.sep)) names.add(path.join(link, name.slice(target.length + 1)))
    }
  }
  return [...names].sort()
}

// A directory beside a staged file may be a relative symlink to another directory
// of the course: `homework/data` is `../data`, and a script in `homework/` reads
// `data/x.csv` from its own directory. Staging copies bytes and never links, so a
// staged file under the link's target is also staged under the link's name; without
// that the script runs from the course checkout and fails from the extract. One pass
// over the names already staged, links resolving outside the course root or
// dangling are left alone, and nothing is staged that was not already staged.
function withSiblingDirectoryLinks(sourceRoot, files) {
  const root = fs.realpathSync(sourceRoot)
  const within = absolute => absolute === root || absolute.startsWith(root + path.sep)
  const names = new Set(files)
  const directories = new Set(files.map(file => path.dirname(file)))
  for (const directory of directories) {
    let entries
    try { entries = fs.readdirSync(path.join(sourceRoot, directory), { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (!entry.isSymbolicLink()) continue
      const absolute = path.join(sourceRoot, directory, entry.name)
      let real
      try {
        if (!fs.statSync(absolute).isDirectory()) continue
        real = fs.realpathSync(absolute)
      } catch { continue }
      if (!within(real)) continue
      const target = path.relative(root, real)
      if (!target) continue
      for (const file of files) {
        if (file.startsWith(target + path.sep)) names.add(path.join(directory, entry.name, file.slice(target.length + 1)))
      }
    }
  }
  return [...names].sort()
}

const MATH_HEADER_KEYS = ['html-math-method', 'include-in-header', 'header-includes']
const HEADER_BLOCK = /^[ \t]*include-in-header\s*:\s*\r?\n((?:[ \t]+-[^\n]*\r?\n?)+)/m
const HEADER_ITEM = /^[ \t]+-\s*(['"]?)([^'"\n]+)\1\s*$/

function hasMathHeader(metadata) {
  return Boolean(metadata) && MATH_HEADER_KEYS.some(key => Object.hasOwn(metadata, key))
}

function frontMatterOf(text) {
  const block = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1]
  if (!block) return null
  try { return YAML.parse(block) } catch { return null }
}

function sourceMetadataChain(sourceRoot, homeworkPath) {
  return metadataChainFor(sourceRoot, homeworkPath).map(relativePath => {
    try { return YAML.parse(readText(path.join(sourceRoot, relativePath))) } catch { return null }
  })
}

// The repository's existing HTML/live-html selection: when the only inherited
// format is live-html carrying both math keys, the input declares only html,
// and no input or project metadata declares a math header of its own, the
// live-html pair is mirrored into html. Anything else selects nothing here.
function declaredMathHeader(sourceRoot, sourceQuarto, homeworkPath) {
  const inheritedFormats = sourceQuarto?.format
  if (!inheritedFormats || typeof inheritedFormats !== 'object' || Array.isArray(inheritedFormats)) return null
  const liveHtml = inheritedFormats['live-html']
  if (!liveHtml || Object.keys(inheritedFormats).length !== 1) return null
  if (!Object.hasOwn(liveHtml, 'html-math-method') || !Object.hasOwn(liveHtml, 'include-in-header')) return null
  const masterFile = path.join(sourceRoot, homeworkPath)
  const frontMatter = fs.existsSync(masterFile) ? frontMatterOf(readText(masterFile)) : null
  const inputMetadata = [...sourceMetadataChain(sourceRoot, homeworkPath), frontMatter].filter(Boolean)
  const inputFormats = new Set(inputMetadata.flatMap(metadata => {
    if (metadata.format === undefined) return []
    if (typeof metadata.format === 'string') return [metadata.format]
    if (metadata.format && typeof metadata.format === 'object' && !Array.isArray(metadata.format)) return Object.keys(metadata.format)
    return [null]
  }))
  const explicitMathHeader = [sourceQuarto, ...inputMetadata].some(metadata =>
    hasMathHeader(metadata) || hasMathHeader(metadata?.format?.html))
  if (inputFormats.size !== 1 || !inputFormats.has('html') || explicitMathHeader) return null
  return {
    'html-math-method': structuredClone(liveHtml['html-math-method']),
    'include-in-header': structuredClone(liveHtml['include-in-header']),
  }
}

// File paths a document's front matter names for the render header. An item
// carrying a key names inline content, not a file, and is skipped.
function frontMatterHeaderFiles(text) {
  const block = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1]?.match(HEADER_BLOCK)?.[1]
  if (!block) return []
  const files = []
  for (const line of block.split('\n')) {
    const item = line.match(HEADER_ITEM)?.[2]?.trim()
    if (item && !item.includes(':') && !item.startsWith('{')) files.push(item)
  }
  return files
}

function scriptWrappedJavaScript(relativePath, content) {
  if (!/\.js$/i.test(relativePath) || content.trimStart().startsWith('<')) return content
  return `<script>\n${content}${content.endsWith('\n') ? '' : '\n'}</script>\n`
}

// The filters the source declares for this document's html render, in the
// layering Quarto applies them: the project's own list, the declared html
// format's list, then the `_metadata.yml` files above the document from the
// project root down to the document's directory. A path entry is carried as
// the fixture-relative file it names, resolved against the directory that
// declares it. A shortname keeps its declared spelling — Quarto resolves it
// through the extension manifest of the directory staged for it, searched
// upward from the document in the direct and organization-scoped layouts,
// the same scopes the document closure searches. One filter declared at two
// layers, or once by shortname and once by path into the same extension,
// runs once. Returns the written entries plus what to stage.
function declaredBookFilters(sourceRoot, sourceQuarto, homeworkPath) {
  const declared = []
  const push = (filters, baseDir) => {
    if (!Array.isArray(filters)) return
    for (const entry of filters) {
      if (typeof entry === 'string' && entry) declared.push({ entry, baseDir })
    }
  }
  push(sourceQuarto?.filters, '')
  const formats = sourceQuarto?.format
  const declaredHtml = formats && typeof formats === 'object' && !Array.isArray(formats)
    ? formats.html ?? (Object.keys(formats).length === 1 && formats['live-html'] ? formats['live-html'] : null)
    : null
  push(declaredHtml?.filters, '')
  const chain = metadataChainFor(sourceRoot, homeworkPath).reverse()
  for (const relativePath of chain) {
    let metadata = null
    try { metadata = YAML.parse(readText(path.join(sourceRoot, relativePath))) } catch { metadata = null }
    push(metadata?.format?.html?.filters, path.dirname(relativePath))
  }
  const extensionDirFor = short => {
    let dir = path.dirname(homeworkPath)
    for (;;) {
      const scope = dir === '.' ? '_extensions' : path.join(dir, '_extensions')
      const direct = path.join(scope, short)
      if (fs.existsSync(path.join(sourceRoot, direct))) return direct
      const scopePath = path.join(sourceRoot, scope)
      if (fs.existsSync(scopePath)) {
        for (const org of fs.readdirSync(scopePath)) {
          const scoped = path.join(scope, org, short)
          if (fs.existsSync(path.join(sourceRoot, scoped))) return scoped
        }
      }
      if (!dir || dir === '.') return null
      dir = path.dirname(dir)
    }
  }
  const written = []
  const stageFiles = []
  const stageTrees = []
  const seenFiles = new Set()
  const seenTrees = new Set()
  for (const { entry, baseDir } of declared) {
    if (!entry.includes('/') && !entry.endsWith('.lua')) {
      const extensionDir = extensionDirFor(entry)
      if (extensionDir) {
        if (seenTrees.has(extensionDir)) continue
        seenTrees.add(extensionDir)
        stageTrees.push(extensionDir)
      }
      if (!written.includes(entry)) written.push(entry)
      continue
    }
    const named = path.normalize(path.join(baseDir, entry))
    if (named.startsWith('..') || path.isAbsolute(named)) continue
    if (seenFiles.has(named)) continue
    if ([...seenTrees].some(tree => named === tree || named.startsWith(`${tree}/`))) continue
    seenFiles.add(named)
    if (fs.existsSync(path.join(sourceRoot, named))) {
      stageFiles.push(named)
      written.push(named)
    }
  }
  return { written, stageFiles, stageTrees }
}

// Bind the portable routing a derived document declares to the assignment
// being set up, in that document's front matter only, replacing the two
// existing top-level keys. The same replace-when-present discipline the
// student archive derivation applies; a document declaring neither key
// gains none.
function bindRoutingKeys(text, { server, assignmentId }) {
  const front = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[0]
  if (!front) return text
  const bound = front
    .replace(/^tlda-classroom-server[ \t]*:.*$/m, `tlda-classroom-server: "${server}"`)
    .replace(/^tlda-classroom-assignment[ \t]*:.*$/m, `tlda-classroom-assignment: "${assignmentId}"`)
  return bound === front ? text : bound + text.slice(front.length)
}

const LOCAL_KATEX_DIR = 'katex-assets/dist'

// Quarto's `katex` method with no local `url:` links the KaTeX stylesheet and
// script from a CDN at `katex@latest`. A page that names an outside origin
// cannot be carried into a private PDF, and `@latest` is not a version. A
// katex method without a local directory is pointed at the app's installed
// KaTeX instead, staged into the fixture the way a declared directory is.
// A directory the course declares is left alone.
function withLocalKatex(outDir, header, copiedFiles) {
  const method = header?.['html-math-method']
  const name = typeof method === 'string' ? method : method?.method
  if (name !== 'katex') return header
  const url = typeof method === 'object' ? method.url : null
  if (typeof url === 'string' && url && !/^[a-z][a-z0-9+.-]*:/i.test(url) && !url.startsWith('/')) return header
  const dist = path.dirname(createRequire(import.meta.url).resolve('katex/package.json')) + '/dist'
  const target = path.join(outDir, LOCAL_KATEX_DIR)
  for (const entry of ['katex.min.css', 'katex.min.js', 'fonts']) {
    fs.cpSync(path.join(dist, entry), path.join(target, entry), { recursive: true })
  }
  for (const file of fs.readdirSync(target, { recursive: true, withFileTypes: true })) {
    if (file.isFile()) copiedFiles.add(path.join(LOCAL_KATEX_DIR, path.relative(target, path.join(file.parentPath, file.name))))
  }
  return { ...header, 'html-math-method': { method: 'katex', url: `${LOCAL_KATEX_DIR}/` } }
}

// A rendered page that still links an outside KaTeX has no complete PDF.
function assertNoOutsideKatex(renderedPath) {
  const outside = readText(renderedPath).match(/(?:src|href)=["'](https?:\/\/[^"']*katex[^"']*)["']/i)?.[1]
  if (outside) {
    throw new Error(`${path.basename(renderedPath)} links ${outside}, which is outside the page output and cannot be carried into a PDF. Declare html-math-method: {method: katex, url: <local directory>} in the book.`)
  }
}

function writeRenderConfig(outDir, fixture, { filter = null, chapterPath = fixture.homeworkPath } = {}) {
  const filters = [...fixture.extensions, ...(fixture.carriedFilters || [])]
  // Keep the course metadata's position when the same filter is supplied by CLI.
  if (filter && !filters.includes(path.normalize(filter))) filters.push(filter)
  const html = {
    sidebar: false,
    filters,
    'callout-appearance': 'simple',
    'callout-icon': false,
    'embed-resources': false,
  }
  // A document declaring its own math header (the generated handout does)
  // keeps it; the carried course pair applies only where the document is silent.
  const chapterFile = path.join(outDir, chapterPath)
  const chapterMatter = fs.existsSync(chapterFile) ? frontMatterOf(readText(chapterFile)) : null
  const chapterExplicit = hasMathHeader(chapterMatter) || hasMathHeader(chapterMatter?.format?.html)
  if (fixture.carriedMathHeader && !chapterExplicit) {
    html['html-math-method'] = structuredClone(fixture.carriedMathHeader['html-math-method'])
    html['include-in-header'] = structuredClone(fixture.carriedMathHeader['include-in-header'])
  }
  const config = {
    project: {
      type: 'book',
      resources: fixture.projectResources,
    },
    book: {
      title: fixture.title,
      chapters: ['index.qmd', chapterPath],
      'page-navigation': false,
      'bread-crumbs': false,
    },
    format: { html },
    execute: {
      echo: false,
      message: false,
      warning: false,
      freeze: false,
    },
  }
  fs.writeFileSync(path.join(outDir, '_quarto.yml'), YAML.stringify(config))
}

/**
 * Copy one homework chapter out of a Quarto book into a self-contained fixture
 * directory, along with whatever course tooling the caller names.
 *
 * Nothing about a particular course is built in. `sourceRoot` is required, and
 * every filter, generator and extension is a path the caller supplies relative
 * to that root; a course that has none of them still produces a fixture.
 */
export function generateClassroomFixture({
  sourceRoot,
  outDir,
  homeworkPath = null,
  title = null,
  handoutGenerator = null,
  solutionFilter = null,
  supportFiles = [],
  extensions = [],
  routing = null,
} = {}) {
  if (!sourceRoot) throw new Error('sourceRoot is required')
  if (!outDir) throw new Error('outDir is required')
  const quartoPath = path.join(sourceRoot, '_quarto.yml')
  if (!fs.existsSync(quartoPath)) {
    throw new Error(`${sourceRoot} is not a Quarto book: no _quarto.yml`)
  }
  const sourceQuarto = YAML.parse(readText(quartoPath))
  const chapters = flattenChapters(sourceQuarto.book?.chapters || [])
  const selectedHomework = homeworkPath || chapters.find(chapter =>
    chapter.startsWith('homework/') && chapter.endsWith('.qmd') && !chapter.includes('/old/')
  )
  if (!selectedHomework) throw new Error('no homework chapter found in _quarto.yml')
  if (!fs.existsSync(path.join(sourceRoot, selectedHomework))) {
    throw new Error(`homework chapter not found in ${sourceRoot}: ${selectedHomework}`)
  }

  const tooling = [
    ['--handout-generator', handoutGenerator],
    ['--solution-filter', solutionFilter],
    ...supportFiles.map(file => ['--support-file', file]),
  ].filter(([, value]) => value)
  for (const [flag, relativePath] of tooling) {
    if (!fs.existsSync(path.join(sourceRoot, relativePath))) {
      throw new Error(`${flag} ${relativePath} does not exist under ${sourceRoot}`)
    }
  }

  fs.rmSync(outDir, { recursive: true, force: true })
  fs.mkdirSync(outDir, { recursive: true })

  const bookTitle = title || sourceQuarto.book?.title || path.basename(sourceRoot)
  const declaredResources = sourceQuarto.project?.resources ?? []
  const projectResources = typeof declaredResources === 'string' ? [declaredResources] : declaredResources
  if (!Array.isArray(projectResources)) throw new Error('project.resources must name literal files')
  const realSourceRoot = fs.realpathSync(sourceRoot)
  for (const resource of projectResources) {
    if (typeof resource !== 'string' || !resource || path.isAbsolute(resource) || resource.includes('\\')
      || resource.includes('\0') || /^[a-z][a-z0-9+.-]*:/i.test(resource) || /[*?\[\]{}!]/.test(resource)) {
      throw new Error(`project resource must name a literal project file: ${resource}`)
    }
    const from = path.resolve(sourceRoot, resource)
    if (!from.startsWith(`${path.resolve(sourceRoot)}${path.sep}`)) throw new Error(`project resource escapes the source root: ${resource}`)
    if (!fs.existsSync(from)) throw new Error(`project resource is absent: ${resource}`)
    const actual = fs.realpathSync(from)
    if (!actual.startsWith(`${realSourceRoot}${path.sep}`)) throw new Error(`project resource escapes the source root: ${resource}`)
    if (!fs.statSync(actual).isFile()) throw new Error(`project resource must name a literal project file: ${resource}`)
    // Staging copies links as regular files. Classify the original target
    // before that provenance is lost from the source project we will freeze.
    const provenance = [resource, path.relative(realSourceRoot, actual), ...resourceProvenance(sourceRoot, resource)]
    if (actual === fs.realpathSync(path.join(sourceRoot, selectedHomework))
      || provenance.some(file => /(?:^|[/. _-])solutions?(?:[/. _-]|$)/i.test(file))) {
      throw new Error(`project resource names an authored master or solution: ${resource}`)
    }
    if (provenance.some(file => /\.(?:qmd|md|rmd|html?)$/i.test(file))
      && /(?:^\s*:::+[^\n]*\b(?:callout-solution|solution)\b|\bclass\s*=\s*["'][^"']*\b(?:callout-solution|solution)\b)/mi.test(readText(actual))) {
      throw new Error(`project resource contains solution blocks: ${resource}`)
    }
  }
  const copiedFiles = new Set(['_quarto.yml', 'index.qmd'])
  fs.writeFileSync(path.join(outDir, 'index.qmd'), `---\ntitle: ${JSON.stringify(bookTitle)}\n---\n`)

  const includes = withLinkedNames(sourceRoot, includeClosure(sourceRoot, selectedHomework))
  const handoutReferences = withLinkedNames(sourceRoot, handoutReferenceFiles(sourceRoot, selectedHomework))
  for (const relativePath of withSiblingDirectoryLinks(sourceRoot, [
    ...projectResources,
    ...tooling.map(([, value]) => value),
    ...includes,
    ...handoutReferences,
  ])) {
    copyFile(sourceRoot, outDir, relativePath)
    copiedFiles.add(path.normalize(relativePath))
  }
  // The filters the book and the document's metadata chain declare for the
  // html render travel with the fixture: the generated render config below
  // replaces the book's config, so a declared filter named only there would
  // never fire. An extension filter carries its whole extension directory,
  // whose scripts and styles resolve beside the filter file.
  const carriedFilters = declaredBookFilters(sourceRoot, sourceQuarto, selectedHomework)
  for (const relativePath of carriedFilters.stageTrees) {
    copyTree(sourceRoot, outDir, relativePath, copiedFiles)
  }
  for (const relativePath of carriedFilters.stageFiles) {
    if (copiedFiles.has(relativePath)) continue
    copyFile(sourceRoot, outDir, relativePath)
    copiedFiles.add(relativePath)
  }
  // What the course's own configuration references for this document, as
  // the project sync computes it (scanQuartoConfigInputs): a filter named by
  // path inside an extension brings that extension's directory, whose
  // scripts and styles the filter loads. The configuration files themselves
  // stay behind: the render config written below replaces them.
  const configInputs = scanQuartoConfigInputs(sourceRoot, selectedHomework, { deriveCourseBookSpec, qmdDeckRenderRoots, qmdChunkSourcedFiles })
  for (const relativePath of configInputs.files) {
    const normalized = path.normalize(relativePath)
    if (QUARTO_CONFIG_FILE.test(path.basename(normalized)) || copiedFiles.has(normalized)) continue
    copyFile(sourceRoot, outDir, normalized)
    copiedFiles.add(normalized)
  }

  // The fixture's master is a derived copy: bind the routing keys it
  // declares to the assignment being set up before anything renders from
  // it, so neither a variant page nor the staged source project points at
  // the assignment the master was authored for. The source stays untouched.
  if (routing?.server && routing?.assignmentId) {
    const masterPath = path.join(outDir, selectedHomework)
    const masterText = readText(masterPath)
    const bound = bindRoutingKeys(masterText, routing)
    if (bound !== masterText) fs.writeFileSync(masterPath, bound)
  }

  const copiedExtensions = extensions.filter(name =>
    copyTree(sourceRoot, outDir, path.join('_extensions', name), copiedFiles)
  )
  const missingExtensions = extensions.filter(name => !copiedExtensions.includes(name))
  if (missingExtensions.length) {
    throw new Error(`--extension not found under ${sourceRoot}/_extensions: ${missingExtensions.join(', ')}`)
  }

  // The declared local math asset directory (the carried method's URL) is
  // staged with the fixture's copy tracking, so the setup pipeline retains it
  // both in the source project and, through the book output, in each variant.
  const carriedMathHeader = withLocalKatex(outDir, declaredMathHeader(sourceRoot, sourceQuarto, selectedHomework), copiedFiles)
  const mathUrl = carriedMathHeader?.['html-math-method']?.url
  if (typeof mathUrl === 'string' && mathUrl && !/^[a-z][a-z0-9+.-]*:/i.test(mathUrl) && !mathUrl.startsWith('/')) {
    const assetPath = mathUrl.replace(/\/+$/, '')
    if (assetPath && !assetPath.split('/').includes('..')) {
      copyTree(sourceRoot, outDir, assetPath, copiedFiles)
    }
  }

  const fixture = {
    sourceRoot,
    outDir,
    title: bookTitle,
    bookConfig: '_quarto.yml',
    projectResources,
    homeworkPath: selectedHomework,
    includeClosure: includes,
    handoutGenerator,
    solutionFilter,
    supportFiles: [...supportFiles],
    extensions: copiedExtensions,
    carriedFilters: carriedFilters.written,
    carriedMathHeader,
    copiedFiles: [...copiedFiles].sort(),
  }
  writeRenderConfig(outDir, fixture, { filter: fixture.solutionFilter })
  return fixture
}

/** Quarto's book search index: one entry per rendered page, carrying its text. */
const SEARCH_INDEX = 'search.json'

/** Copy a tree, taking the files a predicate accepts; returns what was taken. */
export function copyClassroomFiles(root, destinationRoot, includeFile) {
  const paths = []
  const collect = (prefix = '') => {
    for (const entry of fs.readdirSync(path.join(root, prefix), { withFileTypes: true })) {
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (entry.name === '.git' || entry.name === '.quarto') continue
        collect(relativePath)
      } else if (includeFile(relativePath)) {
        copyFile(root, destinationRoot, relativePath)
        paths.push(relativePath)
      }
    }
  }
  collect()
  return paths.sort()
}

/**
 * One rendered variant as its own project: that variant's page, the assets
 * every page shares, and nothing describing a page this project does not have.
 *
 * "Every other .html and its `_files/`" is not that exclusion. Quarto's book
 * search index is `search.json`, which is neither, and it is built from every
 * page the book rendered — so a project that deliberately omits the other
 * variant's page shipped an index describing it anyway. **An artifact whose
 * index describes a document the artifact does not carry is broken**, and it
 * would be equally broken if the absent page were a bibliography.
 *
 * So the index is rewritten to this project's own pages rather than copied.
 * Nothing here asks whether a page is a solution, and nothing is withheld:
 * Skip, 2026-09-12, *"i do want them to have access to stuff that is available
 * to them, i.e. solutions that have been handed back"*. Where a solutions
 * project is published its index goes with it and stays searchable.
 *
 * Dropping the file instead would leave the search box on the published page
 * fetching something that is not there.
 */
export function copyRenderedVariantProject(bookDir, destinationRoot, mainFile, otherHtmlFile) {
  const otherAssets = `${otherHtmlFile.slice(0, -path.extname(otherHtmlFile).length)}_files/`
  const copied = copyClassroomFiles(bookDir, destinationRoot, relativePath => {
    if (relativePath === mainFile) return true
    if (relativePath === otherHtmlFile) return false
    if (relativePath.startsWith(otherAssets)) return false
    return !relativePath.endsWith('.html')
  })
  const published = new Set(copied)
  if (published.has(SEARCH_INDEX)) {
    const indexPath = path.join(destinationRoot, SEARCH_INDEX)
    const entries = JSON.parse(readText(indexPath))
    const kept = entries.filter(entry => published.has(String(entry?.href ?? '').split('#')[0]))
    fs.writeFileSync(indexPath, `${JSON.stringify(kept)}\n`)
  }
  return copied
}

function runChild(command, args, { cwd, env, onOutput }) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { cwd, env, maxBuffer: 20 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout
        error.stderr = stderr
        reject(error)
      } else {
        resolve({ stdout, stderr })
      }
    })
    if (onOutput) {
      child.stdout?.on('data', chunk => onOutput(String(chunk)))
      child.stderr?.on('data', chunk => onOutput(String(chunk)))
    }
  })
}

/**
 * Quarto caches compiled Sass in a Deno KV database under `$HOME`, so a render
 * dies with `unable to open database file` wherever HOME is not writable — which
 * is every agent working under a permission fence. Redirecting HOME for the whole
 * process instead breaks tlda, whose own config lives under the real HOME, so the
 * writable HOME is given to the Quarto child only.
 */
function quartoEnv(outDir) {
  const home = path.join(outDir, '.quarto-home')
  fs.mkdirSync(home, { recursive: true })
  return { ...process.env, HOME: home }
}

async function renderVariant({ fixtureDir, inputFile, fixture, filter = null, metadata = [], outputFile, quartoBin, onOutput }) {
  writeRenderConfig(fixtureDir, fixture, { filter, chapterPath: inputFile })
  const metadataArgs = metadata.flatMap(entry => ['--metadata', entry])
  await runChild(quartoBin, ['render', inputFile, '--to', 'html', '--output', outputFile, ...metadataArgs], {
    cwd: fixtureDir,
    env: quartoEnv(fixtureDir),
    onOutput,
  })
  const renderedPath = path.join(fixtureDir, '_book', outputFile)
  if (!fs.existsSync(renderedPath)) {
    throw new Error(`Quarto did not produce ${renderedPath}`)
  }
  stageRenderedVariantAssets({
    fixtureDir, inputFile, renderedPath, outputFile,
    mathAssetDir: fixture.carriedMathHeader?.['html-math-method']?.url ?? null,
  })
  assertNoOutsideKatex(renderedPath)
  return renderedPath
}

export function stageRenderedVariantAssets({ fixtureDir, inputFile, renderedPath, outputFile, mathAssetDir = null }) {
  let html = readText(renderedPath)
  const variantStem = path.basename(outputFile, path.extname(outputFile))
  const sourceDir = path.join(fixtureDir, path.dirname(inputFile))
  const bookDir = path.dirname(renderedPath)
  const copied = new Map()

  // The one declared local math asset directory (the carried method's URL):
  // the render names it chapter-relative, which escapes the variant project
  // this page is staged into. Carry that directory, fonts included, into the
  // book output at the path the page names once the prefix is stripped, with
  // both resolved paths contained. No other reference is followed.
  const declaredMathDir = typeof mathAssetDir === 'string'
    && mathAssetDir && !/^[a-z][a-z0-9+.-]*:/i.test(mathAssetDir) && !mathAssetDir.startsWith('/')
    ? mathAssetDir.replace(/\/+$/, '') : null
  const mathSource = declaredMathDir && !declaredMathDir.split('/').includes('..')
    ? path.resolve(fixtureDir, declaredMathDir) : null
  const mathDestination = declaredMathDir && mathSource ? path.resolve(bookDir, declaredMathDir) : null
  const mathContained = Boolean(mathSource && mathDestination
    && mathSource.startsWith(`${path.resolve(fixtureDir)}${path.sep}`)
    && mathDestination.startsWith(`${path.resolve(bookDir)}${path.sep}`))
  let mathCopied = false
  const stageMathAssets = () => {
    if (mathCopied) return true
    if (!mathContained || !fs.existsSync(mathSource)) return false
    fs.cpSync(mathSource, mathDestination, { recursive: true })
    mathCopied = true
    return true
  }

  html = html.replace(/((?:src|href)=["'])([^"']+)(["'])/g, (match, before, reference, after) => {
    if (/^(?:\.\.\/)+site_libs\//.test(reference)) {
      return `${before}${reference.replace(/^(?:\.\.\/)+/, '')}${after}`
    }
    const cleanReference = reference.split(/[?#]/, 1)[0]
    if (declaredMathDir && /^(?:\.\.\/)+/.test(cleanReference)) {
      const stripped = cleanReference.replace(/^(?:\.\.\/)+/, '')
      if ((stripped === declaredMathDir || stripped.startsWith(`${declaredMathDir}/`)) && stageMathAssets()) {
        return `${before}${stripped}${reference.slice(cleanReference.length)}${after}`
      }
    }
    const filesMatch = cleanReference.match(/^([^/]+_files)(\/.*)?$/)
    if (!filesMatch) return match

    // Quarto moves a chapter's `_files` into the book output, except when knitr
    // caches a chunk (`cache: true`): the figures then stay beside the source.
    const sourceAssets = [path.join(bookDir, path.relative(fixtureDir, sourceDir), filesMatch[1]), path.join(sourceDir, filesMatch[1])]
      .find(candidate => fs.existsSync(candidate))
    if (!sourceAssets) return match
    let destinationName = copied.get(filesMatch[1])
    if (!destinationName) {
      destinationName = `${variantStem}_files`
      fs.cpSync(sourceAssets, path.join(bookDir, destinationName), { recursive: true })
      copied.set(filesMatch[1], destinationName)
    }
    return `${before}${destinationName}${reference.slice(filesMatch[1].length)}${after}`
  })
  fs.writeFileSync(renderedPath, html)
}

/**
 * Render the solution and handout variants of one homework chapter.
 *
 * The handout is produced by the course's own generator, which rewrites the
 * master source into a student version. There is no default generator: without
 * one there is no way to know which blocks hold solutions, and rendering the
 * master unchanged would publish them.
 *
 * `onProgress` is called with a short line per step and with each line the child
 * processes write. A Quarto render of a real chapter takes minutes; a caller that
 * passes nothing prints nothing, which reads as a hang.
 */
export async function renderHomeworkVariants({
  sourceRoot,
  outDir,
  homeworkPath = null,
  title = null,
  outputStem = null,
  quartoBin = 'quarto',
  handoutGenerator = null,
  solutionFilter = null,
  supportFiles = [],
  extensions = [],
  routing = null,
  onProgress = () => {},
} = {}) {
  if (!handoutGenerator) {
    throw new Error('a handout generator is required: pass --handout-generator <path relative to the homework root>')
  }
  onProgress({ step: 'fixture', message: `Collecting ${homeworkPath || 'the first homework chapter'} from ${sourceRoot}` })
  const fixture = generateClassroomFixture({
    sourceRoot, outDir, homeworkPath, title, handoutGenerator, solutionFilter, supportFiles, extensions, routing,
  })
  onProgress({ step: 'fixture', message: `${fixture.copiedFiles.length} files collected into ${outDir}` })

  const stem = outputStem || path.basename(fixture.homeworkPath, path.extname(fixture.homeworkPath))
  const solutionOutput = `${stem}-solution.html`
  const handoutOutput = `${stem}-handout.html`
  const onOutput = text => onProgress({ step: 'child', message: text, raw: true })

  onProgress({ step: 'solution', message: `Rendering solutions: ${fixture.homeworkPath} → ${solutionOutput}` })
  // The solutions variant is the master rendered with its solutions shown:
  // the same `--metadata withhold-solutions:false` override the server's
  // master-as-solutions build applies, so a carried filter that honors the
  // author's withholding declaration cannot empty this variant.
  const solutionHtml = await renderVariant({
    fixtureDir: outDir,
    inputFile: fixture.homeworkPath,
    fixture,
    filter: fixture.solutionFilter,
    metadata: ['withhold-solutions:false'],
    outputFile: solutionOutput,
    quartoBin,
    onOutput,
  })

  // The generator writes its own dependencies next to the handout it produces —
  // the course's `class.scss` and `solution-callout.lua` among them. Writing the
  // handout beside the master therefore makes the generator copy the file passed
  // as --solution-filter onto itself, which is a SameFileError and the end of the
  // run. It gets a directory of its own instead, the way the course's own
  // build-handouts.py stages every handout it builds.
  const masterDir = path.dirname(fixture.homeworkPath)
  const masterName = path.basename(fixture.homeworkPath)
  const handoutDir = path.join(masterDir, 'handouts', path.basename(masterName, path.extname(masterName)))
  const handoutSource = path.join(handoutDir, masterName)
  fs.mkdirSync(path.join(outDir, handoutDir), { recursive: true })

  // Relative includes travel beside the handout. Project-root includes and
  // their dependencies already occupy their original paths in the staged book.
  for (const member of includeClosure(outDir, fixture.homeworkPath, { relativeOnly: true })) {
    if (member === fixture.homeworkPath) continue
    const relativeToMaster = path.relative(masterDir, member)
    if (relativeToMaster.startsWith('..')) {
      throw new Error(`${fixture.homeworkPath} includes ${member}, which is outside ${masterDir}/ and cannot travel with the handout`)
    }
    const destination = path.join(outDir, handoutDir, relativeToMaster)
    fs.mkdirSync(path.dirname(destination), { recursive: true })
    fs.copyFileSync(path.join(outDir, member), destination)
  }

  // Support files the master resolves relative to its own directory travel
  // into the handout's directory at the same relative path, the way includes
  // do: the nested handout resolves them against its own directory. Files
  // outside the master's directory stay where the fixture put them.
  for (const supportFile of new Set([...fixture.supportFiles, ...fixture.projectResources])) {
    const relativeToMaster = path.relative(masterDir, supportFile)
    if (relativeToMaster.startsWith('..') || path.isAbsolute(relativeToMaster)) continue
    const destination = path.join(outDir, handoutDir, relativeToMaster)
    fs.mkdirSync(path.dirname(destination), { recursive: true })
    fs.copyFileSync(path.join(outDir, supportFile), destination)
  }

  onProgress({ step: 'handout-source', message: `Generating handout source with ${handoutGenerator}` })
  await runChild('python3', [fixture.handoutGenerator, fixture.homeworkPath, handoutSource], {
    cwd: outDir,
    env: process.env,
    onOutput,
  })

  // The student page is a different generated document from the portable
  // handout above: the generator's page-mode companion, written beside the
  // master at the normal homework path — the input the course's own book
  // filters are written for. Page mode writes no dependency copies beside
  // its output, so it can sit beside the master; the portable handout and
  // the pins taken from it stay exactly as they were.
  const webCompanion = path.join(masterDir, `${path.basename(masterName, path.extname(masterName))}.handout.qmd`)
  await runChild('python3', [fixture.handoutGenerator, '--web', fixture.homeworkPath, webCompanion], {
    cwd: outDir,
    env: process.env,
    onOutput,
  })

  // Header files the generated handout declares resolve beside that document,
  // at the paths its front matter names, from the copies staged at the fixture
  // root. A declared JavaScript file is wrapped in script tags in this derived
  // copy only, so its definitions execute instead of printing as page text;
  // an already-wrapped header travels byte-identical.
  const handoutText = readText(path.join(outDir, handoutSource))
  const fixtureRoot = path.resolve(outDir)
  const handoutRoot = path.resolve(outDir, handoutDir)
  for (const ref of [...new Set(frontMatterHeaderFiles(handoutText))]) {
    const staged = path.resolve(fixtureRoot, ref)
    const destination = path.resolve(handoutRoot, ref)
    if (staged !== fixtureRoot && !staged.startsWith(`${fixtureRoot}${path.sep}`)) continue
    if (destination !== handoutRoot && !destination.startsWith(`${handoutRoot}${path.sep}`)) continue
    if (!fs.existsSync(staged)) continue
    fs.mkdirSync(path.dirname(destination), { recursive: true })
    fs.writeFileSync(destination, scriptWrappedJavaScript(ref, readText(staged)))
  }

  onProgress({ step: 'handout', message: `Rendering handout: ${webCompanion} → ${handoutOutput}` })
  const handoutHtml = await renderVariant({
    fixtureDir: outDir,
    inputFile: webCompanion,
    fixture,
    filter: null,
    outputFile: handoutOutput,
    quartoBin,
    onOutput,
  })

  return {
    ...fixture,
    outDir,
    handoutHtml,
    solutionHtml,
    handoutSource,
    handoutOutput,
    solutionOutput,
    sourceFiles: fixture.copiedFiles.filter(file => file !== '_quarto.yml'),
  }
}
