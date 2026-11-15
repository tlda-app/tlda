import { isActualFleetActivity } from './fleet-event-activity.mjs'

const badRequest = message => Object.assign(new Error(message), { status: 400 })

/** A small candidate set, already narrowed by the caller's roster filter. */
export function chatCounterpartsForCandidates(db, humanId, candidateIds, hasFromTypeIndex) {
  if (typeof humanId !== 'string' || !humanId) throw badRequest('humanId is required')
  if (!Array.isArray(candidateIds) || candidateIds.some(id => typeof id !== 'string' || !id)) throw badRequest('candidateIds must be agent IDs')
  const ids = [...new Set(candidateIds)].filter(id => id !== humanId)
  if (ids.length > 10) throw badRequest('At most 10 chat counterpart candidates per store call')
  if (!ids.length) return []
  // On older populated stores this optional index has not been built. The
  // baseline sender index preserves semantics; it may examine more records.
  const index = hasFromTypeIndex ? 'idx_events_from_type_ts' : 'idx_events_from'
  const incoming = db.prepare(`SELECT 1 FROM events e INDEXED BY ${index}
    WHERE e.from_id = ? AND e.type = 'chat'
      AND EXISTS (SELECT 1 FROM recipients r WHERE r.event_id = e.id AND r.agent_id = ?)
    LIMIT 1`)
  const outgoing = db.prepare(`SELECT 1 FROM recipients r INDEXED BY idx_recipients_agent_ts
    CROSS JOIN events e ON e.id = r.event_id
    WHERE r.agent_id = ? AND e.type = 'chat' AND e.from_id = ? LIMIT 1`)
  // Incoming is the cheaper measured direction. A positive result avoids the
  // outgoing probe. A miss can still walk that participant's history: the
  // caller must yield between small candidate batches, not assume a time cap.
  return ids.filter(id => incoming.get(id, humanId) || outgoing.get(id, humanId))
}

/** One bounded raw history page; never serialize event bodies out of the store. */
export function agentActivityPage(db, agentId, { since = null, until = null, cursor = null, limit = 250 } = {}) {
  if (typeof agentId !== 'string' || !agentId) throw badRequest('agentId is required')
  if (!Number.isInteger(limit) || limit < 1 || limit > 250) throw badRequest('activity limit must be between 1 and 250')
  const canonicalDate = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
  if (until !== null && !canonicalDate(until) || since !== null && !canonicalDate(since) || since !== null && until !== null && since > until) throw badRequest('activity interval must contain ordered canonical UTC dates')
  if (cursor && (!canonicalDate(cursor.timestamp) || until !== null && cursor.timestamp > until || since !== null && cursor.timestamp < since || !Number.isSafeInteger(cursor.id) || cursor.id < 1)) throw badRequest('invalid activity cursor')
  let rows
  if (!cursor) {
    rows = db.prepare(`SELECT id, timestamp, type, metadata, text FROM events INDEXED BY idx_events_from
      WHERE from_id = ? AND timestamp >= ? AND timestamp <= ?
      ORDER BY timestamp DESC, id ASC LIMIT ?`).all(agentId, since || '', until || '\uffff', limit)
  } else {
    // idx_events_from ends in timestamp DESC, then implicit rowid ASC. Seek
    // ties separately so a large equal-timestamp group is never rescanned.
    rows = db.prepare(`SELECT id, timestamp, type, metadata, text FROM events INDEXED BY idx_events_from
      WHERE from_id = ? AND timestamp = ? AND id > ? ORDER BY id ASC LIMIT ?`)
      .all(agentId, cursor.timestamp, cursor.id, limit)
    if (rows.length < limit) rows.push(...db.prepare(`SELECT id, timestamp, type, metadata, text FROM events INDEXED BY idx_events_from
      WHERE from_id = ? AND timestamp >= ? AND timestamp < ?
      ORDER BY timestamp DESC, id ASC LIMIT ?`).all(agentId, since || '', cursor.timestamp, limit - rows.length))
  }
  // Decode the storage JSON first. The writer's shared predicate then handles
  // legacy metadata that was itself a string before persistence.
  const match = rows.find(row => {
    let metadata
    try { metadata = row.metadata ? JSON.parse(row.metadata) : null } catch { metadata = null }
    return isActualFleetActivity(row.type, metadata, row.text)
  })
  const tail = rows.at(-1)
  return {
    matched: Boolean(match),
    matchedAt: match?.timestamp || null,
    nextCursor: !match && rows.length === limit ? { timestamp: tail.timestamp, id: tail.id } : null,
    rawRows: rows.length,
  }
}
