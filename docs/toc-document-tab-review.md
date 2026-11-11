# The ToC document tab in a deck project: what it shows, and what was asked

A review of the table of contents' **Document** tab as it renders today for a
deck project that also holds a homework, and a plan to reach the requested
design. Nothing here has been built. Each step is gated on the owner's
decisions listed at the end.

Observed on the testing server at build `3e1504ec5`, 2026-11-11, at
2560×1440, on a live deck project with three pages: the deck, a homework,
and that homework's solutions. Screenshots go with the report that links this
file. They are not committed, because they show course content.

## 1. What the tab shows

From top to bottom, the Document tab lists:

1. **The deck's outline.** Its sections and slides are the 28 rows under the
   deck title.
2. **The homework's outline.** "Homework: Power and the Cost of a Study" and
   its 19 rows.
3. **The same homework outline again.** The same title and the same 19 rows,
   with nothing to tell the two copies apart.
4. **"unaccounted" marks.** When the homework page is laid out on the
   reader's canvas, every section row of the homework carries a red
   `unaccounted` chip. The second copy carries none.

Every row also has an underline, a green ⊙ bullet and a build-age figure
("11s", "1s"). Every heading level is expanded, and the panel is 250 px wide.
On a 5K screen that is under a tenth of the width, so long titles wrap onto
two lines. The open panel also covers the deck toolbar's Depth control. Below
the list sit ←, → and **Link cameras**.

## 2. Where each part comes from

**One list for the whole project, not one for the document being read.** For
a `slides` project, `TocTab` loads the project's single `toc.json`
(`src/panels/TocTab.tsx`, the `doc.format === 'slides'` branch of the load
effect). `linkBook()` writes the headings of *every* page of the project into
that file (`server/lib/book-link.mjs`). So the tab shows the deck, then each
other document, all at full depth.

**The duplicate homework is its solutions page.** The project's `pageFiles`
are `decks/<deck>.html`, `homework/<hw>.html` and
`homework/<hw>-solutions.html`. The solutions page is rendered from the same
source, so its headings are identical. `toc.json` gives page 3 the same
chapter title as page 2, and nothing in the row says "solutions".

**"unaccounted" treats every non-deck page as source material.**
`renderBipartiteBadges` decides that a row is a source section like this:

```ts
const isSourcePage = doc?.format === 'slides' && (h.page ?? 1) > 1
```

In other words, any page after the deck is "source", so a homework, its
solutions or a transcript would all count. A source section with no
`inline-doc` card and no `math-note` anchored to it gets `unaccounted`.
Commit `f0b266a` added the mark. Commit `a6d2881` then limited it to pages
laid out on the current canvas, because a solutions page is never laid out
there. That limit is why one copy of the homework is marked and the other is
not.

