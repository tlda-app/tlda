// A project's own declaration of what belongs in its dependency closure.
//
// Skip, 2026-10-04, after catching the wrong version of this: the app had
// `const QMD_WALK_EXCLUDES = ['_extensions']` hardcoded in
// `daemon/git-project-sync.mjs`, which is his course's layout written into tlda. His
// question was *"are you putting app code in the book or book config code in the
// app?"*, and the answer was the second. Then the mechanism: *"have a fucking exclude
// pattern"*, *"for the walker"*, *".closure"*, *"like a gitignore"*, *"or like
// gitinclude"*, *"both"*.
//
// So the split is: the app provides the walker's `exclude` option and reads this file;
// the VALUES live in the project's own repository. Any project can use it and tlda
// knows nothing about any particular one.
//
// BOTH DIRECTIONS, because a walk can be wrong either way. It can reach something that
// is not authored content — `quarto add` writes `_extensions/` and nobody authors it —
// and it can miss something that is, because nothing in the text refers to it: a file
// named only by `_quarto.yml`, or one reached through a computed path the walker
// deliberately does not follow.
//
// FORMAT, `.gitignore`-shaped because that is the file every author here already knows:
// one project-relative path per line, `#` comments, blank lines ignored, and `!` in
// front to mean the opposite — a member regardless of whether anything refers to it.
// A plain line is a prefix and matches the path itself plus everything under it.
//
//   # quarto add writes this; nobody authors it
//   _extensions
//
//   # the theme: only _quarto.yml names it, so no walk finds it
//   !class.scss
//
// WHAT IT IS NOT. It does not decide what the BUILD needs — an excluded path can still
// be essential to rendering, and extraction deliberately carries `_extensions` for
// exactly that reason. It declares what is part of the project's authored content,
// which is the membership question.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const CLOSURE_CONFIG_NAME = '.closure'

/**
 * `{ excludes, includes }` a project declares, both `[]` when it declares none.
 *
 * An absent file means no declarations, which is the honest default: a project that has
 * not spoken is not asking for anything. An UNREADABLE file throws, naming the path,
 * rather than being treated as absent — the two have different causes, only one is
 * normal, and quietly reading a broken declaration as "no declarations" would change
 * the closure with nobody to notice.
 */
export function readClosureConfig(projectDir) {
  const abs = join(projectDir, CLOSURE_CONFIG_NAME)
  if (!existsSync(abs)) return { excludes: [], includes: [] }
  let text
  try {
    text = readFileSync(abs, 'utf8')
  } catch (error) {
    throw new Error(`${abs}: cannot be read: ${error?.message || error}`, { cause: error })
  }
  return parseClosureConfig(text)
}

export function parseClosureConfig(text) {
  const excludes = []
  const includes = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const negated = line.startsWith('!')
    const body = negated ? line.slice(1).trim() : line
    // Normalised the way every other path in the closure is, so `./_extensions/`
    // written by hand matches a walked `_extensions/...`.
    const path = body.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '')
    if (!path || path.startsWith('..')) continue
    const into = negated ? includes : excludes
    if (!into.includes(path)) into.push(path)
  }
  return { excludes, includes }
}
