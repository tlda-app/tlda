// The comparison key for an agent row in the agents-delta broadcast.
//
// The broadcast sends an agent only when its row changed since the last one
// sent. The row carries fields that change without the agent changing:
// `runtime_status.updated_at` is the time the row was built, so it differed on
// every read (400 of 400 agents sampled ten minutes apart, 2026-10-25), and the
// activity-health heartbeat stamps move on every healthy heartbeat. Comparing
// whole rows therefore never matched, and after a restart all 3,355 re-declared
// agents (~9.3 MB) went to every browser. These fields are left out of the
// comparison only; a row that is sent still carries them. A change of health
// state is not volatile and still sends the row.
const VOLATILE_HEALTH_FIELDS = ['ts', 'lastKnownGoodAt']

function withoutHealthStamps(health) {
  if (!health || typeof health !== 'object') return health
  const out = { ...health }
  for (const field of VOLATILE_HEALTH_FIELDS) delete out[field]
  return out
}

export function stableAgentKey(agent) {
  const runtime = agent?.runtime_status
  const metadata = agent?.metadata
  const stable = {
    ...agent,
    ...(runtime && typeof runtime === 'object' ? {
      runtime_status: {
        ...runtime,
        updated_at: undefined,
        ...(runtime.evidence && typeof runtime.evidence === 'object' ? {
          evidence: { ...runtime.evidence, activity_health: withoutHealthStamps(runtime.evidence.activity_health) },
        } : {}),
      },
    } : {}),
    ...(metadata && typeof metadata === 'object' ? {
      metadata: { ...metadata, activityHealth: withoutHealthStamps(metadata.activityHealth) },
    } : {}),
  }
  return JSON.stringify(stable)
}

// Record each row's key as already sent, without overwriting a newer one.
export function seedAgentKeys(lastKeys, rows) {
  for (const row of rows || []) {
    if (row?.id && !lastKeys.has(row.id)) lastKeys.set(row.id, stableAgentKey(row))
  }
}

// Whether a row differs from the last one sent; when it does, it becomes the
// last one sent.
export function agentRowChanged(lastKeys, row) {
  const key = stableAgentKey(row)
  if (lastKeys.get(row.id) === key) return false
  lastKeys.set(row.id, key)
  return true
}
