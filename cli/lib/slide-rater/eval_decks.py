"""Score decks and report the tables in eval.md.

    python3 eval_decks.py [--grammar grammar.json] [--json out.json] \
        [--deck GROUP:NAME=DECK.qmd::MEASUREMENTS.json ...]

GROUP is ``reference`` (training decks), ``heldout`` (held-out gold),
``agent`` (agent-written decks) or ``synthetic``. With no ``--deck``, the
in-repo synthetic samples are scored, which shows the report's shape.

Per deck, with and without its measurement file: mean logprob/bullet,
slides scored, slides above THRESHOLD, slides whose worst production is
unattested in the grammar, slides whose worst production is a
WrappedSentence. Then each deck's ``wrapSummary`` (the same field
``rater.py score`` reports), and the separation between ``heldout`` and
``agent`` slides.
"""
from __future__ import annotations

import argparse
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from extractor import wrap_summary  # noqa: E402
from grammar import Grammar  # noqa: E402
from rater import THRESHOLD, load_deck  # noqa: E402

GROUPS = ("reference", "heldout", "agent", "synthetic")


def sample_decks() -> list[dict]:
    s = os.path.join(HERE, "samples")
    m = os.path.join(s, "measurements")
    return [
        {"group": "reference", "name": "david_style (SYNTHETIC)",
         "qmd": os.path.join(s, "david_style.qmd"), "meas": os.path.join(m, "david_style.json")},
        {"group": "heldout", "name": "heldout_david (SYNTHETIC)",
         "qmd": os.path.join(s, "heldout_david.qmd"), "meas": os.path.join(m, "heldout_david.json")},
        {"group": "agent", "name": "agent_style (SYNTHETIC)",
         "qmd": os.path.join(s, "agent_style.qmd"), "meas": os.path.join(m, "agent_style.json")},
        {"group": "synthetic", "name": "gamed (SYNTHETIC)",
         "qmd": os.path.join(s, "gamed.qmd"), "meas": os.path.join(m, "gamed.json")},
    ]


def parse_deck(spec: str) -> dict:
    group, _, rest = spec.partition(":")
    name, _, paths = rest.partition("=")
    qmd, _, meas = paths.partition("::")
    if group not in GROUPS or not name or not qmd or not meas:
        raise SystemExit(f"--deck {spec!r}: expected GROUP:NAME=DECK.qmd::MEASUREMENTS.json "
                         f"with GROUP one of {', '.join(GROUPS)}")
    return {"group": group, "name": name, "qmd": qmd, "meas": meas}


def score(g: Grammar, slides) -> list[dict]:
    out = []
    for s in slides:
        r = g.score_slide(s)
        if r.get("logprob_per_bullet") is None:
            continue
        out.append({"slide": s.index + 1, "title": s.title,
                    "lp": r["logprob_per_bullet"], "worst": r["worst_production"]})
    return out


def auc_below(neg: list[float], pos: list[float]) -> float:
    """P(a pos slide scores below a neg slide), ties half."""
    n = sum(1.0 if b < a else 0.5 if a == b else 0.0 for a in neg for b in pos)
    return n / max(1, len(neg) * len(pos))


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--grammar", default=os.path.join(HERE, "grammar.json"))
    ap.add_argument("--deck", action="append", default=[])
    ap.add_argument("--json")
    args = ap.parse_args(argv)
    decks = [parse_deck(d) for d in args.deck] or sample_decks()
    with open(args.grammar, encoding="utf-8") as fh:
        gj = json.load(fh)
    g = Grammar.from_json(gj)
    attested = {f"{lhs} -> {' '.join(rhs)}" for lhs, rhs, c in gj["prod_counts"] if c > 0}
    results, wraps = {}, {}
    print(f"grammar {args.grammar}; THRESHOLD {THRESHOLD}")
    print(f"{'deck':36s} {'mode':6s} {'mean':>8s} {'scored':>6s} {'pass':>9s} "
          f"{'unattested-worst':>16s} {'wrapped-worst':>13s}")
    for d in decks:
        for mode, meas in (("nomeas", None), ("meas", d["meas"])):
            slides, _warnings = load_deck(d["qmd"], meas)
            sc = score(g, slides)
            if meas:
                wraps[d["name"]] = wrap_summary(slides)
            lp = [s["lp"] for s in sc]
            results[(d["name"], mode)] = sc
            npass = sum(1 for x in lp if x > THRESHOLD)
            unatt = sum(1 for s in sc if s["worst"]["production"] not in attested)
            wrapped = sum(1 for s in sc if "WrappedSentence" in s["worst"]["production"])
            mean = sum(lp) / len(lp) if lp else float("nan")
            print(f"{d['group'] + ' ' + d['name']:36s} {mode:6s} {mean:8.3f} {len(sc):6d} "
                  f"{npass:4d} {100 * npass / max(1, len(sc)):3.0f}% {unatt:16d} {wrapped:13d}")
    print()
    print(f"{'deck':36s} wrapSummary")
    for d in decks:
        print(f"{d['group'] + ' ' + d['name']:36s} {json.dumps(wraps[d['name']])}")
    print()
    for mode in ("nomeas", "meas"):
        h = [s["lp"] for d in decks if d["group"] == "heldout" for s in results[(d["name"], mode)]]
        f = [s["lp"] for d in decks if d["group"] == "agent" for s in results[(d["name"], mode)]]
        if not h or not f:
            continue
        hs = sorted(h)
        p5, p10 = hs[int(0.05 * len(hs))], hs[int(0.10 * len(hs))]
        print(f"{mode:6s} AUC(agent below held-out) {auc_below(h, f):.3f}; held-out p5 {p5:.2f} "
              f"p10 {p10:.2f}; agent below held-out p5: {sum(1 for x in f if x < p5)}/{len(f)}; "
              f"agent above THRESHOLD: {sum(1 for x in f if x > THRESHOLD)}/{len(f)}; "
              f"held-out above THRESHOLD: {sum(1 for x in h if x > THRESHOLD)}/{len(h)}")
    if args.json:
        with open(args.json, "w", encoding="utf-8") as fh:
            json.dump({"slides": {f"{k[0]}|{k[1]}": v for k, v in results.items()},
                       "wrapSummary": wraps}, fh, indent=1)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
