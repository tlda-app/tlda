import { STORE_HTTP } from '../activeConfig'
import { readClassroomToken } from '../classroom/classroomToken'
import { snapshotResources } from '../../shared/html-snapshot-resources.mjs'

// Stylesheet url() tokens, read by the same parser snapshot capture carries
// them with: a quoted data URI is one token, whatever url() it contains.
function cssUrlParser() {
  return snapshotResources(window, () => { throw new Error('Reading stylesheet url() tokens fetches nothing.') })
}

function resourceName(url: string): string {
  try { const parsed = new URL(url); return parsed.origin + parsed.pathname } catch { return 'unnamed resource' }
}

/** Carry resources into the PDF rather than let SVG rasterization omit links. */
async function resource(url: string, recorded = false): Promise<Blob> {
  if (recorded && !/^data:/i.test(url)) throw new Error('A recorded background is missing carried resource bytes. No complete PDF was produced.')
  const target = new URL(url, window.location.href)
  const privateOrigin = new URL(STORE_HTTP || '/', window.location.href).origin
  const token = target.origin === privateOrigin ? readClassroomToken() : null
  const response = await fetch(target.href, {
    credentials: 'same-origin', headers: token ? { 'x-tlda-student-token': token } : {},
    signal: AbortSignal.timeout(20000),
  })
  if (!response.ok) throw new Error(`PDF resource ${resourceName(url)} returned HTTP ${response.status}.`)
  return response.blob()
}

function dataUri(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Error('A PDF resource could not be read.'))
    reader.readAsDataURL(blob)
  })
}

/** Old snapshots may not silently load today's version of a linked resource. */
export function assertRecordedPdfResources(html: string): void {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const embedded = (ref: string) => /^(data:|#)/i.test(ref.trim())
  const check = (ref: string) => {
    if (!embedded(ref)) throw new Error('A recorded background has a linked resource without its recorded bytes. No complete PDF was produced.')
  }
  const css = (text: string) => {
    const decoded = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\\([0-9a-f]{1,6}\s?|.)/gi, (_, escape: string) => {
      const hex = escape.trim()
      const code = parseInt(hex, 16)
      return /^[0-9a-f]{1,6}$/i.test(hex) ? String.fromCodePoint(code > 0 && code <= 0x10ffff ? code : 0xfffd) : escape
    })
    if (/@import\b/i.test(decoded)) throw new Error('A recorded background has an unresolved stylesheet import. No complete PDF was produced.')
    const { cssUrlTokens, localCssRef } = cssUrlParser()
    for (const token of cssUrlTokens(decoded)) if (!localCssRef(token.ref)) check(token.ref)
  }
  if (doc.querySelector('canvas,iframe,object,embed,video,audio,source,.tlda-mermaid-placeholder')) throw new Error('A recorded background contains content without a supported inert PDF representation.')
  for (const link of doc.querySelectorAll('link[rel~="stylesheet"]')) {
    const ref = link.getAttribute('href') || ''
    check(ref)
    if (!/^data:/i.test(ref)) throw new Error('A recorded stylesheet has no carried bytes.')
    if (/^data:/i.test(ref)) {
      const comma = ref.indexOf(',')
      if (comma < 0) throw new Error('A recorded stylesheet has invalid carried bytes.')
      css(/;base64$/i.test(ref.slice(0, comma)) ? atob(ref.slice(comma + 1)) : decodeURIComponent(ref.slice(comma + 1)))
    }
  }
  for (const style of doc.querySelectorAll('style')) css(style.textContent || '')
  for (const element of doc.querySelectorAll('*')) {
    for (const attr of element.attributes) if (attr.name === 'style' || /url\(/i.test(attr.value)) css(attr.value)
  }
  for (const image of doc.querySelectorAll('img,svg image,svg use')) {
    check(image.getAttribute('src') || image.getAttribute('href') || image.getAttribute('xlink:href') || '')
    if (image.hasAttribute('srcset')) throw new Error('A recorded background has unresolved responsive image versions. No complete PDF was produced.')
  }
}

async function cssResources(css: string, base: string, recorded = false): Promise<string> {
  // An unexpanded import would disappear when the SVG is drawn to an image.
  if (/@import\b/i.test(css)) throw new Error(`PDF stylesheet ${resourceName(base)} contains an unresolved @import.`)
  const { cssUrlTokens, localCssRef } = cssUrlParser()
  let result = '', end = 0
  for (const token of cssUrlTokens(css)) {
    result += css.slice(end, token.start)
    result += localCssRef(token.ref) ? css.slice(token.start, token.end) : `url("${await dataUri(await resource(new URL(token.ref, base).href, recorded))}")`
    end = token.end
  }
  return result + css.slice(end)
}

export async function htmlForPdf(html: string, recorded = false): Promise<string> {
  if (recorded) assertRecordedPdfResources(html)
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const base = doc.querySelector('base')?.href || window.location.href
  doc.querySelectorAll('script').forEach(script => script.remove())
  const unsupported = doc.querySelector('canvas,iframe,object,embed,video,.tlda-mermaid-placeholder')
  if (unsupported) throw new Error(`PDF snapshot contains an unsupported ${unsupported.tagName.toLowerCase()} element.`)
  if (doc.querySelector('mjx-merror,.mjx-merror')) throw new Error('PDF snapshot contains a mathematics rendering error.')
  for (const math of doc.querySelectorAll('.math')) {
    if (math.textContent?.trim() && !math.querySelector('mjx-container,.MathJax,.katex,svg')) {
      throw new Error('Mathematics is still loading in a PDF snapshot.')
    }
  }
  for (const link of doc.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet"]')) {
    const url = new URL(link.getAttribute('href')!, base).href
    const style = doc.createElement('style')
    style.textContent = await cssResources(await (await resource(url, recorded)).text(), url, recorded)
    link.replaceWith(style)
  }
  for (const style of doc.querySelectorAll('style')) style.textContent = await cssResources(style.textContent || '', base, recorded)
  for (const element of doc.querySelectorAll<HTMLElement>('[style]')) {
    element.setAttribute('style', await cssResources(element.getAttribute('style')!, base, recorded))
  }
  for (const image of doc.querySelectorAll('img,svg image')) {
    const attr = image.tagName.toLowerCase() === 'img' ? 'src' : image.hasAttribute('href') ? 'href' : 'xlink:href'
    const ref = image.getAttribute(attr)
    if (!ref) throw new Error('A PDF image has no source.')
    if (!/^(data:|#)/i.test(ref)) image.setAttribute(attr, await dataUri(await resource(new URL(ref, base).href, recorded)))
    image.removeAttribute('srcset')
    image.removeAttribute('loading')
  }
  // Check embedded images too: carrying a corrupt or empty image is not proof
  // that it rendered. No network requests are needed after the conversion.
  for (const image of doc.querySelectorAll<HTMLImageElement>('img')) {
    const probe = new Image()
    probe.src = image.getAttribute('src')!
    try { await probe.decode() } catch { throw new Error('A PDF snapshot image could not be decoded.') }
    if (!probe.naturalWidth || !probe.naturalHeight) throw new Error('A PDF snapshot image has no rendered dimensions.')
  }
  // This is still HTML: callers parse it as text/html before the final SVG
  // serialization. XML escaping here corrupts raw stylesheet child selectors.
  return doc.documentElement.outerHTML
}
