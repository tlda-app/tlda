# Server-data disk health

`/api/health` adds a cached `disk` observation without changing its existing
authentication or top-level availability response. The logical volume identifier
is `server-data`; no absolute database path, mount name or syscall error is
returned. `freeBytes` is space available to the process (`bavail * bsize`),
`totalBytes` is filesystem capacity, and `observedAt` is the UTC observation
attempt time. Status is `pending` before the initial check, `ok` on success, or
`unavailable` with null byte counts on failure. Failed measurement never means
zero free space or recovery. A stalled filesystem query leaves an older timestamp,
so consumers must check freshness.

The store worker reports the database path it actually opened, including its
existing default when no override was supplied. Async `statfs` on that file
measures its filesystem, following symlinks. It does not measure aggregate host
capacity or separately mounted uploads/projects. There is no filesystem scan,
cleanup action, new store, history, or retention change.

Optional `server.yaml` settings (defaults shown):

```yaml
diskHealth:
  intervalMs: 60000
  alertsEnabled: true
```

The interval is an integer in milliseconds, from 30,000 to 3,600,000 inclusive.
Unknown options and invalid values fail configuration validation. One initial
check runs after listening, followed by an unreferenced timer; overlapping ticks
share the same in-flight check. Health requests only read the cached result.
Shutdown stops the timer. Alerts are enabled by default; set
`alertsEnabled: false` to disable them.

When enabled, three thresholds are monitored: an `evidence` threshold at
`clientEvidenceMinFreeBytes + 2 GiB` (re-arming at `+ 1 GiB`) plus two decimal
thresholds at 10,000,000,000 and 5,000,000,000 available bytes (10 and 5
**decimal GB**). On a volume under 100 GB the decimal thresholds are instead 10%
and 5% of its capacity, so a fresh 10 GB self-host volume warns at 1 GB and
0.5 GB rather than starting below both. Each crossing attempts one warning per threshold, addressed to
`on-call & !human & !bot` (`APP_LANE_ADDRESS`) from `fleet:tlda` through the
existing `dispatchInternalChat` path. Remaining low does not repeat; rising
strictly above a threshold (or above `+ 1 GiB` for the `evidence` threshold)
re-arms it. Equality does not re-arm it. Measurement errors leave crossing state
unchanged.

Crossing state is persisted on disk at `${dbPath}.disk-health.json` so a server
restart does not re-issue warnings for already-latched thresholds. Each
threshold latches **before** sending. Rejection or the existing 30-second reply
deadline leaves it latched because insertion may already have happened. No
automatic resend is added. `disk.lastAlert` retains the latest attempt's
threshold, timestamp, and status (`accepted`, `unconfirmed`, `state-unavailable`,
or `no-recipient`); acceptance does not prove recipient delivery or reading.
Existing chat retention applies. Recovery/re-crossing may generate new warnings;
sustained oscillation can therefore generate further legitimate crossing
messages.

Run `node --test server/lib/data-disk-health.test.mjs` for the real health route,
isolated database worker/statfs, configuration and alert state tests. Sends are
injected test doubles; no test contacts live agents. Operator acceptance after
reviewed integration is to verify freshness and capacity against the actual data
volume, existing health access controls and recipient resolution. Enable alerts
only through the normal reviewed configuration process. Do not fill a live disk
to test thresholds. This detects capacity pressure; it does not diagnose or fix
disk growth.
