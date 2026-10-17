import { createHash } from 'node:crypto'
import { JSDOM } from 'jsdom'
import { installHtmlHotUpdate } from '../../shared/html-hot-update.mjs'

const hash = value => createHash('sha256').update(value).digest('hex')

/** Fingerprint authored markup before any runtime mutates its DOM. */
export function prepareHtmlHotUpdate(html, { publication = false } = {}) {
  if (html.includes('id="tlda-hot-update-source"')) return html
  const dom = new JSDOM(html)
  try {
    const doc = dom.window.document
    const root = doc.querySelector('.reveal .slides') || doc.querySelector('main.content, main, article')
    if (!root) return html
    const regions = [...root.children].map((node, i) => ({ key: node.id || `@${i}:${node.tagName}`, hash: hash(node.outerHTML), attributes: [...node.attributes].map(a => [a.name, a.value]) }))
    const cells = Object.fromEntries([...root.querySelectorAll('.cell[id]')].map(node => [node.id, hash(node.outerHTML)]))
    const calls = [...doc.querySelectorAll('script[type="ojs-module-contents"]')]
      .flatMap(node => JSON.parse(Buffer.from(node.textContent.trim(), 'base64').toString('utf8')).contents)
    root.replaceChildren()
    doc.querySelectorAll('script[type="ojs-module-contents"]').forEach(node => node.remove())
    const source = JSON.stringify({ regions, cells, calls, shellHash: hash(doc.documentElement.outerHTML) }).replace(/</g, '\\u003c')
    const boot = `<script id="tlda-hot-update-source" type="application/json">${source}</script>`
      + `<script>if (${publication ? 'new URLSearchParams(location.search).has("_tldaShape")' : 'true'}) (${installHtmlHotUpdate.toString()})(window, JSON.parse(document.getElementById('tlda-hot-update-source').textContent));</script>`
    const entry = 'window._ojs.runtime.interpretFromScriptTags();'
    const patched = html.replace(entry, 'window.__tldaHtmlUpdate?.observeOjs(window._ojs.runtime);' + entry)
    const head = /<head(?:\s[^>]*)?>/i.exec(patched)
    return head ? patched.slice(0, head.index + head[0].length) + boot + patched.slice(head.index + head[0].length) : html
  } catch {
    // Optional patch metadata must never prevent serving the original page.
    return html
  } finally { dom.window.close() }
}
