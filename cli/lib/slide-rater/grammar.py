"""Phase 1 lexicalized PCFG for bulletization (slide-rater team).

Brief SS5 skeleton, revised only where the representation forces it:

    Slide        -> Picture Bullets | Bullets | Bullets MathBlock
                    | Picture Bullets MathBlock | MathBlock Bullets
                    | Bullets Picture        (text above figure: the
                      forbidden pattern -- a legal production with a
                      probability the corpus must earn, not a hard rule)
    Bullets      -> Bullet | Bullet Bullets
    Bullet       -> ShortSentence | ShortSentence Subbullets
                    | CompoundBroken | CompoundBroken Subbullets
                    | LongSentence | LongSentence Subbullets
                    | WrappedSentence | ManualBreakSentence | DeepNesting
    CompoundBroken -> ShortSentence ShortSentence
                    | ShortSentence ShortSentence ShortSentence
                    | (4 short sentences)
    Subbullets   -> Subbullet | Subbullet Subbullets
    Subbullet    -> ShortSentence | EllipsisContinuation
                    | LongSentence | WrappedSentence | ManualBreakSentence
    MathBlock    -> [MATH]      (opaque; lexicalized on position/centering)
    Picture      -> [IMG]       (lexicalized on position)

Lexicalization (brief SS5: "what structures go with what words, not just
structures alone"): Bullet / Subbullet / CompoundBroken productions are
conditioned on the unit's lexical key ``(head_word, connective)`` -- e.g.
``P(Bullet -> ShortSentence Subbullets | head="sample", conn="because")``.
Slide / Bullets productions are unlexicalized (structure only).

Estimation is counting with hierarchical smoothing:

* unlexicalized: P(rhs|lhs) = (C(lhs->rhs) + alpha) /
  (C(lhs) + alpha * K_lhs), where K_lhs is the number of *known*
  RHS alternatives for lhs (including ones never seen in training, e.g.
  WrappedSentence / ManualBreakSentence / DeepNesting / Bullets Picture).
  An unseen production therefore gets a small but nonzero probability --
  the grammar can name it as the failure instead of crashing on zero.
* lexicalized: P(rhs|lhs, lex) = (C(lhs->rhs, lex) + beta * P_unlex) /
  (C(lhs, lex) + beta); an unseen lexical key backs off to P_unlex.

No production is hard-coded to a particular word. The strongest
lexical triggers are *reported* from the counts (see ``report()``) for
David to sanity-check -- that is the brief SS5 / SS6-Phase-2 exit.

Short vs long sentence: SHORT_MAX_WORDS = 15 is a Phase-1 heuristic,
to be re-estimated from the real corpus (it is a parameter, not a
finding). A sentence of > 15 words is LongSentence; a bullet whose
sentences are all short and which has >= 2 sentences is CompoundBroken.

Score: log-probability of the slide's tree under the grammar. Low
probability = "David does not do it this way", and the lowest-probability
production is named as the reason (brief SS5, SS8).
"""

from __future__ import annotations

import json
import math
import re
from collections import Counter, defaultdict
from dataclasses import dataclass, field

from extractor import (BULLET, CENTERED, ELLIPSIS, MANUAL_BREAK, MATH,
                       SUBBULLET, WRAPPED, Slide, Unit, connective,
                       head_word, is_text_vertically_above_image,
                       split_sentences, strip_title_footnotes, word_tokens)

SHORT_MAX_WORDS = 15
ALPHA = 0.1   # unlexicalized smoothing (small: unseen stays clearly bad)
BETA = 1.0    # lexical backoff strength
FLOOR_LOGP = math.log(1e-6)

# Known RHS alternatives per LHS, including patterns the training corpus
# may never show. Listing them here is what lets an unseen pattern be
# *scored* (low) instead of being unrepresentable.
KNOWN_RHS = {
    "Slide": [("Picture", "Bullets"), ("Bullets",),
              ("Bullets", "MathBlock"), ("Picture", "Bullets", "MathBlock"),
              ("MathBlock", "Bullets"), ("Bullets", "Picture"),
              ("Picture", "MathBlock"), ("MathBlock",),
              # Retrain fix (Nov 12 2026, fixed extractor): build_tree
              # can generate these four as well -- math before the
              # bullets with a picture present, or math after bullets
              # with a below-text picture -- and all four are attested
              # in fall-2024 training (33 / 3 / 3 / 17 slides). They
              # were missing here, so KNOWN_RHS did not cover every
              # RHS build_tree generates. Adding them changes the
              # Slide smoothing denominator K 8 -> 13 only; attested
              # counts were already scored from prod_counts, so the
              # numeric effect is tiny (see phase2/eval.md §9).
              ("MathBlock", "Picture", "Bullets"),
              ("MathBlock", "Bullets", "Picture"),
              ("Bullets", "Picture", "MathBlock"),
              ("MathBlock", "Picture"),
              # Same fix, picture-only slides (Slide -> Picture, 4
              # train + 4 held-out): also reachable and attested, also
              # missing. K is now 13.
              ("Picture",)],
    "Bullets": [("Bullet",), ("Bullet", "Bullets")],
    "Bullet": [("ShortSentence",), ("ShortSentence", "Subbullets"),
               ("CompoundBroken",), ("CompoundBroken", "Subbullets"),
               ("LongSentence",), ("LongSentence", "Subbullets"),
               ("WrappedSentence",), ("WrappedSentence", "Subbullets"),
               ("ManualBreakSentence",), ("ManualBreakSentence", "Subbullets"),
               ("DeepNesting",)],
    "CompoundBroken": [("ShortSentence", "ShortSentence"),
                       ("ShortSentence", "ShortSentence", "ShortSentence"),
                       ("ShortSentence", "ShortSentence", "ShortSentence",
                        "ShortSentence")],
    "Subbullets": [("Subbullet",), ("Subbullet", "Subbullets")],
    "Subbullet": [("ShortSentence",), ("EllipsisContinuation",),
                  ("LongSentence",), ("WrappedSentence",),
                  ("ManualBreakSentence",)],
    "MathBlock": [(MATH,)],
    "Picture": [("[IMG]",)],
}


# ---------------------------------------------------------------------------
# Tree building: tokenized slide -> tree of productions
# ---------------------------------------------------------------------------

@dataclass
class Node:
    label: str
    children: list["Node"] = field(default_factory=list)
    lex: tuple | None = None       # (head, connective) or (position, ...)
    unit: Unit | None = None       # source unit, for per-bullet reporting
    words: int = 0

    def productions(self) -> list[tuple[str, tuple[str, ...], tuple | None,
                                        "Node"]]:
        if not self.children:
            return []  # pre-terminal leaf: no production to count/score
        rhs = tuple(c.label for c in self.children)
        out = [(self.label, rhs, self.lex, self)]
        for c in self.children:
            out.extend(c.productions())
        return out


def _sentence_len(s: str) -> int:
    from extractor import word_tokens
    return len([t for t in word_tokens(s)])


