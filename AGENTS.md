# tlda contributor guidance

## Repository and seat boundary

Changes to this repository, including app, classroom and publisher code, belong
to the app owner. A class or content agent requests the repair and continues its
content work; the app team owns implementation and systems verification. Do not
assign those systems changes back to the content requester.

## App lane routing

The project daemon configuration's `agentConfigDir` selects the generated startup
configuration. Check its harness directory and `.guidance-manifest.json` for the
loaded skill catalog; do not infer it from a retired project-to-lane map.

Key repository documentation:

- App deployments: `docs/live-deploy.md`.
- Architecture and synchronization: `docs/current-main-architecture.md` and `docs/the-sync-model.md`, checked against current code.

Read the relevant route before acting. A missing interactive login does not
establish missing access; use the credential authorized for the actual remote.

## ONE VERSION. ONE LOCATION.

**NOTHING RUNS FROM A NON-CANONICAL LOCATION. NOTHING RUNS FROM A NON-MAIN
BRANCH. EVER.**

**BRANCHES ARE FOR WORK. MERGE YOUR SHIT AND DELETE IT.**

**NEVER SAVE A COPY. CHANGE THE FILE.** Not `.bak`, not `.orig`, not `-v2`, not
a second checkout, not a worktree you keep. Git already holds every previous
version, so a copy buys nothing and costs the one thing that matters: nobody can
tell which one is real.

**Where to edit a book item.** Each active book item is its own tlda project
with its own worktree and branch (`_projects/<project>` on `tlda/<project>`).
Edit the item in that worktree while it is active. Completing an item
(`PATCH /api/projects/:name/archive` with `{ archived: true, completeBook: true }`)
merges its branch into the book's `main`, unbinds it, and removes its worktree
and branch while keeping its built page readable in the book; clicking **Edit**
(`POST /api/projects/:name/edit`) recreates `_projects/<project>` on
`tlda/<project>` and relinks it.

Find an active item's worktree by reading the project's binding in
`$HOME/.config/tlda/source-bindings.<env>.json`:

```sh
python3 -c "
import json
d=json.load(open('$HOME/.config/tlda/source-bindings.<env>.json'))
print(d['PROJECT']['sourceDir'])"
```

For example, `chapters/chapter-example.qmd` is edited in
`<book-repo>/_projects/chapter-example` on branch `tlda/chapter-example`.
Editing that same file in `<book-repo>` directly leaves the active project
unaware of the change: no build fires, and the author working in the app keeps
reading the old page.

**IF YOU NEED TO RUN FROM SOMEWHERE ELSE, SOMETHING IS WRONG WITH YOUR DESIGN —
FIX THE DESIGN.** A workaround that makes running from the wrong place tolerable
is not a fix; it hides the defect and lets it spread.

This is not tidiness. When nobody can say which copy is which, **no check proves
anything** — every check passes against the wrong copy and the failure stays
silent.

## Before you ask for a thing, check whether it already exists and is broken

**Existing-and-broken and missing are different problems.** A half-working
feature is invisible: nobody sees it work, so everybody concludes it does not
exist and asks for it to be built. The request is then for the wrong thing.

So, before reporting a gap, proposing a feature, or putting a row on a board:
**search for the capability and find out whether it is implemented.** If it is,
the work is repairing it, and say so in those words.

There is a third state besides missing and broken: **existing, and it works
part of the time.** A path known to fail intermittently is not established by
one good interval. Name it as intermittent when you report it; do not promote a
single success into "it works," and do not route around it as though it were
missing.

**A remembered fact is not a measurement.** Re-check before citing one, and treat
a comment, note, or memory that asserts a mechanism as a lead rather than
evidence.

---

tlda is a collaborative document-reading and annotation system. It renders
versioned LaTeX, Markdown, Quarto, HTML, and PDF documents on a tldraw canvas,
keeps annotations anchored to source where the format permits, and gives people
and agents shared project, chat, search, history, and source-editing surfaces.

## Work on the requested behavior

- Make the smallest change that satisfies the current request.
- Preserve unrelated work in a dirty checkout.
- Do not introduce new defaults, routing, onboarding, layout, synchronization,
  visibility, or authority behavior as a side effect.
- Read the complete current path before editing it. A surprising function means
  more of the path remains to be understood.
- Comments and historical tests describe earlier implementations; they are not
  product authority.
- Prefer deleting an unnecessary path to adding validation, reconciliation,
  retries, caches, or compatibility around it.
- Do not preserve deprecated aliases or compatibility shims unless a current
  requirement needs them.
- Do not push, publish, deploy, rewrite history, or send external messages
  without explicit authorization.

A subsystem is a product decision. If a fix develops its own registry, journal,
control plane, materializer, projection, lifecycle, or authority model, stop and
surface that design before building it. A symptom authorizes fixing the symptom,
not constructing an adjacent architecture.

## Resolve unspecified behavior before implementing

List the points the request does not settle. Check the requester's existing
specification before asking again. If a point is genuinely unsettled and changes
the product decision, ask; do not silently choose a default.

