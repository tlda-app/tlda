#!/usr/bin/env node
/**
 * Make a copy of a built document that opens without tlda.
 *
 * WHY THIS EXISTS. A lesson whose figures are drawn on the tlda canvas only
 * works while tlda is reachable. In a classroom that is a bet, and losing it
 * costs the class. So the same lesson is also produced as a directory of
 * ordinary files: open `index.html` from a USB stick, a laptop, or any web
 * server, and the lesson runs. The R cells still run, because webR is a
 * public CDN and never tlda; what is gone is the drawing, and the copy says
 * so and leaves typed entry as the way in.
 *
 * WHAT IT DOES NOT DO. It does not render anything. It copies what the build
 * already produced, so the copy is the same page the app serves, not a second
 * artifact that can drift from it. If the page is wrong, fix the source and
 * build again; copying is downstream of that and stays downstream.
 *
 * Usage:
 *   node bin/standalone-copy.mjs <page-url> <out-dir>
 *
 * For example:
 *   node bin/standalone-copy.mjs \
 *     https://tlda.example.ts.net/docs/my-project/decks/my-deck.html \
 *     ~/Desktop/my-deck-standalone
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const MAX_FILES = 4000

/**
 * A path the page's own JavaScript fetches: the live R runtime's filesystem
 * image and the metadata sidecar beside it. The delimiter may be an escaped
 * quote, because these blocks are JSON-encoded before they are base64-encoded,
 * so the character next to the path is often a backslash. The image without
 * its metadata is as dead as no image at all -- webR reads the metadata to
 * mount it -- which is why both extensions are here.
 */
