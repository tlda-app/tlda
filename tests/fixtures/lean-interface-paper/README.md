# Synthetic Lean interface paper

A disposable TeX + Lean project, written for this test only. `project/` is the
project the app seeds through its own API: `main.tex` (cleveref, two claims) and
the Lean companion `checks/main/claims.lean` (Lean core, no Mathlib).

- `thm:exact`: `Claims.exact`, proved from the named external input
  `axiom Claims.borrowed_lemma`.
  Its block carries three `-- uses:` author mappings onto other projects'
  claims, so its interface shows Uses rows that wrap.
- `thm:partial`: `Claims.partial_claim`, proved with `sorry`.

`variants/` holds companion states that replace `checks/main/claims.lean` for
acceptance; they are not part of the seeded project:

- `claims-no-sorry.lean`: `thm:partial` proved by `omega`, no `sorry`.
- `claims-exact-fails.lean`: `thm:exact` does not elaborate (`borrowed_lemma`
  given without its argument).
