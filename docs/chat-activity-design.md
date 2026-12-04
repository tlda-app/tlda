# Chat's display of agent activity

## Goal and design principles

The goal of the activity column in chat is that **a human collaborator never needs to open an agent's terminal** to see what the agent is doing, what it changed, what failed, or why it stopped. Every meaningful step in an agent's work — its narration, reasoning, tool calls, file edits, command runs, read ranges, searches, background tasks, delegations, reports, and failures — belongs in chat.

At the same time, the activity column is a reading surface, not a raw log dump. It must stay calm when skimmed and complete when inspected:

1. **One call is one row.** A tool call starts as an in-flight row and updates in place when its outcome arrives. Start and completion records join on `correlationId` (`_toolCallId`) even when an agent issues multiple tool calls in parallel. The group header's badge count (`N tools`) equals the number of rows actually drawn inside the group (`ad625ad77`).
2. **Delegations and reports draw once, on their own card.** A completed, non-error `delegate` or `tlda/report` call is drawn by its standalone delegation or report card (`47563a7c0`), never duplicated as a second row inside the tool-group card. While a `delegate` or `report` call is still pending — or if the call itself errors — it stays visible inside the activity group so a hung or rejected call is never hidden (`458a6b570`).
3. **Quiet folded defaults with passive previews.** Multi-line shell commands (`Bash`) and file writes (`Write`) render visible passive previews up to their configured fold height (`foldHeights.bash = 10`, `foldHeights.write = 10`) using `.code-collapsed` (`max-height` clip plus an `"N lines — show all"` toggle), never `display: none` (`ce169054c`). Markdown and diff bodies inside activity cards default to unfolded (`foldHeights.md = 0`, `foldHeights.diff = 0`).
4. **Nothing is clipped without a way to open it.** When a single-line summary or argument is shortened on the row header (`arg`), clicking the row or its disclosure reveals the full input, output digest, or diff. Agent prose and report summaries never sit inside an inner scroll box that clips their height (`20rem` inner scroll caps are forbidden).
5. **Reasoning is terminal talk.** When a harness records chain-of-thought or turn-level reasoning summaries, chat renders them in the activity stream in a quiet, dim terminal-note style — folded behind `show all` when long or multi-line — rather than dropping them on the floor or styling them as top-level chat replies.
6. **Human-readable durations everywhere.** Every duration badge in chat formats as a compact human string (`420ms`, `5.8s`, `10m5s`, `1h2m`) regardless of whether the source harness emitted milliseconds, seconds, an ISO/numeric string, or a Rust `Duration` struct (`{ secs, nanos }`).
7. **Plain web links, not chips.** References to projects, files, commits, threads, and URLs inside activity rows and cards render as standard `<a href="...">` links (with at most a subtle inline tlda mark for internal destinations), never as heavy pill-shaped button chips.

---

## Cross-harness source-record inventory

A central question for cross-harness parity is whether **Agy** and **Muse** omit tool outcomes, diffs, and reasoning on disk, or whether the daemon collectors simply stopped short of reading them.

**Both Agy and Muse write structured records on disk.** The missing outcomes, edit diffs, read ranges, background-task completions, and reasoning in chat were caused by collector omissions on `main`, not by missing harness storage:

