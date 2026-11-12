// The message for a capture child that exited non-zero, built from what it wrote
// to stderr. A capture reports its own failure on a `[…-capture] failed: …` line;
// a crash that escapes that handler ends with Node's version banner
// (`Node.js v22.x`), which says nothing about the cause, so it is skipped.
export function captureFailureMessage(code, stderr, { signal, elapsedMs } = {}) {
  const lines = String(stderr || '').split('\n').map(line => line.trim()).filter(Boolean)
  const own = [...lines].reverse().find(line => /^\[[a-z-]*capture\] failed:/.test(line))
  const progress = [...lines].reverse().find(line => /^\[[a-z-]*capture\] progress:/.test(line))
  const informative = lines.filter(line => !/^Node\.js v\d/.test(line) && !/^at /.test(line) && !/^\^+$/.test(line)
    && !/^\[[a-z-]*capture\] progress:/.test(line))
  const reason = own ? own.replace(/^\[[a-z-]*capture\] failed:\s*/, '') : informative.slice(-3).join(' | ').slice(0, 600)
  const termination = signal ? `terminated by ${signal}` : `exited ${code}`
  const elapsed = Number.isFinite(elapsedMs) ? ` after ${elapsedMs}ms` : ''
  return `capture ${termination}${elapsed}${reason ? `: ${reason}` : ''}`
    + (progress ? `; last driver observation: ${progress.replace(/^\[[a-z-]*capture\] progress:\s*/, '')}` : '')
}
