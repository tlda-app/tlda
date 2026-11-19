import { execFile } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { unzipSync } from 'fflate'
import { assertNoSolutionLeak } from '../../shared/solution-pages.mjs'
import { assertNoTeachingNotes, stripTeachingNotes } from '../../shared/teaching-notes-strip.mjs'

const execFileAsync = promisify(execFile)
const require = createRequire(import.meta.url)
const { classroomSubmissionMetadata } = require('../../extensions/tlda-classroom-positron/src/classroom-upload.js')

// What a homework hands a student besides its page, and the checks that keep
// the page and the download clean. The course decides what the download is and
// how its teaching notes are stripped (`bin/build-handouts.py`,
// `bin/strip-discussion.py`, `bin/check-macros-defined.mjs`); the build runs
// those where the course has them, and refuses a student artifact that still
// carries a solution, a `.discussion` block or an editor source-line marker.

const courseScript = (projectDir, file) => existsSync(join(projectDir, 'bin', file))

async function runCourseScript(projectDir, command, args, label) {
  try {
    return await execFileAsync(command, args, { cwd: projectDir, maxBuffer: 32 * 1024 * 1024 })
  } catch (error) {
    const said = `${error?.stdout || ''}${error?.stderr || ''}`.trim()
    throw new Error(`[qmd] ${label}: exited ${error?.code ?? 'abnormally'}${said ? `:\n${said}` : ''}`)
  }
}

/**
 * The course's undefined-macro check, on one root. Its pre-render form checks
 * only the book's chapter list, and a deck or an item outside that list --
 * every course item project's own root -- was never checked, so an undefined
 * macro rendered as literal text with a clean build.
 */
export async function checkCourseMacros(projectDir, root) {
  if (!courseScript(projectDir, 'check-macros-defined.mjs') || !/\.(?:qmd|md)$/i.test(root)) return false
  await runCourseScript(projectDir, process.execPath, ['bin/check-macros-defined.mjs', root], `${root}: undefined macro check`)
  return true
}

// A fenced div's class, in either form: `::: {.solution ...}` or `::: solution`.
const SOLUTION_DIV = /^\s*:::+\s*(?:\{[^}\n]*(?<![\w-])\.(?:callout-solution|solution)(?![\w-])|(?:callout-solution|solution)(?![\w-]))/m
const DISCUSSION_DIV = /^\s*:::+\s*(?:\{[^}\n]*(?<![\w-])\.discussion(?![\w-])|discussion(?![\w-]))/m
const SOURCE_MARKER = /<!--tlda:\d+|data-tlda-line=/
const DISCUSSION_HTML = /\bclass=["'][^"']*(?<![\w-])discussion(?![\w-])/i
const TEXT_ENTRY = /\.(?:qmd|md|rmd|r|html?|txt)$/i

function findPackagedHomeworkQmd(entries, label) {
  const stemMatch = basename(String(label || '')).match(/^(.+)-handout\.zip$/i)
  const stem = stemMatch ? stemMatch[1] : null
  const qmdNames = Object.keys(entries).filter(name =>
    /\.qmd$/i.test(name)
    && !/(?:^|\/)(?:shared|\.support)\//i.test(name)
    && !/\.qmd\.support\//i.test(name),
  )
  if (stem) {
    const exact = qmdNames.find(name => name === `${stem}/${stem}.qmd` || name === `${stem}.qmd`)
      || qmdNames.find(name => basename(name, '.qmd') === stem)
    if (exact) return exact
  }
  return qmdNames.length === 1 ? qmdNames[0] : null
}

/** Refuse a student download that carries forbidden content or lacks valid submission metadata. */
export function assertCleanHandoutArchive(bytes, label) {
  let entries
  try {
    entries = unzipSync(new Uint8Array(bytes), { filter: entry => TEXT_ENTRY.test(entry.name) })
  } catch (error) {
    throw new Error(`${label}: the handout archive cannot be read: ${error?.message || error}`)
  }
  const found = []
  for (const [name, data] of Object.entries(entries)) {
    const text = Buffer.from(data).toString('utf8')
    if (SOLUTION_DIV.test(text) || /\bclass=["'][^"']*\b(?:callout-solution|solution-header)\b/i.test(text)) found.push(`${name}: a solution block`)
    if (DISCUSSION_DIV.test(text) || DISCUSSION_HTML.test(text)) found.push(`${name}: a .discussion block`)
    if (SOURCE_MARKER.test(text)) found.push(`${name}: editor source-line markers`)
  }
  const rootQmd = findPackagedHomeworkQmd(entries, label)
  if (!rootQmd) {
    found.push('missing packaged homework .qmd')
  } else {
    const rootText = Buffer.from(entries[rootQmd]).toString('utf8')
    let metadata = null
    let invalidError = null
    try {
      metadata = classroomSubmissionMetadata(rootText)
    } catch (error) {
      invalidError = error
    }
    if (invalidError) {
      found.push(`${rootQmd}: invalid submission header (${invalidError?.message || invalidError})`)
    } else if (!metadata) {
      found.push(`${rootQmd}: missing submission header (tlda-classroom-server and tlda-classroom-assignment)`)
    }
  }
  if (found.length) throw new Error(`${label}: the student download carries or fails ${found.join('; ')}; refusing to build or publish it`)
}

/** Refuse a student page that carries a solution, a `.discussion` block, presenter notes, `.agent-new`, or source comments. */
export function assertCleanStudentPage(html, label) {
  assertNoSolutionLeak(html, label)
  assertNoTeachingNotes(html, label)
}

/**
 * Strip `.discussion` blocks and presenter notes from a student page and its
 * downloads in place, then check them: the app cuts them from the pages, and
 * the course's own stripper, where the course has one, strips and checks the
 * pages and downloads. The checks above refuse whatever remains.
 */
export async function stripStudentArtifacts(projectDir, files, label) {
  // The app's own cut first, on the pages, so a course without a stripper
  // is cleaned too; the course's own then runs on everything it handles.
  for (const file of files.filter(path => /\.html?$/i.test(path))) {
    const { html, removed } = stripTeachingNotes(readFileSync(file, 'utf8'))
    if (removed) writeFileSync(file, html)
  }
  if (!courseScript(projectDir, 'strip-discussion.py') || !files.length) return false
  await runCourseScript(projectDir, 'python3', ['bin/strip-discussion.py', '--strip', ...files], `${label}: discussion strip`)
  await runCourseScript(projectDir, 'python3', ['bin/strip-discussion.py', '--check', ...files], `${label}: discussion check`)
  return true
}
