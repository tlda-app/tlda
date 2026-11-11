# Joining existing performance recordings

The always-on sampler is unchanged: ten-second requested windows, 3,000 samples
per browser buffer, 60 retained browser windows, and the existing server byte
budget (256 MiB by default). New recordings add a fixed-size `tlda` object to
the existing `.cpuprofile`, not a sidecar or a second telemetry store. Its bytes
count toward the same limit and it is deleted with its profile. No deployment,
retention setting or device permission is changed by this patch.

## Join and interpretation

`src/perfTabId.ts` generates one random identifier per page-runtime module
instance. It is never stored in localStorage, cookies or disk on the client,
and is not a device fingerprint. Both live-perf `data.tabId` and profile
`tlda.tabId` carry it. Multiple live-probe lifetimes can have different
`sessionId` values within one tab; join their timestamps/window boundaries as
well as their tab ID. The existing viewer identity remains on live metrics,
not duplicated into the CPU profile. Neither that identity nor the random tab
ID proves which physical device was used.

The metadata schema is explicitly allowlisted at the upload producer and again
at the disk sink (`shared/client-profile-metadata.mjs`):

- Schema version and ephemeral tab ID; loaded application SHA and dirty flag.
- Performance time origin and monotonic start/end milliseconds.
- The sampling interval the browser reported (`sampleIntervalMs`), the
  interval it delivered (`measuredCadenceMs`, the median gap between samples,
  derived by the sink from the client's converted sample timestamps rather than
  measured independently), sample count, configured buffer
  capacity, longest observed task and long-task-observer availability. Read
  `measuredCadenceMs` before attributing time: a window delivered at ~200 ms
  credits each sample with gap it did not spend.
- Start/end visibility and focus, plus counts of delivered visibility and
  focus/blur events within the window.

Only the loaded build is recorded, never the latest available server build.
Context is captured before stopping a profiler window or starting its successor.
Visible/focused endpoints alone do not establish a foreground window: inspect
the change counters too. Event delivery, background throttling and sample-buffer
limits still constrain coverage; these are observations, not a guarantee that
every intervening event was captured.

No URLs, document titles, content, user/device names, arbitrary strings or
credential fields are accepted in `tlda`. The unused top-level page `href` is
removed from the profile upload. **The existing trace itself still contains
source locations and function names**: this patch does not make raw profiles
safe to export. Continue local sanitization before sharing traces. New metadata
does not authorize new sensitive exports.

Old clients still write readable profiles, without invented `tlda` metadata.
Malformed metadata or a mismatch between its tab ID and the filename tab field
does not create a join. The server derives the saved sample count from the
converted trace rather than trusting an uploaded count. New tab IDs are kept
whole in filenames, preventing truncation from merging otherwise distinct tabs.

Missing stacks map to root and remain **unknown**, never idle. Sample weights
are not OS CPU utilization. Compare summed deltas with elapsed span and record
any discrepancy. Loaded SHA does not recover a missing exact source map, and a
dirty build cannot be reproduced from its SHA alone.

## Overhead and acceptance

This adds three event listeners with scalar counters and one small metadata
object per existing roll. It adds no timer, DOM scan, extra profiler, request,
trace conversion in the hot path, or retention generation. The existing
`overhead()` accounting includes metadata construction; it still does not
measure all browser instrumentation or network cost. The sampler continues
automatically during ordinary app use; there is no manual capture prerequisite.

The parent/local operator owns installation after capacity and deployment
checks. Install receiver support before or with the producer through the
existing deployment procedure. Do not reload a user's active session to collect
acceptance evidence. An already-open old build stays unjoined until it naturally
loads the new client; distinguish that expected rollout state from sink failure.

Acceptance on the next naturally loaded real session:

1. Read an already-written live sample and profile locally. Verify the actual
   loaded SHA and exact tab-ID match, numeric time boundaries and sample count.
   Retain only aliases in shared evidence.
2. Confirm different tabs stay separate, missing metadata on old clients remains
   unknown, and natural visibility transitions are reflected in window counters.
   Do not induce interactions or open a second user tab for this check.
3. Check recent profile bytes and existing budget behavior, plus sampler
   `overhead()` if an already-authorized passive read is available. Compare
   observed costs before claiming low overhead on the user's hardware.
4. Report missing stack fraction, unfinished/capped windows and exact symbol
   availability alongside any attribution. This verifies reliable collection;
   it does not itself diagnose or fix foreground sluggishness.

## Exact-build symbols: bounded proposal, not implemented

Vite currently emits source maps (`vite.config.ts`, `sourcemap: true`) and embeds
`__TLDA_APP_BUILD_INFO__` from the build stamp. The role deployment builds a
candidate and retains the previous checkout only through verification; its
successful post-receive removes that previous checkout. Reader-client refresh
preserves hashed assets in retained trees but explicitly rejects added `.map`
files. These paths do not guarantee symbols survive for the lifetime of saved
profiles.

Proposed separate capacity decision: retain compressed **symbol maps only**,
without `sourcesContent`, and a small manifest with loaded SHA/dirty state,
bundle basename plus SHA-256, and map SHA-256. Preserve `sources`, `names` and
`mappings`; normalize repository-relative paths and reject private/absolute
paths. Do not copy JS bundles, reader content or entire checkouts. Hash the
actual emitted bundle while it exists; a later rebuild of the same SHA is not
proof of byte identity.

For scale only, the existing cloud build's 57 maps measured 40,130,816 bytes;
removing `sourcesContent` and gzip-compressing each yielded 4,101,736 bytes.
That is not an estimate of every deployed build. A proposed hard cap is 16 MiB
total and at most two builds, oldest first, subject to the operator's capacity
review. A build too large to fit must be reported as symbols unavailable rather
than expanding the limit. Keep symbols in private operator artifact storage,
outside public assets. Record eviction/absence explicitly: a bounded symbol
archive cannot promise to symbolize every older retained profile.

No archive, cleanup job, dependency, configuration knob or retention expansion
is installed by this change. That policy requires a separate reviewed change.
