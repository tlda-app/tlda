/**
 * Explicit-only `.step-cue` inline affordance and slide/fragment outline
 * extraction for Reveal decks (`tlda-deck-extent`).
 *
 * Product rules (Skip, 2026-11-12):
 * 1. Explicit-only `.step-cue`:
 *    - `[words]{.step-cue data-label="label"}`, the one syntax slides and
 *      chapters share: on a slide the words are ordinary text and nothing
 *      else is drawn; the label belongs to the chapter's margin. With no
 *      words, `[]{.step-cue data-label="label"}` renders `› label`, and an
 *      empty label a bare `›`. Without `data-label` the older forms below
 *      still hold.
 *    - Empty `[]{.step-cue}` renders a subtle muted `›`.
 *    - Explicit `[Simulation]{.step-cue}` renders `› Simulation`.
 *    - Zero layout width (`display: inline-block; width: 0; overflow: visible;
 *      white-space: nowrap; vertical-align: baseline;`) with an overflowing
 *      inner `.step-cue-label` (`padding-left: 0.35em; white-space: nowrap;
 *      pointer-events: auto;`) so adding a `.step-cue` at the end of a line
 *      contributes 0px to line-box width and never causes text wrapping.
 *    - Clicking/tapping `.step-cue` stops propagation and goes to the cue's own
 *      place (`stepCueTarget`): its slide at its fragment step. A cue on a
 *      slide with no fragments calls `Reveal.next()`.
 *    - Associated fragment hiding: locates the next `.fragment` in document
 *      order on the same `<section>` slide. When that `.fragment` has `.visible`
 *      (checked on `ready`, `slidechanged`, `fragmentshown`, `fragmenthidden`),
 *      sets `data-cue-satisfied="true"` (`opacity: 0; pointer-events: none;`),
 *      and restores it if the presenter steps back (`fragmenthidden`). If no
 *      `.fragment` follows on the same slide, the cue stays subtly visible as
 *      a next-slide cue.
 *    - Hidden in `@media print` and `.print-pdf`.
 *
 * 2. Slide & fragment outline metadata (`extractDeckSlideOutline`):
 *    - `title`: clean heading text from `h1, h2` (stripping `.step-cue`,
 *      `.katex-mathml`, `.MJX_Assistive_MathML`, `mjx-assistive-mml` and
 *      collapsing whitespace; `""` when titleless).
 *    - `isSection`: `true` when `index > 0` and the slide is a `#` section
 *      divider (`el.classList.contains('title-slide')` or has `h1` without `h2`).
 *    - `fragments`: ordered unique fragment steps (`1..total`), grouping
 *      `.fragment` elements on that slide in the exact same order/grouping as
 *      `getVisibleFragmentCount()` (`data-fragment-index` vs `auto-i`), with
 *      `{ step: number, title: string | null }` where `title` comes from
 *      `data-fragment-title` or `fragment-title` on any `.fragment` in that step.
 */

export const STEP_CUE_CSS = [
  '.reveal .step-cue, .step-cue {',
  '  display: inline-block;',
  '  width: 0;',
  '  max-width: 0;',
  '  overflow: visible;',
  '  white-space: nowrap;',
  '  vertical-align: baseline;',
  '  position: relative;',
  '  pointer-events: auto;',
  '  user-select: none;',
  '  -webkit-user-select: none;',
  '  transition: opacity 0.18s ease;',
  '}',
  '.reveal .step-cue > .step-cue-label, .step-cue > .step-cue-label {',
  '  display: inline-block;',
  '  padding-left: 0.35em;',
  '  white-space: nowrap;',
  '  font-size: 0.72em;',
  '  font-weight: 400;',
  '  line-height: 1;',
  '  letter-spacing: 0.01em;',
  '  color: currentColor;',
  '  opacity: 0.34;',
  '  cursor: pointer;',
  '  pointer-events: auto;',
  '  transition: opacity 0.15s ease;',
  '}',
  '.reveal .step-cue > .step-cue-label:hover, .step-cue > .step-cue-label:hover {',
  '  opacity: 0.65;',
  '}',
  '.reveal .step-cue[data-step-cue-words], .step-cue[data-step-cue-words] { display: none !important; }',
  '.step-cue-position { padding-left: 0.3em; font-size: 0.75em; font-variant-numeric: tabular-nums; opacity: 0.8; }',
  '.reveal .step-cue[data-cue-satisfied="true"], .step-cue[data-cue-satisfied="true"],',
  '.reveal .step-cue[data-cue-satisfied="true"] > .step-cue-label, .step-cue[data-cue-satisfied="true"] > .step-cue-label {',
  '  opacity: 0 !important;',
  '  pointer-events: none !important;',
  '  cursor: default !important;',
  '}',
  // A cue placed at the end of a display equation's line sits inside KaTeX's
  // box; it keeps the slide's own font rather than KaTeX's.
  '.katex .step-cue { font-family: var(--r-main-font, inherit); font-style: normal; }',
  '@media print {',
  '  .reveal .step-cue, .step-cue { display: none !important; }',
  '}',
  '.print-pdf .step-cue, .reveal.print-pdf .step-cue, html.print-pdf .step-cue, body.print-pdf .step-cue {',
  '  display: none !important;',
  '}',
].join('\n')

