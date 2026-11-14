import { execFile } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { streamChildOutput, childFailureDetail } from './child-output.mjs'
import { DECK_PROFILE, SUPPLEMENTAL_PROFILE, qmdDeckRenderRoots, qmdSupplementalRenderRoots } from '../../shared/qmd-deck-roots.mjs'
import { prepareWalkthroughRender, finishDeckWorkflowOutput } from './deck-workflow-output.mjs'
import { prepareRenvEnvironment } from './build-renv.mjs'

const execFileAsync = promisify(execFile)

const QUARTO_CANDIDATES = ['/Applications/quarto/bin/quarto', '/usr/local/bin/quarto', '/opt/homebrew/bin/quarto']

async function quartoBinary() {
  for (const candidate of QUARTO_CANDIDATES) if (existsSync(candidate)) return candidate
  const found = await execFileAsync('sh', ['-c', 'command -v quarto'])
  const path = found.stdout.trim()
  if (!path) throw new Error('quarto is not installed on this machine')
  return path
}

// SGR (Select Graphic Rendition) runs: ESC [ numeric params m. Quarto writes
// these to stderr even when it is not attached to a terminal, and the
// `Output created:` record can arrive wrapped in them — a color reset
// immediately before the record text is the observed shape. SGR changes
// rendition, never characters, so detection reads through runs at either end
// of the line. The reported path itself stays raw: only the decoration the
// runs explain is ignored, and whitespace, control characters, or a second
// record fail exactly as they would on a bare line. Other escape sequences
// and carriage returns are left alone — this parser matches bytes it has
// seen, not the display's stripping lens.
const LEADING_SGR_RUN = /^(?:\x1b\[[0-9;]*m)+/
const TRAILING_SGR_RUN = /(?:\x1b\[[0-9;]*m)+$/

export function outputPathFromStderr(stderr, { projectDir, root, stdout = '', status = 0 }) {
  const prefix = 'Output created: '
  const records = String(stderr ?? '').split(/\r?\n/)
    .map(line => line.replace(LEADING_SGR_RUN, '').replace(TRAILING_SGR_RUN, ''))
    .filter(line => line.startsWith(prefix))
    .map(line => line.slice(prefix.length))
  if (records.length !== 1) {
    const found = records.length ? `: ${records.map(record => JSON.stringify(record)).join(', ')}` : ''
    // The count alone cannot diagnose a silent render: carry both streams
    // plus the exit status through the existing bounded detail, so a count
    // mismatch names what ran instead of only what it missed. The bounded
    // card is lossy by design, so the raw streams ride on the error itself,
    // exactly as the exec-failure wrapper below does — otherwise the middle
    // output this diagnostic exists to recover is lost again downstream.
    const detail = childFailureDetail({ code: status, stderr, stdout })
    const failure = new Error(
      `[quarto] ${root}: expected exactly one bare "Output created: <path>" record on stderr;`
      + ` found ${records.length}${found}; ${detail}`,
    )
    failure.stderr = stderr
    failure.stdout = stdout
    failure.status = status
    throw failure
  }

  const reportedPath = records[0]
  if (!reportedPath || /[\u0000-\u001f\u007f]/.test(reportedPath)) {
    throw new Error(`[quarto] ${root}: Quarto reported a malformed output path ${JSON.stringify(reportedPath)}`)
  }
  const outputPath = resolve(dirname(resolve(projectDir, root)), reportedPath)
  if (!['.html', '.htm'].includes(extname(outputPath).toLowerCase())) {
    throw new Error(
      `[quarto] ${root}: Quarto reported non-HTML output ${JSON.stringify(reportedPath)}`
      + ` at ${outputPath}`,
    )
  }
  if (!existsSync(outputPath)) {
    throw new Error(
      `[quarto] ${root}: Quarto reported output ${JSON.stringify(reportedPath)}`
      + ` at ${outputPath}, but that file does not exist`,
    )
  }
  if (!statSync(outputPath).isFile()) {
    throw new Error(
      `[quarto] ${root}: Quarto reported output ${JSON.stringify(reportedPath)}`
      + ` at ${outputPath}, but it is not a file`,
    )
  }
  return outputPath
}

/**
 * The render produced a file; this asks whether it produced a document. Quarto
 * exits 0 and reports `Output created:` for a page whose body never rendered,
 * and everything downstream retains, links, publishes, and reports success on
 * those bytes. A page with no body element is that failure, so it throws here
 * and the build fails with the reason on the card. The match is `<body` plus a
 * boundary, never the bare tag: quarto writes attributes on it, and a strict
 * `<body>` match rejects every healthy page.
 */
export function assertQuartoOutputHasBody(outputPath, root) {
  const html = readFileSync(outputPath, 'utf8')
  if (/<body[\s>]/i.test(html)) return
  throw new Error(
    `[quarto] ${root}: rendered HTML has no <body> (${statSync(outputPath).size} bytes at ${outputPath})`,
  )
}

/**
 * Compile ONE root. That is the whole of this module's job.
 *
 * Skip's model, 02:49: *"TLDA builds the root that changed. Nothing else."*
 * Nothing here decides what to build, looks at another root, consults a
 * dependency graph, or knows a book exists. It is handed a root and runs the
 * renderer on it, which is what the ordinary adapter boundary asks of every
 * format — `latex` reaches `runBuild`, `markdown` reaches
 * `buildMarkdownDocument`, and this is the quarto equivalent.
 *
 * `quarto render <root>` with the project directory as cwd: Quarto reads the
 * project config itself and resolves the root's own includes. The deleted
 * engine wrapped this invocation in deck-profile expansion, chapter manifests,
 * freeze staging and a per-document queue; none of that is here, and none of it
 * is needed to render one file.
 */
export function assertRootInBuildTree(projectDir, root) {
  if (!existsSync(join(projectDir, root))) {
    throw new Error(`[quarto] ${root} is not in the build tree at ${projectDir}`)
  }
}

export async function compileQuartoRoot({
  projectDir, root, name = 'quarto', log = console.log,
  outputFile = null, withholdSolutions = null, reader = false,
}) {
  if (!projectDir || !root) throw new Error('compileQuartoRoot requires projectDir and root')
  assertRootInBuildTree(projectDir, root)
  if (outputFile !== null && (typeof outputFile !== 'string' || !/^[^/\\]+\.html?$/i.test(outputFile))) {
    throw new Error(`[quarto] ${root}: outputFile must be an HTML filename, got ${JSON.stringify(outputFile)}`)
  }
  if (withholdSolutions !== null && typeof withholdSolutions !== 'boolean') {
    throw new Error(`[quarto] ${root}: withholdSolutions must be boolean when supplied`)
  }
  const quarto = await quartoBinary()
  const env = await prepareRenvEnvironment({ projectDir, name, log })
  // NO --log-level debug HERE, and the reason is worth keeping. It was added on
  // 2026-10-06 to make a silent theme-compile failure say why, and it did the
  // opposite: Quarto's debug narration -- version banner, binary searches,
  // per-chunk progress -- filled the failure card's window and pushed the one
  // line that mattered out of it. The silence was never Quarto being quiet; it
  // was `childFailureDetail` keeping only the tail of a long stderr, which is
  // fixed separately. Turning the volume up made the signal harder to find, not
  // easier.
  const args = ['render', root]
  if (reader) {
    if (!['_quarto-reader.yml', '_quarto-reader.yaml'].some(file => existsSync(join(projectDir, file)))) {
      throw new Error(`[quarto] ${root}: reader companion requires the reader profile in this build tree`)
    }
    args.push('--profile', 'reader', '--to', 'live-html')
  } else if (qmdDeckRenderRoots(projectDir, log).includes(root)) args.push('--profile', DECK_PROFILE)
  else if (qmdSupplementalRenderRoots(projectDir).includes(root)) args.push('--profile', SUPPLEMENTAL_PROFILE)
  if (outputFile !== null) args.push('--metadata', `output-file:${outputFile}`)
  if (withholdSolutions !== null) args.push('--metadata', `withhold-solutions:${withholdSolutions}`)
  log(`[quarto] ${args.join(' ')}`)
  const startedAt = Date.now()
  const walkthrough = prepareWalkthroughRender(projectDir, root)
  const running = execFileAsync(quarto, args, { cwd: projectDir, env, maxBuffer: 32 * 1024 * 1024 })
  // Streamed, not buffered: a render runs for minutes and a build that narrates
  // to a buffer nobody reads is indistinguishable from a stalled one.
  const detach = streamChildOutput(running.child, name)
  let output
  try {
    output = await running
  } catch (error) {
    // How it ended leads; what it printed follows, labelled. A killed renderer
    // prints nothing, and raising its output then presents the last progress
    // line as the cause.
    // `childFailureDetail` ALREADY LEADS WITH the how-it-ended description — its
    // own doc says that part goes first and is never omitted. Concatenating the
    // two emitted the status twice with no separator: the deployed row read
    // `exited with status 1exited with status 1. Its last output was:`.
    //
    // Found by reading my own repair on the deployed surface. The row went from
    // blank to informative and the message I had just taught it to show was
    // malformed at its source — a first-line truncation faithfully reproduces a
    // badly built string.
    // CARRY THE RAW STREAMS ONTO THE WRAPPER. `childFailureDetail` renders a
    // bounded card -- ends kept, middle dropped -- which is right for a UI and
    // lossy for a log. Re-wrapping without the streams means nothing downstream
    // can ever recover what the child actually said, because this is the last
    // frame that still holds them.
    //
    // Measured 2026-10-06: every classroom submission render on pic failed with
    // `ERROR: Theme file compilation failed:` and an empty message, and the
    // evidence that would have named it -- dart-sass rejecting an argument and
    // printing its usage -- was in the middle of a stderr this line threw away.
    const wrapped = new Error(`[quarto] ${root}: ${childFailureDetail(error)}`)
    wrapped.stderr = error?.stderr
    wrapped.stdout = error?.stdout
    throw wrapped
  } finally {
    detach()
    walkthrough.restore()
  }
  // `execFileAsync` resolves only on status 0: reaching the parse means quarto
  // exited cleanly, and the status rides along so a count mismatch says that.
  const outputPath = outputPathFromStderr(output.stderr, { projectDir, root, stdout: output.stdout, status: 0 })
  assertQuartoOutputHasBody(outputPath, root)
  finishDeckWorkflowOutput(outputPath, walkthrough.payloads)
  return { root, ms: Date.now() - startedAt, outputPath }
}

// Quarto's own word splitting for a `pre-render` entry (core/run/shell.ts):
// double quotes group words, and nothing else is shell syntax.
function parseShellRunCommand(line) {
  let space = '{{space}}'
  while (line.includes(space)) space += '&'
  return line.replace(/"([^"]*)"?/g, (_, capture) => capture.replace(/ /g, space))
    .split(/ +/)
    .map(word => word.split(space).join(' '))
}

// The script kinds Quarto runs with its own interpreter (core/run/run.ts);
// `quarto run` is that same dispatch. Any other entry Quarto executes as a
// command.
const QUARTO_RUN_EXTENSIONS = new Set(['.js', '.ts', '.lua', '.py', '.r'])

/**
 * Run the project's `pre-render` once, as `quarto render <root>` would before
 * rendering: in order, from the project directory, with the environment Quarto
 * hands its scripts. Quarto runs pre-render only as the first step of a
 * render, so a build that needs what it generates BEFORE any render starts --
 * the handout a homework master's pre-render writes, rendered beside the
 * master rather than after it -- runs it here and renders with it disabled.
 */
export async function runQuartoPreRender({ projectDir, root, config, name = 'quarto', log = console.log }) {
  const entries = [config?.project?.['pre-render'] ?? []].flat().filter(Boolean)
  if (!entries.length) return
  const quarto = await quartoBinary()
  const render = config.project.render
  const env = {
    ...await prepareRenvEnvironment({ projectDir, name, log }),
    QUARTO_PROJECT_OUTPUT_DIR: config.project['output-dir'] ? join(projectDir, config.project['output-dir']) : projectDir,
    QUARTO_PROJECT_INPUT_FILES: root,
    ...(Array.isArray(render) && render.length === 1 && render[0] === root ? { QUARTO_PROJECT_RENDER_ALL: '1' } : {}),
    QUARTO_PROJECT_SCRIPT_PROGRESS: '0',
    QUARTO_PROJECT_SCRIPT_QUIET: '0',
  }
  for (const entry of entries) {
    const [script, ...args] = parseShellRunCommand(String(entry))
    const [command, commandArgs] = QUARTO_RUN_EXTENSIONS.has(extname(script).toLowerCase())
      ? [quarto, ['run', script, ...args]]
      : [script, args]
    log(`[quarto] ${root}: pre-render ${entry}`)
    const running = execFileAsync(command, commandArgs, { cwd: projectDir, env, maxBuffer: 32 * 1024 * 1024 })
    const detach = streamChildOutput(running.child, name)
    try {
      await running
    } catch (error) {
      const wrapped = new Error(`[quarto] ${root}: pre-render ${entry}: ${childFailureDetail(error)}`)
      wrapped.stderr = error?.stderr
      wrapped.stdout = error?.stdout
      throw wrapped
    } finally {
      detach()
    }
  }
}
