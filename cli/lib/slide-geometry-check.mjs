import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { pictureLayoutRelations } from '../../shared/frame-text.mjs'

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
}

function findStaticServeRoot(htmlFilePath) {
  const absHtml = path.resolve(htmlFilePath)
  const htmlDir = path.dirname(absHtml)
  let current = htmlDir
  let projectRoot = null
  for (let depth = 0; depth < 5; depth++) {
    if (
      fs.existsSync(path.join(current, '_quarto.yml')) ||
      fs.existsSync(path.join(current, '_quarto.yaml')) ||
      fs.existsSync(path.join(current, '.git'))
    ) {
      projectRoot = current
      break
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  if (projectRoot) return projectRoot
  const oneUp = path.dirname(htmlDir)
  return oneUp && oneUp !== '/' ? oneUp : htmlDir
}

export async function startEphemeralStaticServer(htmlFilePath) {
  const absHtml = path.resolve(htmlFilePath)
  if (!fs.existsSync(absHtml) || !fs.statSync(absHtml).isFile()) {
    throw new Error(`Slide HTML file not found at ${absHtml} (observed at ${new Date().toISOString()})`)
  }
  const rootDir = findStaticServeRoot(absHtml)
  const relHtml = path.relative(rootDir, absHtml).split(path.sep).join('/')

  const server = http.createServer((req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
      const decodedPath = decodeURIComponent(reqUrl.pathname)
      const normalizedRel = decodedPath.replace(/^\/+/, '')
      const candidatePath = path.resolve(rootDir, normalizedRel)
      if (!candidatePath.startsWith(rootDir + path.sep) && candidatePath !== rootDir) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Forbidden')
        return
      }
      let stat = null
      try {
        stat = fs.statSync(candidatePath)
      } catch {
        stat = null
      }
      if (!stat || !stat.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Not found')
        return
      }
      const ext = path.extname(candidatePath).toLowerCase()
      const contentType = MIME_TYPES[ext] || 'application/octet-stream'
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'no-store',
      })
      fs.createReadStream(candidatePath).pipe(res)
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end(String(err?.message || err))
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  const encodedRel = relHtml.split('/').map(encodeURIComponent).join('/')
  const url = `http://127.0.0.1:${port}/${encodedRel}`

  return {
    url,
    rootDir,
    port,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

export function parseSlideFilter(spec) {
  if (spec == null || spec === '') return null
  if (typeof spec === 'number' && Number.isInteger(spec)) return new Set([spec])
  if (Array.isArray(spec)) return new Set(spec.map(Number).filter(Number.isInteger))
  if (spec instanceof Set) return spec
  const out = new Set()
  for (const part of String(spec).split(',').map(s => s.trim()).filter(Boolean)) {
    const rangeMatch = part.match(/^(\d+)\s*-\s*(\d+)$/)
    if (rangeMatch) {
      const start = Number(rangeMatch[1])
      const end = Number(rangeMatch[2])
      for (let i = Math.min(start, end); i <= Math.max(start, end); i++) out.add(i)
    } else if (/^\d+$/.test(part)) {
      out.add(Number(part))
    } else {
      throw new Error(`Invalid slide selector "${part}" in "${spec}"`)
    }
  }
  return out.size ? out : null
}

/**
 * Browser-side function evaluated inside the page at each (slide, fragment) state.
 * Keep self-contained (no Node closures).
 */
function measureCurrentSlideInDom({ slideIndex1Based, domSectionIndex, frameIndex }) {
  const STEP_CUE_SELECTOR = '.step-cue'
  const INTRINSIC_GRAPHIC_TEXT = 'svg,canvas,.modebar,.plotly-notifier'
  const INTRINSIC_MATH_TEXT = 'math,.katex,.MathJax,.MathJax_Display,mjx-container'
  const RENDERED_MATH_SELECTOR = '.katex-display, .katex, .math.display, .MathJax, .MathJax_Display, mjx-container, math'
  const DISPLAY_MATH_SELECTOR = '.katex-display, .math.display, .MathJax_Display, mjx-container[display="true"], math[display="block"]'
  const ASSISTIVE_MATH_SELECTOR = 'mjx-assistive-mml, .MJX_Assistive_MathML, .katex-mathml'

  const allLeafSections = Array.from(
    document.querySelectorAll('.reveal .slides section, section.slide')
  ).filter(sec => !sec.querySelector('section'))

  const secIdx = Number.isInteger(domSectionIndex) ? domSectionIndex : slideIndex1Based - 1
  const root = allLeafSections[secIdx] ||
    (typeof window.Reveal !== 'undefined' && window.Reveal.getCurrentSlide ? window.Reveal.getCurrentSlide() : null) ||
    document.querySelector('.reveal .slides section.present') ||
    document.body

  // Stable identity of an element across fragment states of this slide.
  function domPathKey(el) {
    const parts = []
    for (let cur = el; cur && cur !== root; cur = cur.parentElement) {
      const parent = cur.parentElement
      parts.push(parent ? Array.prototype.indexOf.call(parent.children, cur) : 0)
    }
    return parts.reverse().join('.')
  }

  function isStepCue(el) {
    return Boolean(el && el.closest && el.closest(STEP_CUE_SELECTOR))
  }

  function breaksLayoutLine(element) {
    for (let current = element; current; current = current.parentElement) {
      const style = window.getComputedStyle(current)
      if (!style) break
      if (style.display === 'none' || style.contentVisibility === 'hidden') return false
      if (current === document.documentElement) break
    }
    return true
  }

  function isVisibleLayoutElement(element) {
    for (let current = element; current; current = current.parentElement) {
      if (current.matches && current.matches(ASSISTIVE_MATH_SELECTOR)) return false
      if (current.matches && current.matches('aside.notes, .notes, .discussion, .hidden')) return false
      if (current.classList && current.classList.contains('fragment')) {
        const cls = current.classList
        const isFadeOut = cls.contains('fade-out') && !cls.contains('fade-in-then-out')
        if (isFadeOut) {
          if (cls.contains('visible')) return false
        } else if (cls.contains('current-visible') || cls.contains('fade-in-then-out')) {
          if (!cls.contains('current-fragment')) return false
        } else if (!cls.contains('visible')) {
          return false
        }
      }
      const style = window.getComputedStyle(current)
      const opacity = parseFloat(style.opacity)
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.visibility === 'collapse' ||
        style.contentVisibility === 'hidden' ||
        opacity === 0
      ) {
        return false
      }
      if (current === root || current === document.documentElement) break
    }
    return true
  }

  function isIntrinsicGraphicText(owner) {
    const graphic = owner.closest && owner.closest(INTRINSIC_GRAPHIC_TEXT)
    if (!graphic) return false
    const math = owner.closest && owner.closest(INTRINSIC_MATH_TEXT)
    if (math && math.contains(graphic)) {
      const outerGraphic = math.parentElement && math.parentElement.closest(INTRINSIC_GRAPHIC_TEXT)
      if (!outerGraphic) return false
    }
    return true
  }

  function visibleDomText(element, excludeStepCue = true) {
    const values = []
    const mathWithVisibleText = new Set()
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
    let node
    while ((node = walker.nextNode())) {
      const owner = node.parentElement
      const value = String(node.textContent || '').replace(/\s+/g, ' ').trim()
      if (!value || !owner || isIntrinsicGraphicText(owner) || !isVisibleLayoutElement(owner)) continue
      if (excludeStepCue && isStepCue(owner)) continue
      const range = document.createRange()
      range.selectNodeContents(node)
      if (!Array.from(range.getClientRects()).some(r => r.width > 0.5 && r.height > 0.5)) continue
      values.push(value)
      for (let current = owner; current; current = current.parentElement) {
        if (current.matches && current.matches(RENDERED_MATH_SELECTOR)) mathWithVisibleText.add(current)
        if (current === element) break
      }
    }
    return values.join(' ').replace(/\s+/g, ' ').trim()
  }

  function outerInlineMathContainer(element, block) {
    if (element.closest && element.closest(DISPLAY_MATH_SELECTOR)) return null
    if (block.matches && block.matches(DISPLAY_MATH_SELECTOR)) return null
    let container = null
    for (let current = element; current && current !== block; current = current.parentElement) {
      if (current.matches && current.matches(DISPLAY_MATH_SELECTOR)) return null
      if (current.matches && current.matches(RENDERED_MATH_SELECTOR)) container = current
    }
    return container
  }

  // Identify the slide title element (direct h1/h2 or .title on #title-slide)
  let slideTitleEl = null
  const directHeading = Array.from(root.children || []).find(
    ch => /^H[12]$/.test(String(ch.tagName || '').toUpperCase())
  )
  if (directHeading) {
    slideTitleEl = directHeading
  } else {
    const firstHeading = root.querySelector('h1, h2')
    if (firstHeading && !firstHeading.closest('aside, .aside, blockquote, .callout')) {
      slideTitleEl = firstHeading
    }
  }

  function isSlideTitleElement(el) {
    if (!slideTitleEl || !el) return false
    return el === slideTitleEl || slideTitleEl.contains(el)
  }

  // Measure words and lines for a block element, excluding .step-cue
  function measureBlockLines(block, isTitle = false) {
    if (!block || !isVisibleLayoutElement(block)) return null
    if (isStepCue(block)) return null
    if (block.closest('svg') || block.querySelector('svg:not(.katex svg):not(mjx-container svg)')) {
      if (!isTitle) return null
    }

    const listItemHasOwnParagraph =
      block.tagName === 'LI' &&
      Array.from(block.querySelectorAll('p')).some(p => p.closest('li') === block)

    const inlineMathContainers = []
    const inlineMathContainerSet = new Set()
    const mathCandidates = (block.matches && block.matches(RENDERED_MATH_SELECTOR) ? [block] : [])
      .concat(Array.from(block.querySelectorAll(RENDERED_MATH_SELECTOR)))
    for (const cand of mathCandidates) {
      if (isStepCue(cand)) continue
      const mathContainer = outerInlineMathContainer(cand, block)
      if (!mathContainer || inlineMathContainerSet.has(mathContainer) || !isVisibleLayoutElement(mathContainer)) continue
      if (isStepCue(mathContainer)) continue
      if (block.tagName === 'LI') {
        const mathLi = mathContainer.closest('li')
        if (mathLi && mathLi !== block) continue
        if (listItemHasOwnParagraph && mathContainer.closest('p')) continue
      }
      inlineMathContainerSet.add(mathContainer)
      inlineMathContainers.push(mathContainer)
    }

    // Segment walk: track authored line breaks (<br>) and block-level display math boundaries
    const segmentByNode = new Map()
    let authoredSegments = 0
    const segmentWalker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT)
    let segNode
    while ((segNode = segmentWalker.nextNode())) {
      const tag = String(segNode.tagName || '').toUpperCase()
      if (tag === 'BR') {
        if (breaksLayoutLine(segNode)) authoredSegments++
        continue
      }
      if (
        segNode !== block &&
        segNode.nodeType === Node.ELEMENT_NODE &&
        segNode.matches &&
        (segNode.matches(DISPLAY_MATH_SELECTOR) || segNode.matches('ul, ol, pre, table, blockquote, div.fragment'))
      ) {
        authoredSegments++
        continue
      }
      segmentByNode.set(segNode, authoredSegments)
    }
    function segmentOf(target) {
      const found = segmentByNode.get(target)
      return Number.isInteger(found) ? found : 0
    }

    const words = []
    const measuredInlineMath = new Set()
    function appendInlineMathWords(container) {
      if (!container || measuredInlineMath.has(container) || isStepCue(container)) return
      measuredInlineMath.add(container)
      const rects = Array.from(container.getClientRects ? container.getClientRects() : []).filter(
        r => r.width > 1 && r.height > 1 && Number.isFinite(r.top) && Number.isFinite(r.bottom)
      )
      if (!rects.length && container.getBoundingClientRect) {
        const box = container.getBoundingClientRect()
        if (box && box.width > 1 && box.height > 1 && Number.isFinite(box.top) && Number.isFinite(box.bottom)) {
          rects.push(box)
        }
      }
      if (!rects.length) return
      const mathText = visibleDomText(container, true) || '[math]'
      const seg = segmentOf(container)
      for (const rect of rects) {
        words.push({
          word: mathText,
          top: rect.top,
          bottom: rect.bottom,
          center: rect.top + rect.height / 2,
          height: rect.height,
          left: rect.left,
          right: rect.right,
          segment: seg,
        })
      }
    }

    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT)
    let node
    while ((node = walker.nextNode())) {
      const owner = node.parentElement
      if (!owner) continue
      if (isStepCue(owner)) continue
      const hidden = owner.closest('[aria-hidden="true"]')
      if (hidden && hidden !== root && !root.contains(hidden)) continue
      if (hidden && hidden !== root && hidden.matches && hidden.matches('.katex-html')) {
        // KaTeX puts aria-hidden="true" on .katex-html while .katex-mathml is clipped;
        // ownerMath below handles inline math via outerInlineMathContainer.
      } else if (hidden && hidden !== root) {
        continue
      }
      if (!isVisibleLayoutElement(owner)) continue
      if (owner.closest(DISPLAY_MATH_SELECTOR)) continue
      if (block.tagName === 'LI') {
        const ownerLi = owner.closest('li')
        if (ownerLi && ownerLi !== block) continue
        if (listItemHasOwnParagraph && owner.closest('p')) continue
      }
      const ownerMath = owner.closest(RENDERED_MATH_SELECTOR)
      if (ownerMath) {
        const inlineMathContainer = outerInlineMathContainer(ownerMath, block)
        if (inlineMathContainer && inlineMathContainerSet.has(inlineMathContainer)) {
          appendInlineMathWords(inlineMathContainer)
        }
        continue
      }

      const pattern = /\S+/g
      let match
      const textContent = node.textContent || ''
      while ((match = pattern.exec(textContent)) !== null) {
        const range = document.createRange()
        range.setStart(node, match.index)
        range.setEnd(node, match.index + match[0].length)
        const rects = Array.from(range.getClientRects()).filter(r => r.width > 0.5 && r.height > 0.5)
        if (!rects.length) continue
        // Use the union of rects for this word token on its primary baseline
        const r0 = rects[0]
        words.push({
          word: match[0],
          top: r0.top,
          bottom: r0.bottom,
          center: r0.top + r0.height / 2,
          height: r0.height,
          left: r0.left,
          right: r0.right,
          segment: segmentOf(node),
        })
      }
    }

    inlineMathContainers.forEach(appendInlineMathWords)
    if (!words.length) return null

    // Group words into visual lines
    const lines = []
    for (const w of words) {
      const line = lines.find(cand => {
        const maxH = Math.max(cand.height, w.height)
        const minH = Math.min(cand.height, w.height)
        const vOverlap = Math.min(cand.bottom, w.bottom) - Math.max(cand.top, w.top)
        return Math.abs(cand.center - w.center) < maxH * 0.55 || vOverlap > minH * 0.35
      })
      if (!line) {
        lines.push({
          top: w.top,
          bottom: w.bottom,
          center: w.center,
          height: w.height,
          words: [w],
        })
      } else {
        line.words.push(w)
        line.top = Math.min(line.top, w.top)
        line.bottom = Math.max(line.bottom, w.bottom)
        line.height = Math.max(line.height, w.height)
        line.center = (line.top + line.bottom) / 2
      }
    }

    for (const line of lines) {
      line.words.sort((a, b) => (a.left || 0) - (b.left || 0))
    }
    lines.sort((a, b) => a.center - b.center)

    const renderedLines = lines.map(l => l.words.map(w => w.word).join(' '))
    const reflowLines = []
    const breakBoundaries = []
    for (let i = 1; i < lines.length; i++) {
      let prevEndSeg = -1
      let currStartSeg = Infinity
      for (const w of lines[i - 1].words) {
        if (w.segment > prevEndSeg) prevEndSeg = w.segment
      }
      for (const w of lines[i].words) {
        if (w.segment < currStartSeg) currStartSeg = w.segment
      }
      const lastWordPrev = lines[i - 1].words[lines[i - 1].words.length - 1]?.word || ''
      const firstWordCurr = lines[i].words[0]?.word || ''
      const boundary = `${lastWordPrev} ↵ ${firstWordCurr}`
      if (isTitle || currStartSeg <= prevEndSeg) {
        reflowLines.push(i)
        breakBoundaries.push(boundary)
      }
    }

    const blockRect = block.getBoundingClientRect()
    const colEl = block.closest('.column')
    const colsEl = colEl ? colEl.closest('.columns') : null
    const allColsGroups = colsEl ? Array.from(root.querySelectorAll('.columns')) : []
    const colGroup = colsEl ? allColsGroups.indexOf(colsEl) + 1 : null
    const colSiblings = colsEl ? Array.from(colsEl.querySelectorAll(':scope > .column')) : []
    const colIndex = colEl && colSiblings.length > 0 ? colSiblings.indexOf(colEl) + 1 : null
    const isAsideOrCaption = Boolean(
      block.closest('aside, .aside, .footnotes, figcaption, .figure-caption, .caption')
    )
    const cloneWithoutDisplayMath = block.cloneNode(true)
    for (const dm of cloneWithoutDisplayMath.querySelectorAll(
      '.katex-display, .math.display, mjx-container[display="true"], .step-cue, .katex-mathml, mjx-assistive-mml, annotation, figure, .quarto-figure, img, svg, canvas, video, table, aside.notes, .notes'
    )) {
      dm.remove()
    }
    if (block.tagName === 'LI') {
      for (const sub of cloneWithoutDisplayMath.querySelectorAll('ul, ol')) {
        sub.remove()
      }
    }
    const nonDisplayMathText = String(cloneWithoutDisplayMath.textContent || '').replace(/\s+/g, ' ').trim()
    const isMathOnly = nonDisplayMathText.length === 0

    return {
      tag: block.tagName.toLowerCase(),
      id: block.id || null,
      isTitle,
      isAsideOrCaption,
      isMathOnly,
      wordsText: nonDisplayMathText,
      columnGroup: colGroup,
      columnIndex: colIndex,
      rect: blockRect
        ? {
            left: blockRect.left,
            right: blockRect.right,
            top: blockRect.top,
            bottom: blockRect.bottom,
            width: blockRect.width,
            height: blockRect.height,
          }
        : null,
      text: renderedLines.join(' '),
      lines: renderedLines,
      reflowLines,
      breakBoundaries,
    }
  }

  const titleMeasurement = slideTitleEl ? measureBlockLines(slideTitleEl, true) : null
  const headingText = titleMeasurement
    ? titleMeasurement.text
    : (slideTitleEl ? String(slideTitleEl.textContent || '').replace(/\s+/g, ' ').trim() : null)
  const headingTag = slideTitleEl ? slideTitleEl.tagName.toLowerCase() : null

  const candidateNodes = Array.from(root.querySelectorAll('h1, h2, h3, h4, li, p'))
  const blocks = []
  for (const node of candidateNodes) {
    if (node === slideTitleEl) {
      if (titleMeasurement) blocks.push({ ...titleMeasurement, domKey: domPathKey(node) })
      continue
    }
    if (isSlideTitleElement(node)) continue
    if (node.closest('.panel-tabset-tabby, [role="tablist"], nav')) continue
    if (node.tagName === 'P' && node.closest('li')) {
      const parentLi = node.closest('li')
      const liParagraphs = Array.from(parentLi.querySelectorAll('p')).filter(p => p.closest('li') === parentLi)
      if (liParagraphs.length === 1) continue
    }
    const measured = measureBlockLines(node, false)
    if (measured) blocks.push({ ...measured, domKey: domPathKey(node) })
  }

  const fnv1aHash = str => {
    let h = 0x811c9dc5
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i)
      h = Math.imul(h, 0x01000193)
    }
    return (h >>> 0).toString(16)
  }

  // Collect visible picture/figure bounding boxes for text-above-figure layout check
  // and per-click progression tracking.
  const pictures = []
  const picElements = Array.from(root.querySelectorAll('img, svg, canvas, video'))
  for (const picEl of picElements) {
    if (isStepCue(picEl) || !isVisibleLayoutElement(picEl)) continue
    if (!picEl.parentElement || !isVisibleLayoutElement(picEl.parentElement)) continue
    const tag = picEl.tagName.toLowerCase()
    if (tag === 'svg' && picEl.closest('.katex, .math, .MathJax, .MathJax_Display, mjx-container')) continue
    if (picEl.parentElement && picEl.parentElement.closest('svg')) continue
    const r = picEl.getBoundingClientRect()
    if (!r || r.width < 4 || r.height < 4) continue
    const colEl = picEl.closest('.column')
    const colsEl = colEl ? colEl.closest('.columns') : null
    const allColsGroups = colsEl ? Array.from(root.querySelectorAll('.columns')) : []
    const colGroup = colsEl ? allColsGroups.indexOf(colsEl) + 1 : null
    const colSiblings = colsEl ? Array.from(colsEl.querySelectorAll(':scope > .column')) : []
    const colIndex = colEl && colSiblings.length > 0 ? colSiblings.indexOf(colEl) + 1 : null
    const src = tag === 'img' ? (picEl.getAttribute('src') || picEl.getAttribute('data-src') || null) : null
    const mediaSignature =
      tag === 'img'
        ? `img:${src || ''}:${picEl.naturalWidth || 0}x${picEl.naturalHeight || 0}`
        : tag === 'svg'
          ? `svg:${picEl.outerHTML.length}:${fnv1aHash(picEl.outerHTML)}`
          : `${tag}:${picEl.id || ''}:${Math.round(r.width)}x${Math.round(r.height)}`
    pictures.push({
      tag,
      id: picEl.id || null,
      src,
      inRStack: Boolean(picEl.closest('.r-stack')),
      mediaSignature,
      domKey: domPathKey(picEl),
      kind: picEl.closest('figure, .quarto-figure, .cell-output-display') ? 'figure' : 'picture',
      label: `<${tag}${picEl.id ? '#' + picEl.id : ''}>`,
      columnGroup: colGroup,
      columnIndex: colIndex,
      layoutRect: {
        x: r.left,
        y: r.top,
        left: r.left,
        right: r.right,
        top: r.top,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
      },
    })
  }

  // Visible display-math blocks for per-click progression tracking.
  const displayMath = []
  const displayMathNodes = Array.from(
    root.querySelectorAll('.katex-display, .math.display, mjx-container[display="true"]')
  )
  for (const dmEl of displayMathNodes) {
    if (isStepCue(dmEl) || !isVisibleLayoutElement(dmEl)) continue
    if (dmEl.parentElement?.closest('.katex-display, .math.display, mjx-container[display="true"]')) continue
    const dmClone = dmEl.cloneNode(true)
    for (const hidden of dmClone.querySelectorAll('.katex-mathml, mjx-assistive-mml, annotation')) hidden.remove()
    const dmText = String(dmClone.textContent || '').replace(/\s+/g, ' ').trim()
    displayMath.push({
      domKey: domPathKey(dmEl),
      text: dmText.slice(0, 160),
    })
  }

  // Visible / active .step-cue spans for words-only strip and progression tracking.
  // Served tlda decks set `.step-cue { width: 0; max-width: 0 }` so cues never
  // cause line wraps, so allow `r.width === 0` and only require `r.height > 0`.
  const parseCueStepsAttr = raw => {
    if (!raw) return []
    const out = []
    for (const part of String(raw).split(',')) {
      const m = part.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/)
      if (!m) continue
      const from = Number(m[1])
      const to = m[2] ? Number(m[2]) : from
      for (let n = Math.min(from, to); n <= Math.max(from, to); n++) {
        if (n >= 1 && !out.includes(n)) out.push(n)
      }
    }
    return out.sort((a, b) => a - b)
  }
  const hasFollowingFragment = cueEl => {
    let cur = cueEl
    while (cur && cur !== root) {
      let sib = cur.nextElementSibling
      while (sib) {
        if (sib.classList?.contains('fragment') || sib.querySelector?.('.fragment')) return true
        sib = sib.nextElementSibling
      }
      cur = cur.parentElement
    }
    return false
  }
  const stepCues = []
  const stepCueNodes = Array.from(root.querySelectorAll('.step-cue')).filter(el => !el.closest('aside.notes, .notes'))
  for (let cueIdx = 0; cueIdx < stepCueNodes.length; cueIdx++) {
    const cueEl = stepCueNodes[cueIdx]
    if (cueEl.closest('.fragment:not(.visible)') || cueEl.closest('.fragment.fade-out.visible')) continue
    if (cueEl.classList.contains('fragment') && (!cueEl.classList.contains('visible') || cueEl.classList.contains('fade-out'))) continue
    const st = window.getComputedStyle(cueEl)
    if (!st || st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') <= 0.05) continue
    const r = cueEl.getBoundingClientRect()
    if (!r || r.height <= 0) continue
    const cueClone = cueEl.cloneNode(true)
    for (const hidden of cueClone.querySelectorAll('.katex-mathml, mjx-assistive-mml, annotation, .step-cue-position')) hidden.remove()
    const cueText = String(cueClone.textContent || '').replace(/^›\s*/, '').replace(/\s+/g, ' ').trim()
    if (!cueText) continue
    const active = Boolean(
      cueEl.classList.contains('current-fragment') ||
      cueEl.closest('.current-fragment') ||
      cueEl.classList.contains('is-active') ||
      cueEl.hasAttribute('data-active')
    )
    const explicitSteps = parseCueStepsAttr(cueEl.getAttribute('data-steps') || cueEl.getAttribute('steps'))
    const attrStep = Number(cueEl.getAttribute('data-cue-step') || 0)
    const cueStep =
      (Number.isFinite(attrStep) && attrStep >= 1 ? attrStep : null) ||
      (explicitSteps.length === 1 ? explicitSteps[0] : null) ||
      (!explicitSteps.length && !hasFollowingFragment(cueEl) ? cueIdx + 1 : null)
    stepCues.push({
      domKey: domPathKey(cueEl),
      text: cueText,
      active,
      cueStep,
      cueSteps: explicitSteps.length ? explicitSteps : (cueStep ? [cueStep] : []),
    })
  }

  // Slide reference bounding box for overflow checks
  const slideRect = root.getBoundingClientRect()
  const slidesContainer = root.closest('.slides')
  const slidesRect = slidesContainer ? slidesContainer.getBoundingClientRect() : null
  const revealScale = typeof window.Reveal !== 'undefined' && window.Reveal.getScale ? (window.Reveal.getScale() || 1) : 1
  const revealCfg = typeof window.Reveal !== 'undefined' && window.Reveal.getConfig ? window.Reveal.getConfig() : null

  const authoredWidth =
    (revealCfg && Number(revealCfg.width) > 0 ? Number(revealCfg.width) * revealScale : null) ||
    (slidesRect && slidesRect.width > 0 ? slidesRect.width : null) ||
    slideRect.width

  const boxLeft = slidesRect && slidesRect.width > 0 ? Math.min(slideRect.left, slidesRect.left) : slideRect.left
  const boxRight = boxLeft + authoredWidth

  // Collect visible content rects (excluding .step-cue!) for overflow measurement
  const visibleContentRects = []
  const textWalker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let tNode
  while ((tNode = textWalker.nextNode())) {
    const owner = tNode.parentElement
    const text = tNode.textContent || ''
    if (!/\S/.test(text) || !owner || isStepCue(owner)) continue
    if (owner.closest('svg,canvas') || !isVisibleLayoutElement(owner)) continue
    const range = document.createRange()
    range.setStart(tNode, 0)
    range.setEnd(tNode, text.length)
    for (const r of range.getClientRects()) {
      if (r.width > 1 && r.height > 1 && Number.isFinite(r.top) && Number.isFinite(r.bottom)) {
        visibleContentRects.push({
          left: r.left,
          right: r.right,
          top: r.top,
          bottom: r.bottom,
          label: `<${owner.tagName.toLowerCase()}> "${text.replace(/\s+/g, ' ').trim().slice(0, 50)}"`,
          isStepCue: false,
        })
      }
    }
  }

  // Also include visible figures/images/SVGs/tables/display-math boxes (excluding .step-cue)
  const visualNodes = Array.from(
    root.querySelectorAll('img, svg, canvas, table, pre, .katex-display, .math.display')
  )
  for (const vis of visualNodes) {
    if (isStepCue(vis) || !isVisibleLayoutElement(vis)) continue
    const tag = vis.tagName.toLowerCase()
    if (tag === 'svg' && vis.closest('.katex, .math, .MathJax, .MathJax_Display, mjx-container')) continue
    if (vis.parentElement && vis.parentElement.closest('svg')) continue
    const r = vis.getBoundingClientRect()
    if (r && r.width > 1 && r.height > 1 && Number.isFinite(r.top) && Number.isFinite(r.bottom)) {
      visibleContentRects.push({
        left: r.left,
        right: r.right,
        top: r.top,
        bottom: r.bottom,
        label: `<${tag}${vis.id ? '#' + vis.id : ''}>`,
        isStepCue: false,
      })
    }
  }

  // Horizontal only. A slide's height is unbounded, so content below its
  // nominal bottom is not a defect and is not measured.
  let overflowXPx = 0
  let overflowXSource = null
  const OVERFLOW_TOLERANCE_PX = 2
  for (const r of visibleContentRects) {
    const leftOver = boxLeft - r.left
    const rightOver = r.right - boxRight
    const xOver = Math.max(leftOver, rightOver)
    if (xOver > overflowXPx) {
      overflowXPx = Math.round(xOver)
      overflowXSource = r.label
    }
  }
  if (overflowXPx <= OVERFLOW_TOLERANCE_PX) overflowXPx = 0

  // Sibling and aside bounding-box overlap detection
  const overlaps = []
  const overlapCandidates = []
  const topBlocks = Array.from(
    root.querySelectorAll(
      'h1, h2, h3, h4, p, ul, ol, figure, .quarto-figure, .cell-output-display, pre, table, aside, .aside, .footnotes, .callout'
    )
  ).filter(el => {
    if (isStepCue(el) || !isVisibleLayoutElement(el)) return false
    if (el.matches('aside.notes')) return false
    // Avoid both UL and child UL or P inside LI/callout/aside being compared as unrelated top blocks
    if (el.tagName === 'P' && el.closest('li, aside, .aside, .footnotes, .callout')) return false
    if ((el.tagName === 'UL' || el.tagName === 'OL') && el.closest('li, aside, .aside, .footnotes')) return false
    if (el.closest('figure, .quarto-figure') && !el.matches('figure, .quarto-figure')) return false
    return true
  })

  for (const el of topBlocks) {
    const r = el.getBoundingClientRect()
    if (!r || r.width < 2 || r.height < 2) continue
    const isAside = Boolean(el.matches('aside, .aside, .footnotes') || el.closest('aside, .aside, .footnotes'))
    const textSample = String(el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60)
    overlapCandidates.push({
      el,
      tag: el.tagName.toLowerCase(),
      id: el.id || null,
      isAside,
      label: `<${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).join('.') : ''}>${textSample ? ` ("${textSample}")` : ''}`,
      rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height },
    })
  }

  for (let i = 0; i < overlapCandidates.length; i++) {
    for (let j = i + 1; j < overlapCandidates.length; j++) {
      const a = overlapCandidates[i]
      const b = overlapCandidates[j]
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue
      const xOverlap = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left)
      const yOverlap = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top)
      if (xOverlap > 4 && yOverlap > 4) {
        overlaps.push({
          first: a.label,
          second: b.label,
          isAsideOverlap: a.isAside || b.isAside,
          overlapWidthPx: Math.round(xOverlap),
          overlapHeightPx: Math.round(yOverlap),
        })
      }
    }
  }

  // Broken or 0x0 images and SVGs
  const brokenMedia = []
  const mediaElements = Array.from(root.querySelectorAll('img, svg'))
  for (const media of mediaElements) {
    if (isStepCue(media)) continue
    const tag = media.tagName.toLowerCase()
    if (tag === 'svg' && media.closest('.katex, .math, .MathJax, .MathJax_Display, mjx-container')) continue
    if (media.parentElement && media.parentElement.closest('svg')) continue
    // Skip media inside a hidden container (inactive tab-pane, image-toggle-cell, or hidden fragment)
    if (!media.parentElement || !isVisibleLayoutElement(media.parentElement)) continue
    const hiddenFragment = media.closest('.fragment:not(.visible)')
    const fadeOutVisibleFragment = media.closest('.fragment.fade-out.visible')
    if (hiddenFragment || fadeOutVisibleFragment) continue

    const rect = media.getBoundingClientRect()
    const style = window.getComputedStyle(media)
    if (tag === 'img') {
      const src = media.getAttribute('src') || media.getAttribute('data-src') || '(no src)'
      let resolvedSrc = null
      if (media.currentSrc) {
        resolvedSrc = media.currentSrc
      } else if (src && src !== '(no src)') {
        try {
          resolvedSrc = new URL(src, document.baseURI).href
        } catch {
          resolvedSrc = src
        }
      }
      const complete = Boolean(media.complete)
      const naturalW = media.naturalWidth || 0
      const naturalH = media.naturalHeight || 0
      const brokenLoad = !complete || naturalW === 0 || naturalH === 0
      const zeroBox = !rect || rect.width <= 0 || rect.height <= 0 || style.display === 'none' || style.visibility === 'hidden'
      if (brokenLoad || zeroBox) {
        brokenMedia.push({
          tag: 'img',
          src,
          resolvedSrc,
          alt: media.getAttribute('alt') || null,
          complete,
          naturalWidth: naturalW,
          naturalHeight: naturalH,
          renderedWidth: rect ? Math.round(rect.width) : 0,
          renderedHeight: rect ? Math.round(rect.height) : 0,
          brokenLoad,
          reason: !complete
            ? `image incomplete (${src})`
            : brokenLoad
              ? `image failed to load or has 0x0 natural size (${src})`
              : `image renders at 0x0px (${src})`,
        })
      }
    } else if (tag === 'svg') {
      const zeroBox = !rect || rect.width <= 0 || rect.height <= 0 || style.display === 'none' || style.visibility === 'hidden'
      if (zeroBox) {
        brokenMedia.push({
          tag: 'svg',
          id: media.id || null,
          renderedWidth: rect ? Math.round(rect.width) : 0,
          renderedHeight: rect ? Math.round(rect.height) : 0,
          display: style.display,
          visibility: style.visibility,
          reason: `SVG element${media.id ? '#' + media.id : ''} renders at ${rect ? Math.round(rect.width) : 0}×${rect ? Math.round(rect.height) : 0}px (display=${style.display}, visibility=${style.visibility})`,
        })
      }
    }
  }

  // Literal ?@fig-... cross-references and raw unrendered TeX errors in DOM text
  const domTextErrors = []
  const katexErrors = Array.from(root.querySelectorAll('.katex-error, .mjx-merror, merror, span[title*="ParseError"]'))
  for (const errEl of katexErrors) {
    if (!isVisibleLayoutElement(errEl)) continue
    const raw = String(errEl.textContent || '').replace(/\s+/g, ' ').trim()
    const titleAttr = errEl.getAttribute('title') || ''
    domTextErrors.push({
      rule: 'unrendered-tex',
      element: `<${errEl.tagName.toLowerCase()}.katex-error>`,
      text: raw,
      detail: titleAttr ? `${raw} (${titleAttr})` : raw,
    })
  }

  const visibleSlideText = visibleDomText(root, true)
  const crossrefMatches = [...visibleSlideText.matchAll(/\?@(?:fig|tbl|sec|eq)-[A-Za-z0-9_-]+/g)]
  for (const m of crossrefMatches) {
    domTextErrors.push({
      rule: 'broken-crossref',
      element: 'slide-text',
      text: m[0],
      detail: `Unresolved cross-reference "${m[0]}" rendered in slide DOM`,
    })
  }

  const rawTexMatches = [
    ...visibleSlideText.matchAll(/(\$\$[\s\S]{1,80}?\$\$|\\(?:frac|sum|int|prod|sqrt|begin|end|qqtext|widetilde|sb\*|pb\*|cb\*|qty\*)\b[^\s]{0,40})/g),
  ]
  for (const m of rawTexMatches) {
    domTextErrors.push({
      rule: 'unrendered-tex',
      element: 'slide-text',
      text: m[0],
      detail: `Raw unrendered TeX "${m[0]}" visible in slide DOM text`,
    })
  }

  return {
    slideIndex: slideIndex1Based,
    frame: frameIndex,
    slideId: root.id || null,
    heading: headingText,
    headingTag,
    titleLines: titleMeasurement ? titleMeasurement.lines : [],
    titleBreakBoundaries: titleMeasurement ? titleMeasurement.breakBoundaries : [],
    blocks,
    pictures,
    displayMath,
    stepCues,
    overflowXPx,
    overflowXSource,
    overlaps,
    brokenMedia,
    domTextErrors,
  }
}

