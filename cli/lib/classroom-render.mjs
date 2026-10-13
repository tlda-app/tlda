import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'

function readText(file) {
  return fs.readFileSync(file, 'utf8')
}

function copyFile(root, out, relativePath) {
  const source = path.join(root, relativePath)
  const destination = path.join(out, relativePath)
  fs.mkdirSync(path.dirname(destination), { recursive: true })
  fs.copyFileSync(source, destination)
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

function includeClosure(root, start) {
  const pending = [start]
  const copied = new Set()
  while (pending.length) {
    const relativePath = pending.shift()
    if (copied.has(relativePath)) continue
    copied.add(relativePath)
    const source = readText(path.join(root, relativePath))
    const base = path.dirname(relativePath)
    for (const include of qmdIncludes(source)) {
      pending.push(path.normalize(path.join(base, include)))
    }
  }
  return [...copied].sort()
}

function writeRenderConfig(outDir, fixture, { filter = null, chapterPath = fixture.homeworkPath } = {}) {
  const filters = [...fixture.extensions]
  if (filter) filters.push(filter)
  const config = {
    project: {
      type: 'book',
      resources: fixture.scheduleResources,
    },
    book: {
      title: fixture.title,
      chapters: ['index.qmd', chapterPath],
    },
    format: {
      html: {
        filters,
        'callout-appearance': 'simple',
        'callout-icon': false,
        'embed-resources': false,
      },
    },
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
  const scheduleResources = (sourceQuarto.project?.resources || [])
    .filter(resource => /schedule/i.test(resource))
    .sort()
  const copiedFiles = new Set(['_quarto.yml', 'index.qmd'])
  fs.writeFileSync(path.join(outDir, 'index.qmd'), `---\ntitle: ${JSON.stringify(bookTitle)}\n---\n`)

  const includes = includeClosure(sourceRoot, selectedHomework)
  for (const relativePath of [
    ...scheduleResources,
    ...tooling.map(([, value]) => value),
    ...includes,
  ]) {
    copyFile(sourceRoot, outDir, relativePath)
    copiedFiles.add(relativePath)
  }
  const copiedExtensions = extensions.filter(name =>
    copyTree(sourceRoot, outDir, path.join('_extensions', name), copiedFiles)
  )
  const missingExtensions = extensions.filter(name => !copiedExtensions.includes(name))
  if (missingExtensions.length) {
    throw new Error(`--extension not found under ${sourceRoot}/_extensions: ${missingExtensions.join(', ')}`)
  }

  const fixture = {
    sourceRoot,
    outDir,
    title: bookTitle,
    bookConfig: '_quarto.yml',
    scheduleResources,
    homeworkPath: selectedHomework,
    includeClosure: includes,
    handoutGenerator,
    solutionFilter,
    supportFiles: [...supportFiles],
    extensions: copiedExtensions,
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

async function renderVariant({ fixtureDir, inputFile, fixture, filter = null, outputFile, quartoBin, onOutput }) {
  writeRenderConfig(fixtureDir, fixture, { filter, chapterPath: inputFile })
  await runChild(quartoBin, ['render', inputFile, '--to', 'html', '--output', outputFile], {
    cwd: fixtureDir,
    env: quartoEnv(fixtureDir),
    onOutput,
  })
  const renderedPath = path.join(fixtureDir, '_book', outputFile)
  if (!fs.existsSync(renderedPath)) {
    throw new Error(`Quarto did not produce ${renderedPath}`)
  }
  stageRenderedVariantAssets({ fixtureDir, inputFile, renderedPath, outputFile })
  return renderedPath
}

export function stageRenderedVariantAssets({ fixtureDir, inputFile, renderedPath, outputFile }) {
  let html = readText(renderedPath)
  const variantStem = path.basename(outputFile, path.extname(outputFile))
  const sourceDir = path.join(fixtureDir, path.dirname(inputFile))
  const bookDir = path.dirname(renderedPath)
  const copied = new Map()

  html = html.replace(/((?:src|href)=["'])([^"']+)(["'])/g, (match, before, reference, after) => {
    if (/^(?:\.\.\/)+site_libs\//.test(reference)) {
      return `${before}${reference.replace(/^(?:\.\.\/)+/, '')}${after}`
    }
    const cleanReference = reference.split(/[?#]/, 1)[0]
    const filesMatch = cleanReference.match(/^([^/]+_files)(\/.*)?$/)
    if (!filesMatch) return match

    const sourceAssets = path.join(bookDir, path.relative(fixtureDir, sourceDir), filesMatch[1])
    if (!fs.existsSync(sourceAssets)) return match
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
  onProgress = () => {},
} = {}) {
  if (!handoutGenerator) {
    throw new Error('a handout generator is required: pass --handout-generator <path relative to the homework root>')
  }
  onProgress({ step: 'fixture', message: `Collecting ${homeworkPath || 'the first homework chapter'} from ${sourceRoot}` })
  const fixture = generateClassroomFixture({
    sourceRoot, outDir, homeworkPath, title, handoutGenerator, solutionFilter, supportFiles, extensions,
  })
  onProgress({ step: 'fixture', message: `${fixture.copiedFiles.length} files collected into ${outDir}` })

  const stem = outputStem || path.basename(fixture.homeworkPath, path.extname(fixture.homeworkPath))
  const solutionOutput = `${stem}-solution.html`
  const handoutOutput = `${stem}-handout.html`
  const onOutput = text => onProgress({ step: 'child', message: text, raw: true })

  onProgress({ step: 'solution', message: `Rendering solutions: ${fixture.homeworkPath} → ${solutionOutput}` })
  const solutionHtml = await renderVariant({
    fixtureDir: outDir,
    inputFile: fixture.homeworkPath,
    fixture,
    filter: fixture.solutionFilter,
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

  // The handout keeps whatever `{{< include >}}` directives the master had, and
  // Quarto resolves those against the including file. They have to travel into
  // the handout's directory at the path the include names it by.
  for (const member of fixture.includeClosure) {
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
  for (const supportFile of fixture.supportFiles) {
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

  onProgress({ step: 'handout', message: `Rendering handout: ${handoutSource} → ${handoutOutput}` })
  const handoutHtml = await renderVariant({
    fixtureDir: outDir,
    inputFile: handoutSource,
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
