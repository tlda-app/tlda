// What a projection's build needs that its revision does not carry.
//
// THE ASYMMETRY THIS EXISTS FOR. A book's owner revision carries every tracked file,
// `_extensions` included, so the owner can render a chapter declaring `format:
// live-html`. A PROJECTION's revision carries only its own closure members, and
// `_extensions` is deliberately not one: Skip's `.closure` excludes it with his reason
// attached — *"quarto add writes this; nobody authors it"* — and his rule is that tlda
// versions the documents, not the in-repo code. So the same chapter renders as part of
// the book and fails as a projection with `Unable to read the extension 'live'`.
//
// NOT A MEMBERSHIP FIX. Admitting `_extensions` would version `quarto add` output as
// authored content, which is the thing the exclusion exists to prevent. This is the
// other category, and it already exists in the build instance: `carry()` brings in
// knitr `<stem>_cache/` directories, private caches and the prior `output`, none of
// which are revision members. The closure-config header names the category in exactly
// these terms — *"a REQUIREMENT the build satisfies, not content the author wrote."*
//
// FROM THE OWNER'S REVISION, NOT THE CHECKOUT. A build that reads the working tree
// depends on disk state rather than on a version, so it would be unreproducible by
// construction and would fail differently depending on who had edited the tree since.
// Every expensive confusion of 2026-10-04 was disk and revision disagreeing.
//
// NARROW, NOT EVERYTHING. Only the extension a document actually declares is carried.
// Carrying every extension would be simpler and would make a resolution bug invisible:
// if this stops finding what a document needs, the build fails loudly with the Quarto
// error above, which is a good error. Over-carrying would succeed silently and hide it.
import { parse as parseYaml } from 'yaml'

/** `_extensions/<org>/<name>/_extension.yml` and nothing else. */
const EXTENSION_MANIFEST = /^_extensions\/[^/]+\/[^/]+\/_extension\.yml$/

/**
 * The format names declared for a document, by Quarto's precedence rather than a union.
 *
 * NEAREST DECLARATION WINS, and this is not a refinement — it is the difference between
 * carrying what a document needs and carrying what the project mentions. Measured on
 * Skip's course: `_quarto.yml:93` declares `format: live-html` project-wide, and
 * `homework/_metadata.yml` overrides it to `format: html`. So every chapter needs the
 * live extension and no homework does, which is exactly why `homework-bootstrap` built
 * successfully at 09:50 without it. A union would have carried `live` for homework too —
 * harmless output, but it would hide a resolution bug behind a success.
 *
 * `sources` is therefore ordered nearest-first: the document's front matter, then each
 * `_metadata.yml` from its directory upward, then the project config. The first source
 * that declares any format answers; later ones are not consulted.
 */
export function declaredFormatNames(sources) {
  const names = new Set()
  const visit = value => {
    if (typeof value === 'string') names.add(value.trim())
    else if (Array.isArray(value)) value.forEach(visit)
    else if (value && typeof value === 'object') for (const key of Object.keys(value)) names.add(key.trim())
  }
  for (const text of sources) {
    if (!text) continue
    // Front matter, or a whole config file. A config has no fences, so the same
    // parse covers both: take the first YAML document either way.
    const fenced = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
    let parsed = null
    try {
      parsed = parseYaml(fenced ? fenced[1] : text) ?? null
    } catch {
      // A document whose front matter does not parse is Quarto's problem to report,
      // not a reason to carry nothing: fall through and let the build say so.
      continue
    }
    if (parsed && typeof parsed === 'object' && parsed.format !== undefined) {
      visit(parsed.format)
      names.delete('')
      // Nearest declaration wins: stop at the first source that declares one.
      if (names.size) return [...names]
    }
  }
  names.delete('')
  return [...names]
}

/**
 * Which `_extensions` paths in `ownerFiles` provide any of `formatNames`.
 *
 * An extension declares what it contributes in its own `_extension.yml`
 * (`contributes.formats`), which is how Quarto resolves it — so this reads the
 * manifests rather than guessing from directory names. A format like `live-html` is
 * matched by its base too, because an extension contributing `common` or `html`
 * supplies `<name>-html`: `live-html` is the `live` extension in html flavour.
 *
 * Returns whole directory prefixes, because an extension is a directory — its lua
 * filters and resources are as required as its manifest.
 */
export function requiredExtensionPaths(ownerFiles, formatNames) {
  const wanted = new Set()
  for (const name of formatNames) {
    wanted.add(name)
    const dash = name.lastIndexOf('-')
    if (dash > 0) wanted.add(name.slice(0, dash))
  }
  const dirs = new Set()
  for (const path of ownerFiles) {
    if (!EXTENSION_MANIFEST.test(path)) continue
    const dir = path.slice(0, path.lastIndexOf('/'))
    const extensionName = dir.slice(dir.lastIndexOf('/') + 1)
    if (wanted.has(extensionName)) dirs.add(dir)
  }
  return [...dirs].sort()
}

