/**
 * A place in a tlda document, written as the page's own route plus a fragment:
 *
 *   /docs/<project>/<file>.html#L420            a line
 *   /docs/<project>/<file>.html#L12-L40         a range of lines
 *   /docs/<project>/<file>.html#L12@shared/x.qmd  a line in an included file
 *   /docs/<project>/<deck>.html#their-peers     a slide, by its section id
 *   /docs/<project>/<deck>.html#their-peers:frame-3  that slide at frame 3
 *
 * A slide's id is the one Pandoc derives from its title. `:frame-<n>` is the
 * ref `view` prints, frame 1 being the slide before any of its
 * fragments. A past build's route
 * (`/docs/<project>/history/shadow-<hash>/quarto/<file>.html`) takes the same
 * fragments.
 */

export const DOC_PLACE_RE = /^(?:https?:\/\/[^/\s"]+)?(\/docs\/([^/"#?\s]+)\/(?:history\/shadow-([0-9a-f]{7,40})\/quarto\/)?([^"#?\s]+?\.html))(?:#([^"\s]*))?$/i

const LINE_FRAGMENT_RE = /^L(\d+)(?:-L?(\d+))?(?:@(.+))?$/
const SLIDE_FRAGMENT_RE = /^([A-Za-z][\w.-]*?)(?::frame-(\d+))?$/

/**
 * @typedef {{ kind: 'line', line: number, endLine?: number, file?: string }} DocLinePlace
 * @typedef {{ kind: 'slide', slideId: string, frame?: number }} DocSlidePlace
 */

/**
 * The place a fragment names, or null when it names none.
 * @param {string} fragment
 * @returns {DocLinePlace | DocSlidePlace | null}
 */
export function parseDocPlaceFragment(fragment) {
  const text = String(fragment || '').replace(/^\/+/, '')
  const line = LINE_FRAGMENT_RE.exec(text)
  if (line) {
    const start = Number(line[1])
    const end = line[2] ? Number(line[2]) : null
    return {
      kind: /** @type {const} */ ('line'),
      line: start,
      ...(end !== null && end > start ? { endLine: end } : {}),
      ...(line[3] ? { file: line[3] } : {}),
    }
  }
  const slide = SLIDE_FRAGMENT_RE.exec(text)
  if (slide) return { kind: /** @type {const} */ ('slide'), slideId: slide[1], ...(slide[2] ? { frame: Number(slide[2]) } : {}) }
  return null
}

/**
 * Build-internal asset directories under `/docs/<project>/_assets/...` are not
 * project-relative document addresses.
 * @param {string} file
 */
export function isAssetDocPath(file) {
  return typeof file === 'string' && /(?:^|\/)_assets(?:\/|$)/.test(file)
}

/**
 * A document place link: its page route (`url`), project, past build, file
 * and the place its fragment names. Null for anything else, including a
 * fragment that names no place or a build-internal `_assets/` path.
 * @param {string} href
 */
export function parseDocPlace(href) {
  const m = String(href || '').match(DOC_PLACE_RE)
  if (!m) return null
  const [, url, project, version, file, fragment] = m
  if (isAssetDocPath(file)) return null
  const place = fragment ? parseDocPlaceFragment(fragment) : null
  if (fragment && !place) return null
  return { url, project, version: version || null, file, fragment: fragment || '', place }
}
