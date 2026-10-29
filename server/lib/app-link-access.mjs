/** A marker on the real reader shell, after its existing admission checks. */
export function markAppReaderShell(html, mode, readerBase) {
  if (mode !== 'files' && mode !== 'store') throw new Error('Unknown app reader mode')
  if (typeof readerBase !== 'string' || !readerBase) throw new Error('Reader base must be declared')
  const source = html.replace(/<meta\b[^>]*\bname=["']tlda-app-reader["'][^>]*>\s*/gi, '')
  const marker = `<meta name="tlda-app-reader" content="${mode}" data-reader-base="${encodeURIComponent(readerBase)}">`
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
      const read = async url => {
        const target = new URL(url, destination)
        if (target.origin !== destination.origin) throw new Error('Reader resource is not same-origin')
        const result = await fetch(target.href, { credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal: controller.signal })
        if (!result.ok || result.redirected) throw new Error('Reader resource is unavailable')
        return result
      }
      const response = await read(destination.href)
      const doc = new DOMParser().parseFromString(await response.text(), 'text/html')
      const marker = doc.querySelector('meta[name="tlda-app-reader"]')
      if (marker?.content !== mode || !marker.dataset.readerBase) return
      const readerBase = new URL(decodeURIComponent(marker.dataset.readerBase), destination)
      if (readerBase.origin !== destination.origin || readerBase.search || readerBase.hash
        || readerBase.username || readerBase.password) return
      if (!doc.querySelector('script[type="module"][src]')) return
      let base, wanted, config
      if (mode === 'files') {
        base = new URL('./', destination)
        if (readerBase.href !== base.href) return
        wanted = destination.searchParams.get('location')
        const publication = await (await read(new URL('manifest.json', base))).json()
        const documents = publication?.documents
        if (!documents || typeof documents !== 'object' || Array.isArray(documents)) return
        const project = destination.searchParams.get('project')
        const keys = Object.keys(documents)
        config = project ? documents[project] : keys.length === 1 ? documents[keys[0]] : null
        const pages = await (await read(new URL('page-info.json', base))).json()
        if (!Array.isArray(pages) || !pages.some(page => page?.file === wanted)) return
      } else {
        const route = destination.pathname.match(/^\/docs\/([^/]+)\/app\/(.+)$/)
        if (!route) return
        const store = readerBase.href.replace(/\/$/, '')
        base = new URL(`${store}/docs/${route[1]}/`)
        wanted = route[2].split('/').map(decodeURIComponent).join('/')
        config = await (await read(`${store}/api/projects/${route[1]}?include=page-info`)).json()
      }
      if (!wanted || !config || !(config.pages > 0)) return
      const manifest = await (await read(new URL('document-manifest.json', base))).json()
      if (manifest?.version !== 1 || manifest.kind !== 'tlda-document' || !Array.isArray(manifest.pages)
        || !manifest.source?.format || !manifest.document?.format
        || !['html-pages', 'slides', 'svg-pages', 'image-pages'].includes(manifest.view?.kind)) return
      const pages = manifest.view.kind === 'slides' && manifest.pages.some(page => page.variant === 'slides')
        ? manifest.pages.filter(page => page.variant === 'slides') : manifest.pages
      // Match the same source/output alternatives used by presentationLocationMatchesPage.
      const encoded = wanted.split('/').map(encodeURIComponent).join('/')
      const legacy = wanted.replace(/^book\//, '')
      const page = pages.find(page => {
        if (typeof page?.file !== 'string' || !(page.width > 0) || !(page.height > 0)) return false
        if (mode === 'files') return page.file === wanted
        const path = new URL(page.file, base).pathname
        return page.source?.file === wanted || page.source?.file?.replace(/\.qmd$/i, '.html') === legacy
          || path === `${base.pathname}app/${encoded}` || path === `${base.pathname}${encoded}`
          || path.endsWith(`/_book/${legacy}`)
      })
      if (!page) return
      const resource = new URL(page.file, base)
      resource.searchParams.set('_tldaShape', 'app-link-access')
      if (course) resource.searchParams.set('course', course)
      await (await read(resource)).arrayBuffer()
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
