#!/usr/bin/env python3
"""Regression tests for lint-typography.py.

Run:  ~/.config/tlda/lint-venv/bin/python server/lib/lint-typography.test.py
Exits non-zero on failure. Pure-regex tests (no spaCy needed for the span logic).
"""
import importlib.util
import os
import sys

_here = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location(
    'lint_typography', os.path.join(_here, 'lint-typography.py'))
lt = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(lt)

_failures = []


def check(name, cond):
    print(('  ok  ' if cond else '  FAIL ') + name)
    if not cond:
        _failures.append(name)


def spans(lines):
    return list(lt._iter_math_spans(lines))


# --- A1 regression: one-line display \[ ... \] with \] at END of line ---
# The anchored DISPLAY_CLOSE only matched \] at line start; after the leading
# \[ is stripped the \] is at the end, so the same-line close was missed and the
# whole span was dropped. It must now be yielded as a single span on its line.
one = spans([r'\[ p = \Pr(A), d = \E[Y] \]'])
check('one-line display yields exactly one span', len(one) == 1)
check('one-line display span is on line 1', one and one[0][0] == 1)
check('one-line display body keeps the comma content',
      one and 'p =' in one[0][1] and ', d =' in one[0][1])
check('one-line display body strips the closing \\]',
      one and '\\]' not in one[0][1])

# Trailing text after the close on the same line must not swallow the span.
one2 = spans([r'\[ a=b \] prose, c=d'])
check('one-line display with trailing prose still yields one span', len(one2) == 1)
check('one-line display excludes relation/comma-like trailing prose',
      one2 and one2[0][1].strip() == 'a=b')

# --- no-regression: multi-line display (\] on its own line) still works ---
multi = spans([r'\[', r'  p = \Pr(A), d = \E[Y]', r'\]'])
check('multi-line display yields one span', len(multi) == 1)
check('multi-line display starts at the open line (1)', multi and multi[0][0] == 1)
check('multi-line display body keeps the content',
      multi and 'p =' in multi[0][1])

# --- no-regression: inline math still detected ---
inl = spans([r'text $x^2$ more $y$ end'])
check('inline math yields two spans', len(inl) == 2)

# --------------------------------------------------------------------------
# Multi-line `$$` display blocks.
#
# A `$$` alone on its line used to fall through to INLINE_MATH_RE, whose
# `\$[^$\n]*\$` alternative matches a bare `$$` as an EMPTY span. So the two
# delimiter lines each yielded '' and the equation between them was never
# scanned: check_comma_splice saw no commas at all. Measured on one equation in
# three layouts before the fix -- same-line `$$`: 1 span with the body;
# multi-line `$$`: 2 empty spans, body absent; multi-line `\[`: 1 span with the
# body. The `\[` variant is the positive control throughout: it flags the same
# content, so a run where it stops flagging means the instrument broke rather
# than the defect being fixed.
# --------------------------------------------------------------------------

EQ = r"W_i'=W-X_i+X_i',\qquad W=W_i'+(X_i-X_i')"


def bodies(lines):
    return [body for _, body in spans(lines)]


def has_equation(lines):
    return any("W_i'=W-X_i" in body for body in bodies(lines))


# The defect itself: the body must reach a span, not two empty delimiter spans.
md = spans(['$$', EQ, '$$'])
check('multi-line $$ yields exactly one span', len(md) == 1)
check('multi-line $$ span starts at the opening delimiter line', md and md[0][0] == 1)
check('multi-line $$ span carries the equation body', has_equation(['$$', EQ, '$$']))
check('multi-line $$ yields no empty span',
      all(body.strip() != '' for body in bodies(['$$', EQ, '$$'])))

# Positive control: the bracket form flags the same content, before and after.
check('bracket display still carries the same equation body',
      has_equation([r'\[', EQ, r'\]']))

