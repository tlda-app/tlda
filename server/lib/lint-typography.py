#!/usr/bin/env python3
"""
Grammar linter for .tex files using spaCy.

Substitutes ALL math (inline and display alike) with grammatically typed
English placeholders so spaCy can check sentence structure:
  - Math terms → "M" (noun placeholder)
  - Relation operators → English verbs ("equals", "is at most", …)
  - \\qwhere/\\qfor/\\qand → their English words

Display environment tags are stripped so display content flows into the same
text stream as prose. The display/inline distinction is irrelevant to grammar.

Rules detected:
  colon-before-display     — colon immediately before display math
  comma-before-display     — comma immediately before display math
  comma-before-conjunction — comma before \\qwhere/\\qfor/\\qand

Usage:
    python3 lint-typography.py <tex-file>
Output:
    JSON array of {file, line, kind, snippet} to stdout.
"""

import json
import re
import sys

import spacy

# --------------------------------------------------------------------------
# LaTeX environment / structure regexes
# --------------------------------------------------------------------------

_DISPLAY_ENVS = (
    r'equation\*?|align\*?|gather\*?|multline\*?|'
    r'eqnarray\*?|flalign\*?|alignat\*?|subequations|cases'
)
ENV_BEGIN_RE  = re.compile(rf'\\begin\{{({_DISPLAY_ENVS})\}}')
ENV_END_RE    = re.compile(rf'\\end\{{({_DISPLAY_ENVS})\}}')
DISPLAY_OPEN  = re.compile(r'^\s*\\\[')
DISPLAY_CLOSE = re.compile(r'^\s*\\\]')
# Unanchored close: for a display opened and closed on the SAME line (\[ ... \]),
# the leading \[ is already stripped, so the \] sits at the end of the body, not
# the start. The anchored DISPLAY_CLOSE would miss it; use this to detect it.
DISPLAY_CLOSE_ANY = re.compile(r'\\\]')
# A `$$` alone on its line opens and closes a display block, exactly as `\[`
# and `\]` do. Without this the delimiter lines fell through to INLINE_MATH_RE,
# whose `\$[^$\n]*\$` alternative matches a bare `$$` as an EMPTY span, and the
# equation between them was never scanned at all -- so every comma inside a
# multi-line `$$` block was invisible to check_comma_splice while the module
# docstring claimed `$$...$$` coverage. Measured 2026-10-22 on the three
# layouts of one equation: same-line `$$` gave 1 span with the body,
# multi-line `$$` gave 2 empty spans and no body, multi-line `\[` gave 1 span
# with the body.
DOLLAR_DISPLAY = re.compile(r'^\s*\$\$\s*$')
# Fenced code is not math. `$$` inside a fence must not open a display block,
# or an unclosed one swallows the rest of the document as a single math span.
#
# The marker is CAPTURED, not merely matched, because a fence closes only on the
# same character at the same length or longer. A boolean toggle gets this wrong
# in both directions: ``` inside a ```` fence reads as a close, so quoted math
# after it is extracted as real math and the real math further down is skipped
# as though it were code. Same for ~~~ inside a ``` fence.
CODE_FENCE_RE = re.compile(r'^\s*(`{3,}|~{3,})\s*(.*)$')
COMMENT_RE    = re.compile(r'(?<!\\)%.*$')

# Inline math — greedily matches $...$ and $$...$$
INLINE_MATH_RE = re.compile(r'\$\$[^$]*\$\$|\$[^$\n]*\$')

# \\q-conjunction macros (inside math, never in prose).
# TeX control words end at any non-letter, including digits (e.g. `\to0`) and
# underscores (e.g. `\to_P`), where regex `\b` fails because digits/underscores
# are `\w` characters.
CONJUNCTION_RE = re.compile(r'\\q(where|for|and)(?![A-Za-z])')

# Comma immediately before \\qwhere/\\qfor/\\qand in the source
COMMA_CONJ_RE = re.compile(r',\s*\\q(where|for|and)(?![A-Za-z])')

# --------------------------------------------------------------------------
# Substitution helpers
# --------------------------------------------------------------------------

def strip_comment(line: str) -> str:
    return COMMENT_RE.sub('', line).rstrip()


