// Offsets refer to the original JS string (UTF-16). Math, macro arguments
// and unsupported environments are indivisible source. No TeX expansion.
const commands = ['section', 'subsection', 'subsubsection', 'paragraph']
const namedEnv = /^(?:theorem|lemma|proposition|assumption|proof|corollary|remark)\*?$/
const displayEnv = /^(?:align|equation|gather|multline)\*?$/

function at(re, source, i) {
  re.lastIndex = i
  return re.exec(source)
}

function commentEnd(source, i) {
  const n = source.indexOf('\n', i)
  return n < 0 ? source.length : source[n - 1] === '\r' ? n - 1 : n
}

function group(source, i, open, close) {
  let level = 1
  for (let j = i + 1; j < source.length; j++) {
    const c = source[j]
    if (c === '\\') j++
    else if (c === '%') j = commentEnd(source, j) - 1
    else if (c === '{' && open === '[') j = group(source, j, '{', '}') - 1
    else if (c === open) level++
    else if (c === close && --level === 0) return j + 1
  }
  return source.length
}

function argument(source, i, open, close) {
  const start = at(/\s*/y, source, i)[0].length + i
  if (source[start] !== open) return null
  const end = group(source, start, open, close)
  if (source[end - 1] !== close) return null
  return { start, end, text: source.slice(start + 1, end - 1) }
}

function delimitedEnd(source, i, delimiter) {
  while (i < source.length) {
    if (source.startsWith(delimiter, i)) return i + delimiter.length
    if (source[i] === '%') i = commentEnd(source, i)
    else i += source[i] === '\\' ? 2 : 1
  }
  return source.length
}

function withLabel(source, end) {
  const label = at(/(?:\s|%[^\r\n]*\r?\n)*\\label\s*\{([^{}]*)\}/y, source, end)
  return label ? { end: end + label[0].length, label: label[1] } : { end }
}

function environmentEnd(source, i, env) {
  if (/^(?:verbatim\*?|lstlisting|minted|comment)$/.test(env)) {
    const close = '\\end{' + env + '}'
    const j = source.indexOf(close, i)
    return j < 0 ? source.length : j + close.length
  }
  const events = /%[^\r\n]*|\\(?:begin|end)\s*\{([^{}]+)\}|\\[\s\S]/g
  events.lastIndex = i
  let level = 1
  for (let m; (m = events.exec(source));) {
    if (m[1] === env) level += m[0].startsWith('\\begin') ? 1 : -1
    if (!level) return events.lastIndex
  }
  return source.length
}

