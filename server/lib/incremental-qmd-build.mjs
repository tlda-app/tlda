/**
 * incremental-qmd-build.mjs — host-independent incremental Quarto build/link engine.
 *
 * The SAME engine the app build-service adapter and the standalone CLI adapter
 * call. It takes explicit inputs (a materialized source tree, an output
 * destination, a changed-file set, build options and a log callback) and
 * produces a deterministic output tree: rendered HTML plus page-info.json,
 * toc.json and the document manifest.
 *
 * Host independence is structural, not promised: this module imports no
 * project store, no build instance, no publication path and no credentials —
 * only the filesystem, child processes, and pure document helpers. The
 * tlda project-store/build-instance/publication coupling lives in the thin
 * build-service adapter (`buildQmdDocument` in build-qmd.mjs), which calls
 * `buildIncrementalQmd` with materialized paths.
 *
 * An empty destination (or one with no prior manifest) is the FIRST
 * incremental run, not a separate full-render implementation: it flows through
 * this same engine down the whole-project branch. There is no app-only
 * full-render path to retain.
 *
 * Extracted verbatim from build-qmd.mjs: the render behaviour below is
 * unchanged, only the inputs are explicit.
 */

import { copyFileSync, existsSync, readFileSync, readlinkSync, writeFileSync, mkdirSync, cpSync, readdirSync, renameSync, rmSync, symlinkSync, lstatSync, statSync } from 'fs'
import { createHash } from 'crypto'
import { basename, dirname, join, posix, relative, resolve } from 'path'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { parse as parseYaml } from 'yaml'

import { scanMarkdownDependencyClosure, scanMarkdownDeps } from '../../shared/markdown-deps.mjs'
import { createDocumentManifest, readDocumentManifest } from './document-manifest.mjs'
import { deckPageInfo } from './slides-parser.mjs'
import { extractHtmlToc } from './html-toc-extractor.mjs'
import { withoutAbsentSupportFilters } from './qmd-support-filters.mjs'
import { findTldaManifests, manifestTitleFromHtml, readTldaManifest } from './tlda-manifest.mjs'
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