def _math_to_english(s: str) -> str:
    """
    Replace LaTeX math tokens with English placeholders.

    Done in a single pass using a substitution function so that we can
    expand relation operators into English verbs before replacing the
    remaining identifiers/commands with the noun placeholder "M".

    \\q-macros are expanded to their English words FIRST (before the
    identifier-replacement pass) so they don't get clobbered.
    """
    # 1. Expand conjunction macros to English
    s = CONJUNCTION_RE.sub(lambda m: m.group(1), s)  # \qwhere → where, etc.

    # 2. Expand relation operators to English verbs
    s = re.sub(r'\\(?:le|leq|leqslant)(?![A-Za-z])', ' is_at_most ', s)
    s = re.sub(r'\\(?:ge|geq|geqslant)(?![A-Za-z])', ' is_at_least ', s)
    s = re.sub(r'\\(?:ne|neq)(?![A-Za-z])',          ' is_not ',      s)
    s = re.sub(r'\\in(?![A-Za-z])',                  ' in ',          s)
    s = re.sub(r'\\notin(?![A-Za-z])',               ' not_in ',      s)
    s = re.sub(r'(?<![=<>!])=(?!=)',                 ' equals ',      s)
    s = re.sub(r'\\approx(?![A-Za-z])',              ' approximately_equals ', s)

    # 3. Strip alignment markers and line-break macros
    s = re.sub(r'\\\\', ' ', s)
    s = re.sub(r'&', ' ', s)

    # 4. Protect known English words from the identifier sweep below.
    #    These come from conjunction expansion or relation-verb substitution.
    KEEP_WORDS = {'where', 'for', 'and', 'in', 'not_in',
                  'equals', 'is_at_most', 'is_at_least', 'is_not',
                  'approximately_equals'}
    # Tokenize and rebuild, replacing only non-kept tokens
    def replace_token(tok):
        # Multi-word tokens (underscored) are our synthetic verbs — keep them
        if '_' in tok:
            return tok
        if tok.lower() in KEEP_WORDS:
            return tok
        # LaTeX command
        if tok.startswith('\\'):
            return 'M'
        # Pure alphabetic identifier → noun placeholder
        if re.fullmatch(r'[a-zA-Z]\w*', tok):
            return 'M'
        # Number → noun placeholder
        if re.fullmatch(r'\d+\.?\d*(?:[eE][+-]?\d+)?', tok):
            return 'M'
        return tok

    tokens = re.split(r'(\s+)', s)
    rebuilt = []
    for tok in tokens:
        if re.fullmatch(r'\s+', tok):
            rebuilt.append(tok)
            continue
        # The tok may be a compound like "\\frac{1}{2}" — extract the command
        # part and replace the whole thing, since we already stripped args above
        m = re.match(r'\\[a-zA-Z*]+(?:\{[^}]*\}|\[[^\]]*\])*', tok)
        if m:
            rebuilt.append('M')
            continue
        rebuilt.append(replace_token(tok))

    s = ''.join(rebuilt)
    # Clean up punctuation that's purely structural in LaTeX
    s = re.sub(r'[{}()\[\]^_]', ' ', s)
    s = re.sub(r'\s+', ' ', s)
    return s.strip()


def substitute_inline_math(line: str) -> str:
    """Replace $...$ spans and common LaTeX wrappers in a prose line."""
    s = INLINE_MATH_RE.sub(lambda m: ' ' + _math_to_english(m.group()[1:-1]) + ' ', line)
    # Strip common text wrappers, keeping their content
    s = re.sub(r'\\(?:emph|textbf|textit|texttt|text)\{([^}]*)\}', r' \1 ', s)
    s = re.sub(r'\\(?:cite[ptes]?|ref|eqref|label|cref|Cref|autoref|pageref)\{[^}]*\}', ' ', s)
    # Strip other macro calls without losing their arguments as noise
    s = re.sub(r'\\[a-zA-Z]+\*?(?:\{[^}]*\}|\[[^\]]*\])*', ' ', s)
    s = re.sub(r'\s+', ' ', s)
    return s.strip()


# --------------------------------------------------------------------------
# Build a substituted text with line-number tracking
# --------------------------------------------------------------------------

def build_substituted_lines(raw_lines):
    """
    Yield (orig_lineno, substituted_text) for each original line.

    Display environment tags are stripped and their content is processed with
    _math_to_english so it flows into the text stream.  Inline math in prose
    lines is substituted via substitute_inline_math.
    """
    in_display = False
    bracket_depth = 0

    for i, raw in enumerate(raw_lines, start=1):
        line = strip_comment(raw)

        if in_display:
            if ENV_END_RE.search(line):
                in_display = False
                continue          # skip the \end tag line itself
            if DISPLAY_CLOSE.match(line.strip()):
                bracket_depth = max(0, bracket_depth - 1)
                if bracket_depth == 0:
                    in_display = False
                continue          # skip the \] line itself
            # Inside display — substitute math, keep conjunctions as English
            subst = _math_to_english(line)
            if subst:
                yield (i, subst)
            continue

        if ENV_BEGIN_RE.search(line):
            in_display = True
            # Yield a BEGIN sentinel so callers can detect display boundaries
            yield (i, '__DISPLAY__')
            continue
        if DISPLAY_OPEN.match(line.strip()):
            in_display = True
            bracket_depth += 1
            yield (i, '__DISPLAY__')
            continue

        if not line.strip() or line.strip().startswith('%'):
            yield (i, '')
            continue

        # Prose line
        subst = substitute_inline_math(line)
        if subst:
            yield (i, subst)
        else:
            yield (i, '')


# --------------------------------------------------------------------------
# Pre-pass: comma/colon before display (structural, no spaCy needed)
# --------------------------------------------------------------------------

