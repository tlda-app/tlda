"""Phase 1 annotated-MD extractor (slide-rater team).

Parses Quarto / Reveal.js ``.qmd`` decks into *annotated Markdown* and injects
rendered-measurement tokens from TLDA-measurer-shaped input.

Representation (authoritative for Phase 1; see brief SS4 and the task note):

* Input is NOT raw MD. It is MD *augmented with wrapping annotations* from the
  rendered deck.
* Centering is in the MD itself, as is bullet depth via whitespace /
  indentation. Those do NOT need rendered measurement.
* Display math is one opaque ``[MATH]`` token (relations only, never TeX
  content). Images are ``[IMG]`` tokens (position, not content).
* Code chunks are NOT all ``[CODE]``. ``_quarto.yml`` sets
  ``execute: echo: false``, so R/webr/ojs code never appears on the
  slide -- only its output does. Only an *echoed* chunk (``#| echo: true``,
  ``//| echo: true``) is a ``[CODE]`` unit. A non-echoed chunk is an
  ``[IMG inferred]`` figure unit when it outputs a plot / figure / table /
  widget (see ``_classify_chunk`` for the inference rule, options first,
  then body heuristics), and is dropped entirely otherwise -- never
  ``[CODE]``. Echoed + ``eval: false`` is code only, no figure; echoed
  code is never a figure. `````{=html}`` raw blocks are dropped.
* Div fences (``:::`` / ``::::``), ``{{< include >}}`` shortcode lines and
  empty headings are invisible markup, not paragraph units. The fence
  lines themselves never become units. Three exceptions, which are
  *tokens, not content* (proposal -- see below): a panel-tabset tab
  (``###`` heading inside a ``.panel-tabset`` div) emits ``[tab]``; a
  bare fragment (a ``fragment`` div NOT inside an ``r-stack``) emits
  ``[pause]``; an ``r-stack`` div emits ``[seq]``. Tab titles are dropped
  (the token carries no title text). A figure that appears in several
  tabs of the *same* tabset is counted once (first tab); the same chunk
  body in different tabsets (e.g. nested tabsets that redefine a variable
  between tabs) is a different figure and is kept. No tabset/fragment
  production is built: ``grammar.py`` ignores these marker kinds, so the
  tokens are counting/position only until David validates them.
* Fragment / tab token proposal (David, Nov 12 2026, tentative,
  confirmed: bare = pause, r-stack = sequence). Verified against the
  fall-2024 corpus: train has 54 pause fragments (35 text-only, 5
  bullets, 9 math, 5 bullets+math; none contains a chunk) and 31
  r-stacks (28 slides), of which 3 are singletons (stack of one, no
  fragment child -- their ``[seq]`` is retracted); held-out has 4 pause
  fragments (all bullets) and 0 r-stacks. A bare fragment is one reveal
  step; an r-stack's fragment children are successive frames swapping
  the stacked element (usually a plot, once a bullet block). This maps
  onto TLDA view's rendered walk (``collectDeckLinear`` in
  ``src/linearizeDeckExport.ts``: fragments reset per slide,
  ``tlda-fragment-next`` steps every slide x fragment frame, with
  ``visibleTextFragments`` / ``figureFragmentText`` and stable
  ``slideId:frame-N`` refs) -- the source tokens mark *where* the steps
  are, they do NOT duplicate the view's frame measurement, and no
  rendered measurement is used here. Tabsets are legacy (David used
  them a lot in fall 2024, mostly not now): do not overfit the rater to
  tabset layout; ``[tab]`` is counting/position only.
* ``[wrapped]`` is a token, distinct from every intentional break.
  ``[ellipsis]``, ``[indent:0]`` / ``[indent:1]`` / ``[indent:2]``,
  ``[bullet]`` / ``[subbullet]``, ``[centered]``, ``[MATH]``, ``[break]``
  (intentional) are tokens too. Preprocessing must preserve them
  verbatim. Indent level is RELATIVE, not absolute (see
  ``_relative_indent_level``): a bullet is one level deeper than the
  nearest preceding bullet in the same slide with a strictly smaller
  indent step. David's own files use 4-space indents for ordinary
  subbullets (e.g. Lecture3 lines 93-96: ``    - ...`` ellipsis
  continuations directly under a 0-space main bullet), so an absolute
  "4+ spaces = level 2" mapping misclassifies 263/2,230 training
  bullets (11.8%) as DeepNesting. Indents are first quantized to
  2-space steps (0-1 spaces = step 0, 2-3 = step 1, 4-5 = step 2, ...)
  because 1-space indents occur as sloppy main bullets (e.g. train
  slide 6, "Something That Doesn't Work": 1-space mains with 2-space
  subbullets under them); a raw 1-space difference is noise, not a
  level. Level 3+ is possible (train slide 233: 7-space bullets under
  5-space ones) and is also DeepNesting in the grammar.
* A manual ``<br>`` inserted by an agent is tagged ``[manual-break]``. It
  is NEVER ``[wrapped]`` and NEVER ``[break]``.

Measurement input shape (TLDA measurer, see phase0/tlda-tools.md SS1.2):

    {"slides": [{"slide_index": 0,
                 "blocks": [{"tag": "li"|"p"|"h2", "text": "...",
                             "lines": ["...", "..."],
                             "reflowLines": [1]}]}]}

``blocks[].lines`` are the rendered lines of the block; ``reflowLines`` are
the indices of lines that continue the previous line by *reflow* (the
browser wrapped). A line boundary NOT in ``reflowLines`` is an authored
break. ``renderedFrameText`` in the TLDA MCP path rejoins wrapped lines
with a space and therefore ERASES this distinction -- this extractor reads
the raw ``blocks[]`` / ``reflowLines`` instead (tlda-tools.md SS1.5, SS4).

Matching: measurement blocks (``li``/``p``, in document order) are paired
with source bullet/paragraph units in document order within the slide.
The pairing is verified by normalised-text equality (``<br>`` removed,
whitespace collapsed); a mismatch is recorded as a warning and the
order-only pairing is still used, so a bad measurement never silently
relabels a wrap.

Only the Python standard library is used.
"""

from __future__ import annotations

import collections
import json
import re
from dataclasses import dataclass, field

# ---------------------------------------------------------------------------
# Token constants (brief SS4 token set, plus [manual-break] per the task)
# ---------------------------------------------------------------------------
WRAPPED = "[wrapped]"
BREAK = "[break]"
MANUAL_BREAK = "[manual-break]"
ELLIPSIS = "[ellipsis]"
BULLET = "[bullet]"
SUBBULLET = "[subbullet]"
CENTERED = "[centered]"
MATH = "[MATH]"
IMG = "[IMG]"
IMG_INFERRED = "[IMG inferred]"  # one display token: figure from a chunk
CODE = "[CODE]"
TAB = "[tab]"        # proposal token: one tab boundary (### in a tabset)
PAUSE = "[pause]"    # proposal token: bare fragment = one reveal step
SEQ = "[seq]"        # proposal token: one r-stack = a frame sequence

CONNECTIVES = {
    "because", "so", "and", "but", "therefore", "however", "if", "when",
    "then", "since", "while", "although", "as", "for", "with", "or",
    "thus", "hence", "yet",
}

# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------

