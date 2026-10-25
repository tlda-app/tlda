# Naming errata

Names in this codebase that are wrong, with what they actually mean. Skip asked for this list
on 2026-08-12 after hitting one of them:

> that's just, like, stupid fucking naming. Right? And it's like, should we fix that? We should
> — if we don't fix that, we should at least add it to a list of things that are fucking bad,
> like naming errata.

**The list exists because a rename is often the wrong thing to do right now and the knowledge is
always worth having now.** A rename touching a dozen call sites in a live path is a real change
with real risk; writing down that the name lies costs nothing and stops the next person
inheriting the confusion.

**What belongs here:** a name that misdescribes what the thing does, collapses distinctions the
system makes elsewhere, or understates what it costs to call. **What does not:** a name someone
merely dislikes, or a name that is simply old — see `AGENTS.md` §"Notation is borrowed, and so
is its meaning" for how naming decisions are actually made here.

**Fixing one is always allowed.** Delete its entry in the same commit.

---

## `markAgentNotAlive` — `server/unified-server.mjs:559`

**What it does:** records that an agent stopped being reachable, drops it from the live set,
writes its runtime state as hibernating, and clears its transient presence state — the
"currently editing this file" markers in `server/lib/source-edit-activity.mjs`, and its
ephemeral state. **No content is discarded.** `activeEdits` is a map of who is mid-edit on
which file, read by `activeSourceEditors(project, file)`; the edits themselves are `Edit` /
`Write` tool calls that land on the filesystem and are not in it.

**Three things wrong with the name:**

**It is a negation where the system has words.** Runtime status is `awake`, `hibernating`,
`dead` — see [Identity and labeling](identity-and-labeling.md). "Not alive" names none of them;
it names the absence of the first.

**It is called for three different situations and flattens them.** `dead`, `wedged`, and
`unknown` all route through it (`:605-606`). **Unknown is not a state of the agent — it is a
state of our knowledge of the agent**, and the name cannot distinguish them. The `detail.unknown`
flag carries that distinction instead, which means the caller has to know to look.

**A better name would say which of the three it is.** Splitting the unknown case out is probably
the bigger half of the fix.

**The evidence that it is a bad name and not merely an ugly one:** Skip found it in an agent's
chat message, where that agent was reasoning about the function and had got its behaviour wrong.
**It was not leaking into a user surface — it failed on a reader who had the source open.** A
name only has one job and this is what failing at it looks like.

**And then it did it again, in this file.** The first version of this entry claimed the function
"discards that agent's unsent source edits", because `clearSourceEditsForAgent` reads that way
and nobody opened it. It clears presence markers. **Skip caught it with one sentence — "edits
happen on the file system" — which is the fact that makes the claim impossible.**

**And a third time, on 2026-08-19, in the direction that now matters most.** Skip's ruling that
night was *"DEATH IS A FUCKING FLAG IN THE DATABASE. A FLAG THAT IS ONLY SET EXPLICITLY."* An
audit reading `else if (liveness.state === 'dead' || liveness.state === 'wedged')
markAgentNotAlive(agentId, detail)` reported it as a second inferred-death path — a `wedged`
verdict invented from a 90-second timeout, marking an agent dead.

**It does not mark anything dead.** `markAgentNotAlive` never touches the `dead` column. It
writes runtime-status evidence and calls `recordRuntimeState` with **`detail.status ||
RUNTIME_STATUS.HIBERNATING`**, so the default outcome of the whole function is *hibernating* —
which is the state Skip says a non-running agent should be in.

**The relationship is the reverse of what the name suggests.** `recordRuntimeState` computes
`agent.dead ? RUNTIME_STATUS.DEAD : …` — it **reads** the column to decide what to record.
So the `dead` flag is an *input* to runtime status, never an output of it. Even the two
kill-session callers that pass `status: RUNTIME_STATUS.DEAD` explicitly do not thereby kill
anything: that status only survives because those paths call `markDead` separately, and if they
did not, the column would override the argument.

**So the name costs a specific thing, and it is worse than confusion:** it makes an auditor
looking for inferred death find a false positive, in a file where real ones existed. Two of the
three flattened cases in this entry are `dead` and `wedged`, and neither is a death.

**So the entry documenting a misleading name was itself written from the misleading name.** That
is the whole argument for this file, demonstrated at its own expense: **a name in a call site is
not evidence about behaviour, and the cost of believing one is a false claim in a durable
document.**

---

## The server-sink comment — `src/logger.ts:58`

**Not a name, but the same class of defect and it belongs here:** a comment in a live path that
states the opposite of what the code does, sixty lines above the code that contradicts it.

**What it says:**

> Every `log()` call (regardless of console threshold) is queued and flushed to
> `~/.config/tlda/client.log` via the server.

**What `:122` says, in the function that actually enqueues:**

> Level gates BOTH the server sink AND the console (default threshold: warn). **Previously the
> sink captured every call regardless of level**, so a chatty debug/diagnostic namespace flooded
> `~/.config/tlda/client.log` … Now a namespace must be turned up.

**`:58` describes the behaviour `:122` says was removed.** It was true before that fix and was
not updated by it.