def _bullet_production(bullet: Unit, subbullets: list[Unit]) -> str:
    """Choose the Bullet RHS from the unit's measured properties."""
    if bullet.indent >= 2:
        return "DeepNesting"
    if bullet.has_manual_break:
        return ("ManualBreakSentence" if not subbullets
                else "ManualBreakSentence+Subbullets")
    if bullet.has_wrapped:
        return ("WrappedSentence" if not subbullets
                else "WrappedSentence+Subbullets")
    sents = bullet.sentences()
    long = any(_sentence_len(s) > SHORT_MAX_WORDS for s in sents)
    if len(sents) >= 2:
        return ("CompoundBroken" if not subbullets
                else "CompoundBroken+Subbullets")
    if subbullets:
        return ("ShortSentence+Subbullets" if not long
                else "LongSentence+Subbullets")
    return "LongSentence" if long else "ShortSentence"


def _subbullet_label(sub: Unit) -> str:
    if sub.has_manual_break:
        return "ManualBreakSentence"
    if sub.has_wrapped:
        return "WrappedSentence"
    if sub.has_ellipsis:
        return "EllipsisContinuation"
    sents = sub.sentences()
    if any(_sentence_len(s) > SHORT_MAX_WORDS for s in sents):
        return "LongSentence"
    return "ShortSentence"


def _leaf(label: str, unit: Unit | None = None, words: int = 0) -> Node:
    return Node(label=label, unit=unit, words=words)


def _is_scorable_prose_paragraph(u: Unit) -> bool:
    if u.kind != "paragraph":
        return False
    txt = u.text.strip()
    if not txt or "|" in txt:
        return False
    if txt.startswith("*(") and txt.endswith(")*"):
        return False
    return True


def _scorable_text_units(slide: Slide) -> list[Unit]:
    is_deck = getattr(slide, "is_deck", True)
    if is_deck:
        return [u for u in slide.units if u.kind == "bullet"]
    return [
        u for u in slide.units
        if u.kind == "bullet" or _is_scorable_prose_paragraph(u)
    ]


def build_tree(slide: Slide) -> Node:
    """Convert one tokenized slide to a parse tree.

    Depth-2 discipline: a depth-1 bullet attaches as a subbullet of the
    most recent depth-0 bullet. A depth-2+ bullet is a DeepNesting
    production of its own (it does not silently become a subbullet).
    """
    units = slide.units
    is_deck = getattr(slide, "is_deck", True)
    has_pic = any(u.kind == "image" for u in units)
    pic_first = False
    if has_pic:
        if not is_deck:
            pic_first = True
        else:
            img_i = next(i for i, u in enumerate(units) if u.kind == "image")
            img_unit = units[img_i]
            first_above_text = next(
                (i for i, u in enumerate(units[:img_i])
                 if u.kind in ("bullet", "paragraph")
                 and is_text_vertically_above_image(u, img_unit)),
                None,
            )
            pic_first = first_above_text is None

    math_units = [u for u in units if u.kind == "math"]
    bullets = _scorable_text_units(slide)

    # Group subbullets under their main bullet.
    groups: list[tuple[Unit, list[Unit]]] = []
    deep: list[Unit] = []
    for b in bullets:
        if b.indent == 0:
            groups.append((b, []))
        elif b.indent == 1:
            if groups:
                groups[-1][1].append(b)
            else:
                groups.append((b, []))  # orphan subbullet: treat as main
        else:
            deep.append(b)

    def bullet_node(main: Unit, subs: list[Unit]) -> Node:
        prod = _bullet_production(main, subs)
        lex = (head_word(main.text), connective(main.text))
        node = Node(label="Bullet", lex=lex, unit=main)
        if prod in ("ShortSentence", "LongSentence", "WrappedSentence",
                    "ManualBreakSentence", "DeepNesting"):
            node.children = [_leaf(prod, unit=main,
                                   words=main.word_count)]
        elif prod == "CompoundBroken":
            node.children = [_compound_node(main)]
        elif prod == "CompoundBroken+Subbullets":
            node.children = [_compound_node(main), _subbullets_node(subs)]
        elif prod.endswith("+Subbullets"):  # Short/Long/Wrapped/Manual + subs
            base = prod.replace("+Subbullets", "")
            node.children = [_leaf(base, unit=main,
                                   words=main.word_count),
                             _subbullets_node(subs)]
        else:  # unreachable; kept so an unknown prod string fails loudly
            raise ValueError(f"unknown bullet production {prod!r}")
        return node

    def _compound_node(main: Unit) -> Node:
        sents = main.sentences()
        lex = (head_word(main.text), connective(main.text))
        return Node(label="CompoundBroken", lex=lex, unit=main,
                    children=[_leaf("ShortSentence", unit=main,
                                    words=_sentence_len(s)) for s in sents])

    def _subbullets_node(subs: list[Unit]) -> Node:
        def one(sub: Unit) -> Node:
            lab = _subbullet_label(sub)
            lex = (head_word(sub.text), connective(sub.text))
            if lab == "EllipsisContinuation":
                return Node(label="Subbullet", lex=lex, unit=sub,
                            children=[_leaf("EllipsisContinuation",
                                            unit=sub,
                                            words=sub.word_count)])
            return Node(label="Subbullet", lex=lex, unit=sub,
                        children=[_leaf(lab, unit=sub,
                                        words=sub.word_count)])
        if len(subs) == 1:
            return Node(label="Subbullets", children=[one(subs[0])])
        return Node(label="Subbullets",
                    children=[one(subs[0]),
                              _subbullets_node(subs[1:])])

    def bullets_node(ns: list[Node]) -> Node:
        if len(ns) == 1:
            return Node(label="Bullets", children=ns)
        return Node(label="Bullets",
                    children=[ns[0], bullets_node(ns[1:])])

    bullet_nodes = [bullet_node(m, s) for m, s in groups]
    bullet_nodes += [Node(label="Bullet",
                          lex=(head_word(d.text), connective(d.text)),
                          unit=d, children=[_leaf("DeepNesting", unit=d,
                                                  words=d.word_count)])
                     for d in deep]
    # Display math: ONE MathBlock node per slide, however many $$ blocks
    # it contains. (Phase 2 fix — see below.) Display-math count is
    # content-driven, not style: real David slides carry 0, 2, 4, 6, 8
    # or 10 blocks (train: 73 slides with exactly 2, 56 with 4, only 4
    # with exactly 1), so one node per block fragmented the Slide
    # productions into ~25 RHSs (``Slide -> Bullets MathBlock MathBlock
    # MathBlock MathBlock`` ...), most with counts 1-4, and held-out
    # slides with an unseen math count scored a smoothing-floor
    # penalty for an ordinary David pattern. The documented grammar
    # skeleton (README) and KNOWN_RHS allow at most one MathBlock per
    # Slide, and Picture already collapses the same way (one Picture
    # node however many images). Position/centering lex comes from the
    # FIRST math block; a slide with math on both sides of the bullets
    # is recorded as the first block's position (approximation).
    math_nodes = []
    if math_units:
        first_mu = math_units[0]
        math_nodes = [Node(label="MathBlock",
                           lex=(_math_position(slide, first_mu),
                                "centered" if first_mu.centered else "left"),
                           unit=first_mu, children=[_leaf(MATH, unit=first_mu)])]

    children: list[Node] = []
    pic_node = (Node(label="Picture", lex=(("above-text" if pic_first
                                            else "below-text"),),
                     children=[_leaf("[IMG]")]) if has_pic else None)
    if bullet_nodes:
        bnode = bullets_node(bullet_nodes)
        if pic_node and pic_first:
            children = [pic_node, bnode]
        elif pic_node:
            children = [bnode, pic_node]
        else:
            children = [bnode]
    elif pic_node:
        children = [pic_node]
    if math_nodes:
        # MathBlock goes after bullets if it follows them in the source,
        # before them if it precedes them (position is the production's
        # lexical feature, recorded on the node).
        scorable_set = set(id(u) for u in bullets)
        first_math = next(i for i, u in enumerate(units)
                          if u.kind == "math")
        first_bullet = next((i for i, u in enumerate(units)
                             if id(u) in scorable_set), None)
        if first_bullet is None or first_math < first_bullet:
            children = math_nodes + children
        else:
            children = children + math_nodes
    return Node(label="Slide", children=children)


