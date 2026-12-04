# Out-of-Process Deck Lint Cards and Human Exceptions

> Status: Implemented on `main` (`docs/deck-lint-flags.md`; note automatic deck lint delivery can be held via `TLDA_GRAMMAR_AGENT_MESSAGES_OFF=decks`)

## Requirements

1. Slide linting runs out of process in a fleet bot, not in the tlda server. The bot runs the PCFG rater and the rendered geometry check on every slide build.
2. There is one document-linter bot. Slide linting goes into the existing `grammar` bot rather than a new bot.
3. The bot reports findings to the authoring agent. Anyone can also ask it for a report card on a project (`grammar slides <project>`).
4. A bot can flag a slide, and the human reviewer sees the flag subtly in the authoring deck and can mark an exception.
5. Marking an exception sends a message to the agent that received the lint, telling it to leave the finding as is.
6. The lint card the bot produces carries all the metadata needed to place the flag and to create the exception.

---

## 1. Zero-New-Subsystem Architecture: The Lint Card IS the Fleet Chat Message

1. **Single document-linter bot (`grammar`)**:
   - Slide linting lives inside the existing `grammar` bot (`tlda-bots/grammar`, built on `@tlda/bot`), which already watches `source-edit` events across projects. No third linter bot is introduced.
   - `tlda` server (`server/unified-server.mjs`) contains **zero** slide-linter, PCFG, or Playwright geometry logic.
2. **The Lint Card is a fleet chat message (`metadata.type === 'lint_card'`)**:
   - Just as `server/unified-server.mjs` emits a `build_result` card as a normal fleet chat message with structured `metadata`, `grammar` emits a **Lint Card** as a normal fleet chat message to the authoring agent with `metadata.type === 'lint_card'`.
   - No separate REST endpoint (`/api/projects/:name/lint-flags`) and no parallel database table are needed. Because the Lint Card is a fleet chat message:
     - The message `id` is the canonical lint card ID (`lintCardId`).
     - The message `recipients` (`to`) already records **which agent received the lint**.
     - The message `metadata.flags` carries the structured per-slide findings needed by the authoring UI.
3. **A Human Exception is also a fleet chat message (`metadata.type === 'lint_exception'`)**:
   - When the human reviewer clicks `×` on a slide's lint flag in the authoring UI, the browser sends a normal fleet chat message over `/ws/fleet` addressed to the Lint Card's recipient (`to: cardRecipient`, `metadata: { type: 'lint_exception', reply_to: lintCardId, lintCardId, linter: 'slides', project, slideKey, slideNumber, rule }`).
   - That single fleet chat message simultaneously:
     1. **Calls off the agent** in its normal inbox (`"The reviewer marked an exception for \`<rule>\` on Slide <N> (\`<title>\`) — leave as is"`), referencing the lint card's message id.
     2. **Hides the flag in the authoring UI**, which subtracts `(project, slideKey, rule)` exceptions from active `lint_card` flags.
     3. **Suppresses future nudges in `grammar`**, which observes `metadata.type === 'lint_exception'` on `/ws/fleet` and skips excepted `(project, slideKey, rule)` findings on subsequent builds.
   - `grammar` accepts a `lint_exception` only when its sender is the configured owner account. An exception from any other fleet identity, including another agent, is ignored.

```mermaid
sequenceDiagram
    participant Agent as Authoring Agent
    participant Server as tlda Server (/ws/fleet)
    participant Grammar as grammar Bot (tlda-bots/grammar)
    participant UI as Authoring Deck UI (human reviewer)

    Agent->>Server: Submit source edit (.qmd)
    Server-->>Grammar: fleet-event { type: "source-edit", to: Agent, metadata: { project } }
    Server->>Server: Render Quarto Reveal deck (@hash)
    Server-->>Grammar: fleet-event { type: "chat", from: "fleet:tlda", metadata: { type: "build_result", name: project, hash } }
    Grammar->>Grammar: Run bin/tlda-slide-check.mjs --json out-of-process
    Grammar->>Server: bot.chat(Agent, summaryMarkdown, { type: "lint_card", linter: "slides", project, hash, flags })
    Server-->>Agent: Deliver Lint Card (message N) to Agent inbox
    Server-->>UI: Stream Lint Card (message N) over /ws/fleet
    UI->>UI: Render subtle flag on Slide 4 ("title-wrap · sent to Agent [×]")
    UI->>Server: Click [×] -> send chat to Agent { reply_to: N, metadata: { type: "lint_exception", lintCardId: N, project, slideKey, rule } }
    Server-->>Agent: Deliver call-off message ("The reviewer marked an exception for title-wrap on Slide 4 — leave as is")
    Server-->>Grammar: Stream lint_exception event (Grammar suppresses rule on future builds)
    Server-->>UI: Stream lint_exception event (Flag disappears from Slide 4)
```