- **Agy** persists every step of a conversation in a per-conversation SQLite database (`<appDataDir>/conversations/<id>.db`, `steps` table, protobuf `payload` blob) and mirrors the conversation to `<appDataDir>/brain/<id>/.system_generated/logs/transcript.jsonl` (and `transcript_full.jsonl`). On `main`, `agent-runtime/agy-activity.mjs` reads only `step_type = 15` field `20.1` (assistant prose) and `step_type = 132` field `5.4.{1,2,3}` (tool call ID, tool name, and JSON arguments), with an explicit v1 comment stating that tool results and reasoning are not mapped. In reality, `step_type = 15` field `20.3` stores the plain-text chain-of-thought (`thinking`), `step_type = 132` field `31.2` stores explicit error strings, field `140.2` stores the full tool result (`140.2.1` output text including read line ranges and edit diff summaries, `140.2.3.5` outcome status string, `140.2.3.10.3.3` process exit code), field `148` records backgrounded commands, and `step_type = 101` field `114` records background task completion notifications (`task_notification`).
- **Muse** persists a structured JSONL session log (`session.jsonl`) alongside its live `muse serve` MSP stream (`runtime.session` and `tool_batch.effect.*` records). Those records carry tool call inputs (`assistant_tool_calls_committed`), per-tool outcomes and failure reasons (`tool_batch.effect.terminal` with `outcome: { kind, reason }`), full tool result text (`tool_result_batch_committed` and `msp_tool_result_inline`), turn-level reasoning summaries (`reasoning_summary_committed`), todo snapshots (`todo_snapshot_updated`), and model turn failures (`model_failure_terminal_intent`). On `main`, `agent-runtime/muse-activity.mjs` leaves Muse tool parameter names unnormalized (`find`/`replace` instead of `old_string`/`new_string`, `path` instead of `file_path` on `read_file`, dropping `bash.description`), discards `outcome.reason` on failed tools, and ignores `tool_result_batch_committed` output text and `reasoning_summary_committed`.

### What each harness records on disk vs. what `main` extracts