def check_punct_before_display(raw_lines, file_label):
    """
    Detect prose line ending with ':' or ',' immediately before a display.
    (Walks the original source; display/inline distinction fully captured by
    LaTeX structure.)
    """
    findings = []

    def is_display_opener(line):
        s = line.strip()
        return bool(DISPLAY_OPEN.match(s) or ENV_BEGIN_RE.search(s))

    def is_blank_or_comment(line):
        s = line.strip()
        return s == '' or s.startswith('%')

    for i, line in enumerate(raw_lines):
        stripped = strip_comment(line)
        if not (stripped.endswith(':') or stripped.endswith(',')):
            continue
        punct = stripped[-1]
        j = i + 1
        while j < len(raw_lines) and is_blank_or_comment(raw_lines[j]):
            j += 1
        if j < len(raw_lines) and is_display_opener(raw_lines[j]):
            kind = 'colon-before-display' if punct == ':' else 'comma-before-display'
            findings.append({
                'file': file_label,
                'line': i + 1,
                'kind': kind,
                'snippet': stripped[-60:].strip(),
            })
    return findings


# --------------------------------------------------------------------------
# Pre-pass: comma before \\q-conjunction (structural, no spaCy needed)
# --------------------------------------------------------------------------

def check_comma_before_conjunction(raw_lines, file_label):
    """
    Detect comma before \\qwhere/\\qfor/\\qand anywhere in the source.
    These macros only appear inside math, so any comma before them is wrong.
    """
    findings = []
    for i, line in enumerate(raw_lines, start=1):
        m = COMMA_CONJ_RE.search(line)
        if m:
            snippet = line[max(0, m.start() - 20):m.start() + 40].strip()
            findings.append({
                'file': file_label,
                'line': i,
                'kind': 'comma-before-conjunction',
                'snippet': snippet,
            })
    return findings


# --------------------------------------------------------------------------
# Pre-pass: "by [property]" passive mechanism pattern
# --------------------------------------------------------------------------

# Common math property nouns that follow "by" in the banned pattern.
# This list catches the most frequent offenders; capitalized names
# (Cauchy-Schwarz, Lemma, Proposition, etc.) are caught separately.
_BY_PROPERTIES = (
    'regularity', 'continuity', 'boundedness', 'convexity', 'linearity',
    'monotonicity', 'symmetry', 'duality', 'compactness', 'completeness',
    'dominated convergence', 'uniform convergence', 'convergence',
    'induction', 'contradiction', 'construction', 'inspection',
    'hypothesis', 'assumption', 'stationarity', 'measurability',
    'integrability', 'orthogonality', 'positivity', 'subadditivity',
    'superadditivity', 'homogeneity', 'concavity', 'separability',
    'independence', 'exchangeability', 'sufficiency', 'optimality',
    'equicontinuity', 'uniform integrability',
)

# "by" + capitalized word (Cauchy-Schwarz, Lemma, etc.) or \Cref/\ref
_BY_CAP_RE = re.compile(
    r'\bby\s+'
    r'(?:'
    r'(?:the\s+)?[A-Z][a-zA-Z-]*'       # capitalized name
    r'|\\(?:Cref|cref|ref|eqref)\{'      # \Cref{...}, \ref{...}
    r')',
    re.IGNORECASE
)

# "by" + known property noun (case-insensitive)
_BY_PROP_PATTERN = re.compile(
    r'\bby\s+(?:the\s+)?(?:' +
    '|'.join(re.escape(p) for p in sorted(_BY_PROPERTIES, key=len, reverse=True)) +
    r')\b',
    re.IGNORECASE
)

# Whitelist: "by definition" is OK
_BY_WHITELIST_RE = re.compile(r'\bby\s+definition\b', re.IGNORECASE)


def check_by_property(raw_lines, file_label):
    """
    Detect 'by [property]' passive-mechanism constructions.
    Flags lines where the author names a tool without showing how it applies.
    """
    findings = []
    in_display = False

    for i, raw in enumerate(raw_lines, start=1):
        line = strip_comment(raw)

        # Track display state — only check prose lines
        if ENV_BEGIN_RE.search(line) or DISPLAY_OPEN.match(line.strip()):
            in_display = True
            continue
        if ENV_END_RE.search(line) or DISPLAY_CLOSE.match(line.strip()):
            in_display = False
            continue
        if in_display:
            continue

        # Skip lines that are entirely math or empty
        if not line.strip():
            continue

        for pattern in (_BY_CAP_RE, _BY_PROP_PATTERN):
            for m in pattern.finditer(line):
                matched = m.group()
                # Whitelist check
                if _BY_WHITELIST_RE.match(matched):
                    continue
                snippet = line[max(0, m.start() - 10):m.end() + 30].strip()
                findings.append({
                    'file': file_label,
                    'line': i,
                    'kind': 'by-property',
                    'snippet': snippet[:80],
                })

    return findings