export async function checkSlideGeometry(target, options = {}) {
  if (!target || typeof target !== 'string') {
    throw new Error('checkSlideGeometry requires a path to a built .html file or an http(s):// URL')
  }
  const viewport = {
    width: Number(options.viewport?.width) || 1290,
    height: Number(options.viewport?.height) || 1000,
  }
  const timeoutMs = Number(options.timeoutMs) || 30000
  const subresourceTimeoutMs = Math.min(Number(options.subresourceTimeoutMs) || 5000, timeoutMs)
  const imageTimeoutMs = Math.max(100, Number(options.imageTimeoutMs) || 5000)
  const wantedSlides = parseSlideFilter(options.slide ?? options.slides)

  const isUrl = /^https?:\/\//i.test(target)
  let staticServer = null
  let resolvedUrl = target
  if (!isUrl) {
    staticServer = await startEphemeralStaticServer(target)
    resolvedUrl = staticServer.url
  }

  const { chromium } = await import('playwright')
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage({
      viewport,
      deviceScaleFactor: 1,
      colorScheme: 'light',
    })

    const mediaNetworkState = new Map()
    page.on('response', res => {
      try {
        const status = res.status()
        const statusText = res.statusText()
        mediaNetworkState.set(res.url(), {
          httpStatus: status,
          statusText: statusText || '',
          label: `HTTP ${status}${statusText ? ' ' + statusText : ''}`,
        })
      } catch {
        // ignore detached response
      }
    })
    page.on('requestfailed', req => {
      try {
        const errText = req.failure()?.errorText || 'request failed'
        mediaNetworkState.set(req.url(), {
          httpStatus: null,
          errorText: errText,
          label: `request failed (${errText})`,
        })
      } catch {
        // ignore detached request
      }
    })

    if (options.authOrigin) {
      const { getReadToken, getFleetServerUrl } = await import('../../shared/config.mjs')
      const origin = new URL(options.authOrigin).origin
      if (!isUrl || new URL(target).origin !== origin || new URL(getFleetServerUrl()).origin !== origin) {
        throw new Error('Slide authentication origin must match the configured fleet server and target')
      }
      const token = getReadToken()
      if (!token) throw new Error('No configured credential for the retained slide render')
      await page.context().addCookies([{ name: 'tlda_token', value: token, url: origin, httpOnly: true, sameSite: 'Lax' }])
    }

    const resolvedParsed = new URL(resolvedUrl)
    const docOrigin =
      resolvedParsed.protocol === 'http:' || resolvedParsed.protocol === 'https:'
        ? resolvedParsed.origin
        : null

    await page.route('**/*', async route => {
      try {
        const req = route.request()
        if (req.isNavigationRequest()) {
          await route.continue()
          return
        }
        const reqUrl = new URL(req.url())
        if (reqUrl.protocol !== 'http:' && reqUrl.protocol !== 'https:') {
          await route.continue()
          return
        }
        if (docOrigin && reqUrl.origin === docOrigin) {
          await route.continue()
          return
        }
        const response = await route.fetch({ timeout: subresourceTimeoutMs })
        await route.fulfill({ response })
      } catch {
        await route.abort('timedout').catch(() => {})
      }
    })

    await page.goto(resolvedUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs })
    await page.evaluate(async ({ stylesheetBudgetMs, fontBudgetMs }) => {
      const sameOriginLinks = Array.from(document.querySelectorAll('link[rel="stylesheet"][href]')).filter(link => {
        try {
          return new URL(link.getAttribute('href'), document.baseURI).origin === window.location.origin
        } catch {
          return false
        }
      })
      await Promise.race([
        Promise.all(
          sameOriginLinks.map(link =>
            link.sheet
              ? Promise.resolve()
              : new Promise(resolve => {
                  link.addEventListener('load', resolve, { once: true })
                  link.addEventListener('error', resolve, { once: true })
                }),
          ),
        ),
        new Promise(resolve => setTimeout(resolve, stylesheetBudgetMs)),
      ])
      for (const link of document.querySelectorAll('link[rel="stylesheet"]')) {
        if (!link.sheet) {
          link.disabled = true
        }
      }
      if (document.fonts && document.fonts.ready) {
        await Promise.race([
          document.fonts.ready.catch(() => {}),
          new Promise(resolve => setTimeout(resolve, fontBudgetMs)),
        ])
      }
    }, {
      stylesheetBudgetMs: subresourceTimeoutMs,
      fontBudgetMs: Math.min(subresourceTimeoutMs, 2000),
    })

    // Initialise / normalize Reveal or standalone section layout
    const includeTitleSlide = options.includeTitleSlide === true
    const deckMeta = await page.evaluate(async ({ includeTitle }) => {
      // Disable fragment CSS fade transitions so computed opacity reflects the
      // settled fragment state on the very next frame.
      if (!document.getElementById('__tlda-geometry-no-transition')) {
        const noTrans = document.createElement('style')
        noTrans.id = '__tlda-geometry-no-transition'
        noTrans.textContent = '.reveal .slides section .fragment, .fragment { transition: none !important; animation: none !important; }'
        document.head.appendChild(noTrans)
      }
      if (typeof window.Reveal !== 'undefined') {
        const waitReady = () =>
          new Promise((resolve) => {
            if (window.Reveal.isReady && window.Reveal.isReady()) {
              resolve()
              return
            }
            window.Reveal.on?.('ready', () => resolve())
            setTimeout(resolve, 2000)
          })
        await waitReady()
        try {
          window.Reveal.configure({
            transition: 'none',
            backgroundTransition: 'none',
            controls: false,
            progress: false,
          })
        } catch {
          // ignore configure errors
        }
      } else {
        // Fallback CSS for standalone HTML decks without full Reveal runtime JS
        const style = document.createElement('style')
        style.id = '__tlda-geometry-fallback-style'
        style.textContent = `
          .fragment:not(.visible):not(.fade-out) { opacity: 0 !important; visibility: hidden !important; }
          .fragment.fade-out.visible { opacity: 0 !important; visibility: hidden !important; }
        `
        document.head.appendChild(style)
      }

      const allLeafSections = Array.from(
        document.querySelectorAll('.reveal .slides section, section.slide')
      ).filter(sec => !sec.querySelector('section'))

      const filtered = []
      allLeafSections.forEach((sec, domIdx) => {
        if (sec.closest && sec.closest('section.library, section[data-visibility="hidden"]')) {
          return
        }
        const isSyntheticTitleSlide =
          sec.id === 'title-slide' || sec.classList.contains('quarto-title-block')
        if (!includeTitle && isSyntheticTitleSlide && allLeafSections.length > 1) {
          return
        }
        const indices =
          typeof window.Reveal !== 'undefined' && window.Reveal.getIndices
            ? window.Reveal.getIndices(sec) || { h: domIdx, v: 0 }
            : { h: domIdx, v: 0 }
        const fragments = Array.from(sec.querySelectorAll('.fragment')).filter(
          f => !(f.closest && f.closest('aside.notes, .notes, .discussion, .hidden'))
        )
        const fragKeys = new Set()
        fragments.forEach((f, fIdx) => {
          const attr = f.getAttribute('data-fragment-index')
          fragKeys.add(attr !== null ? `idx:${attr}` : `auto:${fIdx}`)
        })
        filtered.push({
          slideIndex: filtered.length + 1,
          domSectionIndex: domIdx,
          indexh: indices.h ?? domIdx,
          indexv: indices.v ?? 0,
          slideId: sec.id || null,
          totalFragments: fragKeys.size,
          // Non-default panes of Quarto tabsets: hidden until their tab is
          // clicked, so the fragment walk alone never renders them.
          extraTabPanes: Array.from(sec.querySelectorAll('.panel-tabset [role="tab"][aria-controls]'))
            .filter(a => a.getAttribute('aria-selected') !== 'true')
            .filter(a => !(a.closest && a.closest('aside.notes, .notes, .discussion, .hidden')))
            .map(a => a.getAttribute('aria-controls')),
        })
      })
      return filtered
    }, { includeTitle: includeTitleSlide })

    const slidesResult = []
    const allIssues = []

    for (const meta of deckMeta) {
      if (wantedSlides && !wantedSlides.has(meta.slideIndex)) continue

      const frames = []
      const slideIssues = []
      const seenIssueKeys = new Set()

      // Every fragment frame in order, then each non-default tab pane with
      // all fragments shown.
      const states = []
      for (let f = 0; f <= meta.totalFragments; f++) states.push({ f, tabPane: null })
      for (const tabPane of meta.extraTabPanes || []) states.push({ f: meta.totalFragments, tabPane })

      for (const { f, tabPane } of states) {
        const frameLabel = tabPane ? `frame ${f}, tab ${tabPane}` : `frame ${f}`
        await page.evaluate(
          async ({ domSectionIndex, indexh, indexv, frame, tabPane, imageTimeoutMs }) => {
            const leafSections = Array.from(
              document.querySelectorAll('.reveal .slides section, section.slide')
            ).filter(sec => !sec.querySelector('section'))
            const sec = leafSections[domSectionIndex]
            if (!sec) return

            // Promote lazy media on this slide
            const lazyEls = sec.querySelectorAll('img[data-src], video[data-src], source[data-src], iframe[data-src]')
            for (const el of lazyEls) {
              if (!el.getAttribute('src') && el.getAttribute('data-src')) {
                el.setAttribute('src', el.getAttribute('data-src'))
              }
            }

            if (typeof window.Reveal !== 'undefined' && window.Reveal.isReady && window.Reveal.isReady()) {
              if (frame === 0) {
                window.Reveal.slide(indexh, indexv, -1)
              } else {
                window.Reveal.slide(indexh, indexv, -1)
                for (let step = 0; step < frame; step++) {
                  if (window.Reveal.nextFragment) window.Reveal.nextFragment()
                  else window.Reveal.next()
                }
              }
            } else {
              // Standalone HTML deck: activate only the target slide and set fragment visibility
              leafSections.forEach((s, idx) => {
                if (idx === domSectionIndex) {
                  s.classList.add('present')
                  s.style.display = 'block'
                } else {
                  s.classList.remove('present')
                  s.style.display = 'none'
                }
              })
              const fragments = Array.from(sec.querySelectorAll('.fragment'))
              const orderedGroups = []
              const groupMap = new Map()
              fragments.forEach((frag, fIdx) => {
                const attr = frag.getAttribute('data-fragment-index')
                const key = attr !== null ? `idx:${attr}` : `auto:${fIdx}`
                if (!groupMap.has(key)) {
                  const group = { key, order: attr !== null ? Number(attr) : 1000 + fIdx, els: [] }
                  groupMap.set(key, group)
                  orderedGroups.push(group)
                }
                groupMap.get(key).els.push(frag)
              })
              orderedGroups.sort((a, b) => a.order - b.order)
              orderedGroups.forEach((g, gIdx) => {
                const visible = gIdx < frame
                for (const el of g.els) {
                  if (visible) el.classList.add('visible')
                  else el.classList.remove('visible')
                }
              })
            }

            if (tabPane) {
              const toggle = Array.from(sec.querySelectorAll('[role="tab"][aria-controls]'))
                .find(a => a.getAttribute('aria-controls') === tabPane)
              if (toggle) toggle.click()
            }

            // Wait for any images on this slide to load and decode (up to imageTimeoutMs, with retry)
            const imgs = Array.from(sec.querySelectorAll('img')).filter(img => img.getAttribute('src'))
            const waitAndDecodeImages = budgetMs =>
              Promise.race([
                Promise.all(
                  imgs.map(async img => {
                    if (!img.complete) {
                      await new Promise(r => {
                        img.addEventListener('load', r, { once: true })
                        img.addEventListener('error', r, { once: true })
                      })
                    }
                    if (img.complete && img.naturalWidth > 0 && typeof img.decode === 'function') {
                      await img.decode().catch(() => {})
                    }
                  }),
                ),
                new Promise(r => setTimeout(r, budgetMs)),
              ])
            if (imgs.length > 0) {
              await waitAndDecodeImages(imageTimeoutMs)
              if (imgs.some(img => !img.complete || img.naturalWidth === 0)) {
                await waitAndDecodeImages(Math.min(500, Math.max(100, Math.ceil(imageTimeoutMs / 5))))
              }
            }
            await Promise.race([
              new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))),
              new Promise(r => setTimeout(r, 100)),
            ])
          },
          { domSectionIndex: meta.domSectionIndex, indexh: meta.indexh, indexv: meta.indexv, frame: f, tabPane, imageTimeoutMs }
        )

        const measured = await page.evaluate(measureCurrentSlideInDom, {
          slideIndex1Based: meta.slideIndex,
          domSectionIndex: meta.domSectionIndex,
          frameIndex: f,
        })
        measured.tabPane = tabPane
        frames.push(measured)

        const slideHeadingLabel = measured.heading
          ? `"${measured.heading}"`
          : '(untitled)'

        const pushIssue = (issue) => {
          const dedupKey = `${issue.rule}|${issue.element}|${issue.breakBoundary || ''}|${issue.text || ''}`
          if (seenIssueKeys.has(dedupKey)) return
          seenIssueKeys.add(dedupKey)
          slideIssues.push(issue)
          allIssues.push(issue)
        }

        // 1. Title wrapping (forbidden)
        if (measured.titleLines && measured.titleLines.length > 1) {
          const boundary = measured.titleBreakBoundaries[0] || `${measured.titleLines[0]} ↵ ${measured.titleLines[1]}`
          pushIssue({
            slideIndex: meta.slideIndex,
            slideId: measured.slideId,
            heading: measured.heading,
            frame: f,
            severity: 'forbidden',
            rule: 'title-wrap',
            element: `<${measured.headingTag || 'h2'}>`,
            text: measured.heading || measured.titleLines.join(' '),
            breakBoundary: boundary,
            lines: measured.titleLines,
            message: `Slide ${meta.slideIndex} (${slideHeadingLabel}, ${frameLabel}) [forbidden] title-wrap: <${measured.headingTag || 'h2'}> wraps across ${measured.titleLines.length} visual lines at "${boundary}" (${measured.titleLines.map((l, idx) => `line ${idx + 1}: "${l}"`).join(' ↵ ')}).`,
          })
        }

        // 2. Body line wrapping (discouraged)
        for (const block of measured.blocks || []) {
          if (block.isTitle) continue
          if (Array.isArray(block.reflowLines) && block.reflowLines.length > 0) {
            const boundary = block.breakBoundaries?.[0] || `${block.lines[0]} ↵ ${block.lines[1]}`
            pushIssue({
              slideIndex: meta.slideIndex,
              slideId: measured.slideId,
              heading: measured.heading,
              frame: f,
              severity: 'discouraged',
              rule: 'body-wrap',
              element: `<${block.tag}>`,
              text: block.text,
              breakBoundary: boundary,
              lines: block.lines,
              message: `Slide ${meta.slideIndex} (${slideHeadingLabel}, ${frameLabel}) [discouraged] body-wrap: <${block.tag}> wraps across ${block.lines.length} visual lines at "${boundary}" (${block.lines.map((l, idx) => `line ${idx + 1}: "${l}"`).join(' ↵ ')}).`,
            })
          }
        }

        // 2b. Non-title prose/bullets above figure (forbidden, via shared/frame-text.mjs)
        if (Array.isArray(measured.pictures) && measured.pictures.length > 0) {
          const textRectsForLayout = (measured.blocks || [])
            .filter(b => b.rect && !b.isAsideOrCaption && !b.isMathOnly)
            .map(b => ({
              ...b.rect,
              tag: b.tag,
              isTitle: b.isTitle,
              text: b.text,
              columnGroup: b.columnGroup ?? null,
              columnIndex: b.columnIndex ?? null,
            }))
          const picRelations = pictureLayoutRelations(textRectsForLayout, measured.pictures)
          for (const rel of picRelations) {
            if (rel.relation === 'belowText' && rel.textAboveFigureForbidden) {
              const pic = measured.pictures[rel.picture - 1]
              const off = rel.offendingTextRect
              const offText = off?.text ? off.text.slice(0, 80) : 'body text'
              pushIssue({
                slideIndex: meta.slideIndex,
                slideId: measured.slideId,
                heading: measured.heading,
                frame: f,
                severity: 'forbidden',
                rule: 'text-above-figure',
                element: off?.tag ? `<${off.tag}>` : '<p>',
                text: offText,
                message: `Slide ${meta.slideIndex} (${slideHeadingLabel}, ${frameLabel}) [forbidden] text-above-figure: non-title text "${offText}" appears above figure ${pic?.label || `<picture ${rel.picture}>`}.`,
              })
            }
          }
        }

        // 4. Horizontal slide overflow (forbidden, excluding .step-cue)
        if (measured.overflowXPx > 0) {
          pushIssue({
            slideIndex: meta.slideIndex,
            slideId: measured.slideId,
            heading: measured.heading,
            frame: f,
            severity: 'forbidden',
            rule: 'horizontal-overflow',
            element: measured.overflowXSource || '<section>',
            text: measured.overflowXSource || '',
            details: { overflowXPx: measured.overflowXPx },
            message: `Slide ${meta.slideIndex} (${slideHeadingLabel}, ${frameLabel}) [forbidden] horizontal-overflow: content overflows slide horizontal bounds by ${measured.overflowXPx}px at ${measured.overflowXSource || '<section>'}.`,
          })
        }

        // 5. Sibling / aside bounding-box overlap (forbidden)
        for (const ov of measured.overlaps || []) {
          pushIssue({
            slideIndex: meta.slideIndex,
            slideId: measured.slideId,
            heading: measured.heading,
            frame: f,
            severity: 'forbidden',
            rule: 'element-overlap',
            element: `${ov.first} ∩ ${ov.second}`,
            text: `${ov.first} overlaps ${ov.second}`,
            details: ov,
            message: `Slide ${meta.slideIndex} (${slideHeadingLabel}, ${frameLabel}) [forbidden] element-overlap: ${ov.isAsideOverlap ? 'aside/footnote ' : ''}${ov.first} overlaps ${ov.second} by ${ov.overlapWidthPx}×${ov.overlapHeightPx}px.`,
          })
        }

        // 6. Broken or 0x0 media (forbidden)
        for (const bm of measured.brokenMedia || []) {
          let formattedReason = bm.reason
          if (bm.tag === 'img') {
            const net = bm.resolvedSrc ? mediaNetworkState.get(bm.resolvedSrc) : null
            const loadState = net?.label
              || (!bm.complete ? `pending/incomplete after ${imageTimeoutMs}ms` : (/^data:/i.test(bm.src) ? 'data-uri' : 'no HTTP response recorded'))
            const enrichedDetails = {
              ...bm,
              loadState,
              httpStatus: net?.httpStatus ?? null,
            }
            const symptom = !bm.complete
              ? 'timed out while loading'
              : bm.brokenLoad
                ? 'failed to decode or has 0×0 natural size'
                : 'renders at 0×0px'
            formattedReason = `<img src="${bm.src}"> ${symptom} (loadState=${loadState}, complete=${bm.complete}, naturalWidth=${bm.naturalWidth}, naturalHeight=${bm.naturalHeight}, rendered=${bm.renderedWidth}×${bm.renderedHeight}px)`
            pushIssue({
              slideIndex: meta.slideIndex,
              slideId: measured.slideId,
              heading: measured.heading,
              frame: f,
              severity: 'forbidden',
              rule: 'broken-media',
              element: `<${bm.tag}>`,
              text: bm.src || bm.id || bm.tag,
              details: enrichedDetails,
              message: `Slide ${meta.slideIndex} (${slideHeadingLabel}, ${frameLabel}) [forbidden] broken-media: ${formattedReason}.`,
            })
            continue
          }
          pushIssue({
            slideIndex: meta.slideIndex,
            slideId: measured.slideId,
            heading: measured.heading,
            frame: f,
            severity: 'forbidden',
            rule: 'broken-media',
            element: `<${bm.tag}>`,
            text: bm.src || bm.id || bm.tag,
            details: bm,
            message: `Slide ${meta.slideIndex} (${slideHeadingLabel}, ${frameLabel}) [forbidden] broken-media: ${formattedReason}.`,
          })
        }

        // 7. Literal ?@fig-... or raw unrendered TeX errors in DOM (forbidden)
        for (const dt of measured.domTextErrors || []) {
          pushIssue({
            slideIndex: meta.slideIndex,
            slideId: measured.slideId,
            heading: measured.heading,
            frame: f,
            severity: 'forbidden',
            rule: dt.rule,
            element: dt.element,
            text: dt.text,
            message: `Slide ${meta.slideIndex} (${slideHeadingLabel}, ${frameLabel}) [forbidden] ${dt.rule}: ${dt.detail}.`,
          })
        }
      }

      for (const issue of revealSequenceIssues(meta, frames.slice(0, meta.totalFragments + 1))) {
        slideIssues.push(issue)
        allIssues.push(issue)
      }

      const firstFrame = frames[0] || {}
      const progression = analyzeSlideProgression(meta, frames.slice(0, meta.totalFragments + 1))
      slidesResult.push({
        slideIndex: meta.slideIndex,
        indexh: meta.indexh,
        indexv: meta.indexv,
        slideId: meta.slideId,
        heading: firstFrame.heading ?? null,
        headingTag: firstFrame.headingTag ?? null,
        totalFragments: meta.totalFragments,
        frames,
        progression,
        issues: slideIssues,
      })
    }

    for (const issue of crossSlideProgressionIssues(slidesResult)) {
      allIssues.push(issue)
      const targetSlide = slidesResult.find(s => s.slideIndex === issue.slideIndex)
      if (targetSlide) targetSlide.issues.push(issue)
    }

    const forbiddenCount = allIssues.filter(i => i.severity === 'forbidden').length
    const discouragedCount = allIssues.filter(i => i.severity === 'discouraged').length
    const raterMeasurements = toRaterMeasurements({ slides: slidesResult })
    const progression = slidesResult.map(s => s.progression)
    const wordsOnly = extractWordsOnlyFromGeometry(slidesResult)

    return {
      ok: forbiddenCount === 0,
      target,
      resolvedUrl,
      observedAt: new Date().toISOString(),
      viewport,
      totalSlides: deckMeta.length,
      checkedSlides: slidesResult.map(s => s.slideIndex),
      summary: {
        totalIssues: allIssues.length,
        forbiddenCount,
        discouragedCount,
      },
      slides: slidesResult,
      progression,
      wordsOnly,
      issues: allIssues,
      raterMeasurements,
    }
  } finally {
    await browser.close().catch(() => {})
    if (staticServer) {
      await staticServer.close().catch(() => {})
    }
  }
}