_BULLET_RE = re.compile(r"^(\s*)([-*+]|\d+[.)])\s+(.*)$")
_IMAGE_RE = re.compile(r"!\[([^\]]*)\]\(([^)\s]+)[^)]*\)")
_DISPLAY_MATH_RE = re.compile(r"\$\$(.+?)\$\$", re.DOTALL)
_INLINE_MATH_RE = re.compile(r"\$(.+?)\$")
_BR_RE = re.compile(r"<br\s*/?>", re.IGNORECASE)
_FENCE_RE = re.compile(r"^```")
# Spans that are never slide text: [.step-cue] presenter cues and
# [.agent-tag] provenance badges such as [AGENT TEXT]{.agent-tag}. A cue
# with data-label wraps slide words, which stay; only its label is not text.
_STEP_CUE_MD_RE = re.compile(r"\[([^\]]*)\]\{([^}]*\b(?:step-cue|agent-tag)\b[^}]*)\}")
_STEP_CUE_HTML_RE = re.compile(
    r"<span([^>]*class=[\"'][^\"']*\b(?:step-cue|agent-tag)\b[^\"']*[\"'][^>]*)>(.*?)</span>",
    re.IGNORECASE,
)
_LABELLED_CUE_RE = re.compile(r"\bstep-cue\b[\s\S]*\bdata-label\s*=|\bdata-label\s*=[\s\S]*\bstep-cue\b")


_INLINE_FOOTNOTE_RE = re.compile(r"\^\[[^\]]*\]")


def _cue_words(attrs: str, words: str) -> str:
    return words if _LABELLED_CUE_RE.search(attrs) else ""


def strip_step_cues(s: str) -> str:
    """Remove [.step-cue] and [.agent-tag] spans so they never count toward
    length, wraps or lexical heads, keeping the words a labelled cue wraps."""
    s = _STEP_CUE_MD_RE.sub(lambda m: _cue_words(m.group(2), m.group(1)), s)
    return _STEP_CUE_HTML_RE.sub(lambda m: _cue_words(m.group(1), m.group(2)), s)


def strip_title_footnotes(s: str) -> str:
    """Remove inline ^[footnote] annotations from a slide title."""
    return _INLINE_FOOTNOTE_RE.sub("", strip_step_cues(s)).strip()


def _norm_text(s: str) -> str:
    """Normalised text for matching source units to measurement blocks."""
    s = strip_step_cues(s)
    s = _BR_RE.sub(" ", s)
    s = re.sub(r"\s+", " ", s).strip()
    return s


def word_tokens(text: str) -> list[str]:
    """Split text into word tokens, splitting out ellipsis as [ellipsis].

    The literal ``...`` / ``…`` is preserved in the unit's ``text`` field;
    in the *token stream* it appears as the ``[ellipsis]`` token. Nothing
    here strips ellipses, indent, or bullet markers -- that is the point
    of the token-preservation check (brief SS8).
    """
    text = strip_step_cues(text)
    text = text.replace("…", " ... ")
    text = re.sub(r"\.\.\.", " [ellipsis] ", text)
    # Inline math is opaque even inside a bullet: one token, no TeX words.
    text = _INLINE_MATH_RE.sub(" [MATH] ", text)
    return [t for t in text.split() if t]


def split_sentences(text: str) -> list[str]:
    """Split bullet text into sentences. Ellipsis is NOT a sentence end."""
    text = strip_step_cues(text)
    placeholder = "\x00ELLIPSIS\x00"
    tmp = text.replace("…", placeholder)
    tmp = re.sub(r"\.\.\.", placeholder, tmp)
    # Split on . ! ? followed by whitespace + capital (or end of string).
    parts = re.split(r"(?<=[.!?])\s+(?=[A-Z\"'“])", tmp)
    out = []
    for p in parts:
        p = p.replace(placeholder, "...").strip()
        if p:
            out.append(p)
    return out or ([text.strip()] if text.strip() else [])


def head_word(text: str) -> str | None:
    """First content word of a unit (lowercased), for lexicalization."""
    stop = {"the", "a", "an", "this", "that", "these", "those", "it",
            "we", "you", "they", "he", "she", "in", "on", "for", "with"}
    for tok in word_tokens(text):
        w = re.sub(r"[^a-zA-Z']", "", tok).lower()
        if w and w not in stop and tok != ELLIPSIS and tok != MATH:
            return w
    return None


def connective(text: str) -> str | None:
    """First connective in a unit (clause introducer), if any."""
    for tok in word_tokens(text):
        w = re.sub(r"[^a-zA-Z]", "", tok).lower()
        if w in CONNECTIVES:
            return w
    return None


# ---------------------------------------------------------------------------
# Parsed units
# ---------------------------------------------------------------------------

@dataclass
class Unit:
    kind: str  # "bullet" | "paragraph" | "math" | "image" | "code"
               # | "title" | "tab" | "pause" | "seq" (marker kinds)
    text: str = ""
    indent: int = 0            # 0 = main bullet, 1 = subbullet, 2+ = too deep
    centered: bool = False
    column_group: int | None = None  # outer :::: {.columns} id in slide
    column_index: int | None = None  # 1-based ::: {.column} index in group
    inferred_figure: bool = False  # image unit inferred from a chunk
    figure_reason: str = ""        # why it was inferred (see _classify_chunk)
    has_manual_break: bool = False
    manual_break_word_index: int | None = None  # words before first <br>
    tokens: list[str] = field(default_factory=list)  # token stream for unit
    warnings: list[str] = field(default_factory=list)
    # Filled by measurement injection:
    wrapped_boundaries: list[int] = field(default_factory=list)  # word idx
    authored_break_boundaries: list[int] = field(default_factory=list)
    lines: list[str] = field(default_factory=list)
    reflow_lines: list[int] = field(default_factory=list)
    match_quality: str = "unmeasured"  # "exact" | "mismatch" | "unmeasured"

    @property
    def has_wrapped(self) -> bool:
        return bool(self.wrapped_boundaries)

    @property
    def has_ellipsis(self) -> bool:
        return ELLIPSIS in self.tokens

    @property
    def word_count(self) -> int:
        return sum(1 for t in self.tokens if not t.startswith("[")
                   or t in (ELLIPSIS,))

    def sentences(self) -> list[str]:
        return split_sentences(self.text) if self.text else []


@dataclass
class Slide:
    index: int
    title: str | None = None
    title_level: int | None = None
    title_wrapped: bool = False
    title_wrap_breaks: list[str] = field(default_factory=list)
    units: list[Unit] = field(default_factory=list)
    source_lines: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    is_deck: bool = True

    # -- derived views -----------------------------------------------------
    def bullets(self) -> list[Unit]:
        return [u for u in self.units if u.kind == "bullet"]

    def tokens(self) -> list[str]:
        out: list[str] = []
        for u in self.units:
            out.extend(u.tokens)
        return out

    def features(self) -> dict:
        bullets = self.bullets()
        return {
            "n_bullets": len(bullets),
            "n_subbullets": sum(1 for b in bullets if b.indent == 1),
            "max_depth": max((b.indent for b in bullets), default=-1),
            "has_picture": any(u.kind == "image" for u in self.units),
            "picture_above_text": _picture_above_text(self),
            "title_wrapped": self.title_wrapped,
            "n_figures": sum(1 for u in self.units if u.kind == "image"),
            "n_inferred_figures":
                sum(1 for u in self.units
                    if u.kind == "image" and u.inferred_figure),
            "n_code": sum(1 for u in self.units if u.kind == "code"),
            # Marker-token counts (proposal; grammar ignores these kinds).
            "n_tabs": sum(1 for u in self.units if u.kind == "tab"),
            "n_pauses": sum(1 for u in self.units if u.kind == "pause"),
            "n_seqs": sum(1 for u in self.units if u.kind == "seq"),
            "n_math": sum(1 for u in self.units if u.kind == "math"),
            "n_centered": sum(1 for u in self.units if u.centered),
            "n_wrapped_bullets": sum(1 for b in bullets if b.has_wrapped),
            "n_manual_break_bullets":
                sum(1 for b in bullets if b.has_manual_break),
            "n_ellipsis": sum(1 for b in bullets if b.has_ellipsis),
            "total_wrapped_boundaries":
                sum(len(b.wrapped_boundaries) for b in bullets),
        }


