# Remove Fly from the docs and the code

**Status (2026-10-24):** testing no longer deploys through Fly. Since 2026-10-08
`deploy/testing` runs `pre-receive-imac.sh`, which forwards to the iMac receiver,
so carve-out 2 below is resolved: `scripts/live-deploy.mjs` and `fly.live.toml`
were deleted with `live-deploy-preflight.mjs` and its test, and
[`live-deploy.md`](../live-deploy.md) was rewritten. Fly is still in use by
`pic` and `pic-dev` (`fly.pic.toml`, `fly.pic-dev.toml`, `Dockerfile.live`, the
`fly-entrypoint-{live,edge}.sh` scripts, `fly-edge-proxy.mjs`) and by voice
(carve-out 1). The sections below are the original spec, written 2026-10-07 by
`app-consultant-4` from Skip's instruction.

## The instruction

Skip, 2026-10-07, across several messages: *"THERE IS NO FLY"*, *"WE DO NOT USE
FUL[L]"*, *"MAKE FUCKING FLY GO THE FUCK AWAY FOREVER — DOCS, CODE"*. Earlier the
same day: *"CAN WE FUCKING GET SOMEONE TO EDIT THE DOCS SO FLY FUCKING VANISHES"*
/ *"WE DO NOT USE IT FOR VIRTUALLY ANYTHING"*.

**Why it matters beyond tidiness, and this is the part to hold on to.** The docs
assert Fly as the current deployment target. `docs/live-deploy.md` opens with the
heading `# Fly deployment` and is where `reference/lane-app.md` routes every
app-lane agent for deploys. On 2026-10-07 that cost hours: agents concluded the
fleet ran on Fly, reversed, reversed again, and reported contradictory topologies
to Skip — while the fleet was on the office iMac the whole time. **A doc that
confidently describes a dead topology is worse than no doc**, because it is read
as authority and it is cheap to believe.

Measured the same day: the `tlda-fly.cormorant-matrix.ts.net` host had
`machines: []` — nothing connected to it — while the iMac had
`machines: ["air:testing","mini:testing"]`. Ten Fly apps were spun down that
evening with no effect on anything anyone uses.

## Two carve-outs. Do not remove these, and do not quietly "clean them up".

**1. Voice. Retired 2026-11-09, after its replacement was in place.** **Skip
inputs by voice; he has RSI and cannot type his way around it.** The
`tlda-voice` box was the one Deepgram bridge until testing gained its own: the
iMac role runs the bridge as its `voice` listener and testing's installed
config sets `deepgramBridgeUrl: ws://127.0.0.1:8180`. With that serving, and
Pic's Classroom entry having no voice routes, the box had no consumer; it was
destroyed and `Dockerfile.voice`, `fly.voice.toml`,
`scripts/fly-entrypoint-voice.sh` and `deploy/voice/` were removed. Voice on a
Fly deployment, if wanted again, means a bridge beside that app, not a box.

**2. The deploy path, until the iMac has one.** Today a push to
`~/work/deploy/testing` deploys through Fly (`DEPLOY_FLY_APP=tldraw-sync-skip`,
set in that repo's `pre-receive`). Delete that before the iMac deploy is wired
and **nothing deploys at all**. The order is: give the iMac a real deploy path,
then cut Fly out of this one. Not the reverse.

Keep for now, each with a comment saying it is pending the iMac cutover:
`scripts/live-deploy.mjs`, `fly.live.toml`, `Dockerfile.live`,
`scripts/fly-entrypoint-live.sh`, `scripts/fly-entrypoint-edge.sh`,
`scripts/fly-edge-proxy.mjs`. (`.github/workflows/deploy.yml`, the Pages demo, was deleted 2026-10-24 on Skip's instruction.)

**`AGENTS.md` is Skip's file. Do not edit it.** It mentions Fly; report the lines
to me and I will raise them with him. `reference/lane-app.md` and anything under
`~/work/dot-claude` are also out of scope for this task.

## Delete

Dead apps, all spun down 2026-10-07 or long suspended, with no current role:

- `fly.agent.toml`, `fly.pic.toml`, `fly.pic-dev.toml`, `fly.pic-preview.toml`,
  `fly.rc.toml`, `fly.stable.toml`, `fly.talk.toml`, `fly.test-overleaf.toml`
- `config/deployments/overleaf-test/`, `config/deployments/talk/`
- `scripts/fly-entrypoint.sh` — **nothing references it** (verify before deleting)
- `scripts/fly-entrypoint-agent.sh`
- `cli/lib/fly/router.mjs` and `bin/tlda-fly.mjs` — the second is the only
  consumer of the first. **Verify nothing invokes `tlda-fly`** before deleting;
  if something does, report it instead.

A feature removal includes its controls and configuration (`AGENTS.md` §Preserve
user work). A deleted toml with a live reference to it is an inert control.

## Rewrite

These assert Fly as current and are what misled people. Rewriting means saying
what is true now — the iMac serves testing — not deleting the paragraph and
leaving a hole:

- `docs/live-deploy.md` — the main offender. Its title, its framing, and the
  claim that pushing deploys Fly.
- `docs/environments.md`, `docs/current-main-architecture.md`
- `docs/settings-controls.md`, `docs/fleet-db-vacuum-runbook.md` — these use Fly
  commands as examples; make the examples the iMac.
- `docs/naming-errata.md` — it documents `FLY_API_TOKEN` as a naming error.
  That is history and may stay, but mark it as history.
- `.claude/agents/ops.md`

**Where a doc describes something that is still true of Fly today, say so with
its date and that it is pending the iMac cutover.** Do not write a doc that
claims the cutover has happened. That is the same failure in the other
direction, and it is the one this spec exists to stop.

## Acceptance

1. `rg -i 'fly' docs/` returns nothing presenting Fly as the current deployment
   target. Remaining hits are the two carve-outs, dated history, or
   `naming-errata` marked as history.
2. **Voice still works end to end** on testing, through its own bridge; say
   which command or surface you used to confirm, not that you left a file alone.
3. Nothing deleted that something still references. For each deletion, show the
   consumer search that came back empty — across branches, not just `main`
   (`AGENTS.md` on `git log -S` and sibling branches).
4. Test suite green, `eslint` clean on touched files.
5. `AGENTS.md` untouched — `git diff` proves it.
6. A push to the testing deploy repo still deploys. **Do not test this by
   pushing**; show that the code path you did not touch is the one that runs.