The project has no notion of "source for this deck". A homework is not
source material, yet the code cannot tell it apart from source, because
nothing records which documents are source. The owner's description of what
he sees ("I don't think it distinguishes between … documents you're not
looking at in your project, and this is source material") matches the code
exactly.

## 3. What was asked

The owner's words, 2026-11-06, in the conversation about reviewing whether
agents used his source material:

- chat#10210368: "it's just sort of like a biparthite graph you would
  expect. Right, current content and old content. And I feel like there needs
  to be a way for me to engage with it from both sides."
- chat#10210372: "this is about the distribution of content. Throughout the
  semester. … And then we can kind have some of these edges, like, locked"
- chat#10210787: "what I'm suggesting is that these be documents in the same
  project. So source material is included as a matter of convention."
- chat#10210805: "maybe the table of contents could help me out a little."
- chat#10210956: "how do i review their claims of having used shit"
- chat#10210981: "source doc, look for annotations on the toc re
  use/disused/where used"
- chat#10210982: "maybe a hover could even show one or the other or both
  slides"
- chat#10210996: "the graph is visible on the toc via like, a list or a
  hover or lke a list with a hover maybe like a fan scrollable hover idk"
- chat#10210999: "showing the nodes on the like other end of the bipartite
  graph connected to that one"

These messages are from November 6. The brief for this review called it his
October design, but a search of his October messages turned up no
source-to-slides graph, only complaints about ToC folding, width and empty
ToCs.

On 2026-11-11 he asked for the tab to be looked at and asked "how to
realize the thing I actually fucking asked for in a useful way"
(chat#10340267).

## 4. What is wrong, measured against the request

1. **The tab is not about the document he is reading.** He asked for help
   reviewing a deck against its source. Instead the tab gives every document
   in the project equal space at full depth, so the deck's own outline takes
   the top fifth and the rest is other documents.
2. **"Other documents in this project" and "source material for this deck"
   are one category.** His design has two sides of a graph: the deck, and
   the source it draws on. A homework is neither. The code calls it source
   because it is not page 1.
3. **"unaccounted" is the wrong default signal.** He asked to see "use /
   disused / where used". The tab instead accuses each section of a
   non-source document of being unaccounted, so the useful signal (a source
   section nobody used) is lost in noise.
4. **The duplicate is unlabelled.** The solutions page appears as a second
   copy of the homework, with nothing to say which copy is which.
5. **Edges cannot be locked.** He asked for some edges to be "locked".
   Nothing in the graph code reads or writes a lock.
6. **The look.** It is a 250 px column on a 5K display, with every row
   underlined, every row carrying a bullet and a timing figure, and every
   level expanded. Long titles wrap. The open panel covers the deck
   toolbar's Depth control. The result reads as a dense link dump rather than
   an outline. (An earlier draft said the panel covers the ☰ button. That was
   wrong: ☰ is rendered only while the panel is closed.)

## 5. Two separate things the tab should show

**Other documents in this project.** These are documents he is not reading
right now: the homework, its solutions, a transcript. Each should be one
folded row named by its own title, with "(solutions)" on a solutions page.
Clicking the row opens that document. These rows carry no source accounting
of any kind. The Project tab already lists them, so the Document tab could
also drop them entirely. That choice is decision A below.

**Source material for this deck.** These are documents in the same project
that the deck draws on, as his chat#10210787 says. Their sections carry
the graph:

- `→ S7` where a card connects the section to a slide;
- `disused` with the note's reason, where a note explains why it was left
  out;
- the scrollable hover fan of connected slides, per chat#10210996 and
  chat#10210999. That fan already exists as `toc-bipartite-hover-fan`.

The same edges also show from the deck's side, on slide rows.

## 6. How to get there, in order, reusing what exists

Each step is small, and each is checked on a copy of a real deck project in
the real app at 2560 px or wider.

1. **Show only the document being read in full; fold the others.** The data
   (`toc.json` page numbers) and the fold state (`computeRealLevelFolded`)
   already exist. Fold every row whose `page` is not the page in view to its
   chapter row. *What he'd see:* the deck's outline, then one line for each
   other document.
2. **Name the solutions page.** Where two pages share a chapter title, take
   the row label from the page's own title or file (`pageFiles`). For
   example, "Homework: Power and the Cost of a Study — solutions". *What he'd
   see:* two distinct homework lines instead of a silent duplicate.
3. **Stop calling every later page "source".** Replace
   `format === 'slides' && page > 1` with the definition from decision B
   below. Under the recommended rule, a document becomes source for the deck
   once at least one of its sections has a card to a slide or a note. Until
   then it is just another document and shows no chips. That rule needs no
   new registry, because it is read from the anchored cards and notes the
   graph already reads. *What he'd see:* no `unaccounted` on the homework.
   Inside a real source document, the sections no edge reaches show
   `unused`.
4. **The "unaccounted" mark is removed.** It was not in his words, which are
   "use/disused/where used". It also called every non-deck page source
   material. The repair deletes the mark, and a row now shows only the edges
   and notes that really reach it. A note on a homework section still reads
   "disused", because `isSourcePage` still decides that. That part waits on
   decision B.
5. **Locked edges.** This is new data on an existing shape: a `locked` flag
   in the card's `meta`, set from the card's own button panel, shown as 🔒 on
   the chip. *What he'd see:* locked edges marked in the ToC and the fan.
   This is gated on decision C.
6. **The look.** No shared style changes outside the tab. Within the tab:
   drop the underline on rows, show the timing figure only on hover or only
   when a build is behind. An open panel that covers the deck toolbar is
   still open; see the report.

## 7. Decisions only the owner can make

- **A. Other documents in the Document tab.** Show them as one folded line
  each, or leave them to the Project tab only. *Recommendation:* one folded
  line each, so the tab still answers "what else is in this project".
- **B. What makes a document source material for a deck.**
  *Recommendation:* the edges do. A document is source once any of its
  sections is linked to a slide or noted as disused. The alternative is a
  declaration, for example a front-matter key on the source document naming
  the deck. That is explicit, but it is a second record that can drift from
  the edges.
- **C. Locked edges.** What does locking prevent: agents moving or deleting
  the card, or agents changing the slide it points at? *Recommendation:* a
  locked card cannot be moved, deleted or retargeted by an agent, and only
  he can unlock it.
- **D. Panel width at 5K.** Keep the 250 px default or raise it.
  *Recommendation:* leave the default and let the user preference carry it.
  Changing a shared default is a layout decision.

## 8. Capturing what is on the owner's own screen

He asked that an agent look at his tab itself. The screenshots with this
review come from a separate browser opened read-only on the same live
project and the same build. They show the same `toc.json` rows. They may
differ from his tab in one respect: whether the homework page is laid out on
the canvas, which is what makes the `unaccounted` marks appear.

The app cannot capture another person's ToC panel. The MCP `screenshot` tool
draws the tldraw canvas only, and its description says it "does not capture
the user's screen or browser UI". The viewer capture behind `view` with
`human:` captures deck slides in a hidden frame. Neither renders the HTML
panels: the ToC, the Project tab or the settings tab. Seeing his tab as he
sees it needs a new request on the same `screenshot-request` signal that
rasterizes a named DOM panel in his open viewer and returns it. That is new
capture surface, so it is listed here for a decision rather than built.