**What is actually true**, from `:162`, `:53` and `:29-31` rather than from either comment:

- `log.metric` calls `enqueue` **directly**, bypassing `shouldLog`, so it always reaches the
  file. Its own docstring says so.
- Every other logger goes through `shouldLog(ns, level)` against a default threshold of `warn`.
  `LEVEL_ORDER` puts `info` at 1 and `warn` at 2, so **`log.debug` and `log.info` both write
  nothing** without a URL parameter.
- So **what reaches `client.log` is decided per call function, not per level and not per
  namespace.** An `info`-level record in that file is a `metric` record.

**The cost, which is why this is worth writing down.** Two agents debugging the chat scroll path
on 2026-08-13 reasoned from `:58`, saw an `info`-level record in the log, and concluded the sink
takes everything at `info` and above. Both inputs were consistent with the comment and the
comment is false. One of them nearly skipped a namespace that does carry evidence; the other
put "the `chat-scroll` diagnostics are invisible in production telemetry" into
[Chat rendering](chat-rendering.md), which was too broad in the other direction. **Anyone
reasoning about what reaches `client.log` from the top of that file gets the wrong answer.**

**The fix is deleting one parenthetical at `:58`** — a comment edit in a live path, no behaviour
change. It has not been made because `logger.ts` was outside the scope of the work that found
this, and per this file's own preamble the knowledge is worth having now either way.

## `amendEventText` in `server/lib/fleet-store.mjs`

**It is not how an amend works, and calling it would produce the behaviour its name promises —
which is the opposite of what the live path does.** It runs `UPDATE events SET text = ?`, mutating
the original row in place. The live amend path is `unified-server.mjs` `type === 'amend'`, which
writes a **new** event carrying `metadata.amends = <original id>` and **never mutates the
original**, because the original is an accountability trail the client folds into a version
stepper.

Reading `amendEventText` to understand amend behaviour sent an agent to the wrong conclusion on
2026-08-13, in a report that reached Skip. Two implementations exist; one is live.

## `FLY_API_TOKEN`

*Historical — Fly-era tooling. The entry stays because the measurement below is
still valid for the remaining Fly boxes (voice, pic, pic-dev) and the trap is
unchanged.*

**It does not set the token `flyctl` uses.** `flyctl` answers from the ambient login and ignores
the variable, so a wrong value, a garbage value and the empty string all authenticate — verified
here on 2026-08-13:

```
FLY_API_TOKEN=fm2_garbage… fly auth whoami   → davidahirshberg@gmail.com
FLY_API_TOKEN=""           fly auth whoami   → davidahirshberg@gmail.com
fly auth whoami --access-token fm2_garbage…  → You must be authenticated to view this.
```

**So a check written as `FLY_API_TOKEN=$candidate fly auth whoami` proves nothing about the
candidate** — it reports whoever is logged in. The discriminating form is
`fly auth whoami --access-token <tok>`, which rejects garbage. An agent establishing whether a
leaked credential was still live nearly reported a false positive from the first form and caught
it by adding garbage controls.

## `~/.config/tlda/<bot>.<env>.log`

**It is not the bot's log. It is the launcher's.** The file holds the stdout and stderr of the
`tlda agent mint` / `tlda agent wake` CLI children the bot manager spawns — `runBotCliCommand`
opens it at `cli/tlda.mjs:2017` and hands it to those children as their `stdio`. **The bot
process's own output goes to its tmux pane and is written to no file at all.**

So the file named after a bot tells you what its *supervisor* tried, never what the *bot* did.
It is also append-only across process lifetimes with no pid marker, so a `tail` silently mixes
output from processes that died days apart.

**This cost most of a night on 2026-08-17 — three separate failures, each of which reported
healthy in every place anyone looked:**

- `chat-lint.testing.log` held 79 wake deferrals and no sign of the real fault. Its pane said
  `[lint-bot] login failed Agent login for "fleet:40af7509" requires daemon route information.`
  **chat-lint had been unable to log in since 2026-08-11 — six days** — while its 30s `tick`
  heartbeat kept writing, its tmux session stayed live, and its supervisor stayed satisfied.
- `todd.stable.log` ends `assigned_name=todd canonical=true`. The **running** process's pane says
  `assigned_name=quiet-todd canonical=false` and `inert:`. Those canonical lines belong to earlier
  processes; nothing in the file says so. todd:stable was reported as healthy on that basis.
- `todd.testing.log` gave no hint that every one of todd's HTTP calls was timing out at 15s. The
  pane did, immediately — and that turned out to be the best lead on a fleet-wide query-scale
  problem Skip was hitting as a 45s `fleet-search` timeout.

**The read that works:**

```sh
tmux capture-pane -p -S -40 -t <session>     # fleet-<bot>, or fleet-bot-<bot>_<env>
```

**Check the pane before concluding anything about a bot**, and treat the `.log` as evidence about
the launcher only. Every liveness signal available — live process, ticking heartbeat, live tmux
session, `ESTABLISHED` socket, satisfied supervisor — was green for all three of the above.

## `activity-health` — `daemon/delivery-policy.mjs`

**It is a heartbeat. It shares nothing with `activity-event` but a prefix.**

