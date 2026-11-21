import { lstat, mkdir, writeFile, symlink } from 'node:fs/promises'
import { dirname, posix } from 'node:path'

function admittedPath(value) {
  const path = String(value || '').replace(/\\/g, '/')
  if (!path || path.startsWith('/') || posix.normalize(path) !== path || path.split('/').includes('..')) {
    throw new Error(`source link escapes accepted revision: ${value}`)
  }
  return path
}

function modeFor(entry) {
  return entry.mode === '100755' ? 0o755 : 0o644
}

// Resolve one revision link to its tree-relative target, by the rule the
// render materialization enforces below: no absolute targets, no escapes.
// Shared with admission, which re-links the touch-tree by this same rule
// instead of writing target strings as document bytes.
export function resolveRevisionLinkTarget(linkPath, blob) {
  if (blob === undefined || blob === null) throw new Error(`accepted revision is missing ${linkPath}`)
  const link = blob.toString('utf8').replace(/\\/g, '/')
  if (link.startsWith('/')) throw new Error(`source link has external target: ${linkPath}`)
  return admittedPath(posix.normalize(posix.join(posix.dirname(linkPath), link)))
}

// Returns what it wrote: { files, bytes }. Every byte passes through here
// already, so the count is exact and free, and without it the caller's timing
// reports milliseconds with nothing to divide them by. A phase that says "13
// seconds" and not how much it moved cannot tell a slow copy from a big one,
// and those want opposite fixes. This is the link-materializing path, which is
// the one qmd projects take — so it is precisely the path a chapter build uses.
export async function materializeAcceptedRevision({ revision, lifecycle, destination, omitted = new Set(['.mcp.json']), cloneDirectory = null }) {
  const entries = new Map((revision?.files || []).map(entry => [admittedPath(entry.path), entry]))
  // Not `files`/`bytes`: `bytes` is already the file buffer inside materialize(),
  // and the shadow makes the counter assign to a const at runtime only.
  let fileCount = 0
  let byteCount = 0

  // ONE spawn for every blob, rather than one per file.
  //
  // Measured on testing 2026-09-12, materialising the same 1.5MB of source:
  // 49 files took 434ms, 800 files took 6755ms. Same bytes, 15.6x apart. The
  // per-file `git cat-file blob` subprocess was ~8.5ms and the file COUNT was
  // the whole cost, which is why a whole-book project made every edit slower
  // however small the edit -- the thing this repository promised it would not
  // do.
  //
  // Every admitted blob is read, including any a link happens to shadow. The
  // walk below visits nearly all of them anyway, and one spawn for a superset
  // beats two passes to compute an exact set.
  // The manifest's sha256 field holds Git's blob identity. Multiple paths
  // can name the same blob; read those bytes once within this revision while
  // still materializing each path with its own mode and link semantics.
  const pathForBlob = new Map()
  const readPathFor = new Map()
  for (const [path, entry] of entries) {
    if (entry.mode === '160000') continue
    const key = entry.sha256 || `path:${path}`
    if (!pathForBlob.has(key)) pathForBlob.set(key, path)
    readPathFor.set(path, pathForBlob.get(key))
  }
  const blobs = await lifecycle.readRevisionFiles(revision.id, [...pathForBlob.values()])
  // A batched read that silently yields `undefined` for a path would write an
  // empty file where content belongs, so absence is resolved to null here and
  // the existing `if (!bytes) throw` below catches it exactly as it always did.
  const readBlob = path => blobs.get(readPathFor.get(path)) ?? null

  const carries = path => entries.has(path) || [...entries.keys()].some(entry => entry.startsWith(`${path}/`))

  // Does materializing `path` — an entry or a directory — reach a link that
  // will be preserved? Memoized per path, and cycle-safe: a link cycle is
  // refused by `materialize` itself with the chain named, so this walk only
  // needs to not spin.
  const subtreeKeepsLinks = new Map()
  // Only completed, self-contained directories from THIS materialization.
  // Never seed from a previous build's source, which may contain generated or
  // modified files. A clone preserves independent writable output aliases.
  const materializedDirectories = new Map()
  const walking = new Set()
  function subtreePreservesLinks(path) {
    const known = subtreeKeepsLinks.get(path)
    if (known !== undefined) return known
    if (walking.has(path)) return false
    walking.add(path)
    let found = false
    const entry = entries.get(path)
    if (entry) {
      if (entry.mode === '120000') {
        const bytes = readBlob(path)
        const linkTarget = bytes ? resolveRevisionLinkTarget(path, bytes) : null
        found = linkTarget !== null && (!carries(linkTarget) || subtreePreservesLinks(linkTarget))
      }
    } else {
      const prefix = `${path}/`
      for (const candidate of entries.keys()) {
        if (!candidate.startsWith(prefix)) continue
        if (subtreePreservesLinks(candidate)) { found = true; break }
      }
    }
    walking.delete(path)
    subtreeKeepsLinks.set(path, found)
    return found
  }

  async function materialize(targetPath, outputPath, stack = []) {
    const target = admittedPath(targetPath)
    if (stack.includes(target)) throw new Error(`source link cycle: ${[...stack, target].join(' -> ')}`)
    const entry = entries.get(target)
    if (entry) {
      if (entry.mode === '120000') {
        const bytes = readBlob(target)
        if (!bytes) throw new Error(`accepted revision is missing ${target}`)
        const linkTarget = resolveRevisionLinkTarget(target, bytes)
        // A LINK TO SOMETHING THE REVISION DOES NOT CARRY IS NOT A REFUSAL.
        //
        // Skip settled this on 2026-10-02: "why is anything refusing a build at
        // all?" / "isn't it on the build to error?", and accepted the rule that
        // nothing upstream of the build may veto it — selection is admission's
        // job, never validation. His generated-file rule is the case that makes
        // it concrete: "and then generate a webr version---that's not versioned",
        // so `shared/shared-code_generated/shared-code-webr.qmd` is produced by
        // `bin/generate-shared-code.py` during the build and is deliberately
        // absent from the revision. Dereferencing a link to it threw
        // "source link target is not admitted", which failed the build before
        // quarto ran — a failure with no artifact, no log and nothing for the
        // index to error-page, which is why it was invisible.
        //
        // So the link is written AS A LINK, exactly as the source tree has it.
        // Generate then produces the target beside it and the link resolves. If
        // the target is never produced, quarto fails on a named file and a line,
        // which is the error Skip asked for instead of a refusal.
        //
        // AND A LINK WHOSE DEREFERENCED SUBTREE WOULD PRESERVE A LINK IS
        // PRESERVED TOO, even when its target is carried.
        //
        // Dereferencing duplicates a subtree, and the copy carries its own
        // spellings of every link inside it. Measured on the course book
        // 2026-10-04: `chapters/shared -> ../shared` was copied, and inside the
        // copy `shared-code-webr.qmd -> shared-code_generated/...` resolved to
        // `chapters/shared/shared-code_generated/...`, which nothing generates —
        // generation writes the canonical `shared/shared-code_generated/...`
        // through the link the paragraph above describes. Quarto's include from
        // `chapters/chapter-sampling.qmd` resolves through the alias, so one
        // generation could not serve two spellings and the build failed with the
        // generated file sitting in the instance.
        //
        // So a carried target is copied only when its materialization is
        // self-contained: no preserved link anywhere inside it. Subtrees that
        // depend on build-generated content keep their link identity, which is
        // the one thing that lets every spelling see the same generated bytes.
        if (!carries(linkTarget) || subtreePreservesLinks(linkTarget)) {
          await mkdir(dirname(outputPath), { recursive: true })
          const literal = bytes.toString('utf8')
          try {
            await symlink(literal, outputPath)
          } catch (error) {
            // EEXIST only: a link already written by an earlier pass over the same
            // path is the same link. Anything else is a real failure and says which
            // link and which target it could not create.
            if (error?.code !== 'EEXIST') {
              throw new Error(
                `could not write source link ${target} -> ${literal}: ${error?.message || error}`,
                { cause: error },
              )
            }
          }
          fileCount += 1
          byteCount += bytes.length
          return
        }
        return materialize(linkTarget, outputPath, [...stack, target])
      }
      if (entry.mode !== '100644' && entry.mode !== '100755') {
        throw new Error(`source member is not a regular file: ${target}`)
      }
      const bytes = readBlob(target)
      if (!bytes) throw new Error(`accepted revision is missing ${target}`)
      await mkdir(dirname(outputPath), { recursive: true })
      await writeFile(outputPath, bytes, { mode: modeFor(entry) })
      fileCount += 1
      byteCount += bytes.length
      return
    }

    const prefix = `${target}/`
    const children = [...entries].filter(([path]) => path.startsWith(prefix))
    if (children.length === 0) throw new Error(`source link target is not admitted: ${target}`)
    const prior = materializedDirectories.get(target)
    // Seeded compiler caches can already occupy a destination. Preserve the
    // existing overlay behavior there; cp -R would nest into that directory.
    const occupied = cloneDirectory ? await lstat(outputPath).then(() => true, error => {
      if (error?.code === 'ENOENT') return false
      throw error
    }) : false
    if (cloneDirectory && prior && !occupied) {
      await mkdir(dirname(outputPath), { recursive: true })
      await cloneDirectory(prior.path, outputPath)
      fileCount += prior.files
      byteCount += prior.bytes
      return
    }
    const startFiles = fileCount, startBytes = byteCount
    await mkdir(outputPath, { recursive: true })
    const immediate = new Set(children.map(([path]) => path.slice(prefix.length).split('/')[0]))
    for (const child of [...immediate].sort()) {
      await materialize(`${target}/${child}`, `${outputPath}/${child}`, [...stack, target])
    }
    if (cloneDirectory && !occupied && !subtreePreservesLinks(target)) {
      materializedDirectories.set(target, { path: outputPath, files: fileCount - startFiles, bytes: byteCount - startBytes })
    }
  }

  for (const [path, entry] of [...entries].sort(([a], [b]) => a.localeCompare(b))) {
    if (omitted.has(path)) continue
    // A gitlink names a commit, not file bytes: nothing here can write it, so
    // the top-level walk passes over it. Reach one through a link instead and
    // `materialize` still refuses it as not a regular file — a referenced
    // dependency that resolves to a gitlink stays a loud failure.
    if (entry.mode === '160000') continue
    const parentLink = path.split('/').slice(0, -1).some((_, index, parts) => entries.get(parts.slice(0, index + 1).join('/'))?.mode === '120000')
    if (parentLink) continue
    await materialize(path, `${destination}/${path}`)
  }

  return { files: fileCount, bytes: byteCount }
}