def _math_position(slide: Slide, mu: Unit) -> str:
    i = slide.units.index(mu)
    scorable_set = set(id(u) for u in _scorable_text_units(slide))
    before = [u for u in slide.units[:i] if id(u) in scorable_set]
    after = [u for u in slide.units[i + 1:] if id(u) in scorable_set]
    if not before and not after:
        return "standalone"
    if not before:
        return "before-bullets"
    if not after:
        return "after-bullets"
    return "between-bullets"


# ---------------------------------------------------------------------------
# PCFG estimation
# ---------------------------------------------------------------------------

class Grammar:
    def __init__(self):
        self.prod_counts: Counter = Counter()       # (lhs, rhs) -> n
        self.lhs_counts: Counter = Counter()        # lhs -> n
        self.lex_counts: Counter = Counter()        # (lhs, rhs, lex) -> n
        self.lex_lhs_counts: Counter = Counter()    # (lhs, lex) -> n
        self.n_slides = 0
        self.n_bullets = 0

    # -- training ----------------------------------------------------------
    def train_slide(self, slide: Slide) -> None:
        tree = build_tree(slide)
        self.n_slides += 1
        self.n_bullets += len(slide.bullets())
        for lhs, rhs, lex, _node in tree.productions():
            self.prod_counts[(lhs, rhs)] += 1
            self.lhs_counts[lhs] += 1
            if lex is not None:
                self.lex_counts[(lhs, rhs, lex)] += 1
                self.lex_lhs_counts[(lhs, lex)] += 1

    def train(self, slides: list[Slide]) -> None:
        for s in slides:
            self.train_slide(s)

    # -- probabilities -----------------------------------------------------
    def p_unlex(self, lhs: str, rhs: tuple[str, ...]) -> float:
        k = len(KNOWN_RHS.get(lhs, [rhs]))
        return ((self.prod_counts[(lhs, rhs)] + ALPHA)
                / (self.lhs_counts[lhs] + ALPHA * k))

    def p(self, lhs: str, rhs: tuple[str, ...],
          lex: tuple | None) -> float:
        base = self.p_unlex(lhs, rhs)
        if lex is None or (lhs, lex) not in self.lex_lhs_counts:
            return base
        return ((self.lex_counts[(lhs, rhs, lex)] + BETA * base)
                / (self.lex_lhs_counts[(lhs, lex)] + BETA))

    # -- scoring -----------------------------------------------------------
    def score_slide(self, slide: Slide) -> dict:
        tree = build_tree(slide)
        prods = tree.productions()
        diagnostics = evaluate_slide_rules(slide)
        if not prods:
            # Empty slide: no bullets, picture, or math (real David
            # decks have these -- e.g. 4 train / 5 held-out slides
            # that are a bare R code chunk rendering a figure). There
            # is no style evidence to score; the slide is UNSCORABLE,
            # not a perfect 0.0. Callers must exclude it from means
            # (rater.py does) and report it as empty.
            return {
                "slide_index": slide.index,
                "title": slide.title,
                "logprob": None,
                "logprob_per_bullet": None,
                "n_productions": 0,
                "empty": True,
                "worst_production": {
                    "production": "(empty slide: no bullets, picture, "
                                  "or math)", "logprob": None, "lex": None,
                },
                "per_bullet": [],
                "features": slide.features(),
                "diagnostics": diagnostics,
            }
        total = 0.0
        worst = None  # (logp, lhs->rhs, lex)
        per_bullet = []
        for lhs, rhs, lex, node in prods:
            lp = math.log(max(self.p(lhs, rhs, lex), 1e-12))
            total += lp
            if worst is None or lp < worst[0]:
                worst = (lp, f"{lhs} -> {' '.join(rhs)}", lex)
        # Per-bullet scores: re-score each Bullet subtree on its own.
        for node in _bullet_nodes(tree):
            sub_prods = node.productions()
            sub = sum(math.log(max(self.p(l, r, x), 1e-12))
                      for l, r, x, _ in sub_prods)
            worst_p = min(
                ((math.log(max(self.p(l, r, x), 1e-12)),
                  f"{l} -> {' '.join(r)}", x, p_node)
                 for l, r, x, p_node in sub_prods),
                key=lambda item: item[0],
                default=(0.0, "", None, None))
            main_text = node.unit.text if node.unit else ""
            worst_text = (
                worst_p[3].unit.text
                if (worst_p[3] is not None and worst_p[3].unit is not None
                    and worst_p[3].unit.text)
                else main_text
            )
            per_bullet.append({
                "text": main_text,
                "worst_text": worst_text,
                "logprob": round(sub, 3),
                "worst_logprob": round(worst_p[0], 3),
                "worst_production": worst_p[1],
                "lex": list(worst_p[2]) if worst_p[2] else None,
            })
        n_b = max(len(per_bullet), 1)
        return {
            "slide_index": slide.index,
            "title": slide.title,
            "logprob": round(total, 3),
            "logprob_per_bullet": round(total / n_b, 3),
            "n_productions": len(prods),
            "empty": False,
            "worst_production": {
                "production": worst[1], "logprob": round(worst[0], 3),
                "lex": list(worst[2]) if worst[2] else None,
            },
            "per_bullet": per_bullet,
            "features": slide.features(),
            "diagnostics": diagnostics,
        }

    # -- reporting ---------------------------------------------------------
    def report(self, top_n: int = 15) -> dict:
        total = sum(self.prod_counts.values())
        top = [({"lhs": lhs, "rhs": list(rhs), "count": c,
                 "p_unlex": round(self.p_unlex(lhs, rhs), 3)})
               for (lhs, rhs), c in
               self.prod_counts.most_common(top_n)]
        # Strongest lexical triggers: (lhs, rhs) pairs whose lexicalized
        # distribution is most concentrated on one key.
        triggers = []
        by_key: dict[tuple, Counter] = defaultdict(Counter)
        for (lhs, rhs, lex), c in self.lex_counts.items():
            by_key[(lhs, rhs)][lex] += c
        for (lhs, rhs), counter in by_key.items():
            best_lex, best_c = counter.most_common(1)[0]
            triggers.append({"lhs": lhs, "rhs": list(rhs),
                             "lex": list(best_lex),
                             "count": best_c,
                             "of_total": sum(counter.values())})
        triggers.sort(key=lambda t: -t["count"])
        return {"n_slides": self.n_slides, "n_bullets": self.n_bullets,
                "n_productions": total,
                "top_productions": top,
                "top_lexical_triggers": triggers[:top_n]}

    # -- persistence -------------------------------------------------------
    def to_json(self) -> dict:
        return {"n_slides": self.n_slides, "n_bullets": self.n_bullets,
                "prod_counts": [[list(k[0]) if False else k[0], list(k[1]), v]
                                for k, v in self.prod_counts.items()],
                "lhs_counts": dict(self.lhs_counts),
                "lex_counts": [[k[0], list(k[1]), list(k[2]), v]
                               for k, v in self.lex_counts.items()],
                "lex_lhs_counts": [[k[0], list(k[1]), v]
                                   for k, v in
                                   self.lex_lhs_counts.items()]}

    @classmethod
    def from_json(cls, data: dict) -> "Grammar":
        g = cls()
        g.n_slides = data["n_slides"]
        g.n_bullets = data["n_bullets"]
        for lhs, rhs, v in data["prod_counts"]:
            g.prod_counts[(lhs, tuple(rhs))] = v
        g.lhs_counts = Counter(data["lhs_counts"])
        for lhs, rhs, lex, v in data["lex_counts"]:
            g.lex_counts[(lhs, tuple(rhs), tuple(lex))] = v
        for lhs, lex, v in data["lex_lhs_counts"]:
            g.lex_lhs_counts[(lhs, tuple(lex))] = v
        return g


