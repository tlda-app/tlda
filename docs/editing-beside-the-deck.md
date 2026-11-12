# Editing a deck beside its source: a proposal

This is a proposal for how the browser source editor and the rendered deck should
move together when people edit a deck in the Writing layout. It describes what
happens today and why, the options, and a recommendation.

It comes from a real session. Two people edited one Quarto deck together for an
afternoon in the Writing layout: the vertical deck on the canvas, the source
editor beside it. Live sync worked. Edits from each side appeared on the other
without conflicts, and the one conflict could be settled by clicking. What did
not work was keeping your place. The editor and the deck kept moving when nobody
had touched them. One person kept landing in R code they were not writing. "This
title is wrong, let me fix it" took minutes of searching for the line. The
following that is good for scanning a deck got in the way as soon as someone
tried to change one line.

## Summary

The editor and the deck are coupled in both directions, all the time, and four
things the person did not do move them: a save landing, a rebuild, the deck
re-measuring its slide heights, and a reconnect. The fix is to separate scanning
from editing. The editor follows the deck while you scan. It holds still while
your cursor is in it. Nothing but your own navigation ever moves either side.
Alongside that, three additions make editing fast: Cmd-click on the rendered deck
puts the cursor on the exact source line in the browser editor; R chunks are
folded by default; and each person sees where the other is.

## How it works today, and why it moves

Everything below was measured on the testing server, on a disposable copy of a
real 31-slide Quarto deck (2,397 source lines, 75 R chunks), in the Writing
layout, with the source editor's follow button (↳) on, which is the default. The
browser was headless, and slide positions were read from the deck frame.

### Deck to editor: always on, whatever the button says

Four times a second, and on every change to the canvas store, the editor finds
the rendered block at the centre of the canvas view. It reads that block's
source line and scrolls the editor so that line is centred.

- The ↳ button does not control this direction. It only controls the other one,
  editor to deck.
- Where your cursor is does not matter either. The editor scrolls; the cursor
  stays put; so the line you are typing on can leave the editor's view.
- It pauses only while the status line says "Sync pending" or "Syncing", and for
  half a second after you scroll the editor with the mouse wheel. Once your save
  lands (about 4 seconds after you stop typing, or at once when you click out of
  the editor), it is live again.

### A rebuild counts as the reader moving

After each save, the deck rebuilds and both arrangements (Preview and Writing)
load the new build into fresh frames. The tracker decides whether the reader has
navigated by comparing the camera, the visible fragments, and each frame's URL.
A new build changes the URL, so the tracker treats the rebuild as navigation and
re-centres the editor on whatever block sits at the centre of the canvas.

Measured twice. Each time I put the cursor at the end of a slide title in the
editor, typed one character and touched nothing else:

- The save landed after about a minute, and the new frames finished swapping in
  over the next few minutes. The browser was under load, so these times are
  longer than on a laptop.
- As the swap completed (at the same moment in one trial, 12 seconds after it in
  the other), the editor scrolled by itself. The title
  line being edited went from on screen to 280 pixels above the editor's top
  edge. The cursor was still in that line.
- The new frames then re-measured their slide heights. The deck strip went from
  61,744 to 61,698 and back to 61,744 canvas units. The slide being edited moved
  21 pixels on screen and back, under a camera nobody touched.
- After that the editor moved again, by 75 pixels.

That happened in both trials (2 of 2). I did not measure it over a longer
interval.

### The R code is where the deck points