function* tokens(source) {
  let i = 0
  while (i < source.length) {
    const start = i
    const c = source[i++]
    let kind = 'text'
    let details
    if (/\s/.test(c)) {
      i = start + at(/\s+/y, source, start)[0].length
      kind = 'space'
    } else if (c === '%') {
      i = commentEnd(source, start)
      kind = 'comment'
    } else if (c === '{') {
      i = group(source, start, '{', '}')
    } else if (c === '$') {
      const delimiter = source[i] === '$' ? '$$' : '$'
      if (delimiter === '$$') kind = 'display'
      i = delimitedEnd(source, start + delimiter.length, delimiter)
    } else if (c === '\\') {
      const cmd = at(/\\([a-zA-Z@]+|[^\n])/y, source, start)
      if (cmd) {
        const name = cmd[1]
        i = start + cmd[0].length
        if (name === '[' || name === '(') {
          if (name === '[') kind = 'display'
          i = delimitedEnd(source, i, name === '[' ? '\\]' : '\\)')
        } else if (name === 'verb') {
          if (source[i] === '*') i++
          const stop = source.indexOf(source[i], i + 1)
          if (stop >= 0 && !source.slice(i, stop).includes('\n')) i = stop + 1
        } else if (commands.includes(name)) {
          if (source[i] === '*') i++
          const opt = argument(source, i, '[', ']')
          const title = argument(source, opt?.end ?? i, '{', '}')
          if (title) {
            details = { ...withLabel(source, title.end), rank: commands.indexOf(name) + 1, title }
            i = details.end
            kind = 'heading'
          }
        } else if (name === 'begin' || name === 'end') {
          const arg = argument(source, i, '{', '}')
          if (arg) {
            const env = arg.text
            i = arg.end
            if (env === 'document' || namedEnv.test(env)) {
              kind = name
              details = { env }
              if (name === 'begin' && env !== 'document') {
                const opt = argument(source, i, '[', ']')
                Object.assign(details, withLabel(source, opt?.end ?? i))
                i = details.end
              }
            } else if (name === 'begin') {
              i = environmentEnd(source, i, env)
              kind = displayEnv.test(env) ? 'display' : 'opaque'
            }
          }
        } else if (name === 'footnote') {
          const opt = argument(source, i, '[', ']')
          const arg = argument(source, opt?.end ?? i, '{', '}')
          if (arg) { i = arg.end; kind = 'footnote' }
        }
      }
    } else if (/[.!?]/.test(c)) {
      i += at(/[.!?'"\u2019\u201d)]*/y, source, i)[0].length
      kind = 'punct'
    } else {
      i += at(/[^\\{}%\s.!?$]*/y, source, i)[0].length
    }
    yield { kind, start, end: i, ...details }
  }
}

export function footnotesIn(text, offset = 0) {
  const notes = []
  for (const t of tokens(text)) {
    if (t.kind === 'footnote') notes.push({ start: offset + t.start, end: offset + t.end })
    else if (t.kind === 'text' && text[t.start] === '{' && text.slice(t.start, t.end).includes('\\footnote')) {
      notes.push(...footnotesIn(text.slice(t.start + 1, t.end - 1), offset + t.start + 1))
    }
  }
  return notes
}

export function endsInTexComment(text) {
  const line = text.slice(text.lastIndexOf('\n') + 1)
  if (!line.includes('%')) return false
  for (const t of tokens(line)) if (t.kind === 'comment') return true
  return false
}

// Only whitespace between TeX tokens can separate editable prose clauses.
// Whitespace before a command argument still belongs to the command.
export function clauseBreaks(text) {
  const breaks = new Set()
  let protectedEnd = 0
  for (const t of tokens(text)) {
    if (t.start < protectedEnd) continue
    if (t.kind === 'text' && /^\\[a-zA-Z@]+\*?$/.test(text.slice(t.start, t.end))) {
      let end = t.end + Number(text[t.end] === '*')
      for (;;) {
        const arg = argument(text, end, '[', ']') ?? argument(text, end, '{', '}')
        if (!arg) break
        end = arg.end
      }
      protectedEnd = end
    }
    if (t.kind === 'space') breaks.add(t.end)
  }
  return breaks
}

export function outlineHeadings(root) {
  return root.children.flatMap(node => node.kind === 'paragraph' ? []
    : [...(node.kind === 'heading' ? [node] : []), ...outlineHeadings(node)])
}

export function selectTexOutline(root, section) {
  if (section == null || section === '') return root
  const headings = outlineHeadings(root)
  const selector = String(section)
  let matches = /^\d+$/.test(selector)
    ? headings.filter(n => n.rank === 1).slice(Number(selector) - 1, Number(selector))
    : headings.filter(n => n.label === selector || n.title.text === selector)
  if (!matches.length && /^@+h\d+$/.test(selector)) matches = headings.filter(n => n.id === selector.replace(/^@+/, ''))
  if (matches.length !== 1) throw new Error('Section ' + JSON.stringify(selector) + ' matched ' + matches.length + ' headings')
  const selected = matches[0]
  return { kind: 'root', id: 'root', start: selected.start, end: selected.end, children: [selected] }
}

export function parseTexOutline(source, { section = null } = {}) {
  const root = { kind: 'root', id: 'root', start: 0, end: source.length, children: [] }
  const stack = [root]
  const counts = { h: 0, p: 0, s: 0, f: 0 }
  const id = prefix => prefix + ++counts[prefix]
  const literalNoteIds = new Set(Array.from(source.matchAll(/\[\^(f\d+)\]/g), match => match[1]))
  let paragraph, sentence, pendingStop, atomic, pendingHandle
  const parent = () => stack.at(-1)
  function add(node) { parent().children.push(node); return node }
  function finishSentence() {
    if (sentence) paragraph.end = sentence.end
    sentence = null
    pendingStop = false
    atomic = false
  }
  function finishParagraph() {
    finishSentence()
    paragraph = null
  }
  function addUnit(t) {
    if (!paragraph) {
      paragraph = add({ kind: 'paragraph', id: id('p'), start: pendingHandle?.start ?? t.start, end: t.end, handle: pendingHandle, children: [] })
      pendingHandle = null
    }
    if (!sentence) {
      const first = !paragraph.handle && !paragraph.children.length
      sentence = { kind: t.kind === 'display' ? 'display' : 'sentence', id: first ? paragraph.id : id('s'), start: t.start, end: t.end, notes: [] }
      if (t.kind === 'opaque') sentence.opaque = true
      paragraph.children.push(sentence)
    }
    sentence.end = t.end
    const raw = source.slice(t.start, t.end)
    const notes = t.kind === 'footnote' ? [t] : t.kind === 'text' && raw.startsWith('{') && raw.includes('\\footnote') ? footnotesIn(raw, t.start) : []
    for (const { start, end } of notes) {
      let noteId = id('f')
      while (literalNoteIds.has(noteId)) noteId = id('f')
      sentence.notes.push({ kind: 'note', id: noteId, start, end })
    }
  }
  for (const t of tokens(source)) {
    const raw = source.slice(t.start, t.end)
    if (t.env === 'document') {
      finishParagraph()
      if (t.kind === 'end') { root.end = t.start; break }
      root.start = t.end
      root.children = []
      stack.length = 1
      for (const key of Object.keys(counts)) counts[key] = 0
      pendingHandle = null
    } else if (t.kind === 'heading' || t.kind === 'begin' || t.kind === 'end') {
      finishParagraph()
      pendingHandle = null
      if (t.kind === 'end') {
        const index = stack.findLastIndex(n => n.env === t.env)
        if (index < 1) throw new Error('Unmatched ' + raw)
        stack[index].close = t
        stack.length = index
      } else {
        if (t.kind === 'heading') {
          while (parent().kind === 'heading' && parent().rank >= t.rank) stack.pop()
        }
        const node = add({ ...t, kind: t.env ? 'environment' : 'heading', rank: t.rank || 4, id: id('h'), children: [], openEnd: t.end })
        stack.push(node)
      }
    } else if (t.kind === 'space') {
      if (/\n[ \t\r]*\n/.test(raw)) { finishParagraph(); pendingHandle = null }
    } else if (t.kind === 'comment') {
      const handle = /^%[ \t]*outline:[ \t]*(\S.*)$/.exec(raw)
      const lineStart = source.lastIndexOf('\n', t.start - 1) + 1
      if (handle && /^[ \t]*$/.test(source.slice(lineStart, t.start)) &&
          /^\r?\n[ \t]*[^%\s]/.test(source.slice(t.end))) {
        finishParagraph()
        pendingHandle = { ...t, start: lineStart, text: handle[1], valueStart: t.end - handle[1].length }
      } else if (sentence) {
        sentence.end = t.end
      }
    } else {
      if (atomic || (pendingStop && sentence.end < t.start) || t.kind === 'display' || t.kind === 'opaque') finishSentence()
      addUnit(t)
      if (t.kind === 'punct') {
        const ending = source.slice(Math.max(sentence.start, t.start - 7), t.end)
        pendingStop = !/(?:\be\.g|\bi\.e|\b(?:Mr|Mrs|Dr|Prof|Fig|Eq|Sec|vs|al))\.$/i.test(ending)
      } else if (t.kind !== 'footnote') pendingStop = false
      atomic = t.kind === 'display' || t.kind === 'opaque'
    }
  }
  finishParagraph()
  function finish(node) {
    for (const child of node.children) if (child.openEnd) finish(child)
    if (node.kind === 'environment' && !node.close) throw new Error('Unclosed ' + source.slice(node.start, node.openEnd))
    if (node.openEnd) node.end = node.close?.end ?? node.children.at(-1)?.end ?? node.openEnd
  }
  finish(root)
  return selectTexOutline(root, section)
}
