export const EMBEDDED_PAGE_CHROME_CSS = '#quarto-sidebar, #quarto-sidebar-glass, #quarto-sidebar-toc-left, #TOC, #quarto-header .quarto-secondary-nav { display: none !important; }'

/** Shared carried-snapshot operations. Self-contained for the admitted iframe. */
export function snapshotResources(host, loadBlob) {
  // Whether a computed box-shadow or text-shadow value paints outside the element's own box:
  // not `none`, and not only shadows that are `inset` (an inset shadow paints inside the
  // box, as Bootstrap's striped table cells do) or whose colour has alpha 0 (Quarto's table
  // cells carry `rgba(0, 0, 0, 0) 0 0 0 9999px inset`).
  const paintsShadow = value => value !== 'none'
    && value.split(/,(?![^(]*\))/).some(part => !/\binset\b|rgba\([^)]*,\s*0(?:\.0+)?\s*\)|transparent/.test(part))
  // The end of a CSS string opened at `open`: just past its closing quote,
  // stepping over backslash escapes.
  const endOfCssString = (css, open) => {
    let at = open + 1
    while (at < css.length && css[at] !== css[open]) at += css[at] === '\\' ? 2 : 1
    return Math.min(at + 1, css.length)
  }
  // Every url() token in stylesheet text, read as CSS reads it. A quoted url()
  // runs to its own closing quote, so the quotes and parentheses inside a data
  // URI (an SVG cursor's `filter='url(%23shadow)'`) belong to it. An unquoted
  // url() runs to its first ')'. Text inside any other string, or inside a
  // comment (where an apostrophe opens no string), holds no url().
  const cssUrlTokens = css => {
    const tokens = []
    let at = 0
    while (at < css.length) {
      const c = css[at]
      if (c === '/' && css[at + 1] === '*') {
        const close = css.indexOf('*/', at + 2)
        at = close < 0 ? css.length : close + 2
        continue
      }
      if (c === '"' || c === "'") { at = endOfCssString(css, at); continue }
      if (!/^url\(/i.test(css.slice(at, at + 4)) || /[\w-]/.test(css[at - 1] || '')) { at += 1; continue }
      let open = at + 4
      while (/\s/.test(css[open] || '')) open += 1
      if (css[open] === '"' || css[open] === "'") {
        const close = endOfCssString(css, open)
        let end = close
        while (/\s/.test(css[end] || '')) end += 1
        if (css[end] !== ')') { at = close; continue }
        tokens.push({ start: at, end: end + 1, quote: css[open], ref: css.slice(open + 1, close - 1) })
        at = end + 1
        continue
      }
      let end = open
      while (end < css.length && css[end] !== ')') end += css[end] === '\\' ? 2 : 1
      if (end >= css.length) break
      tokens.push({ start: at, end: end + 1, quote: '', ref: css.slice(open, end).trim() })
      at = end + 1
    }
    return tokens
  }
  // Nothing to fetch: a data URI, a fragment of the document itself, or an
  // empty url(), which would otherwise resolve to the stylesheet's own
  // address. A percent-encoded `%23x` is a path named `#x`, not a fragment;
  // inside a quoted data URI it is part of that one token.
  const localCssRef = ref => !ref.trim() || /^(?:data:|#)/i.test(ref.trim())
  const mapCssUrls = (css, replace) => {
    let out = '', end = 0
    for (const token of cssUrlTokens(css)) {
      out += css.slice(end, token.start) + replace(token, css.slice(token.start, token.end))
      end = token.end
    }
    return out + css.slice(end)
  }
  const absoluteCssUrls = (css, base) => mapCssUrls(css, ({ quote, ref }, match) => {
    if (localCssRef(ref) || /^[a-z]+:/i.test(ref)) return match
    return `url(${quote}${new URL(ref, base).href}${quote})`
  })
  function prefixSvgIds(svg, prefix) {
    const ids = new Map()
    for (const el of svg.querySelectorAll('[id]')) { const next = `${prefix}-${el.id}`; ids.set(el.id, next); el.id = next }
    const urls = value => value.replace(/url\(\s*(['"]?)#([^'")]+)\1\s*\)/gi, (match, quote, id) => ids.has(id) ? `url(${quote}#${ids.get(id)}${quote})` : match)
    for (const el of [svg, ...svg.querySelectorAll('*')]) {
      for (const attr of Array.from(el.attributes)) {
        if (attr.localName === 'href' && attr.value.startsWith('#') && ids.has(attr.value.slice(1))) el.setAttributeNS(attr.namespaceURI, attr.name, `#${ids.get(attr.value.slice(1))}`)
        else if (/url\(/i.test(attr.value)) el.setAttributeNS(attr.namespaceURI, attr.name, urls(attr.value))
      }
    }
    for (const style of svg.querySelectorAll('style')) {
      let css = urls(style.textContent || '')
      for (const [id, next] of ids) css = css.replace(new RegExp(`#${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'g'), `#${next}`)
      style.textContent = css
    }
  }
  const dataUri = blob => new Promise((resolve, reject) => {
    const reader = new host.FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Error('A carried resource could not be read.'))
    reader.readAsDataURL(blob)
  })
  async function inlineImage(img, base, linked, prefix) {
    const src = img.getAttribute('src')
    if (!src || /^data:/i.test(src)) return
    let url
    try { url = new URL(src, base).href }
    catch { linked.push('An image has an invalid source URL.'); return }
    try {
      const blob = await loadBlob(url)
      if (blob.type.includes('svg') || /\.svg(\?|#|$)/i.test(url)) {
        const svg = new host.DOMParser().parseFromString(await blob.text(), 'image/svg+xml').documentElement
        if (svg.nodeName.toLowerCase() !== 'svg') throw new Error('not an SVG document')
        prefixSvgIds(svg, prefix)
        const width = img.getAttribute('width'), height = img.getAttribute('height')
        if (width) svg.setAttribute('width', width)
        if (height) svg.setAttribute('height', height)
        else if (width) svg.removeAttribute('height')
        if (img.className) svg.setAttribute('class', img.className)
        svg.setAttribute('role', 'img')
        if (img.getAttribute('alt')) svg.setAttribute('aria-label', img.getAttribute('alt'))
        svg.setAttribute('style', `${img.getAttribute('style') || ''};max-width:100%;height:auto`)
        img.replaceWith(img.ownerDocument.importNode(svg, true))
      } else img.setAttribute('src', await dataUri(blob))
    } catch (error) { img.setAttribute('src', url); linked.push(`${url}: ${error.message}`) }
  }
  async function carriedStyles(sources, base, linked) {
    const inline = [], stylesheets = []
    // A stylesheet's text alone does not carry its fonts or background images.
    // Embed them while capturing, while these are the resources on the page.
    async function carry(css, cssBase, ancestors = new Set()) {
      let expanded = '', importedEnd = 0
      const text = css.replace(/\/\*[\s\S]*?\*\//g, '')
      for (const match of text.matchAll(/@import\s*(?:url\(\s*(['"]?)([^'")]+)\1\s*\)|(['"])(.*?)\3)\s*([^;]*);/gi)) {
        expanded += text.slice(importedEnd, match.index)
        let replacement = match[0]
        try {
          const href = new URL(match[2] || match[4], cssBase).href
          const media = match[5].trim()
          if (/\b(?:layer|supports)\b/i.test(media)) throw new Error('A stylesheet import has unsupported layer or supports conditions.')
          if (ancestors.has(href)) throw new Error('A stylesheet import is cyclic.')
          const carried = await carry(await (await loadBlob(href)).text(), href, new Set([...ancestors, cssBase, href]))
          replacement = media ? `@media ${media}{${carried}}` : carried
        } catch (error) { linked.push(`A stylesheet import could not be carried: ${error.message}`) }
        expanded += replacement
        importedEnd = match.index + match[0].length
      }
      expanded += text.slice(importedEnd)
      const absolute = absoluteCssUrls(expanded, cssBase)
      if (/@import\b/i.test(absolute)) linked.push('A stylesheet still contains an uncarried import.')
      let result = '', end = 0
      for (const token of cssUrlTokens(absolute)) {
        result += absolute.slice(end, token.start)
        let replacement = absolute.slice(token.start, token.end)
        if (!localCssRef(token.ref)) {
          try { replacement = `url("${await dataUri(await loadBlob(new URL(token.ref, cssBase).href))}")` }
          catch (error) { linked.push(`${token.ref}: ${error.message}`) }
        }
        result += replacement
        end = token.end
      }
      return result + absolute.slice(end)
    }
    for (const href of sources.stylesheets) {
      try { inline.push(await carry(await (await loadBlob(href)).text(), href)) }
      catch (error) { stylesheets.push(href); linked.push(`${href}: ${error.message}`) }
    }
    return { stylesheets, inline: [...inline, ...await Promise.all(sources.inline.map(css => carry(css, base)))] }
  }
  /**
   * @template T
   * @param {{cssW: number, cssH?: number, signal?: AbortSignal, timeoutMs?: number}} layout
   * @param {(source: Document, frame: HTMLIFrameElement, restartDeadline: (ms: number) => void) => T | Promise<T>} read
   *   `restartDeadline(ms)` replaces the remaining deadline with `ms` from now, once, for a read
   *   whose own cost it can measure after the document is laid out.
   * @returns {Promise<T>}
   */
  async function withDocument(doc, html, layout, read) {
    const { cssW, cssH = 10, signal, timeoutMs = 60000 } = layout
    const frame = doc.createElement('iframe')
    frame.setAttribute('sandbox', 'allow-same-origin')
    frame.style.cssText = `position:fixed;left:-100000px;top:0;width:${cssW}px;height:${cssH}px;border:0;visibility:hidden`
    let timer, aborted, closed = false, expire, restarted = false
    const arm = ms => {
      host.clearTimeout(timer)
      timer = host.setTimeout(() => expire(new Error('Carried document layout timed out.')), ms)
    }
    // A read may replace the deadline once, when it can size its own work. A second call would
    // let a loop postpone the deadline for ever, so it is refused.
    const restartDeadline = ms => {
      if (restarted) throw new Error('A carried document read may restart its deadline only once.')
      restarted = true
      arm(ms)
    }
    const check = () => {
      if (closed || signal?.aborted) throw new Error('Carried document layout was cancelled.')
    }
    const loaded = new Promise(resolve => frame.addEventListener('load', resolve, { once: true }))
    const stopped = new Promise((_, reject) => {
      expire = reject
      arm(timeoutMs)
      aborted = () => reject(new Error('Carried document layout was cancelled.'))
      signal?.addEventListener('abort', aborted, { once: true })
    })
    frame.srcdoc = html
    doc.body.appendChild(frame)
    try {
      check()
      return await Promise.race([stopped, (async () => {
        await loaded
        check()
        const measured = frame.contentDocument
        if (!measured) throw new Error('Carried document layout is unavailable.')
        await measured.fonts?.ready
        check()
        for (const font of measured.fonts || []) if (font.status === 'error') throw new Error('A carried document font failed to render.')
        return read(measured, frame, restartDeadline)
      })()])
    } finally { closed = true; host.clearTimeout(timer); signal?.removeEventListener('abort', aborted); frame.remove() }
  }
  /** @returns {Promise<{cssW: number, cssH: number}>} */
  async function measuredSize(doc, html, cssW, signal, expandWidth = false) {
    return withDocument(doc, html, { cssW, signal }, async (measured, frame) => {
      if (!expandWidth) return { cssW,
        cssH: Math.ceil(Math.max(measured.documentElement.scrollHeight, measured.body?.scrollHeight || 0)) }
      const settledFrame = () => new Promise(resolve => host.requestAnimationFrame(resolve))
      const settle = async () => {
        // Flush the new viewport/media state before waiting for its fonts.
        void measured.documentElement.offsetWidth
        await settledFrame()
        await measured.fonts?.ready
        for (const font of measured.fonts || []) if (font.status === 'error') throw new Error('A carried document font failed to render.')
        await Promise.all([...measured.images].map(async image => {
          try { await image.decode() } catch { throw new Error('A carried document image failed to render.') }
          if (!image.naturalWidth || !image.naturalHeight) throw new Error('A carried document image has no rendered dimensions.')
        }))
        await settledFrame()
        if (signal?.aborted || !frame.isConnected) throw new Error('Carried document layout was cancelled.')
      }
      let previous = ''
      // New marking copies settle their full layout before ink is written.
      // Each width change can reflow the document, so measure again rather
      // than reuse the height from the original, narrower viewport.
      for (let pass = 0; pass < 8; pass++) {
        await settle()
        const root = measured.documentElement
        let left = 0, top = 0, right = Math.max(root.scrollWidth, measured.body?.scrollWidth || 0)
        let bottom = Math.max(root.scrollHeight, measured.body?.scrollHeight || 0)
        for (const element of [root, ...(measured.body ? [measured.body, ...measured.body.querySelectorAll('*')] : [])]) {
          // SVG glyph/clip definitions and assistive math are not painted
          // HTML extents. Their outer layout already contributes to the
          // document's scroll bounds; internal coordinates can be enormous.
          if ((element.namespaceURI === 'http://www.w3.org/2000/svg' && element.ownerSVGElement)
            || element.closest('.katex-mathml,mjx-assistive-mml')) continue
          const style = measured.defaultView.getComputedStyle(element)
          if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue
          // A visually hidden accessibility label (Quarto's .screen-reader-only: absolute, at
          // most 1px, clipped to nothing) paints nothing, so what it clips is not clipped paint.
          if (style.position === 'absolute' && element.clientWidth <= 1 && element.clientHeight <= 1
            && /^rect\(0(px)?,? 0(px)?,? 0(px)?,? 0(px)?\)$/.test(style.clip)) continue
          if ((['hidden', 'clip', 'auto', 'scroll'].includes(style.overflowX) && element.scrollWidth > element.clientWidth)
            || (['hidden', 'clip', 'auto', 'scroll'].includes(style.overflowY) && element.scrollHeight > element.clientHeight)) {
            throw new Error('The carried document has content clipped inside a layout box.')
          }
          // Rectangles cannot certify paint outside layout boxes. Refuse the
          // unsupported spill instead of opening Writing with guessed bounds.
          const colorFilter = /^(?:(?:invert|brightness|contrast|grayscale|hue-rotate|opacity|saturate|sepia)\([^)]*\)\s*)+$/
          if (paintsShadow(style.boxShadow) || paintsShadow(style.textShadow)
            || (style.filter !== 'none' && !colorFilter.test(style.filter))
            || (style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0)) {
            throw new Error('The carried document has shadow, filter or outline paint outside supported layout bounds.')
          }
          for (const pseudo of ['::before', '::after']) {
            const paint = measured.defaultView.getComputedStyle(element, pseudo)
            if (!paint.content || paint.content === 'none' || paint.content === 'normal' || paint.display === 'none') continue
            if (paint.position === 'absolute' || paint.position === 'fixed' || paint.transform !== 'none'
              || /url\(/i.test(paint.content) || paintsShadow(paint.boxShadow) || paintsShadow(paint.textShadow)
              || (paint.filter !== 'none' && !colorFilter.test(paint.filter))
              || ['marginLeft', 'marginRight', 'marginTop', 'marginBottom'].some(key => parseFloat(paint[key]) < 0)) {
              throw new Error('The carried document has pseudo-element paint outside supported layout bounds.')
            }
          }
          const rect = element.getBoundingClientRect()
          left = Math.min(left, rect.left)
          top = Math.min(top, rect.top)
          right = Math.max(right, rect.right)
          bottom = Math.max(bottom, rect.bottom)
        }
        const width = Math.ceil(Math.max(cssW, right - left))
        const height = Math.ceil(bottom)
        const size = `${root.clientWidth}:${frame.clientHeight}:${left}:${top}:${right}:${bottom}`
        if (size === previous && left >= 0 && top >= 0 && right <= root.clientWidth && height === frame.clientHeight) {
          return { cssW: root.clientWidth, cssH: height }
        }
        previous = size
        if (top < 0 || (left < 0 && width <= root.clientWidth)) throw new Error('The carried document paints before its layout origin.')
        frame.style.width = `${width}px`
        frame.style.height = `${height}px`
        cssW = width
      }
      throw new Error('The carried document still extends beyond its measured layout.')
    })
  }
  async function measuredHeight(doc, html, cssW, signal) {
    return (await measuredSize(doc, html, cssW, signal)).cssH
  }
  return { cssUrlTokens, localCssRef, absoluteCssUrls, prefixSvgIds, inlineImage, carriedStyles, dataUri, measuredHeight, measuredSize, withDocument }
}
