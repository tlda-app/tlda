#!/usr/bin/env node
// Single-format build identity: run real builds (LaTeX, multi-target LaTeX,
// Markdown, a Quarto chapter, a Quarto deck) through buildDocument from the
// tree at argv[2] and write, normalised, every reporter call in order (events
// and record updates), the final record and the output tree. Run it against
// two trees and diff the files: a change to the build path must leave
// single-format projects identical.
//
//   env -u FLEET_ID node bin/build-identity-harness.mjs <tree> "" out.json
//
// Run outside the agent fence: pdflatex refuses to compile with FLEET_ID set.
// The revision journal is the server's (the worker reaches it over IPC), so
// recordRevisionPhase is recorded, not executed, for every tree alike.
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

const repo = process.argv[2]
const only = process.argv[3] || null
const imp = p => import(join(repo, p))
const store = await imp('server/lib/project-store.mjs')
const { initSyncRooms } = await imp('server/lib/sync-rooms.mjs')
const runner = await imp('server/lib/build-runner.mjs')
const { buildDocument } = await imp('server/lib/build-document.mjs')

let root = ''
const norm = value => JSON.parse(JSON.stringify(value ?? null, (key, v) => {
  if (/^(elapsed|totalElapsed|durationMs|ms|renderMs|linkMs|stageRetainMs)$/i.test(key) || /Ms$|At$/.test(key)) return '<T>'
  if (typeof v === 'string') {
    if (/^\d+(\.\d+)?s$/.test(v)) return '<SECS>'
    return v.split(root).join('<ROOT>')
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, '<TS>')
      .replace(/\/(private\/)?(var|tmp)\/[^\s"']*/g, '<TMP>')
      .replace(/-\d+-\d{10,}/g, '-<N>')
      .replace(/[0-9a-f]{40}/g, '<SHA>')
      .replace(/_assets\/[a-z0-9]+-\d+\//g, '_assets/<ID>/')
      .replace(/\bmx[a-z0-9]{6}-\d+\b/g, '<BUILDID>')
  }
  if (typeof v === 'number' && v > 1e12) return '<MS>'
  if (/^(elapsed|totalElapsed|durationMs|ms|renderMs|linkMs|stageRetainMs)$/i.test(key) || /Ms$|At$/.test(key)) return '<T>'
  return v
}))

function tree(dir) {
  const out = []
  const walk = d => {
    for (const entry of readdirSync(d)) {
      const p = join(d, entry)
      const st = statSync(p)
      if (st.isDirectory()) { walk(p); continue }
      const rel = relative(dir, p)
      const text = /\.(json|html|txt|stamp|css|js|svg|tex|md)$/i.test(entry) && st.size < 2_000_000
      let digest = `bin:${st.size > 0}`
      if (text && !/build\.log|lookup|synctex|source-map|word|macros|theorem|proof|relevant-files|link-report/.test(entry)) {
        const body = JSON.stringify(norm(readFileSync(p, 'utf8')))
        digest = createHash('sha256').update(body).digest('hex').slice(0, 12)
      }
      out.push(`${norm(rel)} ${digest}`)
    }
  }
  walk(dir)
  return out.sort()
}

const CASES = {
  'latex-single': { format: 'svg', mainFile: 'main.tex', files: { 'main.tex': '\\documentclass{article}\\begin{document}\\section{A}Hello $x$.\\newpage B\\end{document}\n' } },
  'latex-multi': { format: 'svg', mainFile: 'main.tex', roots: [{ path: 'main.tex', format: 'svg' }, { path: 'appendix.tex', format: 'svg' }],
    files: { 'main.tex': '\\documentclass{article}\\begin{document}Main.\\end{document}\n', 'appendix.tex': '\\documentclass{article}\\begin{document}Appendix.\\end{document}\n' } },
  'markdown': { format: 'markdown', mainFile: 'index.md', files: { 'index.md': '# Notes\n\nSome *text*.\n' } },
  'qmd-chapter': { format: 'qmd', mainFile: 'chapter.qmd', files: { 'chapter.qmd': '---\ntitle: Chapter\n---\n\n## One\n\nProse.\n' } },
  'qmd-deck': { format: 'qmd', mainFile: 'deck.qmd', files: { 'deck.qmd': '---\ntitle: Deck\nformat: revealjs\n---\n\n## One\n\nFirst.\n\n## Two\n\nSecond.\n' } },
  'html': { format: 'html', mainFile: 'page.html', files: { 'page.html': '<!doctype html><html><head><title>Page</title></head><body><h1>Page</h1><p>Text.</p></body></html>\n' } },
  'slides': { format: 'slides', mainFile: 'deck.html', roots: [{ path: 'deck.html', format: 'slides' }],
    files: { 'deck.html': '<!doctype html><html><head><title>Deck</title></head><body><div class="reveal"><div class="slides"><section class="slide level2"><h2>One</h2></section><section class="slide level2"><h2>Two</h2></section></div></div></body></html>\n' } },
  // Mixed roots: the owner by precedence, and TeX as a peer beside a deck.
  'latex-with-notes': { format: 'svg', mainFile: 'main.tex', roots: [{ path: 'main.tex', format: 'svg' }, { path: 'notes.md', format: 'markdown' }],
    files: { 'main.tex': '\\documentclass{article}\\begin{document}Paper.\\end{document}\n', 'notes.md': '# Notes\n' } },
  // Control, and the intended change: a stale project format that disagrees
  // with the declared roots. Main routes it by the format; the roots route it now.
  'stale-format': { format: 'qmd', mainFile: 'main.tex', roots: [{ path: 'main.tex', format: 'svg' }],
    files: { 'main.tex': '\\documentclass{article}\\begin{document}Paper.\\end{document}\n' } },
  'qmd-with-tex': { format: 'qmd', mainFile: 'deck.qmd', roots: [{ path: 'deck.qmd', format: 'qmd' }, { path: 'paper.tex', format: 'svg' }],
    files: { 'deck.qmd': '---\ntitle: Deck\nformat: revealjs\n---\n\n## One\n\nFirst.\n', 'paper.tex': '\\documentclass{article}\\begin{document}Paper.\\end{document}\n' } },
}

const results = {}
for (const [name, spec] of Object.entries(CASES)) {
  if (only && name !== only) continue
  root = mkdtempSync(join(tmpdir(), `identity-${name}-`))
  await store.initProjectStore(root)
  initSyncRooms(root)
  store.createProject({ name, title: name, mainFile: spec.mainFile, format: spec.format, ...(spec.roots ? { documentRoots: spec.roots } : {}) })
  const src = store.sourceDir(name)
  mkdirSync(src, { recursive: true })
  for (const [file, body] of Object.entries(spec.files)) writeFileSync(join(src, file), body)
  const calls = []
  const direct = runner.getBuildReporter()
  const recorder = new Proxy(direct, {
    get(target, prop) {
      const fn = target[prop]
      if (typeof fn !== 'function') return fn
      // The revision journal is the server's; the worker reaches it over IPC.
      // Recorded, not executed, identically for every tree under test.
      if (prop === 'recordRevisionPhase') return async (...args) => { calls.push([prop, norm(args)]); return null }
      return (...args) => { calls.push([prop, norm(args)]); return fn.apply(target, args) }
    },
  })
  runner.setBuildReporter(recorder)
  let outcome
  try {
    const project = await store.readProject(name)
    const result = await buildDocument(project, {
      name, sourceRevision: spec.format === 'qmd' ? 'a'.repeat(40) : null, acceptSeq: 1,
      projectDir: src, outputDir: store.outputDir(name),
      ordinaryRoots: spec.roots ? spec.roots.map(r => r.path) : [spec.mainFile],
      liveRootsToCompile: null, liveRoots: null, scopeChangedFiles: null,
      reporter: recorder, log: () => {},
    })
    outcome = { ok: result?.ok ?? true, adapter: result?.adapter, manifest: norm(result?.manifest) }
  } catch (error) {
    outcome = { threw: String(error?.message || error).split(root).join('<ROOT>') }
  }
  runner.setBuildReporter(null)
  const record = await store.readProject(name)
  const keep = ['format', 'mainFile', 'documentRoots', 'sourceFormat', 'renderer', 'documentFormat', 'renderedFormat', 'buildStatus', 'pages', 'pageFiles', 'targets', 'secondaryTargets']
  results[name] = {
    outcome,
    calls,
    record: norm(Object.fromEntries(keep.map(k => [k, record?.[k] ?? null]))),
    output: tree(store.outputDir(name)),
  }
  await store.closeProjectStore?.()
}
writeFileSync(process.argv[4] || '/dev/stdout', JSON.stringify(results, null, 2))
process.exit(0)
