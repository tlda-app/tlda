# Opt-in owner-controlled labels

**These are unverified labels, not authenticated OpenAI conversation identities.**
The existing owner bearer authorizes the request. `openai/session` is supplied by
the caller and has no provider attestation. Anyone holding that bearer can select
another same-owner member's label or invent new labels. There is no same-owner
conversation isolation. Revocation blocks the exact selector only; a bearer
holder can use a fresh label while capacity remains. Activation requires explicit
acknowledgment of these limitations and separate action-time approval.

The feature is absent/off by default. A reviewed `hostedEvents` configuration may
add the following alongside its unchanged namespace, callback origins and bindings:

```yaml
ownerLabelEnrollment:
  enabled: true
  templateRecipientId: fleet:existing-codex-worker
  maxMembers: 50
```

The template must already be an explicit OpenAI binding for the approved owner.
No token value is accepted here: each label inherits that binding's owner,
`tokenEnv` reference, document/fleet read permissions and chat destination scope
exactly. `maxMembers` defaults to 50 and accepts integers from 1 through 10000.
The cap is a backstop against runaway enrollment, not a working limit: one
person's ChatGPT should hold one label, and a deployment that approaches its
cap is enrolling labels it should not.
The owner is not chosen by request content. Other owners cannot enroll through
this policy. Missing/invalid bearer, malformed selector, conflicting explicit
thread, inactive template or exhausted cap fails closed.

On an otherwise valid authenticated MCP request carrying a new selector and an
account (`_meta["openai/subject"]`, below) that holds no label yet, the
existing fleet SQLite worker atomically creates one `chatgpt-<24 hex digest>`
agent. The digest includes namespace, owner and the full selector digest. Its
canonical mandatory direct/group delivery subscriptions are seeded in the same
transaction, so roster registration also supports ordinary inbound delivery. The
`fleet:chatgpt-<24 hex digest>` ID pattern is reserved: explicit hosted bindings
cannot occupy it, including after restart or under another owner. Its
stable opaque route key is `owner-label-<full digest>`; it is not a provider
conversation or session ID. Registry creation makes the member visible in the
ordinary roster. `hosted_binding` reports
`identity_trust: unverified-owner-controlled-label` and `selector_fingerprint`.
Existing explicit bindings and their result fields are unchanged.

### One label per ChatGPT account

A label follows the ChatGPT account that uses it, not one conversation. When a
call carries `_meta["openai/subject"]`, its SHA-256 is the label's account: every
conversation of that account reaches the same recipient, with the same route
key, inbox and subscriptions. The account is caller-supplied and unverified,
exactly like `openai/session`; the bearer still authorizes the owner, and a
bearer holder can still select any label. Conversations of one account that are
open at the same time share that one inbox. A label is created only for an
account that has none. A call without `openai/subject` creates no agent: it
reaches a label its conversation already has (a configured member, or one
enrolled before accounts were recorded), and is otherwise refused with HTTP 403
and a JSON-RPC error (`data.rejection: "missing-account"`). Its message, shown
to the person on the ChatGPT side, says in plain words that the session did not
identify its account and what they can do (use a conversation already linked to
tlda, or start one where the connector is on); the missing field is named only
in the logged denial (`missing`). Discovery and `tools/list` without it work as
before and create nothing. `hosted_binding` reports
`account_fingerprint` when the label has an account.

A label enrolled before accounts were recorded adopts the account of its own
conversation's next call that carries one. A conversation already tied to one
account cannot be claimed by another (`owner-label-conflict`). One account holds
at most one label. An account is never locked out by its label's death or
revocation: the dead label stays as it is, and the account's next call enrolls a
fresh label and moves the account to it, including from the dead label's own,
tombstoned, conversation. Without an account, a tombstoned conversation stays
refused.

To move an account to another live label of the same owner and template, after
its current label has recorded it:

```sh
node scripts/hosted-owner-label-account.mjs --db <fleet.db> --namespace <ns> \
  --from fleet:chatgpt-<current> --to fleet:chatgpt-<target>           # dry run
node scripts/hosted-owner-label-account.mjs --db <fleet.db> --namespace <ns> \
  --from fleet:chatgpt-<current> --to fleet:chatgpt-<target> --apply
```

It moves only the account record; both agents, their inboxes and route keys stay
as they are. A running server keeps the old mapping in memory until it restarts.

The `hosted_owner_labels` table in the existing database is both the durable
mapping and enrollment audit: it records namespace, owner, selector digest,
recipient, template snapshot, creation time and revocation time. Registration
also uses the existing registry/event path. No raw selector, bearer secret,
provider call or credential generation is added. An immediate SQLite transaction
enforces uniqueness and the cap across concurrent requests/connections. Identifier
or name collisions refuse enrollment rather than taking over an existing agent.

The cap counts all enrolled selectors, including revoked entries, per owner and
namespace. There is no automatic deletion or recycling. On startup,
`hostedEvents.rehydrate()` (`server/lib/hosted-events.mjs`) preloads all
non-revoked matching `hosted_owner_labels` rows into memory before serving, so
outbound notifications work immediately after a server restart without waiting
for an inbound selector request. Changing the stored template's settings refuses
reuse instead of silently widening an existing label's scope. Disabling the policy or removing/deactivating its
template prevents dynamic label access. Existing explicit bindings remain usable.

Use the existing agent removal/death path to revoke a member. Both `markDead`
and dead-agent upserts permanently tombstone its exact selector. This includes
automated death marking, not just manual removal. Ordinary revival does not
clear that tombstone; this feature provides no automatic reauthorization path.
Do not delete audit rows to reclaim slots: that would remove revocation evidence.

Before activation, independently review the selected template's existing owner,
credential reference and every scope; obtain acknowledgment of the trust text
above; select the cap; and use an approved configuration transition. Guarded
imac-role apply accepts an isolated `hostedEvents.ownerLabelEnrollment` delta:
all existing bindings, callback settings and unrelated role settings must remain
identical. Mixed changes are refused. Existing installed-config drift checks,
source race checks, full readback and rollback still apply. Review with
`tlda config apply --only imac-role --from /private/path/reviewed-server.yaml --dry-run`
before a separately approved actual apply; do not bypass the guard with direct edits.
This source change edits no deployment configuration and enrolls no real label.

Run `node --test server/lib/hosted-openai-routing.test.mjs` for isolated HTTP,
database, authentication, concurrency, cap, persistence and revocation checks.
These tests use synthetic selector strings and temporary databases, never a real
owner connection. Operator acceptance must distinguish stored enrollment from
actual provider transport delivery and must not claim conversation attestation.