def _bullet_nodes(tree: Node) -> list[Node]:
    out = []
    if tree.label == "Bullet":
        out.append(tree)
    for c in tree.children:
        out.extend(_bullet_nodes(c))
    return out


# ---------------------------------------------------------------------------
# Rule-level slide diagnostics (Skip's chat#10426722, #10426847, #10426977
# and bad-slide-gallery.md / low-content-slide-catalog.md)
# ---------------------------------------------------------------------------

_COMPLEX_TITLE_CONNECTORS = {
    "because", "although", "whereas", "while", "unless", "whenever",
    "since", "provided", "therefore", "however", "consequently",
    "furthermore", "moreover",
}
_TITLE_STEP_PREFIX_RE = re.compile(
    r"^(?:(?:Step|Part|Case|Example|Question|Answer|Claim|Fact|Rule)\s+[\w.-]+|\d+[a-z]?)$",
    re.IGNORECASE,
)
_KATEX_STARRED_MACRO_RE = re.compile(
    r"\\(?:pb|qty|ev|va|vb|abs|norm)\*|\\widetilde\b"
)
_PANEL_TABSET_FENCE_RE = re.compile(
    r"^:{3,}\s*(?:\{[^}]*\.panel-tabset\b[^}]*\}|panel-tabset\b)",
    re.IGNORECASE | re.MULTILINE,
)
_PROOF_CUE_RE = re.compile(r"^\*{0,2}Proof\b", re.IGNORECASE)
_SCALE_PREFIX_CMDS = {
    r"\left", r"\bigl", r"\Bigl", r"\biggl", r"\Biggl",
    r"\big", r"\Big", r"\bigg", r"\Bigg",
}
_SCALE_CLOSE_CMDS = {
    r"\right", r"\middle", r"\bigr", r"\Bigr", r"\biggr", r"\Biggr",
}
_TALL_MATH_CMDS = {
    r"\frac", r"\dfrac", r"\tfrac",
    r"\sum", r"\int", r"\iint", r"\iiint", r"\oint",
    r"\prod", r"\coprod", r"\bigcup", r"\bigcap",
    r"\binom", r"\dbinom", r"\tbinom",
}
_OPT_BRACKET_CMDS = {
    r"\sqrt", r"\xrightarrow", r"\xleftarrow", r"\xleftrightarrow",
    r"\smash", r"\rule", r"\raisebox",
}
_UNSCALED_MACRO_DELIMS = {r"\p", r"\sb", r"\cb"}
_TEXT_SKIP_1ARG = {r"\text", r"\mtext", r"\qqtext", r"\qq", r"\operatorname"}
_TEXT_SKIP_2ND_ARG = {r"\explain", r"\texttip", r"\mathtip"}
_BROKEN_CROSSREF_RE = re.compile(r"\?@(?:fig|tbl|sec|eq)-[A-Za-z0-9_-]+")
_RAW_CROSSREF_RE = re.compile(r"(?<!\?)@(?:fig|tbl|sec|eq)-[A-Za-z0-9_-]+")
_CAPTION_PROSE_RE = re.compile(
    r"^(?:The\s+(?:dots|points|lines|bars|curves|shaded|dashed|solid|red|blue|"
    r"green|orange|purple|gray|grey|black|horizontal|vertical|left|right|top|"
    r"bottom)\b.*\b(?:mark|marks|show|shows|indicate|indicates|represent|"
    r"represents|denote|denotes|depict|depicts|are|is)\b"
    r"|Each\s+(?:dot|point|line|bar|curve|panel|column|row)\s+"
    r"(?:marks|shows|indicates|represents|is)\b)",
    re.IGNORECASE,
)
_IMPERATIVE_OPENER_RE = re.compile(
    r"^(?:Write|Define|Denote|Consider|Let\s+us|Note\s+that|Observe\s+that|Recall\s+that)\s+",
    re.IGNORECASE,
)
_BY_WARRANT_RE = re.compile(
    r"(?:^|\b(?:and|so)\s+)by\s+(?:symmetry|linearity|definition|construction|"
    r"independence|iterated\s+expectations|the\s+law\s+of)\b",
    re.IGNORECASE,
)
_SUBSCRIPT_INDICATOR_RE = re.compile(r"\b1_\{[^}=]+=[^}]*\}")
_APPENDIX_RE = re.compile(r"\b(?:in|see)\s+the\s+appendix\b", re.IGNORECASE)
_EXPLAIN_COLUMN_RE = re.compile(r"&&\s*\\(?:small\s*\\)?text\{")
_TARGET_SPAN_RE = re.compile(r"\[([^\]]*)\]\{\.target\}")
_PURPLE_BACKGROUND_RE = re.compile(r"background-color:\s*#800080", re.IGNORECASE)
_TEXT_ON_PLOT_RE = re.compile(
    r"\bgeom_(?:text|label)\s*\(|\bannotate\s*\(\s*['\"](?:text|label)['\"]")
