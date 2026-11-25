# Sandbox branch push hooks

`node bin/install-sandbox-push.mjs <repository>` adds background sandbox pushes
to a repository's `post-commit` and `reference-transaction` shell hooks. It
preserves the existing hook bodies, arguments, transaction input and exit
behavior. Repeating installation updates the marked block rather than adding
another caller. Repositories without a sandbox **push** destination are left
alone. Non-shell or disabled existing hooks produce an installation failure
instead of being overwritten or enabled.

The daemon calls the same installer when preparing a linked repository. Hooks
are shared by linked worktrees; a relative `core.hooksPath` is made absolute
against the primary checkout so new worktrees use that same directory. No
system Git configuration or Git templates are changed. An independently created
repository is covered when it is linked through the daemon or explicitly
installed with the command above.

The worker pushes changed `refs/heads/*` tips to remotes whose actual push URLs
name the `tlda-sandbox` organization on GitHub. It ignores tags, deleted refs,
detached commits and internal project refs. Committed ref transactions cover
ordinary commits, fast-forward landings and `commit-tree`/`update-ref` changes.
Post-commit also invokes the worker; duplicate attempts for the same tip are
serialized by a lock in the common Git directory. Queued events for a ref use
its current local tip when they run, and a deleted local branch is skipped.
Network operations run in a detached child
with all standard streams redirected; the hook does not wait for a push or
change the commit's exit status.

An existing sync retains exclusive ownership of its destination refs. Before
installing alongside one, record every exact destination or trailing-star
namespace in that remote's repository-local Git configuration, for example:

```sh
git -C <repository> config --local --add remote.sandbox.tldaSandboxPushExclude refs/heads/main
git -C <repository> config --local --add remote.sandbox.tldaSandboxPushExclude 'refs/heads/legacy/*'
```

Include destination aliases created by the existing sync, as well as its input
branches. Exclusions belong to the particular remote, not every sandbox remote
in the repository. The new worker does not change existing sync policies.

Authentication uses the provisioned sandbox GitHub App. Its installation is
discovered by owner, and the short-lived token is passed only through the Git
child's environment. The credential directory defaults to
`~/.config/tlda/credentials/agents/github`; `TLDA_GITHUB_CREDENTIAL_DIR` selects
an existing alternative. There is no personal-login, SSH-agent or token-cache
dependency.

The common Git directory's `sandbox-push.log` records UTC observation times,
repository, remote, destination ref, commit, push results and failures. A
legacy-owned ref is logged as skipped before authentication or network work.
Diverged branches, including `main`, fail with Git's refusal inline: the worker
never force-pushes, merges, deletes refs or retries a failed push.
After a rejected push, it reads the remote tip once. An exact match to the
requested commit is recorded as pushed; a different or unreadable remote tip
remains a failure with both observations inline.