`activity-event` carries **activity** — Skip's definition: *"tool calls. status changes (idle
etc)."* Those are his activity cards, they are durable, and a lost one is data loss:
*"mostly ignorable but if its the wrong event not good."*

`activity-health` carries **liveness** — a periodic claim that an agent is still there. Skip:
*"a heartbeat is not activity."* The server assigns it to a single overwritten field
(`metadata.activityHealth`), so every one but the newest per agent is superseded before
anything reads it. On the broker it is a state record (`daemonRoute` in `daemon/delivery-policy.mjs`): the broker keeps only the newest per agent.

**The name cost two corrections in twenty minutes on 2026-08-18**, because *"don't drop
activity"* and *"drop the health beats"* sound contradictory when they are about different
things. A classification built from the names put `activity-health` and `activity-event` in
the same tier three times.

**Read `activity-` as a prefix that means nothing.** The tier is decided by what consumes the
message and whether it keeps it — storage, an index, a query path, or anything that changes
behaviour means durable; a component that repaints means disposable. `jsonl-index` looks like
plumbing and feeds *search*, so it is durable for the same reason.

## `machine_id` on a `resolveRpc` result — `server/unified-server.mjs`

**It holds the whole daemon key, `<machine>:<env>`, not a machine id.**

Every one of its twelve callers passes it straight to `sendDaemonDurable` /
`sendDaemonEphemeral`, which key `daemonConnections` on the joined form — so the value has
always been correct and only the name is wrong. It was already the joined key before
`projectAgentDaemonRoute` stopped splitting `daemon_key` into `machine_id` and `env_name`;
that change made the lie visible rather than causing it.

Not renamed because a rename touches twelve call sites in a live routing path for no
behaviour change. Read it as `daemon_key`.

**Its two siblings are gone.** `daemon_address` and `env_name` were on the same result object
and nothing read either — `grep -rn '\.daemon_address'` returned zero across the tree, with
`.machine_id` returning many as the positive control.

## `sha256` in a source manifest — `server/lib/source-git-store.mjs:241`

**It is a git blob id, which is a SHA-1.** `readManifest` returns
`{path, sha256, size}` and the value comes from `git ls-tree -l`, so it is the
object id git computes as `sha1("blob <length>\0" + bytes)` — the number
`git hash-object` prints. `shared/git-blob-id.mjs` computes the same value and
says so in one line: `createHash('sha1')`.

**The field is load-bearing in three places at once** — server manifests carry
it, the daemon compares files on disk against it, and the replica payload keys
its bytes by it. `acceptRevision` also takes it as `file.sha` to name an
unchanged file without sending its bytes, so the same number appears under two
names in one call.

**The hazard is not the hash choice, it is somebody reconciling the name.** A
reader who takes the field at its word writes `createHash('sha256')` somewhere,
and then every untouched file reads as changed on both sides — which is a
whole-project push, which is how passages get deleted. That is the failure
`shared/git-blob-id.mjs` exists to prevent, and its own comment points here.

**Not renamed because the string is stored in existing manifests and payloads**
rather than only passed between functions. A rename is a data migration; the
entry costs nothing and stops the next person inheriting it.

## `fleetStoreQueue.waitMaxMs` / `waitMeanMs` — `server/lib/fleet-store-client.mjs`

**What the name says:** how long a call waited in the queue in front of the single-threaded
store worker.

**What it measures:** enqueue to settle. `performance.now() - waiter.queuedAt` in
`_recordSettled` (`:190–201`), where `queuedAt` is stamped at enqueue (`:168`) and
`_recordSettled` runs when the call resolves. **It includes the call's own execution time.**
Total latency, not time-behind-someone-else.

**The cost, already paid.** `getAliveAgents waitMaxMs 24,979 ms` was read as *`getAliveAgents`
waited 25 seconds behind a slow query*. It is equally consistent with *`getAliveAgents` itself
took 25 seconds* — a different defect with a different owner. On 2026-08-22 a chief of staff
built a hypothesis on the first reading and staffed against it.

**The property is useful once you know it,** which is why this is an entry and not a rename.
Because the number includes execution, a method's recorded maximum is a **lower bound on the
longest it has ever run** — so a call whose maximum is 15.1 s cannot have held the worker for
25 s. That test is how `searchAll` was excluded as the blocker for the three largest stalls in
the same session.

**Also misleading:** the doc comment above `queueStats()` (`:203–213`) describes `oldestWaitMs`
as *"how long the one at the head has been waiting"* — correct for `oldestWaitMs`, and it reads
as though it governs `waitMaxMs` too. It does not. `oldestWaitMs` and `depth` are live and
correctly named.

**Repaired by renaming to `latencyMaxMs`/`latencyMeanMs`**, not by changing the measurement.

## `fleetStoreQueue.maxDepth` — `server/lib/fleet-store-client.mjs:186`

`if (this._pending.size > q.maxDepth) q.maxDepth = this._pending.size` runs inside
`_recordQueued`, so depth is **sampled only when a call is enqueued**, never on settle.
`_pending` holds calls waiting *or running*.