const REVEAL_MOVE_TOLERANCE_PX = 1
const TRICKLE_MIN_RUN = 3

function revealElements(frame) {
  const out = new Map()
  for (const b of frame?.blocks || []) {
    if (b.domKey == null || !b.rect) continue
    out.set(b.domKey, { label: `<${b.tag}>`, text: b.text || '', rect: b.rect, block: b })
  }
  for (const p of frame?.pictures || []) {
    if (p.domKey == null || !p.layoutRect) continue
    out.set(p.domKey, { label: p.label, text: '', rect: p.layoutRect, picture: p })
  }
  return out
}

/**
 * Rules over consecutive fragment states of one slide (frames[0..totalFragments]):
 * - reveal-displacement: a reveal moves an element that was already visible.
 * - line-trickle: TRICKLE_MIN_RUN or more consecutive reveals each add one single-line block.
 */
export function revealSequenceIssues(meta, frames) {
  const issues = []
  const heading = frames[0]?.heading ?? null
  const slideId = frames[0]?.slideId ?? meta.slideId ?? null
  const headingLabel = heading ? `"${heading}"` : '(untitled)'
  const singleLineSteps = []

  for (let f = 1; f < frames.length; f++) {
    const before = revealElements(frames[f - 1])
    const after = revealElements(frames[f])

    const moved = []
    for (const [key, prev] of before) {
      const next = after.get(key)
      if (!next) continue
      const dx = next.rect.left - prev.rect.left
      const dy = next.rect.top - prev.rect.top
      if (Math.abs(dx) > REVEAL_MOVE_TOLERANCE_PX || Math.abs(dy) > REVEAL_MOVE_TOLERANCE_PX) {
        moved.push({ label: prev.label, text: prev.text.slice(0, 80), dx: Math.round(dx), dy: Math.round(dy) })
      }
    }
    if (moved.length > 0) {
      const described = moved
        .map(m => `${m.label}${m.text ? ` "${m.text}"` : ''} by (${m.dx}px, ${m.dy}px)`)
        .join('; ')
      issues.push({
        slideIndex: meta.slideIndex,
        slideId,
        heading,
        frame: f,
        severity: 'forbidden',
        rule: 'reveal-displacement',
        element: moved[0].label,
        text: moved[0].text,
        details: { fromFrame: f - 1, toFrame: f, moved },
        message: `Slide ${meta.slideIndex} (${headingLabel}, frame ${f}) [forbidden] reveal-displacement: revealing fragment ${f} moves content already on the slide: ${described}.`,
      })
    }

    const added = [...after.entries()].filter(([key]) => !before.has(key)).map(([, el]) => el)
    const single =
      added.length === 1 &&
      added[0].block &&
      !added[0].block.isTitle &&
      Array.isArray(added[0].block.lines) &&
      added[0].block.lines.length === 1
    singleLineSteps.push(single ? { frame: f, text: added[0].text, label: added[0].label } : null)
  }

  let run = []
  const flushRun = () => {
    if (run.length >= TRICKLE_MIN_RUN) {
      issues.push({
        slideIndex: meta.slideIndex,
        slideId,
        heading,
        frame: run[0].frame,
        severity: 'discouraged',
        rule: 'line-trickle',
        element: run[0].label,
        text: run[0].text.slice(0, 80),
        details: { frames: run.map(r => r.frame), lines: run.map(r => r.text) },
        message: `Slide ${meta.slideIndex} (${headingLabel}, frames ${run[0].frame}-${run[run.length - 1].frame}) [discouraged] line-trickle: ${run.length} consecutive reveals each add a single line (${run.map(r => `frame ${r.frame}: "${r.text.slice(0, 60)}"`).join(' ↵ ')}).`,
      })
    }
    run = []
  }
  for (const step of singleLineSteps) {
    if (step) run.push(step)
    else flushRun()
  }
  flushRun()

  const progression = analyzeSlideProgression(meta, frames)
  for (const step of progression.steps) {
    if (step.silentVisualMathSwap) {
      issues.push({
        slideIndex: meta.slideIndex,
        slideId,
        heading,
        frame: step.toFrame,
        severity: 'discouraged',
        rule: 'silent-visual-math-swap',
        element: 'fragment-transition',
        text: `frame ${step.fromFrame}→${step.toFrame}`,
        details: {
          fromFrame: step.fromFrame,
          toFrame: step.toFrame,
          deltaPic: step.deltaPic,
          deltaMath: step.deltaMath,
          deltaWords: step.deltaWords,
        },
        message: `Slide ${meta.slideIndex} (${headingLabel}, frame ${step.fromFrame}→${step.toFrame}) [discouraged] silent-visual-math-swap: picture and display math both change on click ${step.toFrame} while visible prose does not change and no .step-cue activates.`,
      })
    }
  }
  return issues
}