export const SLIDE_STEP_CUE_STYLE = `
<style id="tlda-deck-step-cue-css">
${STEP_CUE_CSS}
</style>
`

export function extractDeckSlideOutline(el, index) {
  var idx = typeof index === 'number' ? index : 0
  if (!el || typeof el.querySelector !== 'function') {
    return { title: '', isSection: false, fragments: [] }
  }

  var heading = el.querySelector('h1, h2')
  var title = ''
  if (heading) {
    if (typeof heading.cloneNode === 'function') {
      var clone = heading.cloneNode(true)
      if (clone && typeof clone.querySelectorAll === 'function') {
        var stripped = clone.querySelectorAll('.step-cue, .katex-mathml, .MJX_Assistive_MathML, mjx-assistive-mml')
        for (var si = 0; si < stripped.length; si++) {
          // A labelled cue's words are heading text; before the cue runtime
          // moves them out they are still inside it.
          var keep = stripped[si] && stripped[si].hasAttribute && stripped[si].hasAttribute('data-label')
            && stripped[si].getAttribute('data-step-cue-ready') !== '1' && stripped[si].ownerDocument
          if (keep) stripped[si].replaceWith(stripped[si].ownerDocument.createTextNode(stripped[si].textContent || ''))
          else if (stripped[si] && typeof stripped[si].remove === 'function') stripped[si].remove()
          else if (stripped[si] && stripped[si].parentNode) stripped[si].parentNode.removeChild(stripped[si])
        }
      }
      title = String(clone.textContent || '').replace(/\s+/g, ' ').trim()
    } else {
      title = String(heading.textContent || '').replace(/\s+/g, ' ').trim()
    }
  }

  var hasTitleSlideClass = !!(el.classList && typeof el.classList.contains === 'function' && el.classList.contains('title-slide'))
  var hasH1WithoutH2 = !!(el.querySelector('h1') && !el.querySelector('h2'))
  var isSection = idx > 0 && (hasTitleSlideClass || hasH1WithoutH2)

  var fragNodes = typeof el.querySelectorAll === 'function' ? el.querySelectorAll('.fragment') : []
  var groupOrder = []
  var groupByKey = Object.create(null)
  for (var i = 0; i < fragNodes.length; i++) {
    var frag = fragNodes[i]
    if (!frag || typeof frag.getAttribute !== 'function') continue
    var rawIdx = frag.getAttribute('data-fragment-index')
    var key = rawIdx !== null && rawIdx !== undefined ? 'idx:' + rawIdx : 'auto-' + i
    var group = groupByKey[key]
    if (!group) {
      group = { key: key, title: null }
      groupByKey[key] = group
      groupOrder.push(group)
    }
    if (group.title === null) {
      var rawTitle = frag.getAttribute('data-fragment-title')
      if (rawTitle === null || rawTitle === undefined || String(rawTitle).trim() === '') {
        rawTitle = frag.getAttribute('fragment-title')
      }
      if (rawTitle !== null && rawTitle !== undefined) {
        var cleaned = String(rawTitle).replace(/\s+/g, ' ').trim()
        if (cleaned) group.title = cleaned
      }
    }
  }

  var fragments = []
  for (var g = 0; g < groupOrder.length; g++) {
    fragments.push({ step: g + 1, title: groupOrder[g].title })
  }

  return { title: title, isSection: isSection, fragments: fragments }
}