Two consequences. It is a lifetime high-water mark that **never resets** — like `waitMaxMs`,
so it cannot fall to evidence a fix, and after a restart it sits at the worst moment since boot
forever. And it is blind between enqueues: if the worker blocks while nothing new arrives, the
depth during that block is never sampled.

**It is sound as an upper bound**, which is the one thing it is good for — every enqueue
samples, so no moment's depth exceeded the lifetime maximum.

## `resource-cleanup.mjs` — a footprint cap, not a reclaimer

**What the name says:** something that reclaims disk.

**What it does:** caps one consumer's footprint. `:206` is the entire eviction decision —

```js
for (const entry of measured.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
  if (retainedBytes <= budgetBytes) break
```

`budgetBytes` is `DEFAULT_WORKTREE_NODE_MODULES_BUDGET_BYTES = 50 * 1024 ** 3` (`:11`);
`retainedBytes` is the summed size of `node_modules` under `/Users/you/worktrees` only.
**`df` is never called. Free space appears nowhere in the module.** So the loop breaks on its
first iteration whenever worktree `node_modules` total is under 50 GiB, correctly, at any
free-space value including zero. A full volume is not a state it can perceive.

**The cost, 2026-08-22.** The volume reached zero with the fleet unable to run any command.
Several agents and a chief spent hours on *"why is the reclaimer not reclaiming"* before anyone
read the module. It was never a disk-pressure reclaimer; nobody had checked.

## `createPlaywrightPoolCleanup` — reaps processes, never their profiles

Reaps idle browser **processes** on `emptyIdleMs`/`unhealthyIdleMs`. It never deletes a user-data
directory, so `ms-playwright/daemon/ud-*` profiles accumulate permanently. Measured 2026-08-22:
19 stale profiles, oldest from June, **2.65 GiB**, with no browser process running.

Same shape as the entry above — a cleanup that cleans something other than what its name
implies — and in a place no pref-key or disk-usage search surfaces.

## `projectForCwd` — `shared/project-for-cwd.mjs:33`

**What the name says:** look up which project a directory belongs to. A map read.

**What it does:** up to **97 synchronous `git` process spawns**, blocking the caller's event
loop for the whole time. `gitRootFor` is `execFileSync('git', …)` with no memoisation, and it is
called from inside an `Array.filter` callback — once per entry in
`source-bindings.<env>.json`, which had **96** entries on testing when this was measured. Measured on
the mini 2026-08-22: a single spawn costs **0.33–2.68s of wall time for ~0.01s of CPU**, so the
call ran for **minutes**. That is what "agents cannot log in to the server" was: `login()` calls
it through `loginRouteFields()`, and `chat()` reaches it through `getAgentDoc()` whenever the
macro cache is cold.

`ea126fe91`'s successor memoises the lookup **per invocation**, so the 96 spawns become one. The
name still understates the cost — it is two `git` spawns, not a map read, and it is synchronous.

**And the deeper defect the memo hides, which is the reason this entry exists rather than just a
commit message.** The function reads each binding's value as a path — `resolve(String(dir))` at
`:41`. **Not one of them is a path.** They are objects:

Measured with `node`, which is the only instrument that answers this — Python's `str()` on a
dict gives a per-object repr and reports the values as all-distinct, which is the opposite
conclusion:

```
entries: 95            (the file changes as projects link and unlink; it was 96 an hour earlier)
value keys:            ['bindingId', 'project', 'sourceDir']
values that are plain strings:  0
distinct String(value): 1  ->  ["[object Object]"]
```

**Every entry, whatever the count that day, stringifies to the same `[object Object]`.** So the
containment test at `:51` can never match, and `gitRootFor` is handed the same nonexistent
directory once per entry. **`projectForCwd` cannot return anything but `null` on this machine,
and has not.** The file's shape and its only consumer
disagree; the memo makes that fast rather than correct.

**Fixing it is a behaviour change, not a cleanup.** Reading `sourceDir` turns project attribution
on login from always-`null` into actually-computed, which changes what agents report about where
they are — visibility, and Skip's call. Held on 2026-08-22 for that reason, not because it is
hard. Delete this paragraph in the commit that fixes it.

---

## `parseDurationMs` — two of them, and they disagree

**`shared/inbox-attention.mjs` and `src/App.tsx:647` both parse "the unit-bearing duration",
and they are not the same grammar.** The name is the same, the notation is nominally the same,
and the answers differ on two thirds of the inputs anyone would try.

Measured 2026-08-22 by running both — the frontend function lifted from its own source with
only the type annotation stripped, the server one through `parseBatchWindowMs`:

| input | `src/App.tsx` | `shared/inbox-attention.mjs` |
|---|---|---|
| `5` | **5** (means 5ms) | **null** (error) |
| `1.5h` | **undefined** | 5400000 |
| `5d` | 432000000 | **null** |
| `2w` | 1209600000 | **null** |
| `15 seconds` | **undefined** | 15000 |
| `0s` | **0** | **null** |
| `5s`, `500ms`, `2m` | agree | agree |

**The first row is the one that matters, because it violates a rule this project states
explicitly.** `AGENTS.md` §"Notation is borrowed, and so is its meaning" gives `batch(15s)` as
borrowed from CSS durations, and rules: *"The unit is part of the value. A bare `15` is an
error, not a default."* The server enforces that. **The frontend silently reads a bare number as
milliseconds** — the exact "default in some unit you have to guess" the rule exists to forbid.

