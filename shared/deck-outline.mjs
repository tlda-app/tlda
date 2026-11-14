/**
 * Multi-resolution Deck Outline parser and formatter (`shared/deck-outline.mjs`).
 *
 * Pure ES module with zero Node-only or external runtime dependencies so both
 * the browser (`src/DeckOutlineView.tsx`) and `mcp-server/` (`view(outline: true)`)
 * share one authoritative parser.
 *
 * Depths:
 *   1 — `#` Section titles only
 *   2 — `#` Sections + `##` Slide titles
 *   3 — `#` Sections + `##` Slide titles + main beats (top-level bullets,
 *       `.r-stack` frames, and non-bullet top-level blocks annotated as
 *       `[centered]`, `[figure]`, `[display]`, `[table]`, or `[paragraph]`)
 *   4 — Adds sub-bullets (2nd-level list items, nested frame details)
 *   5 — Full slide content (all deeper list levels, full table rows, speaker notes)
 */

/** Parse Pandoc attribute block `{#id .cls1 .cls2 key="val" key2=val2}`. */
export function parsePandocAttrs(attrInner) {
  const classes = new Set()
  const attrs = {}
  let id = null
  if (!attrInner) return { id, classes, attrs }

  const tokenRe = /#([^\s.#=}]+)|\.([^\s.#=}]+)|([A-Za-z_:][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s}]+))/g
  let m
  while ((m = tokenRe.exec(attrInner)) !== null) {
    if (m[1]) {
      if (!id) id = m[1]
    } else if (m[2]) {
      classes.add(m[2])
    } else if (m[3]) {
      attrs[m[3]] = m[4] ?? m[5] ?? m[6] ?? ''
    }
  }
  return { id, classes, attrs }
}

/** Quarto / Pandoc default heading slugifier. */
export function slugifyHeading(raw) {
  return cleanInlineMarkdown(String(raw || ''))
    .replace(/\$[^$]*\$/g, ' ')
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/[\s_]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'slide'
}

function stripHtmlTags(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Unwrap Pandoc inline spans (`[text]{.cls}`, including nested spans) and strip
 * `.step-cue` / `.hidden` inline cues while protecting code spans and `$...$` / `$$...$$` math.
 */
export function cleanInlineMarkdown(raw, { onSpanId } = {}) {
  if (!raw) return ''
  let text = String(raw)
  const protectedTokens = []
  const stash = (fragment) => {
    const idx = protectedTokens.length
    protectedTokens.push(fragment)
    return `\u0000PROT${idx}\u0000`
  }

  // 1. Protect inline code spans `...`
  text = text.replace(/`+[^`]*`+/g, m => stash(m))
  // 2. Protect display math $$...$$ and inline math $...$
  text = text.replace(/\$\$[\s\S]+?\$\$/g, m => stash(m))
  text = text.replace(/\$(?:\\.|[^$\n\\])+\$/g, m => stash(m))

  // 3. Iteratively unwrap innermost Pandoc bracketed spans [content]{attrs},
  //    markdown links [label](target), and Quarto inline footnotes ^[note].
  let prev
  let guard = 0
  do {
    prev = text
    text = text.replace(/(?<![!^])\[([^\[\]]*)\]\{([^}]*)\}/g, (_full, inner, attrStr) => {
      const parsed = parsePandocAttrs(attrStr)
      if (parsed.id && onSpanId) onSpanId(parsed.id, inner)
      if (parsed.classes.has('step-cue') || parsed.classes.has('hidden')) return ''
      return inner
    })
    text = text.replace(/(?<![!^])\[([^\[\]]+)\]\(([^)\s]+)\)/g, (_full, label) => label)
    text = text.replace(/\^\[([^\[\]]+)\]/g, (_full, noteBody) => ` *(note: ${noteBody.trim()})*`)
    guard++
  } while (text !== prev && guard < 12)

  // 4. Strip standalone trailing inline attribute blocks like `{.fragment}` on list items
  text = text.replace(/\s*\{(?:\.fragment|\.[A-Za-z0-9_-]+|#[^\s}]+|\s|[A-Za-z0-9_-]+=(?:"[^"]*"|'[^']*'|[^\s}]+))+\}\s*$/g, (full) => {
    const inner = full.trim().slice(1, -1)
    const parsed = parsePandocAttrs(inner)
    if (parsed.id && onSpanId) onSpanId(parsed.id, '')
    return ''
  })

  // 5. Restore protected math and code tokens
  text = text.replace(/\u0000PROT(\d+)\u0000/g, (_m, idx) => protectedTokens[Number(idx)] ?? '')

  return text.replace(/[ \t]{2,}/g, ' ').trim()
}

/** Extract frontmatter line span + title/subtitle without external YAML parser. */
function extractFrontmatter(rawSource) {
  const normalized = String(rawSource || '').replace(/^\uFEFF/, '')
  const lines = normalized.split(/\r?\n/)
  if (!lines.length || !/^---[ \t]*$/.test(lines[0])) {
    return { title: null, subtitle: null, fmEndLine: 0 }
  }
  let endIdx = -1
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i])) {
      endIdx = i
      break
    }
  }
  if (endIdx === -1) return { title: null, subtitle: null, fmEndLine: 0 }

  let title = null
  let subtitle = null
  const unquote = (v) => {
    const s = v.trim()
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
      return s.slice(1, -1).replace(/\\"/g, '"').replace(/''/g, "'")
    }
    return s
  }
  for (let i = 1; i < endIdx; i++) {
    const tMatch = lines[i].match(/^title\s*:\s*(.+)$/)
    if (tMatch && !/^[>|][+-]?\s*$/.test(tMatch[1].trim())) {
      title = cleanInlineMarkdown(unquote(tMatch[1]))
    }
    const sMatch = lines[i].match(/^subtitle\s*:\s*(.+)$/)
    if (sMatch && !/^[>|][+-]?\s*$/.test(sMatch[1].trim())) {
      subtitle = cleanInlineMarkdown(unquote(sMatch[1]))
    }
  }
  return { title, subtitle, fmEndLine: endIdx + 1 }
}

/**
 * Blank out HTML comments (`<!-- ... -->`) outside fenced code blocks,
 * preserving every newline so 1-based line numbers remain exact.
 */
function stripHtmlCommentsPreservingLines(source) {
  const lines = String(source || '').split(/\r?\n/)
  const fenceRanges = []
  let activeFence = null
  let offset = 0
  const lineOffsets = lines.map(l => {
    const start = offset
    offset += l.length + 1
    return start
  })
  const joined = lines.join('\n')

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!activeFence) {
      const m = line.match(/^[ \t]*(`{3,}|~{3,})/)
      if (m) activeFence = { char: m[1][0], len: m[1].length, startIdx: i }
    } else {
      const closeRe = new RegExp(`^[ \\t]*${activeFence.char}{${activeFence.len},}[ \\t]*$`)
      if (closeRe.test(line)) {
        const from = lineOffsets[activeFence.startIdx]
        const to = (lineOffsets[i + 1] ?? joined.length)
        fenceRanges.push([from, to])
        activeFence = null
      }
    }
  }
  if (activeFence) {
    fenceRanges.push([lineOffsets[activeFence.startIdx], joined.length])
  }

  const inFence = (idx) => fenceRanges.some(([from, to]) => idx >= from && idx < to)
  const chars = joined.split('')
  const commentRe = /<!--[\s\S]*?-->/g
  let m
  while ((m = commentRe.exec(joined)) !== null) {
    if (inFence(m.index)) continue
    for (let k = m.index; k < m.index + m[0].length; k++) {
      if (chars[k] !== '\n') chars[k] = ' '
    }
  }
  return chars.join('')
}

