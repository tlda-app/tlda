# Source-to-slides bipartite graph in the Table of Contents

## Purpose and design principles

When lecture slides are developed from carefully written source material (prior chapters, prose lecture notes, or earlier decks), two failure modes arise when agents work on the slide deck in isolation:

1. **Silent omission of source material**: Agents rewrite or drop sections, examples, and figures from the source material without accounting for what was left out (`chat#10210056`, `chat#10210365`–`#10210367`).
2. **Unverifiable text claims**: When asked whether source material was used, an agent's text summary is expensive to verify against the actual slides (`chat#10210954`, `chat#10210956`).

The owner's specification (`2026-11-06` and `2026-11-11` design notes) defines the model directly:

- **A bipartite graph between source material and current content, engaged from both sides (`chat#10210368`)**:
  > *"it's just sort of like a biparthite graph you would expect. Right, current content and old content. And I feel like there needs to be a way for me to engage with it from both sides."*
- **Content distribution and locked edges (`chat#10210372`, `chat#10210375`)**:
  > *"because this is about the distribution of content. Throughout the semester. It's not like a one shot thing, and it's, like, almost like I just need to have, like, a good day where I can just, like, engage with the whole thing. You know? And then we can kind have some of these edges, like, locked ... But we need some kind of, like, tool for engaging with that. Yeah?"*
- **Source material included as documents in the same project (`chat#10210787`, `chat#10210805`)**:
  > *"Okay. But what I'm suggesting is that these be documents in the same project. So source material is included as a matter of convention. Does that make sense?"*
  > *"I hear you with regarding hypertext. I think that's a good idea. I'm just saying, like, maybe the table of contents could help me out a little."*
- **Reviewing agent claims on the source document and in the ToC (`chat#10210954`, `chat#10210956`, `chat#10210981`)**:
  > *"like i guess imagine an agent being told like...yoyu have to justify any visualizations or ideas from the source material that aren't in this class ... obvs like, imperfect but how do i review their claims of having used shit"*
  > *"source doc, look for annotations on the toc re use/disused/where used"*
- **Scrollable hover fan showing connected nodes on the other side (`chat#10210982`, `chat#10210996`, `chat#10210999`, `chat#10340283`)**:
  > *"maybe a hover could even show one or the other or both slides"*
  > *"right like basically the graph is visible on the toc via like, a list or a hover or lke a list with a hover maybe like a fan scrollable hover idk ... showing the nodes on the like other end of the bipartite graph connected to that one"*
  > *"That isn't disruptive."*
- **One outline for the document in view, distinguishing source material from other project documents (`chat#10340327`, `chat#10340356`)**:
  > *"one table of contents for the document I'm looking at. Two copies of a table of contents, one of which lists everything as fucking unaccounted for some other fucking file."*
  > *"I don't think it distinguishes between, like, a Visa or documents you're not looking at in your project, and this is source material."*

---

## What already exists on `main`

Most of the underlying build, canvas, and ToC machinery is already implemented on `main` (`0ef436d95`):