export function enrichDeckExtentSlide(entry, el, index) {
  if (!entry || typeof entry !== 'object') return entry
  var outline = extractDeckSlideOutline(el, index)
  entry.title = outline.title
  entry.isSection = outline.isSection
  entry.fragments = outline.fragments
  return entry
}

export function findAssociatedFragment(cue) {
  if (!cue) return null
  var slide = typeof cue.closest === 'function' ? cue.closest('section') : null
  if (!slide) {
    var cur = cue.parentElement || cue.parentNode
    while (cur) {
      if (cur.nodeName && String(cur.nodeName).toLowerCase() === 'section') {
        slide = cur
        break
      }
      cur = cur.parentElement || cur.parentNode
    }
  }
  if (!slide || typeof slide.querySelectorAll !== 'function') return null

  var nodes = slide.querySelectorAll('.step-cue, .fragment')
  var seenCue = false
  for (var i = 0; i < nodes.length; i++) {
    var node = nodes[i]
    if (node === cue) {
      seenCue = true
      continue
    }
    if (!seenCue) continue
    var isFrag = !!(node.classList && typeof node.classList.contains === 'function' && node.classList.contains('fragment'))
    if (!isFrag) continue
    if (typeof cue.contains === 'function' && cue.contains(node)) continue
    if (typeof node.contains === 'function' && node.contains(cue)) continue
    return node
  }

  if (typeof cue.compareDocumentPosition === 'function') {
    var frags = slide.querySelectorAll('.fragment')
    for (var f = 0; f < frags.length; f++) {
      var candidate = frags[f]
      if (candidate === cue) continue
      if (typeof cue.contains === 'function' && cue.contains(candidate)) continue
      if (typeof candidate.contains === 'function' && candidate.contains(cue)) continue
      if (cue.compareDocumentPosition(candidate) & 4) return candidate
    }
  }
  return null
}

/**
 * Where a cue takes you: its slide, and the fragment step it stands for.
 * Clicked in order, a cue advanced one step -- so clicked out of order it
 * landed one past wherever the deck was, not at its own place (Skip,
 * 2026-12-01: "they're not putting you where you would expect"; "step cues
 * on fragments"). A cue's step is its associated fragment's (the next one
 * after it on its slide) when it has one; a cue written after the figure it
 * steps -- a list of cues under an r-stack -- has none, and is the k-th step
 * as the k-th cue on its slide, which is where clicking the cues in order
 * puts you. `fragment` is that step's Reveal fragment index. Null on a slide
 * with no fragments, where a cue still means the next slide.
 */
/**
 * The steps a cue targets, from `data-steps="-1,1,3"` (a cycling cue) or
 * `data-step="k"` (one step), numbered as chapters number them: k is the
 * state once fragment step k is shown, 0 being the first click, and -1 the
 * slide before any click. `steps="0-2"` is a range. Returned as the deck
 * counts clicks: k + 1, so -1 is 0, no fragment shown. Null for a cue that
 * names no step.
 */
export function stepCueSteps(cue) {
  var get = function (name) { return cue && typeof cue.getAttribute === 'function' ? cue.getAttribute(name) : null }
  var raw = get('data-steps') || get('steps') || get('data-step')
  if (raw === null || raw === undefined || String(raw).trim() === '') return null
  var steps = []
  var parts = String(raw).split(',')
  for (var i = 0; i < parts.length; i++) {
    var range = parts[i].trim().match(/^(-?\d+)(?:\s*-\s*(-?\d+))?$/)
    if (!range) continue
    var from = Number(range[1]), to = range[2] ? Number(range[2]) : from
    for (var n = Math.min(from, to); n <= Math.max(from, to); n++) if (n >= -1 && steps.indexOf(n + 1) < 0) steps.push(n + 1)
  }
  steps.sort(function (a, b) { return a - b })
  return steps.length ? steps : null
}

