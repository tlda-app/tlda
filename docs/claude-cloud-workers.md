# Claude cloud worker integration

The source adapter supports two explicit dispatch modes. It is not wired into
the running notification router, and its provider executors are injected. Its
contract tests use mocked provider responses and a real isolated fleet store;
they do not establish collaborator account access or cloud execution.

- `cli`: queue a follow-up in a configured existing conversation with the
  [official CLI](https://code.claude.com/docs/en/claude-code-on-the-web#send-follow-ups-from-the-cli).
  The executor receives a configured isolated account context, argument array
  and stdin. It must use that account's authorized login without shell
  interpolation or inheriting another collaborator's credentials. Successful
  output proves queue acceptance; replies return through TLDA tools.
- `routine`: call the documented
  [routine fire API](https://platform.claude.com/docs/en/api/claude-code/routines-fire)
  with a configured routine and secret reference. It creates a fresh session,
  using the owner's Claude Code subscription. It does not resume the previous
  conversation. The provider has no idempotency key.

Each collaborator has a distinct canonical fleet identity and account context
or routine/token reference. The notification caller supplies the recipient and
canonical event ID after ordinary notification-policy selection. Message text
cannot select a provider, account, endpoint or session.

## Durable state

Before provider I/O, `claimHostedDispatch` atomically records the recipient's
claim in the existing canonical event metadata. Repeated notifications replay
that record. Claims survive restarts and transport-operation cache pruning.
A crash after claiming, a malformed success response, or a transport failure
leaves acceptance uncertain; the adapter does not automatically send again.
A changed configured route cannot silently re-fire the old event. Reconcile
uncertain sends with the account's session record before authorizing another
canonical dispatch.

An accepted provider response records its session link and `queued` or
`started` state. Neither marks mail read, claims that the assistant executed,
or closes a task. A routine rate refusal records its supplied retry window;
it does not schedule an automatic retry.

The executing assistant's `checkpointHostedTask` checks the current task owner,
the event's task ID and its accepted dispatch claim. It claims the task for that
run, stores bounded checkpoints/results in existing task metadata and records
the transition in existing task history atomically. An unfinished run prevents
another run taking that task. Results remain on the open task until the normal
review/completion route closes it. Canonical reply request IDs provide reply
deduplication independently of provider dispatch.

## Private runtime setup

Keep TLDA private. In an Anthropic-hosted runtime, install tools in the cached
setup, but establish networking on session startup/resume: the
[environment cache](https://code.claude.com/docs/en/cloud-environments)
preserves files rather than background processes. Do not cache an enrolled
tailnet node into a reusable image. Kernel TUN privileges and Tailscale control
connectivity through the outbound proxy require an actual environment check.
[Userspace Tailscale](https://tailscale.com/docs/concepts/userspace-networking)
is a candidate when TUN is unavailable; its runtime client must explicitly use
the local proxy.

Use runtime MCP configuration for the private path. Claude.ai connector traffic
uses Anthropic's separate infrastructure and does not inherit the VM's tailnet
connection. `scripts/hosted-mcp-bridge.mjs` is the scoped stdio bridge: Claude
Code's `initialize` handshake is answered locally, and `tools/list` and
`tools/call` go to `/mcp/hosted` under the injected binding. It takes the same
variables as the [finite client](cloud-fleet-workers.md) and confirms
`hosted_binding` before every tool call:

```sh
claude mcp add tlda --scope local \
  -e NODE_USE_ENV_PROXY=1 \
  -e TLDA_FLEET_SERVER="$TLDA_FLEET_SERVER" \
  -e TLDA_HOSTED_RECIPIENT="$TLDA_HOSTED_RECIPIENT" \
  -e TLDA_HOSTED_THREAD_ID="$TLDA_HOSTED_THREAD_ID" \
  -e TLDA_HOSTED_TOKEN="$TLDA_HOSTED_TOKEN" \
  -- node scripts/hosted-mcp-bridge.mjs
```

`claude mcp add` requires `KEY=value` and stores the values, including the
token, in the session's local Claude Code configuration. With a proxy configured and no `NODE_USE_ENV_PROXY=1`, the bridge exits at
startup and Claude Code reports only a closed connection. A connected bridge
proves the binding; it does not prove the session is woken for new mail.
A successful shell request does not prove MCP connectivity. A documented
alternative is a
[self-hosted runner](https://code.claude.com/docs/en/self-hosted-environments)
on an existing tailnet host, with organization approval and per-owner runtime
state. No public ingress is required for that design.

## Activation checklist

1. Confirm the collaborator's seat, organization cloud-session settings and
   chosen environment. Obtain explicit authorization for any server-held
   account login, trigger token, runner secret or tailnet enrollment.
2. Provision distinct fleet bindings through the existing approved mechanism;
   keep secrets out of source, prompts and logs. Decide the runtime MCP transport
   and verify its protocol compatibility before enabling notifications.
3. Supply the approved CLI/routine executors and connect the adapter at the
   existing notification-policy boundary. Preserve other provider routes.
4. Verify actual MCP inbox, reply, source revision and native view image reads
   under that collaborator's own seat and private runtime network. Check a wrong
   binding and broken private route as refusal controls.
5. Send a second event after the first turn ends. Verify same-conversation
   continuation for CLI mode, or a distinct fresh run with restored TLDA task
   state for routine mode. Repeat after idle recovery and VM/runner replacement,
   checking reconnect, claims, checkpoints and duplicate suppression.

Until these live gates are exercised, provider acceptance, private connectivity,
automatic continuation and seat usage remain unverified.