# Same-line $$ must keep working -- it was the one layout that did.
check('same-line $$ still carries the equation body', has_equation(['$$' + EQ + '$$']))
check('same-line $$ still yields one span', len(spans(['$$' + EQ + '$$'])) == 1)

# Inline math is untouched by the display change.
check('inline $..$ still yields its body',
      spans(['We have $x=5, y=6$.']) == [(1, 'x=5, y=6')])

# An unmatched `$$` must not swallow the rest of the document into one span.
unm = spans(['$$', EQ, 'prose after, with a comma', 'more prose'])
check('unmatched $$ yields no span at all', len(unm) == 0)
check('unmatched $$ does not capture following prose',
      not any('prose after' in body for body in bodies(
          ['$$', EQ, 'prose after, with a comma', 'more prose'])))

# Several display blocks in one message each get their own span.
many = spans(['$$', EQ, '$$', 'between', '$$', 'a=b, c=d', '$$'])
check('two $$ blocks yield two spans', len(many) == 2)
check('the second $$ block starts at its own opening line',
      len(many) == 2 and many[1][0] == 5)
check('both $$ block bodies are captured',
      len(many) == 2 and "W_i'=W-X_i" in many[0][1] and 'a=b, c=d' in many[1][1])

# Fenced code is not math: a `$$` inside a fence must not open a display block.
fenced = spans(['```', '$$', EQ, '$$', '```'])
check('a $$ block inside a code fence yields no span', len(fenced) == 0)
check('inline math inside a code fence yields no span',
      len(spans(['```', 'cost $x=5, y=6$ here', '```'])) == 0)
check('math after a closed code fence is still scanned',
      has_equation(['```', 'code here', '```', '$$', EQ, '$$']))

# --------------------------------------------------------------------------
# Fence tracking. A fence closes only on the SAME character at the same length
# or longer, with no info string. A boolean toggle fails both ways: ``` inside a
# ```` fence reads as a close, so quoted math is extracted as real math AND the
# real math after the true close is skipped as though it were code.
#
# Each case carries both controls in one fixture: the quoted math inside the
# fence must NOT be found (negative) and the real math after it MUST be
# (positive). A run where the positive control stops firing means the fence
# logic started swallowing everything, which is the failure a negative-only
# test cannot see.
# --------------------------------------------------------------------------

check('``` inside a ```` fence does not close it, and math after does scan',
      spans(['````', '$$', 'quoted, inside', '$$', '```', 'still inside, here',
             '````', '$$', EQ, '$$']) == [(8, EQ)])
check('~~~ inside a ``` fence does not close it, and math after does scan',
      spans(['```', '~~~', '$$', 'quoted, here', '$$', '~~~', '```',
             '$$', EQ, '$$']) == [(8, EQ)])
check('a longer closer closes a shorter fence',
      has_equation(['```', 'code, here', '````', '$$', EQ, '$$']))
check('an info string marks an opening fence, not a close',
      spans(['```python', 'x = 1, y = 2', '```', '$$', EQ, '$$']) == [(4, EQ)])
check('a fence line with an info string never closes a fence',
      len(spans(['```', 'x = 1, y = 2', '```python', '$$', 'quoted, still', '$$'])) == 0)
check('an unclosed fence swallows nothing after it',
      len(spans(['```', '$$', EQ, '$$'])) == 0)
check('a tilde fence hides its own math',
      len(spans(['~~~', '$$', EQ, '$$', '~~~'])) == 0)

# Fences are a property of the RAW line. `strip_comment` removes a TeX `%`
# comment, so a fence line carrying one used to arrive as a bare ``` and close
# the fence early, after which the quoted math below was scanned as real math.
check('a fence line with a TeX comment does not close the fence',
      len(spans(['```', '``` % not a closing fence', '$$', 'quoted, inside', '$$'])) == 0)
check('and real math after the PROPER close is still scanned',
      spans(['```', '``` % not a closing fence', '$$', 'quoted, inside', '$$',
             '```', '$$', EQ, '$$']) == [(7, EQ)])