def is_text_vertically_above_image(text_unit: Unit, img_unit: Unit) -> bool:
    """Return True when text_unit precedes img_unit vertically (not in a sibling column)."""
    if (text_unit.column_group is not None
            and text_unit.column_group == img_unit.column_group
            and text_unit.column_index != img_unit.column_index):
        return False
    return True


def _picture_above_text(slide: Slide) -> bool | None:
    # Figure units only: Markdown images AND figures inferred from
    # chunks (kind "image"). Echoed code (kind "code") is NOT a figure
    # and never counts here; dropped chunks leave no unit at all.
    # Prose/bullets in an earlier sibling `.column` of the same `.columns`
    # group are BESIDE the figure, not above it.
    img_idx = next((i for i, u in enumerate(slide.units)
                    if u.kind == "image"), None)
    if img_idx is None:
        return None
    img_unit = slide.units[img_idx]
    first_above_text = next(
        (i for i, u in enumerate(slide.units[:img_idx])
         if u.kind in ("bullet", "paragraph")
         and is_text_vertically_above_image(u, img_unit)),
        None,
    )
    return first_above_text is None


# ---------------------------------------------------------------------------
# Source parsing
# ---------------------------------------------------------------------------

def _indent_step(spaces: str) -> int:
    """Quantized indent step: 2 spaces per step.

    0-1 spaces -> step 0, 2-3 -> step 1, 4-5 -> step 2, and so on.
    David's files are sloppy by +/-1 space (1-space main bullets,
    3-space subbullets), so a raw 1-space difference is noise, not a
    level. The step, not the raw count, feeds the relative rule below.
    """
    return len(spaces.expandtabs(4)) // 2


def _relative_indent_level(step: int,
                           stack: list[tuple[int, int]]) -> int:
    """Relative bullet level within one slide.

    ``stack`` is the ``(step, level)`` of every bullet seen so far in
    this slide, in order. The level is one deeper than the nearest
    preceding bullet with a strictly smaller step, or 0 if there is
    none. Consequences, all verified against the fall-2024 corpus:

    * a 4-space bullet directly under a 0-space main bullet is a
      subbullet (level 1), NOT DeepNesting -- e.g. Lecture3 lines
      93-96, runs of ``    - ...`` ellipsis continuations;
    * a 4-space bullet under a 2-space subbullet IS level 2 -- e.g.
      train slide 0 ("Plan for Today") and slide 2 ("The Social
      Pressure Experiment"), where the 4-space bullets elaborate the
      2-space bullet above them;
    * a slide's first bullet is level 0 even if indented (orphan
      subbullet, e.g. from concatenation merges -- same fallback the
      grammar already uses for orphan subbullets).
    """
    for prev_step, prev_level in reversed(stack):
        if prev_step < step:
            return prev_level + 1
    return 0


def _strip_front_matter(lines: list[str]) -> list[str]:
    """Drop a leading YAML front-matter block (--- ... ---)."""
    start = 0
    while start < len(lines) and not lines[start].strip():
        start += 1
    if start < len(lines) and lines[start].strip() == "---":
        for i in range(start + 1, len(lines)):
            if lines[i].strip() in ("---", "..."):
                return lines[i + 1:]
    return lines


def _is_reveal_deck(lines: list[str]) -> bool:
    """Return False when YAML front matter declares a non-Reveal format (e.g. live-html)."""
    start = 0
    while start < len(lines) and not lines[start].strip():
        start += 1
    if start < len(lines) and lines[start].strip() == "---":
        fm_lines: list[str] = []
        for i in range(start + 1, len(lines)):
            if lines[i].strip() in ("---", "..."):
                break
            fm_lines.append(lines[i])
        fm_text = "\n".join(fm_lines).lower()
        if re.search(r"^\s*format\s*:", fm_text, re.MULTILINE):
            return "reveal" in fm_text
    return True


_NON_STUDENT_DIV_RE = re.compile(
    r"^:{3,}\s*(?:\{[^}]*\.(?:notes|discussion|hidden)\b[^}]*\}|(?:notes|discussion|hidden)\b)",
    re.IGNORECASE,
)
_DIV_OPENER_RE = re.compile(r"^:{3,}\s*\S")
_DIV_CLOSER_RE = re.compile(r"^:{3,}\s*$")
_LIBRARY_HEADING_RE = re.compile(
    r"^#{1,2}\s+.*\{[^}]*(?:\.library\b|visibility\s*=\s*[\"']hidden[\"'])[^}]*\}\s*$",
    re.IGNORECASE,
)


def _strip_non_student_lines(lines: list[str]) -> list[str]:
    """Strip non-student-visible content outside code fences:
    - Single-line and multi-line HTML comments (<!-- ... -->)
    - ::: {.notes}, ::: {.discussion ...}, and ::: {.hidden ...} fenced divs
      (including any nested ::: divs inside them).
    """
    out: list[str] = []
    in_fence = False
    in_html_comment = False
    skip_div_depth = 0

    for raw in lines:
        stripped = raw.strip()
        # A fence closes only on a bare ``` line (CommonMark): a ```{r}
        # line inside an open fence is content, not a closer.
        if in_fence:
            if stripped == "```":
                in_fence = False
            if skip_div_depth == 0:
                out.append(raw)
            continue

        if not in_html_comment and _FENCE_RE.match(stripped):
            in_fence = True
            if skip_div_depth == 0:
                out.append(raw)
            continue

        line = raw
        if in_html_comment:
            end_idx = line.find("-->")
            if end_idx == -1:
                continue
            line = line[end_idx + 3:]
            in_html_comment = False

        # Remove any inline <!-- ... --> segments on this line, and detect
        # an unclosed <!-- that continues onto subsequent lines.
        while "<!--" in line:
            start_idx = line.find("<!--")
            end_idx = line.find("-->", start_idx + 4)
            if end_idx != -1:
                line = line[:start_idx] + line[end_idx + 3:]
            else:
                line = line[:start_idx]
                in_html_comment = True
                break

        stripped_line = line.strip()
        if skip_div_depth > 0:
            if _DIV_CLOSER_RE.match(stripped_line):
                skip_div_depth -= 1
            elif _DIV_OPENER_RE.match(stripped_line):
                skip_div_depth += 1
            continue

        if _NON_STUDENT_DIV_RE.match(stripped_line):
            skip_div_depth = 1
            continue

        out.append(line)
    return out


def _split_slides_with_meta(lines: list[str]) -> tuple[list[list[str]], int]:
    """Split a .qmd body into student-visible slide chunks and count skipped .library slides.

    Quarto/Reveal slide boundaries occur at:
    - ``---`` horizontal rules (outside fenced code blocks and YAML front matter)
    - ``# Title`` level-1 section headings (outside fenced code blocks)
    - ``## Title`` level-2 slide headings (outside fenced code blocks)

    Slides or `#` sections marked `{.library}` or `{visibility="hidden"}` are skipped.
    """
    body = _strip_non_student_lines(_strip_front_matter(lines))
    raw_chunks: list[list[str]] = []
    cur: list[str] = []
    in_fence = False

    def _has_content(chunk_lines: list[str]) -> bool:
        return any(
            ln.strip() and not ln.strip().startswith("<!--")
            for ln in chunk_lines
        )

    for ln in body:
        stripped = ln.strip()
        # A fence closes only on a bare ``` line (CommonMark; the same rule
        # the unit parser uses). A ```{r} line inside an open fence is
        # content, not a closer.
        if in_fence:
            if stripped == "```":
                in_fence = False
            cur.append(ln)
            continue
        if _FENCE_RE.match(stripped):
            in_fence = True
            cur.append(ln)
            continue
        if not in_fence:
            if stripped == "---":
                if _has_content(cur):
                    raw_chunks.append(cur)
                cur = []
                continue
            if re.match(r"^#{1,2}\s+\S", ln):
                if _has_content(cur):
                    raw_chunks.append(cur)
                    cur = [ln]
                else:
                    cur.append(ln)
                continue
        cur.append(ln)
    if _has_content(cur):
        raw_chunks.append(cur)

    chunks: list[list[str]] = []
    n_library_skipped = 0
    in_library_section = False
    for chunk in raw_chunks:
        heading_line = next(
            (ln.strip() for ln in chunk if re.match(r"^#{1,2}\s+\S", ln.strip())),
            None,
        )
        if heading_line is not None and heading_line.startswith("# "):
            in_library_section = bool(_LIBRARY_HEADING_RE.match(heading_line))
            if in_library_section:
                n_library_skipped += 1
                continue
        if in_library_section:
            n_library_skipped += 1
            continue
        if heading_line is not None and _LIBRARY_HEADING_RE.match(heading_line):
            n_library_skipped += 1
            continue
        chunks.append(chunk)
    return chunks, n_library_skipped


