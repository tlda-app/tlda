# Clean-run test of the self-host setup

The test that shows a person with only public repositories can follow
[start-here.md](start-here.md) to their own tlda server on Fly with a Claude
cloud agent answering them in tlda. Testing on an existing environment, tailnet,
Fly organization or a GitHub account with access to the tlda organizations can
hide the gaps this test is for.

## The tester

- A GitHub account that belongs to no tlda organization: its
  [organizations page](https://github.com/settings/organizations) is empty.
- A new Tailscale account: its tailnet has no devices yet.
- A new Fly.io account with no apps.
- A Claude account with Claude Code on the web, with no environment named
  `tlda`.

## The run

1. In a new claude.ai chat, send exactly:

   > Follow docs/start-here.md in tlda-app/tlda.

2. Do only what the chat and then the Claude Code sessions ask. Answer their
   questions; do not look anything up or fix anything yourself.
3. The run ends when an agent replies in tlda to a chat message you sent, or
   when you are stuck and cannot go on.

## What to record

- The time at the start, at the handoff (start-here step 8), when the server
  is deployed, and at the end.
- Every point where you had to ask a question that the guide's questions did
  not cover (the city near you, the Claude sign-in, the address you read tlda
  at), got an error, waited without knowing why, or did anything the
  instructions did not say. Copy the exact message or take a screenshot.
- At the start of each Claude Code session, the lines that begin
  `tlda checkout:`, `tlda tailnet:` and `tlda join:`.
- Whether the deploy used the published image. A source build ("building
  image", several GB) is a failure of this test.
- The address you read tlda at, and whether the starter paper rendered there.
- The output of `/api/build-info` on the server (its `gitSha`).

## Afterwards

Delete the Fly app (`flyctl apps destroy <app>`), the Tailscale auth key and
devices, and the claude.ai environment.
