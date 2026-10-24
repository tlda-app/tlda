// The message for a capture child that exited non-zero, built from what it wrote
// to stderr. A capture reports its own failure on a `[…-capture] failed: …` line;
// a crash that escapes that handler ends with Node's version banner
// (`Node.js v22.x`), which says nothing about the cause, so it is skipped.
export function captureFailureMessage(code, stderr) {
  const lines = String(stderr || '').split('\n').map(line => line.trim()).filter(Boolean)
  const own = [...lines].reverse().find(line => /^\[[a-z-]*capture\] failed:/.test(line))
  if (own) return `capture exited ${code}: ${own.replace(/^\[[a-z-]*capture\] failed:\s*/, '')}`
  const informative = lines.filter(line => !/^Node\.js v\d/.test(line) && !/^at /.test(line) && !/^\^+$/.test(line))
  if (!informative.length) return `capture exited ${code}`
  return `capture exited ${code}: ${informative.slice(-3).join(' | ').slice(0, 600)}`
}