The rest is ordinary drift in both directions: the frontend has `d` and `w` and no decimals or
long unit names; the server has decimals and long names and no `d` or `w`.

**Not fixed, and the reason is worth stating:** unifying them changes what the frontend accepts,
which is a behaviour change on inputs users may already be typing — a bare `5` currently *works*
there and would start erroring. That is a product call, not a cleanup, and it is the shape
`AGENTS.md` §"The three things he found in four days of our work" names as a product decision
taken as a maintenance chore.

**If you are about to add a third:** don't. Import one of these two, and if neither will do,
fix the one that is closest rather than growing the set. Delete this entry in the commit that
unifies them.

---

## `\includegraphics{fig.svg}` — the one include form an SVG figure does not accept

**An SVG figure is included as `fig.pdf`, or extensionless where the extension list allows
it. Writing `fig.svg` — the name of the file that actually exists — is the form that fails.**

The build compiles to DVI, and DVI-mode `latex` can read only an EPS bounding box, so every
format needs a `\DeclareGraphicsRule` mapping it to the `.bb` sidecar. `PRETEX` in
`server/lib/build-runner.mjs` declares one for `.pdf`, `.png`, `.jpg` and `.jpeg`. **There is
no rule for `.svg`**, so the include fails with `Cannot determine size of graphic … (no
BoundingBox)`.

The SVG path works by a redirection that hides this: `generateStubPdfs` writes `fig.pdf` and
`fig.bb` next to `fig.svg`, the document includes the *stub PDF's* name, and
`patch-svg-images.mjs` then swaps the real `fig.svg` back in — the `Using SVG fallback` line
in the build log. So the author writes the name of a file they never created, and the name of
the file they did create is the one that errors.

Measured 2026-08-22 on a throwaway project, same source, three include forms:

| include | result |
|---|---|
| `figures/vector` | `File not found` — `.pdf` is not in the extension search list |
| `figures/vector.svg` | `Cannot determine size of graphic` |
| `figures/vector.pdf` | builds, and renders the real SVG |

**This is pre-existing and not a regression** — it fails identically before and after the
raster-figure work of `a23a8bb9b`, which added the three raster rules and deliberately left
`.svg` alone.

**Fixing it is one line** — `\DeclareGraphicsRule{.svg}{eps}{.bb}{}` in `PRETEX` — because
the sidecar `generateStubPdfs` already writes is exactly what that rule would read. It was
not done because it changes an existing, working path and nothing in front of us needed it.
Delete this entry in the commit that adds the rule.


## `{{att:N}}` — a file shared between agents arrives as the placeholder

**Measured 2026-08-23 06:22, message id `3232097`.** An agent sent a readable
absolute path in a chat message. The stored event text is the literal marker
`{{att:0}}`, and the recipient — another agent — saw exactly that: not a chip and
not the path. A second agent-side reader (`search`) shows the same raw token.

**The placeholder itself is correct by design.** `shared/message-processing.mjs`
detects a path, uploads the bytes, and substitutes the marker; the real path and
the attachment live in the event metadata. The browser expands it in
`src/fleet/chat-render.mjs`, and **falls back to a paperclip chip when the
attachment cannot be resolved** — so a human never sees the marker.

**The agent side resolves it in `resolveInboxMessage`
(`mcp-server/fleet-tools.mjs`), and its last line is `return token`.** So where
the browser degrades to a chip, the MCP degrades to the raw internal marker. An
agent receiving a shared file gets a string that looks like a templating bug.

**What is NOT established, and it decides the fix:** whether the attachment
metadata was absent, unmaterialized for that reader, or present-but-unresolvable.
All three land in the same `return token` branch and are indistinguishable from
outside. Establish which before changing the fallback.

**Seen at least twice the same night** — the message above, and hours earlier a
build report in which a LaTeX *file not found* error named the marker instead of
a filename, because the substitution had replaced a path inside quoted tool
output. That is the cost: the report read as the compiler complaining about the
marker itself.

**Do not "fix" this by making the sender stop substituting.** The placeholder is
what keeps the path and the uploaded artifact associated. The gap is the
agent-side fallback, and possibly the materialization behind it.

## `part` — it is a document

**A "part" is a document.** Specifically: the markdown the app copies for itself
when someone opens a file from chat, so it can render that file as a column on
the canvas. Nothing about it is a fragment of anything.

Skip, 2026-08-23, on being told the word for the first time after an hour of
being handed it: *"instead of saying doc, like we say, you just like decided to
give it a different name to be confusing."* He had asked, plainly, **"what the
fuck are parts"** — he designed this app and did not recognise the noun, which
is the whole finding.

**The app already had the word.** `documentRoots`, the `documents` array from
`GET /:name/files`, the document on the canvas. `parts` is a second noun for the
same object, with its own manifest (`.tlda/parts.json`), its own lister
(`listProjectPartColumns`), its own route family (`/:name/parts`), and its own
root resolver (`projectPartsRoot`).