---

## 2. Wire Contract

### 2.1 `@tlda/bot` `bot.chat(to, message, metadata)` Passthrough

In `packages/bot/index.mjs` (`function chat(to, message, metadata)`), `bot.chat` accepts an optional third `metadata` object and includes it on the outbound `{ type: 'chat' }` WebSocket frame:

```js
function chat(to, message, metadata) {
  if (!isCanonical()) return;
  const { deliver } = mute.filter(to);
  mute.warm(to);
  if (!deliver.length) return;
  send({
    type: 'chat',
    from: id,
    to: Array.isArray(to) ? deliver : deliver[0],
    message,
    ...(metadata && typeof metadata === 'object' ? { metadata } : {}),
  });
}
```

In `server/unified-server.mjs`, the `/ws/fleet` dispatcher (`dispatchFleetWsMessage`, `type === 'chat'` branch) already extracts `metadata` from the inbound WebSocket payload and merges it into `combinedMetadata` when persisting and broadcasting the chat event.

### 2.2 Lint Card Event (`metadata.type === 'lint_card'`)

When `grammar` finishes checking a Reveal deck build (`build_result` with `!buildFailed`) authored by an agent (not the configured owner account) and unexcepted findings remain, `grammar` calls `bot.chat(author, summaryMarkdown, metadata)` with:

```json
{
  "type": "lint_card",
  "linter": "slides",
  "project": "week03-slides",
  "buildHash": "7a8b9c0",
  "hash": "7a8b9c0",
  "flags": [
    {
      "slideKey": "weak-overlap",
      "slideIndex": 4,
      "slideNumber": 4,
      "title": "Weak Overlap",
      "line": 84,
      "rule": "title-wrap",
      "severity": "forbidden",
      "summary": "Slide 4 (\"Weak Overlap\") [forbidden] title-wrap: title wraps to 2 lines"
    },
    {
      "slideKey": "variance-bound",
      "slideIndex": 7,
      "slideNumber": 7,
      "title": "Variance Bound",
      "line": 142,
      "rule": "inline-math-exceeds-2",
      "severity": "discouraged",
      "summary": "Slide 7 (\"Variance Bound\") [discouraged] inline-math-exceeds-2: bullet has 3 inline math spans"
    }
  ]
}
```

#### Field Semantics

| Field | Type | Description |
| :--- | :--- | :--- |
| `type` | `'lint_card'` | Identifies the chat event as a structured lint card. |
| `linter` | `'slides'` | Linter domain within `grammar`. |
| `project` | `string` | Project name matching `build_result.metadata.name`. |
| `buildHash` / `hash` | `string` | 7-character build hash from `build_result.metadata.hash`. |
| `flags[].slideKey` | `string` | Stable slide slug/heading identifier (falls back to `slide-<slideIndex>` when untitled). |
| `flags[].slideIndex` / `slideNumber` | `number` | 1-based slide index in the rendered deck. |
| `flags[].title` | `string \| null` | Slide heading text, if present. |
| `flags[].line` | `number \| null` | 1-based source line in the `.qmd` file, when available. |
| `flags[].rule` | `string` | Stable rule identifier (e.g. `title-wrap`, `box-overflow`, `multi-env`, `leftover-alt-title`, `inline-math-exceeds-2`). |
| `flags[].severity` | `'forbidden' \| 'discouraged'` | Diagnostic severity from `tlda-slide-check.mjs`. |
| `flags[].summary` | `string` | Single-line diagnostic summary shown in the slide popover. |
| `flags[].rank` / `logprobPerBullet` / `quote` | `number` / `number` / `string` | Present on `low-pcfg-logprob` flags: the slide's place in the rater's `rankedSlides`, its score, and its worst sentence. |

#### Superseding Stale Flags on New Builds