function framePictureMap(frame) {
  const map = new Map()
  for (const p of frame?.pictures || []) {
    const key = p.domKey ?? p.id ?? p.src ?? p.label
    if (!key) continue
    map.set(key, p.mediaSignature || p.src || p.label || String(key))
  }
  return map
}

function frameDisplayMathMap(frame) {
  const map = new Map()
  for (const dm of frame?.displayMath || []) {
    const key = dm.domKey ?? dm.text
    if (!key) continue
    map.set(key, dm.text || '')
  }
  // Fallback for synthetic frames that mark math-only blocks without displayMath entries.
  if (map.size === 0) {
    for (const b of frame?.blocks || []) {
      if (b.isMathOnly && !b.isTitle) {
        const key = b.domKey ?? b.text
        if (key) map.set(key, b.text || '')
      }
    }
  }
  return map
}

function frameProseMap(frame) {
  const map = new Map()
  for (const b of frame?.blocks || []) {
    if (b.isTitle || b.isAsideOrCaption || b.isMathOnly) continue
    const words = String(b.wordsText ?? b.text ?? '').replace(/\s+/g, ' ').trim()
    if (!words) continue
    const key = b.domKey ?? `${b.tag}:${words}`
    map.set(key, words)
  }
  return map
}

function frameCueMap(frame) {
  const map = new Map()
  for (const cue of frame?.stepCues || []) {
    const text = String(cue.text || '').replace(/\s+/g, ' ').trim()
    if (!text) continue
    const key = cue.domKey ?? text
    const cueStep = Number(cue.cueStep) >= 1 ? Number(cue.cueStep) : null
    const cueSteps = Array.isArray(cue.cueSteps)
      ? cue.cueSteps.map(Number).filter(n => Number.isFinite(n) && n >= 1)
      : (cueStep ? [cueStep] : [])
    map.set(key, { text, active: Boolean(cue.active), cueStep, cueSteps })
  }
  return map
}

