import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { parse as parseYaml, parseDocument } from 'yaml'
import { courseMainWorktree, coursePrimaryWorktree, courseScheduledSources } from '../../shared/course-book-spec.mjs'
import { courseItemPath } from '../../shared/course-item-role.mjs'
import { bookItemTitle, bookRootsFrom } from '../../shared/quarto-project-config.mjs'

const require = createRequire(import.meta.url)
const { classroomSubmissionMetadata } = require('../../extensions/tlda-classroom-positron/src/classroom-upload.js')

export const CLASSROOM_NEW_KINDS = ['deck', 'chapter', 'homework']

function git(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })
  if (result.status !== 0) {
    throw Object.assign(new Error(`git -C ${cwd} ${args.join(' ')} failed: ${(result.stderr || result.error?.message || '').trim()}`),
      { stderr: result.stderr || '' })
  }
  return result.stdout
}

function gitOk(cwd, args) {
  return spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).status === 0
}

/**
 * The deck format a new deck declares: tlda's own `tlda-revealjs` (this
 * repository's extensions/tlda-revealjs, installed in a course as
 * `_extensions/<org>/tlda/`), which supplies the RevealJS defaults tlda's
 * slides view expects and the course's math; else the one other Quarto
 * extension on `main` that contributes a revealjs format; else Quarto's own
 * `revealjs`. Read from the course rather than written into a template, so a
 * new deck carries no per-deck copy of its math or config.
 */
export function courseDeckFormat(mainDir) {
  const formats = []
  for (const path of git(mainDir, ['ls-tree', '-r', '--name-only', 'main', '--', '_extensions']).split('\n')) {
    const match = path.match(/^_extensions\/(?:([^/]+)\/)?([^/]+)\/_extension\.ya?ml$/)
    if (!match) continue
    let parsed
    try { parsed = parseYaml(git(mainDir, ['show', `main:${path}`])) } catch { continue }
    if (!parsed?.contributes?.formats?.revealjs) continue
    formats.push({ format: `${match[1] ? `${match[1]}/` : ''}${match[2]}-revealjs`, path, tlda: match[2] === 'tlda' })
  }
  const tlda = formats.filter(format => format.tlda)
  const candidates = tlda.length ? tlda : formats
  if (candidates.length > 1) {
    throw new Error(`Course main provides ${candidates.length} ${tlda.length ? 'tlda deck' : 'revealjs'} formats (${candidates.map(f => `${f.format} from ${f.path}`).join('; ')}); a new deck cannot pick one`)
  }
  return candidates[0]?.format || 'revealjs'
}

const quote = value => JSON.stringify(String(value))

function normalizeClassroomServerOrigin(rawValue, sourceLabel) {
  let parsed
  try {
    parsed = new URL(String(rawValue).trim())
  } catch {
    throw new Error(`${sourceLabel} declares invalid tlda-classroom-server ${JSON.stringify(rawValue)}: must be a complete http or https URL`)
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error(`${sourceLabel} declares invalid tlda-classroom-server ${JSON.stringify(rawValue)}: must be an http or https URL without credentials`)
  }
  return parsed.origin
}

function extractFrontMatterText(source) {
  const match = String(source).match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/)
  return match ? match[1] : null
}

/**
 * Derive the course's Classroom submission server (`tlda-classroom-server`)
 * from course `main`: project/homework metadata first, else the existing
 * homework masters on `main`. Refuses when none or multiple distinct servers
 * are declared rather than guessing or embedding deployment hostnames.
 */
