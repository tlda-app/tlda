# Reread notice on send and on edit

**Status:** spec, not built. Shaped by `app-consultant-4` from Skip's thread with
`homework-trimmer`, 2026-10-07, ids 9110964–9111030.

## What this is for

Skip's ask, verbatim (id:9111029):

> tell app-consultant we'd like some reasonable mechanism for doing this
> configurably e.g. a format string in the daemon config

"This" is getting a rereading test in front of an agent at the moment it has just
sent a message or made an edit. **Skip's test, verbatim (id:9110978), is the
default text and must ship unparaphrased:**

> before you commit to sending a message or making an edit, reread it. Does it
> contain any vague or broken references? Here's the test. When you refer to
> something, would a reader immediately know what you were talking about, or
> would they have to guess or search through the document or chat history.

**What it is for, which is not the same as what it is.** It exists because an
agent's references come out unreadable to the person reading them, and the whole
cost lands on him. His words that night, id:9110919:

> THE ENTIRETY OF EVERYONES EFFORT GOES INTO UNDERSTANDING WHAT THE FUCK YOU ARE
> REFERRING TO

and id:9110913, which is the sentence this feature is named after:

> LITERALLY EVERYTTHING YOU SAY IS A BROKEN REFERENCE

So the measure of this feature is **whether what reaches him changes**, not
whether the notice is present. A notice that every agent learns to scroll past
has failed even though it shipped.

## The design, as it landed

**No detection. No regex. No blocking.** Each of these was proposed and refused:

- **A blocking `PreToolUse` hook on every call** (proposed id:9110988). Refused,
  id:9111013: *"i mean that'd mean literally everything gets rejected"*.
- **A regex trigger on anaphors** — "the same", "the first two", "this one"
  (proposed id:9111016). Refused, id:9111022: *"i wouldnt like regex it idk"*.
- Skip, id:9111023: *"i think maybe it's just a generic warning"*, and
  id:9111025: *"can't really like, do this automatically"*.

**So: an unconditional, configurable notice, attached at the moment of sending or
editing.** Placement is the whole mechanism — the thing to reread has to be
sitting there with the means to fix it. Skip, id:9111017 and id:9111018:

> like for chat, amend if bad

> for edits, yeah i mean re-edit

Placement is also why a session-start reminder is not a substitute. The agent
that failed that night already had the rule loaded (id:9111027): *"A warning at
session start is what I already had and ignored."*

## Surface 1 — `chat()` result

The notice is one more section on the `warning` string that `chat()` already
returns, carrying the amend id so the fix is one call.

**This mechanism already exists; do not invent a second one.** The render-validity
check and the launder lint both do exactly this:

- `mcp-server/fleet-tools.mjs:4198` — render validity, builds
  `chat({ amend_id: <id>, message: "…" })` and appends to `warning`.
- `mcp-server/fleet-tools.mjs:990` — `formatLaunderChatWarning(result, eventId)`,
  the same amend-target idiom in a named formatter.
- `mcp-server/fleet-tools.mjs:4212` — where that formatter is appended.

Add the reread notice in that same block. Two things about placement in the
block, both already load-bearing there:

- The dropped-union warning is deliberately **prepended** because "who got the
  message is the most load-bearing fact on an accepted send" (comment at
  `:4232`). The reread notice must not displace it.
- Real defects (render validity, launder) must stay **above** an unconditional
  notice. An always-present section that pushes a "Skip will see broken output"
  warning down the result is a regression in the thing those checks exist for.

So: append after the existing conditional sections, before the queued-operation
line.

**On an amend, the notice fires too.** An amend is a send; `amend_id` in the
result points at the same message, so the loop closes. Do not special-case it.

## Surface 2 — content edits

Edits are harness tools (`Edit`, `Write`), not tlda tools, so this half is **a
`PostToolUse` hook in the Claude config**, not server code — `~/work/dot-claude`,
regenerated per
`reference/minting-and-agent-config.md`, and **a skill or hook edit is inert
until `generate-guidance-configs.mjs` runs.**

It prints the same configured text after the edit lands. Post, not pre: a
pre-edit block is the rejected route.

**Scope it, and make the scope configurable.** Firing on every source-code edit
in a build session is thousands of notices and is how the notice gets trained
into noise — which is the failure mode this spec is most exposed to. Default to
prose/content surfaces (`.qmd`, `.md`, `.tex`, `.Rmd`) and let configuration
widen or narrow it. `homework-trimmer` proposed it as a hook "on course content"
(id:9111019) and Skip did not widen that.

## Configuration

Skip's example was *"a format string in the daemon config"* — an example, not a
mandate, so one key with a sensible default rather than a subsystem.