const RUNTIME_PATH =
  /["'`\\]([A-Za-z0-9_./-]+\.(?:data(?:\.gz)?|wasm|js\.metadata|metadata))["'`\\]/g

/**
 * CAN A READER ACTUALLY ENTER OBSERVATIONS ON THIS SLIDE?
 *
 * The copy adds a line under each grid saying it cannot be drawn on, and adds
 * "Enter the data below instead" only when that is true. Getting the predicate
 * wrong is not cosmetic: a reader told to enter data below, on a slide with
 * nowhere to enter it, is hunting for a control that does not exist at the
 * moment the app has already failed them.
 *
 * A SOURCE SELECTOR IS NOT DATA ENTRY. The documented pattern puts a
 * Drawing/Typed radio beside the grid, and an earlier version of this counted
 * any `input` -- so a slide carrying only that radio, and nothing to type
 * into, still got the promise. Radios and checkboxes choose among things that
 * already exist; they do not take an observation. Neither do buttons.
 *
 * Visibility is deliberately not consulted. A reveal deck hides every slide
 * but the current one, so anything geometric would report almost the whole
 * deck as having no controls. Disabled controls and `type="hidden"` are
 * excluded by name instead, since those say so themselves.
 *
 * An author whose entry control is none of these says so with
 * `data-canvas-marks-entry` on it.
 */
export function offersEntry(el) {
  const slide = el.closest('section') || el.ownerDocument.body
  if (!slide) return false
  if (slide.querySelector('[data-canvas-marks-entry]')) return true
  if (slide.querySelector('textarea:not([disabled]), .exercise-editor')) return true
  const TAKES_TYPING = ['text', 'number', 'search', 'tel', 'url', 'email', 'password']
  for (const input of Array.from(slide.querySelectorAll('input:not([disabled])'))) {
    const type = (input.getAttribute('type') || 'text').toLowerCase()
    if (TAKES_TYPING.includes(type)) return true
  }
  return false
}

/**
 * The script the copy carries. It runs in the copied page, where no app will
 * ever attach, and tells the page so in the one language the page already
 * understands: the OJS names a drawable grid publishes.
 *
 * `<name>_marks` null is what the resolver's own consumers already treat as
 * "no live data" — it is not a new convention invented here. Leaving the
 * name undefined instead would leave every cell that reads it pending
 * forever, which looks exactly like the page having hung.
 */
const STANDALONE_SCRIPT = `
<script type="module">
// Added by bin/standalone-copy.mjs. This copy has no tlda behind it, so the
// drawable grids say they are not live and the page falls back to typed entry.
(() => {
  const grids = [...document.querySelectorAll('.canvas-marks[data-ojs-name]')]
  if (!grids.length) return
  const names = grids.map(el => el.getAttribute('data-ojs-name'))

  const offersEntry = ${offersEntry.toString()}
  const CANNOT_DRAW = 'This copy is not connected to the app, so the grid cannot be drawn on.'
  const AND_TYPE = ' Enter the data below instead.'
  const note = el => {
    let p = el.querySelector('.canvas-marks-standalone-note')
    if (!p) {
      p = document.createElement('p')
      p.className = 'canvas-marks-standalone-note'
      p.style.cssText = 'font-size:.75em;opacity:.75;margin:.2em 0 0;text-align:center'
      el.append(p)
    }
    // Re-checked rather than decided once: the typed control is built by the
    // page's own OJS, which has not run when this script first does, so a
    // single early look would report every page as having nowhere to type.
    p.textContent = CANNOT_DRAW + (offersEntry(el) ? AND_TYPE : '')
  }
  let notePasses = 20
  const renote = () => {
    grids.forEach(note)
    if (--notePasses > 0) setTimeout(renote, 500)
  }
  renote()

  const makeFallbackTable = grid => {
    const table = document.createElement('table')
    table.setAttribute('style', 'border-collapse: collapse; font-size: 0.9em; margin: 0.2em 0 1em; font-variant-numeric: tabular-nums;')
    const raw = (grid.getAttribute('data-table') || '').trim()
    const declared = raw ? raw.split(/\\s+/).map(p => p.slice(p.indexOf(':') + 1)).filter(Boolean) : []
    const isPO = grid.getAttribute('data-mode') === 'potential-outcomes'
    const showX = !isPO || grid.getAttribute('data-label-by') !== 'x'
    const headers = declared.length ? declared : (isPO ? (showX ? ['j', 'x_j', 'y_j(0)', 'y_j(1)'] : ['j', 'y_j(0)', 'y_j(1)']) : ['j', 'x_j', 'y_j'])
    const thead = document.createElement('thead')
    const tr = document.createElement('tr')
    for (const h of headers) {
      const th = document.createElement('th')
      th.setAttribute('style', 'text-align: left; padding: 0.15em 1.2em 0.15em 0; border-bottom: 1px solid #999; font-weight: 600;')
      const m = /^\\$(.+)\\$$/.exec(h)
      if (m && window.katex?.render) {
        try { window.katex.render(m[1], th, { throwOnError: false }) } catch { th.textContent = h }
      } else {
        th.textContent = h
      }
      tr.append(th)
    }
    thead.append(tr)
    table.append(thead, document.createElement('tbody'))
    return table
  }

  // The OJS runtime arrives with the page's own scripts, so take the names
  // as soon as it is there rather than guessing at a moment.
  let left = 80
  const take = () => {
    const mod = window._ojs?.ojsConnector?.mainModule
    if (!mod) { if (--left > 0) setTimeout(take, 250); return }
    for (const grid of grids) {
      const name = grid.getAttribute('data-ojs-name')
      if (!name) continue
      for (const [key, value] of [
        [name + '_marks', null],
        [name + '_pairs', []],
        [name + '_connected', false],
        [name + '_live_table', makeFallbackTable(grid)],
      ]) {
        try { mod.redefine(key, value) }
        catch { mod.variable().define(key, [], () => value) }
      }
    }
  }
  take()
})()
</script>
`

/**
 * Paths the page asks for from its own JavaScript, which nothing links.
 *
 * The live R runtime loads its shared image this way: the filename sits in
 * a base64 `ojs-module-contents` block and is resolved at run time against
 * the runtime script's own URL, so a copier that only follows src and href
 * gets a copy where every R cell fails with a 404 and the lesson is dead.
 * That is what happened the first time this script was run against a real
 * deck, which is why the decoding below exists.
 */
function runtimePathsInHtml(html) {
  const found = new Set()
  const scan = text => {
    // The delimiter may be an escaped quote: these blocks are JSON-encoded
    // before they are base64-encoded, so the real character next to the
    // path is often a backslash.
    for (const m of text.matchAll(RUNTIME_PATH)) found.add(m[1])
  }
  for (const m of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) {
    const body = m[1].trim()
    if (!body) continue
    scan(body)
    if (body.length > 200 && /^[A-Za-z0-9+/=\s]+$/.test(body)) {
      try { scan(Buffer.from(body, 'base64').toString('utf8')) } catch { /* not base64 after all */ }
    }
  }
  // webR does not fetch the filesystem image alone: `webr::mount` reads a
  // metadata sidecar named for the image with `.js.metadata` in place of its
  // data extension, and nothing in the page ever writes that name down. An
  // image without it mounts no further than "Can't download Emscripten
  // filesystem image metadata", which is a page whose R cells all fail.
  for (const path of [...found]) {
    const sidecar = path.replace(/\.data(\.gz)?$/, '.js.metadata')
    if (sidecar !== path) found.add(sidecar)
  }
  return [...found]
}

/** Everything the page points at, as written, so it can be rewritten later. */
function hrefsInHtml(html) {
  const found = new Set()
  for (const m of html.matchAll(/\s(?:src|href|data-src)\s*=\s*"([^"]+)"/g)) found.add(m[1])
  for (const m of html.matchAll(/\s(?:src|href|data-src)\s*=\s*'([^']+)'/g)) found.add(m[1])
  return [...found]
}

function hrefsInCss(css) {
  const found = new Set()
  for (const m of css.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)) found.add(m[1])
  // Minified CSS writes `@import"./x.css"` with no space, so the space is
  // optional here; requiring it lost the deck theme's own font stylesheet.
  for (const m of css.matchAll(/@import\s*['"]([^'"]+)['"]/g)) found.add(m[1])
  return [...found]
}

