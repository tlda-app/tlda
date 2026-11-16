# Working on a deck through its outline

A Quarto Reveal deck in tlda is one `.qmd` file. Its `#` headings are sections,
its `##` headings are slides, and the bullets, figures, tables and display math
under a slide are its beats. The outline is that structure with everything else
folded away, and the deck workflow is: settle the outline first, then the slides.

This page is the conventions the file carries and what the app does with them.

## Conventions in the source

### Locking: `{.locked}`

```markdown
## Our sample {.locked}

# The bootstrap principle {.locked}
```

A slide or section carrying `.locked` can be moved but not changed, and a
section's lock covers every slide under it. Agents' edit tools refuse any edit
that changes the text inside a locked block or removes `.locked`; the refusal
names the block. The lock is this class on the heading; the source editor's
gutter toggles it on a `#` or `##` heading. Only a person unlocks.

### The library: `{.library}`

```markdown
## An earlier version of the figure {.library}

# Library {.library}
```

A slide or section carrying `.library` stays in the file but is left out of the
deck: not shown, not counted, not in the slide list. Its source, figures, code
and notes stay where they are, so it comes back by deleting `.library`. The
library is where a slide goes when it is cut from the story, where a new
visualization is built first so it can be looked at before it is placed, and
where an agent looks for material before writing anything fresh. `.unplaced` and
`visibility="hidden"` mean the same thing to the outline.

### Discussion in the speaker notes: `.discussion`

```markdown
::: {.notes}
::: {.discussion version="d087b90" source="skip <> deck-writer, Nov 12 4:10–5:30 PM"}
What was said about this slide, word for word.
:::
:::
```

What the author says about a slide goes into that slide's speaker notes, in a
`.discussion` block tagged with the deck version it was about and where the
words are. Everything on a slide is justified by a block in its notes. The
blocks never reach students: the student-page build strips them with the
course's `bin/strip-discussion.py`, and refuses to build a page that still
carries one.

### Ids and provenance

Every section, slide and beat has an id: the heading's `{#id}` when it has one,
a slug of the heading otherwise, and `slide-id:3` for the third beat on a slide.
The outline names blocks by these ids, so a line moved in the outline carries
its whole block with it.

A slide or beat copied from another deck or from an earlier version keeps a
stamp on its heading saying where it came from:

```markdown
## Weak overlap {#weak-overlap from=week03-slides@7a8b9c0}
- The treated and control densities barely meet {#weak-overlap:1 rev=0fb3f1a}
```

`from=<project>@<revision>` names another deck; `rev=<revision>` names this
deck's own history. The stamp stays in the source so the history says where a
block came from.

## In the app

### The outline is a face of the source editor

Open a deck in the Writing or two-margin layout. A `.qmd` file in the source
editor has three faces across its top:

| Face | What it is |
|---|---|
| **Raw** | The file as text. |
| **Outline** | The same live text, folded to its structure. Depth **1** shows sections, **2** slide titles, **3** top-level bullets. |
| **Preview** | A read-only rendering of the outline, with math typeset, at depth 1 to 4. |

Raw and Outline are one buffer: an edit in either is the same edit, synced live
to everyone with the file open and to the deck's next build. Moving a folded
slide in Outline moves its whole block. Speaker notes fold separately at slide
depth. The editor keeps your place when you switch faces.

The gutter beside a `#` or `##` heading toggles `.locked`; an edit inside a
locked block is refused.

### Copying

Hovering a slide, a bullet or another block shows the copy glyph. Clicking it
copies the block to the system clipboard and to the Vim register, with its
provenance stamp added; copying a whole `.library` slide drops `.library` so it
lands placed. Paste it into the outline or the source where you want it.

### The library

The **Library** button in the editor's face bar opens the deck library as its
own panel; drag it onto the canvas to place it. It shows the deck's slides,
rendered, under one search box that searches both slides and notes:

- **Tiles**: slide previews, scoped to the `.library` slides or all of them.
  The **Notes** checkbox adds each slide's speaker notes in a fixed-height box
  under it that scrolls on its own.
- **Stream**: every slide's notes in deck order, with a bar carrying the slide's
  title between them, and the current slide's preview fixed beside the stream.
  **Sync** scrolls the stream to the slide the deck is on.

The source menu shows another deck, and the revision menu a recorded build or a
past source revision, so material can be copied in from either.

### Lint on slides

When the grammar bot finds a problem on a slide after a build (a wrapped title, a
box overflowing the slide, a bullet with too much inline math), a small dot marks
that slide in the outline wheel under the clicker, and the authoring deck shows a
pill on the slide frame's rim naming the rule and the agent the card went to.
Click its × to mark an exception: the agent is told to leave that as is. Dots and
pills never appear in the classroom, a read-only preview or an export.

### For agents

`view(project, outline: true, depth, showIds: true)` reads the outline with ids.
`tlda deck-outline checkout <project>` writes an editable outline file pinned to
the deck's revision, and `tlda deck-outline apply <file>` rebuilds the source from
it in one revision-checked write, keeping code chunks and notes, and refusing if
the deck has moved or a locked block changed (`--dry-run` shows the changes).

`tlda deck-outline move <project> <what>... after|before|onto <where>` does a
structural move without editing the outline file by hand: it checks the outline
out, moves the named lines, and applies them in the same revision-checked
write. `<what>` and `<where>` are each one shell argument: `#id` or a slide
title (or a unique start then `>` and a beat kind (`figure`, `display`, `table`, `frame`,
`centered`, `bullet`) with `:first`, `:last` or `:nth(k)`. Quote any argument
with spaces or `>`, so the shell passes it whole:

```sh
tlda deck-outline move my-deck "Two Calls" after "What Ordinary Sampling"
tlda deck-outline move my-deck "The Caveat > figure" onto "Two Stages"
tlda deck-outline move my-deck "Old Slide" onto library --dry-run
```

A slide goes after or before a slide, or onto a section; a beat goes after or
before a beat, or onto a slide, at its end (a figure lands on top). `onto
library` marks sections or slides `.library` in place. A selector that matches
nothing or several things is refused with the candidates listed.