function mapsDiffer(before, after) {
  if (before.size !== after.size) return true
  for (const [k, v] of after) {
    if (!before.has(k) || before.get(k) !== v) return true
  }
  return false
}

/**
 * Compute per-click (Δ picture, Δ display math, Δ prose/cue) transitions over
 * consecutive fragment frames of one slide.
 */
export function analyzeSlideProgression(meta, frames) {
  const list = Array.isArray(frames) ? frames : []
  const heading = list[0]?.heading ?? meta?.heading ?? null
  const slideId = list[0]?.slideId ?? meta?.slideId ?? null
  const steps = []

  for (let f = 1; f < list.length; f++) {
    const prev = list[f - 1]
    const curr = list[f]
    const prevPics = framePictureMap(prev)
    const currPics = framePictureMap(curr)
    const deltaPic = mapsDiffer(prevPics, currPics)

    const prevMath = frameDisplayMathMap(prev)
    const currMath = frameDisplayMathMap(curr)
    const deltaMath = mapsDiffer(prevMath, currMath)

    const prevProse = frameProseMap(prev)
    const currProse = frameProseMap(curr)
    const addedProse = []
    const changedProse = []
    const removedProse = []
    for (const [k, text] of currProse) {
      if (!prevProse.has(k)) addedProse.push(text)
      else if (prevProse.get(k) !== text) changedProse.push(text)
    }
    for (const [k, text] of prevProse) {
      if (!currProse.has(k)) removedProse.push(text)
    }

    const prevCues = frameCueMap(prev)
    const currCues = frameCueMap(curr)
    const activatedCues = []
    const seenActivatedCues = new Set()
    const recordCue = (k, text) => {
      if (seenActivatedCues.has(k)) return
      seenActivatedCues.add(k)
      activatedCues.push(text)
    }
    for (const [k, cue] of currCues) {
      const old = prevCues.get(k)
      const targetsThisStep = cue.cueStep === f || cue.cueSteps.includes(f)
      if (!old || (!old.active && cue.active) || old.text !== cue.text || targetsThisStep) {
        recordCue(k, cue.text)
      }
    }
    for (const [k, cue] of prevCues) {
      if (cue.cueStep === f || cue.cueSteps.includes(f)) {
        recordCue(k, cue.text)
      }
    }

    const deltaWords =
      addedProse.length > 0 ||
      changedProse.length > 0 ||
      removedProse.length > 0 ||
      activatedCues.length > 0

    steps.push({
      fromFrame: f - 1,
      toFrame: f,
      deltaPic,
      deltaMath,
      deltaWords,
      addedProse,
      changedProse,
      activatedCues,
      silentVisualMathSwap: deltaPic && deltaMath && !deltaWords,
    })
  }

  return {
    slideIndex: meta?.slideIndex ?? null,
    slideId,
    heading,
    totalFragments: Math.max(0, list.length - 1),
    steps,
  }
}

