/**
 * child-output.mjs — a build's child process: its output, and why it died.
 *
 * Ordinary child-process reporting, not book orchestration. The retained
 * callers: `bin/build-worker.mjs:95` installs the sink, and `build-runner.mjs`
 * streams a child's output through it when it launches one.
 *
 * These lived in `incremental-qmd-build.mjs` and were deleted with it, because
 * that module mixed this responsibility with the book build engine. Recovered
 * from git with their reasoning intact and placed by responsibility.
 */

const ANSI_ESCAPE_PATTERN = /\u001b\[[0-9;?]*[a-zA-Z]/g
export function stripAnsiForLog(line) {
  return String(line ?? '').replace(ANSI_ESCAPE_PATTERN, '').replace(/\r/g, '').trimEnd()
}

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
    //
    // BOTH ENDS, because a long output can be backwards too. A tool that
    // rejects an argument prints its complaint and then its whole usage text,
    // so the complaint is at the head and thousands of characters of help push
    // it out of a tail-only window. That is not hypothetical: on 2026-10-06
    // every classroom submission render on pic failed with
    // `ERROR: Theme file compilation failed:` and nothing after it, and the
    // reason was that dart-sass's message sat in the head this function
    // discarded while its ~90 lines of usage survived. A day was spent
    // eliminating memory, tmpdir, caches, the build instance, rlimits, the
    // filesystem and the clone against a message we had thrown away ourselves.
    .map(([label, value]) => {
      if (value.length <= budget) return `${label}:\n${value}`
      // Head gets the larger share: a complaint is short and specific, a tail
      // is usually progress noise. Keep enough tail to carry a stack frame.
      const tail = Math.floor(budget / 3)
      const head = budget - tail
      return `${label}:\n${value.slice(0, head)}\n…\n${value.slice(-tail)}`
    })
    .join('\n')
  return `${how}. Its last output was:\n${printed}`
}

/**
 * A failure's reason followed by its stack, as one block for `build.log`.
 *
 * The stack goes under its own `[stack] ` tag. The error list built from the log
 * (`buildLogErrors`) treats a `[tag] ` line as the end of the entry before it,
 * and an entry whose reason announces output ("... Its last output was:") keeps
 * every untagged line that follows. Joined with a bare newline, the worker's JS
 * stack was kept as part of the reason, so one failure listed its reason a
 * second time with a stack of tlda's own frames after it. Tagged, the stack
 * stays in the log where it lives and the reason is listed once.
 */
export function reasonWithStack(reason, stack) {
  return stack ? `${reason}\n[stack] ${stack}` : reason
}
