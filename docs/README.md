# Documentation map

This directory contains the user, operator, and developer reference
documentation for tlda. Release archives omit internal operator runbooks and
contributor architecture notes (see `.github/workflows/release.yml`).

## User documentation

- [README](../README.md) — product overview and short setup path
- [Using tlda](using-tlda.md) — canonical user behavior: project linking and history,
  identity, editing part of a LaTeX display, Markdown, search, agents, permissions,
  and local configuration
- [Hosting tlda](hosting.md) — serving privately, self-hosting on Fly.io with Tailscale,
  and inviting collaborators
- [Start here](start-here.md) and [setting up tlda from a Claude Code
  session](claude-cloud-setup.md) — a private Fly.io + Tailscale server with
  Claude Code on the web agents, set up by talking to Claude: the chat half
  guides the accounts and keys, the code half deploys and links a paper;
  [the clean-run test](selfhost-clean-run.md) checks that path with new accounts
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
- [Deck reader companion](deck-reader-companion.md) — Reveal slide decks with a
  paired scrolling live-HTML reader

## Operator and architecture reference

- [Current main architecture](current-main-architecture.md) — system layout, routes,
  daemon bridge, and error recovery
- [The sync model](the-sync-model.md) — Git-proposal source synchronization and
  Yjs room reconciliation
- [Source authority state machine](source-authority-state-machine.md) — source revision
  authority, conflict handling, and `tlda project merge`
- [Live deploy](live-deploy.md) — guarded deployment procedure, quiet windows, and
  role deploys
- [Document formats](document-formats.md) — LaTeX, Markdown, Quarto, and PDF inputs;
  chosen-depth TeX editing routes and their offset contract
- [Drawable grids](drawable-grids.md) — figures readers enter data onto by drawing,
  how a document declares one, and how to produce the standalone copy that still
  runs when tlda does not
- [LiveKit](livekit.md) — voice/video setup
- [Claude cloud workers](claude-cloud-workers.md) — account provisioning, session
  joining, and cloud launch configuration
- [Muse Code](muse-code.md) — Muse harness launch, transcript resolution, and cloud workers
- [The fleet message broker](messaging-broker.md) — how daemons reach the server and
  agents are notified: subjects, streams, delivery guarantees, failure behaviour
- [Notifications and liveness](notifications-and-liveness.md) — wake vs. notify,
  delivery states, and daemon liveness
- [Identity and labeling](identity-and-labeling.md) — shared human/agent identity,
  labels, and singleton seats
- [Permissions contract](permissions-implementation-contract.md) — durable permission
  grants and intersections
- [Hosted session events](hosted-events.md) — scoped MCP notifications, installation
  gates, callback security, renewal, and restart/replay limits
- [Hosted owner-label enrollment](hosted-owner-label-enrollment.md) — owner-label
  provisioning and startup rehydration
- [Chat linters](chat-linters.md) — message lint rules and refusals
- [Fleet chat artifacts](fleet-chat-artifacts.md) — file uploads, inline attachments,
  and local path checks
- [Deck lint flags](deck-lint-flags.md) — out-of-process slide lint cards and one-click
  deck exceptions
- [Overleaf access](overleaf-access.md) & [Overleaf push approval](overleaf-push-approval.md)
  — Overleaf Git credentials and push approval gates
- [Classroom](classroom.md), [Classroom backend](classroom-backend.md),
  [Testing, Preview, Pic and the daemon](classroom-deployments.md),
  [Classroom tooling](classroom-tooling.md), and
  [What the promote endpoint does](promote-endpoint-what-it-does.md)
- [Server-data disk health](server-data-disk-health.md) &
  [Fleet DB vacuum runbook](fleet-db-vacuum-runbook.md)
- [Settings controls](settings-controls.md), [Frontend performance](frontend-performance.md),
  [Performance profile provenance](performance-profile-provenance.md),
  [Vendored tldraw editor](vendored-tldraw-editor.md),
  [AV sticky transcripts](av-sticky-transcripts.md), and
  [Nested sticky playback](nested-sticky-playback.md)

## Deferred / awaiting-decision proposals

- [Content-addressed shared-asset scopes](shared-asset-scopes.md) — deferred
  proposal for reusing identical bundles while preserving build provenance
- [Where a book item's book-level files come from](book-item-config-source.md) —
  why book items render a stale `_quarto.yml`, and the proposed change

The schemas exposed by the running CLI and MCP server remain authoritative for
exact command/tool arguments.
