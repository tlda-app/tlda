#!/usr/bin/env node
// Move a ChatGPT account from one owner label to another, so that account's
// conversations reach the label it is moved to. An owner label records its
// account (openai/subject) the first time its own conversation calls with one;
// this moves that record, nothing else: no agent, inbox, subscription, route
// key or tombstone changes. A dry run is the default.
//
//   node scripts/hosted-owner-label-account.mjs --db <fleet.db> --namespace <ns> \
//     --from fleet:chatgpt-<from> --to fleet:chatgpt-<to> [--apply]
//
// A running server keeps the account's old label in memory until it restarts,
// so apply this immediately before a restart.
import Database from 'better-sqlite3'
import { isDeepStrictEqual } from 'node:util'
import { pathToFileURL } from 'node:url'

const short = hash => hash ? hash.slice(0, 12) + '…' : 'none'

export function moveOwnerLabelAccount(db, { namespace, from, to, apply = false }) {
  return db.transaction(() => {
    const row = id => db.prepare('SELECT namespace, owner, selector_hash, account_hash, recipient_id, template_json, revoked_at FROM hosted_owner_labels WHERE recipient_id = ?').get(id)
    const agent = id => db.prepare('SELECT id, friendly_name, dead FROM agents WHERE id = ?').get(id)
    const source = row(from), target = row(to)
    const state = { from: source ? { recipient: from, namespace: source.namespace, owner: source.owner, account: short(source.account_hash), revoked: !!source.revoked_at, dead: !!agent(from)?.dead } : { recipient: from, row: 'absent' },
      to: target ? { recipient: to, namespace: target.namespace, owner: target.owner, account: short(target.account_hash), revoked: !!target.revoked_at, dead: !!agent(to)?.dead, name: agent(to)?.friendly_name ?? null } : { recipient: to, row: 'absent' } }
    const refuse = reason => { const error = new Error(`${reason}; nothing changed. Observed: ${JSON.stringify(state)}`); error.state = state; throw error }
    if (!source || !target) refuse('both recipients must be owner labels')
    if (source.namespace !== namespace || target.namespace !== namespace) refuse(`both labels must be in namespace ${namespace}`)
    if (source.owner !== target.owner) refuse('both labels must belong to one owner')
    if (source.revoked_at || target.revoked_at || !agent(from) || !agent(to) || agent(from).dead || agent(to).dead) refuse('both labels must be live')
    if (!isDeepStrictEqual(JSON.parse(source.template_json), JSON.parse(target.template_json))) refuse('both labels must carry the same template, so the account keeps its scope')
    if (!source.account_hash) refuse(`${from} has no account recorded yet; its conversation records one on its next call that carries openai/subject`)
    if (target.account_hash) refuse(`${to} already holds another account`)
    if (apply) {
      db.prepare('UPDATE hosted_owner_labels SET account_hash = NULL WHERE recipient_id = ?').run(from)
      db.prepare('UPDATE hosted_owner_labels SET account_hash = ? WHERE recipient_id = ?').run(source.account_hash, to)
    }
    return { changed: apply, wouldChange: !apply, account: short(source.account_hash), state }
  }).immediate()
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2), value = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
  const options = { db: value('--db'), namespace: value('--namespace'), from: value('--from'), to: value('--to'), apply: args.includes('--apply') }
  const missing = ['db', 'namespace', 'from', 'to'].filter(key => !options[key])
  if (missing.length) { console.error(`hosted-owner-label-account: missing ${missing.map(key => '--' + key).join(', ')}`); process.exit(2) }
  let db
  try {
    db = new Database(options.db, { fileMustExist: true })
    const result = moveOwnerLabelAccount(db, options)
    console.log(`${options.apply ? 'moved' : 'dry run, would move'} account ${result.account} from ${options.from} to ${options.to}. Before: ${JSON.stringify(result.state)}`
      + (options.apply ? '. A running server keeps the old mapping until it restarts.' : '. Rerun with --apply to change it.'))
  } catch (error) {
    console.error(`hosted-owner-label-account: ${options.db}: ${error.message}`)
    process.exitCode = 1
  } finally { db?.close() }
}