def _split_slides(lines: list[str]) -> list[list[str]]:
    """Split a .qmd body into student-visible slide chunks."""
    return _split_slides_with_meta(lines)[0]


# ---------------------------------------------------------------------------
# Code-chunk classification (figure inference)
# ---------------------------------------------------------------------------
# Rule (task, Nov 12 2026), in precedence order -- see also the module
# docstring. `_quarto.yml` sets execute: echo: false, so a chunk's code
# is invisible unless echoed.
#
#   1. Raw blocks (```{=html}) -> dropped.
#   2. Echoed (#| echo: true, //| echo: true) -> [CODE], never a figure
#      (echoed + eval: false is code only, no figure).
#   3. Suppressed (eval: false / include: false, not echoed) -> dropped.
#   4. label: fig-* -> figure (Quarto figure by definition).
#   5. Body evidence at brace depth 0 (not an assignment RHS, not inside
#      a function definition / control block) -> figure:
#        plot:  ggplot()/geom_*/stat_*(), any *plot*() call (plot(),
#               plot.ATT.estimate(), plothist(), ...), scatter*(),
#               histogram(s), hist.group(), jitter(), with_annotations(),
#               with.summaries(), lsq.plot(),
#               plot.sampling.distribution, plot.image, exercise/solution
#               .grid(), a bare plot object (social.pressure.plot,
#               same$plot, pop.lsq.plot), a line starting with a plot
#               object, or a ggplot `+` chain (x + geom_*/scale_*/a bare
#               layer object). A ggplot() assigned to a variable
#               (pop.plot = ggplot(...)) is NOT output and is skipped, as
#               is a ggplot() inside a function definition.
#        table: data.frame()/summary()/table()/kable() (incl. a kable pipe
#               stage) or style.tab() at top level.
#        widget: viewof / Inputs.* (ojs interactive controls).
#   6. Figure options (#| fig-width / fig-height / fig-asp / fig-cap /
#      fig-subcap / layout-ncol / layout-nrow / layout-row / out-height /
#      out-width, plus the knitr dot spellings fig.width / fig.height)
#      + ANY other top-level output expression (a bare
#      identifier or call that is not an assignment/def/control/library/
#      invisible-return call) -> figure. This is the options-first
#      tiebreaker: the author sized a figure for this chunk. It is the
#      known weak spot -- one held-out chunk (Deltahat.1, a bare scalar
#      with fig-width: 12) is counted as a figure on this rule; see the
#      figure-fix report. It also catches genuine ggplot chains built
#      from custom layer functions (po.and.means() + scale_x) that the
#      name-based chain rule cannot see.
#   7. Otherwise -> dropped entirely, never [CODE].
# A bare identifier with no plot-ish name and no figure options (sam,
# example_formula, Deltahat.1.no.ipw -- a data frame / formula / scalar
# printout) is dropped: it is text output, not a plot/table/widget.
# A bare numeric print (mean(...)) is likewise dropped. webr/ojs chunks
# follow the same rule: autorun does not make a figure, and a webr editor
# is not [CODE] unless echoed.
#
# All of this is heuristic source inference, not a render: brace/paren
# counting is naive (strings are not parsed), and a bare identifier is
# judged by its name and the chunk options, not by a symbol table.
# Corpus calibration: train 413 chunks -> 310 figure / 19 code / 84
# dropped (83 no-output, 1 suppressed); held-out 131 chunks -> 90
# figure / 1 code / 40 dropped (39 no-output, 1 raw {=html}). See
# phase2/figure-fix/extractor-fix.md.

# Chunk option keys may use knitr's dot spelling (fig.width) as well as
# Quarto's hyphen spelling (fig-width): the key pattern allows '.'.
_CHUNK_OPTION_RE = re.compile(r"^(?:#|//)\|\s*([\w.-]+)\s*:\s*(.*)$")
_FIG_OPTION_KEYS = {
    "fig-width", "fig-height", "fig-asp", "fig-cap", "fig-subcap",
    "layout-ncol", "layout-nrow", "layout-row", "out-height", "out-width",
    # Knitr dot spellings of the same options (R5; eval.md §9.2).
    # Only fig.width occurs in the fall-2024 corpus (10 chunks, all
    # already figure via body evidence); fig.height is accepted for
    # symmetry, it does not occur in the corpus.
    "fig.width", "fig.height",
}
_ASSIGN_RE = re.compile(r"^[\w.$\'\"\[\]]+\s*(<-|=(?!=))")
_FUNCDEF_RE = re.compile(r"(=|<-)\s*function\s*\(")
_CONTROL_RE = re.compile(r"^(for|if|while|repeat)\s*\(")
_LIBRARY_RE = re.compile(r"^(library|require)\s*\(")
# Calls that return invisibly (no visible output): set.seed(), theme
# settings, stopifnot(), options()/par(). A chunk whose only
# top-level expressions are these renders nothing -- even with
# figure options set (train slide 43 'Before the Election' sets
# out-height/fig-asp on a chunk that only seeds and assigns).
_INVISIBLE_CALL_RE = re.compile(
    r"^(set\.seed|theme_set|theme_update|stopifnot|options|par"
    r"|invisible)\s*\(")
_PLOT_CALL_RE = re.compile(
    r"\b(ggplot|geom_\w+|stat_\w+|lsq\.plot|with_annotations|histograms?"
    r"|scatter[\w.]*|jitter|plot\.sampling\.distribution|plot\.image"
    r"|plothist|exercise\.grid|solution\.grid|with\.summaries|hist\.group"
    r"|include_graphics|plt\.\w+|sns\.\w+|[\w.]*plot[\w.]*)\s*\(")
_TABLE_CALL_RE = re.compile(
    r"\b(data\.frame|summary|table|style\.tab)\s*\(|\bkable\b")
_BARE_PLOT_NAME_RE = re.compile(
    r"(plot|scatter|jitter|histogram|map|tally|grid|curve)", re.IGNORECASE)
_PLOT_OBJ_START_RE = re.compile(r"^[\w.$]*plot\b")
_BARE_IDENT_RE = re.compile(r"^[\w.$]+$")
_CHAIN_RE = re.compile(r"^[\w.$]+(?:\([^)]*\))?\s*\+\s*(.+)$")
_LAYER_CALL_RE = re.compile(
    r"^(geom_|stat_|scale_|guides|labs|theme|facet_|coord_|xlim|ylim"
    r"|with_annotations|aes)\w*\s*\(")
_LAYER_BARE_RE = re.compile(r"^[A-Za-z_.][\w.$]*\s*(\+|$)")


