'use strict'
// What Quarto's visual editor does to a handout when it saves it: the document is
// re-serialised by pandoc's markdown writer with `wrap: none`. Measured with
// pandoc 3.1.3 on the week 0 handout (`pandoc -f markdown -t markdown
// --wrap=none`): soft-wrapped paragraphs become one line, and every inline
// footnote `^[…]` becomes a `[^n]` reference whose definition moves to the end
// of the document — past the last answer box. Code chunks are left alone here,
// as the visual editor leaves them.
function visualSave(source) {
  const notes = []
  let body = ''
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '^' && source[i + 1] === '[') {
      let depth = 0, j = i + 1
      for (; j < source.length; j++) {
        if (source[j] === '[') depth++
        else if (source[j] === ']' && --depth === 0) break
      }
      notes.push(source.slice(i + 2, j).replace(/\s*\n\s*/g, ' '))
      body += `[^${notes.length}]`
      i = j
    } else body += source[i]
  }
  const out = []
  let fence = null
  for (const line of body.split('\n')) {
    const marker = line.match(/^\s*(```+|~~~+)/)?.[1]
    if (fence) { out.push(line); if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null; continue }
    if (marker) { fence = marker; out.push(line); continue }
    const prose = line.trim() && !/^(:::|#|\s*([-*+]|\d+\.)\s|\$\$|<|\||---)/.test(line)
    const previous = out.length ? out[out.length - 1] : ''
    const joinable = previous.trim() && !/^(:::|#|\s*```|\$\$|<|\||---)/.test(previous)
    if (prose && joinable && out.length) out[out.length - 1] = `${previous.trimEnd()} ${line.trim()}`
    else out.push(line)
  }
  return `${out.join('\n').trimEnd()}\n\n${notes.map((note, n) => `[^${n + 1}]: ${note}`).join('\n\n')}\n`
}

module.exports = { visualSave }