| Activity dimension | Claude (`~/.claude/projects/.../<id>.jsonl`) | Codex (`~/.codex/sessions/.../rollout-*.jsonl`) | Agy (`conversations/<id>.db` `steps` + `transcript.jsonl`) | Muse (`session.jsonl` + live MSP stream) |
| :--- | :--- | :--- | :--- | :--- |
| **Assistant narration / prose** | `message.content[]` `{ type: "text", text }`. **Extracted on `main`** as `tool: "_text"`. | `response_item` (`role: "assistant"`, `phase: "commentary" \| "final_answer"`) and `agent_message`. **`commentary` extracted on `main`**; subagent `agent_message` (`FINAL_ANSWER`) added in `0a4902bae`. | `step_type = 15` protobuf field `20.1` (and `transcript.jsonl` `PLANNER_RESPONSE.content`). **Extracted on `main`** as `tool: "_text"`. | `assistant_message_committed` (`event.text`) and live `item/completed` (`item.kind === 'agentMessage'`, mapped by `mspViewNotificationToParserRecords`). **Extracted on `main`** as `tool: "_text"`. |
| **Reasoning / thinking ("terminal talk")** | `message.content[]` `{ type: "thinking", thinking, signature }`. Empty string when signed/redacted (e.g. `claude-opus-5`); plain text when unredacted (e.g. `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-fable-5-1`). **Ignored on `main`.** | `response_item` `{ type: "reasoning", summary: [], content: null, encrypted_content: "..." }`. Encrypted on disk across current Codex models; intermediate narration is emitted as `phase: "commentary"` messages instead. | `step_type = 15` protobuf field `20.3` holds plain-text reasoning while `status = 3` (compacted `status = 5` rows drop `20.3`, while `transcript_full.jsonl` retains `"thinking"`). **Ignored on `main`.** | `reasoning_summary_committed` (`event.text` one-line summary per model turn; `reasoning_committed` is empty). **Ignored on `main`** (extracted in `970b60858`). |
| **Tool call start & arguments** | `message.content[]` `{ type: "tool_use", id, name, input }`. **Extracted on `main`.** | `response_item` `function_call` (JSON `arguments`) and `custom_tool_call` (`apply_patch` raw patch). **Extracted on `main`** (`apply_patch` split into `#0`, `#1` on `main`; unified in `0a4902bae`). | `step_type = 132` field `5.4`: `5.4.1` call ID, `5.4.2` tool name, `5.4.3` JSON args (including `toolSummary` / `toolAction`). **Extracted on `main`.** | `assistant_tool_calls_committed` (`event.tool_calls[]: { call_id, name, args }`). **Extracted on `main`**, but `find`/`replace`, `read_file.path`, `bash.description`, `read_skill`, and `search.paths` are unnormalized on `main` (fixed in `970b60858`; mapping `start_line`/`end_line`/`max_lines` → `offset`/`limit` is a Deliverable 2 addition). |
| **Tool outcome status & error message** | `message.content[]` `{ type: "tool_result", tool_use_id, is_error, content }`. **Bug on `main`**: non-pretty completions hardcode `status: "completed"` and drop `is_error` text (fixed in `807cc69f1`). | `function_call_output`, `custom_tool_call_output`, `mcp_tool_call_end`, and `item_completed`. **`main` only handles `McpToolCall` in `item_completed`** and only string `output` (fixed in `0a4902bae`). | `step.status` (`3`/`5` done, `6` cancelled, `7` errored), field `31.2` (error string), field `140.2.3.5` (`"Done"` / `"Errored"` / `"Canceled"`), field `140.2.3.10.3.3` (exit code). **Ignored on `main`** (fixed in `ccafb04c2`). | `tool_batch.effect.terminal` (`outcome: { kind, reason }`) + `tool_result_batch_committed` (`results[]: { tool_call_id, text }`). **`main` sets `status: "error"` but drops `reason` and result text** (fixed in `970b60858`). |
| **Edit diffs (native tool & script/patch)** | Native `Edit` carries `old_string`/`new_string` in `input`. Script/shell edits record top-level `toolUseResult.bashEditDiff.files[]` (`{ filePath, hunks }`). **`bashEditDiff` ignored on `main`** (extracted in `807cc69f1`). | `apply_patch` carries `*** Begin Patch` in `input`. `item_completed` (`FileChange`) carries `changes[]: { path, kind, diff }`. **`FileChange` diff ignored on `main`** (extracted in `0a4902bae`). | Native `edit_file` carries `Target`/`Replacement` (normalized to `old_string`/`new_string` on `main`). `field 140.2.1` records `"Made N replacements in ... (+A/-B lines)"`. **Result summary ignored on `main`** (extracted in `ccafb04c2`). | Native `edit_file` carries `path`, `find`, `replace`. **On `main`, `find`/`replace` are not mapped to `old_string`/`new_string`**, so `renderEditDiff` never fires and the row shows a bare path (fixed in `970b60858`). |
| **Read line ranges & file totals** | `input` carries `file_path`, `offset`, `limit`. Top-level `toolUseResult.file` carries `{ filePath, startLine, numLines, totalLines }`. **`toolUseResult.file` ignored on `main`** (extracted in `807cc69f1`). | `exec_command` reads shell out to `sed`/`head`/`nl`; output in `function_call_output` / `CommandExecution`. | `input` carries `Path`, `StartLine`, `EndLine`. `field 140.2.1` starts with `"Showing lines S-E of T"`. **Result header ignored on `main`** (parsed into `result.read` in `ccafb04c2`). | `args` carries `path`, `start_line`, `end_line` / `max_lines`; `tool_result_batch_committed` text prefixes lines with `N\|` (`/^(\d+)\|/gm`) and appends `(more lines below)` when truncated. **Ignored on `main`** (`970b60858` maps `path` → `file_path` and parses `N\|` prefixes into `result.read`; Deliverable 2 also maps `start_line`/`end_line`/`max_lines` → `offset`/`limit` on `input`). |
| **Background command start & completion** | `Bash` with `run_in_background: true` and `TaskOutput` / notification records. | `exec_command` background sessions and `write_stdin` polling calls. | `step_type = 132` field `148` (`148.4` command, `148.7` summary) when backgrounded; `step_type = 101` field `114` (`114.2.1` title, `114.2.10.3.3` exit code, `114.4.4` output) on completion. **Ignored on `main`** (extracted in `ccafb04c2`). | `runtime.session` `task_stream_linked` / `task_backgrounded` (`tool: "Backgrounded"`) and `payload.kind === "task"` `completed` / `failed` / `cancelled` (`tool: "Finished"`) are **already extracted on `main`**; turn-level interrupts emit `model_failure_terminal_intent` (`reason`), **ignored on `main`** (extracted as `Stopped: <reason>` in `970b60858`). |
| **Durations** | `toolUseResult.durationMs` (ms) or paired record timestamps. | `mcp_tool_call_end` / `CommandExecution` emit Rust `Duration` `{ secs, nanos }` (or ms). **Raw object leaks into `duration` on `main`**. | Step creation/update timestamps in `steps` table (`field 1` metadata timestamps). | Paired `tool_batch.effect.started` and `tool_batch.effect.terminal` timestamps (`ts_ms`). |

