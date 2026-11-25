# Profiling the running user's session

For the same-tab join and exact-build symbol retention,
see [Profile provenance](performance-profile-provenance.md). The historical
collection limitations below describe recordings without that metadata.

Start with the user's already-running browser and its existing recordings.
An agent-operated synthetic session cannot establish what made that session
slow. Do not navigate, reload, activate a tab, resize, scroll, type, change
preferences, force GC, toggle probes, or open a replacement browser. Do not
change certificate or browser permissions. The local operator collects through
already-authorized access; a cloud worker receives only the sanitized packet.

## Smallest passive collection

First preserve a ten-minute interval spanning the reported slowdown, including
quiet windows before and after it, from the server already receiving that
browser's telemetry. Read existing files; do not request new browser activity.
Resolve the serving process and its actual directories locally, rather than
assuming a workstation's default config directory is the server's directory.

| Signal | Existing source and exact limits |
| --- | --- |
| CPU stacks | `src/main.tsx` calls `installSelfProfiler()` without a flag. `src/selfProfiler.ts` requests 10 ms sampling, rolls every 10 seconds, retains 60 windows in the tab, and uploads human-session windows to `POST /api/client-profile-window`. The sink writes `CONFIG_DIR/client-evidence/human` under a shared 30 GiB human-evidence budget; agent evidence has a separate 256 MiB pool. Earlier windows remain in `CONFIG_DIR/client-profiles`. Actual sample interval and availability must be checked, not assumed. |
| Memory, task timestamps, visibility, counts | `src/livePerfProbe.ts` uploads the existing ten-second sample through `/api/log`. `GET /api/diagnostics/live-perf?since=<ISO-UTC>&limit=250` returns the latest bounded ring; `doc` is an optional local filter. The ring is shared across clients and event types; 250 entries do not imply 250 periodic samples. Older entries are in the serving process's `~/.config/tlda/client.log` and rotated files. |
| Activity updates and rendering | Periodic `data.fleet.activityDelivery.byStage` has cumulative `browserConverted`, `browserRendered`, and `browserErrors` totals. Difference adjacent totals within the same session to obtain rates. Rendered activity IDs are deduplicated: this measures newly rendered activity, **not React commit frequency**. `data.dom.visibleActivityLatency.summary` supplies latency distributions. |
| Natural pan gestures | `usePanPerfLog` writes a `live-perf` row with `data.kind=pan`, `data.tabId` and `data.viewer` to `client.log`: frames, median/p95/max delta, over33/over50, node/page counts and zoom. It requires at least 12 frames and ends after 200 ms camera quiet. Rows before this change are `ns=pan-perf`, `msg=pan` and carry only a logger session. They are also incomplete: on 2026-10-24, 12 of 13 slow pans that posted a `pan-profile` have no matching row, a gap whose cause is still being established. No gesture should be induced. |
| Chat progression | `ns=chat-freeze`, `msg=panel census` appears about once a minute with message counts, tail IDs, staleness and transport high-water mark. This describes progression, not render rate. Logger `session` is a separate namespace from live-perf `data.sessionId`. Do not join them by string equality. |
| Build propagation | Existing `client-event` events of type `deck-reload` have `timingMs`, refreshed/slide counts and outcome. Export only the allowlisted values below. |
| Interaction latency | Existing `source=web-vitals` samples contain INP and other named metrics. Keep numeric metric fields only; attribution can contain selectors, URLs and other identifying strings. Absence of an INP report does not prove no input delay. |

At server startup, `TLDA_BROWSER_RECORDING_MIN_FREE_BYTES` can override the free-space floor for both browser evidence pools. It accepts a positive byte count and defaults to `TLDA_CLIENT_EVIDENCE_MIN_FREE_BYTES` (40 GiB when unset). The server-data early warning stays 2 GiB above the legacy setting.

