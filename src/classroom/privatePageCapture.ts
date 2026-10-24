import { parse, serialize, serializeOuter, type DefaultTreeAdapterMap } from 'parse5'
import parseSrcset from 'parse-srcset'
import { PRIVATE_PAGE_IDENTITY_HEADER, sameCaptureIdentity, serializePrivatePage } from '../../shared/private-page-capture.mjs'
import { EMBEDDED_PAGE_CHROME_CSS, snapshotResources } from '../../shared/html-snapshot-resources.mjs'
import { assertRecordedPdfResources } from '../sticky/pdfAssets'
import type { HtmlSnapshot } from '../sticky/htmlSnapshot'
import { QUARTO_DEFAULT_KATEX_CSS, katexStyles } from './captureKatexStyles'
import { getToken } from '../authToken'
import { readClassroomToken } from './classroomToken'
import { isPrivateTransportUrl, privateCredentials } from './privateTransport'

export interface CaptureIdentity {
  documentKey: string; file: string; resolvedFile: string; pageSha256: string; build: Record<string, unknown> | null
}
export type CapturedPage = HtmlSnapshot & { answerIds: string[] }
type TreeNode = DefaultTreeAdapterMap['node']
type Element = DefaultTreeAdapterMap['element']
const UNSUPPORTED = new Set(['canvas', 'iframe', 'object', 'embed', 'video', 'audio', 'foreignObject', 'animate', 'animateMotion', 'animateTransform', 'set'])
const DROP = new Set(['script', 'base', 'meta', 'button', 'template'])
const CSP = "default-src 'none'; script-src 'none'; connect-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; frame-src 'self'; form-action 'none'; base-uri 'none'"
const attribute = (node: Element, name: string) => node.attrs.find(attr => attr.name === name)?.value || ''
const setAttribute = (node: Element, name: string, value: string) => {
  node.attrs = node.attrs.filter(attr => attr.name !== name)
  node.attrs.push({ name, value })
}
const text = (node: Element, value: string) => { node.childNodes = [{ nodeName: '#text', value, parentNode: node }] }
const safeName = (url: URL) => url.origin + url.pathname
const robotoFont = (url: URL) => url.origin === 'https://fonts.gstatic.com'
  && /^\/s\/roboto\/v\d+\/[\w-]+\.woff2$/.test(url.pathname) && !url.search && !url.hash
const robotoStylesheet = (url: URL) => url.origin === 'https://fonts.googleapis.com'
  && url.pathname === '/css' && !url.hash && url.searchParams.size === 1
  && /^Roboto:(?:[1-8]\d{2}|900)i?(?:,(?:[1-8]\d{2}|900)i?)*$/.test(url.searchParams.get('family') || '')

