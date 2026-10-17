/** Runs inside the document, before Quarto interprets its first OJS cells. */
export function installHtmlHotUpdate(win, source) {
  if (win.__tldaHtmlUpdate) return
  const doc = win.document
  let baseline = source
  let runtime = null
  let trackingFailed = false
  const cells = new Map()
  const pending = new Set()
  let updating = Promise.resolve()
  const rootFor = d => d.querySelector('.reveal .slides') || d.querySelector('main.content, main, article')
  function handles(value, out = []) {
    if (Array.isArray(value)) value.forEach(v => handles(v, out))
    else if (value && typeof value.delete === 'function') out.push(value)
    else if (value != null) throw new Error('OJS interpreter did not return variable handles')
    return out
  }
  function observeOjs(rt) {
    if (runtime) return
    runtime = rt
    // Keep the public Variable handles returned by interpretation, including
    // anonymous/viewof/mutable variables. No Observable _scope lookup is needed.
    const interpret = rt.interpret
    rt.interpret = function (source, cellName, inline) {
      const result = interpret.call(this, source, cellName, inline)
      const tracked = Promise.resolve(result).then(value => {
        try { cells.set(cellName, { source, inline, variables: handles(value) }) }
        catch { trackingFailed = true }
        return value
      })
      pending.add(tracked)
      tracked.then(() => pending.delete(tracked), () => { pending.delete(tracked); trackingFailed = true })
      return tracked
    }
  }
  function regionKey(node, index) { return node.id || `@${index}:${node.tagName}` }
  function regions(d) {
    const root = rootFor(d)
    return root && [...root.children].map((node, index) => ({ key: regionKey(node, index), node }))
  }
  function find(d, id) { return id ? d.getElementById(id) : null }
  function callKey(call) { return JSON.stringify([call.methodName, call.source, !!call.inline]) }
  function anchorAt(y) {
    const root = rootFor(doc)
    if (!root) return null
    const options = [...root.querySelectorAll('[id], p, li, h1, h2, h3, h4')]
      .filter(n => n.getBoundingClientRect().height > 0 && n.textContent.trim())
    options.sort((a, b) => Math.abs(a.getBoundingClientRect().top - y) - Math.abs(b.getBoundingClientRect().top - y))
    const node = options[0]
    return node ? { id: node.id, text: node.textContent, tag: node.tagName, top: node.getBoundingClientRect().top } : null
  }
  function anchorDelta(anchor) {
    if (!anchor) return 0
    const byId = find(doc, anchor.id)
    const node = byId?.textContent === anchor.text ? byId
      : [...(rootFor(doc)?.querySelectorAll(anchor.tag) || [])].find(n => n.textContent === anchor.text)
    return node ? node.getBoundingClientRect().top - anchor.top : 0
  }
  async function applyNow(html, { isCurrent = () => true, anchorY = 0 } = {}) {
    if (!baseline || trackingFailed) return { applied: false }
    const next = new win.DOMParser().parseFromString(html, 'text/html')
    const snapshot = next.getElementById('tlda-hot-update-source')
    if (!snapshot) return { applied: false }
    let nextSource
    try { nextSource = JSON.parse(snapshot.textContent) } catch { return { applied: false } }
    const liveRoot = rootFor(doc)
    if (!liveRoot || baseline.shellHash !== nextSource.shellHash) return { applied: false }
    const oldRegions = baseline.regions, newRegions = regions(next)
    const scrollDeck = !!liveRoot.querySelector('.scroll-page')
    // Reveal scroll view owns wrappers and retains references to each section.
    // Patch their contents in place; structural deck edits use a fresh frame.
    const liveRegions = scrollDeck ? oldRegions.map(r => ({ node: find(doc, r.key) })) : regions(doc)
    if (!oldRegions || !newRegions || !liveRegions || oldRegions.length !== liveRegions.length) return { applied: false }
    if (scrollDeck && (JSON.stringify(oldRegions.map(r => [r.key, r.attributes])) !== JSON.stringify(nextSource.regions.map(r => [r.key, r.attributes]))
      || liveRegions.some(r => !r.node || !liveRoot.contains(r.node)))) return { applied: false }
    const oldByKey = new Map(oldRegions.map((r, i) => [r.key, { ...r, live: liveRegions[i].node }]))
    if (oldByKey.size !== oldRegions.length || new Set(newRegions.map(r => r.key)).size !== newRegions.length) return { applied: false }
    const oldCalls = baseline.calls, newCalls = nextSource.calls
    const quiet = calls => JSON.stringify(calls.filter(c => c.methodName !== 'interpret' && c.methodName !== 'interpretLenient'))
    if (quiet(oldCalls) !== quiet(newCalls)) return { applied: false }
    await Promise.all([...pending])
    if (trackingFailed || !isCurrent()) return { applied: false }
    const unused = new Set(oldCalls.filter(c => c.cellName))
    const preserved = []
    const changedCalls = []
    for (const call of newCalls.filter(c => c.cellName)) {
      const previous = [...unused].find(c => callKey(c) === callKey(call))
      const record = previous && cells.get(previous.cellName)
      const target = previous && find(doc, previous.cellName)
      const fresh = find(next, call.cellName)
      if (previous && record && target && fresh) {
        unused.delete(previous)
        preserved.push({ previous, call, record, target, fresh })
      } else changedCalls.push(call)
    }
    if ((oldCalls.some(c => c.cellName) || changedCalls.length) && !runtime) return { applied: false }
    if ([...unused].some(c => !cells.has(c.cellName))) return { applied: false }
    const replacements = newRegions.map(r => {
      const old = oldByKey.get(r.key)
      return { ...r, old, changed: !old || old.hash !== nextSource.regions.find(n => n.key === r.key)?.hash }
    })
    const kept = new Set(preserved.map(p => p.target))
    const islands = []
    // Unchanged non-OJS execution cells (webR and HTML widgets) remain live.
    // A changed one needs its own runtime protocol, so use buffered replacement.
    for (const old of oldRegions) {
      const replacement = replacements.find(r => r.key === old.key)
      if (replacement && !replacement.changed) continue
      for (const cell of oldByKey.get(old.key).live.querySelectorAll('.cell')) {
        if (cell.querySelector('[id^="ojs-cell-"]')) continue
        const live = find(doc, cell.id), fresh = find(next, cell.id)
        if (live && fresh && baseline.cells[cell.id] && baseline.cells[cell.id] === nextSource.cells[cell.id]) {
          islands.push({ target: live, fresh })
          kept.add(live)
        } else if (cell.querySelector('script, canvas, input, select, textarea, iframe, video, audio')) return { applied: false }
      }
      const live = oldByKey.get(old.key)?.live
      for (const interactive of live?.querySelectorAll('canvas, input, select, textarea, iframe, video, audio, button, details, [data-bs-toggle], .quarto-xref, .footnote-ref, .code-annotation-anchor, .lightbox, .html-widget') || []) {
        if (![...kept].some(n => n === interactive || n.contains(interactive))) return { applied: false }
      }
    }
    // Do not insert scripts without running their lifecycle. OJS payloads live
    // outside the root; other executable additions require the buffered path.
    for (const r of replacements.filter(r => r.changed)) {
      // Quarto wires these controls at boot. Newly inserted controls need that
      // lifecycle too; copying markup alone would leave them inert.
      for (const interactive of r.node.querySelectorAll('button, [data-bs-toggle], .quarto-xref, .footnote-ref, .code-annotation-anchor, .lightbox, .html-widget')) {
        if (!islands.some(i => i.fresh.contains(interactive)) && !preserved.some(p => p.fresh.contains(interactive))) return { applied: false }
      }
      for (const s of r.node.querySelectorAll('script')) {
        if (!islands.some(i => i.fresh.contains(s))) return { applied: false }
      }
    }
    if (!isCurrent()) return { applied: false }
    const anchor = anchorAt(typeof anchorY === 'function' ? anchorY() : anchorY)
    const nextCells = new Map()
    // Renumbered OJS targets retain the very same output DOM and variables.
    for (const p of preserved) {
      const region = replacements.find(r => r.node.contains(p.fresh))
      if (region?.changed) { p.target.id = p.call.cellName; p.fresh.replaceWith(p.target) }
      nextCells.set(p.call.cellName, p.record)
    }
    for (const i of islands) i.fresh.replaceWith(i.target)
    for (const previous of unused) for (const variable of cells.get(previous.cellName).variables) variable.delete()
    cells.clear()
    for (const [key, value] of nextCells) cells.set(key, value)
    const changedNodes = []
    // Move the existing regions into the new order; untouched regions never
    // leave the live document, so their widgets and event handlers survive.
    if (scrollDeck) {
      for (const r of replacements.filter(r => r.changed)) {
        r.old.live.replaceChildren(...r.node.childNodes)
        changedNodes.push(r.old.live)
      }
    } else {
      let cursor = liveRoot.firstElementChild
      for (const r of replacements) {
        const node = r.changed ? doc.adoptNode(r.node) : r.old.live
        if (node !== cursor) liveRoot.insertBefore(node, cursor)
        else cursor = cursor.nextElementSibling
        if (r.changed) changedNodes.push(node)
      }
      const wanted = new Set(replacements.map(r => r.changed ? r.node : r.old.live))
      for (const child of [...liveRoot.children]) if (!wanted.has(child)) child.remove()
    }
    // Keep the unexecuted source snapshot, not the now-live/mutating nodes.
    baseline = nextSource
    try {
      for (const call of changedCalls) await runtime.interpret(call.source, call.cellName, call.inline)
      if (trackingFailed) return { applied: false }
      // Reveal owns geometry, while the parent continues to own navigation.
      win.Reveal?.sync?.()
      if (win.MathJax?.typesetPromise) await win.MathJax.typesetPromise(changedNodes)
      else if (win.MathJax?.Hub) win.MathJax.Hub.Queue(['Typeset', win.MathJax.Hub, liveRoot])
      for (const node of changedNodes) {
        if (!win.matchMedia?.('(prefers-reduced-motion: reduce)').matches) node.animate?.(
          [{ backgroundColor: 'rgba(255, 205, 85, .22)' }, { backgroundColor: 'transparent' }],
          { duration: 900, easing: 'ease-out' })
      }
      win.postMessage({ type: 'tlda-request-figures' }, win.location.origin)
      return { applied: true, changed: changedNodes.length, anchorDelta: anchorDelta(anchor) }
    } catch (error) {
      // The host retains this frame until a complete replacement is ready.
      // Further in-place updates are refused after a partially interpreted cell.
      trackingFailed = true
      return { applied: false, error: String(error) }
    }
  }
  function apply(html, options) {
    const result = updating.then(() => applyNow(html, options))
    updating = result.catch(() => {})
    return result
  }
  win.__tldaHtmlUpdate = { observeOjs, apply, anchorAt, anchorDelta }
}