export function stepCueTarget(cue, reveal) {
  if (!cue || typeof cue.closest !== 'function') return null
  var slide = cue.closest('section')
  if (!slide || typeof slide.querySelectorAll !== 'function') return null
  var own = function (list) {
    var kept = []
    for (var i = 0; i < list.length; i++) if (list[i].closest('section') === slide) kept.push(list[i])
    return kept
  }
  var fragments = own(slide.querySelectorAll('.fragment'))
  var indices = []
  for (var f = 0; f < fragments.length; f++) {
    var raw = fragments[f].getAttribute('data-fragment-index')
    var value = raw === null || raw === '' ? f : Number(raw)
    if (indices.indexOf(value) < 0) indices.push(value)
  }
  if (!indices.length) return null
  indices.sort(function (a, b) { return a - b })
  var rev = reveal || (typeof window !== 'undefined' && window.Reveal) || null
  var at = rev && typeof rev.getIndices === 'function' ? rev.getIndices(slide) : null
  var place = { indexh: at && typeof at.h === 'number' ? at.h : null, indexv: at && typeof at.v === 'number' ? at.v : 0 }
  // A cycling cue (Skip, 2026-12-01: "sample sample sample + add mean ...
  // click cues that cycle through these options"; "it should cycle"): each
  // click goes to its next listed step after the one the slide shows, and
  // past its last step -- or with the slide already past its run -- wraps to
  // its first.
  // The shown step is read from the slide's visible fragments, so Back, or
  // another cue, leaves it right.
  var steps = stepCueSteps(cue)
  if (steps) {
    var listed = []
    for (var l = 0; l < steps.length; l++) if (steps[l] <= indices.length) listed.push(steps[l])
    if (!listed.length) return null
    var shown = 0
    for (var v = 0; v < indices.length; v++) {
      for (var g = 0; g < fragments.length; g++) {
        var gRaw = fragments[g].getAttribute('data-fragment-index')
        var gIndex = gRaw === null || gRaw === '' ? g : Number(gRaw)
        if (gIndex === indices[v] && fragments[g].classList.contains('visible')) { shown = v + 1; break }
      }
    }
    var reached = 0
    var next = listed[0]
    for (var c = 0; c < listed.length; c++) {
      if (listed[c] <= shown) reached = c + 1
      else { next = listed[c]; break }
    }
    // Click 0 is the slide before any fragment, which Reveal reaches at fragment -1.
    return { indexh: place.indexh, indexv: place.indexv, step: next, fragment: next === 0 ? -1 : indices[next - 1], position: reached, count: listed.length, shown: shown }
  }
  var step = 0
  var assoc = findAssociatedFragment(cue)
  if (assoc && assoc.closest('section') === slide) {
    var assocRaw = assoc.getAttribute('data-fragment-index')
    var assocIndex = assocRaw === null || assocRaw === '' ? fragments.indexOf(assoc) : Number(assocRaw)
    step = indices.indexOf(assocIndex) + 1
  }
  if (step < 1) step = Math.min(own(slide.querySelectorAll('.step-cue')).indexOf(cue) + 1, indices.length)
  if (step < 1) return null
  return { indexh: place.indexh, indexv: place.indexv, step: step, fragment: indices[step - 1] }
}

export function syncStepCues(root) {
  var scope = root || (typeof document !== 'undefined' ? document : null)
  if (!scope || typeof scope.querySelectorAll !== 'function') return
  var cues = scope.querySelectorAll('.step-cue')
  for (var i = 0; i < cues.length; i++) {
    var cue = cues[i]
    // Multi-step cycling cues stay clickable past their end; a single-step
    // explicit `steps="1"` cue is a targeted one-shot cue and marks satisfied
    // once its target step has been reached.
    var steps = stepCueSteps(cue)
    var satisfied = false
    if (steps) {
      var target = stepCueTarget(cue)
      if (target && target.count === 1) {
        // A one-step cue is done once its step is reached; a cue back to the
        // slide's start (-1) only while the slide is there.
        satisfied = target.step === 0 ? target.shown === 0 : target.position >= 1
      }
    } else {
      var assoc = findAssociatedFragment(cue)
      satisfied = !!(assoc && assoc.classList && typeof assoc.classList.contains === 'function' && assoc.classList.contains('visible'))
    }
    if (satisfied) {
      cue.setAttribute('data-cue-satisfied', 'true')
    } else if (typeof cue.removeAttribute === 'function') {
      cue.removeAttribute('data-cue-satisfied')
    }
  }
}

