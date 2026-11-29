// agy's composer, read off a captured pane with ANSI already removed.

// agy's composer is the last `>`-led line plus its wrapped continuation,
// down to the rule beneath it; submitted text scrolls above it as
// `>`-led transcript, so the probe must be read off this region, not the
// whole pane (the muse rule, same reason).
export function agyComposerRegion(paneText) {
  const lines = String(paneText || '').split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!/^>/.test(lines[i])) continue
    const region = [lines[i]]
    for (let j = i + 1; j < lines.length && !/^\s*─{10,}/.test(lines[j]); j++) region.push(lines[j])
    return region.join('\n')
  }
  return null
}

const compact = text => String(text).replace(/\s+/g, '')

// Whether the composer holds this notice and nothing else. agy wraps a long
// line, so whitespace is not compared; every other character is. A person's
// draft, or a notice with anything added to it, does not match.
export function agyComposerHoldsExactly(region, text) {
  if (region === null || region === undefined || !text) return false
  const held = compact(String(region).replace(/^> ?/, ''))
  return held !== '' && held === compact(text)
}
