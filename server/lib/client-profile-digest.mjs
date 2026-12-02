// What a day of a person's browser profiles says, as a short digest.
//
// The client samples its main thread continuously and the server keeps every
// 10-second window (client-evidence-store.mjs). Skip, 2026-12-02: "no one ever
// seems to do anything with this profile data". This reads one UTC day of
// windows, source-maps every busy sample, charges it to the innermost APP
// function on its stack (so library work and forced layout count against the
// app code that caused them), and ranks functions by time inside long tasks:
// runs of consecutive busy samples of 50 ms or more. The day's aggregate is
// kept as a small JSON file; the digest compares it with the previous one.
//
// Names are stable across builds: a function the map names (or names with one
// or two letters, a minifier's) is named by its own source line at the build's
// commit, so `const tailTop = useCallback(...)` is `tailTop` whichever line it
// moved to.

import { readdir, readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { createSourceMapLookup } from './source-map-lookup.mjs'

export const LONG_TASK_MS = 50
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

export function dayOfWindow(name) {
  const day = name.slice(0, 10)
  return DAY_RE.test(day) ? day : null
}

const SURFACES = [
  ['editor', /source-?editor|@codemirror|fleetsourceeditor|source-editor-|outline/],
  ['deck', /deck|slide|reveal|presenter/],
  ['chat', /chat|composer|inbox|fleetagents|fleet-?search|voice/],
  ['document', /toc|htmlpage|svgdocument|svgpage|pdf|katex|spacetime|history/],
  ['canvas', /tldraw|canvas|hud|camera|panelchrome|fleetpanel/],
]
export function surfaceOf(path) {
  const p = String(path || '').toLowerCase()
  for (const [name, re] of SURFACES) if (re.test(p)) return name
  return 'other'
}

/**
 * @param {object} o
 * @param {string} o.dir            the audience's evidence directory
 * @param {string} o.day            YYYY-MM-DD (UTC)
 * @param {(sha: string, bundle: string) => Promise<object|null>} o.readMap   parsed source map of a bundle at a build
 * @param {(sha: string, path: string) => Promise<string|null>} [o.readSource] source text at a build, for naming
 * @param {{longTaskMs: number, busyMs: number}} [o.keep]  functions below both are left out of the stored aggregate
 */
export async function aggregateDay({ dir, day, readMap, readSource = async () => null, keep = { longTaskMs: 1000, busyMs: 5000 } }) {
  const names = (await readdir(dir)).filter(n => n.endsWith('.cpuprofile') && dayOfWindow(n) === day).sort()
  const lookups = new Map()   // `${sha} ${bundle}` -> lookup|null
  const frames = new Map()    // resolved frame cache
  const sources = new Map()   // `${sha} ${path}` -> lines|null
  const fns = new Map()
  const surfaces = {}
  const viewers = {}
  let windows = 0, hidden = 0, busyMs = 0, longTaskMs = 0, longTasks = 0, unmappedMs = 0, unreadable = 0

  async function lookupFor(sha, url) {
    const bundle = basename(String(url).split('?')[0])
    if (!sha || !bundle.endsWith('.js')) return null
    const key = `${sha} ${bundle}`
    if (!lookups.has(key)) {
      let lookup = null
      try { const map = await readMap(sha, bundle); if (map) lookup = createSourceMapLookup(map) } catch { lookup = null }
      lookups.set(key, lookup)
    }
    return lookups.get(key)
  }
  async function sourceLines(sha, path) {
    const key = `${sha} ${path}`
    if (!sources.has(key)) {
      let text = null
      try { text = await readSource(sha, path) } catch { text = null }
      sources.set(key, text == null ? null : text.split('\n'))
    }
    return sources.get(key)
  }
  async function resolve(sha, cf) {
    const key = `${sha} ${cf.url}:${cf.lineNumber}:${cf.columnNumber}:${cf.functionName}`
    if (frames.has(key)) return frames.get(key)
    let r = null
    const lookup = cf.url ? await lookupFor(sha, cf.url) : null
    const pos = lookup && cf.lineNumber >= 0 ? lookup.originalPositionFor(cf.lineNumber + 1, cf.columnNumber) : null
    if (pos?.source) {
      const src = pos.source.replace(/^(\.\.\/)+/, '').replace(/^.*node_modules\/\.pnpm\/[^/]+\/node_modules\//, 'node_modules/').replace(/^.*?node_modules\//, 'node_modules/')
      const app = /^(src|shared)\//.test(src)
      let name = pos.name || cf.functionName || ''
      if (app && (!name || name.length <= 2 || name === '(anonymous)')) {
        const lines = await sourceLines(sha, src)
        const text = lines?.[pos.line - 1]?.trim() || ''
        const m = text.match(/^(?:export\s+)?(?:async\s+)?(?:function\s*\*?\s*(\w+)|(?:const|let|var)\s+(\w+)\s*=)/)
        if (m) name = m[1] || m[2]
        else {
          // An unnamed callback (an effect, a .map) is named by the comment
          // just above it, which moves with it, rather than by its line number.
          let comment = ''
          for (let k = pos.line - 2; k >= 0 && k >= pos.line - 16 && !comment; k--) {
            const above = lines?.[k]?.trim() || ''
            if (/^(\/\/|\*|\/\*)/.test(above)) {
              let start = k
              while (start > 0 && /^(\/\/|\*|\/\*)/.test(lines[start - 1]?.trim() || '')) start--
              comment = lines[start].trim().replace(/^(\/\/+|\/?\*+)\s*/, '')
            } else if (above && !/^[)}\]],?;?$/.test(above) && k < pos.line - 2) break
          }
          const head = text ? text.replace(/\s+/g, ' ').replace(/\s*=>\s*\{?$/, '').slice(0, 32) : `line ${pos.line}`
          name = comment ? `${head} “${comment.slice(0, 48)}”` : head
        }
      }
      r = { src, app, name: name || '(anonymous)', mapped: true }
    } else {
      r = { src: cf.url ? `unmapped:${basename(String(cf.url).split('?')[0])}` : (cf.functionName || '(native)'), app: false, name: cf.functionName || '(anonymous)', mapped: false }
    }
    frames.set(key, r)
    return r
  }

  for (const name of names) {
    let p
    try { p = JSON.parse(await readFile(join(dir, name), 'utf8')) } catch { unreadable++; continue }
    const meta = p.tlda || {}
    if (meta.automated) continue
    if (meta.startVisibility === 'hidden' && meta.endVisibility === 'hidden') { hidden++; continue }
    if (!Array.isArray(p.nodes) || !p.nodes.length || !Array.isArray(p.samples)) { unreadable++; continue }
    windows++
    const viewer = meta.viewer?.id || 'unknown'
    viewers[viewer] = (viewers[viewer] || 0) + 1
    const sha = typeof meta.loadedSha === 'string' ? meta.loadedSha : null
    const nodes = new Map(p.nodes.map(n => [n.id, n]))
    const parent = new Map()
    for (const n of p.nodes) for (const c of n.children || []) parent.set(c, n.id)
    const rootId = p.nodes[0].id
    const attr = new Map()
    const attrOf = async id => {
      if (attr.has(id)) return attr.get(id)
      let app = null, lib = null, caller = null
      for (let cur = id; cur != null && cur !== rootId; cur = parent.get(cur)) {
        const r = await resolve(sha, nodes.get(cur).callFrame)
        if (!lib) lib = r
        if (app) { if (r.app && `${r.src}:${r.name}` !== `${app.src}:${app.name}`) { caller = r; break } } else if (r.app) app = r
      }
      const owner = app || lib
      const a = {
        key: app ? `${app.src} · ${app.name}` : `lib ${lib ? `${lib.src.replace(/^node_modules\//, '').split('/')[0]} · ${lib.name}` : '(root)'}`,
        // A shared helper takes the surface of whoever called it.
        surface: surfaceOf(app && /^shared\//.test(app.src) && caller ? caller.src : owner?.src),
        caller: caller ? `${caller.src} · ${caller.name}` : null,
        mapped: !!owner?.mapped,
      }
      attr.set(id, a)
      return a
    }
    const n = p.samples.length
    const dur = i => (p.timeDeltas?.[i + 1] ?? p.timeDeltas?.[i] ?? 10_000) / 1000
    let i = 0
    while (i < n) {
      if (p.samples[i] === rootId) { i++; continue }
      let j = i, runMs = 0
      while (j < n && p.samples[j] !== rootId) { runMs += dur(j); j++ }
      const isLong = runMs >= LONG_TASK_MS
      if (isLong) { longTasks++; longTaskMs += runMs }
      const inRun = new Map()
      for (let k = i; k < j; k++) {
        const a = await attrOf(p.samples[k])
        const ms = dur(k)
        busyMs += ms
        if (!a.mapped) unmappedMs += ms
        let f = fns.get(a.key)
        if (!f) fns.set(a.key, f = { bySurface: {}, busyMs: 0, longTaskMs: 0, led: 0, callers: {} })
        f.busyMs += ms
        f.bySurface[a.surface] = (f.bySurface[a.surface] || 0) + ms
        if (a.caller) f.callers[a.caller] = (f.callers[a.caller] || 0) + ms
        const s = (surfaces[a.surface] ||= { busyMs: 0, longTaskMs: 0 })
        s.busyMs += ms
        if (isLong) { f.longTaskMs += ms; s.longTaskMs += ms; inRun.set(a.key, (inRun.get(a.key) || 0) + ms) }
      }
      if (isLong) { const lead = [...inRun].sort((x, y) => y[1] - x[1])[0]; if (lead) fns.get(lead[0]).led++ }
      i = j
    }
  }
  const r = x => Math.round(x)
  return {
    version: 1, day, longTaskThresholdMs: LONG_TASK_MS,
    windows, hiddenWindows: hidden, unreadable, viewers,
    busyMs: r(busyMs), longTaskMs: r(longTaskMs), longTasks, unmappedMs: r(unmappedMs),
    mapsMissing: [...lookups].filter(([, l]) => !l).map(([k]) => k).slice(0, 20),
    surfaces: Object.fromEntries(Object.entries(surfaces).map(([k, v]) => [k, { busyMs: r(v.busyMs), longTaskMs: r(v.longTaskMs) }])),
    functions: [...fns].filter(([, f]) => f.longTaskMs >= keep.longTaskMs || f.busyMs >= keep.busyMs)
      .sort((a, b) => b[1].longTaskMs - a[1].longTaskMs).slice(0, 200)
      .map(([key, f]) => ({ key, surface: Object.entries(f.bySurface).sort((x, y) => y[1] - x[1])[0][0], longTaskMs: r(f.longTaskMs), busyMs: r(f.busyMs), led: f.led,
        callers: Object.entries(f.callers).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([c, ms]) => [c, r(ms)]) })),
  }
}

const sec = ms => `${Math.round(ms / 1000).toLocaleString('en-US')}`
const signed = ms => (ms >= 0 ? '+' : '−') + sec(Math.abs(ms))
const short = key => key.replace(/^src\/|^shared\//, '').replace(/\.(tsx?|mjs|js)(?= ·)/, '')

/** The digest text: today against the previous aggregate (or none). */
export function renderDigest(today, previous = null, { rows = 10 } = {}) {
  const prev = new Map((previous?.functions || []).map(f => [f.key, f]))
  const lines = []
  const vs = previous ? ` (vs ${previous.day})` : ''
  lines.push(`**Browser hot spots, ${today.day}**${vs}`)
  const hours = (today.windows * 10 / 3600).toFixed(1)
  lines.push(`${today.windows.toLocaleString('en-US')} visible windows (${hours} h); ${today.longTasks.toLocaleString('en-US')} long tasks, ${sec(today.longTaskMs)} s`
    + (previous ? ` (${previous.longTasks.toLocaleString('en-US')}, ${sec(previous.longTaskMs)} s)` : '') + '.')
  // Busy main-thread time per visible hour, whoever caused it: the line that
  // shows a real gain even when a fix only moves time between functions (or
  // out of app code into the browser's own layout, which no row is charged).
  const rate = d => (d.windows > 0 ? d.busyMs / (d.windows * 10 / 3600) : 0)
  lines.push(`Main thread busy: ${sec(rate(today))} s per visible hour` + (previous?.windows ? ` (${sec(previous ? rate(previous) : 0)} s; ${signed(rate(today) - rate(previous))})` : '') + '.')
  const surf = Object.entries(today.surfaces).sort((a, b) => b[1].longTaskMs - a[1].longTaskMs)
    .map(([k, v]) => `${k} ${sec(v.longTaskMs)}${previous?.surfaces?.[k] ? ` (${signed(v.longTaskMs - previous.surfaces[k].longTaskMs)})` : ''}`)
  lines.push(`By surface, long-task s: ${surf.join(', ')}.`)
  lines.push('')
  lines.push('| function | surface | long-task s | Δ | long tasks led | called from |')
  lines.push('|---|---|---|---|---|---|')
  const top = today.functions.slice(0, rows)
  for (const f of top) {
    const before = prev.get(f.key)
    const delta = before ? signed(f.longTaskMs - before.longTaskMs) : 'new'
    lines.push(`| ${short(f.key)} | ${f.surface} | ${sec(f.longTaskMs)} | ${delta} | ${f.led.toLocaleString('en-US')} | ${f.callers[0] ? short(f.callers[0][0]) : ''} |`)
  }
  // What fell out of the table since the last digest: fixes confirmed by the numbers.
  const gone = (previous?.functions || []).slice(0, rows).filter(f => !today.functions.slice(0, rows).some(t => t.key === f.key))
    .map(f => { const now = today.functions.find(t => t.key === f.key); return `${short(f.key)} ${sec(f.longTaskMs)} → ${sec(now?.longTaskMs || 0)} s` })
  lines.push('')
  lines.push(`**Top 3 to work:** ${top.slice(0, 3).map((f, i) => `(${i + 1}) ${short(f.key)}`).join('; ')}.`)
  if (gone.length) lines.push(`**Left the top ${rows}:** ${gone.join('; ')}.`)
  if (today.unmappedMs > today.busyMs * 0.05) lines.push(`Unmapped: ${sec(today.unmappedMs)} s of ${sec(today.busyMs)} s busy (missing maps: ${today.mapsMissing.slice(0, 3).join(', ')}).`)
  return lines.join('\n')
}
