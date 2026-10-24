# Profiling frontend slowdowns

The existing live sampler runs every ten seconds unless `perf=0` disables it.
It records heap usage where the browser supports it, DOM and shape counts,
visibility, synchronization state, activity delivery latency, and long tasks.
Long-task summaries cover the interval between samples. `supported: false`
means the browser cannot supply that measurement, not that it had no stalls.
Recent task details are bounded by the existing 80-event ring and include
frame roles where the browser can attribute them. The summaries count all
tasks even when details have rolled out of the ring. They do not identify
JavaScript stacks or measure total process CPU.

An operator can inspect the current snapshot without finding server logs:

```js
window.__livePerfProbe.sample('operator-check')
window.__livePerfProbe.readEvents()
```

The snapshot is returned locally and also sent through the existing same-origin
`/api/log` transport. To get interaction frame timing and instrumented chat/SVG
timings, append `perf=1` to the disposable test tab's query string. No persistent
preference change is needed. After interacting:

```js
window.__frameProbe.flush()
window.__perfProbe.report()
window.__perfProbe.dump()
```

Detailed instrumentation has overhead, particularly layout-read tracking.
Repeat the same scenario without `perf=1` and with `perf=0` to measure that
overhead; do not compare different documents or workloads as a speedup.

## Operator acceptance on the affected host

Use an isolated instance and synthetic material through the normal source and
chat paths, never a live student's project. Preserve the same browser version,
viewport, build, project content, panel arrangement and battery/power state
across comparisons. Record the served revision and exact action times.

1. Load a long conversation with at least 1,000 mixed messages and tool cards.
   Confirm the actual subscribed history and mounted card counts; a large
   database behind an empty or differently filtered panel is not this test.
2. In the browser Performance profiler, capture 30 seconds idle, then scroll
   into history while new messages arrive. Capture input-to-next-paint latency,
   main-thread long tasks and their stacks, layout/paint cost and process CPU.
   Verify the same text stays at the same screen position during offscreen growth.
3. Open a visible multi-slide deck through the normal document pipeline. Pan
   it out of view and back; compare frame activity and CPU while visible and
   offscreen. Confirm slide, camera and drawings survive. Check duplicated
   iframe documents and repeated asset requests in the Network panel.
4. Type ordinary source edits and allow normal rebuild propagation. Record
   build arrival, frame replacement, editor focus and typing latency. Verify
   drawings, camera and editor selection survive each update.
5. Repeat open/close and edit cycles ten times. Take GC-normalized heap snapshots
   after warmup and at the end; inspect retaining paths for growing objects.
   Record 60 seconds backgrounded and another 30 seconds after foregrounding.
6. Export the profile and snapshots into the private review evidence location.
   Correlate their timestamps with the returned live sampler snapshots. Repeat
   on the comparison revision and with detailed instrumentation off.

The local operator owns this procedure; it should not become a request for the
person experiencing the slowdown to debug it manually. Cloud Chromium results
do not establish responsiveness, CPU pressure or thermal behavior on a MacBook Air.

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
