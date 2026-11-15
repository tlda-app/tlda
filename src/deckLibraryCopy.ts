import { Vim } from '@replit/codemirror-vim'
import {
  type DeckOutlineItem,
  type DeckOutlineNoteBlock,
  type DeckOutlineSlideNode,
} from '../shared/deck-outline.mjs'

export type CopyableDeckKind =
  | 'slide'
  | 'bullet'
  | 'figure'
  | 'table'
  | 'display'
  | 'paragraph'
  | 'centered'
  | 'r-stack-frame'
  | 'note'
  | 'discussion'

export interface SlideCopyableBlock {
  id: string
  kind: CopyableDeckKind
  tag: string
  label: string
  text: string
  rawText: string
  sourceLine: number
  endLine: number
}

export interface SlideCopyableNote {
  id: string
  kind: 'note' | 'discussion'
  version: string | null
  source: string | null
  text: string
  rawText: string
  sourceLine: number
  endLine: number
}

function dedentBlock(raw: string): string {
  const lines = String(raw || '').replace(/\r\n?/g, '\n').split('\n')
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
    lines.pop()
  }
  let minIndent = Infinity
  for (const line of lines) {
    if (!line.trim()) continue
    const match = line.match(/^[ \t]*/)
    const indent = match ? match[0].length : 0
    if (indent < minIndent) minIndent = indent
  }
  if (!Number.isFinite(minIndent) || minIndent <= 0) return lines.join('\n')
  return lines.map(line => (line.trim() ? line.slice(minIndent) : '')).join('\n')
}

export function formatProvenanceAttr(
  sourceProject: string | null | undefined,
  targetProject: string | null | undefined,
  revision: string | null | undefined,
): string {
  const cleanSource = String(sourceProject || '').trim()
  const cleanTarget = String(targetProject || '').trim()
  const cleanRev = String(revision || '')
    .replace(/^build-/, '')
    .trim()
    .slice(0, 7)

  if (cleanSource && cleanTarget && cleanSource !== cleanTarget) {
    return cleanRev ? `from=${cleanSource}@${cleanRev}` : `from=${cleanSource}`
  }
  if (cleanRev) {
    return `rev=${cleanRev}`
  }
  return ''
}

function tokenizePandocAttrs(inner: string): string[] {
  const tokens: string[] = []
  const re = /[^\s"'=]+(?:=(?:"[^"]*"|'[^']*'|[^\s"'}]*))?|"[^"]*"|'[^']*'|[^\s"']+/g
  let m: RegExpExecArray | null
  while ((m = re.exec(inner)) !== null) {
    tokens.push(m[0])
  }
  return tokens
}

function updateAttrTokens(
  inner: string,
  opts: { stripLibrary?: boolean; provAttr?: string; ensureId?: string | null },
): string[] {
  const rawTokens = tokenizePandocAttrs(inner)
  const kept: string[] = []
  let hasId = false
  for (const tok of rawTokens) {
    if (opts.stripLibrary) {
      if (
        tok === '.library' ||
        tok === '.unplaced' ||
        /^visibility=(?:"hidden"|'hidden'|hidden)$/i.test(tok) ||
        /^data-visibility=(?:"hidden"|'hidden'|hidden)$/i.test(tok)
      ) {
        continue
      }
    }
    if (opts.provAttr && /^(?:from|rev)=/.test(tok)) {
      continue
    }
    if (tok.startsWith('#')) hasId = true
    kept.push(tok)
  }
  if (!hasId && opts.ensureId) {
    kept.unshift(`#${opts.ensureId}`)
  }
  if (opts.provAttr) {
    kept.push(opts.provAttr)
  }
  return kept
}

/**
 * Format copied `.qmd` slide, block, or note material cleanly:
 * - On whole slides (`kind === 'slide'`): strips `.library` / hidden attributes from the
 *   slide heading and stamps `from=<deck>@<rev>` or `rev=<rev>` inside `{...}` (removing empty `{}`).
 * - On executable `{r}` / `{python}` chunks: inserts `# provenance: ...` after `#|` chunk options.
 * - On fenced divs (`::: {...}`) or standalone images (`![...](...){...}`): stamps provenance inside `{...}`.
 * - On plain bullets, prose paragraphs, or bare display math: NEVER injects HTML comments
 *   and NEVER appends literal `{from=...}` that Pandoc would render visibly into the slide!
 */