/** Same-origin and below the page's own directory: the build's own tree. */
function sameTree(url, base) {
  return url.origin === base.origin && url.pathname.startsWith(dirname(base.pathname) + '/')
}

async function main() {
  const [pageArg, outArg] = process.argv.slice(2)
  if (!pageArg || !outArg) {
    console.error(
      'usage: node bin/standalone-copy.mjs <page-url> <out-dir>\n' +
        '  <page-url> is the built page as the app serves it, for example\n' +
        '    https://tlda.example.ts.net/docs/my-project/decks/my-deck.html',
    )
    process.exit(2)
  }
  const page = new URL(pageArg)
  const outDir = resolve(outArg)

  const pageRes = await fetch(page)
  if (!pageRes.ok) {
    console.error(
      `the page did not come back: HTTP ${pageRes.status} ${pageRes.statusText} for ${page.href}\n` +
        '  That is the address this copy would be made from, so nothing was written.',
    )
    process.exit(1)
  }
  let html = await pageRes.text()

  // Fetch the tree the page needs, following stylesheets into their own
  // references. External origins (webR, the KaTeX CDN) are left as they are:
  // they are not tlda, so they still answer when tlda does not.
  const queue = []
  const seen = new Set()
  const external = new Set()
  const enqueue = (raw, from) => {
    let url
    try { url = new URL(raw, from) } catch { return }
    if (url.origin !== page.origin) {
      // data: and mailto: have no origin worth reporting; only name real hosts.
      if (url.protocol === 'http:' || url.protocol === 'https:') external.add(url.origin)
      return
    }
    url.hash = ''
    if (!sameTree(url, page) || seen.has(url.href)) return
    seen.add(url.href)
    queue.push(url)
  }
  for (const href of hrefsInHtml(html)) enqueue(href, page)

  let written = 0
  let missing = 0
  while (queue.length) {
    if (written >= MAX_FILES) {
      console.error(
        `stopped after ${MAX_FILES} files with ${queue.length} still queued; ` +
          'that is far more than a built document holds, so this is a loop, not a big page.',
      )
      process.exit(1)
    }
    const url = queue.shift()
    const res = await fetch(url)
    if (!res.ok) {
      missing += 1
      console.warn(`  missing (HTTP ${res.status}): ${url.pathname}`)
      continue
    }
    const body = Buffer.from(await res.arrayBuffer())
    const rel = decodeURIComponent(url.pathname.slice(dirname(page.pathname).length + 1))
    const dest = join(outDir, rel)
    await mkdir(dirname(dest), { recursive: true })
    await writeFile(dest, body)
    written += 1
    if (/\.css$/i.test(url.pathname)) {
      for (const href of hrefsInCss(body.toString('utf8'))) enqueue(href, url)
    }
  }

  // Now the paths only the page's own JavaScript knows about. Each is
  // resolved the way the page resolves it -- against the page, or against
  // one of the scripts it loaded -- and saved where the page will look.
  const runtimePaths = runtimePathsInHtml(html)
  const scriptBases = [page, ...[...seen].filter(h => /\.js$/i.test(h)).map(h => new URL(h))]
  for (const rel of runtimePaths) {
    let placed = false
    for (const base of scriptBases) {
      let url
      try { url = new URL(rel, base) } catch { continue }
      if (url.origin !== page.origin || !sameTree(url, page) || seen.has(url.href)) continue
      const res = await fetch(url)
      if (!res.ok) continue
      seen.add(url.href)
      const dest = join(outDir, decodeURIComponent(url.pathname.slice(dirname(page.pathname).length + 1)))
      await mkdir(dirname(dest), { recursive: true })
      await writeFile(dest, Buffer.from(await res.arrayBuffer()))
      written += 1
      placed = true
      break
    }
    if (!placed) {
      console.warn(
        `  the page's scripts ask for "${rel}" and nowhere under ${dirname(page.pathname)}/ answered for it; ` +
          'if that is the live R runtime\'s shared image, the R cells in this copy will not run',
      )
    }
  }

  // The page itself goes in as index.html so the directory opens by itself,
  // and under its own name so a link written against that name still works.
  html = html.replace(/<\/body>/i, `${STANDALONE_SCRIPT}</body>`)
  const pageName = decodeURIComponent(page.pathname.split('/').pop() || 'index.html')
  await mkdir(outDir, { recursive: true })
  await writeFile(join(outDir, pageName), html, 'utf8')
  if (pageName !== 'index.html') await writeFile(join(outDir, 'index.html'), html, 'utf8')

  console.log(`copied ${written} file(s) from ${page.href}`)
  if (missing) console.log(`${missing} reference(s) did not answer and are not in the copy`)
  if (external.size) {
    console.log(`left pointing at ${[...external].join(', ')} — not tlda, so still reachable when tlda is not`)
  }
  console.log(`open ${join(outDir, 'index.html')}`)
}

// Run only when this file IS the command. Imported -- by the test that
// exercises `offersEntry` against a real DOM -- it must define and not copy.
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => {
    console.error(`standalone copy failed: ${error?.message || error}`)
    process.exit(1)
  })
}
