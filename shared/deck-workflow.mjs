import MarkdownIt from 'markdown-it'
import htmlInline from 'markdown-it/lib/rules_inline/html_inline.mjs'
import { parse as parseYaml } from 'yaml'

export const DECK_DEPTH_PREF = 'deck-display-depths'
const WALKTHROUGH = /^[ \t]{0,3}<!--\s*working-spec\b([^]*?)-->/gm
const LEGACY_WALKTHROUGH = /<!--\s*Verbatim working spec, Skip to candy-writer, chat#9801268\b[\s\S]*?-->/g

const mdPlain = new MarkdownIt({ html: true })
const mdInlineComments = new MarkdownIt({ html: true })
mdInlineComments.inline.ruler.at('html_inline', (state, silent) => {
  const start = state.pos
  const matched = htmlInline(state, silent)
  if (matched && !silent && state.src.startsWith('<!--', start)) {
    state.env.ranges.push([state.env.sourceOffset + start, state.env.sourceOffset + state.pos])
  }
  return matched
})

function commentMatches(source, pattern) {
  const raw = [...source.matchAll(pattern)]
  if (!raw.length) return []
  let offset = 0
  const starts = source.split('\n').map(line => { const start = offset; offset += line.length + 1; return start })
  const code = mdPlain.parse(source, {})
    .filter(token => (token.type === 'fence' || token.type === 'code_block') && token.map)
    .map(token => [starts[token.map[0]], starts[token.map[1]] ?? source.length])
  return raw.filter(match => !code.some(([from, to]) => match.index >= from && match.index < to))
}

export function walkthroughComment(text) {
  if (text.includes('-->')) throw new Error('Selected text contains an HTML comment terminator')
  return `<!-- working-spec\n${text}\n-->`
}

export function readWalkthroughs(source) {
  const blocks = []
  const errors = []
  for (const match of commentMatches(String(source), WALKTHROUGH)) {
    // Remove only the carrier's framing newlines. Never trim or paraphrase
    // the selected text; paragraph breaks inside it stay exactly as authored.
    const text = match[1].replace(/^\r?\n/, '').replace(/\r?\n$/, '')
    blocks.push({ text, offset: match.index, end: match.index + match[0].length })
  }
  return { blocks, errors }
}

/** Remove only our carrier, preserving line numbers in the disposable render. */
export function stripWalkthroughs(source) {
  const text = String(source)
  const blank = match => match.replace(/[^\r\n]/g, '')
  const matches = [...commentMatches(text, WALKTHROUGH), ...commentMatches(text, LEGACY_WALKTHROUGH)]
  const stripped = matches.length
    ? matches.sort((a, b) => b.index - a.index).reduce((acc, match) => acc.slice(0, match.index) + blank(match[0]) + acc.slice(match.index + match[0].length), text)
    : text
  if (commentMatches(stripped, /<!--\s*working-spec\b/g).length) throw new Error('Unclosed working-spec comment')
  return stripped
}

export function assertNoWalkthrough(html, payloads = []) {
  if (/<!--\s*working-spec\b|<[a-z][^>]*\bclass=["'][^"']*\bworking-spec\b|Verbatim working spec, Skip to candy-writer, chat#9801268/i.test(html) || payloads.some(text => text && html.includes(text))) {
    throw new Error('Rendered output contains a private slide walkthrough; refusing retention/publication')
  }
}

export function effectiveDepth(choice, id) {
  const depth = choice?.slides?.[id]?.depth ?? choice?.global?.depth
  return depth === 2 || depth === 3 ? depth : 4
}

function stripNonrenderedComments(source) {
  if (!source.includes('<!--')) return source
  let offset = 0
  const starts = source.split('\n').map(line => { const start = offset; offset += line.length + 1; return start })
  const tokens = mdPlain.parse(source, {})
  const ranges = []
  // Parse original inline spans so offsets still address source, including
  // list/quote prefixes. The parser skips escaped markup and code spans.
  for (const token of tokens) {
    if (!token.map) continue
    const start = starts[token.map[0]], end = starts[token.map[1]] ?? source.length
    const raw = source.slice(start, end)
    if (token.type === 'html_block') {
      for (const match of raw.matchAll(/<!--[\s\S]*?-->/g)) ranges.push([start + match.index, start + match.index + match[0].length])
    } else if (token.type === 'inline' && raw.includes('<!--')) {
      mdInlineComments.inline.parse(raw, mdInlineComments, { sourceOffset: start, ranges }, [])
    }
  }
  if (!ranges.length) return source
  return ranges.sort((a, b) => b[0] - a[0]).reduce((text, [start, end]) => text.slice(0, start) + text.slice(end), source)
}

/** Same source, with only list content below the human's line excluded. */
export function sourceAtDepth(source, depth) {
  const clean = stripNonrenderedComments(String(source))
  if (depth === 4) return clean
  const lines = clean.split('\n')
  const tokens = mdPlain.parse(clean, {})
  const descriptionLines = new Set()
  let descriptionDepth = 0
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*:::+\s*\{[^}]*\.figure-description\b/.test(lines[i])) descriptionDepth = 1
    else if (descriptionDepth && /^\s*:::+\s*\{/.test(lines[i])) descriptionDepth++
    if (descriptionDepth) descriptionLines.add(i)
    if (descriptionDepth && /^\s*:::+\s*$/.test(lines[i])) descriptionDepth--
  }
  let lists = 0
  for (const token of tokens) {
    if (token.type === 'bullet_list_open' || token.type === 'ordered_list_open') {
      lists++
      if (token.map && lists > depth - 2) {
        for (let i = token.map[0]; i < token.map[1]; i++) if (!descriptionLines.has(i)) lines[i] = ''
      }
    } else if (token.type === 'bullet_list_close' || token.type === 'ordered_list_close') lists--
  }
  // Blank lines belonging to a hidden list must not look like a visible edit.
  return lines.filter(line => line.trim()).join('\n')
}