export function stampCopiedDeckMaterial(
  rawText: string,
  kind: CopyableDeckKind,
  provAttr: string,
  slideIdHint?: string | null,
): string {
  const dedented = dedentBlock(rawText)
  if (!dedented) return ''
  const lines = dedented.split('\n')

  if (kind === 'slide') {
    const headingIdx = lines.findIndex(line => /^#{1,2}[ \t]+\S/.test(line))
    if (headingIdx >= 0) {
      const m = lines[headingIdx].match(/^(#{1,2}[ \t]+.+?)(?:[ \t]*\{([^{}]*)\})?[ \t]*$/)
      if (m) {
        const prefix = m[1].replace(/[ \t]+$/, '')
        const tokens = updateAttrTokens(m[2] || '', {
          stripLibrary: true,
          provAttr,
          ensureId: slideIdHint || null,
        })
        lines[headingIdx] = tokens.length > 0 ? `${prefix} {${tokens.join(' ')}}` : prefix
      }
    }
    return `${lines.join('\n')}\n`
  }

  if (!provAttr) {
    return lines.length > 1 ? `${lines.join('\n')}\n` : lines[0]
  }

  // 1. Executable code chunk: ```{r...} or ```{python...}
  if (/^`{3,}[ \t]*\{[A-Za-z0-9_+-]+/.test(lines[0])) {
    const alreadyHasProv = lines.some(line => /^[ \t]*#[ \t]*provenance:/i.test(line))
    if (!alreadyHasProv) {
      let insertIdx = 1
      while (insertIdx < lines.length && /^[ \t]*#\|/.test(lines[insertIdx])) {
        insertIdx++
      }
      lines.splice(insertIdx, 0, `# provenance: ${provAttr}`)
    }
    return `${lines.join('\n')}\n`
  }

  // 2. Quarto fenced div: ::: {.foo} or ::: notes
  const divBraceMatch = lines[0].match(/^(:{3,})[ \t]*\{([^{}]*)\}[ \t]*$/)
  if (divBraceMatch && lines.length >= 2 && /^:{3,}[ \t]*$/.test(lines[lines.length - 1])) {
    const tokens = updateAttrTokens(divBraceMatch[2], { provAttr })
    lines[0] = `${divBraceMatch[1]} {${tokens.join(' ')}}`
    return `${lines.join('\n')}\n`
  }
  const divBareMatch = lines[0].match(/^(:{3,})[ \t]+([A-Za-z0-9_-]+)[ \t]*$/)
  if (divBareMatch && lines.length >= 2 && /^:{3,}[ \t]*$/.test(lines[lines.length - 1])) {
    lines[0] = `${divBareMatch[1]} {.${divBareMatch[2]} ${provAttr}}`
    return `${lines.join('\n')}\n`
  }

  // 3. Single standalone Markdown image: ![alt](path){...}
  if (lines.length === 1) {
    const imgMatch = lines[0].match(/^(!\[[^\]]*\]\([^)]+\))(?:[ \t]*\{([^{}]*)\})?[ \t]*$/)
    if (imgMatch) {
      const tokens = updateAttrTokens(imgMatch[2] || '', { provAttr })
      return `${imgMatch[1]}{${tokens.join(' ')}}`
    }
  }

  // 4. Plain bullets, prose paragraphs, bare display math, pipe tables: keep clean source verbatim.
  return lines.length > 1 ? `${lines.join('\n')}\n` : lines[0]
}

/**
 * Write copied material to BOTH the system Clipboard and CodeMirror's Vim
 * unnamed yank register (`""`) so `Cmd-V` AND Vim `p` / `P` both paste it immediately.
 */
export async function copyToClipboardAndVimRegister(text: string): Promise<void> {
  if (!text) return
  const linewise = text.includes('\n')
  const normalized = linewise && !text.endsWith('\n') ? `${text}\n` : text

  try {
    const regController = Vim.getRegisterController?.()
    regController?.pushText?.('', 'yank', normalized, linewise, false)
  } catch {
    // Ignore if Vim register controller is unavailable in current environment.
  }

  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(normalized)
    }
  } catch {
    // Clipboard write may fail in unfocused/headless contexts; Vim register is still populated.
  }
}

