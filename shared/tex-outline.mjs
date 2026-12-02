import { endsInTexComment, footnotesIn, parseTexOutline } from './tex-outline-parser.mjs'
import { longestIncreasingRun } from './outline-order.mjs'

export { parseTexOutline }

const headingCommands = ['section', 'subsection', 'subsubsection', 'paragraph']
const normalized = text => text.replace(/\r\n/g, '\n')

function options({ section = null, depth = section ? 4 : 3, lock = 'moves' } = {}) {
  if (!Number.isInteger(depth) || depth < 1 || depth > 5) throw new Error('TeX outline depth must be 1 through 5')
  if (!['moves', 'none'].includes(lock)) throw new Error('TeX outline lock must be moves or none')
  return { section, depth, lock }
}

function visible(node, depth) {
  return node.kind === 'paragraph' ? depth >= 3 : node.rank <= 3 || depth >= 2
}

function sentenceView(source, unit) {
  let text = '', cursor = unit.start
  for (const note of unit.notes) {
    text += source.slice(cursor, note.start) + '[^' + note.id + ']'
    cursor = note.end
  }
  return text + source.slice(cursor, unit.end)
}

// Build both the editable rows and their original owners from the same walk.
function projection(source, opts, preparedRoot) {
  if (opts.depth === 5 && !preparedRoot) throw new Error('Depth 5 requires a clause analysis of the pinned source')
  const root = preparedRoot ?? parseTexOutline(source, opts)
  const rows = []
  function row(node, type, text, owner, rank = 0, parentId = owner.id) {
    rows.push({ id: node.id, node, type, text, owner, rank, parentId })
  }
  function walk(parent) {
    for (const node of parent.children.filter(n => visible(n, opts.depth))) {
      if (node.kind !== 'paragraph') {
        const text = node.title?.text ?? source.slice(node.start, node.openEnd)
        row(node, 'heading', text, parent, node.rank)
        walk(node)
        if (node.close) rows.push({ type: 'close', id: node.id })
        continue
      }
      if (node.handle) row(node, 'handle', node.handle.text, parent)
      for (const [i, unit] of node.children.entries()) {
        const lead = !node.handle && i === 0
        if (!lead && opts.depth < 4) break
        row(unit, lead ? 'lead' : 'child', sentenceView(source, unit), node, 0, lead ? parent.id : node.id)
        if (opts.depth === 5) {
          for (const clause of unit.clauses ?? []) row(clause, 'clause', sentenceView(source, clause), unit)
        }
        if (opts.depth >= 4) {
          for (const note of unit.notes) row(note, 'note', source.slice(note.start, note.end), unit)
        }
      }
    }
  }
  walk(root)
  return { root, rows }
}

function formatRows(rows, opts) {
  const lines = []
  for (const r of rows) {
    if (r.type === 'close') { lines.push('<!-- end #' + r.id + ' -->'); continue }
    const indent = ['note', 'clause'].includes(r.type) ? '    ' : r.type === 'child' ? '  ' : ''
    const marker = r.rank ? '#'.repeat(r.rank) : '-'
    const [first, ...more] = normalized(r.text).split('\n')
    lines.push(indent + marker + ' ' + first + ' {#' + r.id + (r.type === 'lead' ? ' .lead' : '') + (opts.lock === 'moves' ? ' .locked}' : '}'))
    for (const line of more) lines.push(indent + '  | ' + line)
  }
  return lines.length ? lines.join('\n') + '\n' : ''
}

export function formatEditableTexOutline(source, settings = {}, root) {
  const opts = options(settings)
  return formatRows(projection(source, opts, root).rows, opts)
}

export function texOutlineEditorData(source, settings, root) {
  const opts = options(settings)
  const { rows } = projection(source, opts, root)
  const spans = Object.fromEntries(rows.filter(r => r.node).map(({ id, node, owner, type }) => [
    id, [node.start - root.start, (type === 'lead' ? owner.end : node.end) - root.start],
  ]))
  return { body: formatRows(rows, opts), spans, source: source.slice(root.start, root.end) }
}