export function courseClassroomServer(mainDir, quartoConfig = '_quarto.yml', mainRevision = null) {
  const rev = (mainRevision || git(mainDir, ['rev-parse', 'main']).trim()).slice(0, 12)
  for (const configPath of [quartoConfig, 'homework/_metadata.yml', 'homework/_metadata.yaml']) {
    if (!configPath || !gitOk(mainDir, ['cat-file', '-e', `main:${configPath}`])) continue
    let parsed
    try { parsed = parseYaml(git(mainDir, ['show', `main:${configPath}`])) } catch { continue }
    if (typeof parsed?.['tlda-classroom-server'] === 'string' && parsed['tlda-classroom-server'].trim()) {
      return normalizeClassroomServerOrigin(parsed['tlda-classroom-server'], `main:${configPath}`)
    }
  }
  const origins = new Map()
  if (gitOk(mainDir, ['cat-file', '-e', 'main:homework'])) {
    for (const file of git(mainDir, ['ls-tree', '-r', '--name-only', 'main', '--', 'homework']).split('\n')) {
      if (!file.endsWith('.qmd') || file.includes('/old/') || /\.(?:handout|solutions)\.qmd$/i.test(file)) continue
      const fmText = extractFrontMatterText(git(mainDir, ['show', `main:${file}`]))
      if (!fmText) continue
      let parsed
      try { parsed = parseYaml(fmText) } catch { continue }
      const raw = parsed?.['tlda-classroom-server']
      if (typeof raw !== 'string' || !raw.trim()) continue
      const origin = normalizeClassroomServerOrigin(raw, `main:${file}`)
      if (!origins.has(origin)) origins.set(origin, file)
    }
  }
  if (origins.size > 1) {
    const detail = [...origins.entries()].map(([origin, file]) => `${origin} (${file})`).join('; ')
    throw new Error(`Course main (${rev}) declares multiple tlda-classroom-server origins (${detail}); set a single tlda-classroom-server in ${quartoConfig} or homework/_metadata.yml`)
  }
  if (origins.size === 1) {
    return [...origins.keys()][0]
  }
  throw new Error(`Course main (${rev}) declares no tlda-classroom-server (checked ${quartoConfig}, homework/_metadata.yml, and homework/*.qmd); set tlda-classroom-server before scaffolding a homework`)
}

/**
 * Derive a new homework's `tlda-classroom-assignment` identifier from course
 * `main` conventions: if existing homeworks on `main` use `week<N>-homework`
 * and either `bin/schedule.json` links `[HW <N>](homework/<name>.html)` or the
 * homework's stem/title carries its number, emit `week<N>-homework`; otherwise
 * emit the canonical homework project name.
 */
export function courseHomeworkAssignmentId(mainDir, { name, title = null, assignmentId = null }) {
  if (assignmentId !== null && assignmentId !== undefined) {
    const trimmed = String(assignmentId).trim()
    if (!trimmed) throw new Error('--assignment cannot be empty')
    return trimmed
  }
  let usesWeekConvention = false
  if (gitOk(mainDir, ['cat-file', '-e', 'main:homework'])) {
    for (const file of git(mainDir, ['ls-tree', '-r', '--name-only', 'main', '--', 'homework']).split('\n')) {
      if (!file.endsWith('.qmd') || file.includes('/old/') || /\.(?:handout|solutions)\.qmd$/i.test(file)) continue
      const fmText = extractFrontMatterText(git(mainDir, ['show', `main:${file}`]))
      if (!fmText) continue
      let parsed
      try { parsed = parseYaml(fmText) } catch { continue }
      if (/^week\d+-homework$/.test(String(parsed?.['tlda-classroom-assignment'] || ''))) {
        usesWeekConvention = true
        break
      }
    }
  }
  if (usesWeekConvention) {
    if (gitOk(mainDir, ['cat-file', '-e', 'main:bin/schedule.json'])) {
      const scheduleRaw = git(mainDir, ['show', 'main:bin/schedule.json'])
      const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const linkRe = new RegExp(`\\[HW\\s+(\\d+)\\]\\(\\s*homework\\/${escapedName}(?:\\.html|\\.qmd)\\s*\\)`, 'i')
      const match = scheduleRaw.match(linkRe)
      if (match) return `week${Number(match[1])}-homework`
    }
    const stemMatch = name.match(/^(?:homework|hw)-?0*(\d+)$/i)
    if (stemMatch) return `week${Number(stemMatch[1])}-homework`
    if (title) {
      const titleMatch = String(title).match(/^HW\s*0*(\d+)\b/i)
      if (titleMatch) return `week${Number(titleMatch[1])}-homework`
    }
  }
  return name
}

/**
 * The book's chapter list with `path` added, as the course's own
 * `bin/new-item.py` adds a new item: at the end of the last part, before the
 * closing reference chapters; else at the end of the list. A homework the book
 * does not list gets no student page (the course's handout build is driven by
 * the chapter list), so a new one has to be in it to build.
 */