In this deck, 1,329 of the 2,397 source lines (55%) are inside the 75 R chunks.
None of that code appears on a slide. The renderer stamps each figure with the
source line of the chunk that drew it, because that is the only source the
figure has. So whenever the centre of the canvas is on a plot, the tracker
centres the editor on R code. Scanning slide by slide, the editor landed on
chunk lines (`#| label: class-library`, `#| label: ga-power-inputs`,
`` ```{r} ``) on the figure slides, including the deck's second slide, where it
landed in the chunk that loads the course library.

### Editor to deck: whole slides, at slide boundaries only

With ↳ on, scrolling the editor moves the canvas only when the line at the
editor's centre belongs to a different slide. Then the canvas jumps to the top
of that slide.

- Measured: the camera moved in jumps of 1,878 to 3,756 canvas units (one or two
  whole slides).
- It skipped a section slide entirely.
- Inside one slide it never moves. Lines 506 to 553 of this deck are all one
  slide, mostly R code, and the canvas sat still for the whole stretch.

A tall slide's lower half therefore never comes into view from the editor.

### "Edit this" exists, but sends you somewhere else

Cmd-click on a rendered block already resolves the block's exact source line;
clicking the slide title I tested gave the right line. It then opens that line
in a desktop editor through a `texsync://` link, using a file path on the
machine that serves the project. The browser editor beside the deck does not
move. For a collaborator in their own browser, the gesture does nothing useful.

### You cannot see where the other person is

The editor syncs text through the shared room, but it is created without
presence. Each person sees the other's edits appear and does not see their
cursor or selection. In the session, one person deleted a whole idea when the
other meant one clause, and neither could see what the other had selected.

### A held conflict has no diff

When the room holds your edit because someone else changed the same lines, the
editor shows "Held — someone else changed the same lines", the ours, theirs and
resolved buttons, and your text. It shows a diff only when the text contains
`<<<<<<<` markers, and a held conflict deliberately carries none. So the choice
between ours and theirs is made without seeing what theirs is.

### Following stops while the editor is disconnected

During one stretch of my test, the source connection closed and reopened every
few seconds for about a minute ("Not connected … Source socket closed (1006)").
While the status is an error, following stops entirely; it resumed after the
reconnect. The disconnects were a deploy restarting the testing server at that
time, not an editor fault.

## Options

### 1. Two modes on the existing ↳ button: following and holding

- **Following (scanning).** The editor tracks the deck as it does now, and the
  deck tracks the editor's scroll.
- **Holding (editing).** Nothing moves the editor except you. The deck does not
  move when you scroll the editor. You can still pan the deck freely to look at
  your change.
- **Switching.** Clicking or typing in the editor switches to holding
  automatically, and the ↳ button shows it (dimmed, as it already shows "off").
  Pressing ↳ switches back to following and brings the editor to the deck's
  current place once. Cmd-click on the deck also moves the editor, as in option 4.
- **Cost.** Small. The button and its preference exist. The change is to make the
  deck-to-editor direction obey it, and to set it off on focus.

### 2. Only the reader's own navigation moves anything

- **The editor.** It re-centres only after a camera move, slide step or fragment
  step that the person made. A rebuild, a re-measured slide height, a
  collaborator's edit arriving and a reconnect are not navigation. Concretely,
  the frame URL comes out of the tracker's "has the reader moved?" comparison,
  and the four-times-a-second poll and the store-wide listener give way to the
  camera and navigation events.
- **The deck.** When a rebuild or re-measure changes the heights of slides above
  the view, the camera shifts by the same amount, so the slide on screen stays
  exactly where it was. This does not crop anything: slides keep their full
  measured height; only the camera compensates.
- **Cost.** Small for the editor, medium for the camera compensation. This is
  needed whatever else is chosen, because a rebuild follows every save.

### 3. Freeze the view while the cursor is in the editor

- **What.** A narrower version of option 1: no modes, the editor simply never
  follows while it has focus.
- **Weakness.** It fails in the common case of clicking the deck to look at
  something. Focus leaves, following resumes, and your place in the editor is
  gone. Option 1 keeps holding until you ask for following back.

### 4. Cmd-click on the deck goes to the browser editor

- **What happens.** When a browser source editor is open on the canvas, Cmd-click
  on any rendered block (a title, a bullet, a figure) puts the editor's cursor on
  that block's source line and switches the editor to holding.
- **Placement.** Where the clicked word can be found in the block's source
  lines, the cursor lands on that word, not just the line. The line flashes once.
- **Figures.** A figure lands on its chunk, which with option 5 is a single
  folded line naming the figure.
- **The desktop editor.** It stays available, on Cmd-Shift-click or when no
  browser editor is open.
- **Cost.** Small. The click handler and the exact line already exist; only the
  destination changes.

### 5. Fold R chunks by default, show what they make

- **What it looks like.** Each R chunk collapses to one line in the editor, for
  example `▸ {r} opener-half-split · 32 lines`. Clicking it opens the chunk;
  the open or folded state is per person and stays as they left it.
- **Which chunks.** All chunks start folded in decks, since a deck's code is
  almost never shown. A person who is writing R opens the ones they need.
- **Effect on following.** Landing on a figure now lands on that one line. In
  this deck, folding shrinks the editor from 2,397 lines to about 1,140, and
  scrolling the editor no longer passes through stretches of code that move
  nothing on the canvas.
- **Cost.** Small to medium. It is a CodeMirror fold rule for `` ```{r} `` fences.

### 6. Show each person where the other is

- **In the editor.** Each person's cursor and selection appear in the other
  person's editor in their colour, with their name on hover.
- **On the deck.** The block holding each person's cursor gets a thin bar in the
  slide margin in that person's colour.
- **Cost.** Medium. The editor's sync library supports this directly; the room on
  the server must also relay presence, which it does not today.

### 7. Marks between the deck and the source

These are the "threads" between a rendered element and its source, in a form
that does not cover the deck:

- **Margin bar.** The rendered block holding your cursor gets a short bar in the
  slide's left margin, beside the block. The same mark already exists for LaTeX
  documents (the cursor laser), and this extends it to decks.
- **Gutter mark.** While following, the editor's gutter marks the source lines of
  the block at the centre of the deck.
- **A drawn thread.** A literal line from the editor's cursor line to the
  rendered block, shown only while a modifier key is held. I recommend the margin
  bar and the gutter mark first, and the drawn thread only if those prove too
  faint.
- **Cost.** Medium.

### 8. A diff for a held conflict

- **What.** When the room holds your edit, the editor fetches the other version,
  as the theirs button already does, and shows it as a diff against your text in
  the editor's existing diff view. Ours and theirs are then chosen with both
  visible.
- **Cost.** Small to medium.

## Recommendation

Build these, in this order:

1. **Option 2: only the reader's own navigation moves anything.** It is the
   cause of "it moves when we do nothing", and a rebuild follows every save, so
   nothing else holds still without it.
2. **Option 1: following and holding on the ↳ button**, with clicking into the
   editor switching to holding. This answers "good for scanning, disruptive when
   you are trying to do something" without a new control: the button is already
   in the editor's corner.
3. **Option 4: Cmd-click goes to the browser editor.** This is the "fix this
   title" move. Combined with holding, the cursor lands on the title and stays.
4. **Option 5: R chunks folded by default.**
5. **Option 6: presence**, then **option 8: the held-conflict diff.** Both matter
   once two people are editing together rather than one person working with
   agents.
6. **Option 7: margin and gutter marks**, after living with the first five.

What changes for the people using it, in order:

- With items 1 and 2, the editor and deck stop moving on their own. Typing in
  the editor leaves both where they are through the save and the rebuild.
- With item 3, "fix this title" is one Cmd-click on the title and then typing.
- With item 4, scanning from the deck lands on prose or a one-line figure
  marker, not on R code.
- With item 5, each person sees the other's cursor in the editor and on the deck,
  and sees the other version before choosing in a conflict.

No new panels. The only visible additions are:

- the ↳ button's existing on and off states, now meaning following and holding;
- folded chunk lines in the editor;
- the other person's cursor, coloured;
- a margin bar beside one rendered block.

## What is being built

After reading this proposal, the following were asked for. Each is built from
CodeMirror's own features, and none adds a panel.

- **Quarto editing.** Markdown highlighting with R and YAML inside chunks, and
  marks for `:::`, `{.class}` and `#|`. Folding comes from the fold gutter and
  keys: headings fold their section, fenced code and `:::` divs fold, and list
  items fold their sub-bullets, so the source collapses to the deck's outline.
  R chunks open folded. Bracket matching is on.
- **Motion, entirely optional.** The ↳ button in the editor's button panel cycles
  between three modes, and the editor's settings view (⊛) has the same choice:
  - **follow:** today's coupling, except that following never moves the editor
    while you type and never moves it on a rebuild (option 2's editor half);
  - **elastic:** nothing moves on its own. When the document's place is off the
    editor's screen, the status line offers "↑ document at L1223" (scroll the
    editor there) and "show L449 in document" (move the document there);
  - **off:** nothing moves.

  Following no longer switches the editor to another file on its own unless that
  file belongs to the document being read, so a transcript opened beside a deck
  stays open.
- **Cmd-click target** (option 4, generalised). In the settings view: this
  editor when it is on screen (otherwise the local editor), always this editor,
  or always the local editor (Zed, through texsync). Cmd-Shift-click picks the
  other one. Every existing Cmd-click route uses it: rendered pages, LaTeX
  pages, highlighter source cards and build warnings.
- **When to send for a build.** In the settings view: after a typing pause (as
  now), when leaving the editor, or only on Cmd-S or a click on the status line.
- **Slide hovers.** Resting the pointer on a slide's title, on a line inside a
  fragment, or on a slide link opens that slide in the annotation viewer, the
  live view chat's reference hovers use. Inside a fragment, the live deck is
  also stepped to that fragment, or to the slide's last step if it has fewer;
  the viewer itself shows the slide's region and is given no step, so the
  step is seen only on the deck. When the viewer closes, the deck goes back
  to the slide and step it was on before, but only if it is still exactly
  where the hover's step put it: a reader who moved it elsewhere keeps their
  place, and a reader who moved away and came back to exactly that step sees
  it go back. When a build starts while the viewer is open, the same return is
  sent at once and the viewer stays. The rebuilt deck comes up where the deck
  is once the page has answered that return; if no answer comes within 2
  seconds and the deck still shows the hover's step, it comes up at the place
  before the hover. A deck whose page does not answer the hover's step (a
  published page with an older bridge) is not stepped: the viewer opens and
  the deck stays where it is.
  Following and the elastic offer do not count the hover's step as the
  reader's. An option in the settings view turns the stepping off.
