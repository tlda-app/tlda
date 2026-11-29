import katex from 'katex'
import 'katex/dist/katex.min.css'
// npm marked used as a fallback when window.marked (CDN) is not yet available:
// Node.js tests, SSR, and the brief window before the CDN script loads.
import { marked as _markedFallback } from 'marked'
import { getAgents, getAgent } from './fleet-data.mjs'
import { getActiveMacros } from '../katexMacros.ts'
import { baseMacros } from '../../shared/katex-base-macros.mjs'
import { isTldaUrl, myTldaUrl } from './tldaUrl.mjs'
import { pretty_name_plain_text } from '../../shared/pretty_name.mjs'
import { normalizeChatDisplayMathDelimiters } from '../../shared/chat-math-normalize.mjs'
import { rewriteBareLocalPaths } from '../../shared/chat-local-link-safety.mjs'
import { parseDocPlace } from '../../shared/doc-place.mjs'
import { foldsPast } from '../../shared/chat-fold.mjs'
// Utility functions. Agent lookups read from fleet-data directly.

const _tldaToken = null // was from state.mjs (removed)

// --- Error reporting ---
// Posts errors to /api/error so the dashboard surfaces them.
// Debounced per source+message to avoid flooding.
const _errorSeen = new Map()
export function fleetError(source, message, extra) {
  const key = `${source}:${message}`
  const now = Date.now()
  if (_errorSeen.has(key) && now - _errorSeen.get(key) < 30000) return // dedup within 30s
  _errorSeen.set(key, now)
  const stack = new Error().stack?.split('\n').slice(2, 5).map(l => l.trim()).join(' <- ')
  fetch('/api/error', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source, message, stack, context: extra }),
  }).catch(() => {}) // fire-and-forget — don't recurse on failure
}

// --- HTML escaping ---
export function esc(s) {
  if (s == null) {
    fleetError('esc', 'received null/undefined', new Error().stack?.split('\n')[2]?.trim())
    return ''
  }
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')
}

/**
 * Record on a rendered atom — math, a code block, a chip — the source it was
 * rendered from, so a selection in it can be traced back to the message text
 * (src/fleet/chat-source-map.mjs). `core` is the part that survives the
 * renderer's own rewriting: for math, the TeX without its delimiters.
 */
function withMdSource(html, src, core) {
  const attrs = ` data-md-src="${esc(src)}"` + (core != null ? ` data-md-core="${esc(core)}"` : '')
  return html.replace(/^(\s*<[A-Za-z][\w-]*)/, opening => opening + attrs)
}

export function copySourceTemplate(text) {
  return `<template class="code-block-copy-source">${esc(text)}</template>`
}

// Require a value — report error and return placeholder if missing
export function requireVal(val, name) {
  if (val == null) {
    fleetError('requireVal', `Missing required value: ${name}`, new Error().stack?.split('\n')[2]?.trim())
    return `[missing:${name}]`
  }
  return val
}