Select the actual user's viewer locally using `data.viewer`, then distinguish
their tabs by `data.sessionId`, timestamps and the operator's verified target.
Export aliases such as `human-tab-A`, not identity or project names. Current
profile metadata carries the tab, session and viewer keys. Earlier recordings
may carry only a tab token. Do not guess that the busiest profile belongs to
the user. Match its timestamps/sample counts to
the known tab's retained-window metadata where that read is already supported.
If the join is ambiguous, report the ambiguity and withhold attribution.

Only if needed, the local operator may use its existing read-only evaluation
access to the **same already-running tab** for this bounded metadata read.
No new debugger connection, browser launch or login is implied:

```js
(() => {
  const profiler = window.__tldaProfiler
  const shell = window.__tldaAppShellFreshness?.summary()
  return {
    wallMs: Date.now(), timeOrigin: performance.timeOrigin, nowMs: performance.now(),
    visibility: document.visibilityState,
    loadedSha: shell?.loadedSha ?? null,
    profiler: profiler?.state() ?? { status: 'absent' },
    overhead: profiler?.overhead() ?? null,
    windows: profiler?.windows().map(w => ({
      at: w.at, startedAt: w.startedAt, endedAt: w.endedAt,
      sampleCount: w.sampleCount, worstTaskMs: w.worstTaskMs,
    })) ?? [],
  }
})()
```

Do not call `cut()`, `stop()`, `cpuprofiles()` or `sample()` for this collection:
they roll/stop/convert/upload rather than merely read existing evidence.
Do not set `perf=1`, reload to pick up review code, or change localStorage.
If the profiler is unavailable, preserve its reported reason. Do not enable a
browser feature or change document policy in this session to fill the gap.

There is also a legacy stall/pan trace sink at the serving process's
`~/.config/tlda/client-profile.jsonl` (`POST /api/client-profile`). The stall
hook requires `window.Profiler`, skips automated browsers, triggers at 150 ms,
has a five-second minimum gap and caps at 30 captures per hook lifetime.
It does not replace the continuous-window series. Server `continuousProfiler`
and `lagProfiler` in the diagnostics response profile the **server**, not the Air.

## Export contract and privacy boundary

Filter and sanitize on the operator side **before** sharing. Do not send raw
logs, full diagnostic responses, HARs, DOM snapshots, source text, screenshots,
raw heap dumps, storage, cookies, headers or tokens. The existing URL sanitizer
does not remove document names embedded in paths, arbitrary titles or tool text.
The continuous profiler upload removes URL credentials, queries and fragments;
its stored files are not inherently safe to export.

The packet contains:

- A manifest: alias, verified loaded frontend SHA (not merely latest server SHA),
  browser/OS version if already known, UTC interval, monotonic clock anchors,
  clock uncertainty, instrument availability, sample interval, coverage gaps,
  and whether attribution to this actual tab is verified. Do not add a guessed
  host/browser identity from a user-agent alone.
- Per-window CPU profiles: preserve numeric nodes/edges, samples, timeDeltas,
  start/end times, line/column positions and sample counts. Replace resource
  URLs with verified app bundle basenames or opaque resource aliases; remove
  credentials, query, fragments, document paths and data/blob/eval contents.
  Preserve function names only for verified application/dependency code;
  replace user-authored/unknown frame names with aliases. Keep the private
  alias mapping local. Attach the matching build's source-map identity, not
  document sources or request payloads.
- Periodic rows: `ts`, aliased session, `uptimeMs`, visibility/hidden/focused,
  numeric `memory` fields, editor record/shape/page counts and shape-type counts,
  numeric DOM counts, and numeric activity latency summaries. From fleet state
  keep connection booleans, age/delay/count fields, `lastEventId` as an optional
  opaque local join, and each activity stage's `total` and fixed-type counts.
  Exclude `activityDelivery.recent`, `lastTransport`, agents, tool strings and
  arbitrary sync/voice payloads.
