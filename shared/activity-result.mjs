// The digest of what one tool call did, carried on its activity record as
// `result` and drawn on the card. Each harness's extractor fills what it has;
// every field is optional.
//
//   error   first line of why the call failed (refusal, non-zero exit, hook
//           block, tool error). Present means the call failed.
//   line    one line saying what the call produced ("exit 0", "Made 1
//           replacement at line 101 (+3/-21)", "Report accepted").
//   edits   [{ file, diff }] files the call changed, each with a unified diff
//           (a python script's edit, an apply_patch, a sed -i).
//   read    { file, start, end, total } the lines a read returned.
//
// Bounded here so no extractor can send a card's worth of output.
const LINE_MAX = 300
const DIFF_MAX = 16_000
const EDITS_MAX = 20

function firstLine(text) {
  const line = String(text ?? '').split('\n').map(s => s.trim()).find(Boolean) || ''
  return line.length > LINE_MAX ? `${line.slice(0, LINE_MAX - 1)}…` : line
}

export function activityResult({ error, line, edits, read } = {}) {
  const out = {}
  if (error) out.error = firstLine(error) || 'failed'
  if (line) out.line = firstLine(line)
  if (Array.isArray(edits)) {
    const kept = edits.filter(e => e && e.file).slice(0, EDITS_MAX).map(e => ({
      file: String(e.file),
      diff: String(e.diff || '').slice(0, DIFF_MAX),
    }))
    if (kept.length) out.edits = kept
  }
  if (read && read.file) {
    out.read = { file: String(read.file) }
    for (const key of ['start', 'end', 'total']) if (Number.isFinite(Number(read[key]))) out.read[key] = Number(read[key])
  }
  return Object.keys(out).length ? out : null
}

// "+a −b" for a unified diff.
export function diffLineCounts(diff) {
  let added = 0, removed = 0
  for (const line of String(diff || '').split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) added++
    else if (line.startsWith('-')) removed++
  }
  return { added, removed }
}
