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
 * - each stylesheet is fetched and carried as text, its own `url()`s made
 *   absolute so they still resolve from a document with no URL of its own.
 *
 * What cannot be fetched stays as the absolute link it was, and is reported.
 */

import { appendToken } from '../authToken'
import { answerDocumentSrcdoc, answerStyleSources } from '../classroom/answerDocument'
import { expandCallouts } from '../classroom/solutionMarking'

export interface HtmlSnapshot {
  /** A complete document, for an iframe's srcdoc. */
  html: string
  /** The size it lays out at, in its own CSS pixels. */
  cssW: number
  cssH: number
  /** What could not be carried, and stays linked: `<url>: <reason>`. */
  linked: string[]
}

/** Same-origin URLs go out with the reader's credentials, as the page's own did. */
function withCredentials(url: string): string {
  try {
    return new URL(url).origin === window.location.origin ? appendToken(url) : url
  } catch {
    return url
  }
}

/** `url(...)` in a stylesheet, made absolute against where the sheet lives. */
export function absoluteCssUrls(css: string, sheetUrl: string): string {
  return css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (match, quote: string, ref: string) => {
    if (/^(data:|[a-z]+:|#)/i.test(ref)) return match
    try {
      return `url(${quote}${new URL(ref, sheetUrl).href}${quote})`
    } catch {
      return match
    }
  })
}

/**
 * An SVG document's ids, prefixed, with every reference to them rewritten:
 * `href="#id"`, `url(#id)` in attributes and inline styles, and `#id` in its
 * own `<style>` rules.
 */
export function prefixSvgIds(svg: Element, prefix: string): void {
  const ids = new Map<string, string>()
  for (const el of svg.querySelectorAll('[id]')) {
    const next = `${prefix}-${el.id}`
    ids.set(el.id, next)
    el.id = next
  }
  if (!ids.size) return
  const rewriteUrls = (value: string) => value.replace(/url\(\s*(['"]?)#([^'")]+)\1\s*\)/g, (match, quote: string, id: string) =>
    ids.has(id) ? `url(${quote}#${ids.get(id)}${quote})` : match)
  for (const el of [svg, ...svg.querySelectorAll('*')]) {
    for (const attr of Array.from(el.attributes)) {
      if ((attr.localName === 'href') && attr.value.startsWith('#') && ids.has(attr.value.slice(1))) {
        el.setAttributeNS(attr.namespaceURI, attr.name, `#${ids.get(attr.value.slice(1))}`)
      } else if (attr.value.includes('url(')) {
        el.setAttributeNS(attr.namespaceURI, attr.name, rewriteUrls(attr.value))
      }
    }
  }
  for (const style of svg.querySelectorAll('style')) {
    let css = rewriteUrls(style.textContent ?? '')
    for (const [id, next] of ids) {
      css = css.replace(new RegExp(`#${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'g'), `#${next}`)
    }
    style.textContent = css
  }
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

async function inlineImage(img: HTMLImageElement, baseUrl: string, linked: string[], index: number): Promise<void> {
  const src = img.getAttribute('src')
  if (!src || src.startsWith('data:')) return
  let url: string
  try {
    url = new URL(src, baseUrl).href
  } catch {
    linked.push(`${src}: not a URL`)
    return
  }
  try {
    const response = await fetch(withCredentials(url))
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const type = response.headers.get('content-type') || ''
    if (type.includes('svg') || /\.svg(\?|#|$)/i.test(url)) {
      const parsed = new DOMParser().parseFromString(await response.text(), 'image/svg+xml')
      const svg = parsed.documentElement
      if (svg.nodeName.toLowerCase() !== 'svg') throw new Error('not an SVG document')
      prefixSvgIds(svg, `s${snapshotCount}i${index}`)
      // The <img>'s own sizing and classes carry over: Quarto sizes figures by
      // attribute and by `img-fluid`, and the svg keeps its viewBox.
      const width = img.getAttribute('width')
      const height = img.getAttribute('height')
      if (width) svg.setAttribute('width', width)
      if (height) svg.setAttribute('height', height)
      else if (width) svg.removeAttribute('height')
      if (img.className) svg.setAttribute('class', img.className)
      svg.setAttribute('role', 'img')
      const alt = img.getAttribute('alt')
      if (alt) svg.setAttribute('aria-label', alt)
      svg.setAttribute('style', `${img.getAttribute('style') ?? ''};max-width:100%;height:auto`)
      img.replaceWith(img.ownerDocument.importNode(svg, true))
      return
    }
    const blob = await response.blob()
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.onerror = () => reject(reader.error)
      reader.readAsDataURL(blob)
    })
    img.setAttribute('src', dataUrl)
  } catch (error) {
    img.setAttribute('src', url)
    linked.push(`${url}: ${(error as Error).message}`)
  }
}

/** The chapter's stylesheets as text, each sheet's own URLs made absolute. */
async function carriedStyles(chapter: Document, linked: string[]) {
  const sources = answerStyleSources(chapter)
  const inline: string[] = []
  const stillLinked: string[] = []
  for (const href of sources.stylesheets) {
    try {
      const response = await fetch(withCredentials(href))
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      inline.push(absoluteCssUrls(await response.text(), href))
    } catch (error) {
      stillLinked.push(href)
      linked.push(`${href}: ${(error as Error).message}`)
    }
  }
  return { stylesheets: stillLinked, inline: [...inline, ...sources.inline.map(css => absoluteCssUrls(css, chapter.baseURI))] }
}

/** Lay the document out at `cssW` and read how tall it is. */
async function measuredHeight(html: string, cssW: number): Promise<number> {
  const frame = document.createElement('iframe')
  frame.setAttribute('sandbox', 'allow-same-origin')
  frame.style.cssText = `position:fixed;left:-100000px;top:0;width:${cssW}px;height:10px;border:0;visibility:hidden`
  const loaded = new Promise<void>(resolve => frame.addEventListener('load', () => resolve(), { once: true }))
  frame.srcdoc = html
  document.body.appendChild(frame)
  try {
    await loaded
    const doc = frame.contentDocument
    if (!doc) return 0
    // Fonts settle the line breaks; wait for them where the browser says.
    await doc.fonts?.ready
    return Math.ceil(Math.max(doc.documentElement.scrollHeight, doc.body?.scrollHeight ?? 0))
  } finally {
    frame.remove()
  }
}

/**
 * Copy `markup` — one callout, already ours to change — into a snapshot laid
 * out at `cssW`, styled as `chapter` styles it. `baseUrl` is what the markup's
 * relative URLs are relative to.
 */
export async function buildHtmlSnapshot({ markup, baseUrl, chapter, cssW, extraCss = [] }: {
  markup: string
  baseUrl: string
  chapter: Document
  cssW: number
  /** Rules of our own, after the chapter's so they win: e.g. the answer's name header. */
  extraCss?: string[]
}): Promise<HtmlSnapshot> {
  snapshotCount++
  const linked: string[] = []
  const parsed = new DOMParser().parseFromString(`<!doctype html><body>${markup}</body>`, 'text/html')
  expandCallouts(parsed.body)
  // The copy is shown sandboxed, where no script runs; carried, each one only
  // logs that it was blocked.
  for (const script of parsed.body.querySelectorAll('script')) script.remove()
  const images = Array.from(parsed.body.querySelectorAll('img'))
  await Promise.all(images.map((img, i) => inlineImage(img, baseUrl, linked, i)))
  const styles = await carriedStyles(chapter, linked)
  const html = answerDocumentSrcdoc({
    answerHtml: parsed.body.innerHTML,
    styles: { ...styles, inline: [...styles.inline, SNAPSHOT_CSS, ...extraCss] },
    baseHref: chapter.baseURI,
    bodyClass: chapter.body?.className ?? '',
    htmlClass: chapter.documentElement.className,
  })
  return { html, cssW, cssH: await measuredHeight(html, cssW), linked }
}