const CROSS_SLIDE_SLOT_TOLERANCE_PX = 24
const CROSS_SLIDE_MIN_MEDIA_PX = 80
const CROSS_SLIDE_ASPECT_RATIO_TOLERANCE = 1.1

/**
 * Detect consecutive slides that redraw a figure at virtually identical layout
 * coordinates/aspect ratio without a section break.
 */
export function crossSlideProgressionIssues(slidesResult) {
  const slides = Array.isArray(slidesResult) ? slidesResult : []
  const issues = []
  for (let i = 0; i + 1 < slides.length; i++) {
    const prev = slides[i]
    const curr = slides[i + 1]
    if (!prev || !curr) continue
    // Section divider / title slide starts a new section.
    if (curr.headingTag === 'h1' || prev.headingTag === 'h1') continue
    const prevFrame = prev.frames?.[prev.frames.length - 1]
    const currFrame = curr.frames?.[0]
    const prevPics = prevFrame?.pictures || []
    const currPics = currFrame?.pictures || []
    if (!prevPics.length || !currPics.length) continue

    let match = null
    for (const p1 of prevPics) {
      const r1 = p1.layoutRect
      if (!r1 || r1.width < CROSS_SLIDE_MIN_MEDIA_PX || r1.height < CROSS_SLIDE_MIN_MEDIA_PX) continue
      const ar1 = r1.width / r1.height
      for (const p2 of currPics) {
        if (p1.tag !== p2.tag) continue
        const r2 = p2.layoutRect
        if (!r2 || r2.width < CROSS_SLIDE_MIN_MEDIA_PX || r2.height < CROSS_SLIDE_MIN_MEDIA_PX) continue
        const ar2 = r2.width / r2.height
        const aspectRatioDiff = Math.max(ar1 / ar2, ar2 / ar1)
        const sameSlot =
          Math.abs(r1.left - r2.left) <= CROSS_SLIDE_SLOT_TOLERANCE_PX &&
          Math.abs(r1.top - r2.top) <= CROSS_SLIDE_SLOT_TOLERANCE_PX &&
          Math.abs(r1.width - r2.width) <= CROSS_SLIDE_SLOT_TOLERANCE_PX &&
          Math.abs(r1.height - r2.height) <= CROSS_SLIDE_SLOT_TOLERANCE_PX &&
          aspectRatioDiff <= CROSS_SLIDE_ASPECT_RATIO_TOLERANCE
        if (sameSlot) {
          match = { p1, p2, r1, r2 }
          break
        }
      }
      if (match) break
    }
    if (!match) continue
    const prevHeading = prev.heading ? `"${prev.heading}"` : '(untitled)'
    const currHeading = curr.heading ? `"${curr.heading}"` : '(untitled)'
    const { p2, r2 } = match
    issues.push({
      slideIndex: curr.slideIndex,
      slideId: curr.slideId ?? null,
      heading: curr.heading ?? null,
      frame: 0,
      severity: 'discouraged',
      rule: 'cross-slide-figure-redraw',
      element: p2.label || `<${p2.tag}>`,
      text: `${prev.slideIndex}→${curr.slideIndex}`,
      details: {
        fromSlideIndex: prev.slideIndex,
        toSlideIndex: curr.slideIndex,
        tag: p2.tag,
        slot: {
          left: Math.round(r2.left),
          top: Math.round(r2.top),
          width: Math.round(r2.width),
          height: Math.round(r2.height),
        },
      },
      message: `Slide ${curr.slideIndex} (${currHeading}) [discouraged] cross-slide-figure-redraw: consecutive slides ${prev.slideIndex} (${prevHeading}) → ${curr.slideIndex} (${currHeading}) render <${p2.tag}> in the same layout slot (${Math.round(r2.left)},${Math.round(r2.top)} ${Math.round(r2.width)}×${Math.round(r2.height)}px) without a section break — check whether this visual progression belongs in fragments on one slide.`,
    })
  }
  return issues
}