def _parse_chunk_options(body: list[str]) -> dict:
    """Chunk options from #| / //| lines (keys lowercased)."""
    opts: dict[str, str] = {}
    for ln in body:
        m = _CHUNK_OPTION_RE.match(ln.strip())
        if m:
            opts[m.group(1).lower()] = m.group(2).strip()
    return opts


def _logical_lines(body: list[str]) -> list[tuple[str, int]]:
    """Join physical lines into logical lines, with brace depth.

    A logical line continues while parens are unbalanced or the line
    ends with a continuation operator (``+``, ``|>``, ``%>%``, ``,``).
    A line containing ``{`` / ``}`` ends a logical line (function /
    control bodies are brace-nested, so their contents sit at depth > 0
    and are never output evidence). Option lines, blank lines and
    full-line comments are skipped; a trailing `` # comment`` is
    stripped. Strings are not parsed -- brace/paren counting is naive
    (documented approximation).
    """
    out: list[tuple[str, int]] = []
    buf = ""
    buf_depth = 0
    brace = 0
    paren = 0
    for raw in body:
        s = raw.rstrip("\n").strip()
        if not s or s.startswith("#|") or s.startswith("//|"):
            continue
        if s.startswith("#") or s.startswith("//"):
            continue
        s = re.sub(r"\s+#.*$", "", s)
        if not s:
            continue
        depth_here = brace
        if "{" in s or "}" in s:
            if buf.strip():
                out.append((buf.strip(), buf_depth))
                buf = ""
            out.append((s, depth_here))
            brace += s.count("{") - s.count("}")
            if brace < 0:
                brace = 0
            paren = 0
            continue
        if not buf:
            buf_depth = depth_here
        buf = (buf + " " + s).strip() if buf else s
        paren += s.count("(") + s.count("[") - s.count(")") - s.count("]")
        if paren <= 0:
            paren = 0
            if not re.search(r"(\+|\|>|%>%|,)\s*$", s):
                out.append((buf, buf_depth))
                buf = ""
    if buf.strip():
        out.append((buf.strip(), buf_depth))
    return out


def _chunk_output_evidence(body: list[str]) -> list[tuple[str, str]]:
    """Top-level output evidence in a chunk body, in source order.

    Returns ``[(kind, detail)]`` with kind in ``plot`` / ``table`` /
    ``widget`` / ``other``. ``other`` is a top-level expression that is
    not an assignment, definition, control statement or library call
    and is not recognised as plot/table/widget (e.g. a bare ``sam`` or
    ``mean(...)``). Only brace-depth-0 lines are considered.
    """
    ev: list[tuple[str, str]] = []
    for s, depth in _logical_lines(body):
        if depth != 0:
            continue
        if re.match(r"^[{}\s]+$", s):
            continue  # a lone brace line is not an output expression
        if (_FUNCDEF_RE.search(s) or _CONTROL_RE.match(s)
                or _LIBRARY_RE.match(s) or _INVISIBLE_CALL_RE.match(s)
                or _ASSIGN_RE.match(s)):
            continue  # definition / control / library / invisible /
            # assignment: no output
        detail = s[:60]
        if "viewof" in s or "Inputs." in s:
            ev.append(("widget", detail))
        elif _PLOT_CALL_RE.search(s):
            ev.append(("plot", detail))
        elif _TABLE_CALL_RE.search(s):
            ev.append(("table", detail))
        elif _PLOT_OBJ_START_RE.match(s):
            ev.append(("plot", detail))
        elif _CHAIN_RE.match(s):
            rest = _CHAIN_RE.match(s).group(1).strip()
            if (_LAYER_CALL_RE.match(rest)
                    or _LAYER_BARE_RE.match(rest)
                    or re.search(r"\bscale_\w+\b|\bscales\b", rest)):
                ev.append(("plot", detail))
            else:
                ev.append(("other", detail))
        elif _BARE_IDENT_RE.match(s):
            if _BARE_PLOT_NAME_RE.search(s):
                ev.append(("plot", detail))
            else:
                ev.append(("other", detail))
        else:
            ev.append(("other", detail))
    return ev


def _classify_chunk(lang: str, fence_rest: str,
                    body: list[str]) -> tuple[str, str, str]:
    """Classify a fenced chunk -> (kind, reason, detail).

    kind is ``"code"`` (echoed: emit one [CODE] unit), ``"figure"``
    (emit one [IMG inferred] unit; detail names the evidence) or
    ``"drop"`` (emit nothing). ``fence_rest`` is the text after the
    language in the opener (a chunk label such as ``bootstrap.sample``,
    or inline options); ``lang`` is the engine (``r`` / ``webr`` /
    ``ojs`` / ``""`` for a plain fence / ``"=html"`` for raw blocks).
    """
    if lang.startswith("="):
        return ("drop", "raw-block", "")
    opts = _parse_chunk_options(body)
    label = opts.get("label", "")
    if not label and fence_rest:
        tok = fence_rest.strip().split(",")[0].strip()
        if tok and "=" not in tok:
            label = tok
    if opts.get("echo", "").strip().lower() == "true":
        return ("code", "echo:true", label)
    if (opts.get("eval", "").strip().lower() == "false"
            or opts.get("include", "").strip().lower() == "false"):
        return ("drop", "eval:false/include:false", label)
    if label.startswith("fig-"):
        return ("figure", "label:fig-*", label)
    if any("<svg" in ln for ln in body):
        return ("figure", "svg", label or "<svg>")
    ev = _chunk_output_evidence(body)
    for kind in ("widget", "plot", "table"):
        for k, detail in ev:
            if k == kind:
                return ("figure", kind, detail)
    if ev and any(k in opts for k in _FIG_OPTION_KEYS):
        return ("figure", "fig-options+output-expression", ev[0][1])
    return ("drop", "no-plot/table/widget-output", label)


def _figure_key(body: list[str]) -> str:
    """Dedupe key for a chunk figure: options/comments stripped, ws folded."""
    parts = []
    for ln in body:
        s = ln.strip()
        if not s or s.startswith("#|") or s.startswith("//|"):
            continue
        parts.append(s)
    return re.sub(r"\s+", " ", " ".join(parts)).strip()


# ---------------------------------------------------------------------------
# Div fences (tab / pause / seq tokens)
# ---------------------------------------------------------------------------

def _div_kind(stripped: str) -> str:
    """Kind of a div-fence opener line: center | tabset | r-stack |
    fragment | columns | column | aside | other."""
    m = re.match(r"^:{3,}\s*(.*)$", stripped)
    rest = (m.group(1) or "").strip()
    if ".center" in rest:
        return "center"
    if "panel-tabset" in rest:
        return "tabset"
    if "r-stack" in rest:
        return "r-stack"
    if (rest == "fragment" or rest.startswith("fragment")
            or ".fragment" in rest):
        return "fragment"
    if re.search(r"\bcolumns\b", rest):
        return "columns"
    if re.search(r"\bcolumn\b", rest):
        return "column"
    if rest == "aside":
        return "aside"
    return "other"


def _current_tabset_id(div_stack: list) -> int | None:
    for kind, tid in reversed(div_stack):
        if kind == "tabset":
            return tid
    return None


def _current_columns_group(div_stack: list) -> int | None:
    for kind, payload in reversed(div_stack):
        if kind == "columns":
            return payload
    return None


def _current_column_pos(div_stack: list) -> tuple[int | None, int | None]:
    for kind, payload in reversed(div_stack):
        if kind == "column" and isinstance(payload, tuple):
            return payload
    return (None, None)


def _current_rstack_id(div_stack: list) -> int | None:
    for kind, payload in reversed(div_stack):
        if kind == "r-stack" and isinstance(payload, int):
            return payload
    return None