---

## Unified normalized `activity` event contract

All four daemon collectors (`agent-runtime/jsonl-event-extract.mjs`, `agent-runtime/codex-activity.mjs`, `agent-runtime/agy-activity.mjs`, and `agent-runtime/muse-activity.mjs`) emit normalized `activity` events into the daemon → broker → server → client pipeline.

### Event envelope

```ts
interface ActivityEvent {
  type: 'activity';
  timestamp: string;            // ISO-8601 timestamp
  tool: string;                 // Canonical tool name ('Read', 'Edit', 'Write', 'Bash', 'Grep', 'Glob', 'Skill', 'TodoWrite', 'mcp__tlda__*', '_text', '_reasoning', '_usage')
  arg: string;                  // Concise single-line label for the collapsed row
  input?: Record<string, any>;  // Normalized tool input parameters (bounded by boundActivityPayload in shared/activity-payload-bounds.mjs)
  id?: string;                  // Tool call ID on start events
  correlationId?: string;       // Joins start and completion records across interleaved calls
  status?: 'running' | 'completed' | 'error' | 'cancelled';
  duration?: number | string | { secs: number; nanos?: number }; // Normalized at render/ingest via formatActivityDuration()
  result?: ActivityResultDigest; // Compact structured outcome (shared/activity-result.mjs)
  prettyResult?: unknown;       // Structured MCP payload for standalone pretty-card tools (view, inbox, screenshot, etc.)
  resultTaskId?: string;        // Task ID returned by mcp__tlda__delegate
  usage?: Record<string, number>;
}
```

### Canonical `input` normalization across harnesses

Before an event leaves the collector, harness-specific parameter names are mapped onto the canonical schema expected by `src/fleet/activity-render.mjs`:

