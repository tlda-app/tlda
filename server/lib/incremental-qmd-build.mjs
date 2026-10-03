/**
 * incremental-qmd-build.mjs — host-independent Quarto render helpers.
 *
 * Single-document rendering (`renderSingleQmdDocument`), the output-file
 * mappers, freeze handling and artifact sync the build-service adapter
 * calls. It takes explicit inputs and keeps no project store, no
 * credentials and no publication path.
 *
 * Host independence is structural, not promised: this module imports no
 * project store, no build instance, no publication path and no credentials —
 * only the filesystem, child processes, and pure document helpers. The
 * tlda project-store/build-instance/publication coupling lives in the thin
 * build-service adapter (build-qmd.mjs).
 *
 * There is no render queue here: one worker builds one chapter, and the
 * generic build queue orders chapters. An empty destination (or one with no
 * prior manifest) is the FIRST incremental run, not a separate full-render
 * implementation.
 */

import { copyFileSync, existsSync, readFileSync, readlinkSync, writeFileSync, mkdirSync, cpSync, readdirSync, renameSync, rmSync, symlinkSync, lstatSync, statSync } from 'fs'
import { createHash } from 'crypto'
import { basename, dirname, join, posix, relative, resolve } from 'path'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { parse as parseYaml } from 'yaml'

import { scanMarkdownDependencyClosure, scanMarkdownDeps } from '../../shared/markdown-deps.mjs'
import { createDocumentManifest } from './document-manifest.mjs'
import { deckPageInfo } from './slides-parser.mjs'
import { extractHtmlToc } from './html-toc-extractor.mjs'
import { withoutAbsentSupportFilters } from './qmd-support-filters.mjs'
import { injectQuartoOutputProvenance } from './quarto-output-provenance.mjs'
import { markQuartoSourceLines } from './quarto-source-lines.mjs'

const execFileAsync = promisify(execFile)

/**
 * Where a running build's output goes, line by line, WHILE it runs.
 *
 * A module-global sink rather than a parameter, so a direct in-process build
 * stays silent when nothing sets it — and so the worker's one
 * `setBuildOutputSink` call covers every render in the build without threading
 * a callback through each one. Moved verbatim with `streamChildOutput` from
 * build-runner.mjs: the engine owns the only callers, and the runner keeps
 * re-exports for its existing importers.
 */
let _outputSink = null
export function setBuildOutputSink(fn) { _outputSink = typeof fn === 'function' ? fn : null }
export function getBuildOutputSink() { return _outputSink }

/**
 * Feed a command's output to the sink at most once a second.
 *
 * Throttled because a large render emits a great deal of text and the fix for
 * builds locking up must not become an IPC flood. The most recent line is the
 * informative one, so the throttle keeps that and counts what it dropped rather
 * than queueing.
 *
 * Returns a detach function; callers attach it to a child process's stdio.
 */
export function streamChildOutput(child, name, { intervalMs = 1000, now = Date.now } = {}) {
  if (!child || !_outputSink) return () => {}
  let lastLine = ''
  let dropped = 0
  let lastSent = 0
  const flush = force => {
    if (!lastLine) return
    const at = now()
    if (!force && at - lastSent < intervalMs) return
    lastSent = at
    const line = lastLine
    const skipped = dropped
    lastLine = ''
    dropped = 0
    try { _outputSink(name, line, skipped) } catch { /* output must never fail a build */ }
  }
  const onData = chunk => {
    // Keep the last NON-EMPTY line: TeX pads its output with blank lines and a
    // blank final line would report the build as silent while it is working.
    // Stripped of ANSI: quarto's progress lines carry SGR colour and `\r`, and
    // this line reaches the server log and the progress pill verbatim — neither
    // is a terminal, so the codes would render as garbage around the text.
    const lines = String(chunk).split('\n').map(l => stripAnsiForLog(l)).filter(l => l.trim())
    if (!lines.length) return
    if (lastLine) dropped += 1
    dropped += lines.length - 1
    lastLine = lines[lines.length - 1]
    flush(false)
  }
  child.stdout?.on('data', onData)
  child.stderr?.on('data', onData)
  return () => {
    flush(true)
    child.stdout?.off?.('data', onData)
    child.stderr?.off?.('data', onData)
  }
}

/**
 * Quarto's output as a reader can read it: no ANSI colour, no carriage returns.
 *
 * Quarto narrates with SGR colour and `\r`-prefixed progress lines (`\r[1/3]
 * index.qmd`). Those bytes are control codes for a terminal, and every surface
 * this log reaches — build.log, the server log, the build card, the progress
 * pill — is not one. Logged raw they render as escape garbage around the one
 * fact they carry, which document a line belongs to.
 *
 * Trailing whitespace goes. Leading whitespace stays for the live stream,
 * where the line is shown as-is; the attributed logger trims it, since a
 * `doc: ` prefix already says where the line sits and canonical spacing is
 * what makes the log greppable.
 */
const ANSI_ESCAPE_PATTERN = /\u001b\[[0-9;?]*[a-zA-Z]/g
export function stripAnsiForLog(line) {
  return String(line ?? '').replace(ANSI_ESCAPE_PATTERN, '').replace(/\r/g, '').trimEnd()
}

/**
 * Quarto's per-document progress marker: `[2/3] chapters/foo.qmd`.
 *
 * This is the ONLY attribution signal in a whole-book render. Quarto emits one
 * per document, in render order, and every line after it — warnings, engine
 * chatter, the error that kills the build — belongs to that document until the
 * next marker. The `.qmd` requirement is what keeps engine progress (`2/3
 * [unnamed-chunk-1]`) from promoting a chunk to a document.
 *
 * Returns `{ index, total, doc }` or null. Takes the cleaned line.
 */
export function parseQuartoDocMarker(cleanLine) {
  const match = /^\[(\d+)\/(\d+)\]\s+(\S+\.qmd)\s*$/.exec(String(cleanLine || '').trim())
  if (!match) return null
  return { index: Number(match[1]), total: Number(match[2]), doc: match[3] }
}

/**
 * Which document a failed whole-book render died in, from quarto's own markers.
 *
 * A whole-book render is one process for many documents, so the error object
 * names no document — and the old message named the entry point instead, which
 * is a guess wearing a filename. Measured 2026-09-28: a build killed by an R
 * error in `chapters/chapter-estimating-ipw-weights.qmd` reported `quarto
 * render failed for index.qmd`. The marker stream is the evidence; the last
 * marker before quarto died is the document it died in.
 *
 * Null when no marker is present — and null must stay null, because "not
 * identified" is the honest answer and any fallback file would be the same
 * guess again.
 */
export function quartoFailingDocFromOutput(error) {
  for (const stream of [error?.stderr, error?.stdout]) {
    const markers = String(stream || '')
      .split('\n')
      .map(parseQuartoDocMarkerAfterClean)
      .filter(Boolean)
    if (markers.length > 0) return markers[markers.length - 1].doc
  }
  return null
}

function parseQuartoDocMarkerAfterClean(rawLine) {
  return parseQuartoDocMarker(stripAnsiForLog(rawLine))
}

/**
 * Log a render's captured output with every line attributed to its document.
 *
 * A single-file render's document is its target — exact, since the process
 * rendered nothing else. A whole-book render's is whatever the last progress
 * marker named — until the sequence ends. `[3/3]` says the per-document part
 * is over, so what follows it (`Running script ...`, `Output created: ...`)
 * is book-level output, not chapter 3's, and is marked unattributed rather
 * than hung on the last chapter quarto happened to name.
 *
 * A line with no document says so and names the render it came from instead
 * of borrowing a filename: an unattributed book-level line is a fact about
 * the render, and labelling it with a chapter would be the misattribution
 * this exists to end.
 */
export function logAttributedQuartoOutput(result, addLog, { wholeProject = false, mainFile = '' } = {}) {
  const unattributedScope = wholeProject ? `whole-book render via ${mainFile}` : `render of ${mainFile}`
  for (const stream of [result?.stdout, result?.stderr]) {
    // Per stream, not across them: execFile buffers stdout and stderr
    // separately and their relative order is lost, so a marker in one stream
    // is not evidence about a line in the other. Carrying it across would be
    // the guess the unattributed marker exists to refuse.
    let current = wholeProject ? null : mainFile
    let sequenceComplete = false
    for (const raw of String(stream || '').split('\n')) {
      const text = stripAnsiForLog(raw).trim()
      if (!text) continue
      const marker = parseQuartoDocMarker(text)
      if (marker) {
        current = marker.doc
        sequenceComplete = wholeProject && marker.total > 0 && marker.index >= marker.total
        addLog(`[qmd] ${marker.doc}: [${marker.index}/${marker.total}]`)
        continue
      }
      if (current && !sequenceComplete) addLog(`[qmd] ${current}: ${text}`)
      else addLog(`[qmd] unattributed (${unattributedScope}): ${text}`)
    }
  }
}

/**
 * How a child process ended, in a sentence, when it ended badly.
 *
 * A build that dies has to say why. Every failure site here used to report
 * `e.stderr || e.stdout || e.message`, and that ordering is the bug: when a
 * process is KILLED it writes no error, so `stderr` is empty, and the fallback
 * reports `stdout` — which is the program's ordinary progress output. The
 * failure then reads as though the last thing printed caused it, and the one
 * field that actually says what happened, `signal`, is thrown away.
 *
 * Measured on 2026-09-12 against the real shapes:
 *
 *   SIGKILL         signal SIGKILL, stderr '', stdout 'working\n'  -> reported "working"
 *   maxBuffer       code ERR_CHILD_PROCESS_STDIO_MAXBUFFER, stdout truncated
 *                                                                 -> reported the first 1KB of progress
 *   plain exit 1    code 1, stderr '', stdout 'WARN: ...'          -> reported the WARN
 *
 * In all three the reported cause was normal output. A course build died four
 * times that day naming no cause, and two people spent hours on a theory the
 * evidence could neither support nor refute, because nothing on any surface
 * distinguished "killed" from "exited with an error it printed".
 *
 * This never returns an empty string: not knowing why is itself worth saying.
 */
export function describeChildFailure(error) {
  if (!error) return 'failed for an unrecorded reason'
  if (error.signal) {
    // A signal the process did not ask for means something outside it decided
    // to stop it. Naming the usual suspect is the difference between a reader
    // knowing where to look and guessing, which is what this whole helper is for.
    const hint = error.signal === 'SIGKILL' ? ' — the OS stopped it, commonly for memory' : ''
    return `killed by ${error.signal}${hint}`
  }
  if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return 'produced more output than the build was willing to buffer, so it was stopped mid-run'
  }
  // `killed` without a signal is how the promisified timeout surfaces.
  if (error.killed) return 'was stopped for running past its time limit'
  if (typeof error.code === 'number') return `exited with status ${error.code}`
  if (typeof error.code === 'string') return `failed with ${error.code}`
  return String(error.message || 'failed for an unrecorded reason').trim()
}