# Escaped dollars: NOT fixed here, and asserted only as "no worse than before".
# `\$5, and the fee is \$6.` yields one bogus span, `'5, and the fee is \'`,
# because INLINE_MATH_RE treats `\$` as a delimiter. That is a pre-existing
# false POSITIVE, a different defect from the blindness fixed above, and it is
# reported rather than changed here. This pins the count so the display change
# cannot quietly make it worse.
esc = spans([r'The cost is \$5, and the fee is \$6.'])
check('escaped dollars still yield exactly one (pre-existing, bogus) span',
      len(esc) == 1)
# An ESCAPED `\$\$` on its own line is not a display delimiter, so it must not
# open a block and pull the following equation in as math.
check('escaped \\$\\$ lines do not open a display block',
      not has_equation([r'\$\$', EQ, r'\$\$']))

# --------------------------------------------------------------------------
# End-to-end, through check_comma_splice with the real spaCy model: the comma
# in the equation must now be found in every display layout. This is the
# assertion that fails for the actual defect -- the span counts above could be
# satisfied without a finding ever being produced.
# --------------------------------------------------------------------------
try:
    import spacy
    _nlp = spacy.load('en_core_web_sm')
except Exception as exc:  # pragma: no cover - environment without the model
    print('  SKIP  comma-splice findings (spaCy unavailable: %s)' % exc)
    print('        run with ~/.config/tlda/lint-venv/bin/python for this check')
    _failures.append('comma-splice findings were not run (spaCy unavailable)')
