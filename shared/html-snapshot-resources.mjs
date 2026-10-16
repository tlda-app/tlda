/** Shared carried-snapshot operations. Self-contained for the admitted iframe. */
export function snapshotResources(host, loadBlob) {
  const absoluteCssUrls = (css, base) => css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (match, quote, ref) => {
    if (/^(data:|[a-z]+:|#)/i.test(ref)) return match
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
      for (const match of absolute.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi)) {
        result += absolute.slice(end, match.index)
        const ref = match[2]
        let replacement = match[0]
        if (!/^(data:|#)/i.test(ref)) {
          try { replacement = `url("${await dataUri(await loadBlob(new URL(ref, cssBase).href))}")` }
          catch (error) { linked.push(`${ref}: ${error.message}`) }
        }
        result += replacement
        end = match.index + match[0].length
      }
      return result + absolute.slice(end)
    }
    for (const href of sources.stylesheets) {
      try { inline.push(await carry(await (await loadBlob(href)).text(), href)) }
      catch (error) { stylesheets.push(href); linked.push(`${href}: ${error.message}`) }
    }
    return { stylesheets, inline: [...inline, ...await Promise.all(sources.inline.map(css => carry(css, base)))] }
  }
  /** @returns {Promise<number>} */
  async function measuredHeight(doc, html, cssW, signal) {
    const frame = doc.createElement('iframe')
    frame.setAttribute('sandbox', 'allow-same-origin')
    frame.style.cssText = `position:fixed;left:-100000px;top:0;width:${cssW}px;height:10px;border:0;visibility:hidden`
    let timer, aborted
    const loaded = new Promise(resolve => frame.addEventListener('load', resolve, { once: true }))
    const stopped = new Promise((_, reject) => {
      timer = host.setTimeout(() => reject(new Error('Carried document layout timed out.')), 20000)
      aborted = () => reject(new Error('Carried document layout was cancelled.'))
      signal?.addEventListener('abort', aborted, { once: true })
    })
    frame.srcdoc = html
    doc.body.appendChild(frame)
    try {
      if (signal?.aborted) throw new Error('Carried document layout was cancelled.')
      return await Promise.race([stopped, (async () => {
        await loaded
        const measured = frame.contentDocument
        if (!measured) throw new Error('Carried document layout is unavailable.')
        await measured.fonts?.ready
        for (const font of measured.fonts || []) if (font.status === 'error') throw new Error('A carried document font failed to render.')
        return Math.ceil(Math.max(measured.documentElement.scrollHeight, measured.body?.scrollHeight || 0))
      })()])
    } finally { host.clearTimeout(timer); signal?.removeEventListener('abort', aborted); frame.remove() }
  }
  return { absoluteCssUrls, prefixSvgIds, inlineImage, carriedStyles, dataUri, measuredHeight }
}
