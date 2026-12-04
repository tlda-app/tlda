# Source-to-slides bipartite graph in the Table of Contents

## Purpose and design principles

When lecture slides are developed from carefully written source material (prior chapters, prose lecture notes, or earlier decks), two failure modes arise when agents work on the slide deck in isolation:

1. **Silent omission of source material**: Agents rewrite or drop sections, examples, and figures from the source material without accounting for what was left out.
2. **Unverifiable text claims**: When asked whether source material was used, an agent's text summary is expensive to verify against the actual slides.

The product rules:

- **A bipartite graph between source material and current content.** The reader engages with it from both sides: from a source section to the slides that use it, and from a slide to the source passages that feed it.
- **Content distribution over a semester, with locked edges.** Distributing source material across lectures is ongoing work, not a one-time pass. The reader can review the whole graph in one sitting and lock edges once settled.
- **Source material lives as documents in the same project.** Including source documents in the deck's project is the convention; the table of contents helps navigate between them.
- **Agent claims are reviewed on the source document and in the ToC.** An agent that leaves source material out justifies it with an annotation on the source section, and the ToC shows each section as used, disused (with its justification) or unused, and where it is used.
- **A scrollable hover fan shows the connected nodes on the other side.** Hovering a ToC marker shows the slides (or source passages) connected to that row, without disrupting reading.
- **One outline for the document in view.** The ToC shows a single outline for the document being read, and distinguishes source material from other documents in the project rather than listing every other document as unaccounted for.

---

## What already exists on `main`

Most of the underlying build, canvas, and ToC machinery is already implemented on `main` (`58f9c3a97`):

