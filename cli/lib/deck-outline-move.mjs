// `tlda deck-outline move`: move sections, slides and beats by naming them.
//
// Works on the editable outline text (`formatEditableDeckOutline`), so the
// write goes through `deck-outline apply` like any outline edit: one
// revision-checked write that keeps code chunks and speaker notes with their
// blocks, and refuses edits inside locked blocks. Nothing is retyped.

const HEADING_RE = /^(#{1,2})\s+(.*?)\s*\{([^{}]*)\}\s*$/
const ITEM_RE = /^(\s*)-\s+(.*?)\s*\{([^{}]*)\}\s*$/
const KINDS = new Set(['figure', 'display', 'table', 'frame', 'centered', 'bullet'])

function idFromToken(token) {
  const m = String(token).match(/(?:^|\s)#([^\s}]+)/)
  return m ? m[1] : null
}

/** Parse the body of an editable outline into a flat list of nodes in order. */
export function parseOutlineNodes(body) {
  const lines = String(body).split('\n')
  const nodes = []
  lines.forEach((line, index) => {
    const h = line.match(HEADING_RE)
    if (h) {
      nodes.push({
        kind: h[1].length === 1 ? 'section' : 'slide',
        level: h[1].length,
        text: h[2],
        token: h[3],
        id: idFromToken(h[3]),
        line: index,
      })
      return
    }
    const it = line.match(ITEM_RE)
    if (it) {
      nodes.push({
        kind: 'item',
        indent: it[1].length,
        text: it[2],
        token: it[3],
        id: idFromToken(it[3]),
        line: index,
      })
    }
  })
  return { lines, nodes }
}

/** The kind of a beat, read from the tag the outline writes in front of it. */
export function itemKind(text) {
  if (/^\[Frame \d+\]/.test(text)) return 'frame'
  const tag = text.match(/^\[([a-z-]+)\]/)
  if (!tag) return 'bullet'
  return KINDS.has(tag[1]) ? tag[1] : tag[1]
}

function lastLineOf(nodes, i) {
  const n = nodes[i]
  let j = i + 1
  if (n.kind === 'item') {
    while (j < nodes.length && nodes[j].kind === 'item' && nodes[j].indent > n.indent) j++
  } else {
    while (j < nodes.length && !(nodes[j].kind !== 'item' && nodes[j].level <= n.level)) j++
  }
  return j < nodes.length ? nodes[j].line - 1 : Infinity
}

function childrenOf(nodes, i) {
  const n = nodes[i]
  const out = []
  for (let j = i + 1; j < nodes.length; j++) {
    const c = nodes[j]
    if (n.kind === 'section') {
      if (c.kind === 'section') break
      if (c.kind === 'slide') out.push(j)
    } else if (n.kind === 'slide') {
      if (c.kind !== 'item') break
      if (c.indent === 0) out.push(j)
    } else {
      if (c.kind !== 'item' || c.indent <= n.indent) break
      if (c.indent === n.indent + 2) out.push(j)
    }
  }
  return out
}

function describe(node) {
  return `${node.kind === 'item' ? 'beat' : node.kind} "${node.text.slice(0, 60)}" (#${node.id})`
}

function parsePosition(step) {
  const m = step.match(/^(.*?)(?::(first|last|nth\((\d+)\)))?$/)
  const base = m[1].trim()
  if (!m[2]) return { base, pos: null }
  if (m[2] === 'first') return { base, pos: 1 }
  if (m[2] === 'last') return { base, pos: -1 }
  return { base, pos: Number(m[3]) }
}

/**
 * Resolve one selector to node indexes. Steps are separated by `>`:
 *   `#id`, a slide title, quoted or not (or a unique start of it), a kind
 *   (`figure`, `display`, `table`, `frame`, `centered`, `bullet`), with an
 *   optional `:first`, `:last` or `:nth(k)`.
 */
export function resolveSelector(nodes, selector) {
  const steps = String(selector).split('>').map(s => s.trim()).filter(Boolean)
  if (!steps.length) throw new Error(`Empty selector.`)
  let scope = null
  for (const raw of steps) {
    const { base, pos } = parsePosition(raw)
    let candidates
    if (base.startsWith('#')) {
      const id = base.slice(1)
      const pool = scope ? scope.flatMap(i => childrenOf(nodes, i)) : nodes.map((_, i) => i)
      candidates = pool.filter(i => nodes[i].id === id)
    } else if (!(KINDS.has(base) || base === '') || /^".*"$/.test(base)) {
      // A title, quoted or not: the shell strips quotes from ordinary arguments.
      const want = base.replace(/^"(.*)"$/, '$1').trim().toLowerCase()
      const pool = scope
        ? scope.flatMap(i => childrenOf(nodes, i))
        : nodes.map((_, i) => i).filter(i => nodes[i].kind !== 'item')
      const exact = pool.filter(i => nodes[i].text.toLowerCase() === want)
      candidates = exact.length ? exact : pool.filter(i => nodes[i].text.toLowerCase().startsWith(want))
    } else if (KINDS.has(base) || base === '') {
      if (!scope) throw new Error(`"${raw}" needs a slide before it, e.g. "Slide title" > ${raw}.`)
      const kids = scope.flatMap(i => childrenOf(nodes, i))
      candidates = base ? kids.filter(i => nodes[i].kind === 'item' && itemKind(nodes[i].text) === base) : kids
    }
    if (pos != null && candidates.length) {
      const k = pos === -1 ? candidates.length - 1 : pos - 1
      candidates = candidates[k] != null ? [candidates[k]] : []
    }
    if (!candidates.length) {
      throw new Error(`"${selector}" matches nothing at "${raw}".`)
    }
    scope = candidates
  }
  if (scope.length > 1) {
    throw new Error(`"${selector}" matches ${scope.length} things; name one:\n${scope.map(i => `  - ${describe(nodes[i])}`).join('\n')}`)
  }
  return scope[0]
}

function normalize(lines) {
  const kept = lines.filter(l => l.trim() !== '')
  const out = []
  kept.forEach((l, i) => {
    if (i > 0 && /^#{1,2}\s/.test(l)) out.push('')
    out.push(l)
  })
  return `${out.join('\n')}\n`
}

function reindent(block, delta) {
  if (!delta) return block
  return block.map(l => (delta > 0 ? ' '.repeat(delta) + l : l.slice(Math.min(-delta, l.length - l.trimStart().length))))
}

/**
 * Move the nodes named by `whats` (in order) `after`, `before` or `onto` the
 * node named by `where`, in an editable outline body. `where` may be
 * `library` with `onto`, which marks sections and slides `.library` in place.
 * Returns the new body.
 */
export function moveInOutline(body, { whats, how, where }) {
  if (!['after', 'before', 'onto'].includes(how)) throw new Error(`Expected after, before or onto, not "${how}".`)
  let { lines, nodes } = parseOutlineNodes(body)
  const moving = whats.map(w => resolveSelector(nodes, w))
  for (const i of moving) {
    if (nodes[i].kind === 'section' && how === 'onto' && where !== 'library') {
      throw new Error(`A section can only move after or before another section, or onto library.`)
    }
  }

  if (how === 'onto' && where === 'library') {
    for (const i of moving) {
      const n = nodes[i]
      if (n.kind === 'item') throw new Error(`Only sections and slides go onto library; ${describe(n)} is a beat.`)
      if (!/(?:^|\s)\.library(?:\s|$)/.test(n.token)) {
        lines[n.line] = lines[n.line].replace(/\{([^{}]*)\}\s*$/, (_, inner) => `{${inner} .library}`)
      }
    }
    return normalize(lines)
  }

  const target = resolveSelector(nodes, where)
  const t = nodes[target]
  for (const i of moving) {
    const n = nodes[i]
    if (i === target) throw new Error(`Can't move ${describe(n)} relative to itself.`)
    if (how !== 'onto' && n.kind !== t.kind) {
      throw new Error(`${describe(n)} can only go ${how} another ${n.kind === 'item' ? 'beat' : n.kind}, not ${describe(t)}.`)
    }
    if (how === 'onto') {
      const ok = (n.kind === 'item' && t.kind === 'slide') || (n.kind === 'slide' && t.kind === 'section')
      if (!ok) throw new Error(`A beat goes onto a slide and a slide onto a section; can't put ${describe(n)} onto ${describe(t)}.`)
    }
  }

  // Cut the moving blocks (in document order) and remember their lines.
  const blocks = moving.map(i => {
    const start = nodes[i].line
    const end = Math.min(lastLineOf(nodes, i), lines.length - 1)
    return { i, start, end, text: lines.slice(start, end + 1), node: nodes[i] }
  })
  for (const b of blocks) {
    if (t.line > b.start && t.line <= b.end) throw new Error(`${describe(t)} is inside ${describe(b.node)}.`)
  }
  const cut = new Set()
  for (const b of blocks) for (let k = b.start; k <= b.end; k++) cut.add(k)

  // Where to insert, as a line index in the original numbering.
  let at
  let indent = 0
  const targetEnd = Math.min(lastLineOf(nodes, target), lines.length - 1)
  if (how === 'before') {
    at = t.line
    indent = t.kind === 'item' ? t.indent : 0
  } else if (how === 'after') {
    at = targetEnd + 1
    indent = t.kind === 'item' ? t.indent : 0
  } else if (t.kind === 'slide' && blocks.every(b => itemKind(b.node.text) === 'figure')) {
    at = t.line + 1 // a picture goes on top
  } else {
    at = targetEnd + 1
  }

  const out = []
  for (let k = 0; k <= lines.length; k++) {
    if (k === at) {
      for (const b of blocks) {
        const delta = b.node.kind === 'item' ? indent - b.node.indent : 0
        out.push(...reindent(b.text, delta))
      }
    }
    if (k < lines.length && !cut.has(k)) out.push(lines[k])
  }
  return normalize(out)
}

/** Parse `move` operands: `<what>... (after|before|onto) <where>`. */
export function parseMoveOperands(operands) {
  const k = operands.findIndex(o => ['after', 'before', 'onto'].includes(o))
  if (k < 1 || k !== operands.length - 2) {
    throw new Error(`Expected: move <what>... after|before|onto <where>.`)
  }
  return { whats: operands.slice(0, k), how: operands[k], where: operands[k + 1] }
}
