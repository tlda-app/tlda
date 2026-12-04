// Protected sites: the publication destinations where an agent's course post
// waits for the operator's approval. They are the `protectedSites` setting in
// server.yaml, a list of push URLs:
//
//   protectedSites:
//     - https://example.com/course-owner/course-site.git
//
// An agent's post to a listed URL is held for approval; a post to any other
// URL goes straight through. No setting means every agent post is held, as
// before the setting existed: leaving it out never makes a site unprotected.
// An empty list holds nothing. A setting that does not load holds every
// agent post, with a warning naming the file, the key and the error.
//
// A URL matches only when it is exactly the push URL the publisher checks,
// as `git remote get-url --push <remote>` prints it.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { CONFIG_DIR } from './config.mjs'
import { inFleetWriterContext } from './reviewed-writer.mjs'

const SERVER_YAML = join(CONFIG_DIR, 'server.yaml')

/** Throws a message naming the bad field; returns the setting unchanged. */
export function validateProtectedSites(value, label = 'server config') {
  if (!Array.isArray(value)) throw new Error(`${label}: "protectedSites" must be a list of push URLs (empty for none)`)
  const seen = new Set()
  value.forEach((entry, index) => {
    const at = `${label}: protectedSites[${index}]`
    if (typeof entry !== 'string' || !entry.trim()) throw new Error(`${at} must be a non-empty push URL string`)
    if (entry !== entry.trim() || /\s/.test(entry)) throw new Error(`${at} must be a push URL with no whitespace: ${JSON.stringify(entry)}`)
    if (seen.has(entry)) throw new Error(`${at} repeats ${entry}`)
    seen.add(entry)
  })
  return value
}

/**
 * The `protectedSites` setting of this machine's server.yaml, read on its own:
 * `{ setting, warning }`. `setting` is the list, or null when every agent post
 * is held (no file, no key, or a key that does not load; the last comes back
 * with a warning).
 */
export function readProtectedSites() {
  if (!existsSync(SERVER_YAML)) return { setting: null }
  let document
  try { document = parseYaml(readFileSync(SERVER_YAML, 'utf8')) } catch (error) {
    return { setting: null, warning: `every agent course post is held for approval: ${SERVER_YAML} does not parse as YAML (${String(error.message).split('\n')[0].trim()}), so its protectedSites key cannot be read` }
  }
  try {
    const value = document && typeof document === 'object' ? document.protectedSites : undefined
    if (value === undefined || value === null) return { setting: null }
    return { setting: validateProtectedSites(value, SERVER_YAML) }
  } catch (error) {
    return { setting: null, warning: `every agent course post is held for approval: key protectedSites in ${SERVER_YAML} does not load (${error.message})` }
  }
}

/**
 * Whether a post to push URL `url` must wait for the operator: only an
 * agent's post, and only to a protected site (every site when unset).
 */
export function publicationNeedsApproval(url, env = process.env) {
  if (!inFleetWriterContext(env)) return false
  const { setting, warning } = readProtectedSites()
  if (warning) console.error(`class-publish: ${warning}`)
  return setting === null || setting.includes(url)
}
