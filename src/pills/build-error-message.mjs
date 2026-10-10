/**
 * How a build error reads in the error pill.
 *
 * An error message is the whole of what the build knows: for a failed render it
 * is how the child ended, a label, the child's own error, and its stack. The
 * pill used to keep only the first line, which for a render failure is the
 * sentence promising the output ("... Its last output was:"), so the cause was
 * discarded one line in.
 *
 * `head` is what identifies the error: the leading lines up to and including
 * the first one that is not itself an announcement (a line ending in a colon,
 * such as "stderr:"). `rest` is everything after it, shown below, so the cause
 * reads first and the stack follows, minus frames inside Quarto's own bundle.
 */
const ANSI_ESCAPE = /\u001b\[[0-9;?]*[a-zA-Z]/g

// A stack frame inside another program's bundled code: its line numbers name
// nothing the reader can act on. Frames in tlda's own code stay.
const FOREIGN_FRAME = /^\s+at\b.*(?:\/Applications\/quarto\/|\/node_modules\/|node:internal)/

function withoutForeignFrames(rest) {
  const kept = []
  let hidden = 0
  for (const line of rest.split('\n')) {
    if (FOREIGN_FRAME.test(line)) hidden += 1
    else kept.push(line)
  }
  if (!hidden) return rest
  // A "Stack trace:" label whose frames were all hidden says nothing.
  const lines = kept.filter((line, i) => !(/^Stack trace:\s*$/.test(line) && !/^\s+at\b/.test(kept[i + 1] ?? '')))
  lines.push(`(${hidden} stack frame${hidden === 1 ? '' : 's'} inside Quarto hidden)`)
  return lines.join('\n').trim()
}

export function splitErrorMessage(message) {
  const lines = String(message ?? '')
    .replace(ANSI_ESCAPE, '')
    .replace(/\r/g, '')
    .split('\n')
    .map(line => line.trimEnd())
  while (lines.length && !lines[0].trim()) lines.shift()
  let headEnd = 0
  while (headEnd < lines.length - 1 && (!lines[headEnd].trim() || lines[headEnd].endsWith(':'))) headEnd += 1
  const head = lines.slice(0, headEnd + 1).filter(l => l.trim()).join('\n')
    .replace(/^!\s*/, '').replace(/^LaTeX Error:\s*/i, '')
  const rest = withoutForeignFrames(lines.slice(headEnd + 1).join('\n').trim())
  return { head, rest }
}

/** Errors with identical text collapse to one; the log can record a failure twice. */
export function distinctErrors(errors) {
  const seen = new Set()
  return errors.filter(err => {
    const key = `${err.file ?? ''}:${err.line ?? ''}:${String(err.message ?? '').replace(ANSI_ESCAPE, '').trim()}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}
