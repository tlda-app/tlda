# Joining existing performance recordings

The sampler (`src/selfProfiler.ts`) requests 30-second windows (`WINDOW_MS =
30_000`) and 4,500 samples per browser buffer (`MAX_BUFFER_SIZE = 4500`), with
20 retained browser windows (`MAX_RETAINED_WINDOWS = 20`). The server retains
human CPU windows, triggered profiles and live samples together under a 30 GiB
budget. Agent and automated-browser evidence has a separate 256 MiB budget. Trimming removes the
oldest files within each audience; agent traffic cannot evict human evidence.
Metadata is co-retained in each profile. Sampling rates are unchanged.
Records whose viewer is not yet known also use the human pool, so identity
loading cannot expose a person's early recordings to agent-pool eviction.

## Join and interpretation

`src/perfTabId.ts` generates one random identifier per page-runtime module
instance. It is never stored in localStorage, cookies or disk on the client,
and is not a device fingerprint. Both live-perf `data.tabId` and profile
`tlda.tabId` carry it. A page-runtime session ID and the current fleet viewer
are shared by live samples, CPU windows and triggered profiles. Join timestamp
boundaries as well as these keys. Older recordings may have a different session
ID for each live-probe lifetime. Neither the viewer nor the random tab ID proves
which physical device was used.

The metadata schema is explicitly allowlisted at the upload producer and again
at the disk sink (`shared/client-profile-metadata.mjs`):

- Schema version, ephemeral tab and session IDs, fleet viewer ID/name and
  automation flag; loaded application SHA and dirty flag.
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

No URLs, document titles, content or credential fields are accepted in `tlda`.
The viewer name is bounded and explicitly allowlisted. The trace still carries
source locations and function names; URL credential/query removal does not make
raw profiles safe to export. Continue local sanitization before sharing traces.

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

The existing `overhead()` accounting includes metadata construction; it does
not measure all browser instrumentation or network cost. Live samples use the
logger's acknowledged retry queue. CPU windows retry from the existing retained
window buffer; no additional trace buffer is allocated. Live samples include
acknowledgment, failure, pending and drop counts. Pending uploads can still be
lost when a tab closes, and buffer eviction bounds recovery during a long
outage. The sampler runs during ordinary use without manual capture.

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

## Exact-build symbols and server history

Before serving built assets, the server archives their source maps under
`CONFIG_DIR/source-maps/<build-sha>`, with bundle and map SHA-256 hashes in a
manifest. Identical maps share storage through hardlinks between archive paths,
after verifying their bytes with SHA-256. First occurrences are independent
copies, never hardlinks to served assets. Each build keeps its paths and manifest.
Asset requests wait at most three seconds from archive startup;
after that they proceed, with one warning and a timestamped server event giving
the elapsed archive time if it has not finished. All archived maps are kept:
a stale tab may still upload a profile
against an older build. A rebuild at the same source revision does not establish
byte identity with a previously served bundle. Archive failures are recorded in
server events and the live-perf diagnostics response.

The server keeps every continuous CPU window for fourteen days, gzip-compressed,
at the existing sampling interval. Decompress a window before opening it in a
profile reader. Its metadata records the server build and recently observed
browser sessions; those observations do not identify who caused a server stall.
Timestamped server events are appended under `CONFIG_DIR/profiles` and survive
restart. Daemon profiler retention keeps its existing policy.

Client evidence is under `CONFIG_DIR/client-evidence/{human,agent}`. Filenames
identify time, record kind and loaded build; an unknown build is `nosha`.
The diagnostics response reports pool sizes, scan completeness, write failures,
disk-floor refusals, server history writes and source-map capture. Older client
profile files are left intact. New evidence writes refuse when the latest disk
measurement is below 40 GiB free; that measurement is cached for thirty seconds.
A refusal is an explicit failed upload, never an acknowledgment.