**The cost was not aesthetic, and it is why this entry is worth its length.**
Every one of a person's open documents was being destroyed on every build for an
unknown length of time — see the commit that moved `projectPartsRoot` out of
`sourceDir`. That defect was legible as *"parts are cleared when the source
directory is replaced,"* which reads like internal bookkeeping and provoked
nobody. Said in the app's own vocabulary it is *"opening a document deletes it
at the next build,"* which nobody would have left alone. **The second noun is
what made a catastrophe read as a detail.**

**Not renamed here, deliberately.** A rename crosses `projectPartsRoot`, the
parts routes, the manifest key, the materializer and the column lister, and it
is a live path. This entry exists so the next reader knows the two words name one
thing; renaming is a product decision and is Skip's.

**Related, same shape:** the manifest at `.tlda/parts.json` is *the record* of
which documents exist for a project, not a cache — nothing rebuilds it. Reading
it as a cache is what made deleting it look survivable.

## `checkpointProjectPartWritebackOffloop` — writes a part DOWN, never reads a source UP

`writeback` names the direction of a sync, so the name reads as *the part is
written back to the file it came from*, or at least as *something keeps the two
in step*. It does neither. It takes content it is handed and installs it at
`filePath` under a lock, with crash-debris recovery and a `lastCleanSync`
baseline for conflict detection — `content` → part file, and nothing else. It has
no notion of a source file, so `writeback.status` in the manifest says how the
part's own bytes landed on disk and says nothing about whether they still match
anything.

**What that cost.** It is the reason a frozen part looked like it might refresh
itself. Nothing does: a part's bytes are written only by
`realizeProjectMarkdownArtifact` and `writeProjectMarkdownArtifact`, both from a
request body. The name was load-bearing in the wrong direction while a person
read a copy of his own document for half a morning.

**Not renamed:** it is a live path with call sites in the materializer, the
task-doc materializer and `POST /:name/task-doc/refresh`. `lastCleanSync` carries
the same misleading word.

## `project-git-remote` — the daemon operation channel, most of which is not about remotes

The daemon operation named `project-git-remote` dispatches `list`, `add`,
`delete`, `pull`, `push` and `checkout`, which are remote operations, and also
`read-file` and `repo-path`, which are not. Those two are questions only the
machine holding the checkout can answer — *what does this revision say* and *is
this path in the repository, and tracked* — and this is the route that reaches
that machine.

**The name matters because it hides the route.** Somebody needing to ask a
machine-local git question searches for a way to reach the daemon, does not think
to look inside a "remote" dispatcher, and builds a second path to the same
answer — or worse, answers it server-side from a path string, which cannot work:
the server strips `sourceDir` from every shared project on purpose, so it does
not know where anyone's tree lives.

**Not renamed:** the operation name crosses the server's `sendProjectSourceDaemon`
callers, the daemon dispatcher, and the ephemeral message type on the wire between
them, so a rename is a live-path change on both sides of a socket. This entry
exists so the next person looking for that route finds it.

## `reportArtifactSourceKind` / `reportArtifactNameCandidate` — the shared markdown gate, named for one of its two callers

**A report is a markdown file.** Skip, 2026-08-23: *"NO I AM SAYING THAT A
FUCKING REPORT IS LITERALLY A MARKDOWN FILE"*. These two helpers in
`src/shapes/FleetPillShape.tsx` are the test for *is this markdown*, and the
`reportArtifact` prefix says they belong to one branch when both use them.

**`createMarkdownDocviewShapeFromPill` — the docview branch — calls
`reportArtifactNameCandidate` and then runs the same regex
`/\.(?:md|markdown)(?:$|[?#\s])/i` against it that `reportArtifactSourceKind`
runs.** Same helper, same pattern, same arguments: `url`/`path` and
`fileUrl`/`filePath` are computed by six identical lines at the top of each
function, and `title` differs only in its fallback literal. The coupling is
real, it is load-bearing, and the name denies it.

**What that hides is a whole dead branch.** Both functions are gated
identically at their call sites in `dropPillOnTarget` — `pillType === 'file'
|| pillType === 'doc'` — and the docview one runs first.
`createMarkdownDocviewShapeFromPill` returns `false` at exactly one place,
`if (!isMarkdownChip) return false`; every other exit returns `true`. So the
report branch runs **only** when `isMarkdownChip` is false, and
`sourceKind === 'markdown'` implies `isMarkdownChip` is true. **The markdown
half of `createReportArtifactShapeFromPill` is unreachable**, and has been
since `31e3ecbd9` on 2026-08-09 took the markdown case. Each function has
exactly one caller and both are in `dropPillOnTarget`, so there is no other way
in. Only the `'rendered'` half — html and svg — is live, and that half is a
genuine second capability rather than a duplicate.

**The cost, measured.** `b8ed1ec24` (2026-08-13) fixed a coordinate bug on the
report branch: it projected the drop point with the main camera while
`placeFleetShapeAtScreenPoint` un-projected it through the HUD viewport, so the
shape landed off by the overlay transform. **The docview branch had the
identical bug eleven lines away and did not get the fix for ten days** — `git
log -S` shows it was never modified after the day it landed. Nobody saw the two
were the same case, because the code says they are not.

