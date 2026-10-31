# Proposal: absorb the receiver's loopback peer gate into `main`

## the-proposal

**The running preview-copy receiver is not the one in this repository.** On the
iMac, `role-deploy.mjs` applies an operator-supplied patch at deploy time — the
"receiver overlay" — pinned by SHA-256 and restricted to a declared file list.
It shows up as two modified files in the deployed checkout's `git status`:
`server/routes/preview-copy.mjs` and its test. **The proposal is to move what it
does into `main` and retire it.**

### what the two versions differ on

`main` resolves the receiver's bind address from one place and fixes the peer
check:

```js
host: env.FLY_PRIVATE_IP || ''
// …
createPreviewCopyReceiver({ staticDir, secret, log })   // isPeer defaults to isFlyPrivate
```

`isFlyPrivate` accepts an address only if it begins with `fdaa:`, Fly's 6PN
prefix. The overlay adds one fallback and one selection:

```js
host: env.TLDA_PREVIEW_COPY_HOST || env.FLY_PRIVATE_IP || ''

function peerCheckFor(host) {
  return isLoopbackPeer(host) ? isLoopbackPeer : isFlyPrivate
}

createPreviewCopyReceiver({ staticDir, secret, log, isPeer: peerCheckFor(host) })
```

**`main` never reads `TLDA_PREVIEW_COPY_HOST` at all** — there is no reference to
it anywhere in `server/`, `cli/`, `bin/` or `shared/`. The iMac role sets it to
`127.0.0.1`. So on `main` the iMac's receiver would refuse to start, and with a
host forced in it would refuse every loopback copy; under the overlay the
listener binds loopback and the peer check follows the bind.

### what `main` would need

Three small changes, all in `server/routes/preview-copy.mjs`:

1. read `TLDA_PREVIEW_COPY_HOST` ahead of `FLY_PRIVATE_IP` in
   `previewCopyReceiverConfig`;
2. add `isLoopbackPeer`, the counterpart to the existing `isFlyPrivate`;
3. choose the peer check from the address actually bound, rather than defaulting
   it — the overlay's `peerCheckFor`.

`startPreviewCopyReceiver`'s refusal-without-a-host stays as it is: it is the
right failure and it is why the posture holds.

### what retires with it

The overlay itself, its SHA-256 pin, its declared-file restriction, the
re-apply-and-verify step inside `role-deploy.mjs`, and the two permanently
modified files in the deployed checkout. **That last one is the real prize.**
`~/work/tlda/AGENTS.md` opens on it: *"when nobody can say which copy is which,
no check proves anything."* Tonight that cost three wrong conclusions, each
reported to Skip as the state of his system:

- our role script is two days behind the one running, so two of us told him the
  assembler had never run;
- the three preview environment values we were preparing to add were already set;
- and a functional difference in a **security gate** lives outside git, which is
  why a correct reading of the source contradicted the box.

A reader cannot find any of these by reading the repository, which is the
property that makes them expensive.

### the risk, which is the part worth arguing about

**The question is whether a loopback peer check is safe in a tree that also
deploys to Fly.** My reading is that it is, for a reason that is structural
rather than a promise: **the peer check follows the bind, and the bind is the
primary gate.** On Fly, `TLDA_PREVIEW_COPY_HOST` is unset, the host resolves to
`FLY_PRIVATE_IP`, that is not loopback, and `isFlyPrivate` stays selected. The
two cannot drift apart, because one is computed from the other.

The case that would be wrong is `TLDA_PREVIEW_COPY_HOST=127.0.0.1` set on a Fly
box. Then the listener binds loopback — reachable only from that machine, not
from the 6PN network or the internet — and accepts loopback peers. So the
failure mode is "a process already on that machine can post a copy", not
"anything off-box can". The shared secret still gates it in both cases.

**The residual risk is therefore local-process trust**, and it differs by box: on
the iMac every local process is Skip's own, and on a Fly machine the only local
processes are the app's. Neither is a multi-tenant host. **That is the judgement
to make, and it is Skip's rather than mine** — it is a peer-authentication
decision, not a repair.

### what this does not touch

Nothing here changes the secret check, the archive limits, the member-path
rules, or the swap. It changes which address the receiver binds and which family
of peers it trusts, and only that.

**Built as a review candidate, not yet landed or deployed.** The receiver
retirement and the source change deploy in that order, because the old
installed receiver coordinates the first deploy and can only apply its
overlay to a candidate whose receiver files do not yet carry the loopback
change: first a main whose `role-deploy.mjs` no longer applies or pins an
overlay (deployed by the old receiver, which installs the new receiver
from that candidate), then remove `receiverOverlay` from `deploy.json`,
then the main whose receiver files carry the loopback change in source
(`Accept a loopback peer for same-host preview copies`). The new receiver
refuses a `deploy.json` still naming `receiverOverlay` at load, builds
candidates from source alone with a clean stamp, and on that second deploy
requires the candidate's receiver files to be byte-identical to the
overlaid copies before anything stops. Each refusal in that sequence
happens before anything stops. One consequence to accept with it: after
retirement, a forced push to a revision whose receiver predates the
loopback change is refused, because without the overlay it could not bind
the loopback receiver this role uses — pre-loopback revisions stop being
deployable rollback targets on the iMac role. Until the candidate is
landed and deployed, the overlay still works and `role-deploy.mjs` on the
iMac still re-applies and re-verifies it across a deploy, so there is no
outage pressure behind this.