export function withBookChapter(configText, path) {
  const lines = configText.split(/(?<=\n)/)
  const listed = new RegExp(`^\\s*-\\s+${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`)
  if (lines.some(line => listed.test(line))) return configText
  let anchor = lines.findIndex(line => /^    -\s+(?:chapters\/chapter-programming-reference\.qmd|references\.qmd)\s*$/.test(line))
  if (anchor >= 0) {
    // The new entry joins the list of the entry directly above the anchor: the
    // last part's chapters when a part ends there, the top-level list when a
    // top-level entry (a homework, say) does. A deeper indent under a
    // top-level entry is a YAML continuation of that entry, not an item.
    const above = lines.slice(0, anchor).reverse().find(line => /^\s*-\s/.test(line))
    const indent = (above || lines[anchor]).match(/^\s*/)[0]
    lines.splice(anchor, 0, `${indent}- ${path}\n`)
    return lines.join('')
  }
  const document = parseDocument(configText)
  const chapters = document.getIn(['book', 'chapters'], true)
  if (!chapters?.items) throw new Error(`the course's book has no chapters list to add ${path} to`)
  chapters.add(document.createNode(path))
  return document.toString()
}

// The course's own setup chunk for its R helpers, as its `bin/new-item.py`
// writes it for each kind. Without it a new item's first chunk that calls a
// course helper fails, in tlda and in Positron alike.
// Loud when the library is missing: the silent `for (f in list.files(...))`
// sources nothing and lets the document fail later, at its first helper call.
const LOAD_CLASS_LIBRARY = [
  'library.files = sort(list.files("shared/qtm285base/R", pattern = "[.][Rr]$", full.names = TRUE))',
  'if (!length(library.files)) stop("class library missing at shared/qtm285base/R")',
  'for (f in library.files) source(f)',
]
const CLASS_LIBRARY_CHUNK = ['```{r}', '#| label: class-library', '#| cache: false', '#| include: false', ...LOAD_CLASS_LIBRARY, '```']
const CLASS_LIBRARY = {
  chapter: CLASS_LIBRARY_CHUNK,
  deck: ['::: {.hidden}', '', ...CLASS_LIBRARY_CHUNK, '', ':::'],
  homework: CLASS_LIBRARY_CHUNK,
}

/**
 * The slides profile's render list with a new deck added, as the course's
 * `bin/new-item.py` adds one: after the last entry of `project.render`. A deck
 * named `*-slides` is a chapter's companion and is not listed there.
 */
export function withSlidesRender(configText, path) {
  if (/-slides\.qmd$/.test(path)) return configText
  const lines = configText.split(/(?<=\n)/)
  const listed = new RegExp(`^\\s*-\\s+${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`)
  if (lines.some(line => listed.test(line))) return configText
  let insert = -1
  let inRender = false
  for (const [index, line] of lines.entries()) {
    if (/^  render:\s*$/.test(line)) { inRender = true; continue }
    if (!inRender) continue
    if (/^    -\s+\S+/.test(line)) insert = index + 1
    else if (line.trim() && !line.trimStart().startsWith('#')) break
  }
  if (insert < 0) {
    const document = parseDocument(configText)
    const render = document.getIn(['project', 'render'], true)
    if (!render?.items) throw new Error(`the course's slides profile has no project.render list to add ${path} to`)
    render.add(document.createNode(path))
    return document.toString()
  }
  lines.splice(insert, 0, `    - ${path}\n`)
  return lines.join('')
}

// A course whose library is generated at build time rather than tracked on
// main (qtm285-materials gitignores shared/qtm285base/R) gives its items their
// R setup through the shared code include instead.
const SHARED_CODE_INCLUDE = ['{{< include shared/shared-code.qmd >}}']
const hidden = lines => ['::: {.hidden}', '', ...lines, '', ':::']

/** Front matter, and the course's R setup where it has one: the course supplies config, includes and math. */
export function courseItemTemplate(kind, {
  title,
  deckFormat = 'revealjs',
  classLibrary = false,
  sharedCode = false,
  classroomServer = null,
  classroomAssignment = null,
}) {
  const lines = ['---', `title: ${quote(title)}`]
  if (kind === 'deck') lines.push(`format: ${deckFormat}`)
  if (kind === 'homework') {
    if (!classroomServer || !classroomAssignment) {
      throw new Error('homework template requires both classroomServer and classroomAssignment')
    }
    lines.push(
      `tlda-classroom-server: ${quote(classroomServer)}`,
      `tlda-classroom-assignment: ${quote(classroomAssignment)}`,
      // Every homework in the course withholds solutions; a new one starts closed.
      'withhold-solutions: true',
    )
  }
  // The course's release mark: a new item is not linked until it is ready.
  lines.push('ready: false', 'tlda-role: main', '---', '')
  if (classLibrary) lines.push(...CLASS_LIBRARY[kind], '')
  else if (sharedCode) lines.push(...(kind === 'deck' ? hidden(SHARED_CODE_INCLUDE) : SHARED_CODE_INCLUDE), '')
  if (kind === 'deck') lines.push(`# ${title}`, '')
  const text = lines.join('\n')
  if (kind === 'homework') {
    const parsed = classroomSubmissionMetadata(text)
    if (!parsed || parsed.server !== classroomServer || parsed.assignmentId !== classroomAssignment) {
      throw new Error(`generated homework submission header failed Positron metadata validation for ${classroomAssignment}`)
    }
  }
  return text
}