/** No browsing context exists until every resource is carried and active HTML removed. */
async function carriedInput(html: string, pageUrl: URL, signal: AbortSignal, stats: { resourceBytes: number; resources: number }) {
  // DOMParser's inert HTML documents may still request images. Parse the
  // untrusted bytes without a DOM, before any such request is possible.
  const tree = parse(html)
  const root = decodeURIComponent(pageUrl.pathname.split('/').slice(0, 3).join('/') + '/')
  const reading = new Set<string>()
  // The accepted course theme imports Roboto. Only its public stylesheet and
  // the Roboto font files it actually references join the private page inputs.
  const publicFonts = new Set<string>()
  const publicType = (url: URL) => robotoStylesheet(url) ? 'text/css' : publicFonts.has(url.href) ? 'font/woff2' : null
  const admitted = (raw: string, base = pageUrl.href) => {
    const url = new URL(raw, base)
    const normalized = new URL(decodeURIComponent(url.pathname), url.origin).pathname
    if (url.username || url.password || ['token', 'classroomToken', 'access_token'].some(key => url.searchParams.has(key))
      || (url.protocol !== 'data:' && !publicType(url) && (url.origin !== pageUrl.origin || !normalized.startsWith(root) || !isPrivateTransportUrl(url.href)))) {
      throw new Error(`Submitted resource ${safeName(url)} is outside the admitted page output.`)
    }
    if (publicType(url) && [getToken(), readClassroomToken()].some(secret => secret
      && (url.href.includes(secret) || url.href.includes(encodeURIComponent(secret))))) throw new Error('A public font URL contains a transport credential.')
    return url
  }
  const head = tree.childNodes.find((n): n is Element => 'tagName' in n && n.tagName === 'html')?.childNodes.find((n): n is Element => 'tagName' in n && n.tagName === 'head')
  const authoredBase = head?.childNodes.find((n): n is Element => 'tagName' in n && n.tagName === 'base' && !!attribute(n, 'href'))
  const base = authoredBase ? admitted(attribute(authoredBase, 'href')).href : pageUrl.href
  const loadBlob = async (raw: string): Promise<Blob> => {
    signal.throwIfAborted()
    const url = admitted(raw)
    if (reading.has(url.href)) throw new Error(`Submitted resource ${safeName(url)} contains a cycle.`)
    reading.add(url.href)
    try {
      const expectedType = publicType(url)
      const response = await fetch(url.href, { credentials: url.protocol === 'data:' || expectedType ? 'omit' : privateCredentials(url.href),
        ...(expectedType ? { referrerPolicy: 'no-referrer' as const } : {}), signal, redirect: 'error' })
      if (!response.ok) throw new Error(`Submitted resource ${safeName(url)} returned HTTP ${response.status}.`)
      const blob = await response.blob()
      if (expectedType && blob.type.split(';')[0].trim().toLowerCase() !== expectedType) throw new Error(`Public font resource ${safeName(url)} returned unexpected MIME type ${blob.type}.`)
      if (expectedType === 'text/css') {
        const references = [...(await blob.text()).matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi)]
        if (!references.length) throw new Error('The public Roboto stylesheet contains no font files.')
        for (const match of references) {
          const font = new URL(match[2], url.href)
          if (!robotoFont(font)) throw new Error(`The public Roboto stylesheet references unsupported font resource ${safeName(font)}.`)
          publicFonts.add(font.href)
        }
      }
      stats.resources++; stats.resourceBytes += blob.size
      if (blob.type.includes('svg') || /\.svg$/i.test(url.pathname)) {
        const figure = parse(await blob.text())
        await visit(figure, url.href)
        const body = figure.childNodes.find((n): n is Element => 'tagName' in n && n.tagName === 'html')?.childNodes.find((n): n is Element => 'tagName' in n && n.tagName === 'body')
        const svg = body?.childNodes.find((n): n is Element => 'tagName' in n && n.tagName === 'svg')
        if (!svg) throw new Error(`Submitted figure ${safeName(url)} is not an SVG document.`)
        const carried = serializeOuter(svg)
        assertRecordedPdfResources(carried)
        return new Blob([carried], { type: 'image/svg+xml' })
      }
      return blob
    } finally { reading.delete(url.href) }
  }
  const tools = snapshotResources(window, loadBlob)
  const stylesheet = async (css: string, base: string) => {
    const linked: string[] = []
    const carried = await tools.carriedStyles({ stylesheets: [], inline: [css] }, base, linked)
    if (linked.length || carried.stylesheets.length) throw new Error(`Submitted stylesheet ${safeName(new URL(base))}: ${linked.join('; ') || 'incomplete resources'}`)
    return carried.inline.join('\n')
  }
  const srcset = async (value: string, base: string) => {
    const candidates = parseSrcset(value)
    if (!candidates.length) throw new Error('A submitted responsive image has no usable candidates.')
    const carried = []
    for (const item of candidates) carried.push(`${await tools.dataUri(await loadBlob(admitted(item.url, base).href))}${item.w ? ` ${item.w}w` : item.d ? ` ${item.d}x` : ''}${item.h ? ` ${item.h}h` : ''}`)
    return carried.join(', ')
  }
  const visit = async (parent: TreeNode, base: string) => {
    if (!('childNodes' in parent)) return
    const retained: TreeNode[] = []
    for (const child of parent.childNodes) {
      if (!('tagName' in child)) { retained.push(child); continue }
      const name = child.tagName
      if (UNSUPPORTED.has(name) || attribute(child, 'class').split(/\s+/).includes('tlda-mermaid-placeholder')) throw new Error(`The submitted page contains unsupported embedded content (${name}).`)
      if (DROP.has(name)) continue
      if (name === 'input') {
        const kind = attribute(child, 'type').toLowerCase()
        if (['password', 'hidden'].includes(kind)) continue
        child.tagName = child.nodeName = 'span'
        text(child, ['checkbox', 'radio'].includes(kind) ? child.attrs.some(a => a.name === 'checked') ? '☑' : '☐' : attribute(child, 'value'))
      } else if (name === 'textarea' || name === 'select') {
        if (name === 'select') {
          const options = child.childNodes.filter((n): n is Element => 'tagName' in n && n.tagName === 'option')
          const selected = options.filter(n => n.attrs.some(a => a.name === 'selected'))
          text(child, (selected.length ? selected : options.slice(0, 1)).map(n => n.childNodes.filter(c => c.nodeName === '#text').map(c => (c as DefaultTreeAdapterMap['textNode']).value).join('')).join(', '))
        }
        child.tagName = child.nodeName = 'span'
      } else if (name === 'form') child.tagName = child.nodeName = 'div'
      child.attrs = child.attrs.filter(a => !/^on|^data-/i.test(a.name) && !['srcdoc', 'action', 'formaction', 'nonce', 'integrity', 'ping', 'autofocus', 'contenteditable', 'background'].includes(a.name))
      if (name === 'link') {
        const rel = attribute(child, 'rel').toLowerCase().split(/\s+/)
        if (!rel.includes('stylesheet') || rel.includes('alternate') || child.attrs.some(a => a.name === 'disabled')) continue
        // Pages built before the course carried its own KaTeX link Quarto's
        // default CDN stylesheet. That one exact URL is replaced by the app's
        // bundled copy; every other outside stylesheet is still refused.
        if (attribute(child, 'href') === QUARTO_DEFAULT_KATEX_CSS) {
          child.tagName = child.nodeName = 'style'; child.attrs = child.attrs.filter(a => a.name === 'media'); text(child, katexStyles())
          retained.push(child)
          continue
        }
        const url = admitted(attribute(child, 'href'), base)
        const css = await stylesheet(await (await loadBlob(url.href)).text(), url.href)
        child.tagName = child.nodeName = 'style'; child.attrs = child.attrs.filter(a => a.name === 'media'); text(child, css)
      } else if (name === 'style') {
        const css = child.childNodes.filter(n => n.nodeName === '#text').map(n => (n as DefaultTreeAdapterMap['textNode']).value).join('')
        text(child, await stylesheet(css, base))
      } else if (attribute(child, 'style')) setAttribute(child, 'style', await stylesheet(attribute(child, 'style'), base))
      if (name === 'img' || (name === 'image' && child.namespaceURI === 'http://www.w3.org/2000/svg')) {
        const attr = name === 'img' ? 'src' : 'href'
        const ref = attribute(child, attr)
        if (!ref) throw new Error('A submitted image has no source.')
        setAttribute(child, attr, await tools.dataUri(await loadBlob(admitted(ref, base).href)))
      }
      if ((name === 'img' || name === 'source') && attribute(child, 'srcset')) setAttribute(child, 'srcset', await srcset(attribute(child, 'srcset'), base))
      if (name === 'img') child.attrs = child.attrs.filter(a => !['loading', 'crossorigin'].includes(a.name))
      if (name === 'source' && parent.nodeName !== 'picture') throw new Error('A submitted media source has no supported inert representation.')
      if (name === 'use' && child.attrs.some(a => a.name === 'href' && !a.value.startsWith('#'))) throw new Error('A submitted SVG references an uncarried external figure.')
      if (!['img', 'image', 'source'].includes(name)) child.attrs = child.attrs.filter(a => !['href', 'src', 'xlink:href'].includes(a.name) || a.value.startsWith('#'))
      await visit(child, base)
      retained.push(child)
    }
    parent.childNodes = retained as typeof parent.childNodes
  }
  await visit(tree, base)
  return { html: serialize(tree), tools }
}

