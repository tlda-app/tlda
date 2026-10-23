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

if _failures:
    print(f'\n{len(_failures)} FAILED: {_failures}')
    sys.exit(1)
print('\nall lint-typography span tests passed')
