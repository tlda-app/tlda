import { execFile } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { streamChildOutput, childFailureDetail } from './child-output.mjs'
import { DECK_PROFILE, qmdDeckRenderRoots } from '../../shared/qmd-deck-roots.mjs'

const execFileAsync = promisify(execFile)

const QUARTO_CANDIDATES = ['/Applications/quarto/bin/quarto', '/usr/local/bin/quarto', '/opt/homebrew/bin/quarto']

async function quartoBinary() {
  for (const candidate of QUARTO_CANDIDATES) if (existsSync(candidate)) return candidate
  const found = await execFileAsync('sh', ['-c', 'command -v quarto'])
  const path = found.stdout.trim()
  if (!path) throw new Error('quarto is not installed on this machine')
  return path
}

function outputPathFromStderr(stderr, { projectDir, root }) {
  const prefix = 'Output created: '
  const records = String(stderr ?? '').split(/\r?\n/)
    .filter(line => line.startsWith(prefix))
    .map(line => line.slice(prefix.length))
  if (records.length !== 1) {
    const found = records.length ? `: ${records.map(record => JSON.stringify(record)).join(', ')}` : ''
    throw new Error(
      `[quarto] ${root}: expected exactly one bare "Output created: <path>" record on stderr;`
      + ` found ${records.length}${found}`,
    )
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
export async function compileQuartoRoot({ projectDir, root, name = 'quarto', log = console.log }) {
  if (!projectDir || !root) throw new Error('compileQuartoRoot requires projectDir and root')
  if (!existsSync(join(projectDir, root))) {
    throw new Error(`[quarto] ${root} is not in the build tree at ${projectDir}`)
  }
  const quarto = await quartoBinary()
  // DEBUG LEVEL ON EVERY RENDER, DELIBERATELY. Quarto reports a failed theme
  // compile as `ERROR: Theme file compilation failed:` and then nothing --
  // dart-sass's own message does not survive. Against that silence, everything
  // observable from outside the worker was eliminated (memory, tmpdir, sass
  // cache, build instance, env, rlimits, version, network, disk, invocation
  // shape, tree bytes) without reaching a cause. The child narrating is the only
  // instrument left.
  //
  // Unconditional rather than retry-on-failure: a retry only reports a failure
  // that reproduces, and a state-dependent failure is exactly what it would miss.
  // The cost is log size, which is real -- a full disk broke builds on the iMac
  // on 2026-10-06 -- and is the trade this takes knowingly.
  const args = ['render', root, '--log-level', 'debug']
  if (qmdDeckRenderRoots(projectDir, log).includes(root)) args.push('--profile', DECK_PROFILE)
  log(`[quarto] ${args.join(' ')}`)
  const startedAt = Date.now()
  const running = execFileAsync(quarto, args, { cwd: projectDir, maxBuffer: 32 * 1024 * 1024 })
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
    throw new Error(`[quarto] ${root}: ${childFailureDetail(error)}`)
  } finally {
    detach()
  }
  const outputPath = outputPathFromStderr(output.stderr, { projectDir, root })
  return { root, ms: Date.now() - startedAt, outputPath }
}