_MID_SENTENCE_END_RE = re.compile(
    r"(?:,|\b(?:we get|that is|and|or|the|a|an|of|to|so|is|are))\s*$",
    re.IGNORECASE)
_YES_NO_OPENER_RE = re.compile(r"^(?:Yes|No)\b[,.]?", re.IGNORECASE)
_NONCLASS_NOTATION_RE = re.compile(r"\\Phi\b|\bpnorm\b")
_SUPPOSE_RE = re.compile(r"\b(?:suppose|assume)\b", re.IGNORECASE)
_CONTINUATION_START_RE = re.compile(
    r"^(?:where|which|and|or|with|giving|yielding|gives|give|implies|yields|"
    r"since|because|as)\b"
)


def _wrap_break_examples(unit: Unit) -> list[str]:
    if not unit.lines or not unit.reflow_lines:
        return []
    breaks = []
    for r_idx in unit.reflow_lines:
        if 1 <= r_idx < len(unit.lines):
            prev_w = unit.lines[r_idx - 1].split()
            next_w = unit.lines[r_idx].split()
            if prev_w and next_w:
                breaks.append(f"{prev_w[-1]} ↵ {next_w[0]}")
    return breaks


def _is_inside_multiline_math(slide: Slide, unit_idx: int) -> bool:
    """Return True if slide.units[unit_idx] sits between unmatched $$ fences."""
    single_fence_count = sum(
        1 for u in slide.units[:unit_idx]
        if u.kind == "math" and u.text.count("$$") == 1
    )
    if single_fence_count % 2 == 1:
        return True
    txt = slide.units[unit_idx].text.lstrip()
    return txt.startswith(("\\", "&", "|", "{")) or " & " in txt


def _strip_code_preserving_placeholders(lines: list[str]) -> str:
    """Strip fenced code blocks and replace inline code spans with a non-empty
    token so `$`r n`$` stays `$CODE$` instead of collapsing to `$$`."""
    out: list[str] = []
    in_fence = False
    for ln in lines:
        st = ln.strip()
        if in_fence:
            if st == "```":
                in_fence = False
            continue
        if st.startswith("```"):
            in_fence = True
            continue
        out.append(re.sub(r"`+[^`]*`+", "CODE", ln))
    return "\n".join(out)


def _check_broken_math_delimiters(slide: Slide) -> tuple[str, str] | None:
    """Detect unmatched/unclosed `$` or `$$` math fences on a slide."""
    txt = _strip_code_preserving_placeholders(slide.source_lines)
    m_lone = re.search(r"^[ \t]*\$(?!\$)[ \t]*$", txt, re.MULTILINE)
    if m_lone:
        return (
            "Standalone single '$' on its own line (use '$$' to open and close display math)",
            "$",
        )
    parts = re.split(r"(?<!\\)\$\$", txt)
    if len(parts) % 2 == 0:
        return (
            "Unmatched or unclosed '$$' display-math delimiter on slide",
            "$$",
        )
    for idx, part in enumerate(parts):
        if idx % 2 == 1:
            singles = re.findall(r"(?<!\\)\$", part)
            if len(singles) % 2 == 1:
                snippet = re.sub(r"\s+", " ", part.strip())[:80]
                return (
                    f"Unmatched '$' inside display math '$$ ... $$': '{snippet}'",
                    snippet or "$$",
                )
        else:
            for block in re.split(r"\n\s*\n", part):
                singles = list(re.finditer(r"(?<!\\)\$", block))
                if len(singles) % 2 == 1:
                    pos = singles[-1].start()
                    snippet = re.sub(
                        r"\s+", " ", block[max(0, pos - 25):pos + 35].strip()
                    )
                    return (
                        f"Unclosed inline '$' math delimiter near '{snippet}'",
                        snippet or "$",
                    )
    return None


def _consume_braced_group(s: str, idx: int) -> int:
    """Given `s[idx] == '{'`, return the index immediately after its matching `}`."""
    depth = 0
    n = len(s)
    while idx < n:
        ch = s[idx]
        if ch == "\\":
            idx += 2
            continue
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return idx + 1
        idx += 1
    return n