| Layer | Implemented mechanism on `main` | Exact files & symbols |
| :--- | :--- | :--- |
| **Multi-document deck builds** | `linkBook()` assembles all `declaredRoots` of a project into a single `page-info.json` and `toc.json` without recompiling unchanged roots. `linkedDeck()` preserves the primary Reveal deck (`pages[0]`, `variant: 'slides'`) alongside companion HTML pages (`...companionPages`). | `server/lib/book-link.mjs` (`linkBook`), `server/lib/build-quarto-project.mjs:771-792` (`linkedDeck`) |
| **Companion documents on a deck canvas** | `createSlidesDocumentFromPageInfo()` places the slide strip at `pages[0]` and lays out non-solutions companion pages (`info.variant !== 'solutions'`) across the canvas (`${name}-page-${i}`), omitting duplicate solutions pages from the deck canvas. | `src/loaders/slidesLoader.ts:43-116` (`createSlidesDocumentFromPageInfo`) |
| **Outline of the document in view** | `TocTab` maps each `toc.json` row to its `canvasPage` by matching `page-info.json` `file` against `doc.pages` (dropping unplaced solutions pages). `documentInView()` expands the full heading/slide outline only for the document spanning the viewport center (counting the deck's Writing arrangement via `deckWritingShapeId`), holds that document by file name across canvas gaps, and collapses every other canvas document to its single chapter title row. | `src/panels/TocTab.tsx:277-284, 498-521, 1099`, `src/panels/tocDocumentInView.ts` (`documentInView`, commits `c802363b6`, `e16623836`) |
| **Two-way `inline-doc` + `math-note` graph index** | `canvasAnnotations` scans `editor.getCurrentPageShapes()` for `inline-doc` cards (`props.{url, title, line, file}` + `meta.sourceAnchor.{shapeId, file, line}`) and `math-note` shapes (`props.{text, color}` + `meta.sourceAnchor`). `bipartiteByRow` resolves both endpoints (`pageA`/`rowA` and `pageB`/`rowB`) and attaches `BipartiteNodePreview` neighbors symmetrically to both rows (`addNeighbor(rowA, previewB)` and `addNeighbor(rowB, previewA)`), plus anchored `BipartiteNoteItem` entries (`rowData.notes`). | `src/panels/TocTab.tsx:527-864` (`canvasAnnotations`, `bipartiteByRow`), `mcp-server/lib/annotate.mjs:217-335` (`stageCard`) |
| **Calm monochrome badges & badge-only hover fan** | `renderBipartiteBadges()` draws compact monochrome `.toc-bipartite-chip` badges (`border: 1px solid currentColor; opacity: 0.55`) on rows with neighbors or notes. Hovering the badge (never the full row, so pointer travel across the ToC never triggers popups) opens `.toc-bipartite-hover-fan` in a portal with a scrollable stack of live `CanvasClipPanel` previews for each connected slide/section, a `This section` preview, and anchored notes, each with one-click `Jump ↗` navigation. | `src/panels/TocTab.tsx:866-944, 1146-1223` (`openBipartiteHover`, `renderBipartiteBadges`, `.toc-bipartite-hover-fan`), `src/DocumentPanel.css:912-1090` (commits `65a405a0c`, `c802363b6`, `80488f2e0`) |

---

## Remaining gaps and minimal design

```mermaid
flowchart LR
  subgraph SourceDoc["Source Document (canvasPage > 1)"]
    S1["§ 1.Sampling frame<br/>[→ S2] [→ S3] 🔒"]
    S2["§ 2.Two-stage variance<br/>[disused]"]
    S3["§ 3.Finite-population correction<br/>[unused]"]
  end
  subgraph DeckDoc["Target Slide Deck (canvasPage = 1)"]
    D2["Slide 2: Sampling frame<br/>[§ 1.Sampling…] 🔒"]
    D3["Slide 3: Subsample means<br/>[§ 1.Sampling…]"]
  end
  S1 <-->|"inline-doc card (locked)"| D2
  S1 <-->|"inline-doc card"| D3
  S2 -.->|"math-note justification"| S2
```

### 1. Distinguishing source material from other project documents

Commits `65a405a0c` and `c802363b6` removed the earlier `unaccounted` chip and the `isSourcePage = doc?.format === 'slides' && (h.page ?? 1) > 1` check (along with its `disused` label) because a deck project can also declare non-source companion documents in `documentRoots` (such as `homework/problem-set.qmd`), and treating every `page > 1` as source material marked every homework section as `unaccounted` (`chat#10340327`, `chat#10340356`).

Without adding a parallel manifest or source registry, `TocTab` can identify whether a companion document (`canvasPage > 1`) is a **source document** for the project by combining two existing signals:

1. **Graph participation (derived from canvas shapes)**: Any non-deck document (`canvasPage > 1`) that has at least one `inline-doc` card connecting one of its sections to the deck (`canvasPage === 1`) is participating as a source document.
2. **Lightweight source convention for newly added source documents (before the first edge is placed)**: When a source document is first added to `documentRoots` and no agent has placed a `card()` on it yet, graph participation alone cannot distinguish a brand-new source document (whose sections should read `unused`) from a homework document (whose sections should show no source-accounting chips). A companion document is recognized immediately as source material when either:
   - its source path in `page.source.file` matches a conventional prefix/directory (e.g. `sources/` or `lectures/`) or is excluded when under `homework/` / `assignments/`, or
   - its Quarto YAML front-matter declares `tlda-role: source` (copied onto the page's `page-info.json` entry by `server/lib/build-quarto-project.mjs`).

Under this rule, a homework (`homework/problem-set.qmd`) never becomes a source document and never displays `unused` or `disused` chips, while a source chapter or prior lecture document displays section-by-section accounting immediately.

### 2. Section accounting states (`used`, `disused`, `unused`) and bidirectional navigation

In `src/panels/TocTab.tsx` (`renderBipartiteBadges`), each row's badges depend on whether the row belongs to the **target deck**, a **source document**, or a **non-source companion document**:

| Row owner & condition | Badge rendered on ToC row | Hover fan (`toc-bipartite-hover-fan`) & click behavior |
| :--- | :--- | :--- |
| **Source document section — Used** (`data.neighbors.length > 0`) | `→ S2`, `→ S3` (plus `+N` when `> 2` edges, and `🔒` if any edge is locked) | Hovering the badge opens the scrollable fan showing live `CanvasClipPanel` previews of each connected slide (`Slide 2 · L45`, `Slide 3 · L88`), `This section` on the source document, and any attached notes. Clicking a chip or fan header jumps straight to that slide. |
| **Source document section — Disused** (`data.neighbors.length === 0 && data.notes.length > 0`) | `disused` (monochrome `.toc-bipartite-chip--disused`) | Hovering the `disused` badge opens the fan showing the agent's justification `math-note` (`note.text`, line, and author) alongside the `This section` preview (`chat#10210954`, `chat#10210981`). Clicking jumps to the source section and centers the justification note on the canvas. |
| **Source document section — Unused** (`data.neighbors.length === 0 && data.notes.length === 0`, on a section row `level !== 'part' && level !== 'divider'`) | `unused` (subtle dashed monochrome `.toc-bipartite-chip--unused`) | Clicking the row or chip navigates to the unaddressed source section so the reader or agent can inspect what has not been routed or justified yet. |
| **Source document collapsed title row** (when the deck is in view and the source document is folded to one row) | Summary chip `K/M used` (or `M unused` when `K = 0`) | Gives an immediate at-a-glance count of how many sections of the companion source document are accounted for without unfolding its outline. Clicking the title row pans to the source document, which expands its full outline in `TocTab`. |
| **Target deck slide row** (`canvasPage === 1`) | `§ <Source Section>` for each connected source section (`data.neighbors`), plus `Nn` if notes exist | Hovering the badge opens the fan with live `CanvasClipPanel` previews of the source passage(s) that feed this slide (`chat#10210368`). Slides without source cards render no bipartite chip. |
| **Non-source companion document** (e.g. `homework/problem-set.qmd`) | Only ordinary note counts (`1 note`) or explicit cross-references if present; **never** `unused` or `disused` | Preserves clean outline rows on homeworks and other non-source documents (`chat#10340327`, `chat#10340356`). |

### 3. Locked edges (`chat#10210372`)

To let the owner lock source-to-slide edges without introducing a new shape type or external store:

1. **Data representation on `inline-doc` shapes**:
   - Add `locked: T.optional(T.boolean)` to `'inline-doc'` props in `shared/document-shape-schemas.mjs:314-323` and `src/shapes/InlineDocShape.tsx:27-37` (kept distinct from tldraw's top-level `shape.isLocked`, which locks canvas dragging/resizing).
2. **Browser UI controls (one-click lock/unlock)**:
   - On `DocCard` (`src/shapes/InlineDocShape.tsx:366-378`), add a quiet hover button `.doc-card-lock` beside `.doc-card-fold` and `.doc-card-close` that toggles `props.locked`. When `props.locked` is `true`, hide `.doc-card-close` so a locked edge cannot be dismissed by an accidental click without unlocking first.
   - In the ToC hover fan (`src/panels/TocTab.tsx:1164-1168`), add a compact lock toggle button on each connected `.toc-bipartite-node-header` so the reader can lock or unlock edges directly while skimming the ToC fan, and append a quiet lock indicator to `.toc-bipartite-chip` when an edge is locked.
3. **MCP and server enforcement against agent modification**:
   - In `mcp-server/index.mjs` (`deleteAnnotation(doc, id)` at `lines 1550-1559`, called by `POST /delete-annotation` at `line 1851` and MCP `name === 'delete'` at `line 2957`) and `server/routes/projects.mjs` (`PUT /:name/shapes/:id` at `line 2415` and `DELETE /:name/shapes/:id` at `line 2444` for non-human callers), check whether the target shape is an `inline-doc` with `props.locked === true`.
   - If locked, refuse deletion or endpoint retargeting (`props.url`, `props.file`, `props.line`, `meta.sourceAnchor`) with an explicit message naming the locked edge (`Refusing to delete locked source card <id> (<sourceFile>:L<anchorLine> ↔ <title>); only a human reader can unlock a locked edge`).
   - Agents may still read the card, fold/unfold it (`props.collapsed`), or adjust its visual position beside its anchored line when layout changes.

### 4. Scope boundary: intra-project roots vs. cross-project semester distribution

- **Intra-project (`documentRoots`)**: The primary workflow places a lecture's source documents in the same project as the deck (`chat#10210787`), where `slidesLoader.ts` lays them out on one canvas and `TocTab.tsx` indexes both endpoints directly.
- **Cross-project (`inline-doc` pointing to another project)**: `stageCard(doc, line, { fromProject, fromFile, fromLine })` (`mcp-server/lib/annotate.mjs:217-335`) already supports placing an `inline-doc` card on a source document whose `url` points to `/docs/<otherProject>/<file>.html` (for example, routing a section of a source chapter to a future lecture deck in another project). `TocTab.tsx:822-834` already indexes those cards as `kind: 'external'` neighbors (`shortLabel`, `badge`, `title`, and `CanvasClipPanel` preview of the card shape). Formatting the `external` chip label as `→ <targetProject> · L<line>` (parsed from `/docs/<targetProject>/...` in `card.url`) lets a source document display outgoing edges to other lecture projects in the semester without any new cross-project database or synchronization subsystem.

---

## Decisions to confirm before implementation

1. **How a newly added source document (with zero edges yet) is distinguished from a non-source companion document like a homework**:
   - **Recommended**: Combine **derived edge participation** (any companion document with at least one `inline-doc` card to the deck) with a **lightweight path/front-matter check** (`tlda-role: source` in YAML front-matter or a path under `sources/` / `lectures/`, excluding `homework/`). That way, a newly added source document immediately marks its unlinked sections as `unused`, while a homework in the same project never shows `unused` or `disused`.
   - **Alternative**: Pure edge derivation only (a companion document's unlinked sections show `unused` only after at least one `inline-doc` card links that document to the deck).
2. **How a `disused` justification note is recognized on a source section**:
   - **Recommended**: On a recognized source document, any section that has no `inline-doc` slide edge and has an anchored `math-note` displays `disused` in the ToC (with the note text shown in the hover fan), while notes on the deck or on non-source documents continue to read as `1 note`.
   - **Alternative**: Require a `math-note` to start with `Disused:` (or carry a metadata flag from `note()`) before labeling the section `disused`, keeping ordinary margin comments on a source document separate from `disused` justifications.
3. **What a `locked` edge (`props.locked = true` on `inline-doc`) prevents**:
   - **Recommended**: Blocks agent `delete()` and agent retargeting of `url` / `file` / `line` / `sourceAnchor`, while allowing human one-click lock/unlock on the card rim and inside the ToC hover fan.