/**
 * Scaffold one course item: `<dir>/<name>.qmd` on a new branch `tlda/<name>`
 * from course `main`, checked out at `<course checkout>/_projects/<name>` (the
 * primary worktree, where the link guard looks for it), with
 * the template front matter committed. Every refusal happens before any write.
 *
 * The item must be on the schedule (`bin/schedule.json` at main names it as a
 * session's primary or links it from a row), unless `scheduling` says it is
 * deliberately `unscheduled` or a `backup`.
 */
export function scaffoldCourseItem({ courseDir, kind, name, title = null, scheduling = null, assignmentId = null, existing = false }) {
  if (!CLASSROOM_NEW_KINDS.includes(kind)) {
    throw new Error(`tlda classroom new takes ${CLASSROOM_NEW_KINDS.join(', ')}; got ${JSON.stringify(kind)}`)
  }
  if (assignmentId !== null && kind !== 'homework') {
    throw new Error(`--assignment applies only to homework items, not ${kind}`)
  }
  const path = courseItemPath(kind, name)
  const top = git(courseDir, ['rev-parse', '--show-toplevel']).trim()
  const mainDir = courseMainWorktree(top)
  if (!mainDir) throw new Error(`No worktree of ${top} has the course's main branch checked out (git -C ${top} worktree list shows none on main)`)
  const mainRevision = git(mainDir, ['rev-parse', 'main']).trim()
  const quartoConfig = ['_quarto.yml', '_quarto.yaml'].find(config => gitOk(mainDir, ['cat-file', '-e', `main:${config}`]))
  if (!quartoConfig) {
    throw new Error(`${mainDir} main (${mainRevision.slice(0, 12)}) has no _quarto.yml; tlda classroom new scaffolds items of a Quarto course`)
  }
  // --existing gives a source already on course main its own branch, checkout
  // and project, as a new item gets them, without writing a template over it.
  // The caller has already refused a project of this name.
  const onMain = gitOk(mainDir, ['cat-file', '-e', `main:${path}`])
  if (existing && !onMain) {
    throw new Error(`${path} is not on course main (${mainRevision.slice(0, 12)}); --existing gives a project to a source already there. Drop --existing to create it`)
  }
  if (!existing && onMain) {
    throw new Error(`${path} is already on course main (${mainRevision.slice(0, 12)}) and has no project yet; give it one with: tlda classroom new ${kind} ${name} --existing`)
  }
  const branch = `tlda/${name}`
  if (gitOk(mainDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])) {
    throw new Error(`Branch ${branch} already exists in ${mainDir}; the item has a project already`)
  }
  const worktree = join(coursePrimaryWorktree(top), '_projects', name)
  if (existsSync(worktree)) throw new Error(`${worktree} already exists; nothing was created`)
  // A copy written in some other item's checkout is the case this command
  // exists to prevent. For a new item the path is not on main, so any item
  // branch or checkout holding it holds a copy. For an existing one every
  // checkout from main holds main's copy, so only a diverged copy counts. Say
  // where instead of creating a second one.
  const mainBlob = onMain ? git(mainDir, ['rev-parse', `main:${path}`]).trim() : null
  const elsewhere = []
  for (const block of git(mainDir, ['worktree', 'list', '--porcelain']).split('\n\n')) {
    const dir = block.match(/^worktree (.+)$/m)?.[1]
    if (!dir || !existsSync(join(dir, path))) continue
    if (mainBlob && git(mainDir, ['hash-object', '--', join(dir, path)]).trim() === mainBlob) continue
    elsewhere.push(`checkout ${dir}`)
  }
  for (const ref of git(mainDir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/tlda/']).split('\n').filter(Boolean)) {
    if (!gitOk(mainDir, ['cat-file', '-e', `${ref}:${path}`])) continue
    if (mainBlob && git(mainDir, ['rev-parse', `${ref}:${path}`]).trim() === mainBlob) continue
    elsewhere.push(`branch ${ref}`)
  }
  if (elsewhere.length) {
    throw new Error(`${path} already exists outside its own project: ${elsewhere.join('; ')}. Move that copy to ${worktree} on ${branch}; do not create a second one`)
  }

  const scheduled = courseScheduledSources(mainDir)
  const dates = scheduled.get(path) || []
  if (scheduling !== null && !['unscheduled', 'backup'].includes(scheduling)) throw new Error(`Unknown scheduling ${JSON.stringify(scheduling)}`)
  if (dates.length && scheduling) {
    throw new Error(`--${scheduling} was given, but bin/schedule.json at main (${mainRevision.slice(0, 12)}) schedules ${path} on ${dates.join(', ')}`)
  }
  if (!dates.length && !scheduling) {
    const hasSchedule = gitOk(mainDir, ['cat-file', '-e', 'main:bin/schedule.json'])
    throw new Error(hasSchedule
      ? `bin/schedule.json at main (${mainRevision.slice(0, 12)}) names no session for ${path}: no session has it as primary and no row links ${path.replace(/\.qmd$/, '.html')}. `
        + 'Add it to the schedule on main first, or pass --unscheduled or --backup to say it deliberately has no session'
      : `Course main (${mainRevision.slice(0, 12)}) has no bin/schedule.json, so ${path} cannot be bound to a session; pass --unscheduled or --backup to say it deliberately has none`)
  }

  let inBookChapters = null
  if (kind === 'chapter' || kind === 'homework') {
    let parsedConfig
    try { parsedConfig = parseYaml(git(mainDir, ['show', `main:${quartoConfig}`])) } catch { parsedConfig = null }
    if (parsedConfig?.book) {
      inBookChapters = bookRootsFrom(parsedConfig).includes(path)
    }
  }
  // An existing source keeps its own front matter, title included: no
  // template, no assignment derivation, no template server.
  const frontMatterTitle = () => {
    const front = git(mainDir, ['show', `main:${path}`]).match(/^---\r?\n([\s\S]*?)\r?\n---/)
    try { return front ? (parseYaml(front[1])?.title ?? null) : null } catch { return null }
  }
  const itemTitle = title || (existing && frontMatterTitle()) || bookItemTitle(path)
  const classroomServer = kind === 'homework' && !existing ? courseClassroomServer(mainDir, quartoConfig, mainRevision) : null
  const classroomAssignment = kind === 'homework' && !existing
    ? courseHomeworkAssignmentId(mainDir, { name, title: itemTitle, assignmentId })
    : null
  const template = existing ? null : courseItemTemplate(kind, {
    title: itemTitle,
    deckFormat: kind === 'deck' ? courseDeckFormat(mainDir) : undefined,
    classLibrary: gitOk(mainDir, ['cat-file', '-e', 'main:shared/qtm285base/R']),
    sharedCode: gitOk(mainDir, ['cat-file', '-e', 'main:shared/shared-code.qmd']),
    classroomServer,
    classroomAssignment,
  })
  git(mainDir, ['worktree', 'add', '-b', branch, worktree, 'main'])
  const committed = []
  if (!existing) {
    mkdirSync(dirname(join(worktree, path)), { recursive: true })
    writeFileSync(join(worktree, path), template)
    committed.push(path)
  }
  if (inBookChapters === false) {
    writeFileSync(join(worktree, quartoConfig), withBookChapter(readFileSync(join(worktree, quartoConfig), 'utf8'), path))
    committed.push(quartoConfig)
  }
  let inSlidesRender = null
  if (kind === 'deck' && gitOk(mainDir, ['cat-file', '-e', 'main:_quarto-slides.yml'])) {
    const before = readFileSync(join(worktree, '_quarto-slides.yml'), 'utf8')
    const after = withSlidesRender(before, path)
    inSlidesRender = after === before
    if (!inSlidesRender) {
      writeFileSync(join(worktree, '_quarto-slides.yml'), after)
      committed.push('_quarto-slides.yml')
    }
  }
  if (committed.length) {
    git(worktree, ['add', '--', ...committed])
    git(worktree, ['commit', '-q', '-m', `classroom new: ${kind} ${path}${existing ? ' (existing on main)' : ''}`, '--', ...committed])
  }
  return {
    kind, name, path, title: itemTitle, branch, worktree, mainDir, mainRevision, existing,
    commit: git(worktree, ['rev-parse', 'HEAD']).trim(),
    scheduling: dates.length ? { dates } : { mode: scheduling },
    quartoConfig,
    inBookChapters,
    inSlidesRender,
    ...(kind === 'homework' ? { classroomServer, classroomAssignment } : {}),
  }
}