else:
    def findings(lines):
        return lt.check_comma_splice(lines, 'probe.qmd', _nlp)

    multi_found = findings(['$$', EQ, '$$'])
    check('multi-line $$ now produces the comma-splice finding',
          len(multi_found) == 1)
    check('multi-line $$ finding names the opening delimiter line',
          len(multi_found) == 1 and multi_found[0]['line'] == 1)
    check('multi-line $$ finding is a comma-splice',
          len(multi_found) == 1 and multi_found[0]['kind'] == 'comma-splice')
    # Positive controls: these flagged before the fix and must still flag.
    check('same-line $$ still produces the finding (positive control)',
          len(findings(['$$' + EQ + '$$'])) == 1)
    check('bracket display still produces the finding (positive control)',
          len(findings([r'\[', EQ, r'\]'])) == 1)
    # And the two layouts that must stay silent.
    check('a fenced $$ block produces no finding',
          len(findings(['```', '$$', EQ, '$$', '```'])) == 0)
    check('an unmatched $$ produces no finding',
          len(findings(['$$', EQ, 'prose after, with a comma'])) == 0)

    # ----------------------------------------------------------------------
    # Regression suite for TeX control-word boundaries, contextual inline lists,
    # braced events/conditions, tuples/arguments, and written connectives.
    # ----------------------------------------------------------------------
    PROOF_EXCERPT = r"""**Lemma 1 (Quadratic offset of a Donsker class).** Under the hypotheses of Lemma F.12, write $\theta=\theta^{\mathrm{ipw}}$, $A=W-(1-W)\theta$ and $D=(1-W)\sqrt e$. Let $\mathcal H=\operatorname{absconv}(\{1\}\cup\mathcal M/B)$, where $B=1\vee\sup_{f\in\mathcal M}\|f\|_\infty$. Then
$$
 E(n\widehat\Xi_n^2)\longrightarrow0,\qquad
 \widehat\Xi_n=\sup_{h\in\mathcal H}P_n\{Ah-(Dh)^2/2\}.
$$

*Proof.* For $a=A,D$, weighting the covering measure by $a^2$ transfers the entropy bound to $a\mathcal M/B$. Its envelope $|a|F/B$ is square integrable since $E(A^2\mid X)=\theta$ and $D^2\le1$. Adjoining $a\in L^2(P)$ and taking absolutely convex hulls gives Donsker classes $A\mathcal H,D\mathcal H$. Thus $S_n=\sup_{h\in\mathcal H}|\sqrt n(P_n-P)(Ah)|$ is tight and $(D\mathcal H)^2$ is Glivenko–Cantelli (van der Vaart and Wellner, 1996, Theorems 2.5.2, 2.10.3 and Lemma 2.10.14).

A nonnegative offset requires $P_n[(Dh)^2]\le2S_n/\sqrt n$ because $E(A\mid X)=0$. Hence $P[(Dh)^2]=o_p(1)$ uniformly over these directions. The same holds for $P[(Ah)^2]$ because $|h|\le1$ and the finite measure $\theta\,dP_X$ is absolutely continuous with respect to $e(1-e)dP_X$. Equicontinuity at zero gives $\sqrt n\,\widehat\Xi_n=o_p(1)$ (Corollary 2.3.12). Finally $0\le\sqrt n\,\widehat\Xi_n\le S_n$, and Hoffmann–Jørgensen (Proposition A.1.5) gives $\sup_n E S_n^3<\infty$ from tightness and $E(|A|^3\mid X)=e+e\theta^2$. This gives convergence in squared mean.

**Lemma 2 (Exact normalization of nonnegative control weights).** Let $\theta=\theta^{\mathrm{ipw}}$ be finite in an i.i.d. design with $0<p=P(W=1)<1$ and $E[(1-W)\theta^2]<\infty$. Let $\mathcal M$ be uniformly bounded and pointwise measurable. Suppose nonnegative control weights $v$ satisfy
$$
 d_n:=\sup_{f\in\mathcal M\cup\{1\}}|P_n[\{W-(1-W)v\}f]|=o_{L^2}(n^{-1/2}),
 \qquad E P_n[(1-W)(v-\theta)^2]\to0.
$$
Rescale $v$ to control total $N_1$, using equal normalized weights if its total is zero on a mixed design and zero weights on empty-arm designs. The resulting weights $\hat\theta$ are nonnegative, exactly normalized on mixed designs, and satisfy $E[n\,\operatorname{imbalance}_{\mathcal M}(\hat\theta)^2]\to0$ and $E C(\hat\theta-\theta)\to0$.

*Proof.* Write $p_n=N_1/n$ and $q_n=P_n[(1-W)v]$. The constant test gives $|q_n-p_n|\le d_n$. On $G_n=\{p_n\ge p/2,\ d_n\le p/4\}$ the multiplier $r=p_n/q_n$ satisfies $r\le2$ and $|r-1|\le4d_n/p$. Each model moment with denominator $n$ changes by at most $B|r-1|q_n\le Bd_n$, with $B=1\vee\sup_{f\in\mathcal M}\|f\|_\infty$. Thus on $G_n$,
$$
 \operatorname{imbalance}_{\mathcal M}(\hat\theta)\le (1+B)d_n/p_n,\qquad
 C(\hat\theta-\theta)\le 2r^2 P_n[(1-W)(v-\theta)^2]/p_n+2(r-1)^2 C(\theta).
$$
The hypotheses and uniform integrability of $C(\theta)$ (Lemma F.6) give both limits on $G_n$. The binomial lower tail and $E(nd_n^2)\to0$ give $\Pr(G_n^c)=o(1/n)$. There the imbalance is at most $2B$ and $C(\hat\theta)\le n$, so the exceptional contributions vanish as well.

**Proof of the existence assertion (Lemma F.12).** A control can lose $e$ from its odds and still have nonnegative weight. Split that allowance into two factors of $\sqrt e$, one in the fit and one in the balance equation. For targets $Ah$ and tests $Dh$ with $h\in\mathcal H$ as in Lemma 1, quadratic balancing with unit dual budget gives $|u_i|\le D_i$ and
$$
 \tfrac12P_nu^2+\sup_{h\in\mathcal H}P_n[(A-Du)h]=\widehat\Xi_n
$$
by Proposition 1.3 (“Sample specialization”) of *The Deterministic Behavior of Balancing Weights*. Now $v=\theta+Du\ge\theta-e\ge0$. The identity $W-(1-W)v=A-Du$ bounds its imbalance $d_n$ in Lemma 2 by $B\widehat\Xi_n$, and its empirical mean squared correction is at most $P_nu^2\le2\widehat\Xi_n$. Lemma 1 gives the two hypotheses of Lemma 2. Its normalized weights therefore give the claim."""

    proof_found = findings(PROOF_EXCERPT.split('\n'))
    proof_snips = [f['snippet'] for f in proof_found]
    check('proof excerpt yields exactly 5 findings', len(proof_found) == 5)
    check('proof excerpt catches Lemma 1 \\longrightarrow0 display',
          any(r'\longrightarrow0' in s for s in proof_snips))
    check('proof excerpt catches inline For $a=A,D$',
          any(s == 'a=A,D' for s in proof_snips))
    check('proof excerpt catches inline classes $A\\mathcal H,D\\mathcal H$',
          any(s == r'A\mathcal H,D\mathcal H' for s in proof_snips))
    check('proof excerpt catches Lemma 2 \\to0 display',
          any(r'd_n:=\sup' in s for s in proof_snips))
    check('proof excerpt catches Lemma 2 proof display',
          any(r'\operatorname{imbalance}' in s for s in proof_snips))
    check('proof excerpt does NOT flag braced event G_n={...}',
          not any('G_n=' in s for s in proof_snips))

    # Positive controls (must flag)
    for label, lines in [
        ('positive control $p=1,\\qquad d=2$', [r'$p=1,\qquad d=2$']),
        ('definition := splice', [r'$a:=1,\qquad b:=2$']),
        ('relation before digit (\\le0, \\ge1)', [r'$a\le0,\qquad b\ge1$']),
        ('arrow before subscript (\\to_P)', [r'$X_n\to_P 0,\qquad Y_n\to_P 1$']),
        ('splice outside half-open intervals', [r'$x \in [a, b), y \in (c, d]$']),
        ('splice outside braced event',
         [r'$$ G_n=\{p_n\ge p/2,\ d_n\le p/4\},\qquad r=p_n/q_n. $$']),
        ('splice after left-side and', [r'$a=1 \text{ and } b=2, c=3$']),
        ('second comma after where clause', [r'$a=1, \text{ where } b=2, c=3$']),
        ('splice before ellipsis range', [r'$$ a_n = b_n, \quad n = 1, 2, \dots $$']),
        ('line-wrapped prose before bare inline list',
         ['gives Donsker classes', r'$A\mathcal H, D\mathcal H$.']),
        ('inline list followed by new equation clause after and',
         [r'For $a=A,D$ and $b=B$, the bound holds.']),
        ('inline list followed by new prose clause after and',
         [r'gives Donsker classes $A\mathcal H,D\mathcal H$, and $S_n$ is tight.']),
    ]:
        check(f'flags: {label}', len(findings(lines)) == 1)

    # Negative controls: tuples, arguments, intervals, pairings, subscripts
    for label, lines in [
        ('ordered pair tuple', [r'The pair $(x, y)$ lies in $\mathbb R^2$.']),
        ('function arguments', [r'We evaluate $f(a, b)$ and $g(x=1, y=2)$ at zero.']),
        ('joint probability arguments', [r'We bound $\Pr(X \ge 0, Y \le 1)$.']),
        ('closed and half-open intervals',
         [r'The intervals $[0, 1]$, $[a, b)$, and $(c, d]$ are bounded.']),
        ('angle pairing', [r'The inner product $\langle x, y \rangle$ vanishes.']),
        ('subscript and stacked condition',
         [r'Both $M_{i,j}$ and $\sum_{i=1, j=1}^n \sup_{\substack{a\ge 0, b\le 1}} a_{i,j} = 0$ hold.']),
        ('outer-parenthesized inline pair', [r'The pair ($x, y$) is ordered.']),
        ('standalone bare list without prose context', [r'$x, y$']),
        ('thousands separators in numbers',
         [r'We sample $n = 1,000$ units from $10,000$ records.']),
        ('ellipsis ranges',
         [r'For $i = 1, \dots, n$ and $x_1, \ldots, x_k$, the bound holds.']),
        ('shared-relation shorthand',
         [r'For $x, y \in \mathbb R$, we have $x + y \in \mathbb R$.']),
        ('trailing comma in inline math', [r'Write $x = 1,$ so $y = 2$.']),
        ('trailing comma in display with \\tag', [r'$$ x = 1, \tag{2} $$']),
    ]:
        check(f'silent on tuple/arg/notation: {label}', len(findings(lines)) == 0)

    # Negative controls: braced conditions and sets
    for label, lines in [
        ('braced event inline',
         [r'On $G_n=\{p_n\ge p/2,\ d_n\le p/4\}$ the multiplier $r=p_n/q_n$ satisfies $r\le2$.']),
        ('sized \\left\\{...\\right\\} event',
         [r'Define $E = \left\{ X \ge 0, Y \le 1 \right\}$.']),
        ('set-builder condition',
         [r'Let $S = \{x \in \mathbb R : x \ge 0,\ x \le 1\}$.']),
        ('braced finite set', [r'For $a \in \{A, D\}$, the bound holds.']),
    ]:
        check(f'silent on braced condition: {label}', len(findings(lines)) == 0)

    # Negative controls: written connectives (inside math and in surrounding prose)
    for label, lines in [
        ('display with \\text{where }',
         [r'$$ E(n\widehat\Xi_n^2)\longrightarrow0,\qquad \text{where } \widehat\Xi_n=\sup_{h\in\mathcal H}P_n\{Ah-(Dh)^2/2\}. $$']),
        ('display with \\text{and }', [r'$$ a = 1, \quad \text{and } b = 2. $$']),
        ('display with \\text{so }', [r'$$ a = 1, \quad \text{so } b = 2. $$']),
        ('display with \\text{for }', [r'$$ a = 1, \quad \text{for } b > 0. $$']),
        ('display with \\text{if }', [r'$$ a = 1, \quad \text{if } b > 0. $$']),
        ('display with \\text{when }', [r'$$ a = 1, \quad \text{when } b > 0. $$']),
        ('display with \\text{because }', [r'$$ a = 1, \quad \text{because } b > 0. $$']),
        ('display with \\text{since }', [r'$$ a = 1, \quad \text{since } b > 0. $$']),
        ('display with \\text{with }', [r'$$ a = 1, \quad \text{with } b = 2. $$']),
        ('fronted 2-letter \\text{if }', [r'$$ \text{if } x > 0, \quad y > 0. $$']),
        ('fronted 2-letter \\text{as }', [r'$$ \text{as } n \to \infty, \quad a_n \to 0. $$']),
        ('three-item coordinated display series', [r'$$ a = 1, b = 2, \text{ and } c = 3. $$']),
        ('inline value list with \\text{or }', [r'For $a = A, \text{ or } D$, weighting works.']),
        ('inline bare list with \\text{and }', [r'gives Donsker classes $A\mathcal H, \text{ and } D\mathcal H$.']),
        ('inline bare list continued in prose with , and $...$',
         [r'gives Donsker classes $A\mathcal H, D\mathcal H$, and $E\mathcal H$.']),
        ('line-wrapped inline bare list continued in prose',
         [r'gives Donsker classes $A\mathcal H, D\mathcal H$,', r'and $E\mathcal H$.']),
        ('inline value list continued in prose with , and $...$',
         [r'For $a = A, B$, and $C$, the bound holds.']),
    ]:
        check(f'silent on written connective: {label}', len(findings(lines)) == 0)

if _failures:
    print(f'\n{len(_failures)} FAILED: {_failures}')
    sys.exit(1)
print('\nall lint-typography span tests passed')