**Two more of the same shape, from the same reading.** The branches fetch
through two different endpoints for one job — `reportArtifactUrl` gives
`/api/file`, the docview branch builds `/api/read-file` — and a `grep` over
`server/` finds a route for the first and none for the second. *That is not a
claim that it 404s*: `/api/file` also answers 404 to a live probe despite
having a route at `server/routes/fleet.mjs`, so a probe cannot tell *path
refused* from *no route*. Unsettled, deliberately. And a file/doc pill dropped
on blank canvas has **four** outcomes across **three** shape types, one of
which renders a provably non-markdown file as a markdown column with no
docview.

**Not renamed, and the branches are not merged, because that is a product
decision and not a cleanup.** The real fork is disposable-versus-adopted — the
report branch makes a throwaway page URL, the docview branch adopts the file as
a document root and opens it live — and **the filename does not determine
which one a person wants.** Collapsing them picks one, which is Skip's call.
Delete this entry in the commit that settles it.

## `thread(task_id:)` — returns the owning agent's stream, not the task's history

**What the MCP schema says:** *"task_id reads one task's history."*

**What it does:** returns the conversation stream of the agent who owns that task. The task id
selects a subject; it does not scope the result to that task.

**How to see it in one call pair.** Two different tasks owned by the same agent return
**byte-identical** output:

```
thread(task_id: "fleet:a5d4-ms80jobb")   # owner: nobody
thread(task_id: "fleet:8652-msb429rs")   # owner: nobody, a different task
```

Both came back as the same ten `[DELEGATE]` events addressed to `nobody`, for ten *different*
tasks with ten different titles. Measured 2026-09-12. Two tasks with different owners behave
the same way in the other direction — each returns its own owner's messages, including that
agent's `[activity]` and login rows, which no task history contains.

**Why it matters more than an inaccurate docstring.** This is an instrument people audit with,
and its failure mode is the one `docs/the-instrument-or-the-code.md` is about: it **answers**.
A caller asking "what happened on this task" gets a plausible, populated, correctly-formatted
result that is about something else, and nothing in the output says so. Reading a parked row's
history to decide whether it may be closed is exactly the use it cannot serve — which is how it
was found, during the 2026-09-12 task-board cleanup, while checking whether ~40 rows parked on
the `nobody` bot were debris. They were not; they carried explicit preservation instructions.
Had the identical-output pair not been noticed, the same non-answer would have been read as
forty tasks' histories.

**Not fixed here** because the fix is a real query change in the search path, and
`AGENTS.md` §"A search path translates the query and runs it" governs what that path is allowed
to do — a post-filter over the owner's stream would be wrong in the same way the `A <> B` pair
test was. Use `search(query: "id:<event-id>")` or `thread(agent:)` with a bounded window and
read for the task, and treat any `task_id` result as the owner's traffic until this entry is
deleted.

## `server/persist/fleet.db` — an empty file at the path everyone tries first

The fleet store on the deployed box is **`/app/server/persist/tlda-config/fleet.db`**. The path
one level up, `/app/server/persist/fleet.db`, also exists — **0 bytes, dated 2026-08-11** — and
is the first place anyone looks.

**Why it is worse than a misleading name.** It does not error. `ls` finds it, and a SQLite
handle opens it happily, because an empty file is a valid empty database: queries return no
rows rather than failing. So the instrument **answers**, which is the shape
`docs/the-instrument-or-the-code.md` is about. Someone checking corpus size, row counts, or
whether a table exists gets 0 and a clean exit, and nothing says they read the wrong file.

Found 2026-09-12 while locating the real store to copy it for measurement — the size check
returned `0` where 13.09 GB was expected, which is only obviously wrong because the expected
figure was known. Asking that file "how many events are there" would have answered "none".

**Also on that box:** there is no `sqlite3` CLI in the image, so anything of this kind goes
through `node` with `NODE_PATH=/app/node_modules` — `require('better-sqlite3')` resolves upward
from the script's own directory, so a script in `/tmp` fails with `MODULE_NOT_FOUND`.

**Not fixed here** because deleting a file on the live volume is not a code change and wants its
owner. If it is removed, delete this entry with it.

---

## `hibernating` — the roster's runtime status word

**What it reads as:** this agent is asleep. There is no process. It needs waking.

**What it means:** the server has had no liveness evidence about this agent lately. That is
all. It is the **default branch** of the runtime projection — `_countsAsAwake` in
`server/lib/fleet-store.mjs` tests dead, then human browser presence, then the reserved-shell
flag, then membership of the live-evidence set, and the projection's own comment ends
*"Anything else is hibernating."*

**So it is the absence of evidence, presented as a state of the agent.** That is the same
disease as the `markAgentNotAlive` entry at the top of this file — *"unknown is not a state of
the agent, it is a state of our knowledge of the agent"* — arriving one layer up, on the word
people actually read.

**Where the evidence comes from, and why it dries up on a healthy agent.** `awake` requires a
recent `markAgentAlive`, whose callers in `server/unified-server.mjs` are the `agent-status`
handler (a daemon pane reading of `thinking` / `compacting` / `idle`) and the `activity-event`
handler (activity extracted from the harness stream). Both are driven by the agent **doing
things**. An agent that finishes its turn and sits at its prompt stops generating either, its
evidence ages out, and it reads `hibernating` while its process, its harness and its MCP are
all running.

