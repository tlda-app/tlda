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

  // 5. Restore protected math and code tokens. A math span can hold a code
  //    span stashed before it (`$x=`r f()`$`), so restore until none remain.
  for (let round = 0; round <= protectedTokens.length && text.includes('\u0000PROT'); round++) {
    text = text.replace(/\u0000PROT(\d+)\u0000/g, (_m, idx) => protectedTokens[Number(idx)] ?? '')
  }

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
  // Copy unchanged source as spans, rather than allocating one array entry for
  // every UTF-16 code unit on each editor update. Only comments need blanking.
  return joined.replace(/<!--[\s\S]*?-->/g, (comment, index) =>
    inFence(index) ? comment : comment.replace(/[^\n]+/g, line => ' '.repeat(line.length)),
  )
}

/**
 * Split a trailing Pandoc attribute block `{...}` off a heading or bullet's
 * text. `attrInner` is null when the text has none; a `{...}` that is LaTeX
 * (`$...{x}$`) rather than `#id`, `.class` or `key=val` stays in the text.
 */
function splitTrailingAttrs(rawRest) {
  const trimmed = String(rawRest || '').trim()
  const attrMatch = trimmed.match(/^(.*?)\s*\{([^{}]*)\}\s*$/)
  if (attrMatch) {
    const candidateAttrs = attrMatch[2].trim()
    const beforeAttrs = attrMatch[1]
    const dollarCount = (beforeAttrs.match(/(?<!\\)\$/g) || []).length
    if (dollarCount % 2 === 0 && (candidateAttrs === '' || /^[#.]|[A-Za-z_:][A-Za-z0-9_.:-]*\s*=/.test(candidateAttrs))) {
      return { text: beforeAttrs.trim(), attrInner: candidateAttrs }
    }
  }
  return { text: trimmed, attrInner: null }
}

/** Parse trailing `{...}` attributes from a `#` or `##` heading line. */
function parseHeadingLine(rawRest) {
  const split = splitTrailingAttrs(rawRest)
  const titlePart = split.text
  const parsedAttrs = split.attrInner !== null
    ? parsePandocAttrs(split.attrInner)
    : { id: null, classes: new Set(), attrs: {} }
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

/** Extract structured blocks (including `.discussion` version/source tags) inside notes. */
function extractNoteBlocks(children, rawLines) {
  const blocks = []
  const sliceRaw = (fromLine, toLine) =>
    Array.isArray(rawLines) && rawLines.length
      ? rawLines.slice(Math.max(0, fromLine - 1), Math.min(rawLines.length, toLine)).join('\n').trim()
      : ''

  for (const child of children || []) {
    if (child.type === 'div' && child.classes?.has('discussion')) {
      const text = (child.rawLines || [])
        .filter(l => !/^[ \t]*:{3,}/.test(l))
        .map(l => cleanInlineMarkdown(l))
        .filter(Boolean)
        .join('\n')
        .trim()
      const innerRaw = (child.rawLines || []).join('\n').trim()
      if (text || innerRaw) {
        blocks.push({
          kind: 'discussion',
          version: child.attrs?.version || null,
          source: child.attrs?.source || null,
          id: child.id || null,
          text: text || innerRaw,
          raw: sliceRaw(child.sourceLine, child.endLine) || innerRaw,
          innerRaw,
          sourceLine: child.sourceLine,
          endLine: child.endLine,
        })
      }
      continue
    }
    const raw = sliceRaw(child.sourceLine, child.endLine)
    let text = ''
    if (child.type === 'paragraph') {
      text = cleanInlineMarkdown(child.rawText || child.text || '')
    } else if (child.type === 'list') {
      const walkBullets = items =>
        items.flatMap(it => [`- ${it.text}`, ...walkBullets(it.children || []).map(s => `  ${s}`)])
      text = walkBullets(child.items || []).join('\n')
    } else if (child.type === 'display-math') {
      text = `$$${child.tex}$$`
    } else if (raw) {
      text = raw
        .split(/\r?\n/)
        .filter(l => !/^[ \t]*:{3,}/.test(l))
        .map(l => cleanInlineMarkdown(l))
        .filter(Boolean)
        .join('\n')
        .trim()
    }
    if (text || raw) {
      blocks.push({
        kind: 'note',
        version: null,
        source: null,
        id: child.id || null,
        text: text || raw,
        raw: raw || text,
        innerRaw: raw || text,
        sourceLine: child.sourceLine,
        endLine: child.endLine,
      })
    }
  }
  return blocks
}

/** Convert block AST of a slide into `items`, `notes`, and `backing`. */
function extractSlideStructure(blockNodes, rawLines = null) {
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

        // 2. Speaker notes `::: {.notes}` or standalone `::: {.discussion}` block
        if (node.classes.has('notes') || node.classes.has('discussion')) {
          const isDiscussion = node.classes.has('discussion') && !node.classes.has('notes')
          const blocks = isDiscussion
            ? extractNoteBlocks([node], rawLines)
            : extractNoteBlocks(node.children, rawLines)
          const noteText = node.rawLines
            .filter(l => !/^[ \t]*:{3,}/.test(l))
            .map(l => cleanInlineMarkdown(l))
            .filter(Boolean)
            .join('\n')
            .trim()
          if (noteText || blocks.length > 0) {
            notes.push({
              sourceLine: node.sourceLine,
              endLine: node.endLine,
              text: noteText || blocks.map(b => b.text).join('\n'),
              raw: node.rawLines.join('\n').trim(),
              blocks,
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
  // Pandoc's rule, so an unbuilt outline names a repeated heading as the deck
  // will: the first repeat of `base` is `base-1`.
  const uniqueId = (base) => {
    let candidate = base || 'slide'
    let suffix = 0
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
      const secStruct = extractSlideStructure(bodyNodes, rawLines)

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
    const struct = extractSlideStructure(bodyNodes, rawLines)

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
    source: String(source || ''),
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
  { depth = 3, showIds = false, showNotes = false, editable = false } = {}
) {
  if (editable) return formatEditableDeckOutline(outline.source ?? '', { depth })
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

// ===========================================================================
// Editable outline
//
// The editable outline is markdown generated from the deck source at one
// depth. Every line ends in an id token `{#id}` naming the source block the
// line stands for: a section or slide by its slide id, a beat by
// `<slide id>:<n>`, a sub-bullet by `<slide id>:<n>:<m>`. Beat ids are
// positions in the base source, and that is all they need to be: the outline
// is regenerated from the deck whenever it is opened, and a commit is checked
// against the revision it was generated from.
//
// Applying an edited outline rebuilds the deck from the base source by id.
// Each node keeps its own lines (heading, setup chunks, notes, everything
// below the visible depth) with a slot for each visible child, and the edited
// outline decides which child fills each slot, so material travels with its
// line. A line may carry `from=<project>@<revision>` (or `rev=<revision>` for
// this deck's own history) to copy that entry, with its material, out of
// another source.
// ===========================================================================

const clampDepth = depth => Math.min(5, Math.max(1, Math.trunc(Number(depth) || 3)))

const HEADING_LINE_RE = /^(#{1,2})[ \t]+(.+?)[ \t]*$/
const BULLET_LINE_RE = /^([ \t]*)((?:[-*+]|\d+[.)])[ \t]+)(.*)$/
const EMPTY_ATTRS = { id: null, classes: new Set(), attrs: {} }

function splitSourceLines(source) {
  const text = String(source || '')
  const bom = text.startsWith('﻿') ? '﻿' : ''
  const body = bom ? text.slice(1) : text
  return { bom, eol: body.includes('\r\n') ? '\r\n' : '\n', lines: body.split(/\r?\n/) }
}

function lineIndent(line) {
  return String(line || '').match(/^[ \t]*/)[0].replace(/\t/g, '  ').length
}

function shiftIndent(lines, delta) {
  if (!delta) return lines
  return lines.map(line => {
    if (!line.trim()) return line
    if (delta > 0) return ' '.repeat(delta) + line
    let removed = 0
    let i = 0
    while (i < line.length && removed < -delta && (line[i] === ' ' || line[i] === '\t')) {
      removed += line[i] === '\t' ? 2 : 1
      i++
    }
    return line.slice(i)
  })
}

/** A heading line's own title and attributes, not those it inherits. */
function headingOwn(line) {
  const m = String(line || '').match(HEADING_LINE_RE)
  if (!m) return null
  const split = splitTrailingAttrs(m[2])
  const parsed = split.attrInner !== null ? parsePandocAttrs(split.attrInner) : EMPTY_ATTRS
  return {
    hashes: m[1],
    rawTitle: split.text,
    title: cleanInlineMarkdown(split.text),
    attrInner: split.attrInner,
    explicitId: parsed.id,
    library: isLibraryAttrs(parsed.classes, parsed.attrs),
    locked: isLockedAttrs(parsed.classes, parsed.attrs),
  }
}

function itemDisplay(item) {
  if (item.kind === 'bullet') return item.text
  if (item.kind === 'r-stack-frame') return `[${item.tag}] ${item.text}`
  return item.tag ? `${item.tag} ${item.text}` : item.text
}

function lastNonBlank(lines, from, to) {
  let n = to
  while (n > from && !String(lines[n - 1] ?? '').trim()) n--
  return n
}

/**
 * Index a deck source for editing: the document, its sections, slides and
 * beats in source order, each with its 1-based inclusive line range and id.
 */
export function buildDeckEditIndex(source) {
  const { bom, eol, lines } = splitSourceLines(source)
  const outline = parseDeckOutline({ source })
  const total = lines.length
  const bySourceLine = (a, b) => a.sourceLine - b.sourceLine
  const sectionSources = [
    ...outline.sections,
    ...outline.library.filter(entry => entry.kind === 'section'),
  ].sort(bySourceLine)
  const seenSlideLines = new Set()
  const slideSources = [
    ...outline.orphanSlides,
    ...outline.sections.flatMap(sec => sec.slides),
    ...outline.librarySlides,
  ]
    .filter(slide => !seenSlideLines.has(slide.sourceLine) && seenSlideLines.add(slide.sourceLine))
    .sort(bySourceLine)

  const byId = new Map()
  const register = node => {
    if (node.id && !byId.has(node.id)) byId.set(node.id, node)
  }
  const doc = { kind: 'doc', id: null, start: 1, end: total, children: [], parent: null, display: '' }

  const sections = sectionSources.map((sec, i) => {
    const own = headingOwn(lines[sec.sourceLine - 1])
    const node = {
      kind: 'section',
      id: sec.id,
      start: sec.sourceLine,
      end: i + 1 < sectionSources.length ? sectionSources[i + 1].sourceLine - 1 : total,
      own,
      display: own?.title ?? sec.title,
      children: [],
      parent: doc,
    }
    register(node)
    return node
  })

  const buildItems = (items, prefix, parent) => items.map((item, i) => {
    const id = `${prefix}:${i + 1}`
    const node = {
      kind: 'item',
      id,
      itemKind: item.kind,
      level: item.level ?? 1,
      start: item.sourceLine,
      end: item.endLine,
      indent: lineIndent(lines[item.sourceLine - 1]),
      display: itemDisplay(item),
      children: [],
      parent,
    }
    register(node)
    if (item.kind === 'bullet' && item.children?.length) {
      node.children = buildItems(item.children, id, node)
      // A bullet's range covers all its descendants, not only its children.
      node.end = Math.max(node.end, ...node.children.map(child => child.end))
      node.ownEnd = lastNonBlank(lines, node.start, node.children[0].start - 1)
    } else {
      node.ownEnd = node.end
    }
    return node
  })

  for (const slide of slideSources) {
    const parent = [...sections].reverse().find(sec => sec.start < slide.sourceLine) || doc
    const own = headingOwn(lines[slide.sourceLine - 1])
    const node = {
      kind: 'slide',
      id: slide.id,
      start: slide.sourceLine,
      end: slide.endLine,
      own,
      display: own?.title ?? slide.title,
      children: [],
      parent,
    }
    register(node)
    node.children = buildItems(slide.items, slide.id, node)
    // Beats whose ranges overlap or run out of source order (synchronized
    // `.r-stack` frames spread across columns) cannot be cut apart by range.
    node.beatsFixed = node.children.some((child, i) => {
      const prev = node.children[i - 1]
      return child.start < node.start || child.end > node.end || (prev && child.start <= prev.end)
    })
    if (node.beatsFixed) {
      const markFixed = item => { item.inFixed = true; item.children.forEach(markFixed) }
      node.children.forEach(markFixed)
    }
    parent.children.push(node)
  }

  doc.children = [...doc.children, ...sections].sort((a, b) => a.start - b.start)
  return { bom, eol, lines, doc, byId, outline }
}

function slotChildren(node, depth) {
  switch (node.kind) {
    case 'doc': return depth >= 2 ? node.children : node.children.filter(child => child.kind === 'section')
    case 'section': return depth >= 2 ? node.children : []
    case 'slide': return depth >= 3 && !node.beatsFixed ? node.children : []
    case 'item': return depth >= 4 && !node.inFixed && node.itemKind === 'bullet' && (node.level === 1 || depth >= 5) ? node.children : []
    default: return []
  }
}

function shownChildren(node, depth) {
  if (node.kind === 'slide') return depth >= 3 ? node.children : []
  return slotChildren(node, depth)
}

function headingAttrToken(node, extra = '') {
  const parts = [`#${node.id}`]
  if (node.own?.library) parts.push('.library')
  if (node.own?.locked) parts.push('.locked')
  if (extra) parts.push(extra)
  return ` {${parts.join(' ')}}`
}

function provenanceToken(key) {
  if (!key) return ''
  return key.startsWith('@') ? `rev=${key.slice(1)}` : `from=${key}`
}

function emitEditable(node, depth, out, { indent = '', rootExtra = '', library = false } = {}) {
  if (node.kind === 'section' || node.kind === 'slide') {
    if (out.length) out.push('')
    const own = library && !node.own?.library ? { ...node.own, library: true } : node.own
    out.push(`${node.kind === 'section' ? '#' : '##'} ${node.display}${headingAttrToken({ ...node, own }, rootExtra)}`)
  } else if (node.kind === 'item') {
    out.push(`${indent}- ${node.display} {#${node.id}${rootExtra ? ` ${rootExtra}` : ''}}`)
  }
  const childIndent = node.kind === 'item' ? `${indent}  ` : ''
  for (const child of shownChildren(node, depth)) emitEditable(child, depth, out, { indent: childIndent })
}

/**
 * The editable outline of a deck source at `depth` (`1..5`): one line per
 * visible section, slide and beat, each ending in its id.
 */
export function formatEditableDeckOutline(source, { depth = 3 } = {}) {
  const d = clampDepth(depth)
  const index = buildDeckEditIndex(source)
  const out = []
  for (const child of shownChildren(index.doc, d)) emitEditable(child, d, out)
  return out.length ? `${out.join('\n')}\n` : ''
}

/**
 * The editable lines for one entry (section, slide or beat) of `source`,
 * stamped with where it came from, ready to paste into another outline.
 * `from` is `<project>@<revision>`, `<project>`, or `@<revision>` for the
 * same deck's history; `library` marks a section or slide `.library`.
 */
export function formatEditableDeckOutlineEntry(source, id, { depth = 3, from = null, library = false } = {}) {
  const d = clampDepth(depth)
  const index = buildDeckEditIndex(source)
  const node = index.byId.get(id)
  if (!node) return null
  const out = []
  emitEditable(node, d, out, { rootExtra: provenanceToken(from), library })
  return `${out.join('\n')}\n`
}

/**
 * Split the trailing token off an outline line. The outline writes one on
 * every line, so a final `{...}` holding an id, `from=`/`rev=`, `.library` or
 * `.locked` is the token whatever the text before it contains (beat text can
 * carry `$` that is not math).
 */
function splitOutlineToken(rest) {
  const trimmed = String(rest || '').trim()
  const m = trimmed.match(/^(.*?)\s*\{([^{}]*)\}\s*$/)
  if (m && /^\s*#|(?:^|\s)(?:from|rev)=|(?:^|\s)\.(?:library|locked)(?:\s|$)/.test(m[2])) {
    return { text: m[1].trim(), attrInner: m[2].trim() }
  }
  return { text: trimmed, attrInner: null }
}

function provenanceKey(attrs) {
  if (attrs.from) return String(attrs.from)
  if (attrs.rev) return `@${attrs.rev}`
  return null
}

/** The external sources an edited outline copies from, keyed as `externalSources` expects. */
export function deckOutlineExternalRefs(editedOutlineMarkdown) {
  const keys = new Set()
  for (const raw of String(editedOutlineMarkdown || '').split(/\r?\n/)) {
    const h = raw.match(HEADING_LINE_RE)
    const b = h ? null : raw.match(/^[ \t]*[-*+][ \t]+(.*)$/)
    const rest = h ? h[2] : b?.[1]
    if (!rest) continue
    const split = splitOutlineToken(rest)
    if (split.attrInner === null) continue
    const key = provenanceKey(parsePandocAttrs(split.attrInner).attrs)
    if (key) keys.add(key)
  }
  return [...keys].map(key => {
    const at = key.indexOf('@')
    return {
      key,
      project: at === 0 ? null : (at > 0 ? key.slice(0, at) : key),
      revision: at >= 0 ? key.slice(at + 1) : null,
    }
  })
}

function parseEditedDeckOutline(markdown) {
  const root = { kind: 'doc', children: [], lineNo: 0, from: null }
  const warnings = []
  let section = null
  let slide = null
  let stack = []
  String(markdown || '').split(/\r?\n/).forEach((raw, i) => {
    const lineNo = i + 1
    if (!raw.trim()) return
    const h = raw.match(HEADING_LINE_RE)
    if (h) {
      const split = splitOutlineToken(h[2])
      const attrs = split.attrInner !== null ? parsePandocAttrs(split.attrInner) : EMPTY_ATTRS
      const node = {
        kind: h[1].length === 1 ? 'section' : 'slide',
        title: split.text.replace(/\s*\[empty\]\s*$/, '').trim(),
        id: attrs.id,
        library: isLibraryAttrs(attrs.classes, attrs.attrs),
        locked: isLockedAttrs(attrs.classes, attrs.attrs),
        from: provenanceKey(attrs.attrs),
        lineNo,
        children: [],
      }
      if (node.kind === 'section') {
        root.children.push(node)
        section = node
        slide = null
      } else {
        (section || root).children.push(node)
        slide = node
      }
      stack = []
      return
    }
    const b = raw.match(/^([ \t]*)[-*+][ \t]+(.*)$/)
    if (b) {
      if (!slide) {
        warnings.push(`Outline line ${lineNo}: a bullet outside any slide is ignored: ${raw.trim().slice(0, 60)}`)
        return
      }
      const split = splitOutlineToken(b[2])
      const attrs = split.attrInner !== null ? parsePandocAttrs(split.attrInner) : EMPTY_ATTRS
      const indent = lineIndent(b[1])
      while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop()
      const node = {
        kind: 'item',
        display: split.text,
        id: attrs.id,
        from: provenanceKey(attrs.attrs),
        lineNo,
        children: [],
      }
      ;(stack.length ? stack[stack.length - 1].node : slide).children.push(node)
      stack.push({ indent, node })
      return
    }
    warnings.push(`Outline line ${lineNo} is neither a heading nor a bullet and is ignored: ${raw.trim().slice(0, 60)}`)
  })
  return { root, warnings }
}

function setAttrClass(inner, cls, on) {
  let s = inner ?? ''
  const tokenRe = new RegExp(`(^|\\s)\\.${cls}(?=\\s|$)`, 'g')
  if (on) {
    if (!tokenRe.test(s)) s = `${s} .${cls}`
  } else {
    s = s.replace(tokenRe, '$1')
    if (cls === 'library') {
      s = s
        .replace(/(^|\s)\.unplaced(?=\s|$)/g, '$1')
        .replace(/(^|\s)(?:data-)?visibility\s*=\s*(?:"hidden"|'hidden'|hidden)(?=\s|$)/g, '$1')
    }
    if (cls === 'locked') {
      s = s.replace(/(^|\s)(?:data-)?locked\s*=\s*(?:"true"|'true'|true)(?=\s|$)/g, '$1')
    }
  }
  return s.replace(/\s{2,}/g, ' ').trim()
}

function rewriteHeadingLine(line, own, edited, nodeId) {
  const titleChanged = edited.title !== own.title
  const libraryChanged = edited.library !== own.library
  const lockChanged = edited.locked !== own.locked
  if (!titleChanged && !libraryChanged && !lockChanged) return line
  let inner = own.attrInner ?? ''
  if (libraryChanged) inner = setAttrClass(inner, 'library', edited.library)
  if (lockChanged) inner = setAttrClass(inner, 'locked', edited.locked)
  // A retitled heading keeps the id it had, so links, hovers and pins to it hold.
  if (titleChanged && !own.explicitId && nodeId) inner = `#${nodeId} ${inner}`.trim()
  const title = titleChanged ? edited.title : own.rawTitle
  return `${own.hashes} ${title}${inner ? ` {${inner}}` : ''}`
}

function rewriteBulletLine(firstLine, newText) {
  const m = firstLine.match(BULLET_LINE_RE)
  if (!m) return firstLine
  const split = splitTrailingAttrs(m[3])
  const keepsSuffix = split.attrInner !== null && !/\]$/.test(split.text)
  return `${m[1]}${m[2]}${newText}${keepsSuffix ? ` {${split.attrInner}}` : ''}`
}

const ID_DEFINITION_RES = [
  /\{[^{}\n]*?#([A-Za-z][\w:-]*)/g,
  /^[ \t]*#\|[ \t]*label:[ \t]*["']?([A-Za-z][\w:-]*)/gm,
]

function definedIds(lines) {
  const ids = new Set()
  const text = lines.join('\n')
  for (const re of ID_DEFINITION_RES) {
    re.lastIndex = 0
    let m
    while ((m = re.exec(text)) !== null) ids.add(m[1])
  }
  return ids
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function renameIds(lines, renames) {
  if (!renames.size) return lines
  return lines.map(line => {
    let next = line
    for (const [from, to] of renames) {
      const f = escapeRe(from)
      next = next
        .replace(new RegExp(`(\\{[^{}]*?#)${f}(?=[\\s}.])`, 'g'), `$1${to}`)
        .replace(new RegExp(`^([ \\t]*#\\|[ \\t]*label:[ \\t]*["']?)${f}(?![\\w:-])`), `$1${to}`)
        .replace(new RegExp(`(^|[^\\w@])@${f}(?![\\w:-])`, 'g'), `$1@${to}`)
    }
    return next
  })
}

function isListLine(line) {
  return /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/.test(line) || /^[ \t]{2,}\S/.test(line)
}

/** Indices of a longest strictly increasing run of the non-negative values. */
function longestIncreasingRun(values) {
  const tails = []
  const prev = new Array(values.length).fill(-1)
  values.forEach((v, i) => {
    if (v < 0) return
    let lo = 0
    let hi = tails.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (values[tails[mid]] < v) lo = mid + 1
      else hi = mid
    }
    if (lo > 0) prev[i] = tails[lo - 1]
    tails[lo] = i
  })
  const out = new Set()
  for (let k = tails.length ? tails[tails.length - 1] : -1; k >= 0; k = prev[k]) out.add(k)
  return out
}

function trimTrailingBlank(lines) {
  let n = lines.length
  while (n > 0 && !lines[n - 1].trim()) n--
  return lines.slice(0, n)
}

/**
 * Compute the deck source an edited outline describes, without writing it.
 *
 * Returns `{ ok, nextSource, errors, warnings, lockViolations, summary }`.
 * `ok` is false when the outline cannot be applied (unknown or duplicated
 * ids, frames that cannot be cut apart, a missing external source) or when it
 * changes a `.locked` region and `allowLockedEdit` is not set.
 */
export function previewDeckOutlineEdits({
  baseSource = '',
  editedOutlineMarkdown = '',
  depth = 3,
  externalSources = {},
  allowLockedEdit = false,
  keepRemovedAsLibrary = false,
} = {}) {
  const d = clampDepth(depth)
  const base = buildDeckEditIndex(baseSource)
  const { root, warnings } = parseEditedDeckOutline(editedOutlineMarkdown)
  const errors = []
  const lockViolations = []
  const summary = {
    moved: [],
    reordered: [],
    renamed: [],
    textEdits: [],
    added: [],
    imported: [],
    removed: [],
    libraryChanged: [],
    lockChanged: [],
    empty: [],
    unchanged: false,
  }

  const baseCtx = { key: null, index: base, used: new Map() }
  const contexts = new Map([[null, baseCtx]])
  const ctxFor = key => {
    if (key === null || key === undefined) return baseCtx
    if (!contexts.has(key)) {
      const src = externalSources?.[key]
      if (typeof src !== 'string') {
        errors.push(`The outline copies from ${provenanceToken(key)}, but that source was not provided.`)
        contexts.set(key, null)
      } else {
        contexts.set(key, { key, index: buildDeckEditIndex(src), used: new Map() })
      }
    }
    return contexts.get(key)
  }

  // Pass 1: resolve every outline line to the source block it names.
  const resolve = (nn, parentCtx, parentBase) => {
    const ctx = nn.from ? ctxFor(nn.from) : parentCtx
    nn.ctx = ctx
    nn.importRoot = Boolean(ctx && ctx !== parentCtx)
    nn.base = null
    if (ctx && nn.id) {
      const found = ctx.index.byId.get(nn.id)
      if (!found) {
        if (ctx !== baseCtx || nn.id.includes(':')) {
          warnings.push(`Outline line ${nn.lineNo}: #${nn.id} is not in ${ctx === baseCtx ? 'this deck' : provenanceToken(ctx.key)}; the line is added as new.`)
        }
      } else if (found.kind !== nn.kind) {
        errors.push(`Outline line ${nn.lineNo}: #${nn.id} is a ${found.kind} in the deck, but this line is a ${nn.kind === 'item' ? 'beat' : nn.kind}.`)
      } else if (ctx.used.has(found)) {
        errors.push(`Outline line ${nn.lineNo}: #${nn.id} appears more than once (also on line ${ctx.used.get(found)}).`)
      } else {
        ctx.used.set(found, nn.lineNo)
        nn.base = found
      }
    }
    const b = nn.base
    if (b && ctx === baseCtx && b.parent && nn.kind !== 'doc') {
      const newParent = parentBase && parentBase.ctxKey === null ? parentBase.node : null
      if (newParent !== b.parent) {
        summary.moved.push({
          id: b.id,
          title: b.display,
          from: b.parent.display || '(top)',
          to: newParent ? (newParent.display || '(top)') : '(new entry)',
        })
      }
    }
    if (b && b.kind === 'slide' && b.beatsFixed && d >= 3) {
      const same = nn.children.length === b.children.length && nn.children.every((child, i) =>
        child.id === b.children[i].id && !child.from && !child.children.length && child.display.trim() === b.children[i].display)
      if (!same) {
        errors.push(`Slide “${b.display}” (outline line ${nn.lineNo}): its beats are synchronized .r-stack frames and cannot be rearranged or edited from the outline.`)
      }
      for (const child of b.children) ctx.used.set(child, nn.lineNo)
      return
    }
    for (const child of nn.children) resolve(child, ctx, b ? { node: b, ctxKey: ctx?.key ?? null } : null)
    if (b && ctx === baseCtx) {
      const kept = nn.children.filter(child => child.base && child.ctx === baseCtx && child.base.parent === b).map(child => child.base)
      const original = b.children.filter(child => kept.includes(child))
      if (kept.some((child, i) => child !== original[i])) summary.reordered.push({ id: b.id, title: b.display || '(top)' })
    }
  }
  root.ctx = baseCtx
  root.base = base.doc
  root.importRoot = false
  for (const child of root.children) resolve(child, baseCtx, { node: base.doc, ctxKey: null })
  if (root.children.length) {
    const kept = root.children.filter(child => child.base && child.ctx === baseCtx && child.base.parent === base.doc).map(child => child.base)
    const original = base.doc.children.filter(child => kept.includes(child))
    if (kept.some((child, i) => child !== original[i])) summary.reordered.push({ id: null, title: '(top)' })
  }

  // Entries of the base outline that the edited outline no longer names.
  const removed = []
  const walkRemoved = node => {
    for (const child of shownChildren(node, d)) {
      if (!baseCtx.used.has(child)) removed.push(child)
      else walkRemoved(child)
    }
  }
  walkRemoved(base.doc)
  for (const node of removed) {
    summary.removed.push({ id: node.id, kind: node.kind, title: node.display, keptInLibrary: keepRemovedAsLibrary && node.kind !== 'item' })
  }
  const keptRemoved = keepRemovedAsLibrary ? removed.filter(node => node.kind !== 'item') : []

  // Ids an imported block may not reuse: everything still defined in this deck.
  const takenIds = new Set()
  {
    const dropped = removed.filter(node => !keptRemoved.includes(node))
    const kept = base.lines.filter((_line, i) => !dropped.some(node => i + 1 >= node.start && i + 1 <= node.end))
    for (const id of definedIds(kept)) takenIds.add(id)
    const addNodeIds = node => {
      if (!dropped.includes(node)) {
        if (node.kind === 'section' || node.kind === 'slide') takenIds.add(node.id)
        for (const child of node.children) if (child.kind !== 'item') addNodeIds(child)
      }
    }
    for (const child of base.doc.children) addNodeIds(child)
  }
  const uniqueTaken = id => {
    let n = 2
    let candidate = `${id}-${n}`
    while (takenIds.has(candidate)) candidate = `${id}-${++n}`
    takenIds.add(candidate)
    return candidate
  }

  // Pass 2: render.
  const render = (nn, targetIndent) => {
    const ctx = nn.ctx
    const b = nn.base
    if (!ctx || !b) return renderNew(nn, targetIndent)
    const src = ctx.index.lines
    const out = []
    let lastOrig = null
    let pendingSeparator = false
    const separateIfPending = firstLine => {
      if (pendingSeparator && String(firstLine ?? '').trim() && out.length && out[out.length - 1].trim()) out.push('')
      pendingSeparator = false
    }
    const pushRange = (from, to) => {
      if (to < from) return
      separateIfPending(src[from - 1])
      for (let n = from; n <= to; n++) out.push(src[n - 1])
      lastOrig = { ctx, line: to }
    }
    const appendBlock = block => {
      separateIfPending(block.lines[0])
      if (block.startsWithHeading && out.length && out[out.length - 1].trim()) {
        const adjacent = lastOrig && block.origStart && lastOrig.ctx === block.ctx && block.origStart === lastOrig.line + 1
        if (!adjacent) out.push('')
      }
      out.push(...block.lines)
      lastOrig = block.origEnd ? { ctx: block.ctx, line: block.origEnd } : null
    }

    const slots = slotChildren(b, d)
    const kids = b.kind === 'slide' && b.beatsFixed && d >= 3 ? [] : nn.children
    const segments = []
    let cursor = b.start
    for (const slot of slots) {
      segments.push({ from: cursor, to: slot.start - 1 })
      segments.push({ slot })
      cursor = slot.end + 1
    }
    segments.push({ from: cursor, to: b.end })

    // This node's own line(s): heading or bullet text.
    let ownReplacement = null
    if (b.kind === 'section' || b.kind === 'slide') {
      if (b.own) {
        const line = rewriteHeadingLine(src[b.start - 1], b.own, nn, b.id)
        if (line !== src[b.start - 1]) {
          ownReplacement = { from: b.start, to: b.start, lines: [line] }
          if (nn.title !== b.own.title) summary.renamed.push({ id: b.id, from: b.own.title, to: nn.title })
          if (nn.library !== b.own.library) summary.libraryChanged.push({ id: b.id, title: nn.title, library: nn.library })
          if (nn.locked !== b.own.locked) summary.lockChanged.push({ id: b.id, title: nn.title, locked: nn.locked })
        }
      }
    } else if (b.kind === 'item') {
      const text = nn.display.trim()
      if (text !== b.display) {
        if (b.itemKind === 'bullet') {
          ownReplacement = { from: b.start, to: b.ownEnd, lines: [rewriteBulletLine(src[b.start - 1], text)] }
          summary.textEdits.push({ id: b.id, from: b.display, to: text })
        } else {
          warnings.push(`Outline line ${nn.lineNo}: the text of a ${b.display.match(/^\[[^\]]+\]/)?.[0] || 'non-bullet'} beat comes from its block and is not editable from the outline; it is left as it was.`)
        }
      }
    }
    const pushGlue = (from, to) => {
      if (ownReplacement && from <= ownReplacement.from && ownReplacement.from <= to) {
        pushRange(from, ownReplacement.from - 1)
        out.push(...ownReplacement.lines)
        lastOrig = null
        pushRange(ownReplacement.to + 1, to)
      } else {
        pushRange(from, to)
      }
    }

    const defaultIndent = () => {
      if (b.kind !== 'item') return 0
      const m = src[b.start - 1].match(BULLET_LINE_RE)
      return b.indent + (m ? m[2].length : 2)
    }
    const isBulletBlock = kid => kid.kind === 'item' && (!kid.base || kid.base.itemKind === 'bullet')
    // A block that did not sit here before is set off from different kinds of
    // content around it: a bullet from a code chunk, a chunk from a paragraph.
    const insertBlock = (block, isBullet) => {
      const last = out[out.length - 1]
      if (out.length && last.trim() && (block.startsWithHeading || isListLine(last) !== isBullet)) out.push('')
      out.push(...block.lines)
      lastOrig = block.origEnd ? { ctx: block.ctx, line: block.origEnd } : null
      pendingSeparator = !isBullet && !block.startsWithHeading
    }

    if (!slots.length) {
      const seg = segments[0]
      if (kids.length) {
        let insertAfter
        if (b.kind === 'slide') insertAfter = b.children.length ? b.children[b.children.length - 1].end : b.start
        else if (b.kind === 'item') insertAfter = b.end
        else insertAfter = lastNonBlank(src, seg.from, seg.to)
        pushGlue(seg.from, insertAfter)
        for (const kid of kids) insertBlock(render(kid, defaultIndent()), isBulletBlock(kid))
        pushGlue(insertAfter + 1, seg.to)
      } else {
        pushGlue(seg.from, seg.to)
      }
    } else {
      // Children still in their original order keep their own slots; a child
      // moved or added here goes right after the kept child it follows.
      const slotPos = new Map(slots.map((slot, i) => [slot, i]))
      const positions = kids.map(kid => (kid.ctx === ctx && kid.base && slotPos.has(kid.base) ? slotPos.get(kid.base) : -1))
      const anchored = longestIncreasingRun(positions)
      const anchorAtSlot = new Map()
      const leading = []
      const following = new Map()
      let lastAnchor = null
      kids.forEach((_kid, i) => {
        if (anchored.has(i)) {
          anchorAtSlot.set(positions[i], i)
          following.set(i, [])
          lastAnchor = i
        } else if (lastAnchor === null) {
          leading.push(i)
        } else {
          following.get(lastAnchor).push(i)
        }
      })
      const firstAnchorSlot = anchorAtSlot.size ? Math.min(...anchorAtSlot.keys()) : 0
      let slotIdx = 0
      for (const seg of segments) {
        if (!seg.slot) {
          pushGlue(seg.from, seg.to)
          continue
        }
        const j = slotIdx++
        const indent = seg.slot.indent ?? null
        if (j === firstAnchorSlot) {
          for (const i of leading) insertBlock(render(kids[i], indent), isBulletBlock(kids[i]))
        }
        const anchorKid = anchorAtSlot.get(j)
        if (anchorKid !== undefined) {
          appendBlock(render(kids[anchorKid], indent))
          for (const i of following.get(anchorKid)) insertBlock(render(kids[i], indent), isBulletBlock(kids[i]))
        }
      }
    }

    let lines = out
    if (b.kind === 'item' && b.itemKind === 'bullet' && targetIndent !== null && targetIndent !== undefined) {
      lines = shiftIndent(lines, targetIndent - b.indent)
    }
    if (nn.importRoot) lines = finishImport(nn, b, ctx, lines)
    return {
      lines,
      ctx,
      origStart: nn.importRoot ? null : b.start,
      origEnd: nn.importRoot ? null : (lastOrig && lastOrig.ctx === ctx ? lastOrig.line : null),
      startsWithHeading: b.kind === 'section' || b.kind === 'slide',
    }
  }

  const finishImport = (nn, b, ctx, lines) => {
    const blockIds = definedIds(lines)
    if (b.kind === 'section' || b.kind === 'slide') blockIds.add(b.id)
    const renames = new Map()
    for (const id of blockIds) {
      if (takenIds.has(id)) renames.set(id, uniqueTaken(id))
      else takenIds.add(id)
    }
    let next = renameIds(lines, renames)
    if ((b.kind === 'section' || b.kind === 'slide') && renames.has(b.id) && b.own && !b.own.explicitId) {
      const own = headingOwn(next[0])
      if (own) next = [`${own.hashes} ${own.rawTitle} {${`#${renames.get(b.id)} ${own.attrInner ?? ''}`.trim()}}`, ...next.slice(1)]
    }
    summary.imported.push({
      id: b.id,
      newId: renames.get(b.id) || b.id,
      kind: b.kind,
      title: b.display,
      from: provenanceToken(ctx.key),
      renamedIds: Object.fromEntries(renames),
    })
    return next
  }

  const renderNew = (nn, targetIndent) => {
    const out = []
    const keepId = nn.id && /^[A-Za-z][\w-]*$/.test(nn.id) && !takenIds.has(nn.id) ? nn.id : null
    if (keepId) takenIds.add(keepId)
    if (nn.kind === 'section' || nn.kind === 'slide') {
      const attrs = [keepId ? `#${keepId}` : null, nn.library ? '.library' : null, nn.locked ? '.locked' : null].filter(Boolean)
      out.push(`${nn.kind === 'section' ? '#' : '##'} ${nn.title}${attrs.length ? ` {${attrs.join(' ')}}` : ''}`, '')
    } else {
      out.push(`${' '.repeat(targetIndent ?? 0)}- ${nn.display.trim()}`)
    }
    summary.added.push({ kind: nn.kind, title: nn.kind === 'item' ? nn.display.trim() : nn.title, line: nn.lineNo })
    const childIndent = nn.kind === 'item' ? (targetIndent ?? 0) + 2 : 0
    for (const child of nn.children) {
      const block = render(child, childIndent)
      if (block.startsWithHeading && out.length && out[out.length - 1].trim()) out.push('')
      out.push(...block.lines)
    }
    return { lines: out, ctx: null, origStart: null, origEnd: null, startsWithHeading: nn.kind !== 'item' }
  }

  let docLines = errors.length ? [] : render(root, null).lines

  if (!errors.length && keptRemoved.length) {
    const slides = keptRemoved.filter(node => node.kind === 'slide')
    const sections = keptRemoved.filter(node => node.kind === 'section')
    const lastTop = root.children[root.children.length - 1]
    const endsInLibrary = lastTop?.kind === 'section' && lastTop.library
    const tail = []
    if (slides.length && !endsInLibrary) tail.push('# Library {.library}', '')
    for (const node of slides) {
      if (tail.length && tail[tail.length - 1].trim()) tail.push('')
      tail.push(...base.lines.slice(node.start - 1, node.end))
    }
    for (const node of sections) {
      if (tail.length && tail[tail.length - 1].trim()) tail.push('')
      const own = node.own
      const heading = own
        ? `${own.hashes} ${own.rawTitle} {${setAttrClass(own.attrInner, 'library', true)}}`
        : base.lines[node.start - 1]
      tail.push(heading, ...base.lines.slice(node.start, node.end))
    }
    while (docLines.length && !docLines[docLines.length - 1].trim()) docLines.pop()
    docLines = [...docLines, '', ...tail]
  }

  let nextSource = null
  if (!errors.length) {
    const baseEndsWithNewline = base.lines.length > 1 && base.lines[base.lines.length - 1] === ''
    if (baseEndsWithNewline && docLines[docLines.length - 1] !== '') docLines.push('')
    nextSource = base.bom + docLines.join(base.eol)
    summary.unchanged = nextSource === String(baseSource || '')
    const after = buildDeckEditIndex(nextSource)
    const allSlides = [...after.outline.orphanSlides, ...after.outline.sections.flatMap(sec => sec.slides), ...after.outline.librarySlides]
    for (const slide of allSlides) {
      if (slide.empty) summary.empty.push({ id: slide.id, title: slide.title, library: slide.library })
    }

    // `.locked` regions: a move is allowed, any change inside is not. Each
    // locked block must come out byte for byte, wherever it now sits.
    const lockRoots = []
    const findLockRoots = node => {
      for (const child of node.children) {
        if (child.kind === 'item') continue
        if (child.own?.locked) lockRoots.push(child)
        else findLockRoots(child)
      }
    }
    findLockRoots(base.doc)
    for (const node of lockRoots) {
      const what = node.kind === 'section' ? 'section' : 'slide'
      const now = after.byId.get(node.id)
      if (!now || now.kind !== node.kind) {
        lockViolations.push({ id: node.id, title: node.display, kind: node.kind, reason: `the locked ${what} was removed from the outline` })
        continue
      }
      const before = trimTrailingBlank(base.lines.slice(node.start - 1, node.end))
      const nowLines = trimTrailingBlank(after.lines.slice(now.start - 1, now.end))
      if (before.length !== nowLines.length || before.some((line, i) => line !== nowLines[i])) {
        lockViolations.push({
          id: node.id,
          title: node.display,
          kind: node.kind,
          reason: node.kind === 'section'
            ? 'something inside the locked section changed (a slide added, removed, reordered or edited)'
            : 'the locked slide’s contents changed',
        })
      }
    }
  }

  const lockBlocks = lockViolations.length > 0 && !allowLockedEdit
  return {
    ok: errors.length === 0 && !lockBlocks,
    nextSource,
    depth: d,
    errors,
    warnings,
    lockViolations,
    lockOverridden: lockViolations.length > 0 && allowLockedEdit,
    summary,
  }
}

/** Apply an edited outline; throws when `previewDeckOutlineEdits` would refuse it. */
export function applyDeckOutlineEdits(options = {}) {
  const result = previewDeckOutlineEdits(options)
  if (!result.ok) {
    const reasons = [
      ...result.errors,
      ...(options.allowLockedEdit ? [] : result.lockViolations.map(v => `Locked ${v.kind} “${v.title}”: ${v.reason}.`)),
    ]
    const error = new Error(`The outline was not applied:\n${reasons.join('\n')}`)
    error.result = result
    throw error
  }
  return result
}

/**
 * Place or unplace one section or slide (toggle its `.library` status),
 * through the same id-keyed reconstruction an outline commit uses. A slide
 * that is unplaced only because its section is `.library` is placed by moving
 * it to the end of the last placed section.
 */
export function setDeckEntryLibrary(source, id, library, options = {}) {
  const index = buildDeckEditIndex(source)
  const node = index.byId.get(id)
  if (!node || (node.kind !== 'section' && node.kind !== 'slide')) {
    return { ok: false, nextSource: null, errors: [`#${id} is not a section or slide of this deck.`], warnings: [], lockViolations: [], summary: null }
  }
  const lines = formatEditableDeckOutline(source, { depth: 2 }).split('\n')
  const lineOf = lines.findIndex(line => {
    const h = line.match(HEADING_LINE_RE)
    if (!h) return false
    const split = splitOutlineToken(h[2])
    return split.attrInner !== null && parsePandocAttrs(split.attrInner).id === id
  })
  if (lineOf < 0) {
    return { ok: false, nextSource: null, errors: [`#${id} is not in the outline.`], warnings: [], lockViolations: [], summary: null }
  }
  const h = lines[lineOf].match(HEADING_LINE_RE)
  const split = splitOutlineToken(h[2])
  const inheritsLibrary = node.kind === 'slide' && node.parent?.kind === 'section' && node.parent.own?.library
  let edited = lines
  if (!library && inheritsLibrary) {
    const target = [...index.doc.children].reverse().find(child => child.kind === 'section' && !child.own?.library)
    if (!target) {
      return { ok: false, nextSource: null, errors: ['This deck has no placed section to move the slide into.'], warnings: [], lockViolations: [], summary: null }
    }
    const moved = `${h[1]} ${split.text} {${setAttrClass(split.attrInner, 'library', false)}}`
    edited = lines.filter((_line, i) => i !== lineOf)
    let insertAt = edited.findIndex(line => {
      const th = line.match(HEADING_LINE_RE)
      if (!th) return false
      const ts = splitOutlineToken(th[2])
      return th[1] === '#' && ts.attrInner !== null && parsePandocAttrs(ts.attrInner).id === target.id
    })
    insertAt++
    while (insertAt < edited.length && !/^#[ \t]/.test(edited[insertAt])) insertAt++
    edited = [...edited.slice(0, insertAt), moved, ...edited.slice(insertAt)]
  } else {
    edited = [...lines]
    edited[lineOf] = `${h[1]} ${split.text} {${setAttrClass(split.attrInner, 'library', library)}}`
  }
  return previewDeckOutlineEdits({ ...options, baseSource: source, editedOutlineMarkdown: edited.join('\n'), depth: 2 })
}

/**
 * Commit a deck source through the revision-checked source-room endpoint
 * (`POST /api/projects/:name/source-room/files`). A deck that changed after
 * `expectedRevision` comes back `{ ok: false, stale: true }` and nothing is
 * written.
 */
export async function commitDeckOutlineSource({
  fetchImpl = globalThis.fetch,
  url,
  file,
  expectedRevision,
  nextSource,
  editedBy,
  approvalId,
}) {
  if (!/^[0-9a-f]{40}$/i.test(String(expectedRevision || ''))) {
    return {
      ok: false,
      stale: false,
      error: `The revision this outline was opened from is not known (${expectedRevision || 'none'}), so the deck cannot be committed against it. Nothing was written.`,
    }
  }
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      files: [{ path: file, content: nextSource }],
      expectedRevision,
      ...(editedBy ? { editedBy } : {}),
      ...(approvalId != null ? { approval_id: approvalId } : {}),
    }),
  })
  const payload = await res.json().catch(() => ({}))
  if (res.status === 409 && payload?.status === 'stale-base') {
    return {
      ok: false,
      stale: true,
      expectedRevision,
      currentRevision: payload.sourceRevision ?? null,
      error: payload.error || 'stale base',
    }
  }
  if (!res.ok || payload?.ok === false) {
    return { ok: false, stale: false, status: res.status, error: payload?.error || `HTTP ${res.status}` }
  }
  return { ok: true, stale: false, status: payload?.status || null, revision: payload?.revision || null }
}
