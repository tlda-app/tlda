# Documentation map

This directory contains the public user and operator documentation included in
the release archive.

## User documentation

- [README](../README.md) — product overview and short setup path
- [Using tlda](using-tlda.md) — canonical user behavior: project linking and history,
  identity, editing part of a LaTeX display, Markdown, search, agents, permissions,
  and local configuration
- [Hosting tlda](hosting.md) — serving privately and deploying
- [Fleet agent guide](fleet-agents.md) — how agents log in, communicate, and work an obligation
- [Cloud agent setup](cloud-fleet-workers.md) — dot/ChatGPT, Codex cloud/Work,
  and Claude cloud: connection, identity, notifications, and verification
- [Renaming a project](renaming-a-project.md) — `tlda project rename --name`: what moves,
  what the old name does afterwards, refusals, and finishing a rename that stopped
- [Sandbox Git hooks](sandbox-git-hooks.md) — background branch pushes, existing
  sync exclusions, installation and failure logs
- [Reading history and marking up chat](agent-history-and-chat-tools.md) — `thread`, `search`,
  `chat_mark`, `chat_plan`, `card`, and the daily conversation dump
- [Working on a deck through its outline](deck-outline-workflow.md) — `.locked`,
  `.library` and `.discussion` in a deck's source, ids and provenance stamps, and
  the outline, library and lint controls in the app

## Operator reference

- [Document formats](document-formats.md) — LaTeX, Markdown, Quarto, and PDF inputs;
  chosen-depth TeX editing routes and their offset contract
- [Drawable grids](drawable-grids.md) — figures readers enter data onto by drawing,
  how a document declares one, and how to produce the standalone copy that still
  runs when tlda does not
- [LiveKit](livekit.md) — voice/video setup
- [Claude cloud workers](claude-cloud-workers.md) — account provisioning, session
  joining, and cloud launch configuration
- [The fleet message broker](messaging-broker.md) — how daemons reach the server and
  agents are notified: subjects, streams, delivery guarantees, failure behaviour
- [Hosted session events](hosted-events.md) — scoped MCP notifications, installation
  gates, callback security, acknowledgment, and restart/replay limits
- [Testing, Preview, Pic and the daemon](classroom-deployments.md) — what each
  running system is and does, and where it differs from the Classroom design
- [Classroom tooling](classroom-tooling.md) — how a course is operated: publishing
  one book item, the render gates, push authentication, and what decides which
  items students can see
- [What the promote endpoint does](promote-endpoint-what-it-does.md) — preconditions
  and effects of `POST /api/projects/:name/promote`
- [`serve --sandbox` and the project verbs](serve-sandbox-does-not-reach-the-project-verbs.md)
  — the sandbox isolates the server; the `project` verbs do not follow it

## Developer proposals

- [Content-addressed shared-asset scopes](shared-asset-scopes.md) — deferred
  proposal for reusing identical bundles while preserving build provenance,
  old tabs and concurrent-publication retention; speed benefit unproven
- [Source-to-slides bipartite graph in the Table of Contents](toc-source-slides-graph.md) —
  source material accounting (`used`, `disused`, `unused`), bidirectional ToC
  badges and scrollable hover fan, and locked edges; awaiting a decision
- [Chat's display of agent activity](chat-activity-design.md) — cross-harness
  activity record inventory (Claude, Codex, Agy, Muse), normalized `activity`
  event contract, client presentation and folding rules, and Deliverable 2 gap
  matrix
- [Frontend boundaries](frontend-boundaries.md) — classroom/workspace ownership
  contract and reviewed controls extraction; real-app verification outstanding
- [Where a book item's book-level files come from](book-item-config-source.md) —
  why book items render a stale `_quarto.yml`, and the proposed change; awaiting a decision
- [Out-of-process slide lint flags and one-click deck exceptions](deck-lint-flags.md) —
  slide diagnostics in the `grammar` bot (`tlda-bots/grammar`), lint cards and
  exceptions carried as fleet chat messages, subtle authoring-only deck badges,
  and one-click `×` exceptions that call off the nudged agent; awaiting a decision

The schemas exposed by the running CLI and MCP server remain authoritative for
exact command/tool arguments.