def _parse_slide(chunk: list[str], index: int, is_deck: bool = True) -> Slide:
    slide = Slide(index=index, source_lines=list(chunk), is_deck=is_deck)
    centered = False
    # (indent step, level) of bullets seen so far in THIS slide, for the
    # relative-indent rule. Reset per slide: levels never carry across
    # a slide boundary.
    indent_stack: list[tuple[int, int]] = []
    # Open divs as (kind, tabset_id); tabset ids count tabset instances
    # in this slide, for the count-once-per-tabset figure dedupe.
    div_stack: list[tuple[str, object]] = []
    tabset_counter = 0
    rstack_counter = 0
    columns_group_counter = 0
    column_counter_by_group: dict[int, int] = {}
    seen_figures: dict[int, set[str]] = {}  # tabset id -> figure keys
    seen_rstack_bullets: dict[int, set[tuple[int, str]]] = {}  # rstack id -> (indent, text)
    # Open r-stacks as [seq_unit, n_fragment_children]; a stack that
    # closes with < 2 fragment children is a singleton, not a sequence,
    # and its [seq] unit is retracted.
    rstack_state: list[list] = []
    i = 0
    while i < len(chunk):
        raw = chunk[i]
        line = raw.rstrip("\n")
        stripped = line.strip()
        col_group, col_index = _current_column_pos(div_stack)

        # Fenced chunk: capture the whole chunk, classify it, emit at
        # most one unit ([CODE] if echoed, [IMG inferred] if it outputs
        # a figure, nothing otherwise). A plain ``` fence is an anonymous
        # code block and is [CODE] (old behaviour; it never opens in the
        # fall-2024 corpus, where plain ``` lines are all closers).
        if _FENCE_RE.match(stripped):
            m_open = re.match(r"^```\s*(?:\{([^}]*)\})?", stripped)
            lang, fence_rest = "", ""
            if m_open and m_open.group(1) is not None:
                head = m_open.group(1).strip()
                if "," in head:
                    lang = head.split(",", 1)[0].strip()
                    fence_rest = head.split(",", 1)[1]
                else:
                    parts = head.split(None, 1)
                    lang = parts[0] if parts else ""
                    fence_rest = parts[1] if len(parts) > 1 else ""
            body: list[str] = []
            j = i + 1
            while j < len(chunk) and chunk[j].strip() != "```":
                body.append(chunk[j].rstrip("\n"))
                j += 1
            kind, reason, detail = _classify_chunk(lang, fence_rest, body)
            if kind == "code":
                slide.units.append(Unit(
                    kind="code", column_group=col_group,
                    column_index=col_index, tokens=[CODE]))
            elif kind == "figure":
                tid = _current_tabset_id(div_stack)
                key = ("chunk", _figure_key(body))
                if tid is None or key not in seen_figures.setdefault(tid,
                                                                     set()):
                    if tid is not None:
                        seen_figures[tid].add(key)
                    slide.units.append(Unit(
                        kind="image", text=detail, centered=centered,
                        column_group=col_group, column_index=col_index,
                        inferred_figure=True, figure_reason=reason,
                        tokens=[IMG_INFERRED]
                        + ([CENTERED] if centered else [])))
            # kind == "drop": no unit at all, never [CODE].
            i = j + 1
            continue
        if not stripped or stripped.startswith("<!--"):
            i += 1
            continue
        # Quarto shortcodes ({{< include ... >}}) are invisible markup.
        if stripped.startswith("{{<"):
            i += 1
            continue
        # Div fences: invisible markup, except the three proposal tokens.
        if stripped.startswith(":::"):
            if re.match(r"^:{3,}\s*$", stripped):
                if div_stack:
                    dkind, _tid = div_stack.pop()
                    if dkind == "center":
                        centered = any(k == "center"
                                       for k, _ in div_stack)
                    elif dkind == "r-stack" and rstack_state:
                        seq_unit, n_child = rstack_state.pop()
                        if n_child < 2:
                            slide.units[:] = [
                                u for u in slide.units if u is not seq_unit]
                i += 1
                continue
            dkind = _div_kind(stripped)
            if dkind == "center":
                div_stack.append(("center", None))
                centered = True
            elif dkind == "tabset":
                tabset_counter += 1
                div_stack.append(("tabset", tabset_counter))
            elif dkind == "columns":
                columns_group_counter += 1
                div_stack.append(("columns", columns_group_counter))
            elif dkind == "column":
                # If a sibling ::: {.column} opens while an unclosed
                # column is on top of div_stack (or with the same ::: fence
                # count), pop the previous column only if needed; normal
                # Quarto closes ::: before opening the next ::: {.column}.
                cg_id = _current_columns_group(div_stack)
                if cg_id is None:
                    columns_group_counter += 1
                    cg_id = columns_group_counter
                    div_stack.append(("columns", cg_id))
                c_idx = column_counter_by_group.get(cg_id, 0) + 1
                column_counter_by_group[cg_id] = c_idx
                div_stack.append(("column", (cg_id, c_idx)))
                indent_stack = []
            elif dkind == "r-stack":
                rstack_counter += 1
                div_stack.append(("r-stack", rstack_counter))
                seq_unit = Unit(kind="seq", tokens=[SEQ])
                slide.units.append(seq_unit)
                rstack_state.append([seq_unit, 0])
            elif dkind == "fragment":
                in_rstack = any(k == "r-stack" for k, _ in div_stack)
                div_stack.append(("fragment", None))
                if in_rstack:
                    indent_stack = []
                    if rstack_state:
                        rstack_state[-1][1] += 1
                else:
                    slide.units.append(Unit(kind="pause", tokens=[PAUSE]))
            else:
                div_stack.append((dkind, None))
            i += 1
            continue

        # Pandoc/Quarto Reveal slide pause (`. . .` on its own line).
        if is_deck and re.match(r"^\.\s+\.\s+\.$", stripped):
            slide.units.append(Unit(kind="pause", text=". . .", tokens=[PAUSE]))
            i += 1
            continue

        # ### headings: a tab label inside a panel-tabset emits one
        # [tab] token (title text dropped); elsewhere dropped silently
        # (column headings, subsection headings -- not bullet text).
        # This check comes BEFORE the empty-heading check: an empty
        # `###` inside a tabset is still a tab (e.g. train slide 5
        # Step 1a has two empty-### tabs around the same plot).
        if re.match(r"^###(?!#)", stripped):
            if any(k == "tabset" for k, _ in div_stack):
                slide.units.append(Unit(kind="tab", tokens=[TAB]))
            i += 1
            continue
        if re.match(r"^#{3,}", stripped):
            i += 1
            continue

        # Empty heading (any level): invisible markup, not a unit and
        # not a title (fixes bare `##` becoming a paragraph named `##`).
        if re.match(r"^#{1,6}\s*$", stripped):
            i += 1
            continue

        # Title: first ## / # heading in the chunk.
        if stripped.startswith("## ") or stripped.startswith("# "):
            level = 2 if stripped.startswith("## ") else 1
            title = re.sub(r"\s*\{[^}]*\}\s*$", "",
                           stripped.lstrip("#").strip())
            if slide.title is None:
                slide.title = title
                slide.title_level = level
                slide.units.append(Unit(kind="title", text=title))
            else:
                slide.units.append(Unit(kind="paragraph", text=title))
            i += 1
            continue

        # Display math: $$ ... $$ possibly spanning lines; opaque [MATH].
        if stripped.startswith("$$"):
            math_lines = [line]
            if stripped.count("$$") < 2:
                j = i + 1
                while j < len(chunk):
                    math_lines.append(chunk[j].rstrip("\n"))
                    if "$$" in chunk[j]:
                        break
                    j += 1
                i = j
            slide.units.append(Unit(
                kind="math", text=" ".join(math_lines),
                centered=centered, column_group=col_group,
                column_index=col_index,
                tokens=[MATH] + ([CENTERED] if centered else [])))
            i += 1
            continue

        # Image on its own line (possibly with attributes). A Markdown
        # image is a figure, not inferred. Inside a tabset the same
        # image in several tabs counts once (same per-tabset dedupe as
        # chunk figures).
        m_img = _IMAGE_RE.search(stripped)
        if m_img and stripped.startswith("!["):
            tid = _current_tabset_id(div_stack)
            key = ("md", m_img.group(2))
            if tid is not None and key in seen_figures.setdefault(tid,
                                                                  set()):
                i += 1
                continue
            if tid is not None:
                seen_figures[tid].add(key)
            slide.units.append(Unit(
                kind="image", text=m_img.group(1), centered=centered,
                column_group=col_group, column_index=col_index,
                tokens=[IMG] + ([CENTERED] if centered else [])))
            i += 1
            continue

        # Bullet (depth from leading whitespace -- in the MD itself,
        # relative to earlier bullets in this slide, not absolute).
        m = _BULLET_RE.match(line)
        if m:
            step = _indent_step(m.group(1))
            indent = _relative_indent_level(step, indent_stack)
            indent_stack.append((step, indent))
            text = m.group(3)
            unit = _parse_text_unit("bullet", text, indent, centered,
                                    col_group, col_index)
            rs_id = _current_rstack_id(div_stack)
            if rs_id is not None:
                b_key = (indent, unit.text)
                if b_key in seen_rstack_bullets.setdefault(rs_id, set()):
                    i += 1
                    continue
                seen_rstack_bullets[rs_id].add(b_key)
            slide.units.append(unit)
            i += 1
            continue

        # Skip Markdown pipe-table rows (`| col | col |`).
        if stripped.startswith("|") and stripped.endswith("|"):
            i += 1
            continue

        # Anything else non-empty: a paragraph / centred text line.
        # Strip a trailing {.class} attribute block, keep the words.
        text = re.sub(r"\s*\{[^}]*\}\s*$", "", stripped)
        if text:
            slide.units.append(_parse_text_unit("paragraph", text, 0,
                                                centered, col_group,
                                                col_index))
        i += 1
    return slide