# --------------------------------------------------------------------------
# Comma-splice / comma-as-connective in math sentences
#
# A comma inside math that joins two independent relation-clauses with no
# connecting word ("where", "so", "we have", …) is a comma standing in for a
# word. We substitute the math to grammar-typed English (relations -> the verb
# "equals", arrows -> "maps", symbols -> the noun "x", \text{} -> its prose)
# and flag a comma with a relation-clause on both sides — unless the clauses are
# joined by a coordinating conjunction (X, and Y) or the left side is a fronted
# subordinate clause (For every X, Y), both of which are proper commas.
# --------------------------------------------------------------------------

_ARROWS_RE = re.compile(
    r'\\(?:to|longrightarrow|rightarrow|mapsto|hookrightarrow|'
    r'twoheadrightarrow|longmapsto|xrightarrow|Rightarrow|'
    r'Longrightarrow|implies)(?![A-Za-z])')
_RELS_RE = re.compile(
    r'\\(?:le|leq|leqslant|ge|geq|geqslant|ne|neq|in|notin|subseteq|subset|'
    r'supseteq|supset|approx|sim|simeq|equiv|cong|propto|leftrightarrow|'
    r'Leftrightarrow|iff|mid|coloneqq|eqqcolon|triangleq|defeq|'
    r'prec|preceq|succ|succeq)(?![A-Za-z])')
_ELLIPSIS_RE = re.compile(
    r'\\(?:dots|ldots|cdots|vdots|ddots)(?![A-Za-z])|\.\.\.')

_VERB_MARKERS = {'equals', 'maps'}
_CONJ_WORDS = {'and', 'or', 'but', 'nor', 'yet'}
_FRONTERS = {'for', 'if', 'when', 'whenever', 'let', 'suppose', 'given',
             'assume', 'since', 'because', 'where', 'while', 'as', 'with',
             'provided', 'unless'}
_POST_COMMA_CONNECTIVES = _CONJ_WORDS | _FRONTERS | {
    'so', 'then', 'hence', 'thus', 'therefore', 'whereas', 'although',
    'though', 'until', 'satisfying', 'satisfies', 'meaning', 'giving',
    'yielding', 'implying', 'such', 'which', 'that', 'whose',
}
_KEEP_GRAMMAR_WORDS = _VERB_MARKERS | _POST_COMMA_CONNECTIVES | {
    'in', 'we', 'have', 'not', 'all', 'every', 'any', 'each', 'some', 'no',
}

_TEXT_MACRO_RE = re.compile(
    r'\\(?:text|textrm|mbox|textnormal|intertext|shortintertext)\s*\{')
_META_BRACED_MACRO_RE = re.compile(r'\\(?:label|tag\*?)\s*\{')
_META_BARE_MACRO_RE = re.compile(r'\\(?:notag|nonumber|qedhere)(?![A-Za-z])')

_SIZING_PREFIX = (
    r'(?:\\(?:big[lrm]?|Big[lrm]?|bigg[lrm]?|Bigg[lrm]?)\s*)'
)
_DELIM_TOKEN_RE = re.compile(
    r'(?P<left>\\left\s*(?:\\\{|\\\||\\langle(?![A-Za-z])|[\(\[\|.]))'
    r'|(?P<right>\\right\s*(?:\\\}|\\\||\\rangle(?![A-Za-z])|[\)\]\|\.]))'
    r'|(?P<open_brace>' + _SIZING_PREFIX + r'?\\\{)'
    r'|(?P<close_brace>' + _SIZING_PREFIX + r'?\\\})'
    r'|(?P<open_angle>' + _SIZING_PREFIX + r'?\\langle(?![A-Za-z]))'
    r'|(?P<close_angle>' + _SIZING_PREFIX + r'?\\rangle(?![A-Za-z]))'
    r'|(?P<open_paren>' + _SIZING_PREFIX + r'?\()'
    r'|(?P<close_paren>' + _SIZING_PREFIX + r'?\))'
    r'|(?P<open_bracket>' + _SIZING_PREFIX + r'?\[)'
    r'|(?P<close_bracket>' + _SIZING_PREFIX + r'?\])'
    r'|(?P<open_script>(?:(?<!\\)[_^]|\\substack)\s*\{)'
    r'|(?P<bare_open>(?<!\\)\{)'
    r'|(?P<bare_close>(?<!\\)\})'
)

_PROSE_LIST_CONT_RE = re.compile(
    r'^\s*(?:,\s*\$[^$\n]+\$)*\s*,?\s*(?:and|or|nor)\s+\$([^$\n]+)\$(.*)$')
_PROSE_ETC_RE = re.compile(
    r'^\s*,?\s*(?:and\s+so\s+(?:on|forth)|etc\.?|'
    r'\\(?:dots|ldots|cdots)(?![A-Za-z])|\.\.\.)',
    re.IGNORECASE)
_SINGULAR_CLAUSE_START_RE = re.compile(
    r'^\s+(?:is|was|has|does)\b', re.IGNORECASE)