/**
 * Put a cue written after display math at the end of the equation's line.
 *
 * Pandoc keeps `$$…$$ [Next]{.step-cue}` in one paragraph, and the display
 * equation is a block, so the zero-width cue started a line of its own at the
 * left margin (measured: 616 px left of the equation's end, one line below).
 * A CSS layout of the paragraph cannot fix it without also moving text written
 * before the equation, so the cue is moved instead: into KaTeX's rendered line,
 * after its last box. It keeps zero width, so the equation stays centred, and
 * nothing else in the paragraph moves. KaTeX renders after the page loads, so
 * this runs on every sync and acts once the equation exists; a cue whose
 * equation has not rendered yet is left where it is until the next sync.
 */
export function placeDisplayMathCues(scope) {
  if (!scope || typeof scope.querySelectorAll !== 'function') return
  var cues = scope.querySelectorAll('.step-cue')
  for (var i = 0; i < cues.length; i++) {
    var cue = cues[i]
    if (cue.getAttribute('data-step-cue-placed') === 'display-math') continue
    var prev = cue.previousSibling
    while (prev && prev.nodeType === 3 && !/\S/.test(prev.textContent || '')) prev = prev.previousSibling
    if (!prev || prev.nodeType !== 1 || !prev.classList || !prev.classList.contains('math') || !prev.classList.contains('display')) continue
    var line = typeof prev.querySelector === 'function' ? prev.querySelector('.katex-display .katex-html') : null
    if (!line) continue
    line.appendChild(cue)
    cue.setAttribute('data-step-cue-placed', 'display-math')
  }
}

