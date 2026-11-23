import { existsSync, writeFileSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join, posix, resolve, sep } from 'node:path'
import { extractHtmlTocAsync } from './html-toc-extractor.mjs'
import { injectBridge, injectSlidesBridge } from './html-injector.mjs'
import { assertNoWalkthrough } from '../../shared/deck-workflow.mjs'
import { assertNoSolutionLeak, isHomeworkHandoutPage } from '../../shared/solution-pages.mjs'
import { assertNoTeachingNotes, stripTeachingNotes } from '../../shared/teaching-notes-strip.mjs'

const LOCAL_LINK_REF = /<a\b[^>]*\bhref=(["'])(.*?)\1/gi

export function landingLinksNotCarried(html, staticDir) {
  const missing = new Set()
  const base = 'https://tlda-preview.invalid/static/'
  const root = resolve(staticDir)
  for (const match of html.matchAll(LOCAL_LINK_REF)) {
    const href = match[2].trim()
    let parsed
    try { parsed = new URL(href, base) } catch { continue }
    if (parsed.origin !== 'https://tlda-preview.invalid') continue
    let rel = parsed.pathname
    if (rel.startsWith('/static/')) rel = rel.slice('/static/'.length)
    else rel = rel.replace(/^\/+/, '')
    let decoded
    try { decoded = decodeURIComponent(rel) } catch { decoded = rel }
    const target = resolve(root, decoded)
    if (target !== root && !target.startsWith(`${root}${sep}`)) continue
    if (!existsSync(target)) missing.add(href)
  }
  return [...missing]
}

// An app document route as authored (`/docs/<project>/[app/]<course path>`) or
// as Quarto relativizes it against the member's output root (`../docs/...`).
const APP_DOCUMENT_HREF = /^(?:\/|(?:\.\.?\/)+)docs\/[^/?#]+\/(?:app\/)?(?!history\/|static\/)([^?#]+\.html)([?#].*)?$/

/**
 * Point app document routes at the course page the static half carries.
 *
 * A book member's file sits at its course path in its project and at
 * `book/<course path>` here, so `/docs/<project>/app/decks/x.html#s` is
 * `book/decks/x.html#s`. The static host has no `/docs/` routes; a link that
 * already reaches a file is left as written.
 */
export function staticDocumentLinks(html, pageFile, staticDir) {
  const root = resolve(staticDir)
  const pageDir = posix.dirname(pageFile)
  return html.replace(/(<a\b[^>]*\bhref=)(["'])(.*?)\2/gi, (whole, open, quote, href) => {
    const match = href.match(APP_DOCUMENT_HREF)
    if (!match) return whole
    const asWritten = href.startsWith('/') ? href.slice(1) : posix.join(pageDir, href)
    let written
    try { written = decodeURIComponent(asWritten.split(/[?#]/, 1)[0]) } catch { return whole }
    if (existsSync(join(root, written))) return whole
    const target = posix.relative(pageDir, `book/${match[1]}`)
    return `${open}${quote}${target}${match[2] || ''}${quote}`
  })
}

export async function instrumentStaticHalfHtml({ staticDir, selectedPages, pages }) {
  const landing = await readFile(join(staticDir, 'index.html'), 'utf8')
  // Instrument the one static tree before it is reviewed. Both plain-file
  // hosts and preview serve these exact bytes; only canvas requests activate
  // the existing bridge. Each assembly starts from retained member output.
  for (const page of selectedPages) {
    const path = join(staticDir, page.file)
    const html = staticDocumentLinks(await readFile(path, 'utf8'), page.file, staticDir)
    assertNoWalkthrough(html)
    if (page.variant !== 'solutions' && isHomeworkHandoutPage(page.file)) assertNoSolutionLeak(html, page.file)
    const bridged = page.variant === 'slides'
      ? injectSlidesBridge(html, { publication: true })
      : injectBridge(html, '', '', { publication: true })
    const { html: cleaned } = stripTeachingNotes(bridged)
    assertNoTeachingNotes(cleaned, `static/${page.file}`)
    await writeFile(path, cleaned)
  }
  writeFileSync(join(staticDir, 'page-info.json'), `${JSON.stringify(pages, null, 2)}\n`)
  const toc = await extractHtmlTocAsync(staticDir, pages)
  writeFileSync(join(staticDir, 'toc.json'), `${JSON.stringify(toc, null, 2)}\n`)
  const missingLinks = landingLinksNotCarried(landing, staticDir)
  return { toc, missingLinks, workerPid: process.pid }
}

if (typeof process.send === 'function') {
  process.once('message', async (payload) => {
    try {
      const result = await instrumentStaticHalfHtml(payload)
      process.send({ ok: true, ...result }, () => {
        process.disconnect?.()
      })
    } catch (error) {
      process.send(
        {
          ok: false,
          error: {
            message: error?.message || String(error),
            name: error?.name || 'Error',
            code: error?.code,
          },
        },
        () => {
          process.disconnect?.()
          process.exitCode = 1
        },
      )
    }
  })
}