def _find_matching_brace(s: str, open_idx: int) -> int:
    """Return index of the matching unescaped `}` for `{` at `open_idx`, or -1."""
    depth = 0
    i = open_idx
    n = len(s)
    while i < n:
        ch = s[i]
        if ch == '\\':
            i += 2
            continue
        if ch == '{':
            depth += 1
        elif ch == '}':
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return -1


def _rewrite_braced_macros(s: str, pattern: re.Pattern, keep_inner: bool) -> str:
    """Replace balanced-brace macros matched by `pattern` with inner text or space."""
    out = []
    pos = 0
    while True:
        m = pattern.search(s, pos)
        if not m:
            out.append(s[pos:])
            break
        out.append(s[pos:m.start()])
        close_idx = _find_matching_brace(s, m.end() - 1)
        if close_idx == -1:
            out.append(s[m.start():m.end()])
            pos = m.end()
            continue
        if keep_inner:
            out.append(' ' + s[m.end():close_idx] + ' ')
        else:
            out.append(' ')
        pos = close_idx + 1
    return ''.join(out)


def _mask_nested_delimiters(math: str) -> str:
    """Replace matched nested delimiter groups with a noun placeholder `x`.

    Hides commas inside braced sets/events (`\\{p_n \\ge p/2, d_n \\le p/4\\}`),
    parenthesized tuples/arguments (`f(a, b)`, `(x, y)`), intervals (`[0, 1]`,
    `[a, b)`, `(a, b]`), angle pairings (`\\langle x, y \\rangle`), and
    subscripts/superscripts (`_{i=1, j=1}`, `\\substack{...}`) so they are not
    treated as top-level clause or list commas. Unmatched openers are left
    untouched so a broken delimiter never hides following clauses.
    """
    stack = []      # list of (kind, start_idx)
    ranges = []     # list of (start_idx, end_idx) for matched non-inner groups

    def pop_match(expected_kind, end_idx, fallback_kind=None):
        # Prefer the nearest matching opener; allow half-open interval
        # cross-matching `[a, b)` and `(a, b]` only when the exact opener is
        # absent and the top opener is the partner delimiter.
        for idx in range(len(stack) - 1, -1, -1):
            if stack[idx][0] == expected_kind:
                kind, start_idx = stack[idx]
                del stack[idx:]
                if kind != 'inner_brace':
                    ranges.append((start_idx, end_idx))
                return
        if fallback_kind and stack and stack[-1][0] == fallback_kind:
            kind, start_idx = stack.pop()
            ranges.append((start_idx, end_idx))

    for m in _DELIM_TOKEN_RE.finditer(math):
        g = m.lastgroup
        if g == 'left':
            stack.append(('left', m.start()))
        elif g == 'right':
            pop_match('left', m.end())
        elif g == 'open_brace':
            stack.append(('brace', m.start()))
        elif g == 'close_brace':
            pop_match('brace', m.end())
        elif g == 'open_angle':
            stack.append(('angle', m.start()))
        elif g == 'close_angle':
            pop_match('angle', m.end())
        elif g == 'open_paren':
            stack.append(('paren', m.start()))
        elif g == 'close_paren':
            pop_match('paren', m.end(), fallback_kind='bracket')
        elif g == 'open_bracket':
            stack.append(('bracket', m.start()))
        elif g == 'close_bracket':
            pop_match('bracket', m.end(), fallback_kind='paren')
        elif g == 'open_script':
            stack.append(('script_brace', m.start()))
        elif g == 'bare_open':
            if any(k in ('script_brace', 'inner_brace') for k, _ in stack):
                stack.append(('inner_brace', m.start()))
        elif g == 'bare_close':
            if stack and stack[-1][0] == 'inner_brace':
                stack.pop()
            elif stack and stack[-1][0] == 'script_brace':
                _, start_idx = stack.pop()
                ranges.append((start_idx, m.end()))

    if not ranges:
        return math

    ranges.sort()
    merged = []
    for start, end in ranges:
        if merged and start <= merged[-1][1]:
            if end > merged[-1][1]:
                merged[-1] = (merged[-1][0], end)
        else:
            merged.append((start, end))

    out = []
    pos = 0
    for start, end in merged:
        out.append(math[pos:start])
        out.append(' x ')
        pos = end
    out.append(math[pos:])
    return ''.join(out)


def _prepare_math_for_grammar(math: str) -> str:
    """Strip metadata macros, expand \\text{...}, and mask nested delimiters."""
    s = _rewrite_braced_macros(math, _META_BRACED_MACRO_RE, keep_inner=False)
    s = _META_BARE_MACRO_RE.sub(' ', s)
    s = _rewrite_braced_macros(s, _TEXT_MACRO_RE, keep_inner=True)
    # Thousands separators like 1,000 are digits, not list commas.
    s = re.sub(r'(?<=\d),(?=\d{3}(?!\d))', '', s)
    return _mask_nested_delimiters(s)