/**
 * Extract the deduplicated words-only spoken strip from measured geometry frames.
 */
export function extractWordsOnlyFromGeometry(slidesResult) {
  const out = []
  let currentSection = null
  for (const slide of slidesResult || []) {
    if (slide.headingTag === 'h1' && slide.heading) currentSection = slide.heading
    const frames = Array.isArray(slide.frames) ? slide.frames : []
    const baseFrame = frames[0]
    const seenProseKeys = new Map()
    const seenCueKeys = new Map()
    const baseLines = []
    for (const [k, text] of frameProseMap(baseFrame)) {
      seenProseKeys.set(k, text)
      baseLines.push(text)
    }
    const baseCues = []
    for (const [k, cue] of frameCueMap(baseFrame)) {
      seenCueKeys.set(k, cue)
      baseCues.push(cue.text)
    }
    const clicks = []
    for (let f = 1; f < frames.length; f++) {
      const addedLines = []
      for (const [k, text] of frameProseMap(frames[f])) {
        if (!seenProseKeys.has(k) || seenProseKeys.get(k) !== text) {
          seenProseKeys.set(k, text)
          addedLines.push(text)
        }
      }
      const addedCues = []
      for (const [k, cue] of frameCueMap(frames[f])) {
        const old = seenCueKeys.get(k)
        if (!old || (!old.active && cue.active) || old.text !== cue.text) {
          seenCueKeys.set(k, cue)
          addedCues.push(cue.text)
        }
      }
      clicks.push({ frame: f, lines: addedLines, cues: addedCues })
    }
    out.push({
      slideIndex: slide.slideIndex,
      slideId: slide.slideId ?? null,
      section: slide.headingTag === 'h1' ? null : currentSection,
      heading: slide.heading ?? null,
      headingTag: slide.headingTag ?? null,
      totalFragments: Math.max(0, frames.length - 1),
      baseLines,
      baseCues,
      clicks,
    })
  }
  return out
}

function p5Attr(node, name) {
  const attrs = node?.attrs
  if (!Array.isArray(attrs)) return null
  for (const a of attrs) {
    if (a.name === name) return a.value
  }
  return null
}

function p5Classes(node) {
  const raw = p5Attr(node, 'class')
  if (!raw) return new Set()
  return new Set(raw.trim().split(/\s+/).filter(Boolean))
}

function p5IsSkippedNode(node, { skipStepCue = true } = {}) {
  const tag = node?.tagName
  if (!tag) return false
  if (
    tag === 'script' ||
    tag === 'style' ||
    tag === 'svg' ||
    tag === 'figure' ||
    tag === 'img' ||
    tag === 'canvas' ||
    tag === 'video' ||
    tag === 'table' ||
    tag === 'figcaption' ||
    tag === 'nav' ||
    tag === 'annotation' ||
    tag === 'mjx-assistive-mml'
  ) {
    return true
  }
  if (p5Attr(node, 'hidden') !== null || p5Attr(node, 'role') === 'tablist') return true
  if (tag === 'mjx-container' && p5Attr(node, 'display') === 'true') return true
  const cls = p5Classes(node)
  if (
    cls.has('notes') ||
    cls.has('hidden') ||
    cls.has('discussion') ||
    cls.has('quarto-figure') ||
    cls.has('caption') ||
    cls.has('panel-tabset-tabby') ||
    cls.has('katex-display') ||
    cls.has('katex-mathml') ||
    (cls.has('math') && cls.has('display'))
  ) {
    return true
  }
  if (skipStepCue && cls.has('step-cue')) return true
  return false
}

function p5ExtractText(node, { skipNestedLists = false, skipStepCue = true } = {}) {
  const chunks = []
  const walk = cur => {
    if (!cur) return
    if (cur.nodeName === '#text') {
      if (cur.value) chunks.push(cur.value)
      return
    }
    if (cur !== node && cur.tagName) {
      if (p5IsSkippedNode(cur, { skipStepCue })) return
      if (skipNestedLists && (cur.tagName === 'ul' || cur.tagName === 'ol')) return
    }
    for (const child of cur.childNodes || []) walk(child)
  }
  walk(node)
  return chunks.join('').replace(/\s+/g, ' ').trim()
}

function p5FindFirst(node, predicate) {
  if (!node) return null
  if (node.tagName && predicate(node)) return node
  for (const child of node.childNodes || []) {
    const hit = p5FindFirst(child, predicate)
    if (hit) return hit
  }
  return null
}

function p5CollectFragments(section) {
  const indexed = new Map()
  const unindexed = []
  const walk = node => {
    if (!node || !node.childNodes) return
    for (const child of node.childNodes) {
      if (!child.tagName) continue
      if (p5Classes(child).has('fragment')) {
        const raw = p5Attr(child, 'data-fragment-index')
        if (raw !== null && /^\d+$/.test(raw)) {
          const idx = Number(raw)
          if (!indexed.has(idx)) indexed.set(idx, [])
          indexed.get(idx).push(child)
        } else {
          unindexed.push([child])
        }
      }
      walk(child)
    }
  }
  walk(section)
  const groups = [...[...indexed.keys()].sort((a, b) => a - b).map(k => indexed.get(k)), ...unindexed]
  const stepOf = new Map()
  groups.forEach((els, i) => els.forEach(el => stepOf.set(el, i + 1)))
  return { totalFragments: groups.length, stepOf }
}

function p5FindSlideTitle(section) {
  const directChildren = (section.childNodes || []).filter(c => c.tagName)
  for (const child of directChildren) {
    if (child.tagName === 'h1' || child.tagName === 'h2') return child
    if (child.tagName === 'header') {
      const h = p5FindFirst(child, n => n.tagName === 'h1' || n.tagName === 'h2')
      if (h) return h
    }
  }
  const h1Title = p5FindFirst(section, n => n.tagName === 'h1' && p5Classes(n).has('title'))
  if (h1Title) return h1Title
  return p5FindFirst(section, n => n.tagName === 'h2')
}

/**
 * Fast pure-parse5 words-only strip extractor for a built Reveal HTML deck.
 */
export async function extractWordsOnlyStripFromHtml(html, options = {}) {
  const { parse } = await import('parse5')
  // Strip <style>, <script>, and inline <svg> figures before parsing so large
  // Reveal decks parse in well under a second.
  const lightweightHtml = String(html || '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, '')
  const doc = parse(lightweightHtml)
  const wanted = parseSlideFilter(options.slide ?? options.slides)
  const revealEl = p5FindFirst(doc, n => p5Classes(n).has('reveal'))
  const slidesEl = revealEl ? p5FindFirst(revealEl, n => p5Classes(n).has('slides')) : null
  const topSections = (slidesEl?.childNodes || []).filter(c => c.tagName === 'section')
  const sections = []
  for (const top of topSections) {
    if (p5Classes(top).has('library') || p5Attr(top, 'data-visibility') === 'hidden') continue
    const nested = (top.childNodes || []).filter(c => c.tagName === 'section')
    if (nested.length > 0) {
      sections.push(...nested.filter(c => !p5Classes(c).has('library') && p5Attr(c, 'data-visibility') !== 'hidden'))
    } else {
      sections.push(top)
    }
  }

  const out = []
  let currentSection = null
  for (let idx = 0; idx < sections.length; idx++) {
    const slideIndex = idx + 1
    const sec = sections[idx]
    const titleEl = p5FindSlideTitle(sec)
    const headingTag = titleEl ? titleEl.tagName : null
    const heading = titleEl ? p5ExtractText(titleEl, { skipStepCue: true }) : null
    if (headingTag === 'h1' && heading) currentSection = heading
    if (wanted && !wanted.has(slideIndex)) continue

    const { totalFragments, stepOf } = p5CollectFragments(sec)
    const baseLines = []
    const baseCues = []
    const clicks = Array.from({ length: totalFragments }, (_, i) => ({ frame: i + 1, lines: [], cues: [] }))
    const seen = new Set()
    const seenCues = new Set()

    const walkSlide = (node, step, inLiOrQuote) => {
      for (const child of node.childNodes || []) {
        if (!child.tagName) continue
        if (child === titleEl) continue
        const cls = p5Classes(child)
        let childStep = step
        if (stepOf.has(child)) {
          const isFadeOutOnly = cls.has('fade-out') && !cls.has('fade-in-then-out')
          if (!isFadeOutOnly) childStep = Math.max(childStep, stepOf.get(child))
        }
        if (cls.has('step-cue')) {
          if (!p5IsSkippedNode(child, { skipStepCue: false })) {
            const text = p5ExtractText(child, { skipStepCue: false })
            if (text) {
              const key = `${childStep}::${text}`
              if (!seenCues.has(key)) {
                seenCues.add(key)
                if (childStep === 0) baseCues.push(text)
                else if (clicks[childStep - 1]) clicks[childStep - 1].cues.push(text)
              }
            }
          }
          continue
        }
        if (p5IsSkippedNode(child, { skipStepCue: true })) continue

        const tag = child.tagName
        if (tag === 'h3' || tag === 'h4' || tag === 'li' || tag === 'blockquote' || (tag === 'p' && !inLiOrQuote)) {
          const text = p5ExtractText(child, { skipNestedLists: tag === 'li', skipStepCue: true })
          if (text) {
            const key = `${childStep}::${text}`
            if (!seen.has(key)) {
              seen.add(key)
              if (childStep === 0) baseLines.push(text)
              else if (clicks[childStep - 1]) clicks[childStep - 1].lines.push(text)
            }
          }
          walkSlide(child, childStep, inLiOrQuote || tag === 'li' || tag === 'blockquote')
          continue
        }
        walkSlide(child, childStep, inLiOrQuote)
      }
    }
    walkSlide(sec, 0, false)

    out.push({
      slideIndex,
      slideId: p5Attr(sec, 'id') || null,
      section: headingTag === 'h1' ? null : currentSection,
      heading: heading || null,
      headingTag,
      totalFragments,
      baseLines,
      baseCues,
      clicks,
    })
  }
  return out
}

function cleanQmdInlineProse(line) {
  const mathTokens = []
  const withPlaceholders = String(line || '')
    .replace(/!\[[^\]]*\]\([^)]*\)(?:\{[^}]*\})?/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\{[^}]*\}/g, '$1')
    .replace(/\$([^$]+)\$/g, (_, inner) => {
      const idx = mathTokens.push(inner) - 1
      return `\u0000MATH${idx}\u0000`
    })
    .replace(/[`*~]/g, '')
    .replace(/(^|[^\w])_([^_]+)_(?=$|[^\w])/g, '$1$2')
  return withPlaceholders
    .replace(/\u0000MATH(\d+)\u0000/g, (_, idx) => mathTokens[Number(idx)] ?? '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Fast pure-text words-only strip extractor for a source `.qmd` Reveal deck.
 */
export function extractWordsOnlyStripFromQmd(qmdText, options = {}) {
  const wanted = parseSlideFilter(options.slide ?? options.slides)
  const rawLines = String(qmdText || '').replace(/\r\n/g, '\n').split('\n')
  let i = 0
  let deckTitle = null
  if (rawLines[0]?.trim() === '---') {
    i = 1
    while (i < rawLines.length && rawLines[i].trim() !== '---') {
      const m = rawLines[i].match(/^title:\s*(.+)$/)
      if (m) deckTitle = m[1].trim().replace(/^["']|["']$/g, '')
      i++
    }
    i++
  }

  const slides = []
  if (deckTitle) {
    slides.push({
      slideIndex: 1,
      slideId: 'title-slide',
      section: null,
      heading: deckTitle,
      headingTag: 'h1',
      totalFragments: 0,
      baseLines: [],
      baseCues: [],
      clicks: [],
    })
  }

  let current = null
  let currentSection = null
  let inCodeFence = false
  let inDisplayMath = false
  let inRawHtmlBlock = null
  let inHtmlComment = false
  let skipDivDepth = 0
  let fragmentDepth = 0
  let fragmentStep = 0
  let slideCounter = slides.length

  const startSlide = (heading, headingTag, slideId = null) => {
    slideCounter += 1
    if (headingTag === 'h1' && heading) currentSection = heading
    current = {
      slideIndex: slideCounter,
      slideId,
      section: headingTag === 'h1' ? null : currentSection,
      heading: heading || null,
      headingTag,
      totalFragments: 0,
      baseLines: [],
      baseCues: [],
      clicks: [],
    }
    slides.push(current)
    fragmentDepth = 0
    fragmentStep = 0
    skipDivDepth = 0
  }

  const addLineToCurrent = (text, step, isCue = false) => {
    if (!current || !text) return
    if (step <= 0) {
      if (isCue) current.baseCues.push(text)
      else current.baseLines.push(text)
      return
    }
    while (current.clicks.length < step) {
      current.clicks.push({ frame: current.clicks.length + 1, lines: [], cues: [] })
    }
    current.totalFragments = Math.max(current.totalFragments, step)
    if (isCue) current.clicks[step - 1].cues.push(text)
    else current.clicks[step - 1].lines.push(text)
  }

  for (; i < rawLines.length; i++) {
    const line = rawLines[i]
    const trimmed = line.trim()
    if (/^```/.test(trimmed)) {
      inCodeFence = !inCodeFence
      continue
    }
    if (inCodeFence) continue
    if (inHtmlComment) {
      if (trimmed.includes('-->')) inHtmlComment = false
      continue
    }
    if (trimmed.startsWith('<!--')) {
      if (!trimmed.includes('-->')) inHtmlComment = true
      continue
    }
    if (inRawHtmlBlock) {
      if (new RegExp(`</${inRawHtmlBlock}\\s*>`, 'i').test(trimmed)) inRawHtmlBlock = null
      continue
    }
    const rawBlockOpen = trimmed.match(/^<(style|script)\b[^>]*>/i)
    if (rawBlockOpen) {
      const tag = rawBlockOpen[1].toLowerCase()
      if (!new RegExp(`</${tag}\\s*>`, 'i').test(trimmed)) inRawHtmlBlock = tag
      continue
    }
    if (trimmed === '$$') {
      inDisplayMath = !inDisplayMath
      continue
    }
    if (inDisplayMath || (/^\$\$[\s\S]*\$\$$/.test(trimmed) && trimmed.length > 4)) continue

    if (/^:{3,}\s*$/.test(trimmed)) {
      if (skipDivDepth > 0) skipDivDepth -= 1
      else if (fragmentDepth > 0) fragmentDepth -= 1
      continue
    }
    if (/^:{3,}\s*\{/.test(trimmed)) {
      if (skipDivDepth > 0 || /\.(?:notes|aside|footnotes|hidden|discussion)\b/.test(trimmed)) {
        skipDivDepth += 1
      } else if (/\.fragment\b/.test(trimmed)) {
        const idxMatch = trimmed.match(/fragment-index="?(\d+)"?/)
        const isFadeOut = /\.fade-out\b/.test(trimmed) && !/\.fade-in-then-out\b/.test(trimmed)
        if (!isFadeOut) {
          fragmentStep = idxMatch ? Number(idxMatch[1]) + 1 : fragmentStep + 1
          fragmentDepth += 1
        }
      }
      continue
    }
    if (skipDivDepth > 0) continue

    const headingMatch = trimmed.match(/^(#{1,2})\s+(.+?)(?:\s+\{([^}]*)\})?$/)
    if (headingMatch) {
      const tag = headingMatch[1].length === 1 ? 'h1' : 'h2'
      const attrs = headingMatch[3] || ''
      const idMatch = attrs.match(/#([A-Za-z0-9_-]+)/)
      startSlide(cleanQmdInlineProse(headingMatch[2]), tag, idMatch ? idMatch[1] : null)
      continue
    }
    if (trimmed === '---') {
      startSlide(null, null, null)
      continue
    }
    if (!current || !trimmed || /^\|/.test(trimmed) || /^!\[/.test(trimmed) || /^<\/?(?:div|span|section|figure|figcaption|table|thead|tbody|tr|td|th|img|svg|br|hr|details|summary)\b/i.test(trimmed)) continue

    const cueMatches = [...trimmed.matchAll(/\[([^\]]+)\]\{[^}]*\.step-cue[^}]*\}/g)]
    for (const cm of cueMatches) {
      addLineToCurrent(cleanQmdInlineProse(cm[1]), fragmentDepth > 0 ? fragmentStep : 0, true)
    }
    const withoutCues = trimmed
      .replace(/\[[^\]]+\]\{[^}]*\.step-cue[^}]*\}/g, '')
      .replace(/^(?:>\s*)+/, '')
      .replace(/^[-*+]\s+/, '')
      .replace(/^\d+\.\s+/, '')
    const text = cleanQmdInlineProse(withoutCues)
    if (text) addLineToCurrent(text, fragmentDepth > 0 ? fragmentStep : 0, false)
  }

  return wanted ? slides.filter(s => wanted.has(s.slideIndex)) : slides
}