def _parse_text_unit(kind: str, text: str, indent: int,
                     centered: bool,
                     column_group: int | None = None,
                     column_index: int | None = None) -> Unit:
    """Build a bullet/paragraph unit and its token stream.

    Token order for a bullet: [indent:N] [bullet|subbullet] <words...>
    with [ellipsis] split out of the words and [manual-break] inserted
    where the source has a <br>. [break] between authored sentences is
    added by the tree builder / rater, not here: at this stage a bullet's
    sentences are just words in sequence, and only the source <br>
    (manual) and rendered [wrapped] boundaries split them.
    """
    text = strip_step_cues(text)
    unit = Unit(kind=kind, text=_BR_RE.sub(" ", text).strip(),
                indent=indent, centered=centered,
                column_group=column_group, column_index=column_index)
    br = _BR_RE.search(text)
    if br:
        unit.has_manual_break = True
        unit.manual_break_word_index = len(word_tokens(text[:br.start()]))
    toks: list[str] = []
    if centered:
        toks.append(CENTERED)
    if kind == "bullet":
        toks.append(f"[indent:{indent}]")
        toks.append(SUBBULLET if indent >= 1 else BULLET)
    words = word_tokens(_BR_RE.sub(" ", text))
    if unit.has_manual_break:
        # Insert [manual-break] at the <br> word boundary, in token order.
        idx = unit.manual_break_word_index or 0
        # word_tokens() above already dropped the <br>; re-insert marker.
        words = words[:idx] + [MANUAL_BREAK] + words[idx:]
    toks.extend(words)
    unit.tokens = toks
    return unit


def parse_qmd_with_meta(path: str) -> tuple[list[Slide], dict]:
    """Parse a .qmd file into student-visible slides plus extraction metadata."""
    with open(path, encoding="utf-8") as fh:
        lines = fh.read().splitlines()
    is_deck = _is_reveal_deck(lines)
    chunks, n_library_skipped = _split_slides_with_meta(lines)
    slides = [_parse_slide(c, n, is_deck=is_deck)
              for n, c in enumerate(chunks)]
    if len(slides) > 1 and slides[0].title is None and not slides[0].units:
        slides = slides[1:]
        for idx, s in enumerate(slides):
            s.index = idx
    return slides, {
        "n_library_skipped": n_library_skipped,
        "is_deck": is_deck,
    }


def parse_qmd(path: str) -> list[Slide]:
    """Parse a .qmd file into slides (source stage only, no measurement)."""
    return parse_qmd_with_meta(path)[0]


# ---------------------------------------------------------------------------
# Measurement injection (the rendered-deck stage)
# ---------------------------------------------------------------------------

def inject_measurements(slides: list[Slide],
                        measurements: dict) -> list[str]:
    """Inject [wrapped]/[break]/[manual-break] tokens from measurer blocks.

    ``measurements`` is ``{"slides": [{"slide_index": n, "blocks": [...]}]}``
    in the TLDA shape (tlda-tools.md SS1.2). Returns a list of warnings.
    A block's ``lines``/``reflowLines`` describe ONLY that block; a
    boundary in ``reflowLines`` becomes ``[wrapped]`` at the word boundary
    between the two rendered lines, a boundary not in ``reflowLines``
    becomes ``[break]`` if it is an authored break or ``[manual-break]``
    if it coincides with a source ``<br>``. A manual ``<br>`` NEVER
    becomes ``[wrapped]`` -- that is the anti-gaming invariant.
    """
    warnings: list[str] = []
    by_index = {s.get("slide_index"): s
                for s in measurements.get("slides", [])}
    for slide in slides:
        meas = by_index.get(slide.index)
        if meas is None:
            warnings.append(f"slide {slide.index}: no measurement; "
                            "wrap status UNKNOWN, not assumed clean")
            slide.warnings.append("no measurement")
            continue
        title_blocks = [b for b in meas.get("blocks", [])
                        if b.get("tag") in ("h1", "h2")]
        title_units = [u for u in slide.units if u.kind == "title"]
        for t_unit, t_block in zip(title_units, title_blocks):
            t_lines = [strip_step_cues(str(ln))
                       for ln in (t_block.get("lines") or [])]
            t_reflow = sorted(set(t_block.get("reflowLines") or []))
            t_unit.lines = t_lines
            t_unit.reflow_lines = t_reflow
            t_unit.match_quality = "exact"
            if len(t_lines) > 1 and t_reflow:
                slide.title_wrapped = True
                for r_idx in t_reflow:
                    if 1 <= r_idx < len(t_lines):
                        t_unit.wrapped_boundaries.append(r_idx)
                        prev_w = t_lines[r_idx - 1].split()
                        next_w = t_lines[r_idx].split()
                        if prev_w and next_w:
                            slide.title_wrap_breaks.append(
                                f"{prev_w[-1]} ↵ {next_w[0]}")

        blocks = [b for b in meas.get("blocks", [])
                  if b.get("tag") in ("li", "p")]
        units = [u for u in slide.units
                 if u.kind in ("bullet", "paragraph")]
        pairs = _align_units_to_blocks(units, blocks)
        if len(blocks) != len(units) or len(pairs) != len(units):
            warnings.append(
                f"slide {slide.index}: {len(blocks)} measured blocks vs "
                f"{len(units)} source units; {len(pairs)} paired by text, "
                f"{len(units) - len(pairs)} source unit(s) left unmeasured")
        for unit, block in pairs:
            _inject_block(slide, unit, block, warnings)
    return warnings