function readRows(markdown) {
  const rows = []
  for (const [i, line] of normalized(markdown).split('\n').entries()) {
    if (!line.trim()) continue
    const close = /^<!-- end #(\w+) -->$/.exec(line)
    if (close) { rows.push({ id: close[1], type: 'close', line: i + 1 }); continue }
    const more = /^( +)\| (.*)$/.exec(line)
    const prev = rows.at(-1)
    if (more && prev && more[1].length === prev.indent + 2) { prev.text += '\n' + more[2]; continue }
    const m = /^( *)(#{1,4}|-) (.*)$/.exec(line)
    if (!m || (m[2] !== '-' && m[1]) || ![0, 2, 4].includes(m[1].length)) throw new Error('Invalid outline structure on line ' + (i + 1))
    const token = / \{(?:#([\w:-]+)((?: \.(?:lead|locked))*)|(\.lead))\}$/.exec(m[3])
    const text = token ? m[3].slice(0, token.index) : m[3]
    if (!token && / \{#/.test(text)) throw new Error('Malformed outline id on line ' + (i + 1))
    const rank = m[2] === '-' ? 0 : m[2].length
    const indent = m[1].length
    const classes = token?.[2] || token?.[3] || ''
    const type = rank ? 'heading' : indent === 4 ? 'detail' : indent === 2 ? 'child' : classes.includes('.lead') ? 'lead' : 'top'
    rows.push({ id: token?.[1], locked: classes.includes('.locked'), type, indent, rank, text, line: i + 1 })
  }
  return rows
}

function noteText(text) {
  const notes = footnotesIn(text)
  return notes.length === 1 && notes[0].start === 0 && notes[0].end === text.length
}

// Rebuild a container from source spans. Gaps belong to the container.
// Original adjacencies keep their exact bytes. On reorder, whitespace at
// the destination slot supplies the separator. Non-whitespace gaps (e.g.
// standalone TeX comments) stay in their original slot, even after deletion.
function joinChildren(source, from, to, originals, edits, render, fallback) {
  const pieces = []
  const leadEnd = originals[0]?.start ?? to
  const leading = source.slice(from, leadEnd)
  const tail = originals.length ? source.slice(originals.at(-1).end, to) : ''
  const gaps = originals.slice(1).map((n, i) => source.slice(originals[i].end, n.start))
  let previousText = ''
  for (const [i, edit] of edits.entries()) {
    const text = render(edit)
    let gap = i === 0 ? leading : gaps[i - 1] ?? fallback
    let originalNeighbors = false
    if (i > 0 && /^\s*$/.test(gap)) {
      const a = edits[i - 1].base
      const b = edit.base
      if (a && b && a.end <= b.start) {
        const old = source.slice(a.end, b.start)
        if (/^\s*$/.test(old) && !(fallback === ' ' && /\n\s*\n/.test(old))) {
          originalNeighbors = true
          gap = old
        }
      }
    }
    if (edit.kind === 'paragraph' && edits[i - 1]?.kind === 'paragraph' && !originalNeighbors && !/\n\s*\n/.test(gap)) {
      if (/^\s*$/.test(gap)) gap = fallback
    }
    // A moved comment must end before the next command or sentence starts.
    if (!gap.includes('\n') && endsInTexComment(previousText)) gap += '\n'
    pieces.push(gap, text)
    previousText = text
  }
  if (!edits.length) pieces.push(leading)
  for (const gap of gaps.slice(Math.max(0, edits.length - 1))) if (/\S/.test(gap)) pieces.push(gap)
  pieces.push(tail)
  return pieces.join('')
}

function bindRows(rows, edited, opts, source, eol, { structural, textEdits, lockViolations }) {
  const byId = new Map(rows.filter(r => r.type !== 'close').map(r => [r.id, r]))
  const used = new Set()
  for (const [i, r] of edited.entries()) {
    if (r.type === 'close') continue
    r.original = byId.get(r.id)
    if (r.id && !r.original) throw new Error('Unknown outline id #' + r.id + ' on line ' + r.line)
    if (r.id && used.has(r.id)) throw new Error('Duplicate outline id #' + r.id + ' on line ' + r.line)
    if (r.id) used.add(r.id)
    const old = r.original
    if (r.type === 'detail') {
      r.type = old?.type === 'clause' || (!old && opts.depth === 5 && !noteText(r.text)) ? 'clause' : 'note'
    }
    if (r.type === 'top') {
      // A promoted child is still its sentence. An untagged new parent
      // above indented sentences introduces an explicit outline handle.
      const handle = old?.type === 'handle' || (!old && edited[i + 1]?.type === 'child')
      r.type = handle ? 'handle' : 'lead'
      if (old?.type === 'lead') throw new Error('Keep .lead on #' + r.id + ', or add a new handle above it and indent the sentence')
    }
    if (old && ((r.rank !== old.rank) || (r.type !== old.type && ![r.type, old.type].every(t => ['lead', 'child'].includes(t))))) {
      throw new Error('Line ' + r.line + ' changes the kind or heading rank of #' + r.id)
    }
    const addsFoldedHandle = old?.type === 'lead' && r.type === 'child' && edited[i - 1]?.type === 'handle' && !edited[i - 1].id
    if ((r.rank === 4 && opts.depth < 2) || (!r.rank && opts.depth < 3) || (r.indent && opts.depth < 4 && !addsFoldedHandle)) {
      throw new Error('Line ' + r.line + ' is below outline depth ' + opts.depth)
    }
    if (r.type === 'handle' && (!r.text.trim() || r.text.includes('\n'))) throw new Error('Expected a single-line paragraph handle on line ' + r.line)
    if (r.type === 'note' && !noteText(r.text)) throw new Error('Expected a complete footnote on line ' + r.line)
    r.base = old?.node
    if (!old) structural.inserted.push({ line: r.line, text: r.text })
    if (old && normalized(old.text) === r.text) {
      r.text = old.text
    } else if (old) {
      r.text = r.text.replace(/\n/g, eol)
      const originalNotes = new Map((r.base.notes ?? []).map(n => [n.id, source.slice(n.start, n.end)]))
      const tex = text => text.replace(/\[\^(f\d+)\]/g, (marker, id) => originalNotes.get(id) ?? marker)
      const change = { id: r.id, before: tex(old.text), after: tex(r.text) }
      textEdits.push(change)
      if (r.locked) lockViolations.push(change)
    }
  }
  for (const id of byId.keys()) if (!used.has(id)) structural.deleted.push(id)
  return used
}

function editedTree(root, edited, used, source) {
  const tree = { base: root, children: [] }
  const stack = [tree]
  const noteRows = []
  const clauseNoteHosts = new Map()
  const editedById = new Map(edited.map(r => [r.id, r]))
  let para, host, lastBlock
  function startParagraph(container, row, base) {
    const p = { kind: 'paragraph', base, children: [], row }
    container.children.push(p)
    return p
  }
  for (const r of edited) {
    let parent = stack.at(-1)
    if (r.type === 'close') {
      while (parent !== tree && parent.base?.kind !== 'environment') { stack.pop(); parent = stack.at(-1) }
      if (parent === tree || r.id !== parent.base.id) throw new Error('Unexpected environment end #' + r.id + ' on line ' + r.line)
      stack.pop()
    } else if (r.rank) {
      if (r.base?.kind !== 'environment') {
        while (parent.row?.rank >= r.rank && parent.base?.kind !== 'environment') { stack.pop(); parent = stack.at(-1) }
      }
      const block = { row: r, base: r.base, children: [] }
      parent.children.push(block)
      stack.push(block)
    } else if (r.type === 'clause') {
      if (!host || host.base?.kind === 'display' || host.base?.opaque) throw new Error('Clause without a prose sentence on line ' + r.line)
      host.clauses ??= []
      host.clauses.push(r)
      for (const note of r.base?.notes ?? []) clauseNoteHosts.set(note.id, host)
      continue
    } else if (r.type === 'note') {
      // Existing notes follow their host even when only its line was moved.
      noteRows.push({ row: r, host })
      continue
    } else {
      const originalPara = r.type === 'handle' ? r.base : r.original?.owner
      let orphan = false
      if (r.type === 'child' && originalPara && lastBlock !== originalPara && para?.base !== originalPara) {
        const lead = editedById.get(originalPara.id)
        // An indented run left in the old paragraph's slot after cutting
        // its lead starts a paragraph of its own. A sentence pasted into
        // another paragraph otherwise takes the parent at its destination.
        const leftInSlot = para?.base && para.base.end <= originalPara.start &&
          /^\s*$/.test(source.slice(para.base.end, originalPara.start)) &&
          r.base === originalPara.children[originalPara.handle ? 0 : 1]
        orphan = !lead || (lead.type === 'child' && leftInSlot)
      }
      const underNewHandle = para?.row.type === 'handle' && !para.row.id && !para.children.length
      if (r.type === 'handle' || (r.type === 'lead' && !underNewHandle) || orphan || !para) {
        para = startParagraph(parent, r, originalPara)
        host = null
      }
      if (underNewHandle && !para.base) para.base = originalPara
      if (!para.base && originalPara && r.type === 'child') para.base = originalPara
      if (r.type !== 'handle') { para.children.push(r); host = r }
      lastBlock = originalPara
      continue
    }
    para = host = lastBlock = null
  }
  if (stack.some(n => n.base?.kind === 'environment')) throw new Error('Missing environment end marker')
  // A footnote anchored inside a transferred clause travels to that clause's
  // destination, even when the editor left its definition next to the old host.
  const notes = new Map()
  for (const { row, host } of noteRows) {
    const owner = clauseNoteHosts.get(row.id) ?? row.original?.owner ?? host
    if (!owner) throw new Error('Footnote without a host on line ' + row.line)
    if (row.original && owner.id && !used.has(owner.id)) throw new Error('Footnote #' + row.id + ' has no surviving host #' + owner.id)
    const key = owner.id ?? owner
    if (!notes.has(key)) notes.set(key, [])
    notes.get(key).push(row)
  }
  return { tree, notes, clauseNoteHosts }
}

function renderTree(source, tree, notes, clauseNoteHosts, opts, used, eol) {
  function afterHandleLine(n) {
    const end = n.handle.end
    return end + (source.startsWith('\r\n', end) ? 2 : 1)
  }

  function sentence(r) {
    let body = r.text
    if (opts.depth === 5) {
      const edits = r.clauses ?? []
      const originals = r.base?.clauses ?? []
      const changed = edits.length !== originals.length || edits.some((c, i) => c.base !== originals[i] || c.text !== c.original?.text)
      if (changed) {
        if (r.original && r.text !== r.original.text) throw new Error('Edit the sentence or its clauses in one preview on line ' + r.line)
        const from = r.base?.start ?? 0, to = r.base?.end ?? from
        // A sentence with no diagram yet retains its own text when clauses are appended.
        body = originals.length ? joinChildren(source, from, to, originals, edits, c => c.text, ' ')
          : [r.text, ...edits.map(c => c.text)].join(' ')
      }
    }
    const children = notes.get(r.id ?? r) ?? []
    const original = (r.base?.notes ?? []).filter(n => !clauseNoteHosts.has(n.id) || clauseNoteHosts.get(n.id) === r)
    for (const clause of r.clauses ?? []) {
      for (const n of clause.base?.notes ?? []) if (!original.includes(n)) original.push(n)
    }
    const anchors = new Map(original.map(n => [n.id, n]))
    const found = new Set()
    const text = body.replace(/\[\^(f\d+)\]/g, (marker, id) => {
      const anchor = anchors.get(id)
      if (!anchor) return marker
      if (found.has(id)) throw new Error('Duplicate footnote reference ' + marker + ' on line ' + r.line)
      found.add(id)
      if (opts.depth < 4) return source.slice(anchor.start, anchor.end)
      return children.find(c => c.id === id)?.text ?? ''
    })
    for (const note of original) {
      if (!found.has(note.id) && (opts.depth < 4 || used.has(note.id))) throw new Error('Missing reference [^' + note.id + '] on line ' + r.line)
    }
    return text + children.filter(c => !c.id).map(c => c.text).join('')
  }

  function paragraph(p) {
    const base = p.base
    const lead = p.row
    let handle = ''
    if (lead.type === 'handle') {
      handle = (lead.base?.handle ? source.slice(lead.base.start, lead.base.handle.valueStart) : '% outline: ') + lead.text
    }
    if (opts.depth === 3 && lead.base) {
      const end = lead.base.handle?.end ?? lead.base.end
      return (handle || sentence(lead)) + source.slice(end, base.end)
    }
    const originals = base?.children ?? []
    const first = originals[0]?.start ?? 0
    const last = originals.at(-1)?.end ?? first
    let text = joinChildren(source, first, last, originals, p.children, sentence, ' ')
    if (opts.depth === 3 && handle && p.children[0]?.base) text += source.slice(p.children[0].base.end, last)
    if (handle) {
      const beforeFirst = source.slice(source.lastIndexOf('\n', first - 1) + 1, first)
      const indent = /^[ \t]*$/.test(beforeFirst) ? beforeFirst : ''
      const gap = base?.handle ? source.slice(base.handle.end, first) : eol + indent
      return handle + gap + text
    }
    if (base?.handle && !used.has(base.id) && p.children[0]?.base === originals[0]) {
      return source.slice(afterHandleLine(base), first) + text
    }
    return text
  }

  // Invisible blocks stay in their owner's slots at a folded depth. This
  // also preserves prose following the end of a theorem when it moves.
  function block(b) {
    if (b.kind === 'paragraph') return paragraph(b)
    const base = b.base
    let open = '', close = ''
    if (b.row) {
      if (base?.title) open = source.slice(base.start, base.title.start + 1) + b.row.text + source.slice(base.title.end - 1, base.openEnd)
      else if (base?.env) {
        open = b.row.text
        if (/^\\begin\s*\{([^{}]+)\}/.exec(open)?.[1] !== base.env) throw new Error('Opening and closing environment differ for #' + base.id)
      } else open = '\\' + headingCommands[b.row.rank - 1] + '{' + b.row.text + '}'
      if (base?.close) close = source.slice(base.close.start, base.close.end)
    }
    const originals = base?.children ?? []
    const children = [...b.children]
    // At depth 3, deleting just the annotation restores the folded prose.
    for (const [i, n] of originals.entries()) {
      const keepHandleBody = opts.depth === 3 && n.handle && !used.has(n.id)
      if (!visible(n, opts.depth) || keepHandleBody) {
        const start = keepHandleBody ? afterHandleLine(n) : n.start
        children.splice(Math.min(i, children.length), 0, { base: n, raw: source.slice(start, n.end) })
      }
    }
    const from = base?.openEnd ?? base?.start ?? 0
    const to = base?.close?.start ?? base?.end ?? from
    const inner = joinChildren(source, from, to, originals, children, c => c.raw ?? block(c), eol + eol)
    const newBoundary = open && children.length && !originals.length && !/^\s/.test(inner) ? eol : ''
    const beforeClose = close && endsInTexComment(inner) ? eol : ''
    return open + newBoundary + inner + beforeClose + close
  }
  return block(tree)
}

function summarizeMoves(tree, rows, structural) {
  const groups = new Map()
  // Compare order only among survivors of the same owner. Adding one line
  // at the beginning therefore doesn't report all its siblings as moves.
  function record(id, parent) {
    if (!id) return
    if (!groups.has(parent)) groups.set(parent, [])
    groups.get(parent).push(id)
  }
  function order(b, parent) {
    if (b.kind === 'paragraph') {
      const group = b.row.id ?? 'line-' + b.row.line
      record(b.row.id, parent)
      for (const r of b.children) {
        if (r !== b.row) record(r.id, group)
        for (const c of r.clauses ?? []) record(c.id, r.id ?? 'line-' + r.line)
      }
    } else {
      if (b.row) record(b.row.id, parent)
      for (const child of b.children) order(child, b.row?.id ?? (b.row ? 'line-' + b.row.line : tree.base.id))
    }
  }
  order(tree, null)
  const originalGroups = new Map()
  for (const r of rows) {
    if (r.type === 'close' || r.type === 'note') continue
    if (!originalGroups.has(r.parentId)) originalGroups.set(r.parentId, [])
    originalGroups.get(r.parentId).push(r.id)
  }
  for (const [parent, ids] of groups) {
    const old = originalGroups.get(parent) ?? []
    const positions = new Map(old.map((id, i) => [id, i]))
    const retained = longestIncreasingRun(ids.map(id => positions.get(id) ?? -1))
    for (const [i, id] of ids.entries()) if (!retained.has(i)) structural.moved.push({ id, parent })
  }
}

export function previewTexOutlineEdits({ baseSource: source, editedOutlineMarkdown, allowLockedEdit = false, ...settings }, preparedRoot) {
  const result = { ok: false, nextSource: null, structural: { moved: [], deleted: [], inserted: [] }, textEdits: [], lockViolations: [], errors: [] }
  try {
    const opts = options(settings)
    const { root, rows } = projection(source, opts, preparedRoot)
    const edited = readRows(editedOutlineMarkdown)
    const eol = source.includes('\r\n') ? '\r\n' : '\n'
    const used = bindRows(rows, edited, opts, source, eol, result)
    const { tree, notes, clauseNoteHosts } = editedTree(root, edited, used, source)
    summarizeMoves(tree, rows, result.structural)
    const next = renderTree(source, tree, notes, clauseNoteHosts, opts, used, eol)
    result.ok = !result.lockViolations.length || allowLockedEdit === true
    if (result.ok) {
      const suffix = source.slice(root.end)
      const boundary = /^[ \t]*\S/.test(suffix) && endsInTexComment(next) ? eol : ''
      result.nextSource = source.slice(0, root.start) + next + boundary + suffix
    }
  } catch (error) {
    result.errors.push(error.message)
  }
  return result
}

export function applyTexOutlineEdits(settings, preparedRoot) {
  const result = previewTexOutlineEdits(settings, preparedRoot)
  if (!result.ok) throw new Error([...result.errors, ...result.lockViolations.map(v => 'Locked text changed on #' + v.id)].join('\n'))
  return result.nextSource
}
