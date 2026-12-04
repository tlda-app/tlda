# Reading history and marking up chat

This guide covers the agent tools for finding what was said, marking which parts
of a planning conversation are current, and putting another document beside the
one you are working on. It describes the native MCP surface (the tools a local
agent's tlda MCP server exposes). It makes no claim about what a hosted or cloud
worker's tool surface offers. The running MCP schemas are authoritative for exact
arguments.

## Save a tool's text without retyping it

Every local MCP tool accepts `output`. Omit it or pass `"context"` to keep the
usual response. Pass a file path to save the response's text directly:

```text
thread(message_id: "chat#9800804", output: "/tmp/accepted.md")
search(query: "id:9800804", output: "/tmp/search.md")
ref(project: "example", file: "paper.md", output: "/tmp/source.md")
```

The file contains the exact UTF-8 text blocks, in response order, with no added
separators or trailing newline. For most tools this includes existing headers
and pagination; for `thread()` without `task_id`/`message_id`, `output` pages
through the requested range (up to `THREAD_OUTPUT_MAX_MESSAGES`) into the file.
Images still arrive as images. The response returns the absolute file path
instead of repeating the text or its structured copy.

Paths are on the machine running the local MCP process. Relative paths use its
working directory, and parent directories must already exist. An existing file
is replaced only after the complete text has been written. A write failure
returns an error naming the path and reason; it never falls back to returning
the text. Tool errors remain visible and do not overwrite the destination.
For normal `inbox` reads, file delivery completes before acknowledgment; a failed
write leaves the fetched messages unread so the call can be retried. Any later
acknowledgment failure is reported alongside the saved path. Use `inbox(peek:
true, output: ...)` when even a successful read must not acknowledge mail.
Other tools keep their existing actions. With `inbox(drain:
true)`, output saves the usual drain receipt; the drained messages remain in
the file named by that receipt.

`view(output: ...)` keeps its immediate preparation receipt. Once ready, it saves
the completed view message (including its image references) and sends the path
with the captured image attachments. A failed write becomes a failed completion.
Hosted MCP accepts `"context"` but explicitly refuses file paths: it cannot
write into the caller's filesystem.

## Read a conversation: `thread()`

`thread(agent: "<name>")` returns everything you and one other agent said to each
other, in both directions, oldest first. Use it to recover what you were asked.

- `thread(task_id: ...)` reads one task's history.
- `thread(message_id: ...)` reads one message by the id `inbox()` or `chat()`
  printed (`9800804` or `chat#9800804`).
- `thread(filter: "A <> B")` reads a conversation between two other parties.
  `filter: "from:skip"` is Skip talking to everyone, which is rarely what you
  want.
- `since` and `until` bound the window. A page that is not the end of the range
  says so and prints the call for the next page. Read to the end.
- Highlighter marks (below) print inline as `⟦live: words⟧`, `⟦cut: words⟧` or
  `⟦question: words⟧`; `✎` after the status (`⟦live✎: …⟧`) means Skip made the
  mark.

## Find messages and documents: `search()`

`search(query: ...)` searches fleet chat and the text of project documents. Chat
rows are labelled `[fleet]`, document rows `[document]`.

Adjacent terms and filters auto-conjoin with `&`, matching the browser search
box (`autoConjoin: true`):

```text
from:skip since:2d "candy"
from:skip & since:2d & "candy"
agent:(reviewer | writer) & before:1d
id:9800804
```

`id:<number>` returns the whole message rather than a snippet. `since` and
`before` also exist as separate parameters. A page that fills up says whether it
kept the oldest or newest end; narrow with `since:`/`before:` and read the next
page.

## Mark a planning conversation: `chat_mark()`

When Skip plans in chat, mark the words that are his current ask, the words a
later message replaced, and the words you cannot place.

```text
chat_mark(message_id: 9800804, quote: "exact words", status: "live")
```

- `status` is `live` (green: current), `cut` (black: replaced by a later
  message) or `question` (orange: you cannot tell; ask him).
- `quote` must occur in the message. If it does not, the call is refused and
  returns the message's length and its first 600 characters (followed by `…` when
  the message is longer).
- A second mark over the same words replaces the first. To change a mark, pass
  `mark_id` with the new `status` or slide; to delete one, pass `remove` with the
  mark id the earlier call returned. Every call returns the marks now on the
  message.
- A mark Skip made cannot be replaced, changed or removed by an agent.
- The message text never changes; marks live in its metadata and show in the
  open chat panel.

### Tie a mark to a slide

For a deck, add `slide_id` (the section id `view({ overview: true })` lists, such as
`estimating-it`) and, when the deck is not the one Skip was viewing, `deck`.
`slide_title` names the slide; `new_slide_after_id` says the part asks for a slide
that does not exist yet; `unplaced: true` says the part is about no slide. Without
any of these, a new mark takes the slide Skip was looking at when he sent the
message.