def _find_unscaled_display_delimiter(math_body: str) -> str | None:
    """Return the first unscaled `[...]` / `(...)` / unstarred `\\p{...}` /
    `\\sb{...}` / `\\cb{...}` wrapping tall math (`\\frac`, `\\sum`, `\\int`,
    `\\prod`, `\\binom`, etc.) inside `$$ ... $$`, or None."""
    s = re.sub(r"(?<!\\)%[^\n]*", "", math_body)
    n = len(s)
    i = 0
    stack: list[dict] = []
    pending_scale = False
    pending_opt_bracket = False

    while i < n:
        ch = s[i]
        if ch.isspace():
            i += 1
            continue
        if ch == "\\":
            if i + 1 < n and s[i + 1] == "\\":
                i += 2
                while i < n and s[i] in " \t*":
                    i += 1
                if i < n and s[i] == "[":
                    close_b = s.find("]", i + 1)
                    i = (close_b + 1) if close_b != -1 else (i + 1)
                pending_scale = False
                pending_opt_bracket = False
                continue
            if i + 1 < n and not s[i + 1].isalpha():
                esc = s[i:i + 2]
                if esc == r"\{":
                    stack.append({
                        "close": r"\}",
                        "start": i,
                        "is_scaled": pending_scale,
                        "is_opt": False,
                        "has_tall": False,
                    })
                elif esc == r"\}":
                    for k in range(len(stack) - 1, -1, -1):
                        if stack[k]["close"] == r"\}":
                            frame = stack.pop(k)
                            if not frame["is_scaled"] and not frame["is_opt"] and frame["has_tall"]:
                                return re.sub(r"\s+", " ", s[frame["start"]:i + 2].strip())
                            break
                pending_scale = False
                pending_opt_bracket = False
                i += 2
                continue
            m_cmd = re.match(r"\\[A-Za-z]+", s[i:])
            if m_cmd:
                cmd = m_cmd.group(0)
                cmd_start = i
                i += len(cmd)
                if cmd in _SCALE_PREFIX_CMDS or cmd in _SCALE_CLOSE_CMDS:
                    pending_scale = True
                    pending_opt_bracket = False
                    continue
                pending_scale = False
                if cmd == r"\begin":
                    while i < n and s[i].isspace():
                        i += 1
                    if i < n and s[i] == "{":
                        i = _consume_braced_group(s, i)
                    while i < n and s[i].isspace():
                        i += 1
                    if i < n and s[i] == "[":
                        close_b = s.find("]", i + 1)
                        i = (close_b + 1) if close_b != -1 else (i + 1)
                    pending_opt_bracket = False
                    continue
                if cmd in _TEXT_SKIP_1ARG:
                    while i < n and s[i] in " \t*":
                        i += 1
                    if i < n and s[i] == "{":
                        i = _consume_braced_group(s, i)
                    pending_opt_bracket = False
                    continue
                if cmd in _TEXT_SKIP_2ND_ARG:
                    while i < n and s[i].isspace():
                        i += 1
                    if i < n and s[i] == "{":
                        end1 = _consume_braced_group(s, i)
                        inner1 = _find_unscaled_display_delimiter(s[i + 1:end1 - 1])
                        if inner1:
                            return inner1
                        j = end1
                        while j < n and s[j].isspace():
                            j += 1
                        if j < n and s[j] == "{":
                            i = _consume_braced_group(s, j)
                            pending_opt_bracket = False
                            continue
                if cmd in _UNSCALED_MACRO_DELIMS:
                    j = i
                    while j < n and s[j].isspace():
                        j += 1
                    starred = j < n and s[j] == "*"
                    if starred:
                        j += 1
                        while j < n and s[j].isspace():
                            j += 1
                    if j < n and s[j] == "{":
                        stack.append({
                            "close": "}",
                            "start": cmd_start,
                            "is_scaled": starred,
                            "is_opt": False,
                            "has_tall": False,
                        })
                        i = j + 1
                        pending_opt_bracket = False
                        continue
                if cmd in _TALL_MATH_CMDS:
                    for frame in stack:
                        if not frame["is_opt"]:
                            frame["has_tall"] = True
                    pending_opt_bracket = False
                    continue
                pending_opt_bracket = cmd in _OPT_BRACKET_CMDS
                continue
        if ch == "{":
            stack.append({
                "close": "}",
                "start": i,
                "is_scaled": True,
                "is_opt": True,
                "has_tall": False,
            })
            pending_scale = False
            pending_opt_bracket = False
            i += 1
            continue
        if ch == "}":
            for k in range(len(stack) - 1, -1, -1):
                if stack[k]["close"] == "}":
                    frame = stack.pop(k)
                    if not frame["is_scaled"] and not frame["is_opt"] and frame["has_tall"]:
                        return re.sub(r"\s+", " ", s[frame["start"]:i + 1].strip())
                    break
            pending_scale = False
            pending_opt_bracket = False
            i += 1
            continue
        if ch in "([":
            close_ch = ")" if ch == "(" else "]"
            is_opt = ch == "[" and pending_opt_bracket
            stack.append({
                "close": close_ch,
                "start": i,
                "is_scaled": pending_scale,
                "is_opt": is_opt,
                "has_tall": False,
            })
            pending_scale = False
            pending_opt_bracket = False
            i += 1
            continue
        if ch in ")]":
            for k in range(len(stack) - 1, -1, -1):
                if stack[k]["close"] == ch:
                    frame = stack.pop(k)
                    if not frame["is_scaled"] and not frame["is_opt"] and frame["has_tall"]:
                        return re.sub(r"\s+", " ", s[frame["start"]:i + 1].strip())
                    break
            pending_scale = False
            pending_opt_bracket = False
            i += 1
            continue
        if ch == "." and pending_scale:
            pending_scale = False
            i += 1
            continue
        pending_scale = False
        pending_opt_bracket = False
        i += 1
    return None


def _is_proof_pause(slide: Slide, pause_idx: int) -> bool:
    """Allow Skip's explicit `Claim. ... Proof. pause.` step pattern
    (chat#10640673) without weakening bare narrative pause detection."""
    prior_text_units = [
        p for p in slide.units[:pause_idx]
        if p.kind in ("bullet", "paragraph") and p.text.strip()
    ]
    next_text_units = [
        p for p in slide.units[pause_idx + 1:]
        if p.kind in ("bullet", "paragraph") and p.text.strip()
    ]
    if prior_text_units and _PROOF_CUE_RE.match(prior_text_units[-1].text.strip()):
        return True
    if next_text_units and _PROOF_CUE_RE.match(next_text_units[0].text.strip()):
        return True
    return False