| Layer | Implemented mechanism on `main` | Exact files & symbols |
| :--- | :--- | :--- |
| **Multi-document deck builds** | `linkBook()` assembles all `declaredRoots` of a project into a single `page-info.json` and `toc.json` without recompiling unchanged roots. `linkedDeck()` preserves the primary Reveal deck (`pages[0]`, `variant: 'slides'`) alongside companion HTML pages (`...companionPages`). | `server/lib/book-link.mjs` (`linkBook`), `server/lib/build-quarto-project.mjs:771-792` (`linkedDeck`) |
| **Companion documents on a deck canvas** | `createSlidesDocumentFromPageInfo()` places the slide strip at `pages[0]` and lays out non-solutions companion pages (`info.variant !== 'solutions'`) across the canvas (`${name}-page-${i}`), omitting duplicate solutions pages from the deck canvas. | `src/loaders/slidesLoader.ts:43-116` (`createSlidesDocumentFromPageInfo`) |
| **Outline of the document in view** | `TocTab` maps each `toc.json` row to its `canvasPage` by matching `page-info.json` `file` against `doc.pages` (dropping unplaced solutions pages). `documentInView()` expands the full heading/slide outline only for the document spanning the viewport center (counting the deck's Writing arrangement via `deckWritingShapeId`), holds that document by file name across canvas gaps, and collapses every other canvas document to its single chapter title row. | `src/panels/TocTab.tsx:277-284, 498-521, 1099`, `src/panels/tocDocumentInView.ts` (`documentInView`, commits `7db70b119`, `2eab37678`) |
| **Two-way `inline-doc` + `math-note` graph index** | `canvasAnnotations` scans `editor.getCurrentPageShapes()` for `inline-doc` cards (`props.{url, title, line, file}` + `meta.sourceAnchor.{shapeId, file, line}`) and `math-note` shapes (`props.{text, color}` + `meta.sourceAnchor`). `bipartiteByRow` resolves both endpoints (`pageA`/`rowA` and `pageB`/`rowB`) and attaches `BipartiteNodePreview` neighbors symmetrically to both rows (`addNeighbor(rowA, previewB)` and `addNeighbor(rowB, previewA)`), plus anchored `BipartiteNoteItem` entries (`rowData.notes`). | `src/panels/TocTab.tsx:527-864` (`canvasAnnotations`, `bipartiteByRow`), `mcp-server/lib/annotate.mjs:217-335` (`stageCard`) |
| **Calm monochrome badges & badge-only hover fan** | `renderBipartiteBadges()` draws compact monochrome `.toc-bipartite-chip` badges (`border: 1px solid currentColor; opacity: 0.55`) on rows with neighbors or notes. Hovering the badge (never the full row, so pointer travel across the ToC never triggers popups) opens `.toc-bipartite-hover-fan` in a portal with a scrollable stack of live `CanvasClipPanel` previews for each connected slide/section, a `This section` preview, and anchored notes, each with one-click `Jump ↗` navigation. | `src/panels/TocTab.tsx:866-944, 1146-1223` (`openBipartiteHover`, `renderBipartiteBadges`, `.toc-bipartite-hover-fan`), `src/DocumentPanel.css:912-1090` (commits `3e1210d08`, `7db70b119`, `4fbd0eaf1`) |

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

Commits `3e1210d08` and `7db70b119` removed the earlier `unaccounted` chip and the `isSourcePage = doc?.format === 'slides' && (h.page ?? 1) > 1` check (along with its `disused` label) because a deck project can contain arbitrary companion documents in `documentRoots`.

There is nothing special about homework paths or directory names: a project can hold any mix of companion documents, and **source documents are explicit**. No path or directory heuristics are used. A companion document (`canvasPage > 1`) on a deck canvas is recognized as a **source document** only when either:

1. **Explicit front-matter declaration**: Its Quarto YAML front-matter declares `tlda-role: source` (or `tlda: { role: source }`), which `server/lib/build-quarto-project.mjs` and `server/lib/book-link.mjs` copy onto the page's `page-info.json` entry (`tldaRole: 'source'`, `source.role: 'source'`).
2. **Explicit graph participation**: At least one `inline-doc` card on the canvas connects that companion document (`canvasPage > 1`) and the target deck (`canvasPage === 1`).

`tlda-role` has three states: `main` (the project's own deliverable), `source`, and absent (neutral). Only `source` makes a page source-accounted. Under this rule, any other companion document in the project (a homework, worksheet, or scratch file with neither `tlda-role: source` nor an `inline-doc` edge to the deck, including one marked `main`) is not a source document and never displays `unused`, `disused`, or `K/M` source-accounting markers.

### 2. Ultra-subtle section accounting (`used`, `disused`, `unused`, `K/M`) and bidirectional navigation

To keep the ToC calm and never overwhelm section or slide titles, `.toc-bipartite-chip` markers are rendered as borderless, low-opacity monochrome inline text (`9.5px`, `color: inherit`) right-aligned at the end of the row. In `src/panels/TocTab.tsx` (`renderBipartiteBadges`), each row's markers depend on whether the row belongs to the **target deck**, a recognized **source document**, or a **non-source companion document**:

| Row owner & condition | Marker rendered on ToC row | Hover fan (`toc-bipartite-hover-fan`) & click behavior |
| :--- | :--- | :--- |
| **Source document section — Used** (`data.neighbors.length > 0`) | `→ S2`, `→ S3` (plus `+N` when `> 2` edges, and a quiet lock glyph if locked) | Hovering the marker opens the scrollable fan showing live `CanvasClipPanel` previews of each connected slide (`Slide 2 · L45`, `Slide 3 · L88`), `This section` on the source document, and any attached notes. Clicking a marker or fan header jumps straight to that slide. |
| **Source document section — Disused** (`data.neighbors.length === 0 && data.notes.length > 0`) | `disused` (muted italic monochrome `.toc-bipartite-chip--disused`) | Hovering the `disused` marker opens the fan showing the agent's justification `math-note` (`note.text`, line, and author) alongside the `This section` preview. Clicking jumps to the source section and centers the justification note on the canvas. |
| **Source document section — Unused** (`data.neighbors.length === 0 && data.notes.length === 0`, on a section row `level !== 'part' && level !== 'divider' && level !== 'chapter'`) | `unused` (ultra-subtle muted italic monochrome `.toc-bipartite-chip--unused`) | Clicking the row or marker navigates to the unaddressed source section so the reader or agent can inspect what has not been routed or justified yet. |
| **Source document collapsed title row** (when the source document is folded to its title row) | `K/M` (quiet monochrome `.toc-bipartite-chip--summary`, where `K` of `M` sections are used or disused) | Gives a quiet at-a-glance count of how many sections of the companion source document are accounted for without unfolding its outline. Clicking the title row pans to the source document, which expands its full outline in `TocTab`. |
| **Target deck slide row** (`canvasPage === 1`) | `§ <Source Section>` for each connected source section (`data.neighbors`), plus `Nn` if notes exist | Hovering the marker opens the fan with live `CanvasClipPanel` previews of the source passage(s) that feed this slide. Slides without source cards render no bipartite marker. |
| **Non-source companion document** (no `tlda-role: source` and no deck edges) | Only ordinary note counts (`1 note`) or explicit cross-references if present; **never** `unused`, `disused`, or `K/M` | Preserves clean outline rows on homeworks and other non-source documents. |

### 3. Locked edges

To let the owner lock source-to-slide edges without introducing a new shape type or external store:

1. **Data representation on `inline-doc` shapes**:
   - Add `locked: T.optional(T.boolean)` to `'inline-doc'` props in `shared/document-shape-schemas.mjs:314-323` and `src/shapes/InlineDocShape.tsx:27-37` (kept distinct from tldraw's top-level `shape.isLocked`, which locks canvas dragging/resizing).
2. **Browser UI controls (one-click lock/unlock)**:
   - On `DocCard` (`src/shapes/InlineDocShape.tsx:366-378`), add a quiet hover button `.doc-card-lock` beside `.doc-card-fold` and `.doc-card-close` that toggles `props.locked`. When `props.locked` is `true`, hide `.doc-card-close` so a locked edge cannot be dismissed by an accidental click without unlocking first.
   - In the ToC hover fan (`src/panels/TocTab.tsx:1164-1168`), add a compact lock toggle button on each connected `.toc-bipartite-node-header` so the reader can lock or unlock edges directly while skimming the ToC fan, and append a quiet lock indicator to `.toc-bipartite-chip` when an edge is locked.
3. **MCP and server enforcement against agent modification**:
   - The server's shape writers in `server/lib/sync-rooms.mjs` (`putShape`, `updateShape`, `upsertShape`, `deleteShape`) check the lock inside their own storage transaction. Every REST and MCP path (`POST`, `PUT` and `DELETE /api/projects/:name/shapes`, and the MCP `delete` tool through `deleteAnnotation`) goes through them, so none can get past the lock by upserting, retyping or deleting the record.
   - If locked, refuse deletion, unlocking, a `type` change, or endpoint retargeting (`props.url`, `props.file`, `props.line`, `meta.sourceAnchor`) with HTTP `409` and an explicit message naming the locked edge (`Refusing to delete locked source card <id> (<sourceFile>:L<anchorLine> <-> <title>); only a human reader can unlock a locked edge`).
   - The reader's lock toggle on the card writes `props.locked` through the canvas sync socket, not through these writers, so lock and unlock keep working in the app.
   - Agents may still read the card, fold/unfold it (`props.collapsed`), or adjust its visual position beside its anchored line when layout changes.

### 4. Scope boundary: intra-project roots vs. cross-project semester distribution

- **Intra-project (`documentRoots`)**: The primary workflow places a lecture's source documents in the same project as the deck, where `slidesLoader.ts` lays them out on one canvas and `TocTab.tsx` indexes both endpoints directly.
- **Cross-project (`inline-doc` pointing to another project)**: `stageCard(doc, line, { fromProject, fromFile, fromLine })` (`mcp-server/lib/annotate.mjs:217-335`) already supports placing an `inline-doc` card on a source document whose `url` points to `/docs/<otherProject>/<file>.html` (for example, routing a section of a source chapter to a future lecture deck in another project). `TocTab.tsx:822-834` already indexes those cards as `kind: 'external'` neighbors (`shortLabel`, `badge`, `title`, and `CanvasClipPanel` preview of the card shape). Formatting the `external` chip label as `→ <targetProject> · L<line>` (parsed from `/docs/<targetProject>/...` in `card.url`) lets a source document display outgoing edges to other lecture projects in the semester without any new cross-project database or synchronization subsystem.

---

## Confirmed decisions

1. **Explicit-only source documents (no path heuristics)**:
   - There is nothing special about homework paths: a project can contain arbitrary companion documents, and source documents are explicit.
   - A companion document (`canvasPage > 1`) is recognized as a source document only when its Quarto YAML front-matter explicitly declares `tlda-role: source` (or `tlda: { role: source }`) or when at least one `inline-doc` card connects that companion document to the deck (`canvasPage === 1`).
2. **Ultra-subtle ToC annotations**:
   - All ToC graph markers (`→ S2`, `disused`, `unused`, `K/M`, `§ <Section>`) render as quiet, borderless, low-opacity monochrome inline text (`9.5px`, `color: inherit`) at the right edge of the row so they never overwhelm headings or slide titles.
   - Hover trigger remains strictly badge-only.
3. **Disused justification and locked edges**:
   - On a recognized source document, a section with no `inline-doc` slide edge and an anchored `math-note` displays `disused` in the ToC (with the justification note and `This section` preview shown in the hover fan), while notes on the deck or on non-source documents continue to read as `1 note`.
   - `props.locked = true` on `inline-doc` blocks agent `delete()` and agent retargeting of `url` / `file` / `line` / `sourceAnchor`, while allowing human one-click lock/unlock on the card rim and inside the ToC hover fan.