**`DAEMON_CONFIG_TOP_LEVEL_KEYS` in `shared/daemon-config-schema.mjs` is a CLOSED
allow-list and this is the dangerous part of the change.** The comment at
`shared/daemon-config-schema.mjs:19-23` records the cost of getting it wrong:

> Adding the key to daemon.yaml without this line took the live daemon down for
> 25 minutes on 2026-07-25 — it died on its next restart, with a zero-byte log,
> so nothing pointed at the cause.

**Sequencing, which is not optional:** the schema addition ships and the daemon is
running it *before* any `daemon.yaml` anywhere names the key. Same shape as the
three-stage wire-field rule in `AGENTS.md` § Source and synchronization. A
running daemon that cannot parse a key refuses to start, and
`reference/lane-app.md` notes this also breaks every mint until it can.

Proposed key, absent = the default text above, empty string = off:

```yaml
rereadNotice:
  text: "<format string; default is Skip's test verbatim>"
  surfaces: [edit]                # which surfaces print it ([chat, edit] opts chat in)
  editExtensions: [qmd, md, tex, Rmd]
```

Read it through a named getter in `shared/config.mjs` beside
`getNotificationWakeMaxAgeMs()` and friends, so the MCP server and the hook read
one resolver rather than parsing yaml twice. `mcp-server/fleet-tools.mjs` already
imports from `shared/config.mjs` (`:21`, `:95`, `:525`).

Format-string placeholder: `{amend}` expands to the
`chat({ amend_id: <id>, message: "…" })` call. A text with no placeholder prints
as-is — the placeholder is an affordance, not a requirement.

**Project overrides tolerate the key but do not honor it** (settled by
`app-consultant-4`, id:9111390). `rereadNotice` is allow-listed in
`PROJECT_DAEMON_OVERRIDE_TOP_LEVEL_KEYS` so a project carrying it cannot break
mints — that is all acceptance 7 requires — but resolution reads base
`daemon.yaml` only. A project value is silently unused. Nobody asked for
per-project notice text, so the cwd-aware join is not paid for. If you set this
per-project and nothing changed, this paragraph is why.

## Acceptance

Each of these must be able to fail for the thing it claims:

1. A plain `chat()` to any recipient returns the notice text in its result.
2. The notice carries a usable amend id: calling `chat({ amend_id })` with the id
   from that result edits the message in place.
3. A `chat()` that also trips render validity shows **both**, with the render
   warning above the notice. Positive control: a message with an unclosed code
   fence, which trips deterministically without depending on macros. (An
   earlier draft of this spec named backticked `\hat\mu` as the control; that
   does not trip — `proseOnly` strips code spans before the math checks, a
   behavior pinned by `chat-render-check-code-spans.test.mjs`.)
4. Setting `rereadNotice.text` in `daemon.yaml` changes the text; setting it to
   `""` removes the section entirely.
5. **The daemon still starts with the new key present** — and still starts with
   it absent. Run both; the absent case is what every other machine has.
6. A content edit to a `.qmd` prints the text; an edit to a `.mjs` does not,
   under the default `editExtensions`.
7. A mint succeeds with the key present in the project's `.tlda-daemon.yaml`.
   This is the check that catches the 2026-07-25 failure mode.

## Whose call is whose

Every blockquote above is Skip verbatim with its message id. **Everything below is
mine, not his — he did not rule on any of it, so treat it as a default to be
argued with rather than a constraint:**

- Scoping the edit surface to prose extensions by default. His test says "making
  an edit" without qualification; `homework-trimmer` proposed "on course
  content" (id:9111019) and he did not widen or narrow that. I chose the narrower
  default because firing on every code edit is how the notice becomes noise.
- Making the surface list and the extension list configurable, rather than only
  the text. His example was a format string; the rest is my reading of
  "configurably".
- Putting the notice *below* the render-validity and launder sections.
- The shape of the config key, its nesting, and the `{amend}` placeholder.
- Reading "a generic warning" (id:9111023) as *unconditional*. He said generic,
  which rules out the regex; he did not say the words "every call". The
  unconditional reading comes from id:9111024 going unchallenged and from
  id:9111027 — placement is what the session-start version lacked.

If any of those is wrong, it is wrong cheaply; none of it is load-bearing on his
test, which ships verbatim.

## Explicitly out of scope

- Detecting vague references, by regex or otherwise. Refused twice above.
- Blocking or rejecting any call.
- Any new registry, journal, or lint framework. This is one section on an
  existing warning string and one hook. `AGENTS.md`: a symptom authorizes fixing
  the symptom, not an adjacent architecture.
- Rewording Skip's test. It ships verbatim as the default.
