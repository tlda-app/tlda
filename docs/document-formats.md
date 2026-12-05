# Document-format architecture

A tlda document has three independent axes:

| axis | examples | owns |
| --- | --- | --- |
| source format | `tex`, `qmd`, `md`, `pdf`, `html` | authored root and source discovery |
| renderer | `latex`, `quarto`, `markdown`, `identity` | build routing |
| document format | `paged`, `html`, `slides` | viewer and interaction model |

A project has no format and no main file of its own: it is a set of document
roots, `documentRoots: [{ path, format }]`, and each root carries its format.
The source format and renderer are derived from the roots and never stored.
What a root's pages are -- paged, html or slides -- is a fact of its last
build: each per-root manifest's `document.format`, also listed in the document
index as `document`. A project response carries them as `documents: [{ root,
format, built, document }]` (the listing only with `?include=documents`, since
it reads every project's output).

The store drops `format`, `mainFile`, `documentFormat`, `renderedFormat` and
any stored `sourceFormat`/`renderer` from a record it reads, and deletes them on
the record's next write; there is no migration. Project create and relink take only `documentRoots`, and refuse a
request that still names `mainFile` or `format`, saying what it sent.

Every builder returns a document manifest and `buildDocument()` writes it to
`output/document-manifest.json`. It identifies the source root and renderer, the
document format, ordered display pages with dimensions, assets, optional
searchable-text geometry, and the available source-mapping mode. Its `view`
capabilities are the sole runtime viewer behavior contract.

Renderer adapters are registered in `server/lib/build-adapter-registry.mjs`.
The adapter is chosen from the project's document roots, never from a project
format: `buildFormatOf()` (`shared/document-roots.mjs`) names the one root
format that owns the build and its manifest. TeX roots beside another owner
build as peers (`server/lib/other-documents.mjs`); Markdown and Lean roots are
served from source, and a PDF root beside another owner has its pages extracted
on first view. A root of any other second format is named in the build log as
not built.

**A Beamer deck is a TeX root whose own source declares `\documentclass{beamer}`**
(`server/lib/beamer-roots.mjs`), read before the build. A build with such a
root runs the `latex-slides` adapter, and each TeX root's own manifest is
labelled a deck or a paper by its own source. A class built on Beamer (a
wrapper `.cls`) is not recognised, and builds as a paper.

**One root format writes `page-info.json`.** The owner's adapter writes the
project's single `output/page-info.json`, and the identity HTML and slides
adapters copy the whole source into output. So an HTML, slides or Quarto root
beside a different owner format is not built: two such adapters in one build
would overwrite each other's page listing. Building it needs a page listing per
root first. The document index lists such a root as not built, with the
reason.

Beside the project's `document-manifest.json`, every build also writes one
manifest per declared root, `output/documents/<root>.json`, in the same
`tlda-document` shape, and an index, `output/documents.json`, listing every
declared root with whether it was built and, if not, why
(`server/lib/root-manifests.mjs`). Server readers that go through
`readProjectDocuments` use the index; the other readers still use the project
manifest (see [Not yet per root](#not-yet-per-root)).
Each returns one `BuildResult`, and `buildDocument()` is the completion
boundary for every adapter, LaTeX included: it records the version disposition,
publishes the manifest and project state, signals reload, and reports success,
exactly once per build. It also owns the build log, through `withBuildLog`, so a
build that throws still leaves its reason on disk -- except for the LaTeX
adapters (`ownsLog`), which write `build.log` from the log `runBuild` keeps.
What is LaTeX's own stays in `runBuild`: compiling the targets, the
relevant-files union, the synctex cache, `build.stamp`, the changelog and its
failure tail. The worker and build decision code ask the registry and contain
no format switch.

The manifest's `view.kind` and capabilities are the client contract. Direct
open and foreign auto-open both route through
`src/loaders/documentFormatLoader.ts` (`loadDocumentByFormat`) and
`src/loaders/documentFormatRouting.ts` rather than reconstructing a loader
choice from project source or renderer fields. Thus a new artifact kind adds one
builder registration and, only if the artifact kind itself is new, one loader
branch.

The combinations currently implemented are:

| source | renderer | document | display artifact | source mapping |
| --- | --- | --- | --- | --- |
| TeX | LaTeX | paged | lazy SVG pages | SyncTeX |
| TeX | LaTeX | slides | lazy SVG pages | SyncTeX |
| Markdown | Markdown | HTML | rendered HTML | none |
| QMD | Quarto | HTML | rendered HTML | none |
| QMD | Quarto | slides | RevealJS slide pages | none |
| HTML | identity | HTML or slides | preserved HTML and assets | optional page/source |
| PDF | identity | paged | preserved PDF plus extracted SVG pages | none |

A native PDF is an ordinary versioned document root. To make a project from an
existing PDF, commit it to a Git repository and link it from there:

```sh
mkdir paper && cd paper && git init
cp ~/Downloads/paper.pdf . && git add paper.pdf && git commit -m "Add paper"
tlda project link paper paper.pdf --title "Paper (2017)"
```

`tlda project link` submits the PDF through the daemon's canonical Git source path. The
builder preserves it, extracts ordered SVG pages and per-page text geometry,
and writes the common manifest. Search uses the extracted text. Annotations,
links, comparison, and history use page and document coordinates; source-line
mapping is explicitly unavailable. Historical pages are extracted from the PDF
checked out at the requested Git revision, not from a separate snapshot store.

PDF source discovery is deliberately narrow: the declared PDF root is source
for a PDF document, while PDFs produced inside a TeX project remain build
artifacts. This distinction is a counterfactual requirement, not an extension
allowlist change.

## Chosen-depth editing of TeX source

**Extract to outline** (on a highlight's source card, or on a selection in a `.tex` file in the source editor) opens a span of LaTeX as an `outline` canvas shape. The user guide's section on editing part of a LaTeX display describes the controls. Three routes under `/api/projects/:name/` serve it:

| Route | Gate | Purpose |
| --- | --- | --- |
| `GET outline?startLine&startCol&endLine&endCol[&file=]` | read | Finds the region for the span, writes its token model, and records the region's file, its start offset and the accepted revision |
| `GET outline-model?slug=` | read | The model as the shape displays it: the leaves; each display's rows, with their sides, chain links, terms, closing punctuation and label or attach point; and the prose paragraphs with their sentences |
| `POST outline-apply` | operator write | Changes one opened token, in preview or apply mode, or applies an undo |

### Pieces and the opened token
- **Leaves:** `structuralLeaves` splits a region into clause, label and display leaves. The partition is exact: the head plus each leaf and the text joining it to the next reproduces the region byte for byte.
- **Display rows:** `displayParts` splits a display leaf into rows at `\\`.
  - **Row content:** each row's content excludes its `\label`, `\nonumber` or `\notag`, and comments, whether they come first or last, and a closing `.`, `,` or `;` (`punct`). `\,` and `\;` are spacing, not punctuation.
  - **Links:** every top-level relation (`=`, `:=`, `<`, `>`, `\le`, `\leq`, `\ge`, `\geq`, `\ne`, `\neq`, `\approx`, `\equiv`, `\sim`, `\simeq`, `\lesssim`, `\gtrsim`, `\coloneqq`) splits the content into `links`. The first link is the left side, and the right side is everything after the first relation.
  - **Not split points:** relations inside braces, nested environments, comments, parentheses, brackets, `\{ \}`, `\langle \rangle`, and sized pairs such as `\left … \right` or `\bigl … \bigr`. The sized commands consume their delimiter, so `\left<` is not a relation.
  - **Labels:** it records the row's `\label` or, if there is none, where a label would attach.
  - **Summands:** `summandSpans` splits one link at its top-level binary `+` and `-`. A sign with nothing before it, or after another operator, `^`, `_` or `&`, is unary. The relations and signs belong to no link or summand.
  - Split points are ASCII structure characters.
- **Prose levels:** `structuralLeaves` records each clause's sentence. `proseParts` groups clauses into paragraphs, split at a blank line or a non-prose leaf, and into sentences. Opening a paragraph or sentence opens the span from its first clause to its last. A model written before sentences were recorded has no prose levels until the span is reopened.
- **The body of `POST outline-apply`:**
  - `{ slug, open, text, mode, expectedRevision }`. `open` is one of:
    - `{ paragraph }` or `{ paragraph, sentence }`;
    - `{ leaf }`, the whole leaf;
    - `{ leaf, row, part }`, where `part` is `row` (the row's content), `lhs`, `rhs`, `link` with `link`, or `summand` with `link` and `summand`.
  - `mode: 'preview'` writes nothing and answers the file span, the text before and after, and the label.
  - `mode: 'apply'` requires `expectedRevision`.
- **Checks before writing:**
  - The region must still sit at its recorded offsets in the accepted source at that revision; otherwise the route answers 409 and the span must be reopened.
  - `checkOpenedEdit` then requires every byte before and after the opened span to be identical.
- **Writing:** the new whole-file text goes through `submitFiles` with `expectedRevision`, so a concurrent change is a 409. A successful apply answers `undo`. The undo is applied with `{ undo, mode: 'apply' }`, and it is refused with 409 if the span no longer holds the applied text.
- **After a write:** a successful apply or undo re-derives the outline's model from the file as submitted, over the same region shifted by the edit's change in length, and records the new revision. The answer's `outline` says whether it did, and why not. Only a model at the edit's base revision is re-derived. The shape then reloads the model, so the next opened token is read at offsets true at the new head and pinned to it.
- **Where models live:** `<project>/.tlda/outlines/<slug>.model.json`, beside the parts manifest. A build publication swaps `source/` and `output/` wholesale, so a model kept in either would not outlive the next build.
- **Unchanged behaviour:** the move-only `editedMd` path keeps its earlier behaviour. `check` reports any reworded token as `TEXT REWRITTEN`.

### Offset contract
Every offset is a **UTF-16 code-unit index into the UTF-8-decoded text**, which is a JavaScript string index. Text is decoded once on the way in and encoded once on the way out.

| Boundary | Unit and conversion |
| --- | --- |
| Highlight source card | `hlStart` and `hlEnd` index into each source line as `synctex-query` reads it with UTF-8 decoding. Lines are 1-based and columns 0-based |
| Source-editor selection | CodeMirror positions, which are UTF-16. The column is the position minus the line's start |
| `GET outline` | `regionOffsetsFromSpan` turns lines and columns into offsets into the file read as UTF-8. A boundary inside a surrogate pair is widened to the whole character. `regionStart` is stored |
| Model and `outline-model` | Offsets relative to the region. `regionStart` maps them into the file |
| `POST outline-apply` | File offsets are `regionStart` plus the region offset. The accepted bytes are decoded as UTF-8 and refused with 422 unless re-encoding them reproduces the original bytes. `openedEdit` refuses a span boundary inside a surrogate pair. The new whole-file text is sent as `{ content, encoding: 'utf8' }` |
| `submitFiles` | Whole files, encoded with `Buffer.from(content, 'utf8')` |

Tests:
- `server/lib/outline/outline-depth.test.mjs` covers the pieces and the opened-token gate.
- `server/lib/outline/outline-chain.test.mjs` covers chains, summands, the label and punctuation joiners, and the prose levels.
- `server/routes/outline-routes.test.mjs` covers the routes against a real project store, including non-ASCII byte-exactness and the UTF-8 refusal.
- `tests/outline-shape-depth.test.tsx` and `tests/source-editor-extract-outline.test.tsx` cover the two entry points. The shape test also covers a second edit in the same outline, after an apply and undo and after an apply that moves later offsets.
- `server/routes/outline-model-survives-build.test.mjs` runs the real server and a real LaTeX build between an apply and the next preview.
- `tests/source-editor-hud.browser.mjs` checks in Chromium that "Extract to outline" is the element at its own centre.

`server/lib/outline/chosen-depth-paper.fixture.mjs` is a synthetic paper with two prose paragraphs and a five-link chain whose `\label` leads the equation body. `server/lib/outline/structured-paper.fixture.mjs` is a multi-file synthetic paper. Its files carry a `% edits: refused` header, the marker an agent-side prose-edit guard reads. tlda itself does not read that marker.

### Checking an apply on the built page

`scripts/chosen-depth-built-page.mjs` checks one opened-token edit on the page a reader sees, against a running server:
1. It extracts the span and waits for the build of the outline's revision.
2. It previews the edit, and reads the page that the build's source map (`<texBase>-source-map.json`) puts the opened span's first line on. That page is the served dvisvgm SVG, `<texBase>-page-<n>.svg`.
3. It applies the edit, waits for the server's build of the new revision, and reads that page again.
4. It undoes the edit, waits for that build, and reads the page a third time.

It compares the pages' glyph text: letters and digits only, under NFKC normalization, lowercased.
- **Holds when:**
  - the first page shows the opened text;
  - the second page differs from it, and its changed part shows the new text;
  - the third page is identical to the first.
- **Exit codes:** 0 when the verdict holds; 1 when it does not, with the failures and the compared page texts in the JSON report; 2 when a step stopped the run, for example a build that ended in `error` or did not settle in time. The report names the step.

**What it needs:**
- a server whose LaTeX build works: TeX Live with `latex` and `dvisvgm`;
- spaCy with `en_core_web_sm` for the outline's prose levels;
- a TeX project created by a person, holding test content such as `CHOSEN_DEPTH_PAPER` from `server/lib/outline/chosen-depth-paper.fixture.mjs`.

**On that synthetic paper** (in a project named, for example, `synthetic-depth-paper`):

```sh
# one term of the chain's third link
node scripts/chosen-depth-built-page.mjs --server http://localhost:5176 --token "$TLDA_TOKEN" \
  --project synthetic-depth-paper --file main.tex --span 6:0-11:14 \
  --open '{"row":0,"part":"summand","link":2,"summand":1}' --text "\\tfrac{h^2}{2}\\mu_2(K) f''(x)"
# the first sentence of the first paragraph
node scripts/chosen-depth-built-page.mjs --server http://localhost:5176 --token "$TLDA_TOKEN" \
  --project synthetic-depth-paper --file main.tex --span 6:0-11:14 \
  --open '{"paragraph":0,"sentence":0}' --text 'We bound the bias first.'
```

`scripts/chosen-depth-built-page.test.mjs` covers:
- the page reading;
- the source-map lookup;
- the verdict, on pages built from the synthetic paper with `latex` and `dvisvgm` using the server's flags; this test is skipped where those tools are missing;
- the run's flow, against a recorded server.

## Not yet per root

A project is its roots, but some outputs and viewer features are still one per
project. Each is a known limit, to be made per root; none is a missing
document.

**The project manifest and `page-info.json` become per root together.** The owner
format's adapter writes the project's single `output/page-info.json` (above),
and `output/document-manifest.json` is the same kind of slot. Removing the
manifest alone would only move the owner's manifest to another path, so the
two go together. The owner mark in `documents.json` then goes too. The readers that
still name the project manifest:

- the document loader (`src/loaders/documentFormatLoader.ts`), the Classroom
  paper source and solution entry (`src/classroom/`);
- app-link access (`server/lib/app-link-access.mjs`);
- the Classroom gates: the private-docs gate
  (`server/lib/private-classroom-docs.mjs`, which builds its manifest from
  `page-info.json`), the doc-asset gate (`server/lib/classroom-doc-assets.mjs`)
  and the served-metadata check in `server/unified-server.mjs`;
- `tlda project copy` (`cli/tlda.mjs`) and the paper-snapshot publisher
  (`cli/lib/publish-paper-snapshot.mjs`).

A published static site (course publish, preview integration, the app-shell
and course-manifest scripts) writes its own `document-manifest.json`: that is
the published artifact's format, one site per document, not a project file.

**Viewer features wired to the document at the origin.** The table of
contents, search, SyncTeX click-to-source, the history overlay and
presentation follow the document placed at (0,0). Every other root opens as a
column and gets what columns get: its column outline, without SyncTeX.
