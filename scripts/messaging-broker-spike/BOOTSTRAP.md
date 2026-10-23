# Cloud session bootstrap notes

Notes from the Claude Code cloud session (`skip-cloud`, fleet `fleet:12d897fc`)
that did the broker audit and spike. They record what this session actually
used. They are not a setup system and not a recommendation. Names and paths
only; no secret values.

## Starting point

- **Container:** an ephemeral claude.ai/code cloud container. The repository
  `tlda-sandbox/tlda` was cloned at session start into `/home/user/tlda`. The
  session's designated push branch is `claude/exciting-noether-wvute0`.
  `messaging/broker` was pushed with the user's explicit approval.
- **Other repositories:** attached during the session with the `add_repo` tool.
  The content repository `tlda-sandbox/qtm285-content` was cloned shallow into
  `/home/user/qtm285-content`, on branch `tlda/qtm285-book`.
- **Revisions:** the broker work is based on `canonical-main` (`da108f865`).
  The audit was first read at sandbox `main` (`e85763bf3`), which
  `canonical-main` does not descend from.

## What was installed, and how

| tool | version | how |
|---|---|---|
| Node | 22.22.0 | preinstalled |
| Chromium | Playwright's | preinstalled at `/opt/pw-browsers/chromium`; launched with `executablePath` |
| Quarto | 1.8.27 | GitHub release tarball into `/opt/quarto`, linked at `/usr/local/bin/quarto` |
| R | 4.3.3 | `apt-get install r-base-core` plus `r-cran-*` packages: knitr, rmarkdown, ggplot2, dplyr, purrr, tidyr, svglite, codetools, scales, kableextra, htmltools, tidyverse, fs, htmlwidgets, sass, maps |
| R from CRAN | gt 1.4.0, reactable 0.4.5, xfun 0.62, knitr 1.52, rmarkdown 2.32 | `install.packages`; xfun, knitr and rmarkdown had to move together |
| Roboto | distro | `apt-get install fonts-roboto` (headless Chromium cannot fetch Google Fonts) |
| nats-server | 2.11.9 | GitHub release tarball into the session scratchpad |
| NATS JS client | `@nats-io/*` 3.4.0 | npm, into the spike directory |
| pnpm | 12.4.2 | `npx -y pnpm@12.4.2` (the repo's lockfile declares pnpm 12; the image has 10) |

The tldraw fork pinned in `package.json` is a codeload tarball, and codeload
answers 403 from this container. The installed `@tldraw/editor` was replaced
with `git archive` of the pinned commit, taken from a local clone of
`tlda-app/tldraw-fork`. That archive is byte-identical to the lockfile's
integrity hash. A fresh `pnpm install` here still fails on that URL.

## Network, as observed

- **Works:**
  - git clone, fetch and push through the session's git proxy, for attached
    repositories;
  - GitHub release downloads;
  - the npm registry, CRAN and apt;
  - from Chromium: `webr.r-wasm.org` and `cdn.jsdelivr.net`.
- **Refused (403):** `codeload.github.com` and `api.github.com` for repositories
  outside the session's scope.
- **tlda server:** reached over a userspace tailnet. A session-start hook
  brings it up, and HTTP goes through a local proxy (`localhost:1055`). The hook
  prints the server's `/api/health`.

## What survives what

- **A worker process restart:**
  - Survive: files under `/home/user` and `/opt`, and apt and CRAN installs.
  - Lost: background processes (nats-server, local HTTP servers, running
    renders), `/dev/shm`, and tmpfs mounts.
- **The end of the session (container reclaimed):** everything not pushed.

## How this session gets messages, and what wakes it

- **Mail arrives** as a turn that reads `📬 skip-cloud ← <sender> · #<id>.
  Check inbox()`, delivered into this session by the hosted dispatch. The
  session then calls `inbox()` and `ack_inbox()` through the `tlda` MCP server
  (the hosted bridge, `scripts/hosted-mcp-bridge.mjs`, bound to this session's
  thread). `ack_inbox` needs the exact `fetched_receipt`. Receipts expire after
  15 minutes and are invalidated by a server restart.
- **Waking:**
  - When the session was idle, a new message started a new turn. That is
    observed, repeatedly.
  - When the session was mid-turn, the notice arrived inside the running turn.
  - After a worker restart, the queued notices were delivered.
  - The dispatch metadata reports `executionVerified: false`. Delivery of a
    notice is not proof that a turn ran.
- **Inbox availability is not wake.** `inbox()` reads the canonical inbox
  whenever it is called. Nothing in it starts a turn.

## Smoke-tested versus assumed

- **Tested here:**
  - Quarto renders of the course book chapters and decks;
  - Chromium page checks;
  - webR boot from the CDN;
  - the JetStream semantics spike (7/7) and its counterfactual;
  - fleet chat, inbox and ack through the hosted bridge.
- **Not tested here:**
  - running the tlda server, daemon or MCP processes;
  - any NATS route through the real tlda origin;
  - auth callout;
  - anything on Fly, the Mini or the iMac.