/**
 * The failure message for a child process: how it ended, then what it printed.
 *
 * Order matters. How it ended goes FIRST and is never omitted, because it is
 * the part that is missing today; the output follows as context and is labelled
 * as output so nobody reads a progress line as a diagnosis again.
 */
export function childFailureDetail(error, { maxOutputChars = 4000 } = {}) {
  const how = describeChildFailure(error)
  // BOTH STREAMS, NEITHER DISCARDED. This read `error.stderr || error.stdout`,
  // so any content on stderr threw stdout away entirely. Measured 2026-09-20
  // against this function: given both, only the stderr text survived.
  //
  // That discards exactly what a pre-render gate produces. The course's
  // `check-macros-defined.mjs` prints its finding -- which macro is undefined,
  // in how many files -- with `console.log`, and uses `console.error` only for
  // refusals. So a gate that caught a real problem reported quarto's generic
  // line and dropped the reason, on the one failure the gate exists to make
  // visible.
  //
  // Splitting the window rather than concatenating and trimming: a long stderr
  // must not be able to crowd out a short stdout, which is the same
  // one-stream-wins defect in a slower form. The total stays what it was.
  // Stripped of ANSI before the budget is measured: quarto and R colour their
  // errors, and the codes would both inflate the window and render as garbage
  // on the card, where no terminal interprets them.
  const streams = [['stderr', error?.stderr], ['stdout', error?.stdout]]
    .map(([label, value]) => [label, stripAnsiForLog(value).trim()])
    .filter(([, value]) => value)
  if (streams.length === 0) return `${how}, and printed nothing`

  const budget = Math.floor(maxOutputChars / streams.length)
  const printed = streams
    // The end is where a renderer says what went wrong; the beginning is where
    // it says hello. That is true of a render error and BACKWARDS for a
    // pre-render gate, whose message comes first -- which is why carrying both
    // streams matters more than choosing an end: a gate's output is short and
    // survives whole.
    .map(([label, value]) => `${label}:\n${value.length > budget ? `…\n${value.slice(-budget)}` : value}`)
    .join('\n')
  return `${how}. Its last output was:\n${printed}`
}

// The fifteen-minute limit remains for package restoration.
const RENV_RESTORE_TIMEOUT_MS = 15 * 60 * 1000

const DEFAULT_WIDTH = 800
const DEFAULT_HEIGHT = 1200

const QUARTO_INSTALL_CANDIDATES = ['/Applications/quarto/bin/quarto', '/usr/local/bin/quarto', '/opt/homebrew/bin/quarto']

/**
 * Resolve the quarto binary, or throw naming the install command.
 *
 * PATH is the only source. There is deliberately no configured path and no
 * bundled-location fallback: a second place to look is a second thing that can
 * be wrong, and "which quarto did it pick?" is a worse failure than the one a
 * fallback would prevent. A machine that renders .qmd has quarto on PATH.
 */
async function resolveQuarto() {
  const found = await execFileAsync('sh', ['-c', 'command -v quarto'])
    .then(({ stdout }) => stdout.trim())
    // `command -v` exits non-zero for "not found". That is the answer to the
    // question, not an error to report, so it becomes an empty result and the
    // single throw below is the only way this function fails.
    .catch(() => '')
  if (found) return found
  throw new Error(`quarto is not on PATH — a .qmd project cannot be built without it. ${quartoAbsenceDetail()}`)
}

/**
 * Say which absence this is. Resolution stays PATH-only, as above; this only
 * reports what the process already knows, because the two cases have different
 * remedies and "install it" is wrong advice on a machine that already has it.
 *
 * Seen 2026-09-18: quarto 1.9.38 installed at /Applications/quarto/bin/quarto,
 * absent from the launchd PATH, so every .qmd build failed and the message sent
 * the reader to reinstall software that was already there.
 */
export function quartoAbsenceDetail(candidates = QUARTO_INSTALL_CANDIDATES, path = process.env.PATH) {
  const installed = candidates.find(candidate => existsSync(candidate))
  if (installed) {
    return `It is installed at ${installed} but not on this process's PATH (${path || '(empty)'}), `
      + 'so whatever launched this server gave it no login environment. Put that directory on PATH at launch.'
  }
  return 'Install it with `brew install --cask quarto`.'
}

/** Resolve Rscript the same way, for the same reason. */
async function resolveRscript() {
  const found = await execFileAsync('sh', ['-c', 'command -v Rscript'])
    .then(({ stdout }) => stdout.trim())
    .catch(() => '')
  if (found) return found
  throw new Error(
    'Rscript is not on PATH — a .qmd project with an renv.lock cannot be built without R. Install it with `brew install r`.',
  )
}

/**
 * Restore the project's R library from its lockfile before rendering.
 *
 * An renv project pushes `renv.lock`, `.Rprofile` and `renv/activate.R`. It
 * does NOT push `renv/library` — renv gitignores it, because the library is
 * symlinks into a machine-global package cache and copying it somewhere else
 * is meaningless. So every render on a server starts from metadata alone.
 *
 * What the author's `.Rprofile` does on the way in is the part that makes this
 * mandatory rather than merely helpful: sourcing `renv/activate.R` repoints
 * the R library paths at the project library and AWAY from the system library.
 * The autoloader then bootstraps renv into that empty library and stops — it
 * installs renv and nothing else. So a machine with knitr and rmarkdown
 * installed system-wide renders with them out of reach and reports
 *
 *   The knitr package is not available in this R installation.
 *
 * which reads as a missing R installation and is not one. Installing packages
 * system-wide does not fix it; only filling the project library does.
 *
 * `renv::restore()` is what fills it, and it is the documented answer on every
 * side: quarto.org's Virtual Environments page ("To reproduce the environment
 * on another machine use the renv::restore() function"), renv's own Dockerfile
 * recipe — copy the metadata files, `R -s -e "renv::restore()"`, then copy the
 * tree — and the `make setup` target in the deck this was measured against. It
 * is transactional, and with a warm cache it links rather than reinstalls, so
 * confirming an already-matching library costs ~10s.
 *
 * Restoring in outDir rather than the source mirror is the choice
 * renderInOutput already makes, and renv's Docker recipe restores into a
 * copied tree for the same reason. One consequence is worth knowing: when a
 * project repoints `RENV_PATHS_LIBRARY_ROOT`, renv disambiguates libraries by
 * a hash of the project's absolute path, so the build gets its own library and
 * the author's interactive one is untouched. outDir is stable per project, so
 * that library is filled once and warm on every later build.
 */
/**
 * Files and bytes under a tree, for reporting what a copy actually moved.
 *
 * A duration on its own cannot separate a slow copy from a big one, and those
 * want opposite fixes -- one is the copy mechanism, the other is how much is
 * being copied at all.
 *
 * **It reports its own cost, and that is not decoration.** This walk stats every
 * entry, so it is real work added beside the thing it measures. Reporting the
 * duration makes that visible instead of quietly inflating the phase it is
 * describing -- an instrument that adds unmeasured cost to its subject is the
 * failure the copy timing exists to fix. If the walk ever becomes a meaningful
 * fraction of the copy, the log says so and it can be dropped.
 *
 * A symlink counts as one file and contributes no bytes. Note what the guard
 * does and does not do: the walk uses `lstatSync`, which never follows a link,
 * so the target's bytes were never at risk. What skipping adds is that the
 * LINK'S OWN size -- the byte length of its target path -- is not added to a
 * total meant to describe file contents. Verified by removing the guard: the
 * 3003-byte fixture reports 3008, the five characters of `a.txt`.
 */
export function measureTree(root) {
  const started = process.hrtime.bigint()
  let files = 0
  let bytes = 0
  const stack = [root]
  while (stack.length) {
    const dir = stack.pop()
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) { stack.push(full); continue }
      files += 1
      if (entry.isSymbolicLink()) continue
      try { bytes += lstatSync(full).size } catch { /* vanished mid-walk; the count is a report, not a ledger */ }
    }
  }
  return { files, bytes, walkMs: Math.round(Number(process.hrtime.bigint() - started) / 1e6) }
}

/** The log form. Separate from the measurement so the measurement stays exact:
 *  rounding to MB in the returned value would leave a 3KB tree reading 0.0MB and
 *  nothing able to check the count. */
export function describeTreeSize(root) {
  const { files, bytes, walkMs } = measureTree(root)
  return `${files} files / ${(bytes / (1024 * 1024)).toFixed(1)}MB, measured in ${walkMs}ms`
}

