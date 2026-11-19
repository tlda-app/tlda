// Split literal shell commands for the existing best-effort edit attribution.
// Quotes and heredocs belong to their command; their punctuation is not shell
// syntax. This does not execute commands or infer paths from shell variables.
export function shellAttributionParts(command) {
  const parts = []
  let part = { words: [], outputs: [], body: '', end: '' }
  let word = ''
  let quote = null
  let started = false
  let redirect = null
  const heredocs = []
  function flushWord() {
    if (!started) return
    if (redirect) {
      if (redirect === '<<' || redirect === '<<-') heredocs.push({ delimiter: word, tabs: redirect === '<<-', part })
      else if (/^(?:>|>>|>\||&>|&>>)$/.test(redirect) && word !== '/dev/null') part.outputs.push(word)
      redirect = null
    } else part.words.push(word)
    word = ''; started = false
  }
  function finish(end) {
    flushWord()
    part.end = end
    parts.push(part)
    part = { words: [], outputs: [], body: '', end: '' }
  }
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (ch === '\\' && quote !== "'") {
      const next = command[++i]
      if (next && next !== '\n') {
        word += quote === '"' && !'$`"\\'.includes(next) ? '\\' + next : next
        started = true
      }
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      else word += ch
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; started = true; continue }
    if (ch === '#' && !started) {
      while (i < command.length && command[i] !== '\n') i++
      i--
      continue
    }
    if (ch === '\n') {
      finish('\n')
      for (const doc of heredocs.splice(0)) {
        let start = i + 1
        while (start < command.length) {
          const newline = command.indexOf('\n', start)
          const end = newline < 0 ? command.length : newline
          const line = command.slice(start, end)
          i = end
          if ((doc.tabs ? line.replace(/^\t+/, '') : line) === doc.delimiter) break
          doc.part.body += line + '\n'
          start = end + 1
        }
      }
      continue
    }
    if (/\s/.test(ch)) { flushWord(); continue }
    if (ch === '<' || ch === '>' || (ch === '&' && command[i + 1] === '>')) {
      // An adjacent numeric word is a file descriptor, not an argument.
      if (started && /^\d+$/.test(word)) { word = ''; started = false }
      flushWord()
      const op = /^(?:&>>|&>|<<<|<<-|<<|>>|<>|>&|<&|>\||[<>])/.exec(command.slice(i))[0]
      redirect = op
      i += op.length - 1
      continue
    }
    if (';|&()'.includes(ch)) {
      const op = command[i + 1] === ch && '|&'.includes(ch) ? ch + command[++i] : ch
      finish(op)
      continue
    }
    word += ch; started = true
  }
  finish('')
  return parts
}