export function formatWordsOnlyStrip(slides) {
  const lines = ['Words-only strip:']
  for (const s of slides || []) {
    const secPrefix = s.section ? `[${s.section}] ` : ''
    const title = s.heading ? `${secPrefix}${s.heading}` : `${secPrefix}(untitled)`
    const idTag = s.slideId ? ` (#${s.slideId})` : ''
    lines.push(`\nSlide ${s.slideIndex}: ${title}${idTag}`)
    if (s.baseLines.length === 0 && s.baseCues.length === 0 && s.clicks.length === 0) {
      lines.push('  (no prose words)')
      continue
    }
    for (const l of s.baseLines) lines.push(`  ${l}`)
    for (const c of s.baseCues) lines.push(`  [cue] ${c}`)
    for (const click of s.clicks || []) {
      if (click.lines.length === 0 && click.cues.length === 0) {
        lines.push(`  [frame ${click.frame}] (no new words)`)
      } else {
        for (const l of click.lines) lines.push(`  [frame ${click.frame}] + ${l}`)
        for (const c of click.cues) lines.push(`  [frame ${click.frame}, cue] ${c}`)
      }
    }
  }
  return lines.join('\n')
}

export function formatProgressionTable(progressionSlides, issues = []) {
  const lines = ['Per-click progression (Δpic / Δmath / Δwords):']
  const crossIssues = (issues || []).filter(i => i.rule === 'cross-slide-figure-redraw')
  let anySteps = false
  for (const s of progressionSlides || []) {
    if (!s || !Array.isArray(s.steps) || s.steps.length === 0) continue
    anySteps = true
    const heading = s.heading || '(untitled)'
    lines.push(`  Slide ${s.slideIndex} (${heading}):`)
    for (const st of s.steps) {
      const pic = st.deltaPic ? 'Δpic' : '·'
      const math = st.deltaMath ? 'Δmath' : '·'
      const words = st.deltaWords ? 'Δwords' : '·'
      const flag = st.silentVisualMathSwap ? '  ⚠ silent-visual-math-swap' : ''
      const cueNote = st.activatedCues?.length ? ` [cue: ${st.activatedCues.join('; ').slice(0, 60)}]` : ''
      lines.push(`    ${st.fromFrame}→${st.toFrame}: ${pic.padEnd(4)} | ${math.padEnd(5)} | ${words.padEnd(6)}${cueNote}${flag}`)
    }
  }
  if (!anySteps) lines.push('  (no fragment transitions in checked slides)')
  if (crossIssues.length > 0) {
    lines.push('  Cross-slide figure redraws:')
    for (const issue of crossIssues) {
      lines.push(`    ⚠ ${issue.message}`)
    }
  }
  return lines.join('\n')
}

export function normalizeSlideHeading(str) {
  if (!str) return ''
  return String(str)
    .replace(/\^\[[^\]]*\]/g, '')
    .replace(/\[([^\]]*)\]\{[^}]*\}/g, '$1')
    .replace(/[`*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

/**
 * Align measured HTML slides with parsed `.qmd` slides by normalized heading
 * and monotonic order so `.html` and `.qmd` slide indices never drift.
 */
export function alignHtmlSlidesToQmd(htmlSlides, qmdSlides) {
  const hList = Array.isArray(htmlSlides) ? htmlSlides : []
  const qList = Array.isArray(qmdSlides) ? qmdSlides : []
  const htmlToQmdIndex = new Map()
  if (!qList.length) {
    for (const h of hList) {
      htmlToQmdIndex.set(h.slideIndex, h.slideIndex)
    }
    return htmlToQmdIndex
  }

  let qCursor = 0
  for (const h of hList) {
    const hNorm = normalizeSlideHeading(h.heading)
    let matchedQ = null
    if (hNorm) {
      for (let k = qCursor; k < Math.min(qList.length, qCursor + 8); k += 1) {
        const qNorm = normalizeSlideHeading(qList[k].title ?? qList[k].heading)
        if (qNorm && (qNorm === hNorm || qNorm.includes(hNorm) || hNorm.includes(qNorm))) {
          matchedQ = qList[k]
          qCursor = k + 1
          break
        }
      }
    }
    if (!matchedQ && qCursor < qList.length) {
      const candidate = qList[qCursor]
      const cNorm = normalizeSlideHeading(candidate.title ?? candidate.heading)
      if ((!hNorm && !cNorm) || hList.length === qList.length) {
        matchedQ = candidate
        qCursor += 1
      }
    }
    if (matchedQ) {
      htmlToQmdIndex.set(h.slideIndex, Number(matchedQ.slideIndex))
    }
  }
  return htmlToQmdIndex
}

/**
 * Convert `checkSlideGeometry()` output to the exact `--measurements` JSON
 * schema consumed by `cli/lib/slide-rater/rater.py`:
 *   { slides: [{ slide_index: 0, blocks: [{ tag, text, lines, reflowLines }] }] }
 */
export function toRaterMeasurements(geometryResult, qmdSlides = null) {
  const slides = Array.isArray(geometryResult?.slides) ? geometryResult.slides : []
  const htmlToQmd = qmdSlides ? alignHtmlSlidesToQmd(slides, qmdSlides) : null
  const outSlides = []
  for (const slide of slides) {
    const targetSlideIndex = htmlToQmd ? htmlToQmd.get(slide.slideIndex) : slide.slideIndex
    if (targetSlideIndex == null) continue
    const seen = new Set()
    const blocks = []
    const frames = Array.isArray(slide.frames) ? slide.frames : []
    // Collect unique measured blocks across fragment frames in document order.
    for (const frame of frames) {
      for (const b of frame.blocks || []) {
        if (!b || !['h1', 'h2', 'li', 'p'].includes(b.tag)) continue
        const key = `${b.tag}::${b.text}`
        if (seen.has(key)) continue
        seen.add(key)
        blocks.push({
          tag: b.tag,
          text: b.text,
          lines: Array.isArray(b.lines) ? b.lines : [],
          reflowLines: Array.isArray(b.reflowLines) ? b.reflowLines : [],
        })
      }
    }
    outSlides.push({
      slide_index: Math.max(0, Number(targetSlideIndex) - 1),
      blocks,
    })
  }
  return { slides: outSlides }
}

export function formatGeometryCheckReport(result) {
  const lines = [
    `Slide Geometry Check: ${result.ok ? 'PASS' : 'FAIL'} (${result.summary.forbiddenCount} forbidden, ${result.summary.discouragedCount} discouraged)`,
    `Target: ${result.target} (observed at ${result.observedAt}, viewport ${result.viewport.width}×${result.viewport.height}px)`,
    `Checked ${result.checkedSlides.length}/${result.totalSlides} slide(s)`,
  ]
  if (result.issues.length > 0) {
    lines.push('', 'Findings:')
    for (const issue of result.issues) {
      lines.push(`- ${issue.message}`)
    }
  } else {
    lines.push('', 'No rendered geometry or wrapping issues detected.')
  }
  return lines.join('\n')
}