async function restoreRenv(outDir, addLog) {
  if (!existsSync(join(outDir, 'renv.lock'))) return

  const rscript = await resolveRscript()
  addLog('[qmd] renv::restore() from renv.lock')
  let result
  try {
    result = await execFileAsync(
      rscript,
      ['-e', 'renv::restore(prompt = FALSE)'],
      { cwd: outDir, timeout: RENV_RESTORE_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 },
    )
  } catch (e) {
    // Same reasoning as the render: renv names the package it could not get on
    // stderr, and "Command failed" names nothing anyone can act on. What it
    // printed is not always why it stopped, so say how it ended first.
    throw new Error(`renv::restore() failed in ${outDir}: ${childFailureDetail(e)}`)
  }
  for (const stream of [result.stdout, result.stderr]) {
    for (const line of String(stream || '').split('\n')) {
      if (line.trim()) addLog(`[renv] ${line}`)
    }
  }
}

/** The .html a given .qmd renders to, as a project-relative path. */
export function qmdOutputFileForSource(sourceFile) {
  return String(sourceFile || '')
    .replace(/\\/g, '/')
    .replace(/^\.?\/+/, '')
    .replace(/\.qmd$/i, '.html')
}

export function qmdDeclaredOutputFilesForSource(outDir, sourceFile) {
  const normalizedSource = String(sourceFile || '').replace(/\\/g, '/').replace(/^\.?\/+/, '')
  const sourcePath = join(outDir, normalizedSource)
  const candidates = []
  if (existsSync(sourcePath)) {
    const source = readFileSync(sourcePath, 'utf8')
    const frontMatter = source.match(/^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
    if (frontMatter) {
      const options = parseYaml(frontMatter[1])
      const outputFile = options?.['output-file']
      if (typeof outputFile === 'string' && outputFile.trim()) {
        candidates.push(join(dirname(normalizedSource), outputFile).replace(/\\/g, '/'))
      }
      const format = options?.format
      if (format && typeof format === 'object' && !Array.isArray(format)) {
        for (const options of Object.values(format)) {
          if (!options || typeof options !== 'object' || Array.isArray(options)) continue
          const outputFile = options['output-file']
          if (typeof outputFile !== 'string' || !outputFile.trim()) continue
          candidates.push(join(dirname(normalizedSource), outputFile).replace(/\\/g, '/'))
        }
      }
    }
  }
  if (candidates.length === 0) candidates.push(qmdOutputFileForSource(normalizedSource))
  return [...new Set(candidates)]
}

export function qmdRenderedOutputFilesForSource(outDir, sourceFile) {
  const rendered = []
  for (const candidate of qmdDeclaredOutputFilesForSource(outDir, sourceFile)) {
    for (const path of [candidate, `_book/${candidate}`]) {
      if (existsSync(join(outDir, path))) rendered.push(path)
    }
  }
  return [...new Set(rendered)]
}

export function qmdMissingDeclaredOutputFiles(outDir, sourceFile) {
  return qmdDeclaredOutputFilesForSource(outDir, sourceFile).filter((candidate) => (
    !existsSync(join(outDir, candidate)) && !existsSync(join(outDir, `_book/${candidate}`))
  ))
}

/**
 * Page entries for a document's STANDING renders: outputs already in the
 * tree that this run did not produce. Entry shape mirrors the render path
 * exactly (deck detection, variant tags, title from the page); the bytes
 * pass through untouched — no provenance, no marks, no stamps. A seed
 * render joins the manifests as it stands, figures and all, which is what
 * keeps a partial seed from failing a build that never rendered it.
 */
export function qmdStandingRenderEntries(outDir, documentRoot) {
  const declaredOutputFiles = qmdDeclaredOutputFilesForSource(outDir, documentRoot)
  const outputFiles = qmdRenderedOutputFilesForSource(outDir, documentRoot)
  const hasAlternates = declaredOutputFiles.length > 1
  const entries = []
  for (const outputFile of outputFiles) {
    const rendered = readFileSync(join(outDir, outputFile), 'utf8')
    const isDeck = isRevealDeck(rendered)
    const variant = hasAlternates ? (isDeck ? 'slides' : 'chapter') : undefined
    if (isDeck) {
      entries.push(qmdDeckPageInfo(documentRoot, deckPageInfo(rendered, outputFile), variant))
    } else {
      entries.push({
        file: outputFile,
        width: DEFAULT_WIDTH,
        height: DEFAULT_HEIGHT,
        title: titleFromRenderedHtml(rendered, documentRoot.replace(/\.qmd$/i, '')),
        format: 'qmd',
        ...(variant && { variant }),
        source: { type: 'project-source', format: 'qmd', file: documentRoot },
      })
    }
  }
  return entries
}

/**
 * The page-info entry for a deck built from a .qmd root.
 *
 * One entry, not one per slide. `deck.slides` carries the address space the
 * window manager lays out. Pairing with a chapter belongs to the book builder,
 * which adds `map`; a deck entry on its own is not a comparison group.
 */
export function qmdDeckPageInfo(root, deck, variant) {
  return {
    ...deck,
    ...(variant && { variant }),
    source: { type: 'project-source', format: 'qmd', file: root },
  }
}

export function qmdDocumentRootPaths(project) {
  const declared = Array.isArray(project?.documentRoots)
    ? project.documentRoots
        .map((root) => typeof root === 'string' ? root : root?.path)
        .map((path) => String(path || '').replace(/\\/g, '/').replace(/^\.?\/+/, ''))
        .filter((path) => path.toLowerCase().endsWith('.qmd'))
    : []
  const fallback = String(project?.mainFile || 'index.qmd').replace(/\\/g, '/').replace(/^\.?\/+/, '')
  return [...new Set(declared.length > 0 ? declared : [fallback])]
}

/**
 * Did this render produce a reveal.js deck?
 *
 * The same test slides-parser uses to find the container it walks, so a file
 * this says yes about is one it can enumerate slides from. Anything else — a
 * scrolling document, a deck in some other slide framework — is one page.
 */
function isRevealDeck(html) {
  return /<div\b(?=[^>]*\bclass\s*=\s*["'][^"']*\bslides\b)[^>]*>/i.test(html)
}

function titleFromRenderedHtml(html, fallback) {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  if (!match) return fallback
  const title = match[1].replace(/\s+/g, ' ').trim()
  return title || fallback
}

/**
 * Give every knitr figure a URL that changes when the figure does.
 *
 * knitr names figures after the chunk, so a re-render writes new bytes to the
 * SAME path — `report_files/figure-html/unnamed-chunk-1-1.svg` every time. The
 * viewer reloads a changed document by re-pointing the iframe at a
 * cache-busted page URL, which reloads the DOCUMENT; the `<img>` inside it
 * still names an unchanged URL, so the browser reuses the copy it already has
 * and the plot on screen stays on the previous render.
 *
 * That is what "the R plot isn't updating as I change the file" was: the build
 * was correct, the server was serving new bytes, a plain fetch of that exact
 * URL returned new bytes, and the picture was old. Stamping the reference is
 * what makes the reload reach the figure.
 *
 * The stamp is derived from the figure's bytes, so it changes if and only if
 * the figure does. The previous stamp was the render time, which busted every
 * figure on every render of its page — a prose-only edit re-downloaded
 * byte-identical plots in full, because a changed URL never gets a 304. A
 * content stamp makes the prose-only reload free and the changed plot
 * reachable, and staleness is impossible by construction: identical bytes
 * always stamp identically.
 *
 * Only figure directories are stamped. `site_libs` and the OJS runtime are
 * byte-identical across renders, so busting them would re-download ~900KB on
 * every build to fix nothing.
 *
 * An explicit `stamp` pins every figure URL to one value; tests and the CLI
 * `--figure-stamp` flag use that for byte-identical comparisons. Production
 * passes null and hashes. There is deliberately no fallback between the two:
 * a figure that cannot be read throws naming the file, because quietly
 * stamping it with the time would reintroduce this function's old defect
 * invisibly in exactly the case where something is already wrong.
 */
export function stampFigureUrls(html, stamp = null, baseDir = null) {
  return html.replace(
    /(\ssrc=")([^"]*_files\/figure-[^"?]+)(")/g,
    (_m, before, url, after) => `${before}${url}?v=${figureStampFor(url, stamp, baseDir)}${after}`,
  )
}

function figureStampFor(url, stamp, baseDir) {
  if (stamp !== null && stamp !== undefined) return String(stamp)
  if (!baseDir) {
    throw new Error(`[qmd] cannot stamp figure URL ${url}: no directory to read the figure from, and falling back to the time would bust its cache on every render`)
  }
  const resolved = resolve(baseDir, url)
  let bytes
  try {
    bytes = readFileSync(resolved)
  } catch (error) {
    throw new Error(`[qmd] cannot stamp figure URL ${url} (resolved to ${resolved}): ${error.message}`)
  }
  return createHash('sha256').update(bytes).digest('hex').slice(0, 16)
}

/**
 * Render in the OUTPUT tree, not the source tree.
 *
 * Quarto writes its sidecar `<doc>_files/` directory next to the input and
 * maintains freeze/cache state there. Pointing it at the source mirror would
 * make a build mutate the tree the version is taken from, so the whole tree is
 * copied first and the render runs against the copy.
 */
// `project` is carried only to label the output stream. It is separate from
// `mainFile` on purpose: a project renders several roots, and a stream labelled
// by the root would report the same build under changing names.
async function renderInOutput(quarto, outDir, mainFile, addLog, { wholeProject = false, project = null, profile = null, to = null } = {}) {
  const target = wholeProject ? [] : [mainFile]
  // A Quarto profile is `_quarto-<profile>.yml` merged over `_quarto.yml`. The
  // deck pass needs one because the decks are built as a plain project (`book:
  // null`), which is a different project type from the book they belong to.
  const profileArgs = profile ? ['--profile', profile] : []
  // `--to` overrides the document's own `format:`, which is why this function
  // otherwise never passes it. The linear pass is the one caller that wants
  // the override: deck sources pin live-revealjs in front matter, which beats
  // the linear profile's format block, so without `--to` the profile renders
  // reveal a second time (measured).
  const toArgs = to ? ['--to', to] : []
  addLog(`[qmd] quarto render${wholeProject ? '' : ` ${mainFile}`}${profile ? ` --profile ${profile}` : ''}${to ? ` --to ${to}` : ''}`)
  let result
  try {
    // No `--to`. The document's own `format:` decides what it renders to, and
    // quarto's default when it declares none is already html — so passing
    // `--to html` changed nothing for a plain document and silently overrode a
    // deck. That is what made a `format: revealjs` talk render as a scrolling
    // page with no <div class="reveal"> in it at all.
    // The longest single command in this codebase, and until now the quietest:
    // a large render runs for minutes with quarto narrating to a buffer nobody
    // reads until it finishes. Streaming it is what tells the build queue this
    // is a slow build rather than a stalled one.
    //
    // No wall-clock limit. The queue checks worker liveness, and its clock is
    // refreshed by any worker message including heartbeats, so a hung renderer
    // can retain its slot while the worker keeps heartbeating.
    const running = execFileAsync(
      quarto,
      ['render', ...target, ...profileArgs, ...toArgs],
      { cwd: outDir, maxBuffer: 32 * 1024 * 1024 },
    )
    const detachOutput = streamChildOutput(running.child, project || mainFile)
    try {
      result = await running
    } finally {
      detachOutput()
    }
  } catch (e) {
    // Quarto reports a chunk or YAML error on stderr when it gets to report
    // one at all. When it is KILLED it reports nothing, and raising its output
    // then presents the last progress line as the cause — which is how a deck
    // failed four times on 2026-09-12 naming no reason anyone could act on.
    // How it ended leads; what it printed follows, labelled as output.
    //
    // A single-file render names its target; a whole-book render names the
    // document its markers say it died in. Naming the entry point instead is
    // how a build killed in chapter 2 of 3 reported `failed for index.qmd`.
    const failingDoc = wholeProject ? quartoFailingDocFromOutput(e) : mainFile
    const subject = failingDoc
      || `whole-book render via ${mainFile} (failing document not identified in quarto's output)`
    throw new Error(`quarto render failed for ${subject}: ${childFailureDetail(e)}`)
  }
  logAttributedQuartoOutput(result, addLog, { wholeProject, mainFile })
}

/**
 * Write the ToC the HTML panel reads, for the pages just rendered.
 *
 * Exported so the behaviour can be tested without a Quarto render: the native
 * tlda-project branch returns before the shared tail, and it returning without
 * this file is what made the panel say "No headings found".
 */
export function writeTocJson(outputDir, pageInfo) {
  const toc = extractHtmlToc(outputDir, pageInfo)
  writeFileSync(join(outputDir, 'toc.json'), JSON.stringify(toc, null, 2))
  return toc
}

export function quartoBookRoots(dir) {
  for (const name of ['_quarto.yml', '_quarto.yaml']) {
    const path = join(dir, name)
    if (!existsSync(path)) continue
    const config = parseYaml(readFileSync(path, 'utf8'))
    const roots = []
    const visit = value => {
      if (typeof value === 'string' && value.toLowerCase().endsWith('.qmd')) roots.push(value.replace(/\\/g, '/').replace(/^\.?\/+/, ''))
      else if (Array.isArray(value)) value.forEach(visit)
      else if (value && typeof value === 'object') {
        if (value.part) visit(value.part)
        if (value.chapters) visit(value.chapters)
      }
    }
    visit(config?.book?.chapters)
    return [...new Set(roots)]
  }
  return []
}

export function normalizedBookSource(file) {
  return String(file || '')
    .replace(/\\/g, '/')
    .replace(/^\.?\/+/, '')
    .replace(/\.handout\.qmd$/i, '.qmd')
}

function normalizeChangedPath(file) {
  return String(file).replace(/\\/g, '/').replace(/^\.?\/+/, '')
}

function qmdDocumentRootSet(outDir) {
  return new Set([
    ...quartoBookRoots(outDir),
    ...qmdDeckRenderRoots(outDir),
  ])
}

/**
 * Quarto project configuration, as a changed-file path.
 *
 * `_quarto.yml`, its profiles and the extensions they load decide titles,
 * formats, filters and pre-render hooks for EVERY page, so a change to any of
 * them has book-wide fan-out no dependency closure can bound. That is what
 * makes them scope-widening rather than merely unrenderable.
 *
 * `_metadata.yml` is the same mechanism scoped to a directory: Quarto merges it
 * into every document beneath it, so `decks/_metadata.yml` sets the format for
 * every deck. Without it here, the one file that configures the decks matched
 * nothing and the build refused the change outright — measured 2026-09-28,
 * when a one-line edit to it failed twice with "refusing scope:
 * decks/_metadata.yml match no chapter, deck, configuration, or referenced
 * artifact", through both the edit loop and a forced rebuild.
 */
export function isQuartoConfigFile(rel) {
  const normalized = String(rel || '').replace(/\\/g, '/').replace(/^\.?\/+/, '')
  if (/(^|\/)_quarto(-[^/]*)?\.(yml|yaml)$/.test(normalized)) return true
  if (/(^|\/)_metadata\.(yml|yaml)$/.test(normalized)) return true
  if (normalized === '_extensions' || normalized.startsWith('_extensions/')) return true
  return false
}

/**
 * A project-relative path with its symlink hops followed, for comparing a
 * dependency edge against a changed file.
 *
 * WHY THIS EXISTS. Documents write `{{< include shared-code.qmd >}}`, which
 * resolves relative to the including file — so the dependency graph records
 * `chapters/shared-code.qmd`. The change set reports the real path,
 * `shared/shared-code.qmd`. The two strings never match, so the scope
 * decision finds nothing and refuses the change — measured 2026-09-29, when
 * an edit to the course's shared code failed twice with "refusing scope"
 * while 39 documents include it. The bug is the comparison, not the file:
 * any symlinked include hits it.
 *
 * `sourceLinks` is the revision's link table — link path to raw target, both
 * project-relative — threaded down from the worker, which reads it out of
 * git modes. It has to be an input rather than a filesystem read because by
 * the time the build sees the tree the links are gone: link materialization
 * follows mode-120000 entries and writes regular files, so `realpath` on
 * the executor would find nothing to resolve and the fix would pass locally
 * and do nothing where it matters. The map wins over the disk at every hop,
 * so a caller that knows the revision's modes is never second-guessed by a
 * stale checkout; paths the map does not name still consult the filesystem,
 * which is what covers the standalone adapter and any checkout with real
 * links. Null means the filesystem alone.
 *
 * Resolution is lexical and segment-wise, so links to directories resolve
 * along with links to files, and chains follow to their end. Three stops,
 * each returning the ORIGINAL path — today's comparison, never a throw:
 *
 * - OUTSIDE THE PROJECT. A target that escapes the root (or is absolute,
 *   which escapes by construction) resolves to the path itself. Containment
 *   is the rule, as in promotion: an outside link must not silently pull a
 *   foreign file into the closure.
 * - A CYCLE. An already-expanded link returns the original rather than
 *   looping; the seen set bounds the walk by the link count.
 * - DANGLING. There is deliberately no existence check: the hop is followed
 *   lexically whether or not the target exists, and the result matches no
 *   edge, because the scanner records no edge for an include it cannot
 *   read. Same scope as today.
 */
export function qmdLinkCanonicalizer(outDir, sourceLinks = null) {
  const links = new Map()
  const entries = sourceLinks instanceof Map
    ? sourceLinks.entries()
    : (sourceLinks && typeof sourceLinks === 'object' ? Object.entries(sourceLinks) : [])
  for (const [link, target] of entries) {
    if (typeof target !== 'string') continue
    links.set(normalizeChangedPath(link), target.replace(/\\/g, '/'))
  }
  const filesystemTarget = prefix => {
    if (!outDir) return null
    try {
      if (!lstatSync(join(outDir, prefix)).isSymbolicLink()) return null
      return String(readlinkSync(join(outDir, prefix))).replace(/\\/g, '/')
    } catch {
      return null
    }
  }
  const lookup = prefix => (links.has(prefix) ? links.get(prefix) : filesystemTarget(prefix))
  return function canonical(rel) {
    const original = normalizeChangedPath(rel)
    if (!original) return original
    const expanded = new Set()
    let segments = original.split('/')
    let resolved = []
    let index = 0
    while (index < segments.length) {
      const prefix = [...resolved, segments[index]].join('/')
      const raw = lookup(prefix)
      if (raw == null || raw === '') {
        resolved.push(segments[index])
        index += 1
        continue
      }
      if (expanded.has(prefix)) return original
      expanded.add(prefix)
      if (!raw || raw.startsWith('/') || /^[a-zA-Z]:\//.test(raw) || raw.startsWith('~/')) return original
      const spliced = posix.normalize([...resolved, ...raw.split('/')].join('/'))
      if (!spliced || spliced === '.' || spliced === '..' || spliced.startsWith('../')) return original
      segments = [...spliced.split('/'), ...segments.slice(index + 1)]
      resolved = []
      index = 0
    }
    return resolved.join('/')
  }
}

/**
 * Every document root with the files its render reads, by the narrowed
 * build-dependency closure plus `source(...)` edges. Computed once per scope
 * decision; staleness and orphan detection both read it.
 *
 * Navigation links excluded: `[text](other.qmd)` never inlines content (see
 * scanMarkdownDeps). `source(...)` is scanned in every markdown file of the
 * closure, not just the root: a chapter reaches a script one hop away through
 * an `{{< include >}}`, and scanning only the root leaves the script with no
 * dependents. `markdown` contains the root, so this subsumes scanning it.
 *
 * Edges are link-canonical (see `qmdLinkCanonicalizer`): an include written
 * through a link compares by the target it reads, so a change to the target
 * finds the documents that inline it.
 */
function qmdDocumentDependencyMap(outDir, sourceLinks = null) {
  const canonical = qmdLinkCanonicalizer(outDir, sourceLinks)
  const map = new Map()
  for (const document of qmdDocumentRootSet(outDir)) {
    const { files, markdown } = scanMarkdownDependencyClosure(document, outDir, { includeNavigationLinks: false })
    const dependencies = new Set(files.map(file => canonical(file)))
    for (const included of markdown) {
      for (const sourced of qmdChunkSourcedFiles(included, outDir)) dependencies.add(canonical(sourced))
    }
    dependencies.delete(document)
    dependencies.delete(canonical(document))
    map.set(document, dependencies)
  }
  return map
}

/**
 * Changed files no document reads: not a root, not config, and in no
 * dependency closure. A regenerated handout zip is the recurring one — pages
 * link it, none inlines it, so it needs artifact sync rather than a render.
 * Returned so the caller can sync and name them; silently dropping them would
 * be the same green-missing-an-edit failure as dropping a chapter.
 */
export function qmdUnplacedChangedFiles(outDir, changedFiles = [], sourceLinks = null) {
  const documentRoots = qmdDocumentRootSet(outDir)
  const changed = [...new Set((changedFiles || []).map(normalizeChangedPath))]
  const candidates = changed.filter(file => !documentRoots.has(file) && !isQuartoConfigFile(file))
  if (candidates.length === 0) return []
  const canonical = qmdLinkCanonicalizer(outDir, sourceLinks)
  const dependencyMap = qmdDocumentDependencyMap(outDir, sourceLinks)
  // Compared canonical, returned literal: the caller syncs by path, and the
  // file exists at the literal path in the materialized tree.
  return candidates.filter(file => {
    const target = canonical(file)
    for (const dependencies of dependencyMap.values()) {
      if (dependencies.has(target)) return false
    }
    return true
  })
}

/**
 * Every file any document root references — links, images and includes alike,
 * followed through include chains. This is the WIDE closure: the question is
 * "could a reader reach this file from some page", not "does some page inline
 * it". A handout zip passes here (pages link it) and fails the narrowed
 * dependency map (none inlines it), which is exactly the split between an
 * artifact to sync and a render to run. Computed lazily — only change sets
 * with unplaced files need it, and those are rare.
 */
export function qmdFilesReferencedByDocuments(outDir, sourceLinks = null) {
  const canonical = qmdLinkCanonicalizer(outDir, sourceLinks)
  const referenced = new Set()
  const seen = new Set()
  const queue = [...qmdDocumentRootSet(outDir)]
  while (queue.length > 0) {
    const rel = normalizeChangedPath(queue.shift())
    if (!rel || seen.has(rel)) continue
    seen.add(rel)
    const abs = join(outDir, rel)
    if (!existsSync(abs)) continue
    let content
    try { content = readFileSync(abs, 'utf8') } catch { continue }
    for (const dep of scanMarkdownDeps(content, dirname(abs))) {
      const ref = String(dep.ref || '').split(/[#?]/)[0].trim().replace(/^<|>$/g, '')
      if (!ref || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref)) continue
      const targetRel = relative(outDir, resolve(dirname(abs), ref)).replace(/\\/g, '/')
      if (!targetRel || targetRel.startsWith('../')) continue
      referenced.add(targetRel)
      // Both forms: the orphan under test is a literal changed path, and a
      // changed target reached only through a link must still count as read.
      // The queue below stays literal — traversal reads bytes, and the
      // materialized tree holds them at the literal path.
      referenced.add(canonical(targetRel))
    }
    // Recurse through includes only: a link names a page, an include inlines a
    // file whose own references arrive with it.
    for (const [, included] of content.matchAll(/\{\{<\s*include\s+([^\s>]+)\s*>\}\}/g)) {
      const targetRel = relative(outDir, resolve(dirname(abs), included)).replace(/\\/g, '/')
      if (targetRel && !targetRel.startsWith('../')) queue.push(targetRel)
    }
  }
  return referenced
}

/**
 * Publish changed files no document renders.
 *
 * A regenerated handout zip is the recurring one: pages link it, none inlines
 * it, so no render is owed — but its published bytes must still move, or the
 * seed's copy stays and the build reports success on stale artifacts. Copied
 * at the resource path quarto itself publishes at; a deletion removes the
 * published copy the same way. A file nothing references and nothing
 * published (a README) is inert rather than an error — named, not copied,
 * since copying would publish a file no render path publishes.
 *
 * When the workspace is the publish tree (standalone: bookDir equals
 * outDir), srcDir judges the same-path entries: source-present files are
 * already published, source-deleted files are removed.
 *
 * Returns the count synced, so the caller can tell "artifacts moved" from
 * "nothing needed doing" from "nothing could be done".
 */
export function syncUnplacedChangedFiles(outDir, bookDir, orphans, referenced, addLog = () => {}, srcDir = null) {
  let synced = 0
  for (const rel of orphans) {
    const from = join(outDir, rel)
    const to = join(bookDir, rel)
    if (!existsSync(from)) {
      if (existsSync(to)) {
        rmSync(to, { force: true })
        synced += 1
        addLog(`[qmd] ${rel}: removed from the published tree (deleted from source)`)
      } else {
        addLog(`[qmd] ${rel}: deleted from source and never published — nothing to sync`)
      }
      continue
    }
    // A directory in the set (course `figs` is a symlink-to-directory the
    // materializer dereferences) is not a file to copy: its contents arrive
    // as their own file entries. Named, not copied — cpSync without
    // recursive would throw on it, and recursive copying would duplicate
    // the per-file syncs below.
    if (statSync(from).isDirectory()) {
      addLog(`[qmd] ${rel}: directory artifact — contents sync as files, nothing to copy`)
      continue
    }
    if (from === to && srcDir) {
      // Standalone: the publish tree IS the workspace, and the setup copy
      // already laid this revision's bytes at this path. A file the source
      // still holds is published with nothing to copy; a file the source
      // deleted is a stale seed copy, removed here exactly like the book
      // tree's in-instance removal so the settle carries it. Without source
      // truth the two are indistinguishable, so that case falls through to
      // today's loud copy failure rather than a silent guess.
      if (!existsSync(join(srcDir, rel))) {
        rmSync(to, { force: true })
        synced += 1
        addLog(`[qmd] ${rel}: removed from the published tree (deleted from source)`)
      } else {
        synced += 1
        addLog(`[qmd] ${rel}: already in the published tree (standalone, no book join)`)
      }
      continue
    }
    if (!referenced.has(rel) && !existsSync(to)) {
      addLog(`[qmd] ${rel}: no page reads it and it is not published — nothing to render or sync`)
      continue
    }
    mkdirSync(dirname(to), { recursive: true })
    cpSync(from, to)
    synced += 1
    addLog(`[qmd] ${rel}: synced the published artifact without a render`)
  }
  return synced
}

// A script a chunk loads is a dependency of the document, and the markdown
// closure cannot see it -- it walks includes and assets, and `source(...)` is
// neither. Measured on the course: of 37 chapters with a shared dependency, 35
// reach it by `{{< include >}}` and 2 by `source('../shared-code/estimators.R')`.
// Covering only the first leaves those two silently stale, which is the whole
// defect.
//
// Deliberately just this one form. It is what the content uses, and a scanner
// that tries to resolve computed paths would report dependencies that are not
// there -- a wrong edge costs a needless re-execution, but pretending to a
// generality it does not have is how the next person stops checking.
const CHUNK_SOURCE_CALL = /(?:^|[^\w.])source\s*\(\s*(['"])([^'"]+)\1/g

export function qmdChunkSourcedFiles(documentPath, projectDir) {
  const abs = join(projectDir, documentPath)
  if (!existsSync(abs)) return []
  const found = []
  for (const [, , ref] of readFileSync(abs, 'utf8').matchAll(CHUNK_SOURCE_CALL)) {
    const rel = relative(projectDir, join(dirname(abs), ref)).replace(/\\/g, '/')
    if (!rel || rel.startsWith('../')) continue
    found.push(rel)
  }
  return found
}

/**
 * The shared library, as a changed-file path: everything under the top-level
 * `shared/` directory. Keyed on the location, not on filenames, so a
 * partition of the directory cannot silently re-arm the fan-out — and so a
 * new file landing in there is library from birth, excluded like the rest.
 *
 * A library change marks nothing stale. The library is no longer part of any
 * document's project; documents that read it keep their last render until
 * their own bytes change. Applied to the canonical form, so an edit through
 * a symlink (`chapters/shared-code.qmd`) excludes exactly like an edit to
 * the target (`shared/shared-code.qmd`).
 */
export function isSharedLibraryPath(rel) {
  const normalized = String(rel || '').replace(/\\/g, '/').replace(/^\.?\/+/, '')
  return normalized === 'shared' || normalized.startsWith('shared/')
}

/**
 * The documents whose results are stale because something they depend on changed.
 *
 * WHY THIS HAS TO EXIST. Quarto's freeze hash is md5 of the document's OWN bytes
 * and nothing else -- `freezeInputHash` reads one file, and that comparison is
 * the only gate before a thaw. So a changed include, a changed sourced script, a
 * changed data file invalidates NOTHING. The document thaws and the page keeps
 * the old numbers.
 *
 * Demonstrated 2026-09-13 with a control: change a sourced script, the page is
 * unchanged; change the document's own bytes, the page updates. The second is
 * what makes the first evidence rather than a broken rig.
 *
 * RENDERING THE WHOLE BOOK DOES NOT FIX IT, which is the part that misleads.
 * Each document is still checked against its own hash, so every unchanged
 * chapter thaws exactly as it would have. Falling back to a whole-project render
 * on a shared-input change therefore buys nothing at all -- it costs the whole
 * book's wall clock and propagates the change to no one.
 *
 * The document whose own bytes changed is not in this list. Quarto's hash
 * already catches that one, and it is the only case it catches.
 *
 * Restored after the book-machinery strip removed it: the standalone CLI
 * imports its caller. The one change from the pre-strip version is the
 * shared-library exclusion below.
 */
export function qmdDocumentsStaleByDependency(outDir, changedFiles = [], sourceLinks = null) {
  const canonical = qmdLinkCanonicalizer(outDir, sourceLinks)
  const changed = new Set(
    (changedFiles || []).map(file => canonical(normalizeChangedPath(file))),
  )
  if (changed.size === 0) return []
  // The library is no longer part of any document's project: a change under
  // `shared/` marks no dependent stale. Without this, one library edit
  // rebuilds every consumer (38 on the course); with it, consumers keep
  // their last render until their own bytes change.
  for (const file of [...changed]) {
    if (isSharedLibraryPath(file)) changed.delete(file)
  }
  if (changed.size === 0) return []

  // WITHOUT navigation links (see qmdDocumentDependencyMap): a link
  // `[text](other.qmd)` is not a build dependency — the linking page renders
  // byte-identically whatever the linked page contains. Measured on the course:
  // index.qmd links every chapter, so link-following marked index stale on
  // every chapter edit and dropped its frozen R results, then rendered nothing
  // for it. Includes, images and `source(...)` edges stay: those genuinely
  // change the depending page.
  const stale = []
  for (const [document, dependencies] of qmdDocumentDependencyMap(outDir, sourceLinks)) {
    // Both forms: a changed target whose bytes a link-root materializes is
    // still the changed document itself, and Quarto's own hash catches it
    // off the materialized bytes.
    if (changed.has(document) || changed.has(canonical(document))) continue
    if ([...dependencies].some(dependency => changed.has(dependency))) stale.push(document)
  }
  return stale
}

export function qmdIncrementalRenderRoots(outDir, changedFiles = [], sourceLinks = null) {
  const documentRoots = qmdDocumentRootSet(outDir)
  const changed = [...new Set((changedFiles || []).map(normalizeChangedPath))]
  if (changed.length === 0) return null
  // Library edits render nothing, not even directly: a shared file is not a
  // document, and its consumers are excluded in the staleness computation.
  const buildable = changed.filter(file => !isSharedLibraryPath(file))
  if (buildable.length === 0) return []
  const direct = buildable.filter(file => documentRoots.has(file))
  const nonRoots = buildable.filter(file => !documentRoots.has(file))
  if (nonRoots.some(isQuartoConfigFile)) return null
  const stale = qmdDocumentsStaleByDependency(outDir, nonRoots, sourceLinks)
  return [...new Set([...direct, ...stale])]
}

// Named by its file: Quarto activates `_quarto-slides.yml` with
// `--profile slides`, so the profile's name and the deck set's authority are
// the same fact and cannot drift apart.
const DECK_PROFILE = 'slides'

/**
 * One `project.render` entry of the deck profile, as deck sources.
 *
 * A literal entry names its file. A `*` entry names a NAMING RULE, and it is
 * expanded against the book's DECLARED CHAPTERS rather than against the
 * directory: `decks/*-slides.qmd` means "the deck of each declared chapter",
 * the chapter's stem substituted for the `*`. The directory decides only
 * whether a named deck exists, never which names to look for.
 *
 * That direction of travel is the whole of this function. Read the other way it
 * is a glob over `decks/`, and what is in `decks/` is not the deck list: an
 * abandoned lecture, an iPad backup, three competing variants of one deck with
 * no chosen source. Each of those is a file that exists and none of them is the
 * deck of a chapter anybody declared, so each arrives in the book, and in a
 * status display each would wear a colour as though it were material. Walking
 * from the declaration excludes them by construction rather than by a filter
 * somebody has to keep current.
 */
function expandRenderEntry(dir, rel, chapterStems, addLog) {
  if (!rel.includes('*')) return existsSync(join(dir, rel)) ? [rel] : []
  const slash = rel.lastIndexOf('/')
  const parent = slash === -1 ? '' : rel.slice(0, slash)
  const pattern = rel.slice(slash + 1)
  if (parent.includes('*')) {
    // Said out loud rather than dropped: a deck the build silently declined to
    // find is a deck that stops appearing with nothing naming the reason.
    addLog(`[qmd] deck profile: ignoring ${rel} — a wildcard directory is not supported`)
    return []
  }
  const parts = pattern.split('*')
  if (parts.length !== 2) {
    addLog(`[qmd] deck profile: ignoring ${rel} — a name rule substitutes one chapter stem, and this names ${parts.length - 1} places to put it`)
    return []
  }
  const roots = []
  for (const stem of chapterStems) {
    const root = (parent ? `${parent}/` : '') + parts[0] + stem + parts[1]
    if (existsSync(join(dir, root))) roots.push(root)
  }
  return roots
}

/**
 * The deck sources `--profile slides` is allowed to build.
 *
 * `_quarto-slides.yml` is a Quarto PROFILE, not a second project: it sets
 * `project: type: default` and `book: null`, so a render under it writes
 * `<deck>.html` beside the source instead of into the book tree, and its
 * `project.render` list is the hand-maintained set of deck sources.
 *
 * That list is the authority, and a `*` in it is a naming rule read against the
 * book's declared chapters — never a listing of a directory. See
 * `expandRenderEntry`: a deck is in the book because a chapter names it, so
 * whatever else is sitting in `decks/` cannot arrive by being there.
 */
export function qmdDeckRenderRoots(dir, addLog = () => {}) {
  for (const name of [`_quarto-${DECK_PROFILE}.yml`, `_quarto-${DECK_PROFILE}.yaml`]) {
    const path = join(dir, name)
    if (!existsSync(path)) continue
    const config = parseYaml(readFileSync(path, 'utf8'))
    const entries = Array.isArray(config?.project?.render) ? config.project.render : []
    // In declaration order, which is the order the chapters are read in, so a
    // deck sits where its chapter does rather than where the alphabet puts it.
    const chapterStems = quartoBookRoots(dir).map((chapter) => basename(chapter).replace(/\.qmd$/i, ''))
    const roots = []
    for (const entry of entries) {
      const rel = String(entry).replace(/\\/g, '/').replace(/^\.?\/+/, '')
      if (!rel) continue
      if (rel.startsWith('!')) {
        addLog(`[qmd] deck profile: ignoring exclusion ${rel}`)
        continue
      }
      for (const root of expandRenderEntry(dir, rel, chapterStems, addLog)) {
        // macOS drops an AppleDouble `._<name>` stub beside a file on a
        // non-native filesystem, and this project has committed several: they
        // match `lectures/*-slides.qmd` exactly as their originals do, are not
        // even UTF-8, and rendering one fails the whole build. The repo's own
        // handout script skips a leading dot for the same reason.
        if (root.split('/').pop().startsWith('.')) {
          addLog(`[qmd] deck profile: skipping ${root} — a dotfile is not a document`)
          continue
        }
        roots.push(root)
      }
    }
    return [...new Set(roots)]
  }
  return []
}

/**
 * Each deck with the chapter it belongs to, or null when it belongs to none.
 *
 * Pairing is stem match — `<chapter>-slides.qmd` belongs to `<chapter>.qmd` —
 * and only when that chapter is a declared book chapter. A deck that matches
 * nothing is not forced onto some chapter's map: it stands on its own, which
 * is what makes this rule safe to apply without renaming anyone's files.
 *
 * THE MATCH IS ON THE STEM, NOT ON THE PATH, and that distinction is the whole
 * of this function. Substituting `-slides.qmd` for `.qmd` in the deck's path
 * assumes a deck sits in the same directory as its chapter -- true while both
 * live in one folder, and false the moment decks and chapters are separated,
 * which is a layout decision rather than a fact about the pairing. The chapter
 * list already says which documents are chapters, so it is the thing to search.
 *
 * The consequence of getting it wrong is not an error. An unpaired deck groups
 * under itself, so it detaches from its chapter's map and stands alone -- a
 * build that succeeds and quietly puts every deck in the wrong place.
 *
 * AMBIGUITY IS REFUSED RATHER THAN GUESSED. Two chapters in different
 * directories can share a stem, and there is no correct way to choose between
 * them. Such a deck is left unpaired and says so, which is recoverable; putting
 * it on the wrong chapter's map is not.
 */
export function qmdDeckChapterPairs(outDir, addLog = () => {}) {
  const byStem = new Map()
  for (const chapter of quartoBookRoots(outDir)) {
    const stem = basename(chapter).replace(/\.qmd$/i, '')
    byStem.set(stem, byStem.has(stem) ? null : chapter)
  }
  return qmdDeckRenderRoots(outDir, addLog).map((deck) => {
    const stem = basename(deck).replace(/-slides\.qmd$/i, '')
    if (`${stem}.qmd` === basename(deck)) return { deck, chapter: null }
    if (!byStem.has(stem)) return { deck, chapter: null }
    const chapter = byStem.get(stem)
    if (chapter === null) {
      addLog(`[qmd] ${deck}: more than one chapter is named ${stem}.qmd, so it is not paired with any of them`)
      return { deck, chapter: null }
    }
    return { deck, chapter }
  })
}

/**
 * Record the source scope a build read, for the relevance filter that decides
 * whether the next revision needs a render. The file list is an explicit
 * input — the service adapter derives it from the project manifest — so this
 * writes but never reads the store. Null skips it (the standalone adapter).
 */
export function writeSourceScopeFile(outDir, files) {
  if (!files) return false
  writeFileSync(
    join(outDir, 'relevant-files.json'),
    JSON.stringify({ generated_at: new Date().toISOString(), files: [...files].sort() }, null, 2),
  )
  return true
}

/**
 * A Quarto build's manifest.
 *
 * Quarto is the one renderer whose view is not a property of its adapter. The
 * registry declares a `view` for `latex`, `latex-slides` and the identity
 * adapters, and deliberately none for `quarto` — because quarto renders a .qmd
 * to a scrolling document or to a reveal deck depending on the `format:` its
 * author wrote, and only the build knows which it produced. That is the same
 * fact `renderedFormat` exists to carry and `viewFormat()` exists to read.
 *
 * So this derives the view from what was rendered rather than from a constant
 * or from the adapter. Getting it from the adapter would mean guessing before
 * quarto ran.
 *
 * Pages come from `pageInfo` unchanged — the same entries written to
 * `page-info.json`, so the manifest and the viewer cannot describe different
 * documents.
 */
export function qmdManifest(project, pageInfo, renderedFormat) {
  const isDeck = renderedFormat === 'slides'
  return createDocumentManifest(project, pageInfo, {
    sourceMapping: 'none',
    view: {
      kind: isDeck ? 'slides' : 'html-pages',
      capabilities: { presentation: isDeck, sourceMapping: false, searchableText: true },
    },
  })
}

// Quarto's `_freeze` is the executed output of every code chunk, keyed by the
// md5 of its source document. It is the difference between a build that
// re-runs R for two hours and one that replays stored results.
//
// It cannot simply live in `output/`, because `output/` is doing three jobs at
// once: it is the Quarto project root, it is the published tree served over
// `/docs/`, and it is the promotion payload walked file-by-file. That
// conflation: the render root pulls in the whole copied source tree,
// which the published tree must not carry.
//
// So `_freeze` lives BESIDE `output/` between builds and is staged in and out
// around the render. It is never a member of the published tree, so it is
// never promoted and never served.
//
// This is the SECOND thing to need that treatment — `.quarto/xref`, `idx` and
// `cites` are the first, seeded and published by the same lists. A third would
// be the signal that the sweep is the wrong shape rather than that each of
// these is a special case.
//
// DELETE THIS PAIR when the build workspace is wired. `advanceBuildWorkspace`
// (`build-workspace.mjs`, added in 121c73dcf, not yet called from the build)
// replaces the per-edit instance with a long-lived per-project worktree, and
// its `clean -fdx -e .quarto -e _freeze -e build-cache -e .biber-par-cache`
// keeps the freeze by construction. At that point `stageFreezeIntoRender` and
// `retainFreezeOutsideRender` are dead code and should go, rather than being
// maintained beside the thing that made them unnecessary.
export const PERSISTENT_FREEZE_DIR = '_freeze'

const persistentFreezePath = outDir => join(dirname(outDir), PERSISTENT_FREEZE_DIR)

/**
 * Overlay the persisted freeze onto the render directory, after the source
 * copy so it WINS over whatever the revision carried.
 *
 * Precedence matters and this is the direction that pays: the records the
 * server computed last build are current for the chapters he just edited,
 * while the committed copy of those same records is stale by definition — he
 * edited the source. Letting the revision win would discard exactly the
 * records this exists to keep. A stale persisted record costs one wasted
 * execution and then corrects itself, because the render writes a fresh one.
 */
export function stageFreezeIntoRender(outDir, addLog = () => {}) {
  const persisted = persistentFreezePath(outDir)
  if (!existsSync(persisted)) return false
  const start = process.hrtime.bigint()
  cpSync(persisted, join(outDir, PERSISTENT_FREEZE_DIR), { recursive: true, force: true })
  rmSync(persisted, { recursive: true, force: true })
  const ms = Math.round(Number(process.hrtime.bigint() - start) / 1e6)
  addLog(`[qmd] staged the persisted freeze into the render in ${ms}ms`)
  return true
}

/**
 * Move the freeze back out of the render directory, BEFORE the publication
 * sweep deletes everything beside the book.
 *
 * A rename, not a copy: both paths are inside the build instance, so this is a
 * metadata operation on the same filesystem and costs nothing regardless of
 * how large the tree is.
 */
export function retainFreezeOutsideRender(outDir, addLog = () => {}) {
  const rendered = join(outDir, PERSISTENT_FREEZE_DIR)
  if (!existsSync(rendered)) return false
  const persisted = persistentFreezePath(outDir)
  rmSync(persisted, { recursive: true, force: true })
  mkdirSync(dirname(persisted), { recursive: true })
  try {
    renameSync(rendered, persisted)
  } catch (error) {
    // EXDEV only: a rename across devices is refused, and the fallback is the
    // copy this exists to avoid. Reported rather than silent, because it turns
    // a free operation into the size of the tree.
    if (error?.code !== 'EXDEV') throw error
    addLog(`[qmd] freeze retain fell back to a copy: ${error.code}`)
    cpSync(rendered, persisted, { recursive: true })
    rmSync(rendered, { recursive: true, force: true })
  }
  addLog('[qmd] kept the freeze beside the output, out of the published tree')
  return true
}

/**
 * Remove handout support filters the render tree does not carry.
 *
 * A generated handout names a warning filter inside its own `<stem>.qmd.support/`
 * directory. When a student hands in the document without that directory, pandoc
 * refuses the render after the whole thing has knitted — over a filter whose only
 * effect is a stderr warning for the student's own render. The work is there and
 * the page is lost.
 *
 * Runs over the copy for every qmd build rather than only for submissions: the
 * build worker has no classroom state to ask, and the rule needs none. A project
 * that carries its support directory is untouched, because the filter is only
 * dropped when the file it names is absent.
 *
 * What was dropped is logged. A build that alters a document silently is the
 * failure this guards against, not one to commit.
 */
// Iterates THE DOCUMENTS — the declared roots and the `.qmd` files they
// include — never the filesystem. It used to walk `outDir` for every `*.qmd`
// on disk, which is a different set and a far larger one: the course tree
// carries 205 `.qmd` files under `scratch/` that no root declares and nothing
// renders, so every build enumerated them and rewrote 62 of them to survive
// references to files that were never copied. Measured 2026-10-02, one
// homework render took 17 minutes against two to three for its neighbours,
// and all 62 log lines named a scratch file.
//
// tlda versions the documents, not the repository holding them. A `.qmd` on
// disk is not a document; one the project declares, or one a declared document
// includes, is. Enumerating from the declaration makes those the same set.
function dropAbsentSupportFilters(outDir, addLog) {
  const documents = new Set()
  for (const root of qmdDocumentRootSet(outDir)) documents.add(normalizeChangedPath(root))
  // An included document carries its own filter lines, so it is in scope even
  // though it is not a root.
  let dependencyMap
  try { dependencyMap = qmdDocumentDependencyMap(outDir) } catch { return }
  for (const [document, dependencies] of dependencyMap) {
    documents.add(normalizeChangedPath(document))
    for (const dependency of dependencies) {
      if (/\.qmd$/i.test(dependency)) documents.add(normalizeChangedPath(dependency))
    }
  }

  for (const rel of documents) {
    const document = join(outDir, rel)
    let original
    try { original = readFileSync(document, 'utf8') } catch { continue }
    if (!original.includes('.qmd.support/')) continue
    const base = dirname(document)
    const { text, dropped } = withoutAbsentSupportFilters(original, ref => existsSync(join(base, ref)))
    if (!dropped.length) continue
    try {
      writeFileSync(document, text)
      addLog(`[qmd] ${rel}: dropped ${dropped.length} absent support filter(s) the render would have died on: ${dropped.join(', ')}`)
    } catch (e) {
      addLog(`[qmd] ${rel}: could not drop absent support filter(s): ${e.message}`)
    }
  }
}

// Overlay declared source onto a seeded render tree.
//
// A seeded output directory already holds the last complete render; the source
// copy must lay the declared tree over it, not replace it. `cpSync` with
// `recursive` cannot do that: when the source entry is a symlink and the
// destination holds a regular file (the course's `_quarto.yml ->
// _quarto_book.yml` over the seeded `_quarto.yml`), it throws EEXIST, and
// `force: true` does not change that on Node 26. And when the source tree
// contains `.git`, the copy drags its read-only objects into the render tree
// and a later copy dies with EACCES.
//
// Per entry: skip `.git`; a symlink replaces whatever stands at the
// destination; a directory recurses, preserving seeded-only entries; a file
// replaces the destination. Seeded-only outputs survive.
export function copySourceTreeOverSeed(src, out) {
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    if (entry.name === '.git') continue
    const from = join(src, entry.name)
    const to = join(out, entry.name)
    if (entry.isSymbolicLink()) {
      rmSync(to, { force: true })
      symlinkSync(readlinkSync(from), to)
    } else if (entry.isDirectory()) {
      mkdirSync(to, { recursive: true })
      copySourceTreeOverSeed(from, to)
    } else {
      rmSync(to, { force: true })
      copyFileSync(from, to)
    }
  }
}

/**
 * Render ONE Quarto document — a chapter or a deck — into a seeded output
 * tree. This is the whole per-document build: the queue admits one row per
 * document, the worker runs this once per row, and each completion merges
 * its entries into the live manifests.
 *
 * Returns the manifest and page list plus `entries` (this document's
 * page-info rows for the live merge) and `publishedPaths` (the output paths
 * this document owns, for the scoped publish).
 */
export async function renderSingleQmdDocument({
  sourceDir: srcDir,
  outputDir: outDir,
  documentRoot,
  name = 'qmd',
  log: addLog = console.log,
  figureStamp = null,
  projectMeta = {},
  sourceScopeFiles = null,
}) {
  if (!srcDir || !outDir) throw new Error('renderSingleQmdDocument requires sourceDir and outputDir')
  if (!documentRoot) throw new Error('renderSingleQmdDocument requires documentRoot')
  if (!existsSync(join(srcDir, documentRoot))) {
    throw new Error(`[qmd] document root not found: ${documentRoot}`)
  }
  const quarto = await resolveQuarto()
  mkdirSync(outDir, { recursive: true })
  const copyStart = process.hrtime.bigint()
  copySourceTreeOverSeed(srcDir, outDir)
  const copyMs = Math.round(Number(process.hrtime.bigint() - copyStart) / 1e6)
  addLog(`[qmd] copied source tree to the output directory in ${copyMs}ms (${describeTreeSize(srcDir)})`)
  dropAbsentSupportFilters(outDir, addLog)
  stageFreezeIntoRender(outDir, addLog)
  await restoreRenv(outDir, addLog)
  return renderSingleDocument({
    quarto, outDir, documentRoot: normalizedBookSource(documentRoot), name, addLog, figureStamp,
    projectMeta, sourceScopeFiles,
  })
}

// Render one document and link its own outputs into the page list: the
// render's outputs become the pages, with provenance, source-line marks,
// figure stamps and the document manifest.
async function renderSingleDocument({
  quarto, outDir, documentRoot, name, addLog, figureStamp, projectMeta, sourceScopeFiles,
}) {
  // Render-diff over the whole workspace: the render writes beside its
  // source, and the setup copy landed before this snapshot, so only the
  // render's own bytes qualify.
  const outBefore = snapshotTreeFiles(outDir)
  await renderInOutput(quarto, outDir, documentRoot, addLog, { project: name })
  const sourceOutputFile = qmdOutputFileForSource(documentRoot)
  const declaredOutputFiles = qmdDeclaredOutputFilesForSource(outDir, documentRoot)
  const outputFiles = qmdRenderedOutputFilesForSource(outDir, documentRoot)
  if (outputFiles.length === 0) {
    throw new Error(`[qmd] render produced neither ${sourceOutputFile} nor _book/${sourceOutputFile}`)
  }
  const missingOutputFiles = qmdMissingDeclaredOutputFiles(outDir, documentRoot)
  if (missingOutputFiles.length > 0) {
    throw new Error(`[qmd] render did not produce declared output(s): ${missingOutputFiles.join(', ')}`)
  }
  const pageInfo = []
  let anyDeck = false
  const hasAlternates = declaredOutputFiles.length > 1
  for (const outputFile of outputFiles) {
    const renderedPath = join(outDir, outputFile)
    const rootSource = readFileSync(join(outDir, documentRoot), 'utf8')
    const rendered = stampFigureUrls(markQuartoSourceLines(
      injectQuartoOutputProvenance(readFileSync(renderedPath, 'utf8'), rootSource, documentRoot),
      rootSource,
    ), figureStamp, dirname(renderedPath))
    writeFileSync(renderedPath, rendered)
    const isDeck = isRevealDeck(rendered)
    anyDeck ||= isDeck
    const variant = hasAlternates ? (isDeck ? 'slides' : 'chapter') : undefined
    if (isDeck) {
      const deck = deckPageInfo(rendered, outputFile)
      pageInfo.push(qmdDeckPageInfo(documentRoot, deck, variant))
      addLog(`[qmd] ${documentRoot}: one deck document, ${deck.slides.length} slides`)
    } else {
      pageInfo.push({
        file: outputFile,
        width: DEFAULT_WIDTH,
        height: DEFAULT_HEIGHT,
        title: titleFromRenderedHtml(rendered, documentRoot.replace(/\.qmd$/i, '')),
        format: 'qmd',
        ...(variant && { variant }),
        source: { type: 'project-source', format: 'qmd', file: documentRoot },
      })
    }
  }
  writeFileSync(join(outDir, 'page-info.json'), JSON.stringify(pageInfo, null, 2))
  const chapterPages = pageInfo.filter(entry => entry.variant !== 'slides')
  const toc = extractHtmlToc(outDir, chapterPages)
  if (pageInfo.some(entry => entry.variant === 'slides') && chapterPages.length > 0) {
    toc.push({ title: 'Slides', level: 'section', page: 1, variant: 'slides' })
  }
  writeFileSync(join(outDir, 'toc.json'), JSON.stringify(toc, null, 2))
  writeSourceScopeFile(outDir, sourceScopeFiles)
  const renderedFormat = anyDeck && pageInfo.every(entry => entry.variant !== 'chapter') ? 'slides' : 'html'
  addLog(`[qmd] ${name}: rendered ${documentRoot}`)
  const declaredPaths = qmdDocumentPublishedPaths(outDir, documentRoot)
  const freshPaths = diffTreeFiles(outDir, outBefore)
    .filter(rel => !QMD_UNPUBLISHED_BOOK_FILES.has(basename(rel)))
    .filter(rel => rel !== '_freeze' && !rel.startsWith('_freeze/') && rel !== '.quarto' && !rel.startsWith('.quarto/'))
  // Authored resources the render merely references: they were copied into
  // place by setup before the snapshot, so the diff cannot see them, and on
  // a first publication nothing else would carry them. The dependency
  // closure names them; only files actually present ride along. Uncaught by
  // design: a scan failure must fail the render loudly rather than publish
  // a silently underbuilt document.
  const closure = scanMarkdownDependencyClosure(documentRoot, outDir, { includeNavigationLinks: false })
  const depPaths = (closure.assets || []).filter(rel => existsSync(join(outDir, rel)))
  return {
    ok: true,
    error: null,
    keptStanding: false,
    kind: anyDeck ? 'deck' : 'chapter',
    documentRoot,
    manifest: qmdManifest(projectMeta, pageInfo, renderedFormat),
    nativePageInfo: pageInfo,
    toc,
    bookDir: null,
    entries: pageInfo,
    publishedPaths: [...new Set([...declaredPaths, ...freshPaths, ...depPaths])],
    quartoYml: null,
    deckPairs: [],
    declaredSources: [documentRoot],
    linkState: null,
  }
}

// Book-tree files a scoped publish never carries, even when the render
// wrote them: manifests merge on the live tree under the publication lock,
// and the whole-book search index must not be clobbered by a one-document
// render — its refresh awaits a full assembly.
const QMD_UNPUBLISHED_BOOK_FILES = new Set([
  'page-info.json', 'toc.json', 'document-manifest.json', 'relevant-files.json',
  'source-scope.json', 'tlda-manifest.json', 'search.json',
])

// Snapshot a tree's files as rel -> mtime:size, for the render diff. Files
// only; symlinks compare by their own link metadata and are never followed.
// A missing snapshot root is an empty tree (first build: no _book yet).
// Any other read failure is loud — silently snapshotting a partial tree
// would publish an underbuilt book as complete.
function snapshotTreeFiles(root) {
  const snap = new Map()
  const walk = (dir, isRoot) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      if (isRoot && error?.code === 'ENOENT') return
      throw new Error(`[qmd] cannot snapshot ${dir}: ${error?.message || error}`)
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      const rel = relative(root, full).replace(/\\/g, '/')
      if (entry.isDirectory()) {
        if (!entry.isSymbolicLink()) walk(full, false)
        continue
      }
      try {
        const stat = lstatSync(full)
        snap.set(rel, `${stat.mtimeMs}:${stat.size}`)
      } catch { /* vanished between the listing and the stat: absent is absent */ }
    }
  }
  walk(root, true)
  return snap
}

// Rels new or changed since the snapshot: what this render wrote. Deletions
// are not reported — a scoped publish never deletes. Same loudness rule as
// the snapshot: only a missing root is empty, anything else throws.
function diffTreeFiles(root, before) {
  const fresh = []
  const walk = (dir, isRoot) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      if (isRoot && error?.code === 'ENOENT') return
      throw new Error(`[qmd] cannot diff ${dir}: ${error?.message || error}`)
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      const rel = relative(root, full).replace(/\\/g, '/')
      if (entry.isDirectory()) {
        if (!entry.isSymbolicLink()) walk(full, false)
        continue
      }
      let mark = null
      try {
        const stat = lstatSync(full)
        mark = `${stat.mtimeMs}:${stat.size}`
      } catch { /* vanished between the listing and the stat: absent is not fresh */ }
      if (mark !== null && before.get(rel) !== mark) fresh.push(rel)
    }
  }
  walk(root, true)
  return fresh
}

// The output paths one document owns: its rendered pages plus their `_files`
// sidecars, never manifests (the live merge owns those). `site_libs` rides
// along: it is shared runtime the render rewrites. The render diff at the
// call site unions in anything else the render wrote (authored `resources:`
// and the like); this is the declared base.
function qmdDocumentPublishedPaths(outDir, documentRoot) {
  const paths = []
  const pushDir = rel => {
    if (rel && existsSync(join(outDir, rel))) {
      try {
        if (lstatSync(join(outDir, rel)).isDirectory()) paths.push(rel)
      } catch { /* vanished mid-listing; the publish skips it */ }
    }
  }
  const pushFilesDir = fileRel => {
    const filesRel = join(dirname(fileRel), `${basename(fileRel, '.html')}_files`).replace(/\\/g, '/')
    pushDir(filesRel)
  }
  for (const file of qmdRenderedOutputFilesForSource(outDir, documentRoot)) {
    paths.push(file)
    pushFilesDir(file)
  }
  pushDir('site_libs')
  return [...new Set(paths)]
}

