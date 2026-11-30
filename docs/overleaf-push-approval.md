# Overleaf push approval

For existing credentials and command-local Git authentication, see
[Overleaf access](overleaf-access.md). Missing helper configuration is not proof
that no credential exists.

`bin/overleaf-pre-push.mjs` is a Git pre-push helper, installed per repository.
Having the helper in an app checkout does not itself install a hook. It requires
a tlda chat reference for each push to Overleaf or an explicitly classified
coauthor copy. The cited message must explicitly approve pushing that work to
that destination. A request to finish the work is not push approval.

The reference belongs to the push, not its commits:

```sh
TLDA_PUSH_APPROVAL_ID='chat#<approval-message-id>' git push overleaf
```

Replace the placeholder with the id of the actual approval. `#<id>` and a
positive numeric id are also accepted, and so is the same reference in
`OVERLEAF_PUSH_APPROVED`, the name the agent command guard reads. Do not export a default reference in a shell profile.
The helper checks reference syntax, not the message's existence or meaning;
forgery, reuse and approval of individual commits are outside its scope.

The name `overleaf` and the hosts `overleaf.com` and `git.overleaf.com` identify
Overleaf destinations, including an Overleaf URL supplied directly to Git.
Coauthor copies on arbitrary hosts cannot be identified from their URLs alone.
The helper also reads the boolean Git setting
`remote.<name>.tldaApprovalRequired`. That mapping must be established when the
existing remote is integrated. No mapping or hook is installed by this helper.
Ordinary unclassified remotes retain their existing behavior and tracking.

An integrating pre-push hook runs the helper **before** its existing hook, stops
on refusal, then executes the existing hook with the original arguments and
stdin. The helper does not read stdin or change Git config. Do not overwrite an
existing hook. The local test composes the two hooks and verifies both the exact
ref stream and the existing hook's refusal behavior.

Run the isolated command check with:

```sh
node --test tests/overleaf-pre-push.test.mjs
```

This creates disposable local repositories with synthetic text and local bare
remotes. It does not contact Overleaf, push a paper, use credentials, install a
real hook, or change a real remote. Passing it establishes the local helper
behavior, not installation or protection of existing paper repositories.