/** Every owner path under the given directory prefixes. */
export function filesUnder(ownerFiles, dirs) {
  if (!dirs.length) return []
  return ownerFiles.filter(path => dirs.some(dir => path === dir || path.startsWith(`${dir}/`))).sort()
}

/**
 * A project record's declared document roots, normalised.
 *
 * ONE DEFINITION, because two callers now need it from different layers: the worker
 * (`declaredRootOf`, which delegates here) and job dispatch, which resolves requirements
 * server-side. A second copy is how `compiler-cache-items.mjs` describes its own origin —
 * two spellings of one set that drifted for four hours.
 */
export function declaredRootsOf(project) {
  const clean = value => String(value).replace(/\\/g, '/').replace(/^\.?\/+/, '')
  const stored = Array.isArray(project?.documentRoots) ? project.documentRoots : []
  const paths = stored.map(entry => (typeof entry === 'string' ? entry : entry?.path)).filter(Boolean)
  if (paths.length > 0) return [...new Set(paths.map(clean))]
  return project?.mainFile ? [clean(project.mainFile)] : []
}

/**
 * Which owner paths a projection's build requires, resolved where the journal lives.
 *
 * SERVER-SIDE BY CONSTRUCTION. Finding the owner's accepted revision needs
 * `listRevisionLifecycles`, which reads `operations.json` — a server-side sidecar never
 * synced to an executor workspace. `source-lifecycle.mjs:13-18` states this and attaches
 * a measurement; a worker-side lookup finds an empty journal and returns nothing, which
 * is indistinguishable from a document that declares no extensions. Measured on the
 * deployed executor 2026-10-04: both project records present, neither lifecycle journal.
 *
 * So this returns PATHS, not bytes. The live extension is 21.3 MB on Skip's course, so
 * the content cannot travel in a job; the worker reads these paths from the owner's git,
 * which needs no journal.
 *
 * `null` when there is nothing to send — not a projection, or its document declares no
 * extension. The job then carries no `requirements` field and the receiver falls back,
 * matching how `scopeHeads` and `liveRoots` already travel.
 *
 * Every failure here THROWS rather than returning null, because the two are not the same
 * fact: null means "resolved, needs nothing" and a throw means "could not resolve". The
 * caller decides whether to fail the build or send the job without requirements — that
 * is its policy, not this function's.
 */
export async function resolveProjectionRequirements({ project, roots, lifecycleFor, statusOf }) {
  const owner = project?.sourceOwner
  if (!owner) return null
  if (!Array.isArray(roots) || !roots.length) return null

  const ownerLifecycle = await lifecycleFor(owner)
  const status = statusOf(ownerLifecycle.listRevisionLifecycles(owner))
  if (!status?.sourceRevision) {
    throw new Error(`owner ${owner} has no accepted source revision to resolve requirements from`)
  }
  const revision = status.sourceRevision
  const ownerRevision = await ownerLifecycle.readRevision(revision)
  const ownerPaths = (ownerRevision?.files || []).map(entry => entry.path).filter(Boolean)
  if (!ownerPaths.length) {
    throw new Error(
      `owner ${owner} revision ${revision} read back with no files; an accepted revision lists`
      + ' what it carries, so this is a failed read rather than an empty revision',
    )
  }

  const wanted = new Set()
  for (const root of roots) {
    const ordered = configChainFor(root).filter(path => ownerPaths.includes(path))
    const blobs = await ownerLifecycle.readRevisionFiles(revision, ordered)
    const unreadable = ordered.filter(path => !blobs.get(path))
    if (unreadable.length) {
      // ANY unreadable config, not only all of them: precedence makes a partial read
      // WRONG rather than incomplete. An unreadable front matter falls through to
      // `_quarto.yml` and adopts the project-wide format the document overrides.
      throw new Error(
        `owner ${owner} revision ${revision} could not read ${unreadable.length} of`
        + ` ${ordered.length} configuration file(s) for ${root} (${unreadable.join(', ')})`,
      )
    }
    const formats = declaredFormatNames(ordered.map(path => blobs.get(path).toString('utf8')))
    for (const dir of requiredExtensionPaths(ownerPaths, formats)) wanted.add(dir)
  }

  const paths = filesUnder(ownerPaths, [...wanted])
  if (!paths.length) return null
  return { owner, revision, paths }
}

/**
 * A document's configuration sources in Quarto's precedence order, nearest first:
 * the document, each `_metadata.yml` from its directory upward, then the project config.
 */
function configChainFor(root) {
  const chain = [root]
  let dir = root.includes('/') ? root.slice(0, root.lastIndexOf('/')) : ''
  for (;;) {
    for (const name of ['_metadata.yml', '_metadata.yaml']) chain.push(dir ? `${dir}/${name}` : name)
    if (!dir) break
    dir = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : ''
  }
  chain.push('_quarto.yml', '_quarto.yaml', '_quarto_book.yml', '_quarto_book.yaml')
  return chain
}