After implementing, compare the result with the request itself, not only with
the plan used to implement it. Check what else the change affected.

Small additive requests from human collaborators are ordinarily safe when they
are reversible and do not alter defaults or shared behavior. Defaults,
onboarding, layout, routing, synchronization, visibility, and authority remain
product decisions.

## Preserve user work

Comments are metadata, not spare storage for deleted prose. Do not edit or remove
them unless the task explicitly includes comments.

Do not replace, revert, stage, or commit unrelated work in a shared checkout.
Inspect status before editing and again before any commit. Stage exact paths.

A feature removal includes its controls and configuration. A deleted
implementation with a settings control left behind creates an inert control.
Use [Settings controls](docs/settings-controls.md) to check preference keys,
conditional consumers, CSS-variable consumers, and runtime gating.

## Investigate regressions from history

When behavior that used to work disappears, treat it as a regression until the
record shows otherwise.

Use these checks in order:

1. `git log -S` on a symbol in the failing path;
2. check whether a repair exists on an unmerged branch;
3. when some cases work, locate the boundary between working and failing cases.

A current comment, note, line number, or commit subject can be stale. Before
using it as a causal explanation, find the commit that last changed the
mechanism and inspect the current call site. A commit touching a failure may be
the repair rather than the cause.

Git authorship does not establish who designed or approved a change. Establish
product direction from the actual request and its surrounding context.

## Verify the relevant surface

The user-visible surface is authoritative for user-visible behavior. Builds,
tests, logs, database rows, and source inspection are diagnostics.

- Verify a CLI change with the real command.
- Verify a document change in the relevant rendered document.
- Verify a UI change in the real application environment on a document that is
  not actively in use.
- Use `tlda-dev pw` only when browser interaction is the behavior under test.
- When supported automation cannot exercise the behavior, state the exact
  missing proof.

A check must be able to fail for the defect it claims to detect. Run a
counterfactual or positive control whenever a green result could also mean the
instrument did not measure the target.

For a path known to fail intermittently, a single passing check proves
nothing: a check run during a good interval passes honestly and still does not
establish the path. Say what the known intermittent fault is, and either
measure a rate over an interval or state that you did not. The user's report of
what they see is the fact to explain; a point measurement that disagrees is the
thing that needs explaining, not a refutation of their report.

- Bad: measure the surface once, find it working, and report it as the normal
  state. Good: name the intermittent fault, report the rate you measured (or
  that you did not measure one), and treat the user's report as the fact.

For shell pipelines, preserve the exit status of the command being tested.
Silence is not proof of zero matches when the command itself may have failed.

Before claiming completion, re-run the relevant checks against the final diff
and inspect the surface that proves the requested behavior.

Never work inside a project someone is actively using. The reason is state: an
agent working in a live project can corrupt its tldraw store or the files on
disk. That is the only reason for the rule — it is not about which projects
exist, who owns them, or what they are called.

Test on a copy of an actively used project rather than on an empty one. This
matters most when the work came out of that project: a fix for a bug encountered
there, or a feature prompted by something that happened while working in it.
Classroom features are tested against the course's own content; a feature
touching churn, versions, or history is tested against real churn in the real
history of a real project.

Stop making fixtures. An app feature is implemented and tested as an app
feature: in the real app, serving a copy of a real project's content through
the app's own pipeline. Do not hand-assemble a page, copy HTML out of a build,
or stand up a substitute surface to judge work on — a fixture exercises a path
no user is on, so every verdict reached on it measures the fixture. If the app
cannot serve the surface a feature needs, that gap is the work — do not route
around it.

## Failure messages

A failure message reports what the system already knows. At the moment something
fails, the process holds the relevant state; the message should carry that state
rather than direct the reader elsewhere. The reader who needs the message is by
definition the one who does not know where to look.

Put the evidence inline, and say what produced it and when it was observed, since
an observation can go stale between the failure and the reading. Where looking
again is genuinely useful, give the exact invocation rather than the name of a
tool.

An imperative in a failure message — check this, run that, see the log — is the
system declining to report something it already has. Naming a symptom of a cause
the system could have observed directly is the same defect. Reporting success for
an action that did not occur is its strongest form.

## Source and synchronization

A tlda project's synchronized source is the transitive dependency closure of
its declared document roots. Do not add manifest authority or a parallel source
registry to approximate that closure.

Project source is versioned and submitted through the revision-checked source
transaction. Browser edits and daemon-submitted checkout edits use the same
server boundary. Do not silently overwrite a linked checkout.

The server and machine daemon deploy independently. A field on their wire cannot
be removed atomically:

1. make the receiver tolerate absence;
2. stop the sender from sending it;
3. remove the receiver's remaining reader and validation.

These are temporary rollout stages, not permanent compatibility shims.

A transport acknowledgment proves that a dispatcher accepted an envelope. When
the caller must know that work happened, require a response emitted by the
handler after it verifies the effect.

## Fleet state and communication

Fleet state lives in fleet tools, not filesystem notes. If a result is paginated,
read every page required for the decision.

Read conversation threads in order. Search results are pointers to context, not
a substitute for the surrounding exchange.