export function qmdRenderedOutputFileForSource(outDir, sourceFile) {
  return qmdRenderedOutputFilesForSource(outDir, sourceFile)[0] || null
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

export function assembleQuartoBookToc(bookToc, chapterPages, deckPages, missingDecks = []) {
  const deckByChapter = new Map()
  for (let i = 0; i < deckPages.length; i++) {
    const deck = deckPages[i]
    const entries = deckByChapter.get(deck.map) || []
    // `deckOf` names the chapter root this deck belongs to, so the panel can
    // put the deck affordance beside its chapter without parsing titles. The
    // section row itself stays: it is the deck's own row, carrying its own
    // bullet mark and fold position.
    entries.push({ title: `${deck.title} — Slides`, level: 'section', page: chapterPages.length + i + 1, deckOf: deck.map })
    deckByChapter.set(deck.map, entries)
  }
  // A declared deck with no render still gets a row, beside its chapter, with
  // NO PAGE. `page` numbers a row into `pages[n - 1]`, so there is no number
  // that could be right here and a wrong one sends the reader to somebody
  // else's document; `source` is what identifies it instead, and a reader that
  // cannot navigate it is correct — there is nothing to navigate to. Without
  // this the deck simply vanishes from the contents when it breaks, which is
  // the failure hardest to notice and the one worth noticing most.
  for (const { deck, chapter } of missingDecks) {
    const title = basename(deck).replace(/-slides\.qmd$/i, '').replace(/^chapter-/, '').replace(/-/g, ' ')
    const entries = deckByChapter.get(chapter || deck) || []
    entries.push({ title: `${title} — Slides`, level: 'section', page: null, source: deck, unbuilt: true, deckOf: chapter || deck })
    deckByChapter.set(chapter || deck, entries)
  }
  const toc = []
  const attachedDecks = new Set()
  for (const entry of bookToc) {
    const chapter = chapterPages[entry.page - 1]?.source?.file
    // `chapterRoot` is the declared chapter root this row is, so the panel can
    // match a deck row's `deckOf` against it exactly. Titles reflow through
    // renders; roots are the pairing the build already used.
    toc.push({ ...entry, chapterRoot: chapter })
    const attached = deckByChapter.get(chapter) || []
    toc.push(...attached)
    for (const deck of attached) attachedDecks.add(deck.page)
  }
  for (let i = 0; i < deckPages.length; i++) {
    const page = chapterPages.length + i + 1
    if (!attachedDecks.has(page)) toc.push({ title: `${deckPages[i].title} — Slides`, level: 'chapter', page, deckOf: deckPages[i].map })
  }
  return toc
}

function isNativeTldaProject(dir) {
  for (const name of ['_quarto.yml', '_quarto.yaml']) {
    const path = join(dir, name)
    if (!existsSync(path)) continue
    const config = parseYaml(readFileSync(path, 'utf8'))
    return config?.project?.type === 'tlda'
  }
  return false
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

export function qmdMissingSeedRoots(declaredRoots, priorDocumentManifest, outDir = null) {
  if (!priorDocumentManifest) return []
  const seeded = new Set(
    (priorDocumentManifest.pages || [])
      .filter(page => !outDir || (page?.file && existsSync(join(outDir, page.file))))
      .map(page => normalizedBookSource(page?.source?.file))
      .filter(Boolean),
  )
  return (declaredRoots || []).filter(root => !seeded.has(normalizedBookSource(root)))
}

/**
 * Quarto's tlda manifest derives a source name from the rendered HTML name.
 * A document with `output-file:` therefore names a .qmd that does not exist.
 * Recover the authored root by matching the rendered file to the output each
 * root declares; the root is what provenance and source editing must address.
 */
export function resolveQuartoBookPageSources(dir, pageInfo) {
  const sourceByOutput = new Map()
  for (const source of quartoBookRoots(dir)) {
    for (const output of qmdDeclaredOutputFilesForSource(dir, source)) {
      sourceByOutput.set(output.replace(/^_book\//, ''), source)
    }
  }
  return pageInfo.map(page => {
    const manifestSource = String(page.source?.file || '').replace(/\\/g, '/').replace(/^\.?\/+/, '')
    if (manifestSource && existsSync(join(dir, manifestSource))) return page
    const rendered = String(page.file || '').replace(/\\/g, '/').replace(/^\.?\/+/, '').replace(/^_book\//, '')
    const source = sourceByOutput.get(rendered)
    return source ? { ...page, source: { ...page.source, file: source } } : page
  })
}

/**
 * Join the chapters a component render wrote without a manifest row.
 *
 * A component render never rewrites `tlda-manifest.json`, so a newly added
 * chapter lands in `_book/` with no manifest row pointing at it. Splice each
 * such rendered-but-unmanifested chapter into the seeded page list at the
 * position `_quarto.yml` declares, before the provenance loop and the ToC
 * build that both read that list.
 */
export function joinRenderedButUnmanifestedChapters(outDir, seededPageInfo, bookDir, addLog = () => {}) {
  const prefix = relative(outDir, bookDir).replace(/\\/g, '/')
  const declaredBookSources = quartoBookRoots(outDir)
  const renderedPageInfo = [...seededPageInfo]
  for (const source of declaredBookSources) {
    const normalizedSource = String(source).replace(/\\/g, '/').replace(/^\.?\/+/, '')
    if (renderedPageInfo.some(page => normalizedBookSource(page.source?.file) === normalizedBookSource(normalizedSource))) continue
    const renderedOutput = qmdRenderedOutputFilesForSource(outDir, normalizedSource)
      .map(output => String(output).replace(/\\/g, '/').replace(/^\.?\/+/, ''))
      .find(output => existsSync(join(outDir, output)))
    if (!renderedOutput) continue
    const renderedHtml = readFileSync(join(outDir, renderedOutput), 'utf8')
    // A failure placeholder on disk is not a render. The per-unit link step
    // writes placeholders for not-yet-rendered chapters and then runs again,
    // so without this the second pass joins its own placeholders as working
    // renders. They fall through to the failed-chapter row below instead,
    // which names them honestly.
    if (renderedHtml.includes('tlda-build-failure')) continue
    const file = prefix
      ? `${prefix}/${renderedOutput.replace(/^_book\//, '')}`
      : renderedOutput
    const title = manifestTitleFromHtml(renderedHtml, renderedOutput)
    const position = declaredBookSources.indexOf(normalizedSource)
    let insertAt = renderedPageInfo.length
    if (position !== -1) {
      for (let i = 0; i < renderedPageInfo.length; i++) {
        const otherPosition = declaredBookSources.indexOf(String(renderedPageInfo[i].source?.file || '').replace(/\\/g, '/').replace(/^\.?\/+/, ''))
        if (otherPosition === -1 || otherPosition > position) { insertAt = i; break }
      }
    }
    renderedPageInfo.splice(insertAt, 0, {
      file,
      width: 800,
      height: 1200,
      title,
      format: 'qmd',
      source: { type: 'project-source', format: 'qmd', file: normalizedSource },
    })
    addLog(`[qmd] ${normalizedSource}: rendered without a manifest row — joined the book at position ${insertAt + 1}`)
  }
  return renderedPageInfo
}

/**
 * Realize the book hierarchy declared in `_quarto.yml` against the pages that
 * Quarto rendered. Page titles remain document metadata; part/chapter level and
 * order come from the authored book structure, never from rendered navigation.
 */
export function quartoBookToc(dir, pageInfo) {
  let config
  for (const name of ['_quarto.yml', '_quarto.yaml']) {
    const path = join(dir, name)
    if (!existsSync(path)) continue
    config = parseYaml(readFileSync(path, 'utf8'))
    break
  }
  const chapters = config?.book?.chapters
  if (!Array.isArray(chapters)) return null

  const partSources = new Set()
  const declaredSources = []
  const visit = (value, level = 'chapter') => {
    if (typeof value === 'string') {
      if (!value.toLowerCase().endsWith('.qmd')) return
      const source = normalizedBookSource(value)
      if (!declaredSources.includes(source)) declaredSources.push(source)
      if (level === 'part') partSources.add(source)
      return
    }
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry, level)
      return
    }
    if (!value || typeof value !== 'object') return
    if (value.part) visit(value.part, 'part')
    if (value.chapters) visit(value.chapters, 'chapter')
  }
  visit(chapters)

  const renderedSources = pageInfo.map(page => normalizedBookSource(page.source?.file))
  let previous = -1
  for (const source of declaredSources) {
    const position = renderedSources.indexOf(source)
    if (position === -1) throw new Error(`[toc] _quarto.yml declares ${source}, but the render did not produce it`)
    if (position <= previous) throw new Error(`[toc] rendered page order disagrees with _quarto.yml at ${source}`)
    previous = position
  }

  return pageInfo.map((page, index) => {
    const source = renderedSources[index]
    return {
      title: page.title || source || `Page ${index + 1}`,
      level: partSources.has(source) ? 'part' : 'chapter',
      page: index + 1,
    }
  })
}

export function orderQuartoBookPages(dir, pageInfo) {
  const declaredOrder = quartoBookRoots(dir).map(normalizedBookSource)
  return pageInfo.sort((a, b) => (
    declaredOrder.indexOf(normalizedBookSource(a.source?.file))
    - declaredOrder.indexOf(normalizedBookSource(b.source?.file))
  ))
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
 * Returns the count synced, so the caller can tell "artifacts moved" from
 * "nothing needed doing" from "nothing could be done".
 */
export function syncUnplacedChangedFiles(outDir, bookDir, orphans, referenced, addLog = () => {}) {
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

/**
 * The documents a change set renders: every changed root plus every document
 * whose dependencies changed. Null means the whole project; [] means the set
 * resolved to nothing renderable (artifacts only — the caller syncs those and
 * renders nothing).
 *
 * The rule is total: every changed file maps somewhere, and a set that omits
 * a changed root is never returned. The old rule returned null on ANY non-root
 * and let a stale-fallback substitute the wrong set — measured on the course,
 * chapter + `_quarto.yml` rendered only index.qmd while the chapter edit sat
 * silently missing from its page and the build reported success. Config still
 * widens to the whole project (its fan-out is every page), but the widening is
 * announced with the files that caused it rather than failing over silently.
 */
export function qmdIncrementalRenderRoots(outDir, changedFiles = [], sourceLinks = null) {
  const documentRoots = qmdDocumentRootSet(outDir)
  const changed = [...new Set((changedFiles || []).map(normalizeChangedPath))]
  if (changed.length === 0) return null
  const direct = changed.filter(file => documentRoots.has(file))
  const nonRoots = changed.filter(file => !documentRoots.has(file))
  if (nonRoots.some(isQuartoConfigFile)) return null
  const stale = qmdDocumentsStaleByDependency(outDir, nonRoots, sourceLinks)
  return [...new Set([...direct, ...stale])]
}

/**
 * The order a per-document render queue drains in: most-recently-edited first.
 *
 * Tiers, in order: the triggering change set (what he just edited is what he
 * is working on), the visible document when a fresh hint names one, documents
 * stale by dependency, then everything else. Each tier keeps book order, and
 * the roots array lists chapters before decks, so within a tier chapters drain
 * before decks. The change set outranks the hint deliberately: the hint can
 * name a document from an hour ago, the change set cannot.
 *
 * Pure: takes root lists, returns the roots sorted. Comparison is by
 * normalized book source, so `./x.qmd`, `x.qmd` and `x.handout.qmd` meet.
 */
/**
 * The tier `orderQmdRenderQueue` sorts a root into: the triggering change set
 * first, the visible hint second, stale-by-dependency third, everything else
 * last. Exported so the queue's unit events name the same reason the ordering
 * used — one function, not two comparisons that can disagree.
 */
export function qmdUnitTier(root, { changedFiles = [], staleByDependency = [], visibleSources = [] } = {}) {
  const key = normalizedBookSource(root)
  if ((changedFiles || []).some(file => normalizedBookSource(file) === key)) return 'changed'
  if ((visibleSources || []).some(file => normalizedBookSource(file) === key)) return 'visible'
  if ((staleByDependency || []).some(file => normalizedBookSource(file) === key)) return 'stale'
  return 'queued'
}

const QMD_UNIT_TIER_RANK = Object.freeze({ changed: 0, visible: 1, stale: 2, queued: 3 })

// Whether two source lists name the same set once normalized: a boundary
// re-rank against an unchanged hint is a no-op, and must not re-sort the
// queue or log a re-rank that changed nothing.
export function sameSourceSet(a, b) {
  const norm = list => [...new Set((list || []).map(normalizedBookSource))].sort()
  const left = norm(a)
  const right = norm(b)
  return left.length === right.length && left.every((file, index) => file === right[index])
}

// How many still-queued roots a unit hook reports: the display shows the
// head plus a count, not the whole drain. The engine bounds it so every
// emitter agrees without each choosing its own limit.
export const QMD_QUEUE_EVENT_REMAINDER_BOUND = 12

export function orderQmdRenderQueue(roots, { changedFiles = [], staleByDependency = [], visibleSources = [] } = {}) {
  const rank = new Map((roots || []).map((root, index) => [normalizedBookSource(root), index]))
  const sets = { changedFiles, staleByDependency, visibleSources }
  const tier = root => QMD_UNIT_TIER_RANK[qmdUnitTier(root, sets)]
  return [...(roots || [])].sort((a, b) => (
    (tier(a) - tier(b)) || (rank.get(normalizedBookSource(a)) - rank.get(normalizedBookSource(b)))
  ))
}

/**
 * The page sources the post-render loop may rewrite, as a set: this build's
 * components, plus whatever the book join admitted that the seed did not
 * already carry. A whole-project render (null scope) admits everything; an
 * incremental render admits its components and its newly-joined chapters, and
 * every seeded page passes through byte-identical.
 */
export function qmdFreshPageSources(renderedPageInfo, componentPages, seededSources, incrementalRoots) {
  const fresh = new Set((componentPages || []).map(page => normalizedBookSource(page.source?.file)))
  if (incrementalRoots === null) {
    for (const page of renderedPageInfo || []) fresh.add(normalizedBookSource(page.source?.file))
  } else {
    for (const page of renderedPageInfo || []) {
      if (!seededSources.has(normalizedBookSource(page.source?.file))) fresh.add(normalizedBookSource(page.source?.file))
    }
  }
  return fresh
}

/**
 * An incremental scope is sound only on top of a seeded prior render: without
 * carried outputs, every unrendered document would publish as a stub and every
 * unrendered deck would drop. A render that asked for incremental files but
 * received no seed renders everything instead. seeded is true (carried),
 * false (asked, absent), or null (this render has no seed concept).
 */
export function changedFilesWithSeedFallback(changedFiles, seeded) {
  if (seeded === false && (changedFiles || []).length > 0) return null
  return changedFiles
}

export function clearQmdFreeze(outDir, root) {
  const normalized = String(root).replace(/\\/g, '/').replace(/^\.?\/+/, '').replace(/\.qmd$/i, '')
  rmSync(join(outDir, '_freeze', normalized), { recursive: true, force: true })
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
 */
export function qmdDocumentsStaleByDependency(outDir, changedFiles = [], sourceLinks = null) {
  const canonical = qmdLinkCanonicalizer(outDir, sourceLinks)
  const changed = new Set(
    (changedFiles || []).map(file => canonical(normalizeChangedPath(file))),
  )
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

/**
 * Publish a component render that Quarto wrote beside its source.
 *
 * Some book formats write a single-file render directly into the book output;
 * others write beside the source even though `quarto inspect` resolves the
 * project as a book. The latter is publishable only when it is still a prose
 * document. Refusing reveal output is the guard that prevents the incident in
 * which directory metadata turned a chapter into a deck and that deck replaced
 * the last good prose page.
 */
export function publishIncrementalQmdOutput(outDir, root) {
  const rendered = qmdOutputFileForSource(root)
  const sourceHtml = join(outDir, rendered)
  if (!existsSync(sourceHtml)) return false
  const html = readFileSync(sourceHtml, 'utf8')
  if (isRevealDeck(html)) {
    throw new Error(`[qmd] ${root}: component render produced a reveal deck instead of a book chapter`)
  }
  const manifest = readTldaManifest(outDir)
  const bookHtml = join(manifest ? dirname(manifest.path) : join(outDir, '_book'), rendered)
  mkdirSync(dirname(bookHtml), { recursive: true })
  cpSync(sourceHtml, bookHtml)

  const sourceFiles = join(outDir, rendered.replace(/\.html$/i, '_files'))
  if (existsSync(sourceFiles)) {
    const bookFiles = join(manifest ? dirname(manifest.path) : join(outDir, '_book'), rendered.replace(/\.html$/i, '_files'))
    rmSync(bookFiles, { recursive: true, force: true })
    cpSync(sourceFiles, bookFiles, { recursive: true })
  }
  return true
}

function escapeHtml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function sourceTitle(outDir, root) {
  try {
    const source = readFileSync(join(outDir, root), 'utf8')
    // The document's own declared title first: it is what Quarto renders as
    // the page title, so a chapter that failed to render keeps its real name.
    const frontMatter = source.match(/^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
    if (frontMatter) {
      try {
        const title = parseYaml(frontMatter[1])?.title
        if (typeof title === 'string' && title.trim()) return title.trim()
        if (typeof title === 'number') return String(title)
      } catch {
        // Malformed front matter still falls through to the authored heading.
      }
    }
    // Otherwise the first top-level heading outside fenced code blocks. A bare
    // `^# ` scan matches R comments (`# plot ...`) inside ```r fences —
    // measured 2026-09-30, when a failed bootstrap homework took a code
    // comment as its TOC title. Front matter is skipped the same way: YAML
    // comments start with `#` too.
    const body = frontMatter ? source.slice(frontMatter[0].length) : source
    let inFence = false
    for (const line of body.split(/\r?\n/)) {
      if (/^(`{3,}|~{3,})/.test(line.trimStart())) { inFence = !inFence; continue }
      if (inFence) continue
      const heading = line.match(/^#\s+(.+)$/)
      if (heading) return heading[1].replace(/\{[^}]*\}\s*$/, '').trim() || basename(root, '.qmd')
    }
    return basename(root, '.qmd')
  } catch {
    return basename(root, '.qmd')
  }
}

function failedChapterPage(outDir, root, error) {
  const rendered = `_book/${qmdDeclaredOutputFilesForSource(outDir, root)[0]}`
  const title = sourceTitle(outDir, root)
  mkdirSync(dirname(join(outDir, rendered)), { recursive: true })
  writeFileSync(join(outDir, rendered), `<!doctype html><html><head><title>${escapeHtml(title)}</title></head><body><main><h1>${escapeHtml(title)}</h1><section class="tlda-build-failure"><h2>This chapter did not build</h2><pre>${escapeHtml(error)}</pre></section></main></body></html>\n`)
  return {
    file: rendered, width: 800, height: 1200, title, format: 'qmd', working: false, error,
    source: { type: 'project-source', format: 'qmd', file: root },
  }
}

// The manifest row for a chapter whose render failed but whose page stands:
// the file is the last good render, already in the tree, and `working` is
// false so the build reads partial and the page reads stale. Writes no
// bytes — the tree is the standing page.
function standingChapterPage(outDir, root, error) {
  const rendered = `_book/${qmdDeclaredOutputFilesForSource(outDir, root)[0]}`
  let title
  try {
    title = manifestTitleFromHtml(readFileSync(join(outDir, rendered), 'utf8'), rendered) || sourceTitle(outDir, root)
  } catch {
    title = sourceTitle(outDir, root)
  }
  return {
    file: rendered, width: 800, height: 1200, title, format: 'qmd', working: false, error,
    source: { type: 'project-source', format: 'qmd', file: root },
  }
}

function successfulChapterPage(outDir, root) {
  const rendered = qmdRenderedOutputFilesForSource(outDir, root).find(file => file.startsWith('_book/'))
  if (!rendered) throw new Error(`[qmd] ${root}: component render produced no book page`)
  return {
    file: rendered, width: 800, height: 1200,
    title: manifestTitleFromHtml(readFileSync(join(outDir, rendered), 'utf8'), rendered),
    format: 'qmd', working: true,
    source: { type: 'project-source', format: 'qmd', file: root },
  }
}

// Named by its file: Quarto activates `_quarto-slides.yml` with
// `--profile slides`, so the profile's name and the deck set's authority are
// the same fact and cannot drift apart.
const DECK_PROFILE = 'slides'

// The linear profile renders each deck as a scrolling HTML document instead
// of a reveal deck. Same naming rule: `_quarto-linear.yml` activates with
// `--profile linear`.
const LINEAR_PROFILE = 'linear'

// Deck sources pin `format: r-wasm/live-revealjs` in their own front matter,
// which beats the linear profile's format block (measured: without forcing,
// `--profile linear` renders reveal a second time). The linear pass forces
// with `--to`: the same live extension, html base, so webr cells and the
// OJS runtime keep working and only the presentation changes.
const LINEAR_FORMAT = 'r-wasm/live-html'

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
 * Move a deck's render into the book tree, where publication can reach it.
 *
 * This is a copy from beside the source, which is exactly what the component
 * chapter render must NOT do — and the difference is the whole point. A chapter
 * renders as part of the book project and lands in the book tree already; a
 * deck renders under `book: null`, so beside the source is genuinely where its
 * HTML is. The book tree is also all that survives `retainNativeTldaRender`,
 * so a deck left outside it is a deck that never reaches a reader.
 */
export function publishDeckIntoBook(outDir, bookDir, deck, addLog = () => {}) {
  const rendered = deck.replace(/\.qmd$/i, '.html')
  const source = join(outDir, rendered)
  if (!existsSync(source)) {
    addLog(`[build] ${deck}: render succeeded but ${rendered} is missing beside the source — publishing skipped, last good keeps serving`)
    return false
  }
  const target = join(bookDir, rendered)
  mkdirSync(dirname(target), { recursive: true })
  cpSync(source, target)
  const sourceFiles = join(outDir, rendered.replace(/\.html$/i, '_files'))
  if (existsSync(sourceFiles)) {
    const targetFiles = join(bookDir, rendered.replace(/\.html$/i, '_files'))
    rmSync(targetFiles, { recursive: true, force: true })
    cpSync(sourceFiles, targetFiles, { recursive: true })
  }
  return true
}

/**
 * Render each deck, and let a deck that fails fail alone.
 *
 * Builds are doc-by-doc, so a doc's failure is that doc's failure. A chapter
 * render still takes the build down with it — the chapter IS the document being
 * published — but a broken deck must not stop its chapter's edit from reaching
 * the reader: under project-per-chapter there was no deck in a chapter's build
 * to block it, and the bar this replaces it against is that the one-project book
 * be no less usable for developing a chapter.
 *
 * The failure is recorded with the `[build] ` marker, which is what puts it on
 * `/api/projects/<name>/build/errors` rather than only in the log nobody reads.
 * A stale deck that says so is the point; a stale deck that is silent is the
 * failure this exists to avoid.
 *
 * Returns the decks that failed. They are not published, so what stays on the
 * shelf is the last good render — never the half-written output of the render
 * that just failed.
 */
/**
 * Whether the seeded book tree already carries a render of this deck page.
 *
 * A failed deck keeps its standing render — but only when one stands. A deck
 * that never rendered has no page, and the failure line must say 404 rather
 * than claiming a last-good render is served. The check reads the seeded
 * book directory, the same tree the link step publishes from, so it answers
 * what the reader actually gets.
 */
export function qmdStandingDeckRenderExists(outDir, deck, { linear = false } = {}) {
  const renderedProject = readTldaManifest(outDir)
  const bookDir = renderedProject ? dirname(renderedProject.path) : join(outDir, '_book')
  const rendered = linear
    ? deck.replace(/\.qmd$/i, '-linear.html')
    : deck.replace(/\.qmd$/i, '.html')
  return existsSync(join(bookDir, rendered))
}

export function qmdMissingStandingDeckRoots(outDir, deckPairs) {
  return (deckPairs || [])
    .map(({ deck }) => deck)
    .filter(deck => !qmdStandingDeckRenderExists(outDir, deck))
}

function sweepProfileManifests(outDir, before, addLog, label) {
  for (const path of findTldaManifests(outDir)) {
    if (before.has(path)) continue
    addLog(`[qmd] ${label} profile: discarding the manifest its render wrote at ${relative(outDir, path)}`)
    rmSync(path, { force: true })
  }
}

/**
 * Render one deck under the slides profile. Returns true on success.
 *
 * Extracted from `renderDeckSet` so the per-document queue renders a deck as
 * one unit: same profile render, same manifest sweep, same honest failure
 * line. The sweep runs per deck rather than per set because a per-unit link
 * step runs between units, and a stray profile manifest breaks its
 * `readTldaManifest` with "Multiple tlda-manifest.json files found".
 */
export async function renderOneDeck(quarto, outDir, deck, addLog, { project = null, clearFreeze = true } = {}) {
  // MEASURED, against the guess that replaced it: rendering the deck file that
  // IS the profile's whole render list counts as rendering everything, so
  // Quarto sets QUARTO_PROJECT_RENDER_ALL and the tlda extension's post-render
  // writes a manifest — at the profile's output dir, which under
  // `type: default` is the project root. The next `readTldaManifest` then finds
  // two and fails the build with "Multiple tlda-manifest.json files found".
  //
  // The deck render made it, so the deck render clears it. Only manifests that
  // were not there beforehand: a project whose own output dir is the root
  // would otherwise have its real manifest deleted here.
  const before = new Set(findTldaManifests(outDir))
  if (clearFreeze) clearQmdFreeze(outDir, deck)
  try {
    const renderStart = process.hrtime.bigint()
    await renderInOutput(quarto, outDir, deck, addLog, { project, profile: DECK_PROFILE })
    const renderMs = Math.round(Number(process.hrtime.bigint() - renderStart) / 1e6)
    // Measured per deck, same contract as the chapter line: a fact about
    // this render, safe for any surface to show.
    addLog(`[qmd] ${deck}: rendered in ${renderMs}ms`)
    getBuildOutputSink()?.(project || 'qmd', `${deck}: rendered in ${renderMs}ms`, 0)
    return true
  } catch (e) {
    const message = e?.message || e
    if (qmdStandingDeckRenderExists(outDir, deck)) {
      addLog(`[build] deck ${deck} failed to render; its last good render is still being served: ${message}`)
    } else {
      addLog(`[build] deck ${deck} failed to render; no render of this deck is published, so its page is a 404: ${message}`)
    }
    return false
  } finally {
    sweepProfileManifests(outDir, before, addLog, 'deck')
  }
}

export async function renderDeckSet(quarto, outDir, decks, addLog, { project = null } = {}) {
  const failed = new Set()
  for (const deck of decks) {
    if (!await renderOneDeck(quarto, outDir, deck, addLog, { project })) failed.add(deck)
  }
  return failed
}

/**
 * Render one chapter as a queue unit. Returns `{ ok, page, keptStanding }`.
 *
 * A chapter that fails keeps serving its last good render: the standing
 * outputs are snapshotted before quarto runs and restored when it dies, so
 * a render that fails mid-write cannot take the published page with it.
 * Only a chapter that never rendered gets the honest stub — the same rule
 * the decks follow, extended to the case where something stands. Measured
 * 2026-09-29: without this, a disk-full rebuild wrote a failure stub over
 * every standing chapter and published the stubs.
 *
 * Sidecars are deliberately not snapshotted: quarto writes them beside a
 * successful render and deletes nothing on failure, so the prior ones
 * stand. The snapshot is the declared page bytes only.
 */
export async function renderOneChapter(quarto, outDir, root, addLog, { project = null, clearFreeze = true } = {}) {
  if (clearFreeze) clearQmdFreeze(outDir, root)
  const declared = qmdDeclaredOutputFilesForSource(outDir, root).map(candidate => `_book/${candidate}`)
  const standing = new Map()
  for (const rel of declared) {
    if (!existsSync(join(outDir, rel))) continue
    try { standing.set(rel, readFileSync(join(outDir, rel))) } catch { /* unreadable is unstanding */ }
  }
  try {
    // Quarto renders a book component AS PART OF ITS PROJECT: this writes
    // `_book/<component>.html` over the seeded output and leaves nothing
    // beside the .qmd. Nothing is copied afterwards -- a copy from beside the
    // source is a copy of a file that a project render never writes, and the
    // check guarding it failed every component build on a render that had
    // already published the page.
    const renderStart = process.hrtime.bigint()
    await renderInOutput(quarto, outDir, root, addLog, { project })
    const renderMs = Math.round(Number(process.hrtime.bigint() - renderStart) / 1e6)
    // Measured, per document, on both channels: this duration is a fact
    // about this render, safe for any surface to show.
    addLog(`[qmd] ${root}: rendered in ${renderMs}ms`)
    getBuildOutputSink()?.(project || 'qmd', `${root}: rendered in ${renderMs}ms`, 0)
    publishIncrementalQmdOutput(outDir, root)
    return { ok: true, page: successfulChapterPage(outDir, root), keptStanding: false }
  } catch (error) {
    const message = error?.message || String(error)
    // `[build] `, not `[qmd] `: the build/errors endpoint and the card
    // read failures out of build.log by that marker, and a failure only
    // in the progress log reaches no one.
    let restored = standing.size > 0
    for (const [rel, bytes] of standing) {
      try {
        mkdirSync(dirname(join(outDir, rel)), { recursive: true })
        writeFileSync(join(outDir, rel), bytes)
      } catch (restoreError) {
        restored = false
        addLog(`[build] ${root}: failed to render, and its standing page could not be restored: ${restoreError?.message || restoreError}`)
      }
    }
    if (restored) {
      addLog(`[build] ${root}: failed to render; its last good render is still being served: ${message}`)
      return { ok: false, page: standingChapterPage(outDir, root, message), keptStanding: true }
    }
    addLog(`[build] ${root}: failed to render; nothing of it was published before, so its page names the failure: ${message}`)
    return { ok: false, page: failedChapterPage(outDir, root, message), keptStanding: false }
  }
}

/**
 * The decks whose linear form this build renders.
 *
 * Full builds only, never incremental: a linear render re-renders its deck,
 * and running it on the incremental path would add tens of seconds to the
 * author's keystroke-to-deck loop (measured deck renders: 27.9s, 36.2s).
 * The acceptance test is that the incremental path executes zero linear
 * renders, and this gate is the whole of that property — the linear pass
 * below renders exactly this set.
 *
 * The profile file gates projects, not people: a project without
 * `_quarto-linear.yml` renders no linear forms and the pass is a no-op, so
 * projects that never heard of the profile cannot break on it.
 */
export function qmdLinearRenderRoots(outDir, { deckPairs = [], incrementalRoots = null, scopedNativeProject = false } = {}) {
  // BACKOUT 2026-09-29: the linear pass is gated off entirely. Its ~150MB of
  // duplicated sidecars per full build pushed a 95%-full executor volume over,
  // and the whole-book render started failing after deck outputs began
  // surviving alongside them. Gating here removes the sidecars AND restores
  // normal deck output (the linear cleanup is what deleted it). Re-land by
  // deleting this return once sidecar sharing lands and the volume has room.
  // The `_quarto-linear.yml` profile stays in course source; only this pass
  // reads this gate, so manual `--profile linear` renders keep working.
  return []
  if (scopedNativeProject) return []
  if (incrementalRoots !== null) return []
  const profile = [`_quarto-${LINEAR_PROFILE}.yml`, `_quarto-${LINEAR_PROFILE}.yaml`]
    .some((name) => existsSync(join(outDir, name)))
  if (!profile) return []
  return deckPairs.map(({ deck }) => deck)
}

/**
 * Render each deck's linear form, and let a linear render that fails fail
 * alone.
 *
 * Same failure contract as the deck pass: the failure is recorded with the
 * `[build] ` marker, and what stays published is the last good linear
 * render — never the half-written output of the render that just failed.
 * A linear render is independent of its deck's: it is attempted whether or
 * not the deck rendered, because a reveal-specific failure must not take
 * down the scrolling form.
 *
 * No freeze clear: the deck pass just executed these documents, and the
 * linear render reuses their frozen chunks where chunk options match
 * (same knitr engine, same svglite device) instead of re-executing. A
 * chunk it cannot reuse it executes itself; either way the cost lands on
 * full builds only, which is where this pass runs.
 */
/**
 * Render one deck's linear form. Returns true on success.
 *
 * Same failure contract as the deck unit: the failure is recorded with the
 * `[build] ` marker, and the line claims a standing render only when one
 * stands — a linear form that never rendered is a 404, not a last-good.
 */
export async function renderOneLinear(quarto, outDir, deck, addLog, { project = null } = {}) {
  // Same manifest sweep as the deck render: a profile render that counts as
  // rendering everything writes a manifest the book must not see.
  const before = new Set(findTldaManifests(outDir))
  try {
    const renderStart = process.hrtime.bigint()
    await renderInOutput(quarto, outDir, deck, addLog, { project, profile: LINEAR_PROFILE, to: LINEAR_FORMAT })
    const renderMs = Math.round(Number(process.hrtime.bigint() - renderStart) / 1e6)
    addLog(`[qmd] ${deck}: linear rendered in ${renderMs}ms`)
    getBuildOutputSink()?.(project || 'qmd', `${deck}: linear rendered in ${renderMs}ms`, 0)
    return true
  } catch (e) {
    const message = e?.message || e
    if (qmdStandingDeckRenderExists(outDir, deck, { linear: true })) {
      addLog(`[build] linear ${deck} failed to render; its last good render is still being served: ${message}`)
    } else {
      addLog(`[build] linear ${deck} failed to render; no render of this linear form is published, so its page is a 404: ${message}`)
    }
    return false
  } finally {
    sweepProfileManifests(outDir, before, addLog, 'linear')
  }
}

export async function renderLinearSet(quarto, outDir, decks, addLog, { project = null } = {}) {
  const failed = new Set()
  for (const deck of decks) {
    if (!await renderOneLinear(quarto, outDir, deck, addLog, { project })) failed.add(deck)
  }
  return failed
}

/**
 * Publish a linear render beside its deck.
 *
 * The linear profile writes `_linear/<deck>.html` (output dir mirroring the
 * source tree, measured); the published name is `<stem>-linear.html` next to
 * the deck's own page, with its `_files` sidecar renamed alongside. Returns
 * false when the render produced nothing, same as the deck half.
 */
export function publishLinearIntoBook(outDir, bookDir, deck, addLog = () => {}) {
  const rendered = join('_linear', deck).replace(/\.qmd$/i, '.html')
  const source = join(outDir, rendered)
  if (!existsSync(source)) {
    addLog(`[build] ${deck}: linear render succeeded but ${rendered} is missing — publishing skipped, last good keeps serving`)
    return false
  }
  const target = join(bookDir, deck.replace(/\.qmd$/i, '-linear.html'))
  mkdirSync(dirname(target), { recursive: true })
  cpSync(source, target)
  // The sidecar cannot keep its name: the deck publishes `<stem>_files`
  // beside the same page, so sharing the name would delete the deck's
  // assets. Rename it and repoint the page's references, which all share
  // the `<stem>_files/` prefix quarto writes. The string is a build
  // artifact path no deck content names, so the rewrite cannot hit prose.
  const stem = basename(deck).replace(/\.qmd$/i, '')
  const sourceFiles = join(outDir, rendered.replace(/\.html$/i, '_files'))
  if (existsSync(sourceFiles)) {
    const targetFiles = join(bookDir, deck.replace(/\.qmd$/i, '-linear_files'))
    rmSync(targetFiles, { recursive: true, force: true })
    cpSync(sourceFiles, targetFiles, { recursive: true })
    writeFileSync(target, readFileSync(target, 'utf8').replaceAll(`${stem}_files/`, `${stem}-linear_files/`))
  }
  return true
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
// conflation is why `retainNativeTldaRender` exists at all — the render root
// pulls in the whole copied source tree, which the other two must not carry.
//
// So `_freeze` lives BESIDE `output/` between builds and is staged in and out
// around the render. It is never a member of the published tree, so it is
// never promoted and never served, and `retainNativeTldaRender` keeps doing
// exactly what it was written to do rather than growing an exemption.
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

export function retainNativeTldaRender(outDir, manifestPath) {
  const relativeManifest = relative(outDir, manifestPath).replace(/\\/g, '/')
  const renderedRoot = relativeManifest.split('/')[0]
  if (!renderedRoot || renderedRoot === '..' || !relativeManifest.includes('/') || relativeManifest.startsWith('../')) {
    throw new Error('tlda manifest is outside the build output')
  }
  for (const entry of readdirSync(outDir)) {
    if (entry === renderedRoot) continue
    rmSync(join(outDir, entry), { recursive: true, force: true })
  }
}

/**
 * Build (or incrementally rebuild) a Quarto project from explicit inputs.
 *
 * `sourceDir` is a materialized source tree the engine reads and never writes
 * (the render runs on a copy inside `outputDir`). `outputDir` is the
 * destination. `changedFiles` are project-relative paths (forward slashes);
 * null or empty means unknown. `sourceLinks` is the revision's link table
 * for scope comparison — link path to raw target, project-relative — or null
 * for the filesystem alone (see `qmdLinkCanonicalizer`).
 *
 * A native tlda book always renders as an ordered per-document queue, most
 * recently edited first (see `orderQmdRenderQueue`): a narrow change renders
 * its documents, and a config change or unreported change set — whole-project
 * scope, correctly dirty — renders every document in queue order rather than
 * in one whole-project quarto invocation. Ordering inside a single quarto
 * call is impossible, so separate compilation is what makes visible-first
 * possible at all.
 *
 * `mainFiles` are the document roots for non-book projects (the service
 * adapter derives them from the project record). `projectMeta` is the plain
 * record the document manifest is built from (`{ format: 'qmd', mainFile }`
 * suffices). `sourceScopeFiles`, when provided, is written as
 * relevant-files.json; null skips it. `onProjectUpdate` receives the
 * build-status patch the service adapter records on the project; the CLI
 * passes null. `figureStamp` pins every figure URL to one value; tests and
 * the CLI `--figure-stamp` flag use that for byte-identical comparisons.
 * Production passes null (the default) and each figure URL is stamped with a
 * hash of the figure's bytes.
 *
 * `visibleSources` is the viewer's currently visible document sources, most
 * approximate input last: they boost queue position but never outrank the
 * triggering change set.
 *
 * `scopeChangedFiles`, when provided, is the wider change set the render must
 * cover: the diff against the last revision that actually built, which carries
 * the scope of any superseded-but-unrendered background drain into this
 * build. `changedFiles` stays this revision's own change set and alone
 * decides tier 0, so the edited document still renders first. Null (every
 * caller today except the build worker) means the two sets are the same.
 *
 * `onUnitStart`, when provided, runs before each queued document renders,
 * with `{ root, key, kind, index, total, reason, remainder, remainderTotal }`
 * (`key` is the normalized source, `reason` the tier name from
 * `qmdUnitTier`, `remainder` the still-queued roots after this unit, bounded
 * to `QMD_QUEUE_EVENT_REMAINDER_BOUND`). Returning `false` stops the queue
 * before the unit renders. `onUnitComplete`, when provided, runs after each
 * queued document renders and links, with the same shape plus `ok`;
 * returning `false` stops the queue and the build returns
 * `{ disposition: 'superseded' }` instead of a manifest, so a publisher that
 * lost the race stops rendering rather than draining a queue nobody will
 * publish. Returning `{ visibleSources }` instead re-ranks the REMAINING
 * units against the fresh hint before the next renders.
 *
 * Returns `{ manifest, regenerateBookTocs: true }`, the same shape the
 * service adapter has always returned — or `{ disposition: 'superseded' }`
 * when a unit hook stopped the queue.
 */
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
function dropAbsentSupportFilters(outDir, addLog) {
  const documents = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/\.qmd$/i.test(entry.name)) documents.push(full)
    }
  }
  try { walk(outDir) } catch { return }

  for (const document of documents) {
    let original
    try { original = readFileSync(document, 'utf8') } catch { continue }
    if (!original.includes('.qmd.support/')) continue
    const base = dirname(document)
    const { text, dropped } = withoutAbsentSupportFilters(original, rel => existsSync(join(base, rel)))
    if (!dropped.length) continue
    try {
      writeFileSync(document, text)
      addLog(`[qmd] ${relative(outDir, document)}: dropped ${dropped.length} absent support filter(s) the render would have died on: ${dropped.join(', ')}`)
    } catch (e) {
      addLog(`[qmd] ${relative(outDir, document)}: could not drop absent support filter(s): ${e.message}`)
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
 * Drop the manifest rows whose source was deleted in this build's change set.
 *
 * Measured 2026-09-29: a seeded page for a deleted chapter persists in the
 * manifest across builds — the seed join only adds, nothing removes, so a
 * deleted source's page serves stale forever. That persistence is also what
 * the orphan half of the output assertion would otherwise trip on: without
 * this prune, the first build after any legitimate deletion would refuse
 * success over the page the deletion left behind.
 *
 * A row is pruned only when all three hold: its source file is absent from
 * the render tree, the change set names the source, and the source is not
 * declared. Absent without a change-set entry is unexplained loss, not a
 * deletion, and the assertion throws on it rather than pruning it. Declared
 * but absent keeps its row — a stale book entry for a deleted file is an
 * authoring error the failure placeholder already names, and pruning the
 * row would delete the place it is named.
 *
 * A null change set (whole-project scope from unreported changes) prunes
 * nothing: with no record of what changed, absence proves nothing either
 * way. Comparison is by normalized book source on both sides, so `./x.qmd`
 * and `x.handout.qmd` meet their rows.
 *
 * Returns `{ pages, pruned }`; the input array is not mutated. Each pruned
 * row is logged, because a build that alters the book silently is the
 * failure this guards against, not one to commit.
 */
export function prunePagesForDeletedSources(pages, { outDir, declaredSources = [], changedFiles = null, addLog = () => {} } = {}) {
  if (!Array.isArray(pages) || pages.length === 0) return { pages: pages || [], pruned: [] }
  if (!Array.isArray(changedFiles)) return { pages, pruned: [] }
  const changed = new Set(changedFiles.map(normalizedBookSource))
  const declared = new Set((declaredSources || []).map(normalizedBookSource))
  const kept = []
  const pruned = []
  for (const page of pages) {
    const source = normalizedBookSource(page?.source?.file)
    if (source && !existsSync(join(outDir, source)) && changed.has(source) && !declared.has(source)) {
      pruned.push(page)
      continue
    }
    kept.push(page)
  }
  for (const page of pruned) {
    addLog(`[qmd] ${page.source.file}: source deleted in this change set — its page leaves the book`)
  }
  return { pages: kept, pruned }
}

/**
 * No silent drops, no silent orphans — the pre-swap output assertion.
 *
 * The `[build]` markers on missing output catch the next instance of a
 * render that produced nothing. This catches the class: at the end of the
 * build, after assembly, before success is reported or the tree swaps, every
 * declared source (book roots plus deck pairs) must have a published page
 * or a `[build]`-marked failure from this build, and no published page may
 * have lost its source without a deletion in the change set. Otherwise
 * success is refused loudly, the same way `quartoBookToc` throws on a
 * missing chapter today.
 *
 * The marked-failure excuse is what keeps a loud failure from becoming a
 * refused build: a deck whose render died already named itself on the
 * errors endpoint, so the build may report over its absence. What it may
 * not do is report success over an absence nothing named — that was the
 * linear-deck incident, 42 pages where 49 were expected, errors 0.
 *
 * Deletion-aware by the change set: a page whose source is absent but named
 * in the change set is legitimate shrinkage (and `prunePagesForDeletedSources`
 * removes it first, so the assertion never sees it). Absent and unnamed is
 * unexplained loss — seed corruption, a tree that lost a file outside the
 * diff — and refuses. A null change set skips the orphan half: unreported
 * changes prove nothing either way. The drop half always runs.
 */
export function assertNativeQmdOutputsComplete({ declaredSources = [], pages = [], markedFailed = null, outDir = null, changedFiles = null } = {}) {
  const published = new Set((pages || []).map(page => normalizedBookSource(page?.source?.file)))
  const marked = new Set([...(markedFailed || [])].map(normalizedBookSource))
  const dropped = (declaredSources || []).map(String).filter(source => {
    const key = normalizedBookSource(source)
    return key && !published.has(key) && !marked.has(key)
  })
  if (dropped.length > 0) {
    throw new Error(`[build] refusing success: ${dropped.length} declared source(s) produced no page and logged no [build] failure: ${dropped.join(', ')} — re-render the named source(s), or cold-rebuild if the gap predates this build`)
  }
  if (outDir && Array.isArray(changedFiles)) {
    const changed = new Set(changedFiles.map(normalizedBookSource))
    const orphaned = (pages || [])
      .filter(page => {
        const source = normalizedBookSource(page?.source?.file)
        return source && !existsSync(join(outDir, source)) && !changed.has(source)
      })
      .map(page => page.source.file)
    if (orphaned.length > 0) {
      throw new Error(`[build] refusing success: ${orphaned.length} published page(s) lost their source with no deletion in the change set: ${orphaned.join(', ')} — cold-rebuild if the seed carried them`)
    }
  }
}

/**
 * Link one render state of a native tlda book: merge fresh pages over the
 * seed, process fresh pages, derive deck rows, rewrite page-info.json and
 * toc.json. Runs after every queued unit — and must therefore be idempotent
 * across reruns within one build, which is what the three tracking sets are
 * for:
 *
 * - `processedFresh`: chapter pages already provenance-injected, marked and
 *   stamped. Reprocessing is not stable (source-line marking accretes
 *   attributes across passes), so each page processes once; the queue drops
 *   a root from the set when it renders, so a fresh render over a
 *   placeholder still processes.
 * - `processedDecks`: deck pages already provenance-injected and stamped.
 *   Derivation (slide count, rows) reruns every call — manifests must
 *   reflect the current tree — but the write happens once per bytes.
 * - `loggedMissing`: decks already reported missing. A standing-missing
 *   deck would otherwise log once per unit for the whole queue.
 *
 * Reads the served-shape tree (seed plus units rendered so far), never
 * render intermediates, so every intermediate state is a coherent book:
 * link artifacts reference only standing or already-published documents.
 *
 * Deck and linear publishing are NOT here: each deck publishes right after
 * its own render (the linear pass deletes beside-source deck outputs, so
 * publishing must precede any linear render of the same input), and linear
 * forms publish in the linear pass. This function derives rows from the
 * book tree; it moves no renders into it.
 *
 * Returns `{ manifest, nativePageInfo, toc, bookDir }`. The end-of-build
 * caller retains the freeze, sweeps the workspace, rewrites the manifests
 * the sweep deleted, records status and returns the manifest; per-unit
 * callers publish the linked tree and continue the queue.
 */
export function linkNativeQmdOutput(state) {
  const {
    outDir, name, addLog, figureStamp, projectMeta, sourceScopeFiles,
    componentPages, deckPairs, freshScope, priorDocumentManifest,
    processedFresh, processedDecks, loggedMissing, final = false,
    markedFailed = null, changedFiles = null,
  } = state
  const renderedProject = readTldaManifest(outDir)
  const seededPageList = renderedProject
    ? resolveQuartoBookPageSources(outDir, renderedProject.pageInfo)
    : (priorDocumentManifest?.pages || []).filter(page => quartoBookRoots(outDir).includes(normalizedBookSource(page.source?.file)))
  const seededSources = new Set(seededPageList.map(page => normalizedBookSource(page.source?.file)))
  let renderedPageInfo = renderedProject
    ? joinRenderedButUnmanifestedChapters(outDir, seededPageList, dirname(renderedProject.path), addLog)
    : seededPageList
  for (const page of componentPages) {
    const index = renderedPageInfo.findIndex(existing => normalizedBookSource(existing.source?.file) === normalizedBookSource(page.source?.file))
    if (index === -1) renderedPageInfo.push(page)
    else renderedPageInfo[index] = page
  }
  const declaredBookRoots = quartoBookRoots(outDir)
  // The gate's declared set: every book root plus every deck pair. Computed
  // once — the placeholder loop below and both final blocks read it.
  const declaredSources = [...declaredBookRoots, ...(deckPairs || []).map(({ deck }) => deck)]
  for (const root of declaredBookRoots) {
    if (renderedPageInfo.some(page => normalizedBookSource(page.source?.file) === normalizedBookSource(root))) continue
    renderedPageInfo.push(failedChapterPage(outDir, root, 'This chapter has not built successfully yet.'))
  }
  // Pages this build rendered, by source. Everything else rode in on the
  // seed, already injected, marked and stamped by the build that rendered
  // it — reprocessing it is not free (JSDOM over every page) and not stable
  // (source-line marking accretes attributes across passes: measured +184
  // bytes on an untouched chapter between incremental builds). Seeded pages
  // pass through byte-identical; only their titles refresh, read-only, from
  // the page the seed already holds.
  const freshSources = qmdFreshPageSources(renderedPageInfo, componentPages, seededSources, freshScope)
  orderQuartoBookPages(outDir, renderedPageInfo)
  for (const page of renderedPageInfo) {
    const path = join(outDir, page.file)
    const html = readFileSync(path, 'utf8')
    // Titles come from the rendered page itself, never from manifest
    // strings alone: a manifest once carried the sidebar's first chapter
    // span onto nine pages, duplicating one label across the TOC.
    const renderedTitle = manifestTitleFromHtml(html, page.file)
    if (renderedTitle) page.title = renderedTitle
    const key = normalizedBookSource(page.source?.file)
    if (!freshSources.has(key) || processedFresh.has(key)) continue
    const sourceFile = page.source.file
    const source = readFileSync(join(outDir, sourceFile), 'utf8')
    const withProvenance = injectQuartoOutputProvenance(html, source, sourceFile)
    writeFileSync(path, stampFigureUrls(markQuartoSourceLines(withProvenance, source), figureStamp, dirname(path)))
    processedFresh.add(key)
  }
  // Every deck the profile declares that HAS a render — the ones built just
  // now, and the ones the seeded output already carried. Deriving the set
  // from the profile rather than from what this build rendered is what keeps
  // a component build's output tree complete.
  const bookDir = renderedProject ? dirname(renderedProject.path) : join(outDir, '_book')
  const prefix = relative(outDir, bookDir).replace(/\\/g, '/')
  let deckPages = []
  // Declared decks that produced nothing. A render failure removes the deck's
  // page, and a deck with no page had no row, so the ONE state most worth
  // seeing -- this deck is broken -- was the state that deleted the place it
  // would have been seen. The chapter half cannot reach here: `quartoBookToc`
  // throws when a declared chapter has no render, so a missing chapter fails
  // the build loudly. A missing deck was silent.
  const missingDecks = []
  for (const { deck, chapter } of deckPairs) {
    const deckKey = normalizedBookSource(deck)
    const rendered = deck.replace(/\.qmd$/i, '.html')
    const path = join(bookDir, rendered)
    if (!existsSync(path)) {
      if (!loggedMissing.has(deckKey)) {
        loggedMissing.add(deckKey)
        addLog(`[qmd] ${deck}: declared and not rendered — listed in the contents with no page`)
      }
      missingDecks.push({ deck, chapter })
      continue
    }
    let html = readFileSync(path, 'utf8')
    if (!processedDecks.has(deckKey)) {
      html = stampFigureUrls(injectQuartoOutputProvenance(
        html,
        readFileSync(join(outDir, deck), 'utf8'),
        deck,
      ), figureStamp, dirname(path))
      writeFileSync(path, html)
      processedDecks.add(deckKey)
    }
    const info = deckPageInfo(html, prefix ? `${prefix}/${rendered}` : rendered)
    if (info.slides.length === 0) {
      if (!loggedMissing.has(deckKey)) {
        loggedMissing.add(deckKey)
        addLog(`[qmd] ${deck}: rendered without reveal slides, not published as a deck`)
      }
      missingDecks.push({ deck, chapter })
      continue
    }
    // `map` is the CHAPTER's root, which puts a deck in the same spatial
    // world without turning it into a side-by-side comparison group;
    // `source.file` stays the deck's own root, because that is the file an
    // edit to this document lands in. An unpaired deck maps under itself and
    // stands alone.
    deckPages.push({ ...qmdDeckPageInfo(deck, info, 'slides'), map: chapter || deck })
  }
  // `map` on the chapter too, not only on decks. It is the map layer's key:
  // an entry with no `map` keeps its
  // positional page, so keying on `source.file` instead would have re-keyed
  // every markdown project, whose column builder emits `source.file` as well.
  // A chapter maps under itself, which is the spec's model — one map per
  // chapter — and is what a paired deck joins by naming the same root.
  //
  // Chapters stay contiguous and in manifest order, decks after all of them:
  // `toc.json` numbers entries by position and the panel turns that number
  // straight back into `pages[n - 1]`, so a reorder here sends the ToC to the
  // wrong document without looking broken.
  if (final) {
    // Final link only: per-unit links run with the queue still draining, so
    // unrendered units are expected there. Prune before the ToC build, which
    // numbers by position — a prune after it would shift titles onto the
    // wrong pages. Only undeclared rows prune, so the ToC's declared check
    // below still sees every source it must.
    renderedPageInfo = prunePagesForDeletedSources(renderedPageInfo, { outDir, declaredSources, changedFiles, addLog }).pages
    deckPages = prunePagesForDeletedSources(deckPages, { outDir, declaredSources, changedFiles, addLog }).pages
  }
  const bookToc = quartoBookToc(outDir, renderedPageInfo)
  if (!bookToc) throw new Error('[toc] tlda book rendered without book.chapters in _quarto.yml')
  const bookTitleByPage = new Map(bookToc.map(entry => [entry.page, entry.title]))
  const nativePageInfo = [
    ...renderedPageInfo.map((page, i) => ({
      ...page,
      working: page.working !== false,
      title: bookTitleByPage.get(i + 1) || page.title,
      map: page.source.file,
    })),
    ...deckPages.map(page => ({ ...page, title: `${page.title} — Slides` })),
  ]
  if (final) {
    // The pre-swap output assertion: no silent drops, no silent orphans.
    // Throws, so a gated build records build_failed and publishes nothing —
    // the last good tree keeps serving. After the ToC throw by design: a
    // missing chapter keeps its existing [toc] error, and only decks and
    // orphans reach this one.
    assertNativeQmdOutputsComplete({ declaredSources, pages: nativePageInfo, markedFailed, outDir, changedFiles })
  }
  writeFileSync(join(outDir, 'page-info.json'), JSON.stringify(nativePageInfo, null, 2))
  const toc = assembleQuartoBookToc(bookToc, renderedPageInfo, deckPages, missingDecks)
  writeFileSync(join(outDir, 'toc.json'), JSON.stringify(toc, null, 2))
  writeSourceScopeFile(outDir, sourceScopeFiles)
  if (final) addLog(`[qmd] ${name}: rendered tlda project with ${renderedPageInfo.length} chapter(s) and ${deckPages.length} deck(s)`)
  return { manifest: qmdManifest(projectMeta, nativePageInfo, 'html'), nativePageInfo, toc, bookDir }
}

export async function buildIncrementalQmd({
  sourceDir: srcDir,
  outputDir: outDir,
  changedFiles = null,
  sourceLinks = null,
  seededPriorOutput = null,
  mainFiles,
  name = 'qmd',
  log: addLog = console.log,
  figureStamp = null,
  projectMeta = {},
  sourceScopeFiles = null,
  onProjectUpdate = null,
  visibleSources = [],
  scopeChangedFiles = null,
  onUnitStart = null,
  onUnitComplete = null,
}) {
  if (!srcDir || !outDir) throw new Error('buildIncrementalQmd requires sourceDir and outputDir')
  if (!Array.isArray(mainFiles) || mainFiles.length === 0) throw new Error('buildIncrementalQmd requires mainFiles')
  const mainFile = mainFiles[0]

  // Throw, don't return. A normal return is how a builder says it BUILT, and
  // the worker reads it that way: it publishes the instance. What that
  // publishes depends on the format, and neither case is acceptable.
  //
  // Where the instance's `output/` is created empty, a build that rendered
  // nothing swaps an empty directory over the last good render and takes the
  // whole document down. The existence guard in publishBuildInstance cannot
  // catch it — the directory IS there, it is just empty, which is the state
  // nobody thought to distinguish.
  //
  // qmd is NOT that case, and this comment used to say it was. The worker
  // passes `seedOutput` for qmd (bin/build-worker.mjs), so this instance's
  // `output/` already holds the previous render. A silent return here
  // republishes that render as though this revision had produced it: the
  // document stays up and quietly stops matching its source, which is harder
  // to notice than a blank page and no less wrong.
  //
  // The worker's catch is the path that already does the right thing for both:
  // diagnostics out, nothing published, `build_failed` recorded.
  for (const root of mainFiles) {
    if (!existsSync(join(srcDir, root))) {
      throw new Error(`[qmd] document root not found: ${root}`)
    }
  }

  const quarto = await resolveQuarto()

  mkdirSync(outDir, { recursive: true })
  // The whole tree, for the reason `buildSlidesDocument` copies it: a .qmd depends on
  // sibling data files, figures, _quarto.yml, and any _extensions/ it uses, and
  // a render that cannot see them fails in a way that reads as bad source.
  //
  // Timed and logged because this copy is INSIDE the phase that reports nothing.
  // Measured 2026-09-12: ~48s elapsed between a revision being accepted and
  // quarto starting, with no line written. `materializeBuildInstance` reports
  // its own phases now, and without this one the breakdown would show three
  // small numbers and leave the bulk of that gap unaccounted for -- which reads
  // as "the copy is cheap" rather than "the copy was measured somewhere else".
  //
  // It copies the WHOLE SOURCE TREE, so it scales with the size of the project
  // and not with the size of the edit. That is the property under question, so
  // the log reports what was moved as well as how long it took.
  const copyStart = process.hrtime.bigint()
  copySourceTreeOverSeed(srcDir, outDir)
  const copyMs = Math.round(Number(process.hrtime.bigint() - copyStart) / 1e6)
  addLog(`[qmd] copied source tree to the output directory in ${copyMs}ms (${describeTreeSize(srcDir)})`)

  // On the COPY, never on the source: a handed-in document keeps the bytes that
  // were validated, and this is the scratch tree the render runs against.
  dropAbsentSupportFilters(outDir, addLog)

  // After the source copy, so the persisted records win over the revision's.
  stageFreezeIntoRender(outDir, addLog)

  await restoreRenv(outDir, addLog)
  const nativeTldaProject = isNativeTldaProject(outDir)
  const priorDocumentManifest = nativeTldaProject ? readDocumentManifest(outDir) : null
  const componentPages = []

  // Before any render decision, and for every build rather than only the
  // incremental ones. Quarto's freeze hash reads the document's own bytes and
  // nothing else, so a changed include or sourced script leaves every dependent
  // document thawing its old results -- on a whole-book render exactly as much
  // as on a one-chapter one. Dropping their records is what makes the change
  // reach the page, and it is the only thing that does.
  // SCOPE vs ORDER. `changedFiles` is this revision's own change set — what
  // the user just did — and it alone decides tier 0, so the edited document
  // renders first. `scopeChangedFiles` is the wider set the render must
  // cover: the diff against the last revision that actually built, which
  // carries the scope of any superseded-but-unrendered background drain into
  // this build. Staleness, freeze clearing, and the render roots all read the
  // scope set; only the queue order reads the narrow one.
  const scopeChanged = scopeChangedFiles ?? changedFiles
  let staleByDependency = []
  if (nativeTldaProject) {
    staleByDependency = qmdDocumentsStaleByDependency(outDir, scopeChanged, sourceLinks)
    for (const document of staleByDependency) clearQmdFreeze(outDir, document)
    if (staleByDependency.length > 0) {
      // Dropping, not re-executing: these records are gone and the documents
      // re-execute only if the scope below renders them. The old line said
      // "re-executing" unconditionally, including for documents the render set
      // then omitted — the log claimed work the build never did.
      addLog(`[qmd] dropping frozen results for ${staleByDependency.length} document(s) whose dependencies changed (they re-execute when rendered): ${staleByDependency.join(', ')}`)
    }
  }

  const bookRoots = nativeTldaProject ? quartoBookRoots(outDir) : []
  // A qmd project whose one configured document is a book component other
  // than the book's own entrypoint is a standalone view of that component.
  // Compare the two configured entrypoints directly: filenames do not define
  // the behavior, and multi-root projects retain the existing book build.
  const scopedNativeProject = nativeTldaProject
    && mainFiles.length === 1
    && bookRoots.includes(mainFile)
    && mainFile !== bookRoots[0]
  const effectiveChangedFiles = changedFilesWithSeedFallback(scopeChanged, seededPriorOutput)
  if (effectiveChangedFiles !== scopeChanged) {
    addLog(`[qmd] no prior output to seed from; rendering the whole project instead of incremental ${JSON.stringify(scopeChanged)}`)
  }
  // The rule is total — every changed file maps to a render, a sync, or a
  // widening — so a set that omits a changed root is never built. The old code
  // returned null on any non-root here and let a stale-fallback below
  // substitute the wrong set: chapter + `_quarto.yml` rendered only index.qmd
  // while the chapter edit sat missing from its page, build green. That
  // substitution is deleted, not repaired: no fallback may narrow past a file
  // it cannot place.
  const incrementalRoots = nativeTldaProject && !scopedNativeProject
    ? qmdIncrementalRenderRoots(outDir, effectiveChangedFiles, sourceLinks)
    : null
  if (scopedNativeProject) {
    // The null above reads as whole-project and is not: a scoped project view
    // renders its one configured root. Said here so the next scope diagnosis
    // does not chase a widening that never happened.
    addLog(`[qmd] scoped single-root project view: rendering ${mainFiles.join(', ')}`)
  }
  if (nativeTldaProject && !scopedNativeProject && incrementalRoots === null && (effectiveChangedFiles?.length ?? 0) > 0) {
    const configFiles = effectiveChangedFiles.filter(isQuartoConfigFile)
    addLog(configFiles.length > 0
      ? `[qmd] full-project scope because project configuration changed: ${configFiles.join(', ')}`
      : '[qmd] full-project scope: the change set resolved to no renderable scope')
  }
  const deckPairs = nativeTldaProject ? qmdDeckChapterPairs(outDir, addLog) : []
  const deckRoots = new Set(deckPairs.map(({ deck }) => deck))
  // A null scope is whole-project scope, correctly dirty — and it drains as a
  // per-document queue, not as one whole-project quarto invocation. Ordering
  // inside a single quarto call is impossible, so the queue is what makes
  // most-recently-edited-first possible for exactly the builds that need it:
  // config changes and unreported change sets.
  const expandedScope = nativeTldaProject && !scopedNativeProject && incrementalRoots === null
  const bookOrder = [...bookRoots, ...deckPairs.map(({ deck }) => deck)]
  const missingSeedRoots = nativeTldaProject && !scopedNativeProject
    ? [...new Set([
        ...qmdMissingSeedRoots(bookOrder, priorDocumentManifest, outDir),
        ...qmdMissingStandingDeckRoots(outDir, deckPairs),
      ])]
    : []
  const renderRoots = incrementalRoots === null
    ? null
    : [...new Set([...incrementalRoots, ...missingSeedRoots])]
  if (missingSeedRoots.length > 0) {
    addLog(`[qmd] seeded output is missing ${missingSeedRoots.length} declared source(s); adding them to render scope: ${missingSeedRoots.join(', ')}`)
  }
  addLog(`[qmd] render scope: changed=${JSON.stringify(effectiveChangedFiles)} incremental=${JSON.stringify(renderRoots)} order=${JSON.stringify(changedFiles)}`)
  // The queue orders by the RAW change set, not the seed-fallback-nulled one:
  // a cold seed correctly widens the scope to the whole book, but the build
  // still knows what changed and the changed document still renders first.
  // Ordering by the nulled set emptied the change tier, so a one-file edit on
  // a cold seed rendered in plain book order with the edit last — measured
  // 2026-09-29: poisson ~last at 14:40:53Z, ~25 minutes after the first unit.
  // Reassigned, never mutated in place: a boundary re-rank replaces the
  // REMAINING order with a fresh one, and the loop below reads through this
  // binding (not a snapshot iterator) so the next unit comes from it.
  let renderQueue = nativeTldaProject && !scopedNativeProject
    ? orderQmdRenderQueue(
      expandedScope
        ? bookOrder
        : bookOrder.filter(root => (renderRoots || []).some(scope => normalizedBookSource(scope) === normalizedBookSource(root))),
      { changedFiles, staleByDependency, visibleSources },
    )
    : null
  // The hint the current order was ranked against. A boundary re-rank
  // replaces it alongside the order, so every unit's reported reason names
  // the tier it actually drained from.
  let currentVisibleSources = visibleSources
  if (expandedScope) {
    addLog(`[qmd] expanded per-document scope: ${renderQueue.length} unit(s), most-recently-edited first`)
  }
  // The scope in words, on the live stream as well as in the log. The log's
  // JSON line above is the record; this is what a watching person reads while
  // the render runs — including which case this build is, since a whole-book
  // render after a one-line edit is otherwise indistinguishable from a hang.
  if (nativeTldaProject && !scopedNativeProject) {
    const sink = getBuildOutputSink()
    if (sink) {
      if (expandedScope) {
        const configFiles = (effectiveChangedFiles || []).filter(isQuartoConfigFile)
        const head = renderQueue.slice(0, 3).join(', ')
        sink(name, `rendering the whole book most-recent-first (${renderQueue.length} documents: ${head}${renderQueue.length > 3 ? ', …' : ''})`
          + (configFiles.length > 0 ? ` — ${configFiles.join(', ')} changed` : ' — change set unreported'), 0)
      } else if (renderQueue.length === 0) {
        sink(name, 'no documents to render — syncing changed artifacts only', 0)
      } else {
        sink(name, `rendering ${renderQueue.length} document(s): ${renderQueue.join(', ')}`, 0)
      }
    }
  }
  // Changed files no document renders (a regenerated handout zip: linked, never
  // inlined). Computed whenever documents render per-document — narrow scopes
  // and the expanded queue alike, since neither republishes unrendered
  // artifacts itself the way a whole-project quarto invocation does.
  const unplacedChangedFiles = nativeTldaProject && !scopedNativeProject && (incrementalRoots !== null || expandedScope)
    ? qmdUnplacedChangedFiles(outDir, effectiveChangedFiles, sourceLinks)
    : []
  // A direct edit to a declared book component re-renders that component over
  // a private copy of the last complete output. Publication still swaps a
  // complete output tree. A changed shared input re-renders the documents that
  // read it; project configuration and unreported changes queue every
  // document, most-recently-edited first, because only their fan-out is
  // unknowable and the queue is what keeps that fan-out from blocking the
  // document he is working on.
  // Declared out here so the end block below can finalize: the queue branch
  // assigns it, and the end block runs exactly when that branch ran.
  let linkState = null
  if (scopedNativeProject) {
    for (const root of mainFiles) {
      clearQmdFreeze(outDir, root)
      await renderInOutput(quarto, outDir, root, addLog, { project: name })
    }
  } else if (nativeTldaProject && renderQueue) {
    // The per-document queue: chapters and decks interleaved in one
    // most-recently-edited order. Each unit renders, links, and reports;
    // `onUnitComplete` publishes it before the next renders, so the document
    // he is working on reaches the served tree while the rest of the queue
    // still drains behind it.
    //
    // Freeze is cleared only for the triggering change set and the documents
    // stale by dependency — the same set the narrow path always cleared.
    // Every other queued document renders against its frozen chunks exactly
    // as a whole-project quarto invocation would thaw them: re-executing
    // clean documents would buy nothing and bill the queue for it.
    const clearFreezeRoots = new Set(
      [...(effectiveChangedFiles || []), ...staleByDependency].map(normalizedBookSource),
    )
    linkState = {
      outDir, name, addLog, figureStamp, projectMeta, sourceScopeFiles,
      componentPages, deckPairs,
      freshScope: expandedScope ? [...renderQueue] : renderRoots,
      priorDocumentManifest,
      changedFiles: effectiveChangedFiles,
      processedFresh: new Set(),
      processedDecks: new Set(),
      loggedMissing: new Set(),
      markedFailed: new Set(),
    }
    const total = renderQueue.length
    // Indexed, not `.entries()`: a boundary re-rank rebinds `renderQueue`,
    // and an entries iterator would keep draining the replaced array.
    for (let index = 0; index < renderQueue.length; index++) {
      const root = renderQueue[index]
      const kind = deckRoots.has(root) ? 'deck' : 'chapter'
      const key = normalizedBookSource(root)
      const position = `${index + 1}/${total}`
      const tierSets = { changedFiles, staleByDependency, visibleSources: currentVisibleSources }
      const reason = qmdUnitTier(root, tierSets)
      const remainderTotal = renderQueue.length - index - 1
      const remainder = renderQueue.slice(index + 1, index + 1 + QMD_QUEUE_EVENT_REMAINDER_BOUND)
      if (onUnitStart) {
        const start = await onUnitStart({ root, key, kind, index, total, reason, remainder, remainderTotal })
        if (start === false) {
          addLog(`[qmd] queue stopped before unit ${position}: the scheduler vetoed ${root}`)
          return { disposition: 'superseded' }
        }
      }
      let ok = true
      if (kind === 'chapter') {
        // freeze:auto stores the rendered markdown as well as executed chunks.
        // Reusing it after a direct source edit can complete successfully while
        // publishing the old prose. This is the private build instance, so
        // invalidate only the changed component's freeze before rendering it.
        const rendered = await renderOneChapter(quarto, outDir, root, addLog, {
          project: name,
          clearFreeze: clearFreezeRoots.has(key),
        })
        ok = rendered.ok
        // ok:false exactly when the render logged [build]: every catch path
        // marks, the success path returns ok:true. The final link's output
        // assertion excuses marked sources — a failure that named itself is
        // loud already, and must not refuse the build.
        if (!rendered.ok) linkState.markedFailed.add(key)
        componentPages.push(rendered.page)
        if (rendered.ok || !rendered.keptStanding) {
          // New bytes either way — a render or an honest failure page — so the
          // link step processes this unit even over a placeholder it wrote on
          // an earlier pass.
          linkState.processedFresh.delete(key)
        } else {
          // The standing page rode in on the seed, already injected, marked
          // and stamped by the build that rendered it — reprocessing it would
          // accrete attributes onto bytes that did not change.
          linkState.processedFresh.add(key)
        }
      } else {
        // Publish-before-linear, deliberately: the linear pass deletes
        // beside-source deck outputs, so each deck moves into the book tree
        // here, right after its own render, while the outputs exist. This is
        // the invariant that keeps seven decks in the book, and the queue
        // preserves it by construction — no deck render is ever separated
        // from its publish by a linear render.
        const rendered = await renderOneDeck(quarto, outDir, root, addLog, {
          project: name,
          clearFreeze: clearFreezeRoots.has(key),
        })
        ok = rendered
        // False exactly when the render logged [build]: the catch marks and
        // returns false, success returns true. Same excuse as chapters.
        if (!rendered) linkState.markedFailed.add(key)
        if (rendered) {
          const unitProject = readTldaManifest(outDir)
          const unitBookDir = unitProject ? dirname(unitProject.path) : join(outDir, '_book')
          // False exactly when the publish logged [build] for missing output
          // — the render-succeeded-but-nothing-beside-the-source case. A deck
          // that fails here has no page, so without this mark the final
          // link's assertion would refuse a build whose failure already
          // named itself on the errors endpoint.
          if (!publishDeckIntoBook(outDir, unitBookDir, root, addLog)) linkState.markedFailed.add(key)
          linkState.processedDecks.delete(key)
        }
      }
      linkNativeQmdOutput(linkState)
      addLog(`[qmd] unit ${position}: ${root} ${ok ? 'rendered and linked' : 'failed, named above'} — ${total - index - 1} remaining`)
      getBuildOutputSink()?.(name, `unit ${position}: ${root} ${ok ? 'done' : 'failed'}`, 0)
      if (onUnitComplete) {
        const proceed = await onUnitComplete({ root, key, kind, ok, index, total, reason, remainder, remainderTotal })
        if (proceed === false) {
          addLog(`[qmd] queue stopped after unit ${position}: a newer revision published first`)
          return { disposition: 'superseded' }
        }
        // A fresh visible hint re-ranks the REMAINING units before the next
        // renders: completed work stands (already published per-unit), and
        // dirty visible work starts before any further non-visible unit.
        // Completed units never move — re-sorting them would renumber `index`
        // under a drain already reported.
        if (proceed && Array.isArray(proceed.visibleSources) && !sameSourceSet(proceed.visibleSources, currentVisibleSources)) {
          currentVisibleSources = proceed.visibleSources
          const reranked = orderQmdRenderQueue(renderQueue.slice(index + 1), {
            changedFiles, staleByDependency, visibleSources: currentVisibleSources,
          })
          renderQueue = [...renderQueue.slice(0, index + 1), ...reranked]
          addLog(`[qmd] re-ranked ${reranked.length} remaining unit(s) on a fresh visible hint${reranked.length > 0 ? `, next: ${reranked[0]}` : ''}`)
        }
      }
    }
  } else {
    for (const root of mainFiles) await renderInOutput(quarto, outDir, root, addLog, { project: name })
  }

  // Publish what no render produces. A second `readTldaManifest` rather than
  // the tail's: the tail reads after the deck pass, and a deck-profile render
  // must not move where artifacts land. Component renders never rewrite the
  // manifest, so both reads agree.
  if (unplacedChangedFiles.length > 0) {
    const renderedManifest = readTldaManifest(outDir)
    const bookDir = renderedManifest ? dirname(renderedManifest.path) : join(outDir, '_book')
    const referenced = qmdFilesReferencedByDocuments(outDir, sourceLinks)
    const synced = syncUnplacedChangedFiles(outDir, bookDir, unplacedChangedFiles, referenced, addLog)
    // The refusal: a change set with renderable scope never reaches it (its
    // roots render above), so arriving here with nothing synced means nothing
    // in the set maps to anything — a typo'd `--changed` path, not a chapter.
    // Publishing the seed green would report success on a change that landed
    // nowhere, which is the failure the scope rule exists to prevent.
    const scopeSize = expandedScope ? renderQueue.length : (incrementalRoots?.length ?? 0)
    if (scopeSize === 0 && synced === 0
      && unplacedChangedFiles.some(file => existsSync(join(outDir, file)))) {
      throw new Error(
        `[qmd] refusing scope: ${unplacedChangedFiles.join(', ')} match no chapter, deck, configuration, or referenced artifact — nothing to render or sync`,
      )
    }
  }

  // The linear forms, full builds only: qmdLinearRenderRoots is [] on every
  // narrow build, so this pass costs the author's edit loop nothing. It runs
  // after the queue so it can reuse the deck renders' frozen chunks instead
  // of re-executing them — and after every deck has published, because a
  // linear render deletes the beside-source deck outputs it would publish
  // from. Publish-before-linear holds by position: queue first, linear last.
  // (Decks render and publish as queue units above, one file at a time: a
  // whole-project render under the profile would set QUARTO_PROJECT_RENDER_ALL
  // and write a second tlda-manifest.json that fails the build.)
  const linearDecks = qmdLinearRenderRoots(outDir, { deckPairs, incrementalRoots, scopedNativeProject })
  const failedLinear = await renderLinearSet(quarto, outDir, linearDecks, addLog, { project: name })
  if (nativeTldaProject && !scopedNativeProject) {
    const linearProject = readTldaManifest(outDir)
    const linearBookDir = linearProject ? dirname(linearProject.path) : join(outDir, '_book')
    for (const deck of linearDecks) {
      if (failedLinear.has(deck)) continue
      publishLinearIntoBook(outDir, linearBookDir, deck, addLog)
    }
  }

  if (nativeTldaProject && !scopedNativeProject) {
    // Final link: idempotent over the queue's per-unit links (their tracking
    // sets skip everything already processed), and the only link for a queue
    // that rendered nothing. Manifests end describing the current tree either
    // way; only this call writes the summary line.
    const endLinked = linkNativeQmdOutput({ ...linkState, final: true })
    // Before the sweep, which deletes everything beside the book.
    retainFreezeOutsideRender(outDir, addLog)
    retainNativeTldaRender(outDir, join(endLinked.bookDir, 'tlda-manifest.json'))
    // The sweep deleted the manifests the link just wrote (it keeps only the
    // rendered root), so they are rewritten here, after it. Same order as the
    // old tail: sweep first, manifests after.
    const nativeManifestPages = endLinked.nativePageInfo
      .filter(page => page.format !== 'slides')
      .map(page => ({
        file: relative(endLinked.bookDir, join(outDir, page.file)).replace(/\\/g, '/'),
        title: page.title,
        source: page.source,
      }))
    writeFileSync(join(endLinked.bookDir, 'tlda-manifest.json'), `${JSON.stringify({
      version: 1,
      kind: 'tlda',
      pages: nativeManifestPages,
    }, null, 2)}\n`)
    writeFileSync(join(outDir, 'page-info.json'), JSON.stringify(endLinked.nativePageInfo, null, 2))
    writeFileSync(join(outDir, 'toc.json'), JSON.stringify(endLinked.toc, null, 2))
    writeSourceScopeFile(outDir, sourceScopeFiles)
    await onProjectUpdate?.({
      buildStatus: endLinked.nativePageInfo.some(page => page.working === false) ? 'partial' : 'success',
      pages: endLinked.nativePageInfo.length,
      renderedFormat: 'html',
      lastBuild: new Date().toISOString(),
    })
    // A tlda Quarto project is always the scrolling document, which is why the
    // patch above hardcodes renderedFormat 'html'. Both return paths describe
    // themselves or the cutover would work for one kind of qmd and not the
    // other — and this one returns early, so it is the one easy to miss.
    return { manifest: endLinked.manifest, regenerateBookTocs: true }
  }

  const pageInfo = []
  let anyDeck = false
  for (const root of mainFiles) {
    const sourceOutputFile = qmdOutputFileForSource(root)
    const declaredOutputFiles = qmdDeclaredOutputFilesForSource(outDir, root)
    const outputFiles = qmdRenderedOutputFilesForSource(outDir, root)
    // Throws for the reason the root check above throws: a render that produced
    // no document is a failed build, and returning normally publishes the empty
    // instance over the last good render.
    if (outputFiles.length === 0) {
      throw new Error(`[qmd] render produced neither ${sourceOutputFile} nor _book/${sourceOutputFile}`)
    }
    const missingOutputFiles = qmdMissingDeclaredOutputFiles(outDir, root)
    if (missingOutputFiles.length > 0) {
      throw new Error(`[qmd] render did not produce declared output(s): ${missingOutputFiles.join(', ')}`)
    }
    const hasAlternates = declaredOutputFiles.length > 1
    for (const outputFile of outputFiles) {
      const renderedPath = join(outDir, outputFile)
      const rootSource = readFileSync(join(outDir, root), 'utf8')
      const rendered = stampFigureUrls(markQuartoSourceLines(
        injectQuartoOutputProvenance(readFileSync(renderedPath, 'utf8'), rootSource, root),
        rootSource,
      ), figureStamp, dirname(renderedPath))
      writeFileSync(renderedPath, rendered)

      const isDeck = isRevealDeck(rendered)
      anyDeck ||= isDeck
      const variant = hasAlternates ? (isDeck ? 'slides' : 'chapter') : undefined
      if (isDeck) {
        const deck = deckPageInfo(rendered, outputFile)
        pageInfo.push(qmdDeckPageInfo(root, deck, variant))
        addLog(`[qmd] ${root}: one deck document, ${deck.slides.length} slides`)
      } else {
        pageInfo.push({
          file: outputFile,
          width: DEFAULT_WIDTH,
          height: DEFAULT_HEIGHT,
          title: titleFromRenderedHtml(rendered, root.replace(/\.qmd$/i, '')),
          format: 'qmd',
          ...(variant && { variant }),
          source: { type: 'project-source', format: 'qmd', file: root },
        })
      }
    }
  }
  if (scopedNativeProject) {
    retainFreezeOutsideRender(outDir, addLog)
    retainNativeTldaRender(outDir, join(outDir, pageInfo[0].file))
  }
  writeFileSync(join(outDir, 'page-info.json'), JSON.stringify(pageInfo, null, 2))
  const chapterPages = pageInfo.filter((entry) => entry.variant !== 'slides')
  const toc = extractHtmlToc(outDir, chapterPages)
  if (pageInfo.some((entry) => entry.variant === 'slides') && chapterPages.length > 0) {
    toc.push({ title: 'Slides', level: 'section', page: 1, variant: 'slides' })
  }
  writeFileSync(join(outDir, 'toc.json'), JSON.stringify(toc, null, 2))

  writeSourceScopeFile(outDir, sourceScopeFiles)
  // Computed once and used twice, deliberately. This condition decides both
  // what the project records and what the manifest's view says, and two copies
  // of it would be two answers to "is this a deck" that can drift apart —
  // exactly the split `renderedFormat` was added to stop.
  const renderedFormat = mainFiles.length === 1 && anyDeck && pageInfo.every((entry) => entry.variant !== 'chapter') ? 'slides' : 'html'
  await onProjectUpdate?.({
    buildStatus: 'success',
    pages: pageInfo.length,
    renderedFormat,
    lastBuild: new Date().toISOString(),
  })
  addLog(`[qmd] ${name}: rendered ${mainFiles.length} document root(s)`)

  return { manifest: qmdManifest(projectMeta, pageInfo, renderedFormat), regenerateBookTocs: true }
}