def _math_to_grammar_english(math: str, _prepared: str = None) -> str:
    """Substitute math to grammar-typed English for clause-structure checking."""
    s = _prepare_math_for_grammar(math) if _prepared is None else _prepared
    s = re.sub(r'\\q(where|for|and)(?![A-Za-z])', r' \1 ', s)  # \qwhere -> where
    s = _ARROWS_RE.sub(' maps ', s)                            # arrows -> verb
    s = _RELS_RE.sub(' equals ', s)                            # relations -> verb
    s = re.sub(r':=|=:|<=|>=|!=', ' equals ', s)               # compound relations
    s = re.sub(r'(?<![=<>!:])=(?!=)', ' equals ', s)           # = -> verb
    s = re.sub(r'(?<![<>])[<>](?![<>])', ' equals ', s)        # < > -> verb
    s = re.sub(r'\\(?:quad|qquad|,|;|!|:|\s)', ' ', s)         # spacing macros
    s = re.sub(r'\\\\', ' ', s)                                # line break
    s = re.sub(r'\\[a-zA-Z]+\*?', ' ', s)                      # drop other commands
    s = re.sub(r'[^A-Za-z,\. ]+', ' ', s)                      # keep letters/comma/period
    out = []
    for tok in re.split(r'(\s+|,)', s):
        if tok.strip() == '' or tok == ',':
            out.append(tok)
        elif tok.lower() in _KEEP_GRAMMAR_WORDS:
            out.append(tok.lower())
        elif re.fullmatch(r'[A-Za-z]{3,}', tok):
            out.append(tok)                                    # \text prose word
        else:
            out.append('x')                                    # 1-2 letter symbol -> noun
    s = re.sub(r'\s+', ' ', ''.join(out)).strip()
    if s and s[-1] not in '.!?':
        s += ' .'
    return s


def _has_top_level_verb(math: str) -> bool:
    """True if `math` contains a relation or arrow verb outside nested delimiters."""
    english = _math_to_grammar_english(math)
    return any(tok in _VERB_MARKERS for tok in english.split())


def _prose_continues_list(after_prose: str) -> bool:
    """True if prose immediately after an inline math span finishes a series."""
    if not after_prose:
        return False
    if _PROSE_ETC_RE.match(after_prose):
        return True
    m = _PROSE_LIST_CONT_RE.match(after_prose)
    if not m:
        return False
    final_math, tail = m.group(1), m.group(2)
    if _has_top_level_verb(final_math):
        return False
    if _SINGULAR_CLAUSE_START_RE.match(tail):
        return False
    return True


def _has_inline_list_prose_context(before_prose: str, after_prose: str) -> bool:
    """True when an inline bare comma list sits in prose rather than isolation."""
    before = before_prose or ''
    after = after_prose or ''
    if (before.rstrip().endswith(('(', '[', '{'))
            and after.lstrip().startswith((')', ']', '}'))):
        return False
    return bool(re.search(r'[A-Za-z]{2,}', before)
                or re.match(r'^\s+[A-Za-z]{2,}', after))


def _is_comma_splice(math: str, nlp, *, is_inline: bool = False,
                     before_prose: str = '', after_prose: str = '') -> bool:
    """True if `math` uses a top-level comma as a missing connecting word."""
    prepared = _prepare_math_for_grammar(math)
    if ',' not in prepared:
        return False
    has_ellipsis = bool(_ELLIPSIS_RE.search(prepared))
    english = _math_to_grammar_english(math, _prepared=prepared)
    try:
        doc = nlp(english)
    except Exception:
        return False
    prose_list_continued = is_inline and _prose_continues_list(after_prose)
    inline_prose_ctx = is_inline and _has_inline_list_prose_context(
        before_prose, after_prose)
    for sent in doc.sents:
        toks = [t for t in sent if t.text.strip()]
        comma_idxs = [i for i, t in enumerate(toks) if t.text == ',']
        if not comma_idxs:
            continue
        first_alpha = next((t for t in toks if t.is_alpha), None)
        fronted = first_alpha is not None and first_alpha.text.lower() in _FRONTERS
        for pos, ci in enumerate(comma_idxs):
            left_toks = toks[:ci]
            right_toks = toks[ci + 1:]
            left_has_content = any(t.is_alpha for t in left_toks)
            right_has_content = any(t.is_alpha for t in right_toks)
            if not left_has_content or not right_has_content:
                continue
            if fronted and pos == 0:
                continue
            next_alpha = next((t for t in right_toks if t.is_alpha), None)
            if next_alpha is not None and next_alpha.text.lower() in _POST_COMMA_CONNECTIVES:
                continue
            # Coordinated series `X, Y, and Z` or `X, Y and Z`: exempt if a
            # coordinating conjunction follows this comma and no uncoordinated
            # comma appears after the last conjunction.
            last_conj = None
            for r_off, rt in enumerate(right_toks):
                if rt.text.lower() in _CONJ_WORDS:
                    last_conj = ci + 1 + r_off
            if last_conj is not None and all(c < last_conj for c in comma_idxs[pos + 1:]):
                continue
            left_verb = any(t.text.lower() in _VERB_MARKERS for t in left_toks)
            right_verb = any(t.text.lower() in _VERB_MARKERS for t in right_toks)
            if left_verb and right_verb:
                return True
            if left_verb and not right_verb and not has_ellipsis and not prose_list_continued:
                return True
            if (is_inline and not left_verb and not right_verb
                    and not has_ellipsis and not prose_list_continued
                    and inline_prose_ctx):
                return True
    return False