- Deduplicated long-task rows: event `ts`, `t`, `detail.startTime`, duration,
  browser task name and finite `frameRole`; interval totals if present. Allow
  `deck-reload` numeric timing, refreshed/slide counts and fixed outcome only.
  Omit `rendered.titles`, `puts.token`, shape/document identities, hashes of
  document revisions and free-text errors. Allow pan summary numeric fields.
  From web vitals keep metric name, numeric value/delta and fixed rating only.

`readEvents()` and each periodic sample repeat the rolling event ring. Deduplicate
by session, type, monotonic task start and duration before counting events.
Do not count repeated snapshots as additional stalls or deck rebuilds.

## Analysis and remaining measurements

Build one UTC timeline per verified tab. Align monotonic task times using that
tab's time origin; profile times are microseconds, browser event times are
milliseconds. The profile filename is the roll's wall time, not an exact start
time; delayed uploads and roll scheduling make filename-only joins approximate.

Rank exclusive and inclusive sampled stack time in the naturally slow windows
against adjacent naturally quiet windows from **this same session**. Resolve
hot app frames against its loaded SHA. Include profiler overhead and gaps.
Missing/filtered stacks are not proof of idle; sampled JS stack occupancy is
not renderer-process CPU, GPU load or total Mac CPU utilization.

Plot heap-used and total-heap trends against shape/DOM counts and update rates.
Report natural GC troughs, growth slopes and observation duration, without
forcing GC or claiming that rising allocation alone proves a retained leak.
Compare converted/rendered activity deltas per second, frame timing, INP and
deck-reload events around the same slow interval. Treat counter resets and
missing windows as boundaries. Offscreen causality requires stack/frame-role
evidence; total iframe counts alone do not establish duplicated expensive work.

Exact React commit rates, native/render/GPU CPU, retained-object paths and
cross-origin iframe stacks may be unavailable in this telemetry. If the local
operator already has passive per-process CPU/RSS monitoring, it may supply only
timestamped numeric values with a verified process-to-tab mapping. Otherwise
mark these as unmeasured rather than creating another instrument or requesting
artificial activity. Await the actual packet before proposing further fixes.

## Review-branch monitor changes

The existing live sampler runs every ten seconds unless `perf=0` disables it.
It records heap usage where the browser supports it, DOM and shape counts,
visibility, synchronization state, activity delivery latency, and long tasks.
Long-task summaries cover the interval between samples. `supported: false`
means the browser cannot supply that measurement, not that it had no stalls.
Recent task details are bounded by the existing 80-event ring and include
frame roles where the browser can attribute them. The summaries count all
tasks even when details have rolled out of the ring. They do not identify
JavaScript stacks or measure total process CPU.

These interval summaries and the locally returned `sample()` value exist on
the review branch; do not assume the already-open tab has them. Main at
`f4755f8e` caps live long-task events at 60 over the probe lifetime. The independent
continuous CPU sampler still retains windows. A quiet legacy long-task stream
after its quota cannot establish that the user's later session was healthy.

## Reproducing the bounded-timer regression

This is an instrument-only stress test of actual production code, not a claim
about rendering 100,000 chat messages. It writes a V8 CPU profile and a JSON
measurement and requires Node with TypeScript stripping and `--expose-gc`.

```sh
mkdir -p scratch/perf-closeout
node --expose-gc bin/perf-probe-retention-benchmark.mjs scratch/perf-closeout/before f4755f8e706b8a7a9ad30941bdce71fe93ca794a
node --expose-gc bin/perf-probe-retention-benchmark.mjs scratch/perf-closeout/after
```

Each run completes 100,000 chat timers and retains the last 200 samples. The
baseline retains all completed timers; repaired code retains none. Compare
retained objects and heap after GC, not just elapsed time. The benchmark's
transport and wall-clock scheduling are inert; upload continuity is covered by
`tests/perf-probe-lifecycle.test.ts`, and late-session long-task counts by
`tests/live-perf-long-session.test.ts`.
