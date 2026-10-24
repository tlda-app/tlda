# Deck reader companion

A single-root native Quarto deck can opt into a reading-view companion. Put
the following in the **authored deck's existing YAML front matter**:

```yaml
tlda:
  reader: true
```

Keep that deck as the project's sole declared document root. Do not add a
reader wrapper as a second root or use a source-owner projection. The normal
source edit and submission path versions this opt-in with the deck.

The source tree must already contain `_quarto-reader.yml` (or `.yaml`) and
the extensions/configuration needed by its `live-html` format. The companion
runs `quarto render <same-root> --profile reader --to live-html` in a disposable
snapshot of the build's source tree, taken before primary rendering. The
snapshot materializes contained internal links, refuses escaping links and
cycles, and excludes repository/private metadata, compiler caches, and render
output directories (including those named by Quarto profiles). Shared generated
inputs are prepared before the snapshot. The profile must produce a reading page,
not another Reveal deck. No second authored document is maintained.

The primary manifest remains a single native deck page. Its assets list
includes `reader-companion.json`, served at
`/docs/<project>/reader-companion.json`. That record names the companion's
`href`, source `root`, `sourceRevision`, and `buildId`. Follow that exact href
to read the page. Its HTML, figures, widget resources and scoped libraries
travel inside the same retained artifact, under an isolated build-specific
`_assets/<buildId>/reader/` namespace. Only that exact companion HTML path
receives the HTML bridge; the primary continues to receive the slides bridge.

The native `view` tool accepts the companion's exact `file` with a chapter
`heading` selection. A chapter selection without `file` also selects this sole
companion. Its sidecar must match the retained primary's source root, revision,
and build ID; a mismatched sidecar refuses. Deck selectors continue to select
the primary, and the companion does not become a second primary page.

A changed deck root rebuilds both outputs. Unchanged retained outputs relink
together. Turning the opt-in off and submitting removes the companion from
the next successful output. Unrelated decks keep their existing single render.

If reader rendering or staging fails, the build fails before retaining the
new pair. The previous successful pair remains served with its **previous**
revision and build ID; it is not relabelled as the failed revision. The normal
build error/status remains the authority for that failed submission. A first
failed build supplies no companion. Existing source acceptance and output
publication transactions are unchanged.

## Acceptance

Use a disposable single-deck project with the real reader profile. Submit an
opted-in revision through the normal daemon path. Confirm native slide boxes
and runtime behavior, then fetch the companion JSON and follow its href.
Check the deck page's build metadata and companion metadata agree, and verify
reader figures, widgets and their network requests. Edit the original QMD,
submit, and verify both views show the edit and the new paired revision. Cause
a reader-only render failure: the new build must fail, while both served
outputs retain their old provenance. Restore the source normally.

`server/lib/deck-reader-companion.test.mjs` covers the production build path
using real Git revision snapshots and a fixture Quarto executable. It is not
a substitute for real Quarto, daemon/publication, or browser acceptance.
