# Content-addressed shared-asset scopes

Status: **deferred proposal; not implemented or approved for implementation.**
The expected speed benefit has not been demonstrated. This would change asset
retention and publication, so cheap hashing alone does not justify it.

## Current behavior and intended result

`stageRootOutput` in `server/lib/build-quarto-project.mjs` discovers shared trees
through HTML attributes and parsed Observable JavaScript literals. It materializes
their union below `_assets/<buildId>/`. A heading-only edit therefore gives an
unchanged shared bundle a different URL.

The proposed scope is `_assets/sha256-<digest>/`, where the digest describes that
particular staged shared bundle. Identical bundles would share a URL within the
project. This is not a mutable book-wide bundle or a cross-project storage service.
The retained artifact's build identity would remain distinct from its asset scope.

## Bundle identity and rewriting

1. Collect the union of shared trees referenced by HTML attributes and parsed OJS
   literals. Materialize it under the existing symlink, cycle and special-file
   rules before hashing. Hash the bytes that will actually be served.
2. Use a versioned, length-framed encoding of relative paths, entry types, file
   permission modes and file bytes, with deterministic UTF-8 byte ordering.
   Exclude inode, mtime, owner, build ID and source revision. Changes to paths,
   modes or bytes change the scope. Do not normalize a generated archive or WebR
   image merely to obtain the same digest.
3. Separate reference discovery from applying the existing rewrites. Keep the
   Observable parser and its precise literal spans. Apply the HTML-attribute and
   OJS-literal rewrites with the final digest prefix after hashing the union.
   The rewritten page is excluded from the bundle, avoiding a self-reference.
4. Materialize whole trees so relative CSS fonts, JavaScript imports and WebR
   lookups keep working. Different pages may name different digests when they
   need different bundles; identical bundles share the same path.

Existing materialization and copy-on-write retention remain. Identical digests
must not create shared mutable inodes. Hashing does not authorize an upward-search
workaround, a new source registry or changes to dependency authority.

## Build provenance and reader companions

Keep `newBuildId`, retained artifact directories, source revision, selection,
build-tree identity, history and `page.build.buildId` unchanged.

Add derived `assetScopes` beside the artifact's existing provenance and carry it
into page-info. It names the top-level `_assets` directories actually retained
with the selected immutable artifact. It is artifact metadata, not a source
manifest. The upgraded linker can derive the list for older retained artifacts
from their `_assets` entries without rebuilding them. Attaching the artifact-wide
set to each of its pages is conservative for roots with multiple outputs.

Keep `_assets/<buildId>/reader/...` build-specific and include that directory in
the artifact's scope set. Nested shared assets inside the self-contained reader
copy retain their relative organization. Stable top-level reader URLs and a
different reader/deck pairing contract are outside this proposal.

## Extend the existing retention rule

Extend `planLiveAssetTrees` in `server/lib/build-dispatch.mjs`; do not add a second
collector. It would consume both the existing timed build identity and the scope
sets. Retain every scope named by staged pages.

The decision must still use the live output under the existing publication lock,
not the build's stale seed. Keep moving live asset trees into staged output with
the existing move marker and rollback mechanism. Do not return to cloning every
old tree on each publication.

A digest carries no creation time. Extend the existing retention record with
each digest scope's latest known referencing build time, derived from page build
IDs and carried across publications. Use the maximum known time when multiple
builds reference the same bytes. Compare it with the newest staged build to keep
the existing protection against an older staged publication dropping a newer
live scope. The first build that produced the bytes is not sufficient evidence
for this comparison.

A known scope starts its 24-hour superseded clock only when a complete publication
no longer serves it and it is not protected as newer. Reuse clears the clock.
Missing, malformed or incomplete scope/build provenance carries trees and clears
clocks it cannot judge. Never infer a hash scope's age from its spelling or invent
a past creation time. An unknown scope remains protected until provenance can
establish eligibility.

Legacy timed directories retain their existing rule. Removing an expired live
scope does not remove historical snapshots or retained artifact copies.

## Rollout and serving

Land the server's retention reader and the linker's scope propagation before any
worker emits digest paths. Receivers tolerate older provenance; the upgraded
linker emits scope sets for older retained artifacts. Incomplete page-info during
a partial rollout must preserve assets, never classify a digest as an old build
ID. No permanently duplicated source authority or mutable legacy alias is needed.

Keep the current project-scoped route, byte-derived ETag, classroom access rules
and private/no-store decisions. The ordinary asset route currently sends
`no-cache`. Retaining that policy means revalidation and possible 304 reuse, not
zero requests or a new immutable-cache default. Stable paths do not authorize
exposing bundles outside their project.

## Performance limits

A measured 63-file, 1,378,651-byte shared bundle took 6.81 ms for the first measured
walk/read/framed SHA-256 pass and 2.41 ms median over twenty repeat reads
(2.18–2.91 ms). Identical bundles from consecutive builds matched; a one-byte
in-memory change changed the digest. OS caches were not flushed, so the first
measurement is not a cold-disk bound. These figures exclude staging, copying,
publication and any future collision verification. Larger WebR bundles need their
own measurements.

Cheap hashing does not establish an end-to-end speedup. A retained slow KaTeX
request lasted 2.91 seconds, but 2.56 seconds preceded the network timing's own
start. Headers arrived about 2.80 seconds after the request event and loading
finished about 105 ms later. That is consistent with browser scheduling or
queueing; it does not prove the cause. A stable URL with `no-cache` still
revalidates, so avoiding a repeated body does not establish removal of that
2.56-second interval. New iframes also retain initialization and script work.

## Required acceptance before implementation can be called correct

Use real project copies through the app's normal build and publication path:

- A heading edit with unchanged shared bytes keeps the digest URL and correct
  conditional response. Changing one shared input changes the scope while an
  older open tab still loads its original bytes.
- Parsed OJS/WebR data lookups, CSS fonts, multiple roots, output variants and
  reader companions work with the same build/source provenance as before.
- An older build publishing after a newer one preserves both required scopes.
  Exercise 24-hour expiry, reuse before expiry, incomplete or corrupt metadata
  and rollback at each existing asset-move boundary.
- Private access and historical pages keep their current behavior. Retained
  artifacts remain immutable.

The pre-change app must fail the stable-URL control. Hashing the same directory
twice alone does not exercise the user-visible behavior or retention guarantees.