export function initStepCues(root, reveal) {
  var scope = root || (typeof document !== 'undefined' ? document : null)
  if (!scope || typeof scope.querySelectorAll !== 'function') return
  var doc = scope.ownerDocument || (scope.createElement ? scope : (typeof document !== 'undefined' ? document : null))
  var cues = scope.querySelectorAll('.step-cue')
  for (var i = 0; i < cues.length; i++) {
    ;(function (cue) {
      if (cue.getAttribute('data-step-cue-ready') !== '1') {
        var raw
        if (cue.hasAttribute('data-label')) {
          // `[words]{.step-cue data-label="label"}`, the syntax slides share
          // with chapters: the words move out in front of the cue and read as
          // ordinary text, and a cue that had words draws nothing on the slide.
          // Without words it is its marker, `› label`.
          raw = String(cue.getAttribute('data-label') || '').replace(/\s+/g, ' ').trim()
          if (/\S/.test(cue.textContent || '')) cue.setAttribute('data-step-cue-words', '1')
          while (cue.firstChild && cue.parentNode) cue.parentNode.insertBefore(cue.firstChild, cue)
        } else {
          // `[Label]{.step-cue}`: the words are the label.
          raw = String(cue.textContent || '').replace(/\s+/g, ' ').trim()
        }
        if (raw.charAt(0) === '›') raw = raw.slice(1).trim()
        cue.setAttribute('data-step-cue-ready', '1')
        cue.setAttribute('data-step-cue-explicit', raw)
        var labelText = raw ? '› ' + raw : '›'
        if (cue.getAttribute('data-step-cue-words') === '1') {
          cue.textContent = ''
        } else if (doc && typeof doc.createElement === 'function') {
          cue.textContent = ''
          var label = doc.createElement('span')
          label.className = 'step-cue-label'
          label.textContent = labelText
          cue.appendChild(label)
        } else {
          cue.textContent = labelText
        }
      }
      var target = stepCueTarget(cue, reveal)
      if (target) {
        if (target.indexh !== null) cue.setAttribute('data-cue-indexh', String(target.indexh))
        cue.setAttribute('data-cue-indexv', String(target.indexv))
        cue.setAttribute('data-cue-step', String(target.step))
        cue.setAttribute('data-cue-fragment', String(target.fragment))
      }
      // A multi-step cycling cue says where it is in its run: "2/3" once it has started.
      // Single-step `steps="1"` cues do not render a "1/1" position badge.
      if (target && target.count > 1) {
        var labelEl = typeof cue.querySelector === 'function' ? cue.querySelector('.step-cue-label') : null
        if (labelEl && doc && typeof doc.createElement === 'function') {
          var pos = labelEl.querySelector('.step-cue-position')
          if (!pos) {
            pos = doc.createElement('span')
            pos.className = 'step-cue-position'
            labelEl.appendChild(pos)
          }
          pos.textContent = target.position > 0 ? target.position + '/' + target.count : ''
        }
      }
      if (cue.getAttribute('data-step-cue-bound') !== '1') {
        cue.setAttribute('data-step-cue-bound', '1')
        var stopOnly = function (ev) {
          if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation()
        }
        if (typeof cue.addEventListener === 'function') {
          cue.addEventListener('pointerdown', stopOnly)
          cue.addEventListener('touchstart', stopOnly, { passive: true })
          cue.addEventListener('click', function (ev) {
            if (cue.getAttribute('data-cue-satisfied') === 'true') return
            if (ev && typeof ev.preventDefault === 'function') ev.preventDefault()
            if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation()
            var rev = reveal || (typeof window !== 'undefined' && window.Reveal) || (typeof Reveal !== 'undefined' ? Reveal : null)
            // To the cue's own place, not one step past wherever the deck is.
            var to = stepCueTarget(cue, rev)
            if (to && to.indexh !== null && rev && typeof rev.slide === 'function') rev.slide(to.indexh, to.indexv, to.fragment)
            else if (rev && typeof rev.next === 'function') rev.next()
          })
        }
      }
    })(cues[i])
  }
  placeDisplayMathCues(scope)
  syncStepCues(scope)
}

export function installDeckStepCues(doc, reveal) {
  var targetDoc = doc || (typeof document !== 'undefined' ? document : null)
  if (!targetDoc) return
  if (typeof targetDoc.getElementById === 'function' && !targetDoc.getElementById('tlda-step-cue-style')) {
    if (typeof targetDoc.createElement === 'function') {
      var style = targetDoc.createElement('style')
      style.id = 'tlda-step-cue-style'
      style.textContent = STEP_CUE_CSS
      var head = targetDoc.head || targetDoc.documentElement || targetDoc.body
      if (head && typeof head.appendChild === 'function') head.appendChild(style)
    }
  }
  var rev = reveal || (typeof window !== 'undefined' && window.Reveal) || (typeof Reveal !== 'undefined' ? Reveal : null)
  // The app's canvas captures a cue's click before this page does, and asks
  // the same question at that moment: where does this cue go now?
  var view = targetDoc.defaultView || (typeof window !== 'undefined' ? window : null)
  if (view) view.__tldaStepCueTarget = function (cue) { return stepCueTarget(cue, rev) }
  initStepCues(targetDoc, rev)
  if (rev && typeof rev.on === 'function' && !rev.__tldaStepCuesBound) {
    rev.__tldaStepCuesBound = true
    var sync = function () {
      initStepCues(targetDoc, rev)
    }
    rev.on('ready', sync)
    rev.on('slidechanged', sync)
    rev.on('fragmentshown', sync)
    rev.on('fragmenthidden', sync)
  }
}

export const DECK_STEP_CUE_RUNTIME_JS = [
  'var STEP_CUE_CSS = ' + JSON.stringify(STEP_CUE_CSS) + ';',
  extractDeckSlideOutline.toString(),
  enrichDeckExtentSlide.toString(),
  findAssociatedFragment.toString(),
  stepCueSteps.toString(),
  stepCueTarget.toString(),
  syncStepCues.toString(),
  placeDisplayMathCues.toString(),
  initStepCues.toString(),
  installDeckStepCues.toString(),
].join('\n')