def _iter_math_spans_with_context(raw_lines):
    """Yield (lineno, math_str, is_inline, before_prose, after_prose)."""
    in_display = False
    display_start = 0
    display_buf = []
    bracket_depth = 0
    # Which delimiter opened the current block, because they close differently:
    # 'dollar' closes on the next lone `$$`, everything else on \] or \end{}.
    display_kind = None
    # The open fence's marker (character and length), or None outside a fence.
    fence_marker = None
    prev_prose_line = ''
    total_lines = len(raw_lines)
    for idx, raw in enumerate(raw_lines):
        i = idx + 1
        # FENCES ARE DETECTED ON THE RAW LINE, BEFORE COMMENT STRIPPING.
        # `strip_comment` removes a TeX `%` comment, so a literal fence line
        # carrying one -- ``` % not a closing fence -- came through stripping as
        # a bare ``` and closed the fence early, after which the quoted math
        # below it was scanned as real math. A Markdown fence is a property of
        # the line as written, not of the line after TeX comments are removed.
        fence = CODE_FENCE_RE.match(raw)
        if fence:
            marker, info = fence.group(1), fence.group(2)
            if fence_marker is None:
                # An opening fence may carry an info string (```python).
                fence_marker = marker
                prev_prose_line = ''
                continue
            # A closing fence uses the same character, is at least as long, and
            # carries no info string. Anything else is content inside the fence.
            if marker[0] == fence_marker[0] and len(marker) >= len(fence_marker) and not info:
                fence_marker = None
            prev_prose_line = ''
            continue
        if fence_marker is not None:
            continue
        line = strip_comment(raw)
        if in_display and display_kind == 'dollar':
            if DOLLAR_DISPLAY.match(line):
                in_display = False
                display_kind = None
                yield (display_start, ' '.join(display_buf), False, '', '')
                display_buf = []
                continue
            display_buf.append(line)
            continue
        if in_display:
            if ENV_END_RE.search(line) or DISPLAY_CLOSE.match(line.strip()):
                bracket_depth = max(0, bracket_depth - 1)
                if ENV_END_RE.search(line) or bracket_depth == 0:
                    in_display = False
                    display_kind = None
                    body = line
                    body = ENV_END_RE.sub(' ', body)
                    body = DISPLAY_CLOSE.sub(' ', body)
                    display_buf.append(body)
                    yield (display_start, ' '.join(display_buf), False, '', '')
                    display_buf = []
                continue
            display_buf.append(line)
            continue
        if DOLLAR_DISPLAY.match(line):
            in_display = True
            display_kind = 'dollar'
            display_start = i
            display_buf = []
            prev_prose_line = ''
            continue
        if ENV_BEGIN_RE.search(line) or DISPLAY_OPEN.match(line.strip()):
            in_display = True
            display_kind = 'bracket'
            display_start = i
            bracket_depth = 1
            body = ENV_BEGIN_RE.sub(' ', line)
            body = DISPLAY_OPEN.sub(' ', body)
            display_buf = [body]
            prev_prose_line = ''
            # single-line display closed on same line?
            env_close = ENV_END_RE.search(body)
            bracket_close = DISPLAY_CLOSE_ANY.search(body)
            if env_close or bracket_close:
                in_display = False
                display_kind = None
                # The display span ends at its first same-line close delimiter.
                # Do not include prose after \] in the math body.
                close = min(
                    (m for m in (env_close, bracket_close) if m is not None),
                    key=lambda m: m.start())
                body = body[:close.start()]
                yield (i, body, False, '', '')
                display_buf = []
            continue
        next_prose_line = ''
        if idx + 1 < total_lines:
            nxt_raw = raw_lines[idx + 1]
            if not CODE_FENCE_RE.match(nxt_raw):
                nxt = strip_comment(nxt_raw)
                if (nxt.strip()
                        and not DOLLAR_DISPLAY.match(nxt)
                        and not ENV_BEGIN_RE.search(nxt)
                        and not DISPLAY_OPEN.match(nxt.strip())):
                    next_prose_line = nxt
        for m in INLINE_MATH_RE.finditer(line):
            raw_span = m.group()
            is_inline = not raw_span.startswith('$$')
            inner = raw_span.strip('$')
            before = line[:m.start()]
            after = line[m.end():]
            if is_inline:
                if not before.strip() and prev_prose_line:
                    before = prev_prose_line + ' ' + before
                if (not after.strip() or after.strip() == ',') and next_prose_line:
                    after = after + ' ' + next_prose_line
            yield (i, inner, is_inline, before, after)
        prev_prose_line = line if line.strip() else ''


