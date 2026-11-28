export const PRIVATE_PAGE_IDENTITY_HEADER = 'x-tlda-capture-identity'

/** Compare only the settled page-byte/provenance identity, never live HEAD. */
export function sameCaptureIdentity(a, b) {
  if (!a || !b) return false
  for (const key of ['documentKey', 'file', 'resolvedFile', 'pageSha256']) if (typeof a[key] !== 'string' || a[key] !== b[key]) return false
  if (!Object.hasOwn(a, 'build') || !Object.hasOwn(b, 'build')) return false
  const stable = value => JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)
  return stable(a.build) === stable(b.build)
}

/** Document-local complete capture; called only inside an admitted private frame. */
export async function serializePrivatePage(doc, signal, resourcesFactory, selected = null, carryPdfPages = false) {
  const host = doc.defaultView
  if (!host || host.document !== doc) throw new Error('The submitted page is no longer available.')
  // A cancellation while a wait is pending names that wait, as the page shows
  // it at that moment: which fonts are still loading, how much mathematics is
  // unrendered and where the page loads its math script from, which image.
  const check = (waiting = null) => {
    if (signal.aborted) throw new Error(`Submitted page capture was cancelled${waiting ? ` while waiting for ${waiting()}` : ''}.`)
  }
  const origin = ref => { try { return new URL(ref, doc.baseURI).origin } catch { return 'an unreadable address' } }
  const waitingForReadiness = () => doc.readyState !== 'complete'
    ? `the page to finish loading (document ${doc.readyState})`
    : `fonts to load: ${[...new Set([...doc.fonts].filter(font => font.status === 'loading').map(font => font.family))].join(', ') || 'none named'}`
  const unrenderedMath = () => [...doc.querySelectorAll('.math')].filter(math => math.textContent?.trim() && !math.querySelector('mjx-container,.MathJax,.katex,svg'))
  const waitingForMath = () => {
    const scripts = [...new Set([...doc.querySelectorAll('script[src]')]
      .map(script => script.getAttribute('src')).filter(src => /mathjax|katex/i.test(src)).map(origin))]
    return `${unrenderedMath().length} mathematics element(s) to render (${scripts.length ? `math script from ${scripts.join(', ')}` : 'the page loads no MathJax or KaTeX script'})`
  }
  const deadline = Date.now() + 30000
  const pause = () => new Promise(resolve => host.setTimeout(resolve, 40))
  while (doc.readyState !== 'complete' || doc.fonts?.status === 'loading') {
    check(waitingForReadiness); if (Date.now() > deadline) throw new Error('Submitted page readiness timed out.'); await pause()
  }
  for (const font of doc.fonts || []) if (font.status === 'error') throw new Error('A submitted page font failed to load.')
  if (doc.querySelector('mjx-merror,.mjx-merror,.katex-error')) throw new Error('Submitted page mathematics did not render.')
  while (unrenderedMath().length) {
    check(waitingForMath); if (Date.now() > deadline) throw new Error('Submitted page mathematics timed out.'); await pause()
  }
  const scope = selected || doc
  if (scope.querySelector('canvas,iframe,object,video,audio,foreignObject,animate,animateMotion,animateTransform,set,.tlda-mermaid-placeholder')
    || (scope.querySelector('embed') && (!selected || !carryPdfPages))) throw new Error('The submitted page contains unsupported embedded content.')
  for (const image of selected ? selected.querySelectorAll('img') : doc.images) {
    if (!selected) image.loading = 'eager' // This frame is isolated for export, never the active reader.
    while (!image.complete) { check(() => `an image from ${origin(image.currentSrc || image.src)} to load`); if (Date.now() > deadline) throw new Error('A submitted page image timed out.'); await pause() }
    if (!image.naturalWidth) throw new Error('A submitted page image failed to render.')
  }
  check()
  const base = doc.baseURI
  const failedLoads = new Set()
  const loadBlob = async (ref, redirect = 'follow') => {
    check()
    const url = new URL(ref, base)
    if (!['http:', 'https:', 'data:'].includes(url.protocol)) throw new Error('A submitted resource uses an unsupported URL.')
    // Resources use the admitted frame's ordinary authenticated context. Never
    // carry credentials to another origin or include a transport URL in errors.
    // A failed load records only its origin and outcome, which errors may name.
    let response
    try { response = await host.fetch(url.href, { credentials: url.origin === host.location.origin ? 'same-origin' : 'omit', signal, redirect }) }
    catch (error) { failedLoads.add(`${url.origin} (no response)`); throw error }
    if (!response.ok) {
      failedLoads.add(`${url.origin} (HTTP ${response.status})`)
      throw new Error(`A submitted page resource returned HTTP ${response.status}.`)
    }
    return response.blob()
  }
  const tools = resourcesFactory(host, loadBlob)
  const clone = doc.documentElement.cloneNode(true)
  const selectedCopy = selected && [...clone.querySelectorAll('*')][[...doc.documentElement.querySelectorAll('*')].indexOf(selected)]
  // Pin correspondence before removing any subtree. A hidden button/template
  // image must never shift which original source belongs to a retained plot.
  const originalImages = [...doc.querySelectorAll('img')]
  const imageSources = new Map([...clone.querySelectorAll('img')].map((copy, i) => [copy, originalImages[i].currentSrc || originalImages[i].src]))
  const originalLinks = [...doc.querySelectorAll('link[rel~="stylesheet"]')]
  const stylesheetSources = new Map([...clone.querySelectorAll('link[rel~="stylesheet"]')].map((link, i) => [link, {
    href: new URL(link.getAttribute('href'), base).href, media: originalLinks[i].media, disabled: originalLinks[i].disabled || originalLinks[i].sheet?.disabled,
  }]))
  const originalStyles = [...doc.querySelectorAll('style')]
  ;[...clone.querySelectorAll('style')].forEach((style, i) => { if (originalStyles[i].sheet?.disabled) style.remove() })
  if (selected) {
    // Select the corresponding clone by document order before pruning anything.
    // The live reader, including its collapse state and images, is read-only.
    if (!selectedCopy || !selected.isConnected) throw new Error('The selected exercise is no longer available.')
    clone.querySelector('body').replaceChildren(selectedCopy)
  }
  // Only a capable marking caller receives PDF bytes. The live reader stays
  // untouched; its clone carries a placeholder until the existing PDF renderer
  // produces every page in the parent. Other active embeds remain refused.
  const pdfs = []
  for (const embed of clone.querySelectorAll('embed')) {
    const url = new URL(embed.getAttribute('src') || '', base)
    const page = decodeURIComponent(new URL(doc.location.href).pathname).split('/')
    // A student's contentRef survives re-uploads; each received UUID is one
    // immutable ZIP. Carry only that receipt, including its nested assets.
    const received = page[3] === 'received' && /^[a-f0-9-]{36}$/.test(page[4])
    const root = page.slice(0, received ? 5 : 3).join('/') + '/'
    const normalized = new URL(decodeURIComponent(url.pathname), url.origin).pathname
    if (url.origin !== host.location.origin || !normalized.startsWith(root)
      || !/\.pdf$/i.test(url.pathname) || url.search || url.hash || url.username || url.password)
      throw new Error('The submitted PDF is outside this admitted document output.')
    const blob = await loadBlob(url.href, 'error')
    if (blob.type.split(';')[0].trim().toLowerCase() !== 'application/pdf') throw new Error('The submitted PDF resource did not return PDF bytes.')
    const placeholder = doc.createElement('span')
    placeholder.id = `tlda-carried-pdf-${host.crypto.randomUUID()}`
    placeholder.style.display = 'block'
    embed.replaceWith(placeholder)
    pdfs.push({ id: placeholder.id, data: await tools.dataUri(new host.Blob([blob], { type: 'application/pdf' })) })
  }
  if (!selected) {
    for (const body of clone.querySelectorAll('.callout-collapse')) body.classList.add('show')
    for (const header of clone.querySelectorAll('.callout-header.collapsed')) { header.classList.remove('collapsed'); header.setAttribute('aria-expanded', 'true') }
  }
  // Retain the submitted form's visible answer content, without controls or
  // submission behavior. No form or executable child enters the reply.
  for (const field of clone.querySelectorAll('input,textarea,select')) {
    const text = doc.createElement('span')
    if (field.tagName === 'SELECT') text.textContent = [...field.querySelectorAll('option:checked')].map(option => option.textContent).join(', ')
    else if (field.tagName === 'INPUT' && ['checkbox', 'radio'].includes(field.type)) text.textContent = field.checked ? '☑' : '☐'
    else if (field.type === 'password' || field.type === 'hidden') { field.remove(); continue }
    else text.textContent = field.value
    field.replaceWith(text)
  }
  for (const form of clone.querySelectorAll('form')) form.replaceWith(...form.childNodes)
  clone.querySelectorAll('script,base,meta,link:not([rel~="stylesheet"]),button,template').forEach(element => element.remove())
  // Use the actual chosen responsive image, not a later network candidate.
  const copies = [...clone.querySelectorAll('img')]
  for (let i = 0; i < copies.length; i++) {
    copies[i].setAttribute('src', imageSources.get(copies[i]) || '')
    copies[i].removeAttribute('srcset'); copies[i].removeAttribute('sizes'); copies[i].removeAttribute('loading')
  }
  clone.querySelectorAll('source').forEach(source => source.remove())
  const linked = []
  await Promise.all(copies.map((image, i) => tools.inlineImage(image, base, linked, `pdf${i}`)))
  if (linked.length) throw new Error(`${linked.length} submitted page images could not be carried.`)
  const copiedLinks = [...clone.querySelectorAll('link[rel~="stylesheet"]')]
  const styleBases = new Map()
  for (let i = 0; i < copiedLinks.length; i++) {
    const original = stylesheetSources.get(copiedLinks[i])
    if (original.disabled) { copiedLinks[i].remove(); continue }
    const sheetUrl = original.href
    failedLoads.clear()
    const styles = await tools.carriedStyles({ stylesheets: [sheetUrl], inline: [] }, base, linked)
    if (linked.length) {
      throw new Error(`A submitted page stylesheet${failedLoads.size ? ` (from ${new URL(sheetUrl).origin})` : ''} could not be carried${failedLoads.size ? `: it loads from ${[...failedLoads].join(', ')}` : ''}.`)
    }
    const style = doc.createElement('style'); style.textContent = styles.inline.join('\n')
    if (original.media) style.setAttribute('media', original.media)
    styleBases.set(style, sheetUrl)
    copiedLinks[i].replaceWith(style)
  }
  // Parsing through the browser's CSS engine normalizes case and escaped URL
  // function names. It is detached; no stylesheet executes or fetches here.
  async function cssResources(text, cssBase, declaration = false) {
    const decoded = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\\([0-9a-f]{1,6}\s?|.)/gi, (_, escape) => {
      const code = parseInt(escape.trim(), 16)
      return /^[0-9a-f]{1,6}\s?$/i.test(escape) ? String.fromCodePoint(code > 0 && code <= 0x10ffff ? code : 0xfffd) : escape
    })
    if (/@import\b/i.test(decoded)) throw new Error('A submitted stylesheet has an unresolved import.')
    const sheet = new host.CSSStyleSheet()
    sheet.replaceSync(declaration ? `a{${text}}` : text)
    const canonical = declaration ? sheet.cssRules[0]?.style.cssText || '' : [...sheet.cssRules].map(rule => rule.cssText).join('\n')
    let result = '', end = 0
    for (const match of canonical.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi)) {
      result += canonical.slice(end, match.index)
      const ref = match[2]
      result += /^(data:|#)/i.test(ref) ? match[0] : `url("${await tools.dataUri(await loadBlob(new URL(ref, cssBase).href))}")`
      end = match.index + match[0].length
    }
    return result + canonical.slice(end)
  }
  for (const style of clone.querySelectorAll('style')) {
    const cssBase = styleBases.get(style) || base
    style.textContent = await cssResources(tools.absoluteCssUrls(style.textContent || '', cssBase), cssBase)
  }
  for (const element of clone.querySelectorAll('[style]')) element.setAttribute('style', await cssResources(element.getAttribute('style'), base, true))
  for (const image of clone.querySelectorAll('svg image')) {
    const ref = image.getAttribute('href') || image.getAttribute('xlink:href')
    if (!ref) throw new Error('A submitted SVG image has no source.')
    if (!/^(data:|#)/i.test(ref)) {
      image.removeAttribute('xlink:href')
      image.setAttribute('href', await tools.dataUri(await loadBlob(new URL(ref, base).href)))
    }
  }
  for (const use of clone.querySelectorAll('svg use')) {
    if (!(use.getAttribute('href') || use.getAttribute('xlink:href') || '').startsWith('#')) throw new Error('A submitted SVG references an uncarried external figure.')
  }
  // An image expanded to inline SVG can itself contain active elements.
  if (clone.querySelector('iframe,object,embed,foreignObject,animate,animateMotion,animateTransform,set')) throw new Error('A submitted figure contains unsupported embedded or animated content.')
  clone.querySelectorAll('script,meta,base').forEach(element => element.remove())
  // Drop all transport attributes after resource resolution, including unknown
  // data-* attributes which can contain the original credential-bearing URL.
  const allowed = new Set(['id','class','title','role','lang','dir','style','alt','width','height','src','href','xlink:href','xmlns','xmlns:xlink','media'])
  // Finite layout attributes used by the carried MathJax CSS and MathML.
  // Mathematical elements do not receive SVG's general attribute exemption.
  const mathLayout = new Set(['jax','display','space','rspace','size','justify','side','align','rowalign','extra','limits','delims','atop','bevelled','stretchy','mathvariant','separator'])
  for (const element of [clone, ...clone.querySelectorAll('*')]) {
    for (const attr of [...element.attributes]) {
      const name = attr.name.toLowerCase()
      const svg = element.namespaceURI === 'http://www.w3.org/2000/svg'
      const math = element.namespaceURI === 'http://www.w3.org/1998/Math/MathML'
        || element.localName.startsWith('mjx-')
      if (name.startsWith('on') || name.startsWith('data-') || ['srcdoc','action','formaction','nonce','integrity','ping'].includes(name)) { element.removeAttribute(attr.name); continue }
      if (name === 'href' || name === 'xlink:href' || name === 'src') {
        if (!/^(data:|#)/i.test(attr.value)) element.removeAttribute(attr.name)
      } else if (!svg && !allowed.has(name) && !(math && mathLayout.has(name)) && !name.startsWith('aria-') && !['colspan','rowspan','scope','start','type','value','reversed','open','datetime'].includes(name)) element.removeAttribute(attr.name)
      else if (svg && /url\(/i.test(attr.value) && !/^url\(\s*['"]?#/i.test(attr.value)) throw new Error('A submitted SVG still references an external resource.')
    }
  }
  // The reader deliberately paints through to its canvas. A disconnected PDF
  // needs its own base beneath the same reading filter, as answer snapshots do.
  clone.style.setProperty('background', '#fff', 'important')
  // Only the unmarked submission reflows. Saved backgrounds keep their layout
  // so ink stays in place; this section carries every original code character.
  const printStyle = doc.createElement('style')
  printStyle.textContent = selected
    ? 'html,body{margin:0!important;padding:0!important;overflow:hidden!important}body>:first-child{margin-top:0!important}body>:last-child{margin-bottom:0!important}'
    : 'pre, pre code { white-space: pre-wrap !important; overflow-wrap: anywhere !important; }'
  clone.querySelector('head').appendChild(printStyle)
  // A credential printed as submitted text is student work; transport values
  // must never be transmitted. Refuse instead of deleting submitted prose.
  const html = '<!doctype html>' + clone.outerHTML
  for (const key of ['token','classroomToken','access_token']) {
    const secret = new URL(host.location.href).searchParams.get(key)
    if (secret && (html.includes(secret) || html.includes(encodeURIComponent(secret)))) throw new Error('A submitted snapshot still contains a transport credential.')
  }
  check()
  const cssW = Math.ceil(selected ? selected.getBoundingClientRect().width : doc.documentElement.clientWidth || host.innerWidth)
  if (!Number.isFinite(cssW) || cssW <= 0) throw new Error('The submitted page has no measurable width.')
  // Marking retains the already measurable callout's live layout. The normal
  // measurement helper inserts a temporary iframe into its supplied document;
  // that is appropriate only in the isolated full-page export frame.
  const cssH = selected ? Math.ceil(selected.getBoundingClientRect().height) : await tools.measuredHeight(doc, html, cssW, signal)
  check()
  if (!Number.isFinite(cssH) || cssH <= 0) throw new Error('The submitted page has no measurable height.')
  return { html, cssW, cssH, linked: [], answerIds: [...clone.querySelectorAll('[id^="ans-"]')].map(element => element.id), ...(pdfs.length ? { pdfs } : {}) }
}

/** The single read-only marking operation on an already admitted reader frame. */
export function installPrivateExercisePreparation(policy, serialize, resourcesFactory, sameIdentity) {
  let active = null
  const stop = () => { active?.controller.abort(); window.removeEventListener('message', receive) }
  window.addEventListener('pagehide', stop, { once: true })
  async function receive(event) {
    const message = event.data
    if (event.source !== window.parent || !policy.parentOrigins.includes(event.origin)
      || message?.type !== 'tlda-private-exercise-prepare' || message.version !== 1
      || typeof message.requestId !== 'string' || !/^[0-9a-f-]{36}$/i.test(message.requestId)) return
    if (message.cancel === true) {
      if (active?.requestId === message.requestId && sameIdentity(message.identity, policy.identity)) active.controller.abort()
      return
    }
    const reply = value => event.source.postMessage({ type: 'tlda-private-exercise-prepared', version: 1,
      requestId: message.requestId, identity: policy.identity, exerciseId: message.exerciseId, ...value }, event.origin)
    if (active) { reply({ ok: false, error: 'An exercise is already being prepared.' }); return }
    const controller = new AbortController()
    active = { requestId: message.requestId, controller }
    const timer = window.setTimeout(() => controller.abort(), 30000)
    try {
      if (!sameIdentity(message.identity, policy.identity)) throw new Error('The page changed after marking was prepared.')
      if (typeof message.exerciseId !== 'string' || !/^(ans-|exr-)[\w:.-]+$/.test(message.exerciseId)) throw new Error('An existing exercise or answer ID is required.')
      const named = document.getElementById(message.exerciseId)
      if (!named || [...document.querySelectorAll('[id]')].filter(element => element.id === message.exerciseId).length !== 1) throw new Error('The selected exercise is missing or ambiguous.')
      let selected = named.closest('.callout') || named
      if (message.exerciseId.startsWith('exr-')) {
        // A solution belongs to the immediately preceding exercise, just as in
        // the existing marking chooser. Never cross the next exercise boundary.
        const exercises = [...document.querySelectorAll('.callout-exercise,[id^="exr-"]')]
          .filter(element => !element.parentElement?.closest('.callout-exercise'))
        selected = [...document.querySelectorAll('.callout-solution')].find(solution => {
          const preceding = exercises.filter(exercise => exercise.compareDocumentPosition(solution) & Node.DOCUMENT_POSITION_FOLLOWING).at(-1)
          return preceding === named || preceding?.contains(named)
        })
      }
      const rectangle = () => {
        if (!selected?.isConnected) throw new Error('The selected callout is no longer available.')
        if (selected.querySelector('.callout-header.collapsed, .callout-header[aria-expanded="false"]'))
          throw new Error('Open the selected callout before marking it, then retry the answer.')
        const box = selected.getBoundingClientRect()
        const rect = { x: box.left + window.scrollX, y: box.top + window.scrollY, w: box.width, h: box.height }
        if (!Object.values(rect).every(Number.isFinite) || rect.w <= 0 || rect.h <= 0) throw new Error('The selected callout has no measurable rectangle; open it first.')
        return rect
      }
      const rect = rectangle()
      const { pdfs, ...snapshot } = await serialize(document, controller.signal, resourcesFactory, selected, message.carryPdfPages === true)
      if (controller.signal.aborted) throw new Error('Exercise preparation was cancelled or timed out.')
      const settled = rectangle()
      if (Object.keys(rect).some(key => Math.abs(rect[key] - settled[key]) > 1)) throw new Error('The selected callout moved while its copy was prepared; try again.')
      reply({ ok: true, snapshot, rect: settled, ...(pdfs?.length ? { pdfs } : {}) })
    } catch (error) {
      let detail = typeof error?.message === 'string' ? error.message : 'The selected exercise could not be prepared.'
      // Name a resource by its origin only: a path or query may carry a
      // credential. An address runs to whitespace (a path may hold
      // parentheses); trailing punctuation and a closing parenthesis are prose.
      detail = detail.replace(/https?:\/\/[^\s"'<>]+/gi, ref => {
        const trail = ref.match(/[.,;:!?)\]]+$/)?.[0] || ''
        try { return new URL(ref.slice(0, ref.length - trail.length)).origin + trail } catch { return '[resource]' + trail }
      })
      for (const key of ['token', 'classroomToken', 'access_token']) {
        const secret = new URL(window.location.href).searchParams.get(key)
        if (secret && (detail.includes(secret) || detail.includes(encodeURIComponent(secret)))) detail = 'Exercise preparation could not carry transport credentials.'
      }
      reply({ ok: false, error: detail.slice(0, 1000) })
    } finally { window.clearTimeout(timer); active = null }
  }
  window.addEventListener('message', receive)
}

/** One admitted request per isolated frame; no persistent message registry. */
export function installPrivatePageCapture(policy, serialize, resourcesFactory, sameIdentity) {
  const controller = new AbortController()
  let used = false
  const stop = () => { controller.abort(); window.removeEventListener('message', receive) }
  window.addEventListener('pagehide', stop, { once: true })
  async function receive(event) {
    const message = event.data
    if (event.source !== window.parent || !policy.parentOrigins.includes(event.origin)
      || !message || message.type !== 'tlda-private-page-capture' || message.version !== 1
      || typeof message.requestId !== 'string' || !/^[0-9a-f-]{36}$/i.test(message.requestId)) return
    if (used) return
    used = true
    window.removeEventListener('message', receive)
    const reply = value => { if (!controller.signal.aborted) event.source.postMessage({ type: 'tlda-private-page-captured', version: 1, requestId: message.requestId, identity: policy.identity, ...value }, event.origin) }
    try {
      if (!sameIdentity(message.identity, policy.identity)) throw new Error('The submitted page changed after the export was prepared.')
      const snapshot = await serialize(document, controller.signal, resourcesFactory)
      reply({ ok: true, snapshot })
    } catch (error) {
      let detail = typeof error?.message === 'string' ? error.message : 'The submitted page could not be captured completely.'
      // Report the failed stage by origin only: a path or query may carry a
      // credential. An address runs to whitespace (a path may hold
      // parentheses); trailing punctuation and a closing parenthesis are prose.
      detail = detail.replace(/https?:\/\/[^\s"'<>]+/gi, ref => {
        const trail = ref.match(/[.,;:!?)\]]+$/)?.[0] || ''
        try { return new URL(ref.slice(0, ref.length - trail.length)).origin + trail } catch { return '[resource]' + trail }
      })
      for (const key of ['token', 'classroomToken', 'access_token']) {
        const secret = new URL(window.location.href).searchParams.get(key)
        if (secret && (detail.includes(secret) || detail.includes(encodeURIComponent(secret)))) detail = 'The submitted page could not be captured without transport credentials.'
      }
      reply({ ok: false, error: detail.slice(0, 1000) })
    }
    finally { stop(); window.removeEventListener('pagehide', stop) }
  }
  window.addEventListener('message', receive)
}