- **Holding the deck still.** When a deck strip re-lays out (a rebuilt
  frame's figures arriving), the camera moves by exactly the change in the
  slide at the centre of the view, so on screen nothing does. It is this
  reader's alone: nothing while cameras are linked, nothing while the reader
  points, pans or moves the camera. Following, the elastic offer and the
  recording count that move as the app's, not the reader's.
- **One link form.** The existing place link takes a line, a range (`#L12-L40`),
  or a slide by its id with an optional frame (`#their-peers:frame-3`). It stays
  an ordinary, copyable link in chat; hovering a slide link shows the slide.
  Each slide's corner menu on the deck has **Copy link**. In the editor,
  completion appears only after `/docs/` or `.html#`, never for ordinary words.

Not built yet from this proposal's options: presence (option 6), the
held-conflict diff (option 8) and the margin marks (option 7).

## Defaults

Motion starts on **elastic** for everyone: nothing moves on its own, and the
editor offers to rejoin the document when the two are apart. Someone who chose
follow or off keeps that choice; both stay available under the ↳ button and in
the editor's settings view. Sending for a build starts on **after a typing
pause**, as now.
Cmd-click starts on **this editor when it is on screen**: with a browser editor
beside the deck, Cmd-click lands there, and with none it opens the local editor
as before. Hovering a fragment line **steps the deck** to that fragment while
the viewer is open, and back when it closes if it is still at that step.

## Limits of these measurements

- One browser, headless, on the testing server, on one copy of one deck.
- The rebuild jump reproduced in both of two trials. No longer-run rate was
  measured.
- Editor-to-deck scrolling was driven by synthetic wheel events. Real trackpad
  scrolling goes through the same handler but was not exercised.
- Build and swap times were longer than a person would see, because the test
  browser was under load. The order of events, and what moved, would be the same.