def wrap_summary(slides: list[Slide]) -> dict | None:
    """Deck-level wrap rate over bullets paired with a rendered block.

    ``None`` when no bullet was measured (no measurement file, or
    nothing paired): an unmeasured deck has no wrap rate, not a zero one.
    """
    bullets = [u for s in slides for u in s.units if u.kind == "bullet"]
    measured = [u for u in bullets if u.match_quality != "unmeasured"]
    if not measured:
        return None
    wrapped = sum(1 for u in measured if u.has_wrapped)
    return {"measuredBullets": len(measured), "wrappedBullets": wrapped,
            "wrapRate": round(wrapped / len(measured), 4)}


# Minimum word-overlap (Dice) for a source unit and a rendered block to be
# the same text. Rendered text has no Markdown, renders math as [math] and
# expands inline R and citations, so exact equality almost never holds.
PAIR_MIN_SIMILARITY = 0.5


def _pair_words(text: str) -> collections.Counter:
    text = _INLINE_MATH_RE.sub(" M ", strip_step_cues(text))
    text = text.replace("[math]", " M ")
    return collections.Counter(w.lower() for w in re.findall(r"[A-Za-z]+", text))


def _pair_similarity(a: collections.Counter, b: collections.Counter) -> float:
    total = sum(a.values()) + sum(b.values())
    if total == 0:
        return 0.0
    return 2 * sum((a & b).values()) / total


def _align_units_to_blocks(units: list, blocks: list[dict]) -> list:
    """Pair source units with measured blocks in order, by text.

    A monotone alignment (each unit and block used at most once, order
    kept) maximising total word overlap; pairs below
    ``PAIR_MIN_SIMILARITY`` are never made. A source unit with no
    rendered counterpart (a bullet's continuation line parsed as its own
    paragraph, the interior of multi-line ``$$`` math) stays unmeasured
    instead of shifting every later bullet onto the wrong block.
    """
    uw = [_pair_words(u.text) for u in units]
    bw = [_pair_words(b.get("text") or " ".join(b.get("lines") or []))
          for b in blocks]
    n, m = len(units), len(blocks)
    score = [[0.0] * (m + 1) for _ in range(n + 1)]
    for i in range(1, n + 1):
        for j in range(1, m + 1):
            best = max(score[i - 1][j], score[i][j - 1])
            sim = _pair_similarity(uw[i - 1], bw[j - 1])
            if sim >= PAIR_MIN_SIMILARITY:
                best = max(best, score[i - 1][j - 1] + sim)
            score[i][j] = best
    pairs = []
    i, j = n, m
    while i > 0 and j > 0:
        sim = _pair_similarity(uw[i - 1], bw[j - 1])
        if (sim >= PAIR_MIN_SIMILARITY
                and score[i][j] == score[i - 1][j - 1] + sim):
            pairs.append((units[i - 1], blocks[j - 1]))
            i, j = i - 1, j - 1
        elif score[i][j] == score[i - 1][j]:
            i -= 1
        else:
            j -= 1
    pairs.reverse()
    return pairs


def _inject_block(slide: Slide, unit: Unit, block: dict,
                  warnings: list[str]) -> None:
    lines = [strip_step_cues(str(ln)).strip()
             for ln in (block.get("lines") or [])]
    lines = [ln for ln in lines if ln]
    reflow = set(block.get("reflowLines") or [])
    unit.lines = list(lines)
    unit.reflow_lines = sorted(reflow)
    block_text = _norm_text(block.get("text") or " ".join(lines))
    if block_text and block_text != _norm_text(unit.text):
        unit.match_quality = "mismatch"
        warnings.append(
            f"slide {slide.index}: measurement text mismatch for "
            f"{unit.kind} '{unit.text[:40]}...' -- paired by text")
    else:
        unit.match_quality = "exact" if block_text else "unmeasured"

    if len(lines) <= 1:
        return  # single rendered line: no boundary, nothing to inject

    # Word counts per rendered line give the boundary word indices.
    counts = [len(word_tokens(ln)) for ln in lines]
    if sum(counts) != unit.word_count:
        warnings.append(
            f"slide {slide.index}: word-count mismatch in "
            f"'{unit.text[:40]}...' (rendered {sum(counts)} vs source "
            f"{unit.word_count}); wrap boundaries placed by word count, "
            "verify by hand")
    boundaries = []  # (word_index_after_which, token)
    running = 0
    for k in range(1, len(lines)):
        running += counts[k - 1]
        if k in reflow:
            boundaries.append((running, WRAPPED))
            unit.wrapped_boundaries.append(running)
        elif (unit.has_manual_break
              and unit.manual_break_word_index == running):
            boundaries.append((running, MANUAL_BREAK))
            # NOTE: already present in tokens from source parsing; do not
            # duplicate -- mark it as confirmed by measurement instead.
        else:
            boundaries.append((running, BREAK))
            unit.authored_break_boundaries.append(running)

    # Rebuild the token stream inserting boundary tokens after the
    # running word count (words = non-structural tokens). Structural
    # tokens ([indent:N], [bullet], [centered], [manual-break] from the
    # source) stay in place; [wrapped]/[break] are inserted at the
    # measured boundaries.
    new_tokens: list[str] = []
    word_seen = 0
    boundary_map = {idx: tok for idx, tok in boundaries}
    for tok in unit.tokens:
        new_tokens.append(tok)
        is_word = (tok not in (BULLET, SUBBULLET, CENTERED, MANUAL_BREAK)
                   and not tok.startswith("[indent:"))
        if is_word:
            word_seen += 1
            btok = boundary_map.get(word_seen)
            if btok == MANUAL_BREAK:
                continue  # source [manual-break] already sits here
            if btok:
                new_tokens.append(btok)
    unit.tokens = new_tokens


# ---------------------------------------------------------------------------
# Annotated output
# ---------------------------------------------------------------------------

def annotated_markdown(slides: list[Slide]) -> str:
    """Human-readable annotated Markdown: one token-stream line per unit."""
    out = ["# Annotated slides (Phase 1 representation)",
           "",
           "Tokens are in the sequence, not side metadata. "
           "[wrapped] = unintentional reflow wrap; [break] = intentional "
           "break; [manual-break] = agent-inserted <br> (never a [break]). "
           "[IMG inferred] = figure inferred from a code chunk (not a "
           "Markdown image); [tab] / [pause] / [seq] are proposal tokens "
           "for a tab boundary, a bare-fragment reveal step, and an "
           "r-stack frame sequence (grammar ignores them).",
           ""]
    for slide in slides:
        out.append(f"## Slide {slide.index + 1}"
                   + (f": {slide.title}" if slide.title else ""))
        for unit in slide.units:
            if unit.kind == "title":
                continue
            out.append(" ".join(unit.tokens))
        out.append("")
    return "\n".join(out)


def to_json(slides: list[Slide]) -> dict:
    return {"slides": [
        {"index": s.index, "title": s.title,
         "features": s.features(),
         "tokens": s.tokens(),
         "warnings": s.warnings,
         "units": [
             {"kind": u.kind, "text": u.text, "indent": u.indent,
              "centered": u.centered,
              "inferred_figure": u.inferred_figure,
              "figure_reason": u.figure_reason,
              "has_manual_break": u.has_manual_break,
              "has_wrapped": u.has_wrapped,
              "has_ellipsis": u.has_ellipsis,
              "word_count": u.word_count,
              "sentences": u.sentences(),
              "tokens": u.tokens,
              "lines": u.lines, "reflow_lines": u.reflow_lines,
              "match_quality": u.match_quality}
             for u in s.units]}
        for s in slides]}


def load_measurements(path: str) -> dict:
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)
