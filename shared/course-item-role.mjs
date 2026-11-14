import { parse as parseYaml } from 'yaml'
import { bookItemProjectName } from './quarto-project-config.mjs'

/**
 * A course document's `tlda-role`, in three states.
 *
 *   main    the project's canonical deliverable: the deck, chapter or homework
 *           the project exists to make. It lives in its own project, named
 *           after it.
 *   source  source material inside a project (an old homework read while
 *           writing a deck). It is what source accounting counts.
 *   absent  neutral. Includes, notes, rehearsals and scratch files need no
 *           annotation and are neither a deliverable nor accounted source.
 *
 * Authored as `tlda-role: <role>` or `tlda: { role: <role> }` in front matter.
 */
export const TLDA_ROLES = Object.freeze(['main', 'source'])

function frontMatter(text) {
  const front = String(text ?? '').match(/^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!front) return null
  try {
    return parseYaml(front[1])
  } catch {
    return null
  }
}

/** The authored role string, or undefined when none is authored. Not validated. */
export function authoredTldaRole(text) {
  const parsed = frontMatter(text)
  const role = parsed?.['tlda-role'] ?? parsed?.tlda?.role
  return typeof role === 'string' && role.trim() ? role.trim() : undefined
}

/** Where `tlda classroom new` puts each kind of item, by the course's layout. */
export const COURSE_ITEM_DIRECTORIES = Object.freeze({ deck: 'decks', chapter: 'chapters', homework: 'homework' })

export function courseItemPath(kind, name) {
  const dir = COURSE_ITEM_DIRECTORIES[kind]
  if (!dir) throw new Error(`Unknown course item kind ${JSON.stringify(kind)}; expected one of ${Object.keys(COURSE_ITEM_DIRECTORIES).join(', ')}`)
  if (!/^[a-z0-9][a-z0-9-]*$/.test(String(name || ''))) {
    throw new Error(`Course item name ${JSON.stringify(name)} must be lowercase letters, digits and hyphens, starting with a letter or digit; it becomes ${dir}/<name>.qmd, project <name> and branch tlda/<name>`)
  }
  return `${dir}/${name}.qmd`
}

/**
 * The course document a schedule link leads to, or null when it leads out of
 * the course. The same mapping as the course generator's `link_source`: a page
 * resolves to its source, a solutions page and a handout to their master.
 * Solutions are placed with their master, so the master is returned.
 */
export function scheduleLinkSource(target) {
  const path = String(target).split('#', 1)[0].split('?', 1)[0]
  if (!path || /^(?:[a-z][a-z0-9+.-]*:|\/\/|\/)/i.test(path)) return null
  if (path.endsWith('-handout.zip')) return `homework/${path.split('/').pop().slice(0, -'-handout.zip'.length)}.qmd`
  if (path.endsWith('-solutions.html')) return `${path.slice(0, -'-solutions.html'.length)}.qmd`
  if (path.endsWith('.solutions.qmd')) return `${path.slice(0, -'.solutions.qmd'.length)}.qmd`
  if (path.endsWith('.html')) return `${path.slice(0, -'.html'.length)}.qmd`
  if (path.endsWith('.qmd')) return path
  return null
}

const SCHEDULE_LINK = /(?<!!)\[[^\]]*\]\(([^)\s]+)[^)]*\)/g

/**
 * Every course source the schedule (`bin/schedule.json`) names, readiness
 * ignored: each session's `primary` and each link in its row text, with the
 * date the session takes. Dates attach positionally to sessions and
 * cancellations, as the course generator attaches them.
 *
 * Returns Map<source, string[] of session dates>.
 */
export function scheduledCourseSources(scheduleText, label = 'bin/schedule.json') {
  let data
  try {
    data = JSON.parse(scheduleText)
  } catch (error) {
    throw new Error(`${label} is not JSON (${error.message})`)
  }
  if (!Array.isArray(data?.content) || !Array.isArray(data?.dates)) {
    throw new Error(`${label} holds no "dates" and "content" lists`)
  }
  const scheduled = new Map()
  const add = (source, date) => {
    if (!source) return
    const dates = scheduled.get(source) || []
    if (!dates.includes(date)) dates.push(date)
    scheduled.set(source, dates)
  }
  let dateIndex = 0
  for (const entry of data.content) {
    if (!Array.isArray(entry)) continue
    const [kind, payload] = entry
    if (kind !== 'session' && kind !== 'cancellation') continue
    const date = data.dates[dateIndex++] ?? `session ${dateIndex}`
    if (kind !== 'session' || !payload || typeof payload !== 'object') continue
    if (typeof payload.primary === 'string') add(scheduleLinkSource(payload.primary), date)
    for (const match of String(payload.text || '').matchAll(SCHEDULE_LINK)) add(scheduleLinkSource(match[1]), date)
  }
  return scheduled
}

/**
 * Deliverables that live in the wrong project.
 *
 * `scheduled` is the map from `scheduledCourseSources`. `homed` is the set of
 * sources present where their own project reads them: course `main`, the
 * branch `tlda/<owner>`, or the owner's bound checkout. `projects` lists each
 * project's documents: `[{ name, documents: [{ path, role, origin }] }]`, where
 * `role` is the document's authored role in that project's checkout and
 * `origin` says how it was found there (a declared root, or a file the
 * project's branch added).
 *
 * Every item checkout is a full course checkout, so another item's document in
 * a project is normal when it is read there: an old homework open beside the
 * deck being written. It LIVES there only when that project holds its sole
 * copy, i.e. it is not homed. Such a document is refused when it is
 *   - marked `tlda-role: main`: a main deliverable lives in its own project; or
 *   - scheduled and unannotated: the schedule names a deliverable whose only
 *     copy is in some other item's project.
 * A document marked `tlda-role: source` is source material and allowed there.
 * An unannotated, unscheduled document is neutral anywhere. An authored role
 * that is neither `main` nor `source` is refused wherever it appears.
 */
export function courseItemPlacementErrors({ scheduled, homed, projects }) {
  const errors = []
  for (const project of projects) {
    for (const doc of project.documents || []) {
      if (doc.role !== undefined && !TLDA_ROLES.includes(doc.role)) {
        errors.push({ kind: 'unknown-role', project: project.name, source: doc.path, role: doc.role, origin: doc.origin,
          message: `${doc.path} in project ${project.name} (${doc.origin}) declares tlda-role: ${doc.role}; a role is main, source, or absent` })
        continue
      }
      const owner = bookItemProjectName(doc.path)
      if (owner === project.name || homed.has(doc.path) || doc.role === 'source') continue
      const dates = scheduled.get(doc.path)
      if (doc.role === 'main') {
        errors.push({ kind: 'second-main', project: project.name, source: doc.path, owner, dates: dates || [], origin: doc.origin,
          message: `${doc.path} is marked tlda-role: main but its only copy is in project ${project.name} (${doc.origin}); a main deliverable lives in its own project ${owner}, on branch tlda/${owner}` })
      } else if (dates) {
        errors.push({ kind: 'misplaced', project: project.name, source: doc.path, owner, dates, origin: doc.origin,
          message: `${doc.path} is scheduled (${dates.join(', ')}) but its only copy is in project ${project.name} (${doc.origin}), not in its own project ${owner} on branch tlda/${owner}; mark it tlda-role: source if it is source material for ${project.name}` })
      }
    }
  }
  return errors
}