Humans and agents share identity, inbox, labels, and subscription filters.

Status is a label too. For agents, **awake** means a running process,
**hibernating** means no running process with the durable identity and session
preserved, and **dead** means deliberately retired. For humans, **here** means at
least one live app connection and **away** means none. Current runtime status is
derived; do not substitute stored status metadata for it.

Supervision is established by `launchctl print` on the explicit target plus
the matching process — never by `launchctl list` read from an agent session,
and never by a parent PID. An agent session's domain view can return nothing
for jobs that are in fact loaded, and launchd is PID 1, so a supervised job
has PPID 1 by construction.

**Wake** means the daemon starts a process for a hibernating agent. **Notify**
means the server puts a notice in front of an agent whose process already
exists, through that harness's channel. The daemon owns machine-local process
liveness and never delivers notifications. A wake carries no mail: after the
daemon starts the process, the agent logs in and the server hands over its
notifications. Do not use wake and notify as synonyms, and do not add tmux or
daemon delivery as a fallback for a failed channel notification. See
[Notifications and liveness](docs/notifications-and-liveness.md).

Chat is also the wake mechanism for a hibernating agent, so treat hibernation as a state to message through rather than a condition to handle first. An agent that ignores messages while hibernating has a delivery fault, not a scheduling preference. Do not branch on hibernation before sending. (`docs/fleet-agents.md`.)

Death is a liveness statement and nothing else. It frees the friendly name and
stops delivery; it does not erase the agent or facts about it. Daemon routes,
events, tasks, and label history survive death. Death may clear only what death
makes untrue. See [Identity and labeling](docs/identity-and-labeling.md).

The mail states are separate: **accepted** means the server stored the message,
**delivered** means the recipient was notified, and **read** means the recipient
fetched it. An inbox row proves readability, not delivery; an open human filter
proves what that person can see when they look, not that they were notified.

Addressing and subscription are different:

- an address expression records who a message is for;
- subscriptions determine which readers receive or foreground it.

Do not project a reader's current subscription into a message's historical
address.

A handoff transfers ownership. After acceptance, the successor is the sole
destination for drafts, status, review, and approval. A bounded factual history
question may still go to the predecessor.

Persistent community bots are continuity infrastructure. Do not rename, stop,
or replace a healthy bot to reduce noise. An observed runaway may be stopped as
an emergency circuit breaker, followed by restoration after the cause is fixed.

## Configuration and deployment

Repository examples must use placeholders or reserved example domains. Do not
commit personal paths, credentials, private hostnames, private project names, or
deployment-specific secrets.

Configuration files under `config/` are public examples. Put private values in
deployment-owned configuration or secret storage.

The tldraw license key is not a private key and may live in committed
configuration under `config/`.

The guarded deployment procedure is documented in
[Deployment](docs/live-deploy.md). A successful build or accepted push does
not by itself prove which revision the running application serves. Verify
`/api/build-info`, `/api/health`, and the relevant user-visible behavior.

No unattended job may initiate a deploy. A job that waits on a condition and then
pushes is a deployer, whatever it is called — a parked background task, a retry
loop, a lock-waiter, a timer, a cron entry.

Never hand another user an identity-bearing URL. A `name=` query parameter
sets and persists the opener's identity; it is suitable for isolated test
browsers, not shared links.

## Documentation

Public documentation has two audiences:

- users need installation, project linking, formats, workspace interaction, and
  hosting guidance;
- developers need architecture, authority boundaries, protocols, configuration,
  and verification procedures.

Keep private incident timelines, internal task state, personal workflow, and
machine-specific paths out of public documentation. Preserve reusable technical
findings by stating the durable rule or mechanism directly.

The documentation map is [docs/README.md](docs/README.md). Exact CLI and MCP
arguments are defined by the running schemas and command help.

## Repository workflow

Use `rg` or `rg --files` for searches. Use `apply_patch` for hand edits.
Avoid destructive Git operations in a dirty checkout.

### Work lands by fast-forward merge. Cherry-picking onto `main` is forbidden.

Rebase your feature branch onto current `main` and fast-forward it. If it will
not fast-forward, rebase again. Do not cherry-pick to get around a rebase.

For a period, work was assembled onto `main` by cherry-pick instead. That is why
some landed work still fails an ancestry check: the change exists as two shas,
the author's and the copy, so `git merge-base --is-ancestor` reports it unmerged.
**Treat that as damage to be read around in old history, never as the way to
land anything.** Cherry-picking is what made merged-ness unanswerable — it broke
`git diff` the same way, and finished work sat unmerged for days because nobody
could tell what had landed.

Under fast-forward merging, whether something is merged is a question `git`
answers. That is the point of the rule.

Before a commit:

1. inspect `git status --short`;
2. inspect the exact diff;
3. run `git diff --check`;
4. run format, type, build, or targeted tests appropriate to the changed paths;
5. verify the requested behavior on its authoritative surface;
6. stage only the reviewed paths.

Do not call work complete merely because tests pass. Completion means the
original request is satisfied, unrelated behavior is preserved, and the
evidence covers the surface that matters.