export function smoothScrollToBottom(el) { el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' }) }

// Single scroll contract for chat log. Call after any DOM mutation.
// opts.prependHeight: if content was prepended, the height delta to adjust by
export function commitScroll(log, container, opts) {
  if (!log) return
  if (opts?.prependHeight) {
    // Content prepended (load-more, DB history) — keep viewport stable
    log.scrollTop = log.scrollHeight - opts.prependHeight + (opts.prevScroll || 0)
  } else if (container._autoScroll !== false) {
    // Cancel any in-progress smooth scroll, then snap to bottom.
    // Smooth scroll animations can override instant scrollTop assignments,
    // causing a ~3-line gap when content grows during the animation.
    log.scrollTo({ top: log.scrollHeight, behavior: 'instant' })
    requestAnimationFrame(() => { log.scrollTo({ top: log.scrollHeight, behavior: 'instant' }) })
  }
  // else: user is reading history, don't touch scroll
}

// --- Identity ---
export function isHumanId(id) {
  const a = (getAgents() || []).find(a => a.id === id)
  return !!(a?.human)
}

export function humanIdSet() {
  const s = new Set()
  for (const a of (getAgents() || [])) {
    if (a.human) s.add(a.id)
  }
  return s
}

// --- Agent display ---
export function agentLabel(id) {
  const a = getAgent(id)
  if (a) return pretty_name_plain_text(a.pretty_name ?? a.friendly_name) || a.id
  if (id == null) { fleetError('agentLabel', 'null agent id'); return '[unknown]' }
  return typeof id === 'string' ? id : String(id)
}

export function isActive(a) {
  return a.last_seen && (Date.now() - new Date(a.last_seen).getTime()) < 600000
}

// --- Nick colors (stable per-agent) ---
const nickColors = ['nick-agent-0','nick-agent-1','nick-agent-2','nick-agent-3','nick-agent-4','nick-agent-5']
const nickMap = new Map()
let nickIdx = 0

export function getNickClass(id) {
  if (isHumanId(id)) return 'nick-human'
  if (id === 'keepalive') return 'nick-keepalive'
  if (!nickMap.has(id)) {
    nickMap.set(id, nickColors[nickIdx % nickColors.length])
    nickIdx++
  }
  return nickMap.get(id)
}

// --- Shared agent pill renderer ---
// Returns HTML for a consistent, draggable agent name pill.
// Used in agents panel, tasks table, chat messages.
export function renderAgentPill(agentId, opts = {}) {
  const name = agentLabel(agentId)
  const cls = getNickClass(agentId)
  const agent = getAgent(agentId)
  const dead = agent && !isActive(agent) && !agent.compacting
  const respawnHtml = dead && !opts.noRespawn
    ? ` <span class="agent-respawn-btn" data-agent-id="${esc(agentId)}" title="Respawn agent">↻</span>`
    : ''
  return `<span class="agent-pill ${cls}" data-agent-id="${esc(agentId)}" data-agent-label="${esc(name)}"${dead ? ' data-dead="1"' : ''}>${esc(name)}${respawnHtml}</span>`
}

// --- Label colors (hash-based) ---
const LABEL_COLORS = ['#9370db','#7ab8a0','#c8b060','#7a9ec8','#c8956a','#6aafb0','#b87a95','#8bc87a']
const LABEL_COLOR_CLASSES = ['filter-chip-purple', 'filter-chip-green', 'filter-chip-yellow', 'filter-chip-blue', 'filter-chip-orange', 'filter-chip-cyan', 'filter-chip-pink', 'filter-chip-lime']

export function labelColor(name) {
  let h = 0
  for (let i = 0; i < name.length; i++) h = ((h << 5) - h + name.charCodeAt(i)) | 0
  return LABEL_COLORS[Math.abs(h) % LABEL_COLORS.length]
}

export function labelColorClass(name) {
  let h = 0
  for (let i = 0; i < name.length; i++) h = ((h << 5) - h + name.charCodeAt(i)) | 0
  return LABEL_COLOR_CLASSES[Math.abs(h) % LABEL_COLOR_CLASSES.length]
}

// --- Syntax highlighting ---
export function detectLang(hint, code) {
  if (hint) {
    const h = hint.toLowerCase()
    if (['js','javascript','jsx','ts','typescript','tsx','mjs','cjs'].includes(h)) return 'js'
    if (['json','jsonl'].includes(h)) return 'json'
    if (['bash','sh','shell','zsh'].includes(h)) return 'bash'
    if (['css','scss','less'].includes(h)) return 'css'
    if (['html','htm','xml','svg'].includes(h)) return 'html'
    if (['py','python'].includes(h)) return 'py'
    if (['r'].includes(h)) return 'r'
    return h
  }
  if (/^\s*\{[\s\S]*\}\s*$/.test(code) || /^\s*\[[\s\S]*\]\s*$/.test(code)) return 'json'
  if (/(?:function\s|const\s|let\s|var\s|=>\s*\{|import\s|export\s|require\()/.test(code)) return 'js'
  if (/(?:\$\(|apt |npm |pip |curl |wget |chmod |mkdir |cd |echo |grep )/.test(code)) return 'bash'
  if (/(?:def\s|import\s.*:$|print\(|class\s.*:$)/.test(code)) return 'py'
  return ''
}

export function highlightSyntax(code, lang) {
  const tokens = []

  function scan(re, cls, groupIdx) {
    const gi = groupIdx || 0
    re.lastIndex = 0
    let m
    while ((m = re.exec(code)) !== null) {
      const text = gi ? (m[gi] || m[0]) : m[0]
      const offset = gi ? m[0].indexOf(m[gi]) : 0
      const start = m.index + (offset >= 0 ? offset : 0)
      tokens.push({ start, end: start + text.length, cls })
    }
  }

  if (lang === 'json') {
    scan(/("(?:[^"\\]|\\.)*")\s*:/g, 'sh-key', 1)
    scan(/:\s*("(?:[^"\\]|\\.)*")/g, 'sh-string', 1)
    scan(/\b(true|false|null)\b/g, 'sh-bool')
    scan(/\b(\d+\.?\d*)\b/g, 'sh-number')
  } else if (lang === 'bash') {
    scan(/(#.*)$/gm, 'sh-comment')
    scan(/("(?:[^"\\]|\\.)*"|'[^']*')/g, 'sh-string')
    scan(/\b(if|then|else|elif|fi|for|do|done|while|case|esac|in|function|return|exit|local|export|source|eval)\b/g, 'sh-keyword')
    scan(/\b(echo|cd|ls|rm|cp|mv|mkdir|cat|grep|sed|awk|find|curl|wget|chmod|chown|git|npm|yarn|pip|python|node|make|tar|gzip|ssh|scp)\b/g, 'sh-builtin')
    scan(/(\$\w+|\$\{[^}]+\})/g, 'sh-property')
  } else if (lang === 'css') {
    scan(/(\/\*[\s\S]*?\*\/)/g, 'sh-comment')
    scan(/([.#][\w-]+)(?=\s*[{,])/g, 'sh-tag')
    scan(/([\w-]+)(?=\s*:)/g, 'sh-property')
  } else if (lang === 'html') {
    scan(/(<!--[\s\S]*?-->)/g, 'sh-comment')
    scan(/(&lt;\/?)([\w-]+)/g, 'sh-tag', 2)
    scan(/([\w-]+)(?==)/g, 'sh-attr')
    scan(/=("(?:[^"\\]|\\.)*"|'[^']*')/g, 'sh-string', 1)
  } else {
    scan(/(\/\/.*$)/gm, 'sh-comment')
    scan(/(\/\*[\s\S]*?\*\/)/g, 'sh-comment')
    if (lang === 'py' || lang === 'r') scan(/(#.*$)/gm, 'sh-comment')
    scan(/(`(?:[^`\\]|\\.)*`)/g, 'sh-string')
    scan(/("(?:[^"\\]|\\.)*")/g, 'sh-string')
    scan(/('(?:[^'\\]|\\.)*')/g, 'sh-string')
    scan(/\b(const|let|var|function|class|return|if|else|for|while|do|switch|case|break|continue|new|this|typeof|instanceof|import|export|from|default|async|await|try|catch|finally|throw|yield|of|in|delete|void|extends|super|static|get|set|def|lambda|with|as|elif|pass|raise|except|print)\b/g, 'sh-keyword')
    scan(/\b(true|false|null|undefined|NaN|Infinity|None|True|False|self)\b/g, 'sh-bool')
    scan(/\b(\d+\.?\d*(?:e[+-]?\d+)?)\b/gi, 'sh-number')
    scan(/\b([\w$]+)(?=\s*\()/g, 'sh-function')
    scan(/(=&gt;|=>)/g, 'sh-operator')
  }

  if (tokens.length === 0) return code

  tokens.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start))

  const kept = []
  let maxEnd = 0
  for (const t of tokens) {
    if (t.start >= maxEnd) {
      kept.push(t)
      maxEnd = t.end
    }
  }

  let result = ''
  let pos = 0
  for (const t of kept) {
    if (t.start > pos) result += code.slice(pos, t.start)
    result += '<span class="' + t.cls + '">' + code.slice(t.start, t.end) + '</span>'
    pos = t.end
  }
  if (pos < code.length) result += code.slice(pos)
  return result
}
// Expose for lazy code block highlighting in renderMarkdown
window._highlightSyntax = highlightSyntax

export function langFromFilePath(path) {
  if (!path) return ''
  const ext = path.split('.').pop().toLowerCase()
  return detectLang(ext, '')
}

// --- Minimal markdown for single lines (shared doc content) ---
export function renderMarkdownLine(line) {
  let h = esc(line)
  h = h.replace(/^(#{1,6})\s+(.+)$/, (_, hashes, text) =>
    `<strong class="text-bright">${text}</strong>`)
  h = h.replace(/``([^`]+)``/g, '<code>$1</code>')
  h = h.replace(/`([^`\n]+)`/g, '<code>$1</code>')
  h = h.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  h = h.replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, '<em>$1</em>')
  h = h.replace(/^(\s*)[•\-\*]\s/, '$1• ')
  return h
}

// --- Full markdown renderer (marked + DOMPurify with fleet extensions) ---
export function renderMarkdown(html, extraMacros) {
  // Input arrives esc()'d — unescape back to raw markdown for marked
  let text = html
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')

  // Strip system metadata tags that shouldn't render as HTML
  text = text.replace(/<(?:task-notification|system-reminder|local-command-caveat|command-name|command-message|command-args|local-command-stdout)[^>]*>[\s\S]*?<\/(?:task-notification|system-reminder|local-command-caveat|command-name|command-message|command-args|local-command-stdout)>/g, '')

  // Placeholder system: extract content that marked/DOMPurify shouldn't touch
  const placeholders = []
  const ph = (content, block = false) => {
    const id = placeholders.length
    placeholders.push(content)
    // Block placeholders get newlines so marked doesn't wrap in <p>
    return block ? `\n\nFLEETPH${id}FLEET\n\n` : `FLEETPH${id}FLEET`
  }

  // --- Pre-pass: extract before marked ---

  // Code blocks with syntax highlighting + folding (our custom rendering)
  text = text.replace(/```(\w*)\n?([\s\S]*?)```/g, (fence, langHint, code) => {
    code = code.replace(/^\n|\n$/g, '')
    const lang = detectLang(langHint, code)
    const lineCount = code.split('\n').length
    const shouldFold = foldsPast(lineCount, 10)
    const highlighted = (!shouldFold && lang) ? highlightSyntax(code, lang) : esc(code)
    const langLabel = (lang || langHint)

    const toggle = shouldFold
      ? `<button type="button" class="code-block-toggle" aria-expanded="false" onclick="`
        + `var p=this.closest('.code-block-wrap').querySelector(':scope > pre'),c=p.querySelector('code'),closed=p.classList.toggle('code-collapsed');`
        + `this.setAttribute('aria-expanded',String(!closed));this.textContent=closed?'${lineCount} lines — show all':'collapse';`
        + `if(!closed&&c.dataset.lang&&!c.dataset.highlighted){c.innerHTML=window._highlightSyntax(c.textContent,c.dataset.lang);c.dataset.highlighted='1'}">`
        + `${lineCount} lines — show all</button>`
      : ''
    const header = `<div class="code-block-header"><span class="drag-handle" title="Drag"></span>`
      + (langLabel ? `<span class="code-block-lang">${esc(langLabel)}</span>` : '')
      + toggle
      + `<span class="code-block-copy" title="Copy">⎘</span>`
      + `</div>`

    const dataAttrs = shouldFold && lang ? ` data-lang="${esc(lang)}"` : ''
    return ph(withMdSource(`<div class="code-block-wrap">${header}${copySourceTemplate(code)}<pre${shouldFold ? ' class="code-collapsed"' : ''}><code${dataAttrs}>${highlighted}</code></pre></div>`, fence), true)
  })

  // KaTeX macros. When extraMacros is provided it is AUTHORITATIVE — the message
  // is rendered with the sender's preamble: physics base + exactly those macros,
  // never the viewer's active set (so a message renders the same for everyone). The
  // per-message sender macros are resolved from the message's preambleRef.doc by the
  // chat shape. With no extraMacros (the human's own composing surface, notes), fall
  // back to getActiveMacros() — the doc the viewer currently has loaded.
  const preambleMacros = extraMacros ? { ...baseMacros, ...extraMacros } : getActiveMacros()
  // throwOnError: true so unparseable LaTeX falls through to the catch and
  // renders as raw escaped text. With throwOnError: false KaTeX returns its
  // own giant error-HTML structure, which we don't want dumped into chat.
  const katexOpts = (displayMode) => ({ displayMode, throwOnError: true, strict: false, macros: { ...preambleMacros } })
  text = normalizeChatDisplayMathDelimiters(text)

  // Display math: $$...$$
  text = text.replace(/\$\$([\s\S]*?)\$\$/g, (math, tex) => {
    let rendered
    try {
      rendered = katex.renderToString(tex.trim(), katexOpts(true))
    } catch {}
    return ph(withMdSource(rendered || `<div class="math-display">${esc(tex)}</div>`, math, tex), true)
  })

  // Inline math: $...$
  text = text.replace(/(?<![\\$\w])\$([^$\n]+?)\$(?![\\$\w\d])/g, (math, tex) => {
    let rendered
    try {
      rendered = katex.renderToString(tex.trim(), katexOpts(false))
    } catch {}
    return ph(withMdSource(rendered || `<span class="math-inline">${esc(tex)}</span>`, math, tex))
  })

  // Fleet-specific syntax: extract before marked mangles brackets
  // [file:/path/to/doc.md]
  text = text.replace(/\[file:(\/[\w/._-]+\.md)\]/g, (fileRef, filePath) => {
    const name = filePath.split('/').pop()
    const isScratch = /\/scratch\//.test(filePath)
    const cls = isScratch ? 'md-file-card scratch-card' : 'md-file-card'
    const drag = isScratch ? ' draggable="true"' : ''
    return ph(withMdSource(`<span class="${cls}" data-path="${esc(filePath)}"${drag}><span class="md-file-chip">${esc(name)}</span><span class="md-file-body"></span></span>`, fileRef))
  })
  // [tlda] snippet (from source)
  text = text.replace(/\[tlda\]\s*(.*?)\s*\(from ([^)]+)\)/g, (embed, snippet, source) => {
    const m = source.match(/^tlda:([^/]+)\/?(.*)/);
    const project = m ? m[1] : '';
    const shapeId = m ? m[2] : '';
    const openUrl = project
      ? `${myTldaUrl()}/?project=${encodeURIComponent(project)}${shapeId ? '&focus=' + encodeURIComponent(shapeId) : ''}`
      : '';
    return ph(withMdSource(`<div class="tlda-embed">
      <div class="tlda-embed-source">${esc(source)}</div>
      <div class="tlda-embed-body">
        <div class="tlda-embed-text">${esc(snippet)}</div>
        ${openUrl ? `<a href="${openUrl}" target="_blank" class="tlda-embed-link" title="Open in tlda">open &rarr;</a>` : ''}
      </div>
    </div>`, embed), true)
  })
  // Bare image file paths → <img> tags (before marked mangles them).
  // Backtick-wrapped paths are literal code/path mentions and must stay text.
  text = text.replace(/(^|\n|\s)((?:\/|~\/)[^\s<>"'`]+\.(?:png|jpg|jpeg|gif|svg|webp))(?=\s|$|[)\].,;!?])/gim, (_, before, imgPath) => {
    const src = `/api/file?path=${encodeURIComponent(imgPath)}`
    return before + ph(withMdSource(`<img class="chat-image" src="${src}" alt="${esc(imgPath.split('/').pop())}" loading="lazy">`, imgPath), true)
  })

  // --- Run marked ---
  // Prefer window.marked (CDN) so browser behaviour matches the historical baseline;
  // fall back to the npm bundle when window.marked is absent — Node.js tests,
  // SSR, and the brief window before the CDN script finishes loading.
  const _markedParser = (typeof window !== 'undefined' && window.marked)
    ? window.marked
    : _markedFallback
  let result = _markedParser.parse(text, { breaks: true })
  // Unwrap single <p> — marked wraps everything in <p> tags, which are block-level
  // and break inline chat layout. Strip if the result is just one paragraph.
  const trimmed = result.trim()
  if (trimmed.startsWith('<p>') && trimmed.endsWith('</p>') && trimmed.indexOf('<p>', 1) === -1) {
    result = trimmed.slice(3, -4)
  }

  // --- Sanitize with DOMPurify ---
  if (typeof window !== 'undefined' && window.DOMPurify) {
    result = window.DOMPurify.sanitize(result, {
      ADD_TAGS: ['span', 'div', 'img'],
      ADD_ATTR: ['class', 'data-path', 'data-indent', 'data-file',
        'data-line', 'data-tlda-src', 'data-tlda-id', 'data-lang', 'data-highlighted',
        'draggable', 'title', 'target', 'style'],
      ALLOW_DATA_ATTR: true,
    })
  }

  // --- Restore placeholders ---
  // Block-level: marked wraps in <p>, unwrap
  result = result.replace(/<p>FLEETPH(\d+)FLEET<\/p>/g, (_, i) => placeholders[+i])
  // Inline or any remaining
  result = result.replace(/FLEETPH(\d+)FLEET/g, (_, i) => placeholders[+i])

  // --- Post-pass: fleet-specific transforms on rendered HTML ---

  // Add .md-table class to marked's tables
  result = result.replace(/<table>/g, '<table class="md-table">')

  // Add chat-image class to images and rewrite local file paths to /api/file URLs
  result = result.replace(/<img(?! class="chat-image") /g, '<img class="chat-image" ')
  result = result.replace(/<img([^>]*)src="(\/(?!api\/)[^"]+\.(png|jpg|jpeg|gif|svg|webp))"/gi, (_, pre, imgPath, ext) => {
    return `<img${pre}src="/api/file?path=${encodeURIComponent(imgPath)}"`
  })

  // Make links open in new tab (skip links that already have target)
  result = result.replace(/<a(?![^>]*target=)([^>]*href=")/g, '<a target="_blank"$1')

  // Bare local paths should render as file chips/spans, but authored links stay
  // links. A chip promises an attached artifact; a link promises navigation.
  result = rewriteBareLocalPaths(result)

  // File:line references (skip inside <pre> and <a>)
  let _flPre = 0
  let _flAnchor = 0
  result = result.replace(/((?:<[^>]*>)|(?:[^<]+))/g, (segment) => {
    if (segment.startsWith('<')) {
      if (/^<pre\b/i.test(segment)) _flPre++
      else if (/^<\/pre>/i.test(segment)) _flPre = Math.max(0, _flPre - 1)
      if (/^<a\b/i.test(segment)) _flAnchor++
      else if (/^<\/a>/i.test(segment)) _flAnchor = Math.max(0, _flAnchor - 1)
      return segment
    }
    if (_flPre > 0 || _flAnchor > 0) return segment
    // A reference starts at the start of its path: a leading `/` or `~/` is
    // part of it, and no match may start inside a path or a name, so
    // `/a/todo-nov23.md:12` is one reference rather than `-nov23.md:12`.
    return segment.replace(/(?<![\w/.~"'-])((?:~\/|\/)?(?:[\w.-]+\/)*[\w.-]+\.(md|qmd|rmd|txt|mjs|cjs|js|jsx|ts|tsx|py|r|tex|json|yaml|yml|css|html|sh|lean)):(\d+)(?:-(\d+))?\b/gi, (m, file, ext, line, endLine) => {
      const endAttr = endLine ? ` data-end-line="${endLine}"` : ''
      const label = `${esc(file)}:${line}${endLine ? `-${endLine}` : ''}`
      return `<span class="file-line-ref" data-file="${esc(file)}" data-line="${line}"${endAttr} title="${label}">${label}</span>`
    })
  })

  // Linkify bare URLs not already inside <a> tags or <pre> blocks.
  // Inside inline <code>, linkify tlda document/viewer URLs while leaving other code URLs untouched.
  let _urlPre = 0
  let _urlCode = 0
  let _urlAnchor = 0
  result = result.replace(/((?:<[^>]*>)|(?:[^<]+))/g, (segment) => {
    if (segment.startsWith('<')) {
      if (/^<pre\b/i.test(segment)) _urlPre++
      else if (/^<\/pre>/i.test(segment)) _urlPre = Math.max(0, _urlPre - 1)
      if (/^<code\b/i.test(segment)) _urlCode++
      else if (/^<\/code>/i.test(segment)) _urlCode = Math.max(0, _urlCode - 1)
      if (/^<a\b/i.test(segment)) _urlAnchor++
      else if (/^<\/a>/i.test(segment)) _urlAnchor = Math.max(0, _urlAnchor - 1)
      return segment
    }
    if (_urlPre > 0 || _urlAnchor > 0) return segment
    return segment.replace(/\bhttps?:\/\/[^\s<>"')\]]+/g, url => {
      if (_urlCode > 0 && !isTldaUrl(url) && !/\/docs\/|[?&]project=/.test(url)) return url
      // `url` is captured from already-rendered HTML, so marked has ALREADY
      // HTML-escaped it once (e.g. a query string's `&` is `&amp;`). The regex
      // excludes <>"' so it's safe in both an attribute and text. Re-`esc()`ing
      // here double-escaped it (`&amp;` -> `&amp;amp;`), giving a broken href and
      // a visible `&amp;` in the link. Use it as-is.
      return `<a href="${url}" target="_blank" class="chat-link">${url}</a>`
    })
  })

  return docPlaceChips(result)
}

// A place in a document, written as the page's own route plus a line, a line
// range or a slide: see shared/doc-place.mjs. No new syntax (Skip, 2026-10-11:
// "we have URL type syntax ... it would just be slash blah, slash blah"). It
// stays an ordinary, copyable link (Skip, 2026-11-05: a chip "is unusable to
// me"); the data attributes let hovering a slide link show the slide.
// The app presentation route names a whole current document. Clicking it in
// chat opens that document here, as a card, the way a place link does (Skip,
// 2026-11-16: "opening a different project is fine, but ... why are you
// opening a different fucking project"); the href stays the route, so a
// modified click still opens the workspace in a tab.
const DOC_APP_ROUTE_RE = /^(?:https?:\/\/[^/\s"#]+)?\/docs\/([^/"#?\s]+)\/app\/([^"#?\s]+\.html)(?:\?[^#"\s]*)?(?:#[^"\s]*)?$/i

function isDocAppRoute(href) {
  return DOC_APP_ROUTE_RE.test(String(href))
}

// The rendered page the app route presents (presentationLocationMatchesPage).
function docAppPageUrl(href) {
  const m = String(href).match(DOC_APP_ROUTE_RE)
  return m ? `/docs/${m[1]}/${m[2]}` : ''
}

function addChatLinkClass(anchor) {
  if (/\bclass="[^"]*\bchat-link\b[^"]*"/.test(anchor)) return anchor
  if (/\bclass="([^"]*)"/.test(anchor)) {
    return anchor.replace(/\bclass="([^"]*)"/, (_, classes) => `class="${classes} chat-link"`)
  }
  return anchor.replace(/^<a\b/i, '<a class="chat-link"')
}

// This tlda's own absolute URL for a document route is the same link as the
// relative route, and is written as one.
function localDocHref(href) {
  if (!/^https?:\/\//i.test(href) || !isTldaUrl(href)) return href
  try {
    const url = new URL(href)
    return url.pathname.startsWith('/docs/') ? `${url.pathname}${url.search}${url.hash}` : href
  } catch { return href }
}

function docAppNavigationLink(href) {
  if (!isDocAppRoute(href)) return null
  return `<a href="${localDocHref(href)}" target="_blank" class="chat-link" data-doc-url="${docAppPageUrl(href)}">${href}</a>`
}

function docAppAuthoredLink(anchor, href) {
  const linked = addChatLinkClass(anchor.replace(`href="${href}"`, `href="${localDocHref(href)}"`))
  return /\bdata-doc-url=/.test(linked) ? linked : linked.replace(/^<a\b/i, `<a data-doc-url="${docAppPageUrl(href)}"`)
}

function docPlaceChip(href, label) {
  if (isDocAppRoute(href)) return null
  if (/^https?:\/\//i.test(href) && !isTldaUrl(href)) return null
  const parsed = parseDocPlace(href)
  if (!parsed) return null
  const { url, fragment, place } = parsed
  const fullHref = `${url}${fragment ? `#${fragment}` : ''}`
  const text = label || href
  const attrs = place?.kind === 'line'
    ? ` data-line="${place.line}"${place.endLine ? ` data-end-line="${place.endLine}"` : ''}${place.file ? ` data-source-file="${esc(place.file)}"` : ''}`
    : place?.kind === 'slide'
      ? ` data-slide="${esc(place.slideId)}"${place.frame ? ` data-frame="${place.frame}"` : ''}`
      : ''
  return `<a href="${fullHref}" target="_blank" class="chat-link" data-doc-url="${url}"${attrs}>${text}</a>`
}

export function docPlaceChips(html) {
  // Authored links: `[text](/docs/...#L420)`, and bare URLs linkified above.
  html = html.replace(/<a\b[^>]*\bhref="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g, (whole, href, inner) => {
    if (isDocAppRoute(href)) return docAppAuthoredLink(whole, href)
    if (/\btitle=/.test(whole)) return addChatLinkClass(whole)
    const bare = inner === href
    return docPlaceChip(href, bare ? '' : inner) || addChatLinkClass(whole)
  })
  // A bare relative route in text or inline <code> (outside <pre> and <a>).
  let inPre = 0
  let inAnchor = 0
  return html.replace(/((?:<[^>]*>)|(?:[^<]+))/g, (segment) => {
    if (segment.startsWith('<')) {
      if (/^<pre\b/i.test(segment)) inPre++
      else if (/^<\/pre>/i.test(segment)) inPre = Math.max(0, inPre - 1)
      if (/^<a\b/i.test(segment)) inAnchor++
      else if (/^<\/a>/i.test(segment)) inAnchor = Math.max(0, inAnchor - 1)
      return segment
    }
    if (inPre > 0 || inAnchor > 0) return segment
    return segment
      .replace(/(^|[\s(])(\/docs\/[^<>"')\s]+?\.html(?:\?[^<>"')\s]*)?(?:#[^<>"')\s]*)?)(?=$|[\s).,;!?])/g,
        (whole, before, href) => `${before}${docAppNavigationLink(href) || docPlaceChip(href, '') || `<a href="${href}" target="_blank" class="chat-link">${href}</a>`}`)
      .replace(/(^|[\s(])(\/?\?project=[a-zA-Z0-9_-]+(?:&(?:amp;)?[a-zA-Z0-9_=-]+)*(?:#[^<>"')\s]*)?)(?=$|[\s).,;!?])/g,
        (whole, before, href) => {
          const normHref = href.startsWith('/') ? href : `/${href}`
          return `${before}<a href="${normHref}" target="_blank" class="chat-link">${href}</a>`
        })
  })
}

// --- Panel state persistence ---
export function savePanelState(panelId, key, value) {
  try {
    const all = JSON.parse(localStorage.getItem('fleet-panel-state') ?? '{}')
    if (!all[panelId]) all[panelId] = {}
    all[panelId][key] = value
    localStorage.setItem('fleet-panel-state', JSON.stringify(all))
  } catch {}
}

export function loadPanelState(panelId, key) {
  try {
    const all = JSON.parse(localStorage.getItem('fleet-panel-state') ?? '{}')
    return all[panelId]?.[key] ?? null
  } catch { return null }
}

// Read from localStorage with typed default (no string literal fallback)
export function readStorage(key, defaultVal) {
  const raw = localStorage.getItem(key)
  if (raw == null) return defaultVal
  try { return JSON.parse(raw) } catch { return defaultVal }
}

export function readStorageRaw(key, defaultVal) {
  const raw = localStorage.getItem(key)
  return raw != null ? raw : defaultVal
}
