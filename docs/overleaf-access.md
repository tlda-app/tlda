# Existing Overleaf Git access

Resolve the requested source checkout and Overleaf project ID before any Git
operation. Use a credential-free HTTPS URL on `git.overleaf.com`; do not dump
remote configuration that might contain embedded credentials.
Keep Overleaf as a secondary remote. Do not change the primary remote, upstream
tracking, or default push destination to Overleaf; use an explicit destination.

[Overleaf's Git authentication documentation](https://docs.overleaf.com/integrations-and-add-ons/git-integration-and-github-synchronization/git-integration/git-integration-authentication-tokens)
specifies username `git` and a Git token. In a Keychain-only runtime, prefer the
existing standard helper, selected for this invocation without changing the
persistent Git configuration:

```sh
GIT_TERMINAL_PROMPT=0 git \
  -c credential.helper= \
  -c credential.https://git.overleaf.com.helper=osxkeychain \
  -c credential.https://git.overleaf.com.username=git \
  ls-remote https://git.overleaf.com/PROJECT_ID
```

macOS may show an Allow dialog for the existing Keychain item. While that dialog
is pending, report **pending OS consent**, not missing or rejected credentials.
Do not replace or recreate the item, change its security settings, or terminate
the helper merely because consent is taking time. A completed denial is distinct
from a pending dialog. Git's terminal-prompt setting does not dismiss OS consent.

The optional adapter `bin/git-credential-overleaf.mjs`
consumes `OVERLEAF_TOKEN` from the current process, or asks the existing macOS
Keychain helper for service `git.overleaf.com`, account `git`. It returns nothing
for other hosts, protocols or usernames, and ignores store/erase requests.
It does not provision credentials or change Git configuration. It adds environment
token support and read-only helper operations; it need not replace a functioning
standard Keychain route and cannot bypass an OS consent requirement.

### Fenced agent shells

A fenced agent shell's global Git configuration (`GIT_CONFIG_GLOBAL`, written by
`agent-launch/fence.mjs`) runs this adapter with
`--token-file ~/.config/tlda/credentials/overleaf/git-token`, so `git fetch` and
`git ls-remote` to Overleaf need no command-local options there. The same file
sends `https://github.com` requests to `bin/git-credential-github-app.mjs`, which
answers with a short-lived installation token of the agent App assigned to the
repository owner (`shared/github-app.mjs`). No App is assigned to `qtm285`:
publishing the live course site needs Skip's word, so a fenced shell never holds
a token that can push there.

`agent-launch/fence-bin/gh` is first on a fenced shell's PATH. With
`TLDA_FENCED_SHELL=1` it runs gh with the same per-owner App token in `GH_TOKEN`;
elsewhere it execs the next `gh` on PATH with arguments and environment untouched.

Overleaf is fetch-only for agents. Git sends a credential helper the same request
for a fetch and a push, so the adapter reads the Git process that started the
transport and withholds the credential from a push unless `TLDA_PUSH_APPROVAL_ID`
or `OVERLEAF_PUSH_APPROVED` carries a chat reference, the same reference the
pre-push hook requires. If the
process ancestry cannot be read, it withholds the credential.

For an already authorized operation using the adapter, use this command-local route, replacing
the helper path and project placeholder with the actual checked paths:

```sh
GIT_TERMINAL_PROMPT=0 git \
  -c credential.helper= \
  -c 'credential.https://git.overleaf.com.helper=!node /path/to/tlda/bin/git-credential-overleaf.mjs' \
  ls-remote https://git.overleaf.com/PROJECT_ID
```

The empty helper entry excludes unrelated configured helpers for this invocation.
No secret appears in the URL or argv. Never run the credential helper or
`git credential fill` directly in a logged shell: stdout is Git's credential
pipe. Do not enable credential or HTTP tracing. Use only a boolean presence
check for the environment route:

```sh
node -e 'console.log({OVERLEAF_TOKEN_present: Boolean(process.env.OVERLEAF_TOKEN)})'
```

An absent variable does not establish absent credentials. A missing macOS helper
or an inaccessible Keychain means this route is unavailable in this process.
A username prompt with no helper configured means the route was not connected.
Authentication rejection, wrong project, network failure and explicit permission
denial are separate failures; report the observed operation and sanitized error.
Do not create or rotate a token to diagnose them.

For a push, use the same command-local options with the authorized destination
and explicit source/destination refspec. Preserve existing hooks and the approval
reference described in [Overleaf push approval](overleaf-push-approval.md).
The reference belongs to the explicitly approved push, not each commit. A request
to finish the work alone is not permission to push it to Overleaf.
Fetch the destination afterward and compare the requested file contents with
the intended version; a successful push or matching ref alone does not prove
the handoff contents. Website labels, compilation and collaborator visibility
need their own verification and are not established by Git authentication.

`node --test tests/overleaf-credential.test.mjs` exercises dummy credentials and
the Git credential protocol without remote transport. It does not establish
installed helper availability, Keychain accessibility, token validity, project
permissions or publication. After landing, the local owner must exercise the
command above in the actual agent runtime against the resolved project, then
verify the authorized operation's remote contents. No persistent auth change
is required.