- **`Edit`**: `{ file_path, old_string, new_string }` (mapping Agy's `Path`/`Target`/`Replacement` and Muse's `path`/`find`/`replace`).
- **`Write`**: `{ file_path, content }` (mapping Agy's `Path`/`Content` and Muse's `path`/`content`).
- **`Read`**: `{ file_path, offset, limit }` (mapping Agy's `Path`/`StartLine`/`EndLine`; for Muse, `970b60858` maps `path` → `file_path` and computes `result.read` from `N|` output line prefixes, while Deliverable 2 also maps `start_line`/`end_line`/`max_lines` → `offset`/`limit` on `input` for in-flight fallback).
- **`Bash`**: `{ command, description }` (mapping Agy's `CommandLine`/`toolSummary` and Muse's `command`/`description`).
- **`Grep` / `Glob`**: `{ pattern, path }` (mapping Agy's `Query`/`SearchPath` and Muse's `pattern`/`paths`).
- **`Skill`**: `{ skill }` (mapping Muse's `read_skill.name`).
- **`TodoWrite`**: `{ todos: [{ content, status }] }` (mapping Muse's `todo_snapshot_updated.items`).

### Compact `result` digest (`shared/activity-result.mjs`)

Every non-pretty tool completion attaches a bounded `result` digest built with `activityResult({ error, line, edits, read })` from `shared/activity-result.mjs`:

```ts
interface ActivityResultDigest {
  error?: string;  // First meaningful failure reason or stderr line (<= 300 chars)
  line?: string;   // Concise completion summary, e.g. "exit 0", "Report accepted", "(+4/-1 lines)" (<= 300 chars)
  edits?: Array<{  // Multi-file patch or bashEditDiff hunks (<= 20 files)
    file: string;
    diff: string;  // Unified diff text (<= 16,000 chars per file)
  }>;
  read?: {         // Verified line range returned by the read tool
    file?: string;
    start?: number;
    end?: number;
    total?: number;
  };
}
```

`activityResult()` returns `null` when all four fields are empty (`return Object.keys(out).length ? out : null`), which callers omit via `...(result ? { result } : {})` so routine zero-status completions add zero bytes to the wire.

### Dual-stage idempotent payload bounding (`shared/activity-payload-bounds.mjs`)

Large file writes, multi-file diffs, or verbose tool inputs must never stall the daemon-to-broker WebSocket or bloat `session_events` rows in SQLite:

1. **Daemon send stage (`agent-runtime/activity-send.mjs` via `boundActivityPayload`)**: `activityEventMessage` / `sendActivityEvents` calls `boundActivityPayload` (`shared/activity-payload-bounds.mjs`), which caps any string inside `input`, `result`, or `prettyResult` at `16,000` characters (`DEFAULT_STRING_LIMIT = 16_000`), object nesting depth at `6`, general arrays at `80` items (`result` arrays such as `edits` at `20` items), and object keys at `120`. If the broker still refuses an oversize frame, `sendActivityEvents` retries without `input` (`d05325658`), retaining `{ tool, arg, status, result, correlationId }` so the completion record still reaches the client and transitions the row out of `running`.
2. **Server ingest stage (`server/lib/daemon-activity-ingest.mjs` via `boundActivityMetadata`)**: Runs the same idempotent `boundActivityPayload` / `boundActivityMetadata` bounding before storage (`74d362e93`, `243df8d3a`, `6c8137300`).

### Reasoning event representation (`tool: "_reasoning"`)

When a harness emits plain-text reasoning or a turn-level reasoning summary:

- **Claude**: `message.content[]` blocks with `type === 'thinking'` and non-empty `thinking.trim()`.
- **Agy**: `step_type = 15` protobuf field `20.3` (when non-empty and distinct from `20.1`).
- **Muse**: `reasoning_summary_committed` records with non-empty `event.text`.
- **Codex**: If `response_item.reasoning` ever includes non-empty `summary` text or decrypted `content`, emit `_reasoning`; otherwise Codex's `phase: "commentary"` assistant messages continue to flow as `_text`.

Collectors emit `{ type: 'activity', tool: '_reasoning', arg: text, timestamp }`. Consecutive `_reasoning` fragments within the same turn coalesce cleanly.

### Duration normalization (`formatActivityDuration`)

Durations arrive in three shapes across harnesses and historical database rows:

1. A finite number of milliseconds (e.g. `5812`) or numeric string (`"5812"`, `"5.8s"`).
2. A Rust `Duration` object from Codex (`{ secs: 5, nanos: 812000000 }`).
3. Start/completion timestamp deltas (`completedAtMs - startedAtMs`).

A single helper converts any of these inputs into a human-readable badge string:

- `< 1000ms`: `<N>ms` (or omitted when `< 100ms` on non-slow tools)
- `1s` to `< 60s`: one decimal place under `10s` (`5.8s`), integer seconds from `10s` to `59s` (`42s`)
- `60s` to `< 3600s`: `<M>m<S>s` (`10m5s`, or `10m` when seconds are `0`)
- `>= 3600s`: `<H>h<M>m` (`1h2m`)

Raw `{ secs, nanos }` objects and unformatted millisecond integers must never be interpolated directly into DOM text.

---

## Client presentation and folding rules

`src/fleet/activity-render.mjs` owns DOM construction for activity cards and tool groups.

```mermaid
flowchart LR
  A["Harness Session Store<br/>(Claude / Codex / Agy / Muse)"] --> B["Daemon Collector<br/>(Canonical input + result digest)"]
  B --> C["Daemon Broker & Server<br/>(Idempotent 16KB bounds)"]
  C --> D["Client Group Coalescer<br/>(Join by correlationId)"]
  D --> E["Activity Renderer<br/>(Cards, Diffs, Passive Previews)"]
```

### Per-activity rendering rules

| Activity kind | Collapsed / default presentation | Expanded presentation & controls |
| :--- | :--- | :--- |
| **Reports (`tlda/report`)** | Drawn once as its standalone **Report** card (`47563a7c0`), never inside the tool group. Shows recipient, report kind (`done`, `blocked`, `progress`, `review-verdict`), task reference, and the full Markdown summary (never clipped by an inner scroll box). | Additional structured metadata (commit links, blockers) renders inline as plain links. If the `report` call itself is still running or returns an error, it stays visible inside the activity group (`458a6b570`). |
| **Delegations (`delegate`)** | Drawn once as its standalone **Delegation** card (`47563a7c0`). Shows target agent, task title, and the opening lines of the task brief, folded by default behind **"show full task"** (controlled by user preference). | Clicking **"show full task"** expands the full Markdown brief in place. Pending or errored `delegate` calls remain visible in the activity group. |
| **Shell commands (`Bash`)** | Standalone or grouped command card showing the human description (`description` / `toolSummary`) when present, and a passive code preview of the command up to `foldHeights.bash` (`10` lines default) using `.code-collapsed` (`ce169054c`). | Commands exceeding `foldHeights.bash` show an `"N lines — show all"` bar. If `result.edits` is present (e.g. a Python/sed/perl one-liner or `apply_patch`), the file diffs render directly below the command. Non-zero exit codes or `result.error` badge the row in red with the error line inline. |
| **File edits (`Edit`, `Write`, `apply_patch`)** | Shows the relative file path (`file_path`) and line-delta summary (`+A/-B`). Native `Edit` (`old_string`/`new_string`) and `result.edits` (`[{ file, diff }]`) render unified diff hunks inline (`foldHeights.diff = 0`). `Write` renders a passive preview of the written file up to `foldHeights.write` (`10` lines default). | Multi-file patches (`result.edits`) list each modified file and its diff hunks. Clicking `"N lines — show all"` unfolds long `Write` bodies or folded diffs. |
| **File reads (`Read`)** | Shows `Read <path>` plus the line range (`lines S–E of T`) taken from `result.read` when available, falling back to `input.offset` / `input.limit`. Consecutive reads in the same group coalesce cleanly. | Clicking a shortened row reveals the full path and range details. |
| **Searches (`Grep`, `Glob`, `ToolSearch`)** | Shows `Grep <pattern>` (and target `path` when scoped) or `Glob <pattern>`. Routine Codex `ALL_TOOLS` schema-discovery queries are filtered at the collector (`0a4902bae`) so they do not clutter the group. | Clicking the row reveals the full regex/query and scope path when shortened in the header. |
| **Failures & cancellations** | Any tool with `status: 'error'` or `'cancelled'` badges the row with an error/cancelled state and renders `result.error` (or `result.line`) directly on the row so the failure reason is visible without opening a terminal. Turn-level model failures (`Stopped: <reason>`) render as an inline error notice. | If the error text exceeds the single-line summary, clicking the row expands the full `result.error` string (up to 300 chars). |
| **Background commands & waiting polls** | Starting a background command renders `Backgrounded: <summary>`. Completion renders `Finished: <summary> (exit <code>)` (or `Failed` / `Cancelled` with the first output line). Repeated `write_stdin` / `sleep` polling calls coalesce into a single quiet waiting indicator. | Expanding a failed background task shows its captured output digest (`result.error` / `result.line`). |
| **Assistant narration (`_text`)** | Renders as normal Markdown prose between tool groups (`foldHeights.md = 0`), with no inner `max-height` scroll container. | Long narration blocks remain directly readable in the main chat scroll flow. |
| **Reasoning (`_reasoning`)** | Renders inside the activity flow in a quiet, muted terminal-talk style (dimmer font/border than assistant narration). Single-line summaries (Muse) stay compact on one line; multi-line thinking blocks (Claude, Agy) fold after a short preview (`3` lines) behind `"show all"`. | Clicking `"show all"` expands the full reasoning block in place. |
| **Codex code cells & skills** | `Skill` (`read_skill`) renders as a compact `Skill: <name>` row. `TodoWrite` renders the current checklist snapshot with completed/in-progress/pending markers. | Clicking a skill or todo row toggles any additional detail. |
| **Links vs. chips** | File paths, project names, commit SHAs, task IDs, and URLs inside activity headers and cards render as plain `<a>` links (with an optional subtle tlda icon for internal links). | Standard browser link behavior (click to navigate, cmd-click for new tab) works everywhere without pill-chip chrome. |

### Folding settings and defaults

User-configurable fold thresholds live in the chat display preferences (`foldHeights`):

- `foldHeights.bash`: `10` lines (passive preview via `.code-collapsed`)
- `foldHeights.write`: `10` lines (passive preview via `.code-collapsed`)
- `foldHeights.diff`: `0` (unfolded by default)
- `foldHeights.md`: `0` (unfolded by default; no inner scroll box)
- `foldHeights.toolMarkdown`: `12` lines
- Task brief in delegation card: folded by default behind **"show full task"** (configurable via setting).
- Reasoning (`_reasoning`): folded after `3` lines behind **"show all"** when multi-line.

---

## Implementation gap matrix

### Disposition of held and reverted collector commits

Four collector commits were prepared during initial investigation and held (or reverted) pending this unified design document:

| Commit | Branch / Origin | Scope | Disposition for Deliverable 2 |
| :--- | :--- | :--- | :--- |
| **`807cc69f1`** | `fix/claude-result-digest` | `agent-runtime/jsonl-event-extract.mjs`: Preserves `is_error` on non-pretty tool completions (`status: 'error'`), extracts `result: activityResult({ error, line, edits, read })` from `tool_result` content and top-level `toolUseResult` (`bashEditDiff.files` and `file` read ranges). | **Keep and land.** Matches the unified `activityResult` contract. Add extraction of non-empty `type === 'thinking'` blocks as `tool: '_reasoning'`. |
| **`0a4902bae`** | `fix/codex-completed-activity` | `agent-runtime/codex-activity.mjs`, `agent-runtime/functions-exec-activity.mjs`, `agent-runtime/jsonl-event-extract.mjs` (`matchesCodexCompletion`), `shared/activity-tool-classification.mjs`, `bin/fleet-jsonl-ingester.mjs`: Handles `item_completed` for `CommandExecution` and `FileChange` (in addition to `McpToolCall`), correlates completions across interleaved calls via `matchesCodexCompletion`, extracts unified `apply_patch` / `FileChange` diffs into `result.edits`, reads array `output` blocks, filters `ALL_TOOLS` schema noise, and extracts subagent `FINAL_ANSWER` messages. | **Keep and land.** Matches the unified `activityResult` and correlation contract. Pair with `formatActivityDuration()` in `src/fleet/activity-render.mjs` so `{ secs, nanos }` durations format as `5.8s`, `10m5s`. |
| **`ccafb04c2`** | `fix/agy-activity-outcomes` | `agent-runtime/agy-activity.mjs`: Reads `step.status` (`3`/`5`/`6`/`7`), field `31.2` error text, and field `140.2` result payload (`140.2.1` output text, `140.2.3.5` status string, `140.2.3.10.3.3` exit code) to emit `status` and `result: activityResult({ error, line, read })`; extracts field `148` (`Backgrounded: <summary>`) and `step_type = 101` field `114` (`Finished: <summary> (exit <code>)`). | **Keep and land**, plus two additions from our disk inventory: (1) extract `step_type = 15` field `20.3` as `tool: '_reasoning'` when non-empty; (2) populate `prettyResult` for `isPrettyPrintTool(rawName)` from `field 140.2.1` so `view`/`inbox`/`screenshot` pretty cards render for Agy. |
| **`970b60858`** | Reverted in `3d372ede1` | `agent-runtime/muse-activity.mjs`: Normalizes Muse tool inputs (`bash.description`, `edit_file` `old_string`/`new_string`, `read_file` `path` → `file_path`, `read_skill` → `Skill`, `search.paths` → `path`), joins `tool_batch.effect.terminal` failure reasons with `tool_result_batch_committed` output (`readRangeOf` parsing `/^(\d+)\|/gm` line prefixes) into `result: activityResult(...)`, emits `tool: '_reasoning'` from `reasoning_summary_committed`, and emits `Stopped: <reason>` from `model_failure_terminal_intent`. | **Re-apply and land** alongside the `_reasoning` renderer in `src/fleet/activity-render.mjs` (plus mapping `read_file`'s `start_line`/`end_line`/`max_lines` → `offset`/`limit` on `input` for in-flight fallback). |

### Remaining work items for Deliverable 2

| Layer | File(s) | Required change |
| :--- | :--- | :--- |
| **Claude collector** | `agent-runtime/jsonl-event-extract.mjs` | Land `807cc69f1` (`result: activityResult(...)` + `status: 'error'` on `is_error`) and emit `tool: '_reasoning'` when a `thinking` block has non-empty `block.thinking`. |
| **Codex collector** | `agent-runtime/codex-activity.mjs`, `agent-runtime/functions-exec-activity.mjs`, `agent-runtime/jsonl-event-extract.mjs`, `shared/activity-tool-classification.mjs`, `bin/fleet-jsonl-ingester.mjs` | Land `0a4902bae` (`CommandExecution` / `FileChange` completions, `matchesCodexCompletion`, `result.edits`, array output parsing, `ALL_TOOLS` filter, `FINAL_ANSWER` subagent messages). |
| **Agy collector** | `agent-runtime/agy-activity.mjs` | Land `ccafb04c2` (outcomes, `result` digest, background start/finish) + extract `step_type = 15` field `20.3` as `_reasoning` + populate `prettyResult` from `140.2.1` for pretty-print MCP tools. |
| **Muse collector** | `agent-runtime/muse-activity.mjs` | Re-apply `970b60858` (canonical `input` mapping for `Edit`/`Read`/`Bash`/`Skill`/`Grep`, `result` digest from `tool_batch.effect.terminal` + `tool_result_batch_committed`, `_reasoning` from `reasoning_summary_committed`, and `Stopped: <reason>` on turn failure) and map `start_line`/`end_line`/`max_lines` → `offset`/`limit` on `Read` `input`. |
| **Renderer: `result` digest & diffs** | `src/fleet/activity-render.mjs` | Render `result.error` and `result.line` on completed/failed rows; render `result.edits` (`[{ file, diff }]`) unified diffs on `Bash` (`bashEditDiff`) and Codex `apply_patch` / `FileChange` rows; prefer `result.read` (`start`–`end` of `total`) on `Read` rows. |
| **Renderer: `_reasoning` rows** | `src/fleet/activity-render.mjs`, `src/styles/fleet.css` | Handle `tool === '_reasoning'` as a quiet, dim terminal-talk row, folded behind `"show all"` when multi-line (`> 3` lines) instead of rendering as a generic tool call or full-weight assistant message. |
| **Renderer: duration formatting** | `src/fleet/activity-render.mjs` | Normalize all `duration` values (`number`, numeric string, `{ secs, nanos }`) through `formatActivityDuration()` so every duration badge renders as `420ms`, `5.8s`, `10m5s`, `1h2m`. |
| **Renderer: full detail on shortened rows & links** | `src/fleet/activity-render.mjs`, `src/styles/fleet.css` | Ensure any row whose header `arg` is truncated can be clicked to reveal the full argument/output digest, and render internal/external references as plain `<a>` links rather than button chips. |