/** One normal entitled fetch. No document navigation or reusable export identity. */
export async function capturePrivatePage(rawUrl: string, identity: CaptureIdentity, width: number, callerSignal: AbortSignal): Promise<CapturedPage> {
  const started = performance.now()
  const url = new URL(rawUrl, window.location.href)
  if (!isPrivateTransportUrl(url.href) || url.username || url.password || url.search || url.hash
    || !decodeURIComponent(url.pathname).startsWith(`/docs/${identity.documentKey}/`) || !Number.isFinite(width) || width <= 0) throw new Error('The submitted capture input is outside its pinned private page.')
  const controller = new AbortController()
  const cancel = () => controller.abort(callerSignal.reason)
  callerSignal.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(() => controller.abort(new Error('Submitted page input preparation timed out.')), 60000)
  if (callerSignal.aborted) cancel()
  const signal = controller.signal
  const stats = { resourceBytes: 0, resources: 0 }
  try {
    const response = await fetch(url.href, { credentials: privateCredentials(url.href), signal, redirect: 'error' })
    if (!response.ok) {
      const body = await response.json().catch(() => ({}))
      throw new Error(`HTTP ${response.status}, observed ${new Date().toISOString()}: ${typeof body.error === 'string' ? body.error : 'The classroom document request was refused.'}`)
    }
    let actual: CaptureIdentity
    try { actual = JSON.parse(response.headers.get(PRIVATE_PAGE_IDENTITY_HEADER) || '') }
    catch { throw new Error('The submitted page response has no server-produced capture identity.') }
    if (!sameCaptureIdentity(actual, identity)) throw new Error('The submitted page changed after the export was prepared.')
    const input = await response.text()
    const { html, tools } = await carriedInput(input, url, signal, stats)
    for (const secret of [getToken(), readClassroomToken()]) {
      if (secret && (html.includes(secret) || html.includes(encodeURIComponent(secret)))) throw new Error('The submitted input still contains a transport credential.')
    }
    // All resource URLs are now carried. Before this point no submitted
    // markup was parsed by a DOM or attached to a browsing context.
    const parsed = new DOMParser().parseFromString(html, 'text/html')
    const check = parsed.cloneNode(true) as Document
    check.querySelectorAll('source').forEach(node => node.remove())
    check.querySelectorAll('[srcset]').forEach(node => node.removeAttribute('srcset'))
    assertRecordedPdfResources(check.documentElement.outerHTML)
    const policy = parsed.createElement('meta')
    policy.httpEquiv = 'Content-Security-Policy'; policy.content = CSP
    parsed.head.prepend(policy)
    const result = await tools.withDocument(document, '<!doctype html>' + parsed.documentElement.outerHTML, { cssW: width, signal }, async (doc: Document, frame: HTMLIFrameElement) => {
      const { applyIframeDarkMode } = await import('../shapes/HtmlPageShape')
      applyIframeDarkMode(frame, document.documentElement.dataset.theme === 'dark')
      const chrome = doc.createElement('style')
      chrome.textContent = EMBEDDED_PAGE_CHROME_CSS
      doc.head.append(chrome)
      doc.body.style.background = doc.documentElement.style.background = 'transparent'
      const { prepareCaptureMath } = await import('./captureInputMath')
      const math = await prepareCaptureMath(doc, signal, tools.dataUri)
      const snapshot = await serializePrivatePage(doc, signal, snapshotResources)
      assertRecordedPdfResources(snapshot.html)
      for (const secret of [getToken(), readClassroomToken()]) {
        if (secret && (snapshot.html.includes(secret) || snapshot.html.includes(encodeURIComponent(secret)))) throw new Error('The submitted snapshot still contains a transport credential.')
      }
      performance.measure('tlda-pdf-capture-input', { start: started, detail: { htmlBytes: new TextEncoder().encode(input).length, ...stats, ...math, snapshotBytes: new TextEncoder().encode(snapshot.html).length } })
      return snapshot as CapturedPage
    })
    return result
  } catch (failure) {
    let message = typeof failure === 'object' && failure !== null && 'message' in failure && typeof failure.message === 'string' ? failure.message : 'The submitted input could not be prepared.'
    for (const secret of [getToken(), readClassroomToken()]) if (secret) message = message.replaceAll(secret, '[credential]').replaceAll(encodeURIComponent(secret), '[credential]')
    throw new Error(`Submitted page ${identity.file}: ${message} No complete PDF was produced.`)
  } finally { clearTimeout(timer); callerSignal.removeEventListener('abort', cancel) }
}
