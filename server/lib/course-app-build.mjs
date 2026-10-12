import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

import { deriveCourseBookSpec } from '../../shared/course-book-spec.mjs'
import { declaredRootsOfRevision as quartoBookRoots } from './build-quarto-project.mjs'

// Images are page dependencies that Quarto already owns.  They are not
// publication entries: in particular, the real syllabus shows students the
// literal example `![](my-photo.png)`, which must not become a required file.
const MARKDOWN_LINK = /(?<!!)\[[^\]]*\]\(([^)]+)\)/g
const HTML_LINK = /\bhref=["']([^"']+)["']/gi

function cleanTarget(raw) {
  const target = raw.trim().replace(/^<|>$/g, '').split(/[?#]/, 1)[0]
  if (!target || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(target)) return null
  return decodeURIComponent(target)
}

function inside(root, path) {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(rel)
}

function sourceForRenderedTarget(courseDir, target) {
  if (!target.endsWith('.html')) return null
  if (target.endsWith('-solutions.html')) {
    const master = target.replace(/-solutions\.html$/i, '.qmd')
    return existsSync(join(courseDir, master)) ? master : null
  }
  const direct = target.replace(/\.html$/i, '.qmd')
  return existsSync(join(courseDir, direct)) ? direct : null
}

/**
 * A rendered deck link's source by chapter correspondence, when the file is absent.
 *
 * The published index names rendered pages (`decks/chapter-bootstrap-slides.html`)
 * and the source is usually found by existence (`sourceForRenderedTarget`). But a
 * deck whose chapter is declared in `_quarto.yml` yet whose `.qmd` is absent from
 * this checkout is still a real course input — the declared chapter is what makes
 * the link legitimate — so it resolves by stem match against the declared chapters
 * rather than failing the build. Rendered form only: a source (`.qmd`) link naming
 * no file is an incomplete checkout and still fails.
 */
function correspondenceSourceForTarget(target, chapterStems) {
  if (!target.endsWith('-slides.html')) return null
  const candidate = target.replace(/\.html$/i, '.qmd')
  const stem = basename(candidate).replace(/-slides\.qmd$/i, '')
  return chapterStems.has(stem) ? candidate : null
}

function addUnique(values, value) {
  if (value && !values.includes(value)) values.push(value)
}

/**
 * Derive the course app's announcement inputs from the course's own
 * publication index.  A local qmd link resolves back to its qmd source when
 * that source exists; zip and other local links remain publication assets.
 * This spec carries announcement — assets, page links — never membership:
 * which documents and decks publish comes from `deriveCourseBookSpec`.
 */
export function deriveCourseAppSpec(courseDir, indexFile) {
  const root = resolve(courseDir)
  const indexPath = isAbsolute(indexFile) ? resolve(indexFile) : resolve(root, indexFile)
  const generatedHtml = indexPath.endsWith('.html') && !inside(root, indexPath)
  if (!existsSync(indexPath) || (!generatedHtml && !inside(root, indexPath))) {
    throw new Error(`course index is not an available publication input: ${indexFile}`)
  }
  const generatedRoot = ['index.qmd', 'index.md'].find(candidate => existsSync(join(root, candidate)))
  const indexRoot = generatedHtml ? generatedRoot : relative(root, indexPath).replace(/\\/g, '/')
  if (!indexRoot) throw new Error(`${root}: course checkout has no index.qmd or index.md`)
  const documents = [indexRoot]
  const decks = []
  const assets = []
  const links = []
  // The declared chapters, as stems, for deck correspondence below. Empty (and
  // therefore strict) when the checkout declares no book.
  const chapterStems = new Set(quartoBookRoots(root).map(chapter => basename(chapter).replace(/\.qmd$/i, '')))
  const text = readFileSync(indexPath, 'utf8')
  const matches = generatedHtml ? text.matchAll(HTML_LINK) : text.matchAll(MARKDOWN_LINK)
  for (const match of matches) {
    const cleaned = cleanTarget(match[1])
    if (!cleaned) continue
    if (generatedHtml) {
      const published = cleaned.replace(/^\.\//, '')
      if (!published.startsWith('book/')) continue
      const target = published.slice('book/'.length)
      if (target === 'index.html') continue
      const source = sourceForRenderedTarget(root, target) || correspondenceSourceForTarget(target, chapterStems)
      if (source) {
        links.push(target)
        if (source.endsWith('-slides.qmd')) addUnique(decks, source)
        else addUnique(documents, source)
      } else if (existsSync(join(root, target))) {
        links.push(target)
        addUnique(assets, target)
      } else if (generatedHtml) {
        // The landing renderer preserves every Schedule link. A target with
        // no current source or carried asset is reported by preview integration
        // and omitted from book membership until its source is ready.
        links.push(target)
      } else {
        throw new Error(`${indexPath}: published link has no course input: ${published}`)
      }
      continue
    }
    const absolute = resolve(dirname(indexPath), cleaned)
    if (!inside(root, absolute)) throw new Error(`${indexRoot}: link escapes course checkout: ${cleaned}`)
    const target = relative(root, absolute).replace(/\\/g, '/')
    links.push(target)
    let source = target.endsWith('.qmd') ? target : sourceForRenderedTarget(root, target)
    let correspondedSource = null
    if (!source && !target.endsWith('.qmd')) {
      correspondedSource = correspondenceSourceForTarget(target, chapterStems)
      if (correspondedSource) source = correspondedSource
    }
    if (source && (existsSync(join(root, source)) || source === correspondedSource)) {
      if (source.endsWith('-slides.qmd')) {
        addUnique(decks, source)
      } else {
        addUnique(documents, source)
      }
    } else if (existsSync(join(root, target))) {
      addUnique(assets, target)
    } else {
      throw new Error(`${indexRoot}: local publication link has no course input: ${target}`)
    }
  }
  return { version: 1, index: indexRoot, documents, decks, assets, links }
}

function findOpenTag(html, tag, id, className) {
  const pattern = new RegExp(`<${tag}\\b[^>]*>`, 'gi')
  let match
  while ((match = pattern.exec(html))) {
    if (!new RegExp(`\\bid=["']${id}["']`, 'i').test(match[0])) continue
    if (className && !new RegExp(`\\bclass=["'][^"']*\\b${className}\\b[^"']*["']`, 'i').test(match[0])) continue
    return match
  }
  return null
}

function extractElement(html, tag, id, className) {
  const open = findOpenTag(html, tag, id, className)
  if (!open) return null
  const innerStart = open.index + open[0].length
  const bounds = new RegExp(`<${tag}\\b|</${tag}\\s*>`, 'gi')
  bounds.lastIndex = innerStart
  let depth = 1
  let bound
  while ((bound = bounds.exec(html))) {
    depth += bound[0][1] === '/' ? -1 : 1
    if (depth === 0) return { start: open.index, end: bounds.lastIndex, innerStart, innerEnd: bound.index }
  }
  return null
}

function scheduleDateKey(cellHtml) {
  const text = cellHtml
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;| /g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return text.replace(/,[^,]*$/, '').trim()
}

/**
 * A static href rebased to the app book root, plus the extension-insensitive
 * stem used to recognise a link the app row already carries in another form
 * (the TLDA row links a chapter's `.qmd` source; the static row links its
 * rendered `.html` page). External, absolute, and fragment targets are not
 * schedule links and return null.
 */
function rebaseScheduleHref(rawHref) {
  const clean = rawHref.trim().replace(/^\.\//, '').split(/[?#]/, 1)[0]
  const rebased = clean.startsWith('book/') ? clean.slice('book/'.length) : clean
  if (!rebased || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(rebased) || rebased.startsWith('/')) return null
  return { rebased, stem: rebased.replace(/\.[^./]*$/, '') }
}

function anchorsIn(cellHtml) {
  return [...cellHtml.matchAll(/<a\b[^>]*\bhref=(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a>/gi)]
}

/**
 * Augment the app index's existing `section#schedule` with the navigation the
 * static `div.row#schedule` carries, matched row-by-row on date. Only the
 * static schedule slice is read: its wrapper, head, chrome, and sibling
 * sections never enter the app tree. A static link the app row already
 * carries in the same form is skipped; a static rendered (`.html`) link whose
 * stem the app row carries only as an authored (`.qmd`) source link takes over
 * that anchor's href, keeping the authored text — the source form cannot serve
 * from `book/` (sources ship at the output root), so the publication's
 * missing-link unwrap would otherwise strip it to bare text and the skip would
 * delete the chapter's navigation rather than dedupe it. A static link whose
 * member or asset is declared present is otherwise appended as a link rebased
 * to the app book root; anything else degrades to bare text, never a 404 link.
 * App-only rows (later dates with no static counterpart) are untouched.
 */
export function mergeStaticScheduleLinks(appHtml, staticHtml, isDeclaredMember) {
  const unchanged = () => ({ html: appHtml, augmented: 0 })
  const staticBlock = extractElement(staticHtml, 'div', 'schedule', 'row')
  if (!staticBlock) return unchanged()
  const appSection = extractElement(appHtml, 'section', 'schedule', null)
  if (!appSection) return unchanged()
  const staticCells = new Map()
  for (const row of staticHtml.slice(staticBlock.innerStart, staticBlock.innerEnd).matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [...row[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(cell => cell[1])
    if (cells.length < 2) continue
    const key = scheduleDateKey(cells[0])
    if (!key) continue
    if (!staticCells.has(key)) staticCells.set(key, [])
    staticCells.get(key).push(cells[1])
  }
  if (!staticCells.size) return unchanged()
  let augmented = 0
  const sectionHtml = appHtml.slice(appSection.innerStart, appSection.innerEnd)
  const merged = sectionHtml.replace(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi, (whole, inner) => {
    const cells = [...inner.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)]
    if (cells.length < 2) return whole
    const matches = staticCells.get(scheduleDateKey(cells[0][1]))
    if (!matches) return whole
    const have = new Set()
    const appAnchorsByStem = new Map()
    for (const anchor of anchorsIn(cells[cells.length - 1][1])) {
      const parsed = rebaseScheduleHref(anchor[2])
      if (!parsed) continue
      have.add(parsed.stem)
      if (!appAnchorsByStem.has(parsed.stem)) {
        appAnchorsByStem.set(parsed.stem, { full: anchor[0], href: anchor[2], quote: anchor[1], rebased: parsed.rebased })
      }
    }
    const substitutions = new Map()
    const additions = []
    for (const body of matches) {
      for (const anchor of anchorsIn(body)) {
        const parsed = rebaseScheduleHref(anchor[2])
        if (!parsed) continue
        if (have.has(parsed.stem)) {
          const app = appAnchorsByStem.get(parsed.stem)
          if (app && app.rebased !== parsed.rebased && !substitutions.has(app.full) && isDeclaredMember(parsed.rebased)) {
            substitutions.set(app.full, app.full.replace(
              `href=${app.quote}${app.href}${app.quote}`,
              `href=${app.quote}${parsed.rebased}${app.quote}`,
            ))
            augmented += 1
          }
          continue
        }
        have.add(parsed.stem)
        const text = anchor[3].replace(/<[^>]*>/g, '').trim()
        if (!text) continue
        additions.push(isDeclaredMember(parsed.rebased) ? ` <a href="${parsed.rebased}">${text}</a>` : ` ${text}`)
        augmented += 1
      }
    }
    if (!additions.length && !substitutions.size) return whole
    const cellFull = cells[cells.length - 1][0]
    let bodyFull = cellFull
    for (const [full, next] of substitutions) bodyFull = bodyFull.replace(full, () => next)
    const patched = bodyFull.replace(/<\/td\s*>$/i, () => `${additions.join('')}</td>`)
    return whole.replace(cellFull, () => patched)
  })
  return { html: appHtml.slice(0, appSection.innerStart) + merged + appHtml.slice(appSection.innerEnd), augmented }
}

/**
 * The schedule-link names a merge treats as servable: every declared
 * document, deck and asset in authored, rendered and book-rooted forms.
 * Shared with the ordinary index hook, which merges the live app index
 * against the same membership.
 */
export function scheduleDeclaredNames(spec) {
  const names = [...spec.documents, ...spec.decks, ...spec.assets].flatMap(source => {
    const rendered = source.replace(/\.qmd$/i, '.html')
    const names = [source, rendered, `book/${rendered}`, `book/${source}`]
    if (source.endsWith('-slides.qmd')) names.push(`decks/${source.replace(/\.qmd$/i, '.html')}`)
    return names
  })
  for (const output of spec.outputs || []) {
    if (typeof output?.file !== 'string') continue
    names.push(output.file, `book/${output.file}`)
  }
  return new Set(names)
}

/**
 * Merge the static schedule slice into the already-assembled app index. The
 * app index is the kept tree; the static index is read only for its
 * `div.row#schedule` navigation. When `indexFile` is not a generated static
 * index (the qmd/markdown path), there is nothing to merge. Missing members
 * degrade to text through the declared spec rather than becoming 404 links.
 */
function mergeAppIndexSchedule(outputDir, indexFile, spec) {
  const appIndexPath = join(outputDir, '_book', 'index.html')
  const staticIndex = resolve(indexFile)
  if (!existsSync(appIndexPath) || !existsSync(staticIndex) || staticIndex === appIndexPath) return { augmented: 0 }
  const declared = scheduleDeclaredNames(spec)
  const { html, augmented } = mergeStaticScheduleLinks(
    readFileSync(appIndexPath, 'utf8'),
    readFileSync(staticIndex, 'utf8'),
    href => declared.has(href),
  )
  if (augmented) writeFileSync(appIndexPath, html)
  return { augmented }
}

/** Explicitly linked downloads are publication artifacts, not Quarto pages. */
export function copyCourseAppAssets(courseDir, outputDir, spec, log = console.log) {
  const skipped = []
  for (const rel of spec.assets) {
    const source = join(courseDir, rel)
    if (!existsSync(source)) {
      skipped.push({ source: rel, reason: 'asset missing' })
      log(`[course-app] skipped ${rel}: asset missing`)
      continue
    }
    const destination = join(outputDir, rel)
    mkdirSync(dirname(destination), { recursive: true })
    cpSync(source, destination)
  }
  return skipped
}

/**
 * The membership's pages, in membership order: one declared source can
 * generate several pages (a master homework's `output-file:` solutions
 * render shares its master's source.file), so the index is source to
 * every page from that source, never source to one page. Shared with the
 * chapter post-hook, which refreshes the same derived manifests live.
 */
export function selectMembershipPages(allPages, sources, outputs = null, { onMissingOutput = null } = {}) {
  const pagesBySource = new Map()
  for (const page of allPages) {
    const source = page?.source?.file
    if (!source) continue
    if (!pagesBySource.has(source)) pagesBySource.set(source, [])
    pagesBySource.get(source).push(page)
  }
  if (!Array.isArray(outputs) || outputs.length === 0) {
    return sources.flatMap(source => pagesBySource.get(source) || [])
  }
  const pageByFile = new Map(allPages.map(page => [normalizePageFile(page.file), page]))
  const outputsBySource = new Map()
  const seenOutputs = new Set()
  for (const output of outputs) {
    if (!output || typeof output.source !== 'string' || typeof output.file !== 'string') continue
    const key = `${output.source}\0${normalizePageFile(output.file)}`
    if (seenOutputs.has(key)) continue
    seenOutputs.add(key)
    if (!outputsBySource.has(output.source)) outputsBySource.set(output.source, [])
    outputsBySource.get(output.source).push(output)
  }
  return sources.flatMap(source => (outputsBySource.get(source) || []).flatMap(output => {
    const page = pageByFile.get(normalizePageFile(output.file))
    if (!page) {
      if (typeof onMissingOutput === 'function') {
        onMissingOutput(output.file, source)
        return []
      }
      throw new Error(`declared course output is absent from the TLDA build: ${output.file} (${source})`)
    }
    if (page?.source?.file !== source) {
      throw new Error(`declared course output ${output.file} belongs to ${page?.source?.file || 'an unknown source'}, expected ${source}`)
    }
    return [page]
  }))
}

function normalizePageFile(file) {
  return String(file || '').replace(/\\/g, '/').replace(/^_book\//, '')
}

/**
 * Renumber a page-numbered ToC onto a page subset: entries for dropped
 * pages fall out and the survivors take their new positions. Same shared
 * rule as above.
 */
export function filterTocToSelected(oldToc, allPages, pages, membershipSources) {
  const oldIndexByFile = new Map(allPages.map((page, index) => [page.file, index + 1]))
  const newIndexByOld = new Map(pages.map((page, index) => [oldIndexByFile.get(page.file), index + 1]))
  return oldToc
    .filter(entry => entry.unbuilt
      ? membershipSources.has(entry.source)
      : newIndexByOld.has(entry.page))
    .map(entry => entry.unbuilt ? entry : ({ ...entry, page: newIndexByOld.get(entry.page) }))
}

/** Compile an already-built TLDA project into the published course app tree. */
export async function assembleCourseAppSite(courseDir, indexFile, builtDir, outputDir, suppliedSpec = null, log = console.log, membershipSpec = null, { onMissingOutput = null } = {}) {
  const sourceRoot = resolve(courseDir)
  const builtRoot = resolve(builtDir)
  const outputRoot = resolve(outputDir)
  if (outputRoot === sourceRoot || outputRoot === builtRoot ||
      inside(outputRoot, sourceRoot) || inside(outputRoot, builtRoot) ||
      inside(sourceRoot, outputRoot) || inside(builtRoot, outputRoot)) {
    throw new Error('course app output must be separate from the course source and TLDA build')
  }
  const pageInfoPath = join(builtDir, 'page-info.json')
  if (!existsSync(pageInfoPath)) throw new Error(`built TLDA output has no page-info.json: ${builtDir}`)
  const allPages = JSON.parse(readFileSync(pageInfoPath, 'utf8'))
  // One declared source can generate several pages (a master homework's
  // `output-file:` solutions render shares its master's source.file), so the
  // index is source → every page from that source, never source → one page.
  const pagesBySource = new Map()
  for (const page of allPages) {
    const source = page?.source?.file
    if (!source) continue
    if (!pagesBySource.has(source)) pagesBySource.set(source, [])
    pagesBySource.get(source).push(page)
  }
  const membership = membershipSpec || await deriveCourseBookSpec(courseDir)
  const announcementSpec = deriveCourseAppSpec(courseDir, indexFile)
  const membershipSources = new Set([...membership.documents, ...membership.decks])
  const membershipPages = values => selectMembershipPages(
    allPages, values.filter(source => membershipSources.has(source)), membership.outputs, { onMissingOutput },
  )
  const renderedSourcePages = values => suppliedSpec
    ? selectMembershipPages(allPages, values, suppliedSpec.outputs, { onMissingOutput })
    : []
  const spec = {
    ...announcementSpec,
    documents: [...new Set([...membershipPages(membership.documents), ...(suppliedSpec ? renderedSourcePages(suppliedSpec.documents) : [])].map(page => page.source.file))],
    decks: [...new Set([...membershipPages(membership.decks), ...(suppliedSpec ? renderedSourcePages(suppliedSpec.decks) : [])].map(page => page.source.file))],
    assets: suppliedSpec
      ? [...new Set([...announcementSpec.assets, ...suppliedSpec.assets])]
      : announcementSpec.assets,
    outputs: [...new Map([...(membership.outputs || []), ...(suppliedSpec?.outputs || [])]
      .map(output => [`${output.source}\0${normalizePageFile(output.file)}`, output])).values()],
    links: suppliedSpec
      ? [...new Set([...announcementSpec.links, ...suppliedSpec.links])]
      : announcementSpec.links,
  }
  const wantedSources = [...spec.documents, ...spec.decks]
  const missing = wantedSources.filter(source => !pagesBySource.has(source))
  if (missing.length) throw new Error(`declared course input is absent from the TLDA build: ${missing.join(', ')}`)
  const pages = selectMembershipPages(allPages, wantedSources, spec.outputs, { onMissingOutput })
  if (typeof onMissingOutput === 'function') {
    const selectedOutputs = new Set(pages.map(page => `${page.source.file}\0${normalizePageFile(page.file)}`))
    spec.outputs = spec.outputs.filter(output => selectedOutputs.has(`${output.source}\0${normalizePageFile(output.file)}`))
  }

  rmSync(outputDir, { recursive: true, force: true })
  mkdirSync(dirname(outputDir), { recursive: true })
  cpSync(builtDir, outputDir, { recursive: true })
  const selectedFiles = new Set(pages.map(page => page.file))
  const selectedSources = new Set(pages.map(page => page?.source?.file).filter(Boolean))
  for (const page of allPages) {
    if (selectedFiles.has(page.file)) continue
    rmSync(join(outputDir, page.file), { force: true })
    const source = page?.source?.file
    if (source && !selectedSources.has(source)) rmSync(join(outputDir, source), { force: true })
    const support = join(outputDir, page.file.replace(/\.html$/i, '_files'))
    if (existsSync(support) && statSync(support).isDirectory()) rmSync(support, { recursive: true, force: true })
  }

  const oldTocPath = join(builtDir, 'toc.json')
  const toc = existsSync(oldTocPath)
    ? filterTocToSelected(JSON.parse(readFileSync(oldTocPath, 'utf8')), allPages, pages, membershipSources)
    : pages.map((page, index) => ({ title: page.title, level: page.variant === 'slides' ? 'section' : 'chapter', page: index + 1 }))
  writeFileSync(join(outputDir, 'page-info.json'), `${JSON.stringify(pages, null, 2)}\n`)
  writeFileSync(join(outputDir, 'toc.json'), `${JSON.stringify(toc, null, 2)}\n`)
  copyCourseAppAssets(courseDir, outputDir, spec, log)
  mergeAppIndexSchedule(outputDir, indexFile, spec)
  writeFileSync(join(outputDir, 'course-app-spec.json'), `${JSON.stringify(spec, null, 2)}\n`)
  return { spec, pages, toc }
}