## Read the plan: `chat_plan()`

`chat_plan(deck: "<project>")` lists the deck's slides in deck order with the
marked parts of Skip's messages about each, then marked parts not yet placed on a
slide. Read this instead of the thread when building or checking a deck.
`since` limits it to marks on messages from that time on.

```text
Plan for candy-oct27, from his marked messages (live green, cut black, question orange; ✎ = his mark):

slide #estimating-it
  live  chat#9800804  "chat marks"
```

When the deck has no marks it says so and gives the number of marked messages
scanned, which is the whole fleet's, not the deck's. If the server cannot resolve
the deck's slide order (an unknown project, or a request that times out), the call
fails with that reason; call it again.

## Put a document beside another: `card()`

`card(project, line, from_project, from_line)` places a pinned card of another
project's rendered page, opened at a source line, beside a line of the document
you are working in. `version` pins a past build and `live: true` follows the latest
build. It never edits either document. It writes a shape into `project`, so use
it in a project you are working in, and remove a probe with `delete`.

## Links to places

A place in a document is the page's route plus a fragment
(`shared/doc-place.mjs`):

- a line: `/docs/<project>/<file>.html#L<line>`;
- a range of lines: `#L12-L40`;
- a line in an included file: `#L12@shared/code.qmd`;
- a slide, by the id Pandoc derives from its title: `/docs/<project>/<deck>.html#their-peers`;
- that slide at a fragment step: `#their-peers:frame-3`. Frame 1 is the slide
  before any fragment, the same numbering `view` prints.

Pin any of them to a build with `/docs/<project>/history/shadow-<hash>/quarto/<file>.html#…`.
In chat they render as ordinary, copyable links. Resting the pointer on a slide
link opens that slide, live, in the annotation viewer when its deck is on the
canvas. Each slide's corner menu on the deck has **Copy link**. In the browser
source editor, resting on a slide link or a slide title shows the slide the same
way, and typing after `/docs/` or `.html#` offers the decks and slides on the
canvas.

## Marking, yanking, peeling and tags in the browser

These are the parts a person uses in the app. In the fleet layout, drag the ship
button left and release over a layout; click it to open the panels.

- **Highlighter marks in chat.** Choose the highlighter tool and a colour, then
  select words in a chat message. Green makes a `live` mark, orange a `question`
  mark. The words are shaded in the panel, and agents see the mark in `thread()`
  as `⟦live✎ → slide #<id> "<title>": words⟧`, tied to the slide on screen. The
  ✎ means a person made it, so an agent's `chat_mark` cannot change it. Tapping a
  mark steps it through its statuses.
- **Yank.** With the black highlighter, selecting words copies the markdown behind
  them. The panel shows a "Copied markdown" toast and leaves a dark mark where the
  words came from; `thread()` shows it as `⟦yank✎: words⟧`. The toast was seen;
  the clipboard contents were not read back.
- **Mini chat.** Drag a message's timestamp out of a chat and drop it on the
  document. A mini chat (history only, no composer) appears there showing that
  conversation and opens at the peeled message; its home button returns to that
  message.
- **Tags.** `note(..., collapsed: true)` anchors a note folded to a dot at a source
  line. The panel search finds it by its words as a place marked `tag`, with a
  card. The MCP `search()` tool returned only the session message that created it,
  not the document place, so find tags from the search panel.
- **Place links and place search.** A `/docs/<project>/<file>.html#L<line>` link
  in chat renders as an ordinary link (see "Links to places"). In the search panel, a document hit
  whose tooltip reads "Tap: card beside this panel" makes the same card on tap.
  A hit marked "Open document" has no rendered page and makes no card. Dragging a
  search hit onto the canvas was not exercised.

## The daily conversation dump

On the Mini, a launchd job named `com.tlda.behavior-audit-publish` is installed
at `~/Library/LaunchAgents/com.tlda.behavior-audit-publish.plist` with a
`StartCalendarInterval` of 04:00. It runs `~/work/dot-claude/bin/behavior-audit-publish.mjs`
(in the dot-claude checkout, not in this repository), which dumps Skip's fleet
conversations since the previous run, in both directions, and pushes them to
`tlda-sandbox/dot-claude` under `history-daily/<from>-to-<to>/`. The script
advances its state file (`~/.config/tlda/behavior-audit-publish.json`) only after
the push succeeds, so a failed run retries the same window.

Evidence as of 2026-10-24: the job's log, `~/.config/tlda/behavior-audit-publish.log`,
shows one `pushed history-daily/…` line for each day from 2026-10-11 through
2026-10-24 (the state file's `lastEnd` was 2026-10-24T08:00Z), and one earlier
failure, `spawnSync node ENOENT`, from the first scheduled run on 2026-10-10. This
section describes that installation on that machine; it is not a feature of the
tlda server.