- For a given `(project, linter)`, only the `lint_card` matching the latest `build_result` hash is active.
- If a newer `build_result` for `project` completes with zero findings (so no `lint_card` is emitted for the new `hash`), any `lint_card` from an older `hash` is superseded and no longer displayed in the deck UI.

### 2.3 Human Exception Event (`metadata.type === 'lint_exception'`)

When the human reviewer clicks `×` on a lint flag in the deck UI, the client sends a normal fleet chat message to the recipient of that `lint_card`:

- **Recipient (`to`)**: Primary recipient of the `lint_card` event (`card.recipients?.[0] || card.to_id || card.to`).
- **Message body**:
  ```markdown
  The reviewer marked an exception for `title-wrap` on Slide 4 ("Weak Overlap") in `week03-slides` (lint card 1234) — leave this as is.
  ```
- **Metadata**:
  ```json
  {
    "type": "lint_exception",
    "linter": "slides",
    "lintCardId": 1234,
    "reply_to": 1234,
    "project": "week03-slides",
    "slideKey": "weak-overlap",
    "slideNumber": 4,
    "title": "Weak Overlap",
    "rule": "title-wrap"
  }
  ```

---

## 3. Subtle Authoring-Only Deck Presentation

### 3.1 Surface Gating

- **Where shown**: Only in the authoring workspace (`SlidesNavigator.tsx` and the slide frame rim in canvas authoring view).
- **Where never shown**: Classroom student view, read-only Preview (`?preview=1`), and published static HTML exports (`course-publication-build.mjs`).

### 3.2 Visual Design

1. **`SlidesNavigator` row indicator**:
   - A subtle `6px` dot (`#d97706` amber for `forbidden`, `#64748b` slate for `discouraged`) beside the slide title in `SlidesNavigator`.
   - Hovering shows a tooltip with the rule name(s) and summary.
2. **Slide frame top-right margin pill**:
   - On the active slide frame, a compact semi-transparent pill (`opacity: 0.65`, `1.0` on hover) sits on the top-right outside rim of the slide frame, never overlapping slide content:
     - Label: `title-wrap · sent to <authoring agent>`
     - The pill keeps a constant screen size. When the navigator's fit leaves no room above the frame, it sits just inside the viewport's top edge at the frame's right.
     - Action: Clicking `×` sends the `lint_exception` chat message to the authoring agent and immediately dismisses the flag.

---

## 4. `grammar` Slide-Lint Workflow (`tlda-bots/grammar`)

1. **Passive Build Watching**:
   - On `source-edit`: records `recentAuthors.set(project, author)` (including when the author is the configured owner account, so a human edit overwrites an earlier agent edit for that project) in addition to running existing math comma-splice checks on `.tex`/`.md` regions.
   - On `chat` with `metadata.type === 'lint_exception'` from the configured owner account: records the exception keyed by `(project, slideKey, rule)`, or by `(project, slideNumber, rule)` only when the exception carries no `slideKey`, so excepted rules are filtered out of future slide checks on that project. A finding with a `slideKey` matches only a same-`slideKey` exception, so reordering slides never silences a different slide.
   - On `chat` from `fleet:tlda` with `metadata.type === 'build_result'` and `!metadata.buildFailed`:
     - Resolves the authoring agent (`recentAuthors.get(project) ?? cardRecipient`). If the author is the configured owner account, the tlda server account, `grammar` itself, or missing, stops immediately — the owner account is **never** auto-nudged.
     - Deduplicates by `build:${project}:${hash}`.
     - Calls `resolveProjectDeck(project, ...)` (`<5ms` file-head inspection). Non-deck projects (LaTeX, PDF, Quarto book chapters without `revealjs`) are skipped immediately without spawning a child process.
     - Enqueues `runSlideCheckProcess` on a bounded serial queue (`maxConcurrency = 1`, `timeoutMs = 45_000`) running `node bin/tlda-slide-check.mjs --json`.
     - Filters out any finding matching a recorded `lint_exception` for `project`.
     - If unexcepted `forbidden` or `discouraged` findings remain, sends a single Lint Card via `bot.chat(author, nudgeMarkdown, { type: 'lint_card', linter: 'slides', project, hash, flags })`.
2. **Addressed Report Card Command**:
   - Anyone (including the owner account) can send `grammar slides <project> [--slide N]` (or `grammar slide-check <project>`) and receive a formatted Markdown report card summarizing PCFG log-probabilities, checked slide counts, and per-slide geometry/PCFG findings.