/** Parse trailing `{...}` attributes from a `#` or `##` heading line. */
function parseHeadingLine(rawRest) {
  let titlePart = rawRest.trim()
  let parsedAttrs = { id: null, classes: new Set(), attrs: {} }
  const attrMatch = titlePart.match(/^(.*?)\s*\{([^{}]*)\}\s*$/)
  if (attrMatch) {
    // Make sure `{...}` is a Pandoc attribute block (`#id`, `.class`, or `key=val`), not LaTeX math `$...{x}$`
    const candidateAttrs = attrMatch[2].trim()
    const beforeAttrs = attrMatch[1]
    const dollarCount = (beforeAttrs.match(/(?<!\\)\$/g) || []).length
    if (dollarCount % 2 === 0 && (candidateAttrs === '' || /^[#.]|[A-Za-z_:][A-Za-z0-9_.:-]*\s*=/.test(candidateAttrs))) {
      titlePart = beforeAttrs.trim()
      parsedAttrs = parsePandocAttrs(candidateAttrs)
    }
  }
  return {
    rawTitle: titlePart,
    title: cleanInlineMarkdown(titlePart),
    explicitId: parsedAttrs.id,
    classes: parsedAttrs.classes,
    attrs: parsedAttrs.attrs,
  }
}

function isLibraryAttrs(classes, attrs) {
  return (
    classes.has('library') ||
    classes.has('unplaced') ||
    attrs.visibility === 'hidden' ||
    attrs['data-visibility'] === 'hidden'
  )
}

function isLockedAttrs(classes, attrs) {
  return classes.has('locked') || attrs.locked === 'true' || attrs['data-locked'] === 'true'
}

/** Parse `#| key: value` options at the top of a Quarto executable code chunk. */
function parseChunkOptions(codeLines) {
  const opts = {}
  for (const line of codeLines) {
    const m = line.match(/^\s*#\|\s*([A-Za-z0-9_-]+)\s*:\s*(.*)$/)
    if (!m) continue
    opts[m[1]] = m[2].trim()
  }
  return opts
}

/**
 * Parse lines `[startIdx, endIdx)` (0-based indices into `cleanLines`) into a
 * recursive block tree of `{ type: 'div' | 'code' | 'display-math' | 'table' | 'list' | 'image' | 'include' | 'paragraph' }`.
 */
function parseBlockTree(cleanLines, startIdx, endIdx) {
  const parseRange = (from, to) => {
    const nodes = []
    let i = from

    while (i < to) {
      const line = cleanLines[i]
      const trimmed = line.trim()

      if (!trimmed) {
        i++
        continue
      }

      // 1. Fenced code block ``` or ~~~
      const fenceOpen = line.match(/^([ \t]*)(`{3,}|~{3,})(.*)$/)
      if (fenceOpen) {
        const fenceChar = fenceOpen[2][0]
        const fenceLen = fenceOpen[2].length
        const info = fenceOpen[3].trim()
        const blockStart = i
        i++
        const closeRe = new RegExp(`^[ \\t]*${fenceChar}{${fenceLen},}[ \\t]*$`)
        while (i < to && !closeRe.test(cleanLines[i])) i++
        const blockEnd = i < to ? i : to - 1
        if (i < to) i++
        const bodyLines = cleanLines.slice(blockStart + 1, blockEnd)
        nodes.push({
          type: 'code',
          info,
          bodyLines,
          sourceLine: blockStart + 1,
          endLine: blockEnd + 1,
        })
        continue
      }

      // 2. Fenced div open `:::+ {...}` or `:::+ notes`
      const divOpen = line.match(/^[ \t]*(:{3,})[ \t]*(?:\{([^}]*)\}|([A-Za-z][A-Za-z0-9_-]*))[ \t]*$/)
      if (divOpen) {
        const attrStr = divOpen[2] !== undefined ? divOpen[2] : `.${divOpen[3]}`
        const parsedAttrs = parsePandocAttrs(attrStr)
        const divStart = i
        let depth = 1
        let innerCodeFence = null
        i++
        let closeIdx = to
        while (i < to) {
          const cur = cleanLines[i]
          if (!innerCodeFence) {
            const cf = cur.match(/^[ \t]*(`{3,}|~{3,})/)
            if (cf) {
              innerCodeFence = { char: cf[1][0], len: cf[1].length }
              i++
              continue
            }
            if (/^[ \t]*:{3,}[ \t]*(?:\{[^}]*\}|[A-Za-z][A-Za-z0-9_-]*)[ \t]*$/.test(cur)) {
              depth++
            } else if (/^[ \t]*:{3,}[ \t]*$/.test(cur)) {
              depth--
              if (depth === 0) {
                closeIdx = i
                i++
                break
              }
            }
          } else {
            const cfClose = new RegExp(`^[ \\t]*${innerCodeFence.char}{${innerCodeFence.len},}[ \\t]*$`)
            if (cfClose.test(cur)) innerCodeFence = null
          }
          i++
        }
        const children = parseRange(divStart + 1, closeIdx)
        nodes.push({
          type: 'div',
          id: parsedAttrs.id,
          classes: parsedAttrs.classes,
          attrs: parsedAttrs.attrs,
          children,
          rawLines: cleanLines.slice(divStart + 1, closeIdx),
          sourceLine: divStart + 1,
          endLine: Math.min(closeIdx + 1, to),
        })
        continue
      }

      // Stray closing fence `:::`
      if (/^[ \t]*:{3,}[ \t]*$/.test(line)) {
        i++
        continue
      }

      // 3. Display math block `$$ ... $$`
      if (trimmed.startsWith('$$')) {
        const mathStart = i
        // Single-line `$$ ... $$`
        if (trimmed.length > 4 && trimmed.endsWith('$$') && trimmed.slice(2, -2).trim()) {
          nodes.push({
            type: 'display-math',
            tex: trimmed.slice(2, -2).trim(),
            sourceLine: mathStart + 1,
            endLine: mathStart + 1,
          })
          i++
          continue
        }
        // Multi-line `$$\n...\n$$`
        const mathLines = [trimmed.slice(2)]
        i++
        while (i < to) {
          const ml = cleanLines[i].trim()
          if (ml.endsWith('$$')) {
            mathLines.push(ml.slice(0, -2))
            break
          }
          mathLines.push(cleanLines[i])
          i++
        }
        const mathEnd = i < to ? i : to - 1
        if (i < to) i++
        nodes.push({
          type: 'display-math',
          tex: mathLines.join('\n').trim(),
          sourceLine: mathStart + 1,
          endLine: mathEnd + 1,
        })
        continue
      }

      // 4. Pipe table (`| ... |` followed by `| --- |` separator)
      if (trimmed.startsWith('|') && i + 1 < to && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(cleanLines[i + 1])) {
        const tblStart = i
        const tblLines = []
        while (i < to && cleanLines[i].trim().startsWith('|')) {
          tblLines.push(cleanLines[i])
          i++
        }
        // Optional `: Caption {#tbl-id}` immediately after pipe table
        let caption = null
        let tableId = null
        if (i < to && /^\s*:\s+/.test(cleanLines[i])) {
          const capRaw = cleanLines[i].replace(/^\s*:\s+/, '').trim()
          const parsedCap = parseHeadingLine(capRaw)
          caption = parsedCap.title
          tableId = parsedCap.explicitId
          i++
        }
        nodes.push({
          type: 'table',
          tableLines: tblLines,
          caption,
          id: tableId,
          sourceLine: tblStart + 1,
          endLine: i,
        })
        continue
      }

      // 5. Markdown list (`- `, `* `, `+ `, `1. `, `1) `)
      const listMatch = line.match(/^([ \t]*)(?:[-*+]|\d+[.)])[ \t]+(.*)$/)
      if (listMatch) {
        const listStart = i
        const rawItems = []
        while (i < to) {
          const cur = cleanLines[i]
          const curTrim = cur.trim()
          if (!curTrim) {
            // Look ahead past blank lines: if next non-blank line is another list item or indented continuation, keep in list
            let peek = i + 1
            while (peek < to && !cleanLines[peek].trim()) peek++
            if (peek < to) {
              const nextLine = cleanLines[peek]
              const isNextBullet = /^([ \t]*)(?:[-*+]|\d+[.)])[ \t]+/.test(nextLine)
              const isIndentedCont = /^[ \t]{2,}\S/.test(nextLine) && !/^[ \t]*:{3,}/.test(nextLine) && !/^[ \t]*(`{3,}|~{3,})/.test(nextLine)
              if (isNextBullet || isIndentedCont) {
                i = peek
                continue
              }
            }
            break
          }
          // Stop list at fenced divs, code fences, headings, or pipe tables at indent 0
          if (/^[ \t]*:{3,}/.test(cur) || /^[ \t]*(`{3,}|~{3,})/.test(cur) || /^#{1,6}\s+/.test(cur)) {
            break
          }
          const bm = cur.match(/^([ \t]*)(?:[-*+]|\d+[.)])[ \t]+(.*)$/)
          if (bm) {
            const indent = bm[1].replace(/\t/g, '  ').length
            rawItems.push({
              indent,
              lines: [bm[2]],
              sourceLine: i + 1,
              endLine: i + 1,
            })
            i++
          } else if (rawItems.length > 0 && (/^[ \t]{2,}\S/.test(cur) || (curTrim.startsWith('$$') && rawItems.length > 0))) {
            // Continuation line belonging to the current bullet item
            const currentItem = rawItems[rawItems.length - 1]
            if (curTrim.startsWith('$$') && !(curTrim.length > 4 && curTrim.endsWith('$$'))) {
              // Multi-line display math inside bullet
              const mLines = [curTrim]
              i++
              while (i < to) {
                mLines.push(cleanLines[i].trim())
                if (cleanLines[i].trim().endsWith('$$')) {
                  i++
                  break
                }
                i++
              }
              currentItem.lines.push(mLines.join(' '))
              currentItem.endLine = i
            } else {
              currentItem.lines.push(curTrim)
              currentItem.endLine = i + 1
              i++
            }
          } else {
            break
          }
        }
        nodes.push({
          type: 'list',
          items: buildBulletHierarchy(rawItems),
          sourceLine: listStart + 1,
          endLine: rawItems.at(-1)?.endLine ?? (listStart + 1),
        })
        continue
      }

      // 6. Standalone image `![alt](src){#id ...}`
      const imgMatch = trimmed.match(/^!\[([^\]]*)\]\(([^)]+)\)(?:\{([^}]*)\})?\s*$/)
      if (imgMatch) {
        const parsed = parsePandocAttrs(imgMatch[3] || '')
        nodes.push({
          type: 'image',
          alt: cleanInlineMarkdown(imgMatch[1]),
          src: imgMatch[2].trim(),
          id: parsed.id,
          sourceLine: i + 1,
          endLine: i + 1,
        })
        i++
        continue
      }

      // 7. Quarto shortcode `{{< include ... >}}`
      const includeMatch = trimmed.match(/^\{\{<\s*include\s+([^\s>]+)\s*>\}\}$/)
      if (includeMatch) {
        nodes.push({
          type: 'include',
          target: includeMatch[1],
          sourceLine: i + 1,
          endLine: i + 1,
        })
        i++
        continue
      }

      // 8. Subheading `### ...` inside a slide
      const subHead = trimmed.match(/^#{3,6}\s+(.+)$/)
      if (subHead) {
        const parsedSub = parseHeadingLine(subHead[1])
        nodes.push({
          type: 'paragraph',
          text: parsedSub.title,
          id: parsedSub.explicitId,
          isSubheading: true,
          sourceLine: i + 1,
          endLine: i + 1,
        })
        i++
        continue
      }

      // 9. Paragraph (join consecutive plain prose lines)
      const paraStart = i
      const paraLines = []
      while (i < to) {
        const pl = cleanLines[i]
        const pt = pl.trim()
        if (
          !pt ||
          /^[ \t]*(`{3,}|~{3,})/.test(pl) ||
          /^[ \t]*:{3,}/.test(pl) ||
          pt.startsWith('$$') ||
          /^([ \t]*)(?:[-*+]|\d+[.)])[ \t]+/.test(pl) ||
          (pt.startsWith('|') && i + 1 < to && /^\s*\|?[\s:-]+\|/.test(cleanLines[i + 1])) ||
          /^!\[([^\]]*)\]\(([^)]+)\)/.test(pt) ||
          /^\{\{<\s*include\s+/.test(pt) ||
          /^#{1,6}\s+/.test(pt)
        ) {
          break
        }
        paraLines.push(pt)
        i++
      }
      if (paraLines.length) {
        nodes.push({
          type: 'paragraph',
          rawText: paraLines.join(' '),
          sourceLine: paraStart + 1,
          endLine: i,
        })
      } else {
        i++
      }
    }

    return nodes
  }

  return parseRange(startIdx, endIdx)
}

/** Build nested bullet tree from flat `{ indent, lines, sourceLine, endLine }` list. */
function buildBulletHierarchy(rawItems) {
  const roots = []
  const stack = [] // [{ indent, node }]

  for (const raw of rawItems) {
    let spanId = null
    const text = cleanInlineMarkdown(raw.lines.join(' '), {
      onSpanId: (id) => { if (!spanId) spanId = id },
    })
    if (!text) continue

    while (stack.length > 0 && raw.indent <= stack[stack.length - 1].indent) {
      stack.pop()
    }
    const level = stack.length + 1
    const node = {
      kind: 'bullet',
      tag: null,
      text,
      id: spanId,
      level,
      sourceLine: raw.sourceLine,
      endLine: raw.endLine,
      children: [],
    }
    if (stack.length === 0) {
      roots.push(node)
    } else {
      stack[stack.length - 1].node.children.push(node)
      stack[stack.length - 1].node.endLine = Math.max(stack[stack.length - 1].node.endLine, node.endLine)
    }
    stack.push({ indent: raw.indent, node })
  }

  return roots
}

/** Summarize a pipe table header + row count cleanly. */
function summarizePipeTable(tableLines, caption) {
  const parseCells = (row) =>
    row
      .trim()
      .replace(/^\||\|$/g, '')
      .split('|')
      .map(c => cleanInlineMarkdown(c.trim()))
      .filter(Boolean)
  const headers = tableLines.length > 0 ? parseCells(tableLines[0]) : []
  const bodyRows = Math.max(0, tableLines.length - 2)
  const colsPreview = headers.slice(0, 5).join(' | ') + (headers.length > 5 ? ' | …' : '')
  const countLabel = `${bodyRows} row${bodyRows === 1 ? '' : 's'}`
  if (caption && colsPreview) return `${caption} — ${colsPreview} (${countLabel})`
  if (caption) return `${caption} (${countLabel})`
  if (colsPreview) return `${colsPreview} (${countLabel})`
  return `Table (${countLabel})`
}

/** Classify a fenced code block into setup vs figure vs table vs centered/paragraph. */
function classifyCodeNode(node, inheritedId = null) {
  const info = node.info || ''
  const body = node.bodyLines.join('\n')
  const opts = parseChunkOptions(node.bodyLines)
  const label = opts.label || inheritedId || null

  // Raw HTML block ```{=html}
  if (/^\{\s*=html\s*\}/i.test(info)) {
    const withoutStyleScript = body
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .trim()
    if (!withoutStyleScript) {
      return { role: 'setup', id: label }
    }
    const idMatch = withoutStyleScript.match(/\bid=["']([^"']+)["']/)
    const htmlId = label || idMatch?.[1] || null
    if (/<svg\b|<img\b|<canvas\b/i.test(withoutStyleScript)) {
      const ariaLabel = withoutStyleScript.match(/\baria-label=["']([^"']+)["']/)?.[1]
      const desc = ariaLabel ? cleanInlineMarkdown(ariaLabel) : (htmlId ? `#${htmlId}` : 'SVG diagram')
      return {
        role: 'item',
        item: {
          kind: 'figure',
          tag: '[figure]',
          text: desc,
          id: htmlId,
          sourceLine: node.sourceLine,
          endLine: node.endLine,
          children: [],
        },
      }
    }
    if (/<table\b/i.test(withoutStyleScript)) {
      const plain = stripHtmlTags(withoutStyleScript).slice(0, 100)
      return {
        role: 'item',
        item: {
          kind: 'table',
          tag: '[table]',
          text: htmlId ? `#${htmlId}${plain ? ` — ${plain}` : ''}` : (plain || 'HTML table'),
          id: htmlId,
          sourceLine: node.sourceLine,
          endLine: node.endLine,
          children: [],
        },
      }
    }
    const plain = stripHtmlTags(withoutStyleScript)
    if (!plain) return { role: 'setup', id: htmlId }
    const isCentered = /text-align\s*:\s*center/i.test(withoutStyleScript)
    return {
      role: 'item',
      item: {
        kind: isCentered ? 'centered' : 'paragraph',
        tag: isCentered ? '[centered]' : '[paragraph]',
        text: plain,
        id: htmlId,
        sourceLine: node.sourceLine,
        endLine: node.endLine,
        children: [],
      },
    }
  }

  // Executable Quarto chunk `{r}`, `{python}`, `{ojs}`, `{julia}`, `{dot}`, `{mermaid}`
  const execMatch = info.match(/^\{\s*([A-Za-z0-9_+-]+)/)
  if (execMatch) {
    const lang = execMatch[1].toLowerCase()
    if (opts.include === 'false' || opts.eval === 'false' && opts.echo !== 'true') {
      return { role: 'setup', id: label }
    }
    // OJS chunks that only define viewof / helper functions without html/Plot output: still interactive visual if top-level
    const isTableChunk =
      (label && /(?:^|-)table$/i.test(label)) ||
      /\bkable\s*\(|gt\s*\(/.test(body) ||
      (opts.results === 'asis' && /cat\s*\(\s*["']\|/.test(body) && !/<svg\b/i.test(body))

    if (isTableChunk) {
      const cap = opts['tbl-cap'] ? cleanInlineMarkdown(opts['tbl-cap'].replace(/^["']|["']$/g, '')) : null
      const desc = [label ? `#${label}` : null, cap].filter(Boolean).join(' — ') || `${lang.toUpperCase()} table`
      return {
        role: 'item',
        item: {
          kind: 'table',
          tag: '[table]',
          text: desc,
          id: label,
          sourceLine: node.sourceLine,
          endLine: node.endLine,
          children: [],
        },
      }
    }

    const cap = opts['fig-cap'] ? cleanInlineMarkdown(opts['fig-cap'].replace(/^["']|["']$/g, '')) : null
    const desc = [label ? `#${label}` : null, cap].filter(Boolean).join(' — ') || `${lang.toUpperCase()} figure`
    return {
      role: 'item',
      item: {
        kind: 'figure',
        tag: '[figure]',
        text: desc,
        id: label,
        sourceLine: node.sourceLine,
        endLine: node.endLine,
        children: [],
      },
    }
  }

  // Static display code block
  const preview = node.bodyLines.find(l => l.trim())?.trim() || 'code'
  return {
    role: 'item',
    item: {
      kind: 'paragraph',
      tag: '[paragraph]',
      text: `\`${preview.slice(0, 80)}\``,
      id: label,
      sourceLine: node.sourceLine,
      endLine: node.endLine,
      children: [],
    },
  }
}

/** Determine the 0-based Reveal `fragmentStep` for a direct child inside `.r-stack`. */
function rStackChildStep(node, fallbackAutoIndex) {
  if (node.type !== 'div') return { step: 0, nextAuto: fallbackAutoIndex }
  const cls = node.classes
  const attrs = node.attrs
  const rawIdx = attrs['data-fragment-index'] ?? attrs['fragment-index']
  const parsedIdx = rawIdx !== undefined && rawIdx !== '' && !Number.isNaN(Number(rawIdx))
    ? Number(rawIdx)
    : null

  const isFragment =
    cls.has('fragment') ||
    cls.has('fade-in') ||
    cls.has('fade-out') ||
    cls.has('current-visible') ||
    cls.has('fade-in-then-out') ||
    parsedIdx !== null

  if (!isFragment) return { step: 0, nextAuto: fallbackAutoIndex }

  // `.fade-out` without `.fade-in` is visible on the initial base frame (step 0 when index=0)
  if (cls.has('fade-out') && !cls.has('fade-in') && !cls.has('current-visible') && !cls.has('fade-in-then-out')) {
    const idx = parsedIdx ?? 0
    return { step: Math.max(0, idx), nextAuto: Math.max(fallbackAutoIndex, idx + 1) }
  }

  // `.current-visible`, `.fade-in-then-out`, or `.fade-in` enters at step `idx + 1`
  const idx = parsedIdx ?? fallbackAutoIndex
  return { step: idx + 1, nextAuto: Math.max(fallbackAutoIndex, idx + 1) }
}

/** Count nested bullets at level >= 2 and level >= 3. */
function countNestedBullets(items) {
  let sub = 0
  let deep = 0
  const walk = (list) => {
    for (const it of list) {
      if (it.kind === 'bullet') {
        if (it.level >= 2) sub++
        if (it.level >= 3) deep++
      }
      if (Array.isArray(it.children) && it.children.length) walk(it.children)
      if (Array.isArray(it.frameItems) && it.frameItems.length) walk(it.frameItems)
    }
  }
  walk(items)
  return { subBulletCount: sub, deepBulletCount: deep }
}

/** Convert block AST of a slide into `items`, `notes`, and `backing`. */
function extractSlideStructure(blockNodes) {
  const notes = []
  const backingEntries = []
  const backingById = {}
  let setupChunkCount = 0
  let figureCount = 0
  let tableCount = 0

  const registerBacking = (entry) => {
    backingEntries.push(entry)
    if (entry.id && !backingById[entry.id]) {
      backingById[entry.id] = entry
    }
  }

  // Synchronized `.r-stack` collector across columns on the same slide:
  // First `.r-stack` inserts a placeholder slot; all `.r-stack` blocks on the slide
  // contribute their children keyed by `step` (`0 .. maxStep`), so multi-column
  // synchronized `.r-stack`s (like Chocolates and Randomizing a Sample) produce
  // unified Frame 1..K entries instead of duplicated Frame 1..K lists!
  const rStackSteps = new Map() // step -> { step, sourceLine, endLine, items: [] }
  let rStackPlaceholderPlaced = false

  const lowerNodes = (nodes, context = {}) => {
    const out = []
    for (const node of nodes) {
      if (node.type === 'div') {
        // 1. Hidden setup div `::: {.hidden}`
        if (node.classes.has('hidden') || node.attrs.visibility === 'hidden' || node.attrs['data-visibility'] === 'hidden') {
          setupChunkCount++
          if (node.id) {
            registerBacking({
              id: node.id,
              kind: 'setup',
              summary: 'Hidden setup block',
              sourceLine: node.sourceLine,
              endLine: node.endLine,
            })
          }
          continue
        }

        // 2. Speaker notes `::: {.notes}`
        if (node.classes.has('notes')) {
          const noteText = node.rawLines
            .map(l => cleanInlineMarkdown(l))
            .filter(Boolean)
            .join('\n')
            .trim()
          if (noteText) {
            notes.push({
              sourceLine: node.sourceLine,
              endLine: node.endLine,
              text: noteText,
              raw: node.rawLines.join('\n').trim(),
            })
          }
          continue
        }

        // 3. `.r-stack` frame stack
        if (node.classes.has('r-stack')) {
          if (!rStackPlaceholderPlaced && !context.insideRStack) {
            out.push({ kind: '__r_stack_slot__', sourceLine: node.sourceLine, endLine: node.endLine })
            rStackPlaceholderPlaced = true
          }
          let autoIdx = 0
          for (const child of node.children) {
            const { step, nextAuto } = rStackChildStep(child, autoIdx)
            autoIdx = nextAuto
            const childItems = lowerNodes(
              child.type === 'div' ? child.children : [child],
              { ...context, insideRStack: true, inheritedId: child.id || null, centered: isCenteredDiv(child) }
            )
            if (child.type === 'div' && child.id) {
              const firstSummary = childItems[0]?.text || `Frame ${step + 1} block`
              registerBacking({
                id: child.id,
                kind: childItems[0]?.kind || 'frame',
                summary: firstSummary,
                sourceLine: child.sourceLine,
                endLine: child.endLine,
                fragmentStep: step,
              })
              if (childItems.length === 1 && !childItems[0].id) {
                childItems[0].id = child.id
              }
            }
            if (!childItems.length) continue
            if (!rStackSteps.has(step)) {
              rStackSteps.set(step, {
                step,
                sourceLine: child.sourceLine,
                endLine: child.endLine,
                items: [],
              })
            }
            const bucket = rStackSteps.get(step)
            bucket.sourceLine = Math.min(bucket.sourceLine, child.sourceLine)
            bucket.endLine = Math.max(bucket.endLine, child.endLine)
            bucket.items.push(...childItems)
          }
          continue
        }

        // 4. Centered callout / wrapper div or ordinary `.fragment` / `.columns` / `.column` / `#id` div
        const centered = context.centered || isCenteredDiv(node)
        const calloutTitle = extractCalloutTitle(node)
        const innerItems = lowerNodes(node.children, {
          ...context,
          inheritedId: node.id || context.inheritedId || null,
          centered,
        })

        if (calloutTitle && innerItems.length) {
          innerItems[0] = {
            ...innerItems[0],
            text: `**${calloutTitle}:** ${innerItems[0].text}`,
          }
        }

        if (node.id) {
          if (innerItems.length === 1 && !innerItems[0].id) {
            innerItems[0].id = node.id
          }
          registerBacking({
            id: node.id,
            kind: innerItems[0]?.kind || 'block',
            summary: innerItems[0]?.text || `#${node.id}`,
            sourceLine: node.sourceLine,
            endLine: node.endLine,
          })
        }

        out.push(...innerItems)
        continue
      }

      if (node.type === 'code') {
        const classified = classifyCodeNode(node, context.inheritedId)
        if (classified.role === 'setup') {
          setupChunkCount++
          if (classified.id) {
            registerBacking({
              id: classified.id,
              kind: 'setup',
              summary: `Setup chunk #${classified.id}`,
              sourceLine: node.sourceLine,
              endLine: node.endLine,
            })
          }
          continue
        }
        const item = classified.item
        if (item.kind === 'figure') figureCount++
        if (item.kind === 'table') tableCount++
        registerBacking({
          id: item.id,
          kind: item.kind,
          summary: item.text,
          sourceLine: item.sourceLine,
          endLine: item.endLine,
        })
        out.push(item)
        continue
      }

      if (node.type === 'display-math') {
        const compactTex = node.tex.replace(/\s+/g, ' ').trim()
        out.push({
          kind: 'display',
          tag: '[display]',
          text: `$$${compactTex}$$`,
          id: context.inheritedId || null,
          sourceLine: node.sourceLine,
          endLine: node.endLine,
          children: [],
        })
        continue
      }

      if (node.type === 'table') {
        tableCount++
        const id = node.id || context.inheritedId || null
        const summary = summarizePipeTable(node.tableLines, node.caption)
        const fullRows = node.tableLines.map(r => r.trim())
        const item = {
          kind: 'table',
          tag: '[table]',
          text: summary,
          id,
          rawTable: fullRows.join('\n'),
          sourceLine: node.sourceLine,
          endLine: node.endLine,
          children: [],
        }
        registerBacking({
          id,
          kind: 'table',
          summary,
          rawTable: item.rawTable,
          sourceLine: node.sourceLine,
          endLine: node.endLine,
        })
        out.push(item)
        continue
      }

      if (node.type === 'list') {
        const registerBullets = (items) => {
          for (const b of items) {
            if (b.id) {
              registerBacking({
                id: b.id,
                kind: 'bullet',
                summary: b.text,
                sourceLine: b.sourceLine,
                endLine: b.endLine,
              })
            }
            if (b.children?.length) registerBullets(b.children)
          }
        }
        registerBullets(node.items)
        for (const bullet of node.items) {
          out.push(bullet)
        }
        continue
      }

      if (node.type === 'image') {
        figureCount++
        const id = node.id || context.inheritedId || null
        const desc = [id ? `#${id}` : null, node.alt || node.src].filter(Boolean).join(' — ')
        const item = {
          kind: 'figure',
          tag: '[figure]',
          text: desc,
          id,
          src: node.src,
          sourceLine: node.sourceLine,
          endLine: node.endLine,
          children: [],
        }
        registerBacking({
          id,
          kind: 'figure',
          summary: desc,
          sourceLine: node.sourceLine,
          endLine: node.endLine,
        })
        out.push(item)
        continue
      }

      if (node.type === 'include') {
        registerBacking({
          id: null,
          kind: 'include',
          summary: `include ${node.target}`,
          sourceLine: node.sourceLine,
          endLine: node.endLine,
        })
        continue
      }

      if (node.type === 'paragraph') {
        let spanId = node.id || context.inheritedId || null
        const cleaned = node.text !== undefined
          ? node.text
          : cleanInlineMarkdown(node.rawText, {
              onSpanId: (sid) => { if (!spanId) spanId = sid },
            })
        if (!cleaned) continue
        // Standalone inline `$$...$$` paragraph
        if (/^\$\$[\s\S]+\$\$$/.test(cleaned)) {
          if (spanId) {
            registerBacking({
              id: spanId,
              kind: 'display',
              summary: cleaned,
              sourceLine: node.sourceLine,
              endLine: node.endLine,
            })
          }
          out.push({
            kind: 'display',
            tag: '[display]',
            text: cleaned,
            id: spanId,
            sourceLine: node.sourceLine,
            endLine: node.endLine,
            children: [],
          })
          continue
        }
        const isCentered = Boolean(context.centered)
        if (spanId) {
          registerBacking({
            id: spanId,
            kind: isCentered ? 'centered' : 'paragraph',
            summary: cleaned,
            sourceLine: node.sourceLine,
            endLine: node.endLine,
          })
        }
        out.push({
          kind: isCentered ? 'centered' : 'paragraph',
          tag: isCentered ? '[centered]' : '[paragraph]',
          text: cleaned,
          id: spanId,
          sourceLine: node.sourceLine,
          endLine: node.endLine,
          children: [],
        })
      }
    }
    return out
  }

  const rawItems = lowerNodes(blockNodes)

  // Materialize `.r-stack` frames in sorted `step` order at `__r_stack_slot__`
  const finalItems = []
  for (const item of rawItems) {
    if (item.kind === '__r_stack_slot__') {
      const sortedSteps = [...rStackSteps.keys()].sort((a, b) => a - b)
      sortedSteps.forEach((step, idx) => {
        const frame = rStackSteps.get(step)
        const summaryParts = frame.items.map(fi => {
          if (fi.tag && fi.kind !== 'paragraph') return `${fi.tag} ${fi.text}`
          return fi.text
        })
        finalItems.push({
          kind: 'r-stack-frame',
          tag: `Frame ${idx + 1}`,
          frameNumber: idx + 1,
          fragmentStep: step,
          text: summaryParts[0] || `Frame ${idx + 1}`,
          id: frame.items.find(fi => fi.id)?.id || null,
          sourceLine: frame.sourceLine,
          endLine: frame.endLine,
          frameItems: frame.items,
          children: [],
        })
      })
    } else {
      finalItems.push(item)
    }
  }

  const { subBulletCount, deepBulletCount } = countNestedBullets(finalItems)
  const hasNotes = notes.length > 0
  const noteTextCombined = notes.map(n => n.text).join(' ')
  const notePreview = hasNotes
    ? (noteTextCombined.length > 140 ? `${noteTextCombined.slice(0, 137)}…` : noteTextCombined)
    : null

  return {
    items: finalItems,
    notes,
    rStackFrameCount: rStackSteps.size,
    backing: {
      subBulletCount,
      deepBulletCount,
      figureCount,
      tableCount,
      setupChunkCount,
      hasNotes,
      notePreview,
      byId: backingById,
      entries: backingEntries,
    },
  }
}

function isCenteredDiv(node) {
  if (!node || node.type !== 'div') return false
  if (node.classes.has('center')) return true
  const style = node.attrs?.style || ''
  return /text-align\s*:\s*center/i.test(style)
}

function extractCalloutTitle(node) {
  if (!node || node.type !== 'div') return null
  const isCallout = [...node.classes].some(c => c.startsWith('callout'))
  if (!isCallout) return null
  if (node.attrs?.title) return cleanInlineMarkdown(node.attrs.title)
  return null
}

/**
 * Parse a Quarto Reveal `.qmd` deck source (and optional `page-info` `slides`
 * metadata) into a 5-depth hierarchical deck outline.
 */
export function parseDeckOutline(input = {}, extraOpts = {}) {
  const opts = typeof input === 'string'
    ? { ...(extraOpts || {}), source: input }
    : (input || {})
  const { source = '', slides = [], sourceFile = null } = opts
  const rawSource = String(source || '').replace(/^\uFEFF/, '')
  const rawLines = rawSource.split(/\r?\n/)
  const { title: deckTitle, subtitle: deckSubtitle, fmEndLine } = extractFrontmatter(rawSource)

  const commentClean = stripHtmlCommentsPreservingLines(rawSource)
  const cleanLines = commentClean.split('\n')
  for (let i = 0; i < Math.min(fmEndLine, cleanLines.length); i++) {
    cleanLines[i] = ''
  }

  // Scan top-level `#` and `##` headings (outside code fences and fenced divs)
  const headings = []
  let activeFence = null
  let divDepth = 0

  for (let i = fmEndLine; i < cleanLines.length; i++) {
    const line = cleanLines[i]
    if (!activeFence) {
      const cf = line.match(/^[ \t]*(`{3,}|~{3,})/)
      if (cf) {
        activeFence = { char: cf[1][0], len: cf[1].length }
        continue
      }
      if (/^[ \t]*:{3,}[ \t]*(?:\{[^}]*\}|[A-Za-z][A-Za-z0-9_-]*)[ \t]*$/.test(line)) {
        divDepth++
        continue
      }
      if (divDepth > 0 && /^[ \t]*:{3,}[ \t]*$/.test(line)) {
        divDepth--
        continue
      }
      if (divDepth === 0) {
        const hm = line.match(/^(#{1,2})[ \t]+(.+?)[ \t]*$/)
        if (hm) {
          const level = hm[1].length
          const parsed = parseHeadingLine(hm[2])
          headings.push({
            level,
            lineIdx: i,
            sourceLine: i + 1,
            ...parsed,
          })
        }
      }
    } else {
      const cfClose = new RegExp(`^[ \\t]*${activeFence.char}{${activeFence.len},}[ \\t]*$`)
      if (cfClose.test(line)) activeFence = null
    }
  }

  // Match headings against `slides` (`page-info` array)
  const safeSlides = Array.isArray(slides) ? slides : []
  const titleSlide = safeSlides.find(s => s?.sourceKind === 'title-metadata') || null
  const usedSlideIndices = new Set(titleSlide ? [titleSlide.index] : [])

  const matchRenderedSlide = (heading, isLibrary) => {
    const candidates = safeSlides.filter(s => s && !usedSlideIndices.has(s.index))
    if (!candidates.length) return null

    if (heading.explicitId) {
      const exact = candidates.find(s => s.id === heading.explicitId)
      if (exact) {
        usedSlideIndices.add(exact.index)
        return exact
      }
    }
    if (isLibrary) return null

    const byLine = candidates.find(s => s.sourceLine === heading.sourceLine)
    if (byLine) {
      usedSlideIndices.add(byLine.index)
      return byLine
    }

    const slug = slugifyHeading(heading.rawTitle)
    const plainHeading = stripHtmlTags(heading.title).replace(/\s+/g, ' ').trim()
    const bySlugOrTitle = candidates.find(s => {
      if (s.id && s.id === slug) return true
      const plainSlideTitle = stripHtmlTags(s.title).replace(/\s+/g, ' ').trim()
      return plainSlideTitle && plainSlideTitle === plainHeading
    })
    if (bySlugOrTitle) {
      usedSlideIndices.add(bySlugOrTitle.index)
      return bySlugOrTitle
    }
    return null
  }

  const sections = []
  const orphanSlides = []
  const library = []
  const librarySlides = []

  let currentSection = null
  const usedGeneratedIds = new Set()
  const uniqueId = (base) => {
    let candidate = base || 'slide'
    let suffix = 1
    while (usedGeneratedIds.has(candidate)) {
      suffix++
      candidate = `${base}-${suffix}`
    }
    usedGeneratedIds.add(candidate)
    return candidate
  }

  for (let hIdx = 0; hIdx < headings.length; hIdx++) {
    const h = headings[hIdx]
    const nextLineIdx = hIdx + 1 < headings.length ? headings[hIdx + 1].lineIdx : cleanLines.length
    const endLine = Math.max(h.sourceLine, nextLineIdx)

    if (h.level === 1) {
      const secLibrary = isLibraryAttrs(h.classes, h.attrs)
      const secLocked = isLockedAttrs(h.classes, h.attrs)
      const matched = matchRenderedSlide(h, secLibrary)
      const secId = uniqueId(h.explicitId || matched?.id || slugifyHeading(h.rawTitle))
      const bodyNodes = parseBlockTree(cleanLines, h.lineIdx + 1, nextLineIdx)
      const secStruct = extractSlideStructure(bodyNodes)

      currentSection = {
        kind: 'section',
        id: secId,
        explicitId: h.explicitId || null,
        title: h.title,
        rawTitle: h.rawTitle,
        sourceLine: h.sourceLine,
        endLine,
        slideIndex: matched ? matched.index : null,
        slideNumber: matched ? matched.index + 1 : null,
        locked: Boolean(secLocked || matched?.locked),
        library: secLibrary,
        unplaced: h.classes.has('unplaced') || secLibrary,
        epigraphItems: secStruct.items,
        notes: secStruct.notes,
        slides: [],
      }

      if (secLibrary) {
        library.push(currentSection)
      } else {
        sections.push(currentSection)
      }
      continue
    }

    // Level 2 (`## Slide`)
    const ownLibrary = isLibraryAttrs(h.classes, h.attrs)
    const ownLocked = isLockedAttrs(h.classes, h.attrs)
    const inheritedLibrary = Boolean(currentSection?.library)
    const inheritedLocked = Boolean(currentSection?.locked)
    const isLibrary = ownLibrary || inheritedLibrary
    const isLocked = ownLocked || inheritedLocked
    const isUnplaced = h.classes.has('unplaced') || isLibrary

    const matched = matchRenderedSlide(h, isLibrary)
    const slideId = uniqueId(h.explicitId || matched?.id || slugifyHeading(h.rawTitle))
    const bodyNodes = parseBlockTree(cleanLines, h.lineIdx + 1, nextLineIdx)
    const struct = extractSlideStructure(bodyNodes)

    // Update section endLine to encompass its child slides
    if (currentSection) {
      currentSection.endLine = Math.max(currentSection.endLine, endLine)
    }

    const isEmpty =
      struct.items.length === 0 &&
      struct.notes.length === 0 &&
      struct.backing.figureCount === 0 &&
      struct.backing.tableCount === 0

    const computedFrames = matched?.frames ?? Math.max(1, struct.rStackFrameCount || 1)

    const slideNode = {
      kind: 'slide',
      id: slideId,
      explicitId: h.explicitId || null,
      title: h.title,
      rawTitle: h.rawTitle,
      sectionTitle: currentSection?.title || null,
      sectionId: currentSection?.id || null,
      sourceLine: h.sourceLine,
      endLine,
      rawSource: rawLines.slice(h.lineIdx, nextLineIdx).join('\n'),
      slideIndex: matched ? matched.index : null,
      slideNumber: matched ? matched.index + 1 : null,
      frames: computedFrames,
      locked: Boolean(isLocked || matched?.locked),
      library: isLibrary,
      unplaced: isUnplaced,
      empty: isEmpty,
      items: struct.items,
      notes: struct.notes,
      backing: struct.backing,
    }

    if (isLibrary) {
      librarySlides.push(slideNode)
      if (currentSection?.library) {
        currentSection.slides.push(slideNode)
      } else {
        library.push(slideNode)
      }
    } else if (currentSection) {
      currentSection.slides.push(slideNode)
    } else {
      orphanSlides.push(slideNode)
    }
  }

  const activeSlides = [
    ...orphanSlides,
    ...sections.flatMap(sec => sec.slides),
  ]

  return {
    title: deckTitle,
    subtitle: deckSubtitle,
    sourceFile,
    titleSlide: titleSlide
      ? {
          id: titleSlide.id,
          title: deckTitle || stripHtmlTags(titleSlide.title),
          slideIndex: titleSlide.index,
          slideNumber: titleSlide.index + 1,
        }
      : null,
    sections,
    orphanSlides,
    library,
    librarySlides,
    stats: {
      sectionCount: sections.length,
      slideCount: activeSlides.length,
      librarySlideCount: librarySlides.length,
      lockedSlideCount: activeSlides.filter(s => s.locked).length,
      emptySlideCount: activeSlides.filter(s => s.empty).length,
    },
  }
}

/** Format a single outline item at `depth` (`3..5`) into indented markdown lines. */
function formatItemLines(item, depth, { indent = '  ', showIds = false } = {}) {
  const idSuffix = showIds && item.id ? ` {#${item.id}}` : ''
  const lines = []

  if (item.kind === 'r-stack-frame') {
    if (item.frameItems.length === 1 && item.frameItems[0].kind !== 'bullet') {
      const only = item.frameItems[0]
      const innerTag = only.tag ? `${only.tag} ` : ''
      const frameId = showIds && (only.id || item.id) ? ` {#${only.id || item.id}}` : ''
      lines.push(`${indent}- [${item.tag}] ${innerTag}${only.text}${frameId}`)
    } else {
      lines.push(`${indent}- [${item.tag}]${idSuffix}`)
      for (const fi of item.frameItems) {
        lines.push(...formatItemLines(fi, depth, { indent: `${indent}  `, showIds }))
      }
    }
    return lines
  }

  if (item.kind === 'bullet') {
    lines.push(`${indent}- ${item.text}${idSuffix}`)
    if (depth >= 4 && Array.isArray(item.children) && item.children.length) {
      for (const child of item.children) {
        if (child.level === 2 || depth >= 5) {
          lines.push(...formatItemLines(child, depth, { indent: `${indent}  `, showIds }))
        }
      }
    }
    return lines
  }

  if (item.kind === 'table' && depth >= 5 && item.rawTable) {
    lines.push(`${indent}- ${item.tag} ${item.text}${idSuffix}`)
    for (const row of item.rawTable.split('\n')) {
      lines.push(`${indent}  ${row}`)
    }
    return lines
  }

  const tagPrefix = item.tag ? `${item.tag} ` : ''
  lines.push(`${indent}- ${tagPrefix}${item.text}${idSuffix}`)
  return lines
}

function formatSlideHeading(slide, { showIds = false } = {}) {
  const badges = []
  if (showIds && slide.id) badges.push(`#${slide.id}`)
  if (slide.locked) badges.push('.locked')
  if (slide.library) badges.push('.library')
  const attrSuffix = badges.length ? ` {${badges.join(' ')}}` : ''
  const emptySuffix = slide.empty ? ' [empty]' : ''
  const slideRef = slide.slideNumber != null ? ` (Slide ${slide.slideNumber}, L${slide.sourceLine})` : ` (L${slide.sourceLine})`
  return `## ${slide.title}${attrSuffix}${emptySuffix}${slideRef}`
}

function formatSlideMarkdown(slide, depth, { showIds = false, showNotes = false } = {}) {
  const out = [formatSlideHeading(slide, { showIds })]
  if (depth >= 3) {
    for (const item of slide.items) {
      out.push(...formatItemLines(item, depth, { indent: '', showIds }))
    }
  }
  if ((depth >= 5 || showNotes) && slide.notes.length) {
    for (const note of slide.notes) {
      out.push(`  [notes] ${note.text.replace(/\n+/g, ' ')}`)
    }
  }
  return out
}

/**
 * Format a parsed outline as clean multi-resolution storyboarding markdown
 * at `depth` (`1..5`).
 */
export function formatDeckOutlineMarkdown(
  outline,
  { depth = 3, showIds = false, showNotes = false } = {}
) {
  const d = Math.min(5, Math.max(1, Math.trunc(Number(depth) || 3)))
  const blocks = []

  if (outline.orphanSlides?.length && d >= 2) {
    for (const slide of outline.orphanSlides) {
      blocks.push(formatSlideMarkdown(slide, d, { showIds, showNotes }).join('\n'))
    }
  }

  for (const sec of outline.sections || []) {
    const badges = []
    if (showIds && sec.id) badges.push(`#${sec.id}`)
    if (sec.locked) badges.push('.locked')
    const attrSuffix = badges.length ? ` {${badges.join(' ')}}` : ''
    const secHeader = `# ${sec.title}${attrSuffix} (L${sec.sourceLine})`

    if (d === 1) {
      const countLabel = `${sec.slides.length} slide${sec.slides.length === 1 ? '' : 's'}`
      blocks.push(`${secHeader} — ${countLabel}`)
      continue
    }

    const secLines = [secHeader]
    if (d >= 3 && sec.epigraphItems?.length) {
      for (const item of sec.epigraphItems) {
        secLines.push(...formatItemLines(item, d, { indent: '', showIds }))
      }
    }
    for (const slide of sec.slides) {
      secLines.push('')
      secLines.push(...formatSlideMarkdown(slide, d, { showIds, showNotes }))
    }
    blocks.push(secLines.join('\n'))
  }

  if (outline.library?.length) {
    const libLines = [`---`, `Library / Unplaced (${outline.librarySlides?.length || 0} slides):`]
    for (const entry of outline.library) {
      if (entry.kind === 'section') {
        const attrSuffix = showIds && entry.id ? ` {#${entry.id} .library}` : ' {.library}'
        libLines.push(`# ${entry.title}${attrSuffix} (L${entry.sourceLine}) — ${entry.slides.length} slide${entry.slides.length === 1 ? '' : 's'}`)
        if (d >= 2) {
          for (const slide of entry.slides) {
            libLines.push(...formatSlideMarkdown(slide, d, { showIds, showNotes }))
          }
        }
      } else {
        if (d >= 2) {
          libLines.push(...formatSlideMarkdown(entry, d, { showIds, showNotes }))
        } else {
          libLines.push(`## ${entry.title} {.library} (L${entry.sourceLine})`)
        }
      }
    }
    blocks.push(libLines.join('\n'))
  }

  return blocks.join('\n\n').trim() + '\n'
}