def evaluate_slide_rules(slide: Slide) -> list[dict]:
    """Return structured rule/PCFG diagnostics for a parsed slide."""
    diagnostics: list[dict] = []
    is_deck = getattr(slide, "is_deck", True)

    # 1. Title checks (chat#10426722, chat#10426977, low-content-slide-catalog)
    if slide.title:
        if "(alt)" in slide.title.lower():
            diagnostics.append({
                "rule": "leftover-alt-title",
                "severity": "forbidden",
                "message": f"Leftover '(alt)' marker in slide title: '{slide.title}'",
                "evidence": slide.title,
            })
        clean_title = re.sub(r"\s*\(alt\)\s*", " ",
                             strip_title_footnotes(slide.title),
                             flags=re.IGNORECASE).strip()
        title_words = [w for w in word_tokens(clean_title)
                       if not w.startswith("[")]
        lower_words = {re.sub(r"[^a-zA-Z]", "", w).lower()
                       for w in title_words}
        conn_hits = sorted(lower_words & _COMPLEX_TITLE_CONNECTORS)
        sents = split_sentences(clean_title)
        multi_sent = (
            len(sents) >= 2
            and not _TITLE_STEP_PREFIX_RE.match(sents[0].rstrip("."))
        )
        if ";" in clean_title or conn_hits or len(title_words) > 10 or multi_sent:
            reasons = []
            if ";" in clean_title:
                reasons.append("semicolon clause")
            if conn_hits:
                reasons.append(f"clause connector {conn_hits[0]!r}")
            if len(title_words) > 10:
                reasons.append(f"{len(title_words)} words (>10)")
            if multi_sent:
                reasons.append(f"{len(sents)} sentences")
            diagnostics.append({
                "rule": "complex-title",
                "severity": "forbidden",
                "message": (f"Slide title is a complex sentence "
                            f"({', '.join(reasons)}): '{clean_title}'"),
                "evidence": clean_title,
            })

    if slide.title_wrapped:
        ev = ", ".join(slide.title_wrap_breaks) or (slide.title or "")
        diagnostics.append({
            "rule": "title-wrap",
            "severity": "forbidden",
            "message": f"Slide title wraps across visual lines ({ev})",
            "evidence": ev,
        })

    # 2. Blank titled slide check (low-content-slide-catalog §2 vs §9)
    non_title_units = [u for u in slide.units if u.kind != "title"]
    has_fence = any(ln.strip().startswith("```") for ln in slide.source_lines)
    if is_deck and slide.title_level == 2 and not non_title_units and not has_fence:
        diagnostics.append({
            "rule": "blank-titled-slide",
            "severity": "forbidden",
            "message": f"Blank titled slide '## {slide.title}' has no body content",
            "evidence": f"## {slide.title}",
        })

    # 3. Text between slide title and figure (chat#10426722: forbidden)
    #    Note: slide.units title has kind == "title" and is ignored by
    #    _picture_above_text; prose/bullets in an earlier sibling `.column`
    #    are BESIDE the figure (not above it). Only bullet/paragraph units
    #    vertically above a figure trigger text-above-figure.
    if is_deck:
        for img_idx, img_unit in enumerate(slide.units):
            if img_unit.kind != "image":
                continue
            pre_text = [
                u for idx, u in enumerate(slide.units[:img_idx])
                if u.kind in ("bullet", "paragraph")
                and not _is_inside_multiline_math(slide, idx)
                and is_text_vertically_above_image(u, img_unit)
            ]
            if pre_text:
                offending = pre_text[0].text[:100]
                diagnostics.append({
                    "rule": "text-above-figure",
                    "severity": "forbidden",
                    "message": (f"Text between slide title and figure is forbidden: "
                                f"'{offending}' appears above figure"),
                    "evidence": offending,
                })
                break

    # 4. Source-level KaTeX, math delimiter, tabset, and cross-reference checks
    raw_source = "\n".join(slide.source_lines)
    broken_math = _check_broken_math_delimiters(slide)
    if broken_math:
        msg_math, ev_math = broken_math
        diagnostics.append({
            "rule": "broken-math-delimiters",
            "severity": "forbidden",
            "message": msg_math,
            "evidence": ev_math[:100],
        })
    elif is_deck:
        code_free_source = _strip_code_preserving_placeholders(slide.source_lines)
        display_parts = re.split(r"(?<!\\)\$\$", code_free_source)
        for d_idx in range(1, len(display_parts), 2):
            unscaled_hit = _find_unscaled_display_delimiter(display_parts[d_idx])
            if unscaled_hit:
                diagnostics.append({
                    "rule": "unscaled-display-delimiter",
                    "severity": "forbidden",
                    "message": (
                        f"Unscaled delimiter around tall display math: "
                        f"'{unscaled_hit[:80]}' (scale with \\left...\\right, "
                        f"\\Bigl...\\Bigr, or starred \\p*/\\sb*/\\cb*)"
                    ),
                    "evidence": unscaled_hit[:100],
                })
                break

    if is_deck and (
        any(u.kind == "tab" for u in slide.units)
        or _PANEL_TABSET_FENCE_RE.search(
            _strip_code_preserving_placeholders(slide.source_lines)
        )
    ):
        diagnostics.append({
            "rule": "panel-tabset",
            "severity": "forbidden",
            "message": (
                "Panel tabset (::: {.panel-tabset}) on a slide; put definitions, "
                "claims, and proofs on slides or question-led steps instead of tabs"
            ),
            "evidence": "::: {.panel-tabset}",
        })

    m_katex = _KATEX_STARRED_MACRO_RE.search(raw_source)
    if m_katex:
        diagnostics.append({
            "rule": "katex-starred-macro",
            "severity": "forbidden",
            "message": (f"KaTeX-incompatible macro '{m_katex.group(0)}' "
                        "renders as raw/broken TeX in Reveal slides"),
            "evidence": m_katex.group(0),
        })
    m_bref = _BROKEN_CROSSREF_RE.search(raw_source)
    if m_bref:
        diagnostics.append({
            "rule": "broken-crossref",
            "severity": "forbidden",
            "message": f"Unresolved Quarto cross-reference '{m_bref.group(0)}'",
            "evidence": m_bref.group(0),
        })
    elif is_deck and not any(u.kind == "tab" for u in slide.units):
        m_xref = _RAW_CROSSREF_RE.search(raw_source)
        if m_xref:
            diagnostics.append({
                "rule": "slide-crossref",
                "severity": "discouraged",
                "message": (f"Slide prose uses book cross-reference "
                            f"'{m_xref.group(0)}' instead of self-contained cue"),
                "evidence": m_xref.group(0),
            })

    # 5. Split sentence across display math (bad-slide-gallery #1)
    for idx, u in enumerate(slide.units):
        if u.kind == "math" and idx + 1 < len(slide.units):
            nxt = slide.units[idx + 1]
            if (nxt.kind in ("paragraph", "bullet")
                    and _CONTINUATION_START_RE.match(nxt.text.strip())):
                diagnostics.append({
                    "rule": "split-display-sentence",
                    "severity": "discouraged",
                    "message": ("Sentence split across display math into "
                                f"continuation clause '{nxt.text[:80]}'"),
                    "evidence": nxt.text[:100],
                })

    # 6. Unanticipated fragment (bad-slide-gallery #3, chat#10633123: forbidden on decks)
    if is_deck:
        for idx, u in enumerate(slide.units):
            if u.kind == "pause":
                prior_text = " ".join(
                    p.text for p in slide.units[:idx]
                    if p.kind in ("title", "bullet", "paragraph")
                )
                if "?" not in prior_text and not _is_proof_pause(slide, idx):
                    ev = u.text if u.text else "::: {.fragment}"
                    diagnostics.append({
                        "rule": "unanticipated-fragment",
                        "severity": "forbidden",
                        "message": (f"Pause/fragment reveal ({ev}) is not "
                                    "preceded by a question ('?') on the slide"),
                        "evidence": ev,
                    })
                break

    # 7. Unbulleted prose wall on a non-divider slide (bad-slide-gallery #1)
    if is_deck and slide.title_level != 1 and not slide.bullets():
        prose_paras = [
            u for idx, u in enumerate(slide.units)
            if u.kind == "paragraph"
            and not u.centered
            and not _is_inside_multiline_math(slide, idx)
            and not u.text.lstrip().startswith("**")
            and (u.word_count > 12 or len(u.sentences()) >= 2)
        ]
        if prose_paras:
            ev = prose_paras[0].text[:100]
            diagnostics.append({
                "rule": "unbulleted-prose",
                "severity": "discouraged",
                "message": f"Unbulleted prose paragraph on slide: '{ev}'",
                "evidence": ev,
            })

    # 8. Per-unit PCFG and rhetorical checks
    for idx, u in enumerate(slide.units):
        if u.kind not in ("bullet", "paragraph"):
            continue
        if _is_inside_multiline_math(slide, idx):
            continue
        txt = u.text.strip()
        if not txt:
            continue
        if u.has_wrapped:
            brks = _wrap_break_examples(u)
            ev = f"{txt[:70]} ({', '.join(brks)})" if brks else txt[:80]
            diagnostics.append({
                "rule": "body-wrap",
                "severity": "discouraged",
                "message": f"Wrapped {u.kind} (WrappedSentence): {ev}",
                "evidence": ev,
            })
        if u.has_manual_break:
            diagnostics.append({
                "rule": "manual-break-gaming",
                "severity": "discouraged",
                "message": (f"Manual <br> line break inside {u.kind} "
                            f"(ManualBreakSentence): '{txt[:80]}'"),
                "evidence": txt[:80],
            })
        if u.kind == "bullet":
            if u.indent >= 2:
                diagnostics.append({
                    "rule": "deep-nesting",
                    "severity": "discouraged",
                    "message": (f"Bullet nested at depth {u.indent} "
                                f"(DeepNesting, max depth is 1): '{txt[:80]}'"),
                    "evidence": txt[:80],
                })
            sents = u.sentences()
            if len(sents) >= 2:
                diagnostics.append({
                    "rule": "compound-bullet",
                    "severity": "discouraged",
                    "message": (f"Multi-sentence bullet ({len(sents)} sentences, "
                                f"CompoundBroken): '{txt[:80]}'"),
                    "evidence": txt[:80],
                })
            elif any(_sentence_len(s) > SHORT_MAX_WORDS for s in sents):
                diagnostics.append({
                    "rule": "long-bullet",
                    "severity": "discouraged",
                    "message": (f"Long bullet ({u.word_count} words > "
                                f"{SHORT_MAX_WORDS}, LongSentence): '{txt[:80]}'"),
                    "evidence": txt[:80],
                })
        if _CAPTION_PROSE_RE.match(txt):
            diagnostics.append({
                "rule": "interpolated-figure-caption",
                "severity": "discouraged",
                "message": (f"Interpolated figure-caption prose narrating "
                            f"visual encoding: '{txt[:80]}'"),
                "evidence": txt[:80],
            })
        if _IMPERATIVE_OPENER_RE.match(txt):
            diagnostics.append({
                "rule": "imperative-slide-command",
                "severity": "discouraged",
                "message": f"Textbook/proof imperative opener: '{txt[:80]}'",
                "evidence": txt[:80],
            })
        if _BY_WARRANT_RE.search(txt):
            diagnostics.append({
                "rule": "opaque-by-warrant",
                "severity": "discouraged",
                "message": (f"Opaque 'By ...' warrant without unpacking the "
                            f"step: '{txt[:80]}'"),
                "evidence": txt[:80],
            })
        if _SUBSCRIPT_INDICATOR_RE.search(txt):
            diagnostics.append({
                "rule": "subscript-indicator",
                "severity": "forbidden",
                "message": (f"Indicator written with condition in subscript "
                            f"instead of 1_{{=1}}(...): '{txt[:80]}'"),
                "evidence": txt[:80],
            })
        if _APPENDIX_RE.search(txt):
            diagnostics.append({
                "rule": "appendix-pointer",
                "severity": "forbidden",
                "message": f"Prose defers derivation to appendix: '{txt[:80]}'",
                "evidence": txt[:80],
            })
        if _NONCLASS_NOTATION_RE.search(txt):
            m = _NONCLASS_NOTATION_RE.search(txt)
            diagnostics.append({
                "rule": "nonclass-notation",
                "severity": "discouraged",
                "message": (f"Notation the class does not use "
                            f"('{m.group(0)}'): '{txt[:80]}'"),
                "evidence": txt[:80],
            })
        if not is_deck and u.kind == "paragraph" and len(_SUPPOSE_RE.findall(txt)) >= 2:
            diagnostics.append({
                "rule": "suppose-run",
                "severity": "discouraged",
                "message": (f"Paragraph steps out of its setting with repeated "
                            f"suppose/assume: '{txt[:80]}'"),
                "evidence": txt[:80],
            })

    # 9. Rules from the slide-writing guide built from Skip's before/after
    #    reactions (Oct 27 - Nov 14 decks and Homework 7).
    m_col = _EXPLAIN_COLUMN_RE.search(raw_source)
    if m_col:
        diagnostics.append({
            "rule": "explain-column",
            "severity": "discouraged",
            "message": ("Step justification written as a text column in an "
                        "aligned derivation instead of an \\explain hover"),
            "evidence": m_col.group(0),
        })
    for m_t in _TARGET_SPAN_RE.finditer(raw_source):
        if "=" in m_t.group(1):
            diagnostics.append({
                "rule": "target-scope",
                "severity": "forbidden",
                "message": (f"{{.target}} wraps an equation, not the estimand "
                            f"symbol alone: '{m_t.group(0)[:80]}'"),
                "evidence": m_t.group(0)[:100],
            })
            break
    m_bg = _PURPLE_BACKGROUND_RE.search(raw_source)
    if m_bg:
        diagnostics.append({
            "rule": "purple-background",
            "severity": "forbidden",
            "message": "Purple background highlight; purple is a text color (.purple)",
            "evidence": m_bg.group(0),
        })
    if is_deck:
        plot_line = next(
            (ln.strip() for ln in slide.source_lines
             if not ln.lstrip().startswith("#") and _TEXT_ON_PLOT_RE.search(ln)),
            None)
        if plot_line:
            diagnostics.append({
                "rule": "text-on-plot",
                "severity": "discouraged",
                "message": f"Text drawn on a slide plot: '{plot_line[:80]}'",
                "evidence": plot_line[:100],
            })
    if (is_deck and slide.title_level == 2
            and not any(u.kind == "image" for u in slide.units)
            and any(u.kind in ("bullet", "paragraph") for u in slide.units)
            and "notation" not in (slide.title or "").lower()):
        diagnostics.append({
            "rule": "no-picture",
            "severity": "discouraged",
            "message": f"Slide has no picture: '{slide.title or ''}'",
            "evidence": slide.title or "",
        })
    text_kinds = ("title", "bullet", "paragraph")
    for idx, u in enumerate(slide.units):
        if u.kind in ("bullet", "paragraph") and (
            (
                u.text.rstrip().endswith(":")
                and idx + 1 < len(slide.units)
                and slide.units[idx + 1].kind == "math"
            )
            or bool(re.search(r":\s*\$\$", u.text))
        ):
            diagnostics.append({
                "rule": "colon-into-display",
                "severity": "forbidden",
                "message": (f"Colon leads into a display; end the sentence "
                            f"with a period: '{u.text[:80]}'"),
                "evidence": u.text[:100],
            })
        if u.kind != "pause":
            continue
        before = [p for p in slide.units[:idx] if p.kind in text_kinds]
        after = [p for p in slide.units[idx + 1:] if p.kind in ("bullet", "paragraph")]
        if before and before[-1].kind != "title" and _MID_SENTENCE_END_RE.search(
                before[-1].text.rstrip()):
            diagnostics.append({
                "rule": "fragment-mid-sentence",
                "severity": "forbidden",
                "message": (f"Fragment break in the middle of a sentence: "
                            f"'{before[-1].text[-80:]}'"),
                "evidence": before[-1].text[-100:],
            })
        if (after and _YES_NO_OPENER_RE.match(after[0].text.strip())
                and before and "?" in before[-1].text):
            diagnostics.append({
                "rule": "yes-no-answer",
                "severity": "discouraged",
                "message": (f"Answer opens with Yes/No right after the question: "
                            f"'{after[0].text[:80]}'"),
                "evidence": after[0].text[:100],
            })

    return diagnostics