function headingsFromClean(clean) {
  const tokens = mdPlain.parse(clean, {})
  return tokens.flatMap((token, index) => token.type === 'heading_open' && /^h[12]$/.test(token.tag) && token.map
    ? [{ ...token, title: (tokens[index + 1]?.content || '').replace(/\s*\{[^}]*\}\s*$/, '') }] : [])
}

function headingForSlide(heading, lines, slide) {
  const explicit = lines[heading.map[0]].match(/\{[^}]*#([^\s}]+)/)?.[1]
  return explicit ? explicit === slide.id : (heading.title === slide.title || slide.sourceLine === heading.map[0] + 1)
}

/** Current source order, independent of which slides an older build contains. */
export function sourceSlideOrder(source, slides) {
  const clean = stripWalkthroughs(source)
  const lines = clean.split('\n')
  const used = new Set()
  return headingsFromClean(clean).map(heading => {
    const explicit = lines[heading.map[0]].match(/\{[^}]*#([^\s}]+)/)?.[1]
    const available = slides.filter(slide => !used.has(slide.id))
    const slide = available.find(slide => slide.title === heading.title)
      || available.find(slide => slide.sourceLine === heading.map[0] + 1)
    const id = explicit || slide?.id || `heading:${heading.title}`
    used.add(id)
    return id
  })
}

export function bindWalkthroughs(source, slides) {
  const blocks = readWalkthroughs(source).blocks
  if (!blocks.length) return []
  const clean = stripWalkthroughs(source)
  const lines = clean.split('\n')
  const headings = headingsFromClean(clean)
  return blocks.map(block => {
    const line = source.slice(0, block.end).split('\n').length
    const heading = headings.find(token => token.map[0] + 1 > line)
    const slide = heading && slides.find(slide => headingForSlide(heading, lines, slide))
    return { ...block, slide: slide?.id }
  })
}

export function slideSources(source, slides) {
  const clean = stripWalkthroughs(source)
  const lines = clean.split('\n')
  const headings = headingsFromClean(clean)
  return Object.fromEntries(slides.map(slide => {
    if (slide.sourceKind === 'title-metadata') return [slide.id, titleMetadataSource(source)]
    const heading = headings.find(token => headingForSlide(token, lines, slide))
    if (!heading) return [slide.id, null]
    const start = heading.map[0]
    const next = headings.find(token => token.map[0] > start)?.map[0] ?? lines.length
    return [slide.id, lines.slice(start, next).join('\n')]
  }))
}

function titleMetadataSource(source) {
  const text = String(source).replace(/^\uFEFF/, '')
  const startsMetadata = /^---[ \t]*\r?\n/.test(text)
  const match = startsMetadata ? text.match(/^---[ \t]*\r?\n([\s\S]*?)^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/m) : null
  if (startsMetadata && !match) return null
  try {
    const metadata = match ? parseYaml(match[1]) : {}
    if (metadata != null && (typeof metadata !== 'object' || Array.isArray(metadata))) return null
    // Any root metadata can feed a title template. External metadata and assets
    // remain covered by the revision-based dependency comparison. Use a fence
    // so depth filtering never hides YAML lists or literal HTML in title values.
    const json = JSON.stringify(metadata || {}, (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)
    return `\`\`\`json\n${json}\n\`\`\``
  } catch {
    return null
  }
}

export function mayWriteDeckDepth(ws, user) {
  return !!user && ws?._tldaHumanId === user && !ws?._tldaAgentId
}