def _iter_math_spans(raw_lines):
    """Yield (lineno, math_str) for inline $...$/$$...$$ and display blocks."""
    for lineno, math, _is_inline, _before, _after in _iter_math_spans_with_context(raw_lines):
        yield (lineno, math)


def check_comma_splice(raw_lines, file_label, nlp):
    """Detect comma-as-connective inside math spans."""
    findings = []
    for lineno, math, is_inline, before_prose, after_prose in _iter_math_spans_with_context(raw_lines):
        if ',' not in math:
            continue
        if _is_comma_splice(
                math, nlp, is_inline=is_inline,
                before_prose=before_prose, after_prose=after_prose):
            findings.append({
                'file': file_label,
                'line': lineno,
                'kind': 'comma-splice',
                'snippet': math.strip()[:80],
            })
    return findings


# --------------------------------------------------------------------------
# spaCy pass: check substituted prose for structural grammar violations
# --------------------------------------------------------------------------

def check_grammar_with_spacy(raw_lines, file_label, nlp):
    """
    Build a substituted text, run spaCy on each paragraph, and look for
    grammar violations that the pre-passes don't catch.

    Current rules implemented here:
      - PUNCT (: or ,) immediately before a __DISPLAY__ sentinel →
        colon-before-display / comma-before-display
        (This is a fallback; the pre-pass above should catch most cases.)
    """
    findings = []
    # Build (lineno, text) list
    subst_lines = list(build_substituted_lines(raw_lines))

    # Group into paragraphs (split on blank lines)
    paragraphs = []   # list of [(lineno, text), ...]
    current = []
    for lineno, text in subst_lines:
        if text == '':
            if current:
                paragraphs.append(current)
                current = []
        else:
            current.append((lineno, text))
    if current:
        paragraphs.append(current)

    for para in paragraphs:
        # Join paragraph lines into a single string, tracking token→lineno map
        combined = ' '.join(text for _, text in para)
        # Run spaCy
        try:
            doc = nlp(combined)
        except Exception:
            continue

        # Rule: PUNCT (, or :) before DISPLAY sentinel
        tokens = list(doc)
        for idx, tok in enumerate(tokens):
            if tok.text == '__DISPLAY__' and idx > 0:
                prev = tokens[idx - 1]
                if prev.text in (':', ','):
                    # Find the line number — use the line that contributed __DISPLAY__
                    display_line = next(
                        (ln for ln, t in para if '__DISPLAY__' in t), para[0][0]
                    )
                    # The offending punct is on the line before the display
                    punct_line = display_line - 1
                    kind = 'colon-before-display' if prev.text == ':' else 'comma-before-display'
                    # Build snippet from the combined text around the punct
                    start = max(0, prev.idx - 30)
                    snippet = combined[start:prev.idx + 20].strip()
                    findings.append({
                        'file': file_label,
                        'line': punct_line,
                        'kind': kind,
                        'snippet': snippet[-60:],
                    })

    return findings


# --------------------------------------------------------------------------
# Main lint entry point
# --------------------------------------------------------------------------

def lint_text(text: str, file_label: str = '<text>'):
    nlp = spacy.load('en_core_web_sm')
    raw_lines = text.split('\n')

    findings = []
    findings += check_punct_before_display(raw_lines, file_label)
    findings += check_comma_before_conjunction(raw_lines, file_label)
    findings += check_by_property(raw_lines, file_label)
    findings += check_comma_splice(raw_lines, file_label, nlp)
    # spaCy pass catches anything the pre-passes miss and provides the
    # infrastructure for future grammar rules.
    spacy_findings = check_grammar_with_spacy(raw_lines, file_label, nlp)
    # Deduplicate with pre-pass results (same line + kind)
    pre_keys = {(f['line'], f['kind']) for f in findings}
    for f in spacy_findings:
        if (f['line'], f['kind']) not in pre_keys:
            findings.append(f)

    return findings


def parse_line_range(arg):
    """Parse START:END into (start, end) inclusive. Returns None if not given."""
    if not arg:
        return None
    parts = arg.split(':')
    if len(parts) != 2:
        print(f'bad --lines format: {arg!r} (expected START:END)', file=sys.stderr)
        sys.exit(2)
    return int(parts[0]), int(parts[1])


def main():
    import argparse
    parser = argparse.ArgumentParser(description='Grammar linter for .tex files')
    parser.add_argument('file', help='tex file to lint')
    parser.add_argument('--lines', help='filter to line range START:END (inclusive)')
    args = parser.parse_args()

    with open(args.file, 'r', encoding='utf-8') as fh:
        text = fh.read()
    results = lint_text(text, args.file)

    line_range = parse_line_range(args.lines)
    if line_range:
        start, end = line_range
        results = [r for r in results if start <= r['line'] <= end]

    json.dump(results, sys.stdout)


if __name__ == '__main__':
    main()
