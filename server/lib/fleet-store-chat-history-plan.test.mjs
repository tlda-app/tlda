import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { CHAT_HISTORY_EVENT_TYPES, FleetStore } from './fleet-store.mjs';

function planDetails(store, stmt, args) {
  return store.db
    .prepare(`EXPLAIN QUERY PLAN ${stmt.source}`)
    .all(...args)
    .map(row => row.detail);
}

test('global subscription-history reads force the timestamp index', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-fleet-store-plan-'));
  const dbPath = join(dir, 'fleet.db');
  const store = new FleetStore(dbPath, { taskDoc: false });
  try {
    const typeArgs = CHAT_HISTORY_EVENT_TYPES;
    const latest = planDetails(store, store._queryEventsLatest, [...typeArgs, 151]);
    const latestDesc = planDetails(store, store._queryEventsLatestDesc, [...typeArgs, 151]);
    const before = planDetails(store, store._queryEventsBefore, ['2026-07-26T20:30:00.000Z', ...typeArgs, 151]);
    const beforeDesc = planDetails(store, store._queryEventsBeforeDesc, ['2026-07-26T20:30:00.000Z', ...typeArgs, 151]);

    for (const details of [latest, latestDesc, before, beforeDesc]) {
      assert.ok(
        details.some(detail => detail.includes('USING INDEX idx_events_ts')),
        `expected timestamp-index scan, got:\n${details.join('\n')}`,
      );
      assert.ok(
        !details.some(detail => detail.includes('idx_events_type_id')),
        `must not use type/id index for timestamp-ordered global history:\n${details.join('\n')}`,
      );
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('block history keeps sender, recipient and actor reads on ordered agent indexes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-fleet-block-plan-'));
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false });
  const db = store.db;
  const prepare = db.prepare.bind(db);
  let checked = 0;
  try {
    db.prepare = sql => {
      const stmt = prepare(sql);
      return {
        all(...args) {
          const details = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(row => row.detail);
          for (const index of ['idx_events_from', 'idx_recipients_agent_ts', 'idx_events_agent']) {
            assert.ok(details.some(detail => detail.includes(`USING INDEX ${index} (`)),
              `missing ordered ${index}:\n${details.join('\n')}`);
          }
          assert.ok(!details.some(detail => /idx_events_type(?:_id)?\b/.test(detail)),
            `history must not scan by type:\n${details.join('\n')}`);
          checked++;
          return stmt.all(...args);
        },
      };
    };
    for (const agentIds of [['fleet:a'], ['fleet:a', 'fleet:b']]) {
      for (const from of [null, '2026-07-01T00:00:00.000Z']) {
        store.queryChatHistoryBlocks({
          blocks: [{ agentIds, from, to: null }],
          before: from ? '2026-08-01T00:00:00.000Z' : null,
          beforeId: from ? 250 : null,
          limit: 100,
          order: 'desc',
        });
      }
    }
    assert.equal(checked, 4);
  } finally {
    db.prepare = prepare;
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function oracleQueryChatHistoryBlocks(store, { blocks, before = null, limit = 50, order = 'asc' }) {
  const usable = (blocks || [])
    .filter(b => Array.isArray(b?.agentIds) && b.agentIds.length)
    .filter(b => !before || !b.from || b.from < before)
    .map(b => (before && (!b.to || b.to > before) ? { ...b, to: before } : b));
  if (!usable.length) return [];
  const typePh = CHAT_HISTORY_EVENT_TYPES.map(() => '?').join(',');
  const outer = order === 'desc' ? 'DESC' : 'ASC';
  const compareDesc = (a, b) => (a.timestamp !== b.timestamp ? (a.timestamp > b.timestamp ? -1 : 1) : b.id - a.id);
  const compareOuter = outer === 'DESC' ? compareDesc : (a, b) => -compareDesc(a, b);

  // Evaluate each block's 3 arms unsplit using json_each(?) so a single block
  // with 15,000+ agentIds uses 1 bind parameter per arm instead of 15,000.
  const candidates = new Map();
  for (const block of usable) {
    const idsJson = JSON.stringify([...new Set(block.agentIds)]);
    const range = `${block.to ? ' AND timestamp < ?' : ''}${block.from ? ' AND timestamp >= ?' : ''}`;
    const rangeParams = [];
    if (block.to) rangeParams.push(block.to);
    if (block.from) rangeParams.push(block.from);

    const arm0 = store.db.prepare(
      `SELECT id, timestamp FROM events
        WHERE type IN (${typePh}) AND from_id IN (SELECT value FROM json_each(?))${range}
        ORDER BY timestamp DESC, id DESC LIMIT ?`
    ).all(...CHAT_HISTORY_EVENT_TYPES, idsJson, ...rangeParams, limit);

    const arm1 = store.db.prepare(
      `SELECT events.id, events.timestamp FROM (
         SELECT event_id FROM recipients
          WHERE agent_id IN (SELECT value FROM json_each(?))${range}
          ORDER BY timestamp DESC, event_id DESC LIMIT ?
       ) r
       CROSS JOIN events ON events.id = r.event_id
        WHERE 1${range}
        ORDER BY events.timestamp DESC, events.id DESC LIMIT ?`
    ).all(idsJson, ...rangeParams, limit, ...rangeParams, limit);

    const arm2 = store.db.prepare(
      `SELECT id, timestamp FROM events
        WHERE type IN (${typePh}) AND agent_id IN (SELECT value FROM json_each(?))${range}
        ORDER BY timestamp DESC, id DESC LIMIT ?`
    ).all(...CHAT_HISTORY_EVENT_TYPES, idsJson, ...rangeParams, limit);

    for (const row of [...arm0, ...arm1, ...arm2]) {
      candidates.set(row.id, row);
    }
  }

  const picked = [...candidates.values()].sort(compareOuter).slice(0, limit);
  if (!picked.length) return [];
  const pickPh = picked.map(() => '?').join(',');
  const rows = store.db.prepare(
    `SELECT ${store._EVTE} FROM events e
      WHERE e.id IN (${pickPh})
      ORDER BY e.timestamp ${outer}, e.id ${outer}`
  ).all(...picked.map(r => r.id));
  // The recipient arm reads every addressed type; the page drops non-chat rows.
  return FleetStore.hydrateEvents(rows.filter(row => CHAT_HISTORY_EVENT_TYPES.includes(row.type)));
}

test('queryChatHistoryBlocks handles >40,000 agent variables and >200 blocks (>600 UNION arms) with byte-identical results and indexed plans', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-fleet-block-bounds-'));
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false });
  const db = store.db;
  const prepare = db.prepare.bind(db);
  try {
    const insertEvent = db.prepare(
      'INSERT INTO events (type, timestamp, from_id, text, metadata, task_id, agent_id) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );
    const insertRecip = db.prepare(
      'INSERT INTO recipients (event_id, agent_id, timestamp, read) VALUES (?, ?, ?, 0)'
    );

    const seedTx = db.transaction(() => {
      // Seed sender, recipient, and actor events across a wide range of agent indices,
      // including equal-timestamp ties to exercise deterministic (timestamp, id) tie-breaking.
      for (let i = 0; i < 60; i += 1) {
        const ts = `2026-07-${String(10 + Math.floor(i / 3)).padStart(2, '0')}T12:00:${String(i % 20).padStart(2, '0')}.000Z`;
        const agentIdx = i * 240; // spans 0 .. 14,160 across 500-ID chunks and 220 blocks
        if (i % 3 === 0) {
          const info = insertEvent.run('chat', ts, `fleet:agent-${agentIdx}`, `msg-${i}`, null, null, null);
          insertRecip.run(info.lastInsertRowid, 'fleet:outside-recipient', ts);
        } else if (i % 3 === 1) {
          const info = insertEvent.run('chat', ts, 'fleet:outside-sender', `msg-${i}`, null, null, null);
          insertRecip.run(info.lastInsertRowid, `fleet:agent-${agentIdx}`, ts);
        } else {
          insertEvent.run('activity', ts, null, `act-${i}`, null, null, `fleet:agent-${agentIdx}`);
        }
      }
    });
    seedTx();

    // Case 1: Single block with 15,000 agents (45,000 agent bind variables across 3 arms).
    const singleHugeBlock = [{
      agentIds: Array.from({ length: 15_000 }, (_, i) => `fleet:agent-${i}`),
      from: '2026-07-01T00:00:00.000Z',
      to: '2026-08-01T00:00:00.000Z',
    }];

    // Case 2: 220 blocks (= 660 UNION arms, exceeding SQLite's 500 compound-SELECT limit)
    // and 200 agents per block (= 44,000 agent bind variables across blocks, exceeding 32,766).
    const manyBlocks = Array.from({ length: 220 }, (_, b) => ({
      agentIds: Array.from({ length: 200 }, (__, j) => `fleet:agent-${b * 70 + j}`),
      from: b % 2 === 0 ? '2026-07-01T00:00:00.000Z' : '2026-07-12T00:00:00.000Z',
      to: b % 3 === 0 ? '2026-07-28T00:00:00.000Z' : null,
    }));

    for (const blocks of [singleHugeBlock, manyBlocks]) {
      for (const order of ['desc', 'asc']) {
        for (const before of [null, '2026-07-20T00:00:00.000Z']) {
          const expected = oracleQueryChatHistoryBlocks(store, { blocks, before, limit: 25, order });
          assert.ok(expected.length > 0, 'oracle must return seeded rows');

          let candidateBatchCount = 0;
          db.prepare = sql => {
            const stmt = prepare(sql);
            return {
              all(...args) {
                assert.ok(
                  args.length <= 8000,
                  `batch args (${args.length}) exceeded 8000 bind budget`,
                );
                if (sql.includes('UNION')) {
                  const details = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(row => row.detail);
                  for (const index of ['idx_events_from', 'idx_recipients_agent_ts', 'idx_events_agent']) {
                    assert.ok(
                      details.some(detail => detail.includes(`USING INDEX ${index} (`)),
                      `missing ordered ${index}:\n${details.join('\n')}`,
                    );
                  }
                  assert.ok(
                    !details.some(detail => /idx_events_type(?:_id)?\b/.test(detail)),
                    `history must not scan by type:\n${details.join('\n')}`,
                  );
                  candidateBatchCount += 1;
                }
                return stmt.all(...args);
              },
            };
          };

          let actual;
          try {
            actual = store.queryChatHistoryBlocks({ blocks, before, limit: 25, order });
          } finally {
            db.prepare = prepare;
          }

          assert.ok(candidateBatchCount > 1, `expected multi-batch execution, got ${candidateBatchCount}`);
          assert.deepEqual(actual, expected);
        }
      }
    }
  } finally {
    db.prepare = prepare;
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('queryChatHistory handles >20,000 agents without exceeding SQLite variable limits', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-fleet-history-agents-bounds-'));
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false });
  const db = store.db;
  try {
    const insertEvent = db.prepare(
      'INSERT INTO events (type, timestamp, from_id, text, metadata, task_id, agent_id) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );
    const insertRecip = db.prepare(
      'INSERT INTO recipients (event_id, agent_id, timestamp, read) VALUES (?, ?, ?, 0)'
    );

    const seedTx = db.transaction(() => {
      for (let i = 0; i < 45; i += 1) {
        const ts = `2026-07-${String(10 + Math.floor(i / 2)).padStart(2, '0')}T15:00:${String(i % 15).padStart(2, '0')}.000Z`;
        const agentIdx = i * 480; // spans 0 .. 21,120 across 4,000-ID chunks
        const meta = JSON.stringify({ seq: i });
        if (i % 2 === 0) {
          const info = insertEvent.run('chat', ts, `fleet:flat-${agentIdx}`, `flat-sent-${i}`, meta, null, null);
          insertRecip.run(info.lastInsertRowid, 'fleet:other', ts);
        } else {
          const info = insertEvent.run('chat', ts, 'fleet:other', `flat-recv-${i}`, meta, null, null);
          insertRecip.run(info.lastInsertRowid, `fleet:flat-${agentIdx}`, ts);
        }
      }
    });
    seedTx();

    const agents = Array.from({ length: 22_000 }, (_, i) => `fleet:flat-${i}`);
    // Build the matching minimal agent subset that actually owns seeded events so we can
    // compare against the unchunked single-SQL path in queryChatHistory.
    const activeAgents = Array.from({ length: 45 }, (_, i) => `fleet:flat-${i * 480}`);

    for (const order of ['desc', 'asc']) {
      for (const before of [null, '2026-07-22T00:00:00.000Z']) {
        const expected = store.queryChatHistory({ before, agents: activeAgents, limit: 20, order });
        const actual = store.queryChatHistory({ before, agents, limit: 20, order });
        assert.equal(actual.length, 20);
        assert.deepEqual(actual, expected);
      }
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('each block arm paginates equal timestamps by numeric event ID', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-tied-blocks-'));
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const timestamp = '2026-01-01T00:00:00.000Z';
  const add = store.db.prepare('INSERT INTO events (type, timestamp, from_id, agent_id) VALUES (?, ?, ?, ?)');
  const address = store.db.prepare('INSERT INTO recipients (event_id, agent_id, timestamp) VALUES (?, ?, ?)');
  for (let i = 0; i < 15; i++) {
    const id = add.run('chat', timestamp, 'fleet:sender', 'fleet:actor').lastInsertRowid;
    address.run(id, 'fleet:recipient', timestamp);
  }
  const expected = store.db.prepare("SELECT id FROM events WHERE from_id = 'fleet:sender' ORDER BY id DESC").all().map(row => row.id);
  for (const agent of ['fleet:sender', 'fleet:actor', 'fleet:recipient']) {
    const ids = [];
    let last;
    for (let i = 0; i < 5; i++) {
      const page = store.queryChatHistoryBlocks({
        blocks: [{ agentIds: [agent] }], limit: 4, order: 'desc', continuation: true,
        before: last?.timestamp, beforeId: last?.id,
      });
      ids.push(...page.map(row => row.id));
      if (page.length < 4) break;
      last = page.at(-1);
    }
    assert.deepEqual(ids, expected, agent);
  }
});
