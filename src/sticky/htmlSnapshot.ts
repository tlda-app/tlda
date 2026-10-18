/**
 * A piece of a rendered document, copied out whole: the markup with every
 * stylesheet and image it uses carried inside, as a document for an
 * `html-snapshot` shape (src/shapes/HtmlSnapshotShape.tsx).
 *
 * Carried rather than linked, because the copy has to render for whoever it
 * reaches. A student a marked sticky is sent to may not be allowed to load the
 * solutions chapter's files at all, and a chapter rebuilt next week renames
 * them. So:
 *
 * - an SVG figure becomes inline `<svg>` markup — sharp at any zoom — with its
 *   ids prefixed, because plot SVGs reuse ids like `clip1` and `glyph0-1`, and
 *   two figures in one copy would otherwise draw each other's clip paths;
 * - any other image becomes a data URI;
 * - each stylesheet is fetched and carried as text, with its fonts and images
 *   carried by the shared resource helper as well.
 *
 * What cannot be fetched stays as the absolute link it was, and is reported.
 */
import { appendToken } from '../authToken'
import { answerDocumentSrcdoc, answerStyleSources } from '../classroom/answerDocument'
import { expandCallouts } from '../classroom/solutionMarking'
import { snapshotResources } from '../../shared/html-snapshot-resources.mjs'
import { isPrivateTransportUrl, privateCredentials } from '../classroom/privateTransport'

export interface HtmlSnapshot {
  /** A complete document, for an iframe's srcdoc. */
  html: string
  /** The size it lays out at, in its own CSS pixels. */
  cssW: number
  cssH: number
  /** What could not be carried, and stays linked: `<url>: <reason>`. */
  linked: string[]
}

/** Carry backend credentials only to the configured private resource origin. */
async function readBlob(url: string): Promise<Blob> {
  const privateResource = isPrivateTransportUrl(url)
  const response = await fetch(privateResource ? appendToken(url) : url, { credentials: privateResource ? privateCredentials(url) : 'omit' })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.blob()
}

/** `url(...)` in a stylesheet, made absolute against where the sheet lives. */
export function absoluteCssUrls(css: string, sheetUrl: string): string {
  return snapshotResources(window, readBlob).absoluteCssUrls(css, sheetUrl)
}

/**
 * An SVG document's ids, prefixed, with every reference to them rewritten:
 * `href="#id"`, `url(#id)` in attributes and inline styles, and `#id` in its
 * own `<style>` rules.
 */
export function prefixSvgIds(svg: Element, prefix: string): void {
  snapshotResources(window, readBlob).prefixSvgIds(svg, prefix)
}

/** Resolve saved stylesheet references for an export copy, without laying it out. */
export async function prepareRecordedSnapshotStyles(html: string): Promise<string> {
  const parsed = new DOMParser().parseFromString(html, 'text/html')
  const base = parsed.querySelector('base')?.href || window.location.href
  const tools = snapshotResources(window, readBlob)
  let changed = false
  for (const node of parsed.querySelectorAll('style,link[rel~="stylesheet"]')) {
    const isStyle = node.localName.toLowerCase() === 'style'
    if (!isStyle && /^data:/i.test(node.getAttribute('href') || '')) continue
    const css = node.textContent || ''
    // Leave already embedded stylesheet text byte-for-byte intact.
    if (isStyle && !/@import\b/i.test(css) &&
      ![...css.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi)].some(match => !/^(data:|#)/i.test(match[2]))) continue
    const linked: string[] = []
    const sources = isStyle
      ? { stylesheets: [], inline: [css] }
      : { stylesheets: [new URL(node.getAttribute('href') || '', base).href], inline: [] }
    const carried = await tools.carriedStyles(sources, base, linked)
    if (linked.length || carried.stylesheets.length) throw new Error('A recorded stylesheet resource could not be carried. No complete PDF was produced.')
    if (isStyle) node.textContent = carried.inline.join('\n')
    else {
      const style = parsed.createElement('style')
      for (const attribute of node.attributes) if (!['href', 'rel'].includes(attribute.name)) style.setAttribute(attribute.name, attribute.value)
      style.textContent = carried.inline.join('\n')
      node.replaceWith(style)
    }
    changed = true
  }
  return changed ? (html.match(/<!doctype[^>]*>/i)?.[0] || '') + parsed.documentElement.outerHTML : html
}

/**
 * The copy is the element's own box, so the element's outer margin is not part
 * of it: measured, a callout's top margin put the copy 21px below the solution
 * it was laid over. And it is a card of its own, so it is painted: a copy
 * moved elsewhere must not show whatever is under it through its text. The
 * page colour goes through the chapter's dark-reading inversion like the rest.
 */
const SNAPSHOT_CSS = `
  body > :first-child { margin-top: 0 !important; }
  body > :last-child { margin-bottom: 0 !important; }
  html, body { background: #fff !important; }
`
let snapshotCount = 0

/**
 * Copy `markup` — one callout, already ours to change — into a snapshot laid
 * out at `cssW`, styled as `chapter` styles it. `baseUrl` is what the markup's
 * relative URLs are relative to.
 */
export async function buildHtmlSnapshot({ markup, baseUrl, chapter, cssW, extraCss = [], expandWidth = false }: {
  markup: string
  baseUrl: string
  chapter: Document
  cssW: number
  /** Rules of our own, after the chapter's so they win: e.g. the answer's name header. */
  extraCss?: string[]
  /** Settle a new marking copy's complete bounds before any ink is written. */
  expandWidth?: boolean
}): Promise<HtmlSnapshot> {
  snapshotCount++
  const linked: string[] = []
  const tools = snapshotResources(window, readBlob)
  const parsed = new DOMParser().parseFromString(`<!doctype html><body>${markup}</body>`, 'text/html')
  expandCallouts(parsed.body)
  // The copy is shown sandboxed, where no script runs; carried, each one only
  // logs that it was blocked.
  for (const script of parsed.body.querySelectorAll('script')) script.remove()
  await Promise.all([...parsed.body.querySelectorAll('img')].map((image, i) => tools.inlineImage(image, baseUrl, linked, `s${snapshotCount}i${i}`)))
  const styles = await tools.carriedStyles(answerStyleSources(chapter), chapter.baseURI, linked)
  const html = answerDocumentSrcdoc({ answerHtml: parsed.body.innerHTML,
    styles: { ...styles, inline: [...styles.inline, SNAPSHOT_CSS, ...extraCss,
      ...(expandWidth ? ['html, body, .callout, .callout-body, pre, div.sourceCode, .katex-display { overflow: visible !important; }'] : [])] },
    baseHref: chapter.baseURI, bodyClass: chapter.body?.className ?? '', htmlClass: chapter.documentElement.className })
  const size = await tools.measuredSize(document, html, cssW, undefined, expandWidth)
  return { html, ...size, linked }
}