function labelForKind(kind: CopyableDeckKind, tag?: string): string {
  if (tag) return `Copy ${tag.replace(/^\[|\]$/g, '')}`
  switch (kind) {
    case 'slide':
      return 'Copy slide'
    case 'figure':
      return 'Copy figure'
    case 'table':
      return 'Copy table'
    case 'display':
      return 'Copy equation'
    case 'bullet':
      return 'Copy bullet'
    case 'centered':
      return 'Copy centered block'
    case 'r-stack-frame':
      return 'Copy stack frame'
    case 'discussion':
      return 'Copy discussion note'
    case 'note':
      return 'Copy note'
    default:
      return 'Copy block'
  }
}

export function extractSlideCopyItems(
  source: string,
  slide: DeckOutlineSlideNode,
): {
  wholeSlideRaw: string
  blocks: SlideCopyableBlock[]
  notes: SlideCopyableNote[]
} {
  const srcLines = String(source || '').replace(/\r\n?/g, '\n').split('\n')

  const blocks: SlideCopyableBlock[] = []
  const seenRanges = new Set<string>()

  const visitOutlineItems = (items: DeckOutlineItem[]) => {
    for (const item of items) {
      const start = Math.max(1, item.sourceLine)
      let end = Math.max(start, item.endLine || start)
      if (end <= start) {
        // Expand fenced divs, code chunks, and display math blocks if needed.
        const firstLine = srcLines[start - 1] || ''
        if (/^[ \t]*`{3,}/.test(firstLine)) {
          for (let ln = start + 1; ln <= slide.endLine; ln++) {
            if (/^[ \t]*`{3,}[ \t]*$/.test(srcLines[ln - 1] || '')) {
              end = ln
              break
            }
          }
        } else if (/^[ \t]*\$\$/.test(firstLine) && !/\$\$.*\$\$/.test(firstLine.trim())) {
          for (let ln = start + 1; ln <= slide.endLine; ln++) {
            if (/\$\$/.test(srcLines[ln - 1] || '')) {
              end = ln
              break
            }
          }
        }
      }
      const key = `${start}:${end}:${item.kind}`
      if (!seenRanges.has(key)) {
        seenRanges.add(key)
        const kind = (item.kind as CopyableDeckKind) || 'paragraph'
        const rawSlice = srcLines.slice(start - 1, Math.min(srcLines.length, end)).join('\n')
        blocks.push({
          id: key,
          kind,
          tag: item.tag || (kind === 'bullet' ? '[bullet]' : `[${kind}]`),
          label: labelForKind(kind, item.tag ?? undefined),
          text: item.text,
          rawText: rawSlice,
          sourceLine: start,
          endLine: end,
        })
      }
      if (item.frameItems?.length) visitOutlineItems(item.frameItems)
      if (item.children?.length) visitOutlineItems(item.children)
    }
  }

  visitOutlineItems(slide.items || [])

  const notes: SlideCopyableNote[] = []
  for (const note of slide.notes || []) {
    const noteBlocks: DeckOutlineNoteBlock[] =
      note.blocks && note.blocks.length > 0
        ? note.blocks
        : [
            {
              kind: 'note',
              version: null,
              source: null,
              id: null,
              text: note.text,
              raw: srcLines.slice(note.sourceLine - 1, note.endLine).join('\n') || note.raw,
              innerRaw: note.raw,
              sourceLine: note.sourceLine,
              endLine: note.endLine,
            },
          ]
    for (const nb of noteBlocks) {
      notes.push({
        id: `note:${nb.sourceLine}:${nb.endLine}`,
        kind: nb.kind,
        version: nb.version,
        source: nb.source,
        text: nb.text,
        rawText: nb.raw || srcLines.slice(nb.sourceLine - 1, nb.endLine).join('\n'),
        sourceLine: nb.sourceLine,
        endLine: nb.endLine,
      })
    }
  }

  const wholeSlideRaw =
    slide.rawSource || srcLines.slice(slide.sourceLine - 1, Math.min(srcLines.length, slide.endLine)).join('\n')

  return { wholeSlideRaw, blocks, notes }
}
