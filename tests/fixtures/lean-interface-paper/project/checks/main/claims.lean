-- Lean companion for the synthetic note on adding zero. Lean core only.
namespace Claims

-- A named external input: taken from elsewhere, not proved here.
axiom borrowed_lemma : ∀ n : Nat, n + 0 = n

-- ---- \ref{thm:exact} ----
-- > Adding zero to any natural number leaves it unchanged.
theorem exact (n : Nat) : n + 0 = n := borrowed_lemma n

-- ---- \ref{thm:partial} ----
-- > Every natural number is at most its successor.
theorem partial_claim (n : Nat) : n ≤ n + 1 := by
  sorry

end Claims
