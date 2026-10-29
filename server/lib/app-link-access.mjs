/** A marker on the real reader shell, after its existing admission checks. */
export function markAppReaderShell(html, mode) {
  if (mode !== 'files' && mode !== 'store') throw new Error('Unknown app reader mode')
  const source = html.replace(/<meta\b[^>]*\bname=["']tlda-app-reader["'][^>]*>\s*/gi, '')
  const marker = `<meta name="tlda-app-reader" content="${mode}">`
  const head = source.toLowerCase().indexOf('</head>')
  return head < 0 ? marker + source : source.slice(0, head) + marker + source.slice(head)
}

/** Runs in the native page. It presents exactly the cookies a link click would. */
export function installAppLinkAccess(anchor, mode) {
  anchor.hidden = true
  const params = new URLSearchParams(location.search)
  if (params.has('_tldaShape')) return
  const destination = new URL(anchor.href, location.href)
  const course = params.get('course')
  if (course) destination.searchParams.set('course', course)
  anchor.href = destination.href
  if (destination.origin !== location.origin || !['http:', 'https:'].includes(destination.protocol)) return
  let active = null
  let generation = 0

  async function refresh() {
    const current = ++generation
    active?.abort()
    const controller = new AbortController()
    active = controller
    anchor.hidden = true
    const timeout = setTimeout(() => controller.abort(), 5000)
    try {
      const response = await fetch(destination.href, {
        credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
      })
      if (!response.ok || response.redirected) return
      const doc = new DOMParser().parseFromString(await response.text(), 'text/html')
      if (doc.querySelector('meta[name="tlda-app-reader"]')?.content !== mode) return
      if (!doc.querySelector('script[type="module"][src]')) return
      if (mode === 'files') {
        const file = destination.searchParams.get('location')
        if (!file) return
        const metadata = await fetch(new URL('page-info.json', destination).href, {
          credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
        })
        if (!metadata.ok || metadata.redirected) return
        const pages = await metadata.json()
        if (!Array.isArray(pages) || !pages.some(page => page?.file === file)) return
      }
      if (current === generation && !controller.signal.aborted) anchor.hidden = false
    } catch {
      // Refusal, missing publication and connectivity failure all leave no link
      // to an app this page has not established the reader can enter.
    } finally {
      clearTimeout(timeout)
      if (active === controller) active = null
    }
  }
  window.addEventListener('pageshow', refresh)
  window.addEventListener('pagehide', () => { generation++; active?.abort(); anchor.hidden = true })
  return refresh()
}

export function appLinkAccessScript(mode) {
  if (mode !== 'files' && mode !== 'store') throw new Error('Unknown app reader mode')
  return `<script data-tlda-app-link-access${mode === 'files' ? ' data-tlda-file-app-switch' : ''}>(${installAppLinkAccess.toString()})(document.currentScript.previousElementSibling,${JSON.stringify(mode)});</script>`
}
