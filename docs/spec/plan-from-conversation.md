# Plan from a planning conversation, built as specified

## The problem

Skip, 2026-10-10: "THE ASK IS FOR SOMEONE TO … EXTRACT A PLAN FROM A PLANNING CONVERSATION AND IMPLEMENT IT AS
… SPECIFIED", and "90% of my life is spent dealing with this either in app or class context".

He plans by talking. The talk is a draft written over time: a later version replaces an earlier one, and something
said while discussing one thing is not a spec for another. Agents instead mine the whole thread and build
everything that was ever said.

Instances from 2026-10-10:
- **Thursday's deck:** he described every slide he wanted; eight more appeared, each "justified" by a message a
  later message had replaced.
- **The HW4 solution:** he asked for one specific piece of math to be moved over; the agent first planned to
  paste the whole 2024 solution, then delivered the prose paragraph instead of the math.
- **The audit agent:** it re-asked a decision he had made 16 hours earlier.
- **Status reports:** they restated everything ever raised as open rows.

## What exists today

Checked in code at `39f6e00`; not exercised in the app.
- **File-backed outline messages:** chat takes `outline: true` and refuses an outline that isn't file-backed
  (`mcp-server/fleet-tools.mjs:2247`).
- **`OutlineShape`:** a move-only outline on the canvas (reorder, insert, delete; existing rows round-trip
  verbatim), marked as a prototype (`src/shapes/OutlineShape.tsx:1-15`).
- **`thread`, `search`, tasks and the inbox:** an agent can read a conversation in order, and work has owners.
- **Guidance** (dot-claude drafts): the order-of-turns reading rule (an ask adds, a refinement replaces, a
  rejection removes, thinking aloud adds nothing), and the writer's "building from a planning conversation" task
  type. Text alone has not held, which is why this spec is for a mechanism.

## The design

1. **The plan is an object, not a reading.**
   - A plan belongs to a conversation, or to a filtered span of one, and is stored as a file-backed outline.
   - Each item is in the version Skip last settled, and carries the id of the message that settled it.
   - Superseded versions are not items. If kept at all, they are a history under the item, never siblings.
   - Things said in passing, his thinking aloud, and his messages to others contribute nothing.
2. **The plan is kept current while he talks.**
   - A plan reader (not the builder) updates it in order as messages arrive.
   - It applies each message as add, replace, remove or nothing, and records which.
   - Skip never maintains it. He can glance at it, with no ceremony and no added chrome (it floats on the canvas
     like everything else), and he never has to.
3. **Build only from the plan.**
   - The builder gets the plan and the files, not the conversation.
   - Each change the builder makes (slide, edit, feature) names the plan item it implements.
   - "You said this" with a message link is not a reason. Only "plan item N" is.
4. **The output is checked against the plan mechanically before Skip sees it.**
   - Every output unit maps to exactly one plan item, and every item has output.
   - **Extras** (output with no item) and **gaps** (items with no output) are listed. Extras are removed, not
     defended.
   - Thursday's eight slides would have been eight extras here.
5. **Asking is only for what the plan cannot answer.**
   - The builder asks only when an item is ambiguous, and asks about that item.
   - A question the plan already answers, such as a call he made 16 hours ago, is not asked.
6. **The same mechanism serves app and class work.**
   - Deck slides, chapter edits, homework solutions, app features and status reports are all output units mapped
     to plan items.
   - A status report is a view of the plan with each item's state, not a restatement of every message.

## Smallest first version

- **Plan file:** a markdown outline per conversation (`plans/<thread-or-task>.md`), each item ending with
  `{settled=chat#N}`. It is written by a plan-reader agent and readable by Skip as a file-backed outline in chat or
  on the canvas.
- **Build:** the builder's task brief contains the plan file only. Its commits or edits name item ids.
- **Check:** a small script maps output units to items, using slide headings or item ids in commit messages,
  and prints extras and gaps. The builder runs it, and so does the reviewer before anything goes to Skip.
- **No new UI.** The plan is an existing file-backed outline. Nothing else is added.

## For a deck: the plan sits above its slides

Skip, 2026-10-10: "chunked chat above slides"; "a correctable like 'this is this slide; with like ok here is the
live description / superseded etc'".

- **Where:** at mid zoom the deck shows as a sketch (`9d1e804`). Above each slide sits that slide's piece of
  the plan.
- **What each piece shows:** his own chat text about that slide, in order, highlighted programmatically
  (Skip: "it could just be text programmatically highlighted"):
  - **black (cut):** superseded;
  - **green (approve):** live and accurate;
  - **orange (question):** maybe; the builder asks him about orange passages and nothing else;
  - talk that adds nothing is left plain.

  The marks are real highlighter strokes on the canvas, not styling of the text. A highlighter stroke can be
  seen through and erased (Skip: "you can see through it; it's erasable"):
  - he erases a wrong mark with the eraser;
  - he draws a right one with his highlighter;
  - the agent reads the strokes back by overlap.

  No rewritten summary: the reading is marks on his words.
- **The chunks are associations.** Each one is an annotation linking a span of his chat to a slide: "this is
  this slide" (Skip: "it's an annotation..an association"). It is the same object as a tagged range in the tools
  spec (dot-claude `revision/tools/find-and-cards.md` §1), with a chat span as its source.
  - The app cannot read the conversation. Its only first guess is where he was (the slide in view when he
    said it).
  - Agents make the associations.
  - The chat text shows above the slide it is associated with.
- **Correctable:**
  - he drags a chunk on the wrong slide to the right one, which re-associates it;
  - he re-marks status with the highlighter;
  - "something goes here" between two slides makes an empty slot.
- **Status marks:** his pen or highlighter marks on a slide (yes / no / redo) are read by overlap with the slide's
  box. This uses the `annotations` tool if it reports which slide a mark is on; otherwise that is added.
- **One source:** the associations and the strokes, stored as annotations. No plan file for decks.
- **What they hold onto:**
  - **Chat side:** the message id and span. These do not move.
  - **Deck side:** pinned to what he saw, then followed forward. In the record (one 2026-09-29 deck review), no
    property of a slide stays stable: titles change most and repeat, ids are mostly absent, and position and source
    lines change with every move. But each step between builds is one small edit.
    - **The pin:** the build he was viewing and the slide the reader assigns in it. That never changes.
    - **How the reader assigns the slide:** what he names (title words, a figure, a claim), motion words
      ("next", "prev"), then the camera stored with the message against that build's deck layout. When they
      disagree, what he said wins over where he was looking. A slide that does not exist yet is an empty slot.
    - **Following forward:** from build to build, by title, text and figure chunk label across one step at a time.
    - **Merged or deleted:** the association says so; it never attaches to whatever now sits in that position.
- **Readers keep nothing in their heads.** The next reader starts from the stored associations and reads only
  messages after the last accounted-for one. A message with no association and no "adds nothing" mark is unread,
  and the app shows it as plain.

## Open, for Skip

- Whether he wants to see the plan before a build, or only after when something looks off. The default: never
  required; always available.
- Whether the plan reader runs continuously on planning conversations, or is started when a build is asked for.
- Which conversations count as planning conversations: all of his, or ones he marks.

## Not in scope

Choosing models for these seats. That said, the plan reader is a reading task where fidelity matters more than
cleverness, so it should go to whichever model best follows "the later version replaces the earlier".