**`hibernating` therefore means idle, or unreachable, or genuinely not running, and it cannot
tell you which.**

**The cost, measured 2026-09-12: seven hours.** A chief sent two substantive briefs to an agent
whose roster row said `hibernating`, and read that as asleep. The agent's codex harness
(15h44m elapsed), its MCP process, and an `ESTABLISHED` socket to the server were alive the
whole time; its pane was sitting at the idle prompt with its last completed turn on screen. It
had simply stopped producing activity at 06:52:48. Every message reached the notification path,
found no MCP socket, and resolved:

```
no-channel  reason=no-open-mcp-socket
no-channel -> wake (no-op: process already alive)
```

eight times, between 08:45 and 14:16. **The remedy was aimed at the wrong layer** — the fault
was the channel and the only action wired to that symptom asks about the process — but the
seven hours were spent because of the word, not the mapping. The chief's own summary: *"I read
that word as 'asleep, needs waking' and acted on it for seven hours."*

**The distinction exists everywhere except in this word.** The daemon already separates the two
cases and says so: `rpcWake` returns `alreadyAlive`, and `rpcNotificationSymptom` logs
`(no-op: process already alive)` against `(started a process)`. Measured over the whole testing
daemon log, those two outcomes run **20,864 no-op against 509 started** — so for the
overwhelming majority of agents the roster calls `hibernating`, a process is right there.

**A better name says which one it is**, and the information to do it already exists on the
daemon side. Splitting *no process* from *process, no channel* is the fix; the roster collapsing
them is what this entry is about.

**Not renamed here.** `hibernating` is a user-visible status word, a filter token in the agent-set
grammar (`awake & !goose`), a reserved label that names cannot take, and a `RUNTIME_STATUS`
value — so a rename is a product decision about what people see and type, not a cleanup. See
`AGENTS.md` §"A subsystem is Skip's decision, the same as a default". What is safe to fix
without deciding that is the **mapping** — whether `no-channel` on a live process should
escalate past `ensure-process` — which is already recorded as open point 7 in
[Notifications and liveness](notifications-and-liveness.md) §"What is not settled".

---

## `seen` — the roster's last-seen column

**What it reads as:** when we last saw this agent alive.

**What it means:** when the agent last called **`GET /api/my-task`**. That is the only live
writer of an agent's `last_seen`. `updateHeartbeat` has three callers — the server's own owner
row, that endpoint, and the `agent-activity` dispatcher case at
`server/unified-server.mjs:9997` — and **nothing sends `agent-activity`.** Checked with a
positive control on the same query: `activity-event`, the message that *is* sent, returns
senders in `bin/fleet-daemon.mjs` and `daemon/delivery-policy.mjs`; `agent-activity` returns
its own handler, a comment saying nobody sends it, and a TypeScript type.

**So `seen` is the age of one poll, and it is blind to everything else an agent does.** An
agent an hour deep in `Bash` is byte-identical to one that wedged an hour ago. **Nothing in the
column distinguishes working from stalled, and the stalled case is what people read it for.**
`daemon/heartbeat-is-not-activity.test.mjs` already pins the underlying rule; the name is what
survived it.

**The cost, 2026-09-12.** A chief read `build-process-owner-opus` as `awake · seen 70m · idle`
and nearly went to unstick them. That agent's pane at that moment:

```
✻ Crunched for 31s · 3 shells still running
```

They had been working continuously, and were mid-release. In the chief's words: *"I have been
reading that column all night as though it meant something."*

**The field that does answer is `activity`, and it is correct.** It is a pane classification —
`THINKING_SPINNER_RE` plus `esc to interrupt` over the last 40 lines — and the positive control
is cheap to repeat: capture your own pane mid-tool-call and classify it. Done that day, it
returned `thinking` on both markers. The same agent read `activity: thinking` at `seen 2164s`
**while the chief was misreading `seen`** — the pair was already telling the truth.

**So the rule is: triage on `activity`, never on `seen`.** `seen 70m` alone says nothing about
liveness; `seen 70m · thinking` says *working, and has not called a fleet tool in 70 minutes*,
which is an ordinary state for an agent doing local work.

**One caveat that is a separate defect, not a reason to distrust `activity`:** it is `unknown`
for **489 of 500** roster rows, and only 11 rows carry an `activity_at` at all, against 90 live
`fleet-*` tmux sessions on that box. The classifier is not the problem — coverage is, and the
sessions turned out to be mostly idle harnesses rather than invisible workers. Being placed
separately as a daemon status-scan question (`createAgentStatus`, `listProcessBindings`): **an
agent absent from that ledger has a live pane nobody ever reads.**

**Not renamed.** `last_seen` is a stored column, an API field, and a rendered roster heading,
so the rename is three surfaces and a migration. **The cheaper repair is to stop reading it as
liveness**, which is what this entry is for — and, if anyone touches that column, to make the
roster render `activity` where `seen` currently sits.
