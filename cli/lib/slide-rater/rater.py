"""Phase 1 rater: train the lexicalized PCFG, score slides.

Usage (run from ~/workspace/slide-rater/phase1):

    python3 rater.py train samples/david_style.qmd \\
        --measurements samples/measurements/david_style.json \\
        --out grammar.json
    python3 rater.py score samples/agent_style.qmd \\
        --measurements samples/measurements/agent_style.json \\
        --grammar grammar.json
    python3 rater.py score samples/heldout_david.qmd --grammar grammar.json
        (no --measurements: wrap status is UNKNOWN, reported as such --
         a slide is never assumed clean without a measurement)

The rater REPORTS. It does not rewrite, and it has no auto-fix flag
(brief SS1-SS2). A low score names the production that failed.
"""

from __future__ import annotations

import argparse
import json
import sys

from extractor import (annotated_markdown, inject_measurements,
                       load_measurements, parse_qmd_with_meta, to_json,
                       wrap_summary)
from grammar import Grammar

# Slide-level verdict threshold on logprob/bullet (see phase2/eval.md
# for the calibration). Phase 1 used -3.0, set on 6 synthetic slides;
# on real fall-2024 data only 20% of held-out David slides score above
# -3.0 (median -3.67), so -3.0 is dead. Phase 2 used -6.5 (89% of
# held-out David, fails all synthetic agent/gamed, best agent -6.63).
# Retrained on the fixed extractor (Nov 12 2026), -7.0 passes 94.8%
# of held-out David (55/58) and 99.3% of training, and still fails all
# synthetic agent/gamed slides (best -7.90, margin 0.90) -- but the
# margin is thin on both sides (worst passing David slide -6.99) and
# the threshold is a ranking aid, not a clean gate.
# Measured Nov 14 2026 (eval.md): with rendered wraps for the gold
# decks, David's own slides wrap (3.1% of measured train bullets), so
# WrappedSentence is attested, not zero-count, and the "no David slide
# has a zero-count worst production" signal held only because nothing
# was measured. With measurements -7.0 passes 86.2% of held-out David
# and 88.9% of six real fall-2026 agent decks: no slide-level cut
# separates them (AUC 0.54). Kept at -7.0 as a ranking aid only.
THRESHOLD = -7.0


def load_deck_with_meta(qmd_path: str, meas_path: str | None):
    slides, meta = parse_qmd_with_meta(qmd_path)
    warnings = []
    if meas_path:
        warnings = inject_measurements(slides, load_measurements(meas_path))
    else:
        warnings = ["no measurement file: wrap status UNKNOWN for all "
                    "slides (not assumed clean)"]
        for s in slides:
            s.warnings.append("no measurement")
    return slides, warnings, meta


def load_deck(qmd_path: str, meas_path: str | None):
    slides, warnings, _meta = load_deck_with_meta(qmd_path, meas_path)
    return slides, warnings


def cmd_train(args) -> int:
    slides, warnings = load_deck(args.qmd, args.measurements)
    g = Grammar()
    g.train(slides)
    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump(g.to_json(), fh, indent=2)
    print(json.dumps({"trained_on": args.qmd, "n_slides": g.n_slides,
                      "n_bullets": g.n_bullets,
                      "grammar_out": args.out,
                      "warnings": warnings,
                      "report": g.report()}, indent=2))
    return 0


def cmd_score(args) -> int:
    slides, warnings, meta = load_deck_with_meta(args.qmd, args.measurements)
    with open(args.grammar, encoding="utf-8") as fh:
        g = Grammar.from_json(json.load(fh))
    results = [g.score_slide(s) for s in slides]
    # Empty slides (no bullets/picture/math) are unscorable, not
    # perfect: exclude them from the mean and report them separately.
    scored = [r for r in results if not r.get("empty")]
    mean = (sum(r["logprob_per_bullet"] for r in scored)
            / max(len(scored), 1))
    verdicts = []
    for r in results:
        if r.get("empty"):
            verdicts.append({
                "slide": r["slide_index"] + 1, "title": r["title"],
                "logprob_per_bullet": None,
                "worst_production": r["worst_production"],
                "features": r["features"],
                "per_bullet": r["per_bullet"],
                "diagnostics": r.get("diagnostics", []),
                "judgement": (
                    "DOES NOT PARSE LIKE DAVID"
                    if any(d["severity"] == "forbidden"
                           for d in r.get("diagnostics", []))
                    else "UNSCORABLE (empty slide)"
                ),
            })
            continue
        has_forbidden = any(d["severity"] == "forbidden"
                            for d in r.get("diagnostics", []))
        verdicts.append({
            "slide": r["slide_index"] + 1, "title": r["title"],
            "logprob_per_bullet": r["logprob_per_bullet"],
            "worst_production": r["worst_production"],
            "features": r["features"],
            "per_bullet": r["per_bullet"],
            "diagnostics": r.get("diagnostics", []),
            "judgement": ("PARSES LIKE DAVID"
                          if (r["logprob_per_bullet"] > THRESHOLD
                              and not has_forbidden)
                              else "DOES NOT PARSE LIKE DAVID"),
        })
    print(json.dumps({"deck": args.qmd,
                      "mean_logprob_per_bullet": round(mean, 3),
                      "n_slides": len(results),
                      "n_scored": len(scored),
                      "n_empty": len(results) - len(scored),
                      "n_library_skipped": meta.get("n_library_skipped", 0),
                      "is_deck": meta.get("is_deck", True),
                      "warnings": warnings,
                      "wrapSummary": wrap_summary(slides),
                      "slides": verdicts}, indent=2))
    if args.annotated:
        print("\n" + annotated_markdown(slides))
    return 0


def cmd_annotate(args) -> int:
    slides, warnings = load_deck(args.qmd, args.measurements)
    if args.out:
        with open(args.out, "w", encoding="utf-8") as fh:
            fh.write(annotated_markdown(slides))
            fh.write("\n\n```json\n")
            fh.write(json.dumps(to_json(slides), indent=2))
            fh.write("\n```\n")
    else:
        print(annotated_markdown(slides))
    for w in warnings:
        print(f"WARNING: {w}", file=sys.stderr)
    return 0


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="Phase 1 slide rater")
    sub = p.add_subparsers(dest="cmd", required=True)
    t = sub.add_parser("train")
    t.add_argument("qmd")
    t.add_argument("--measurements")
    t.add_argument("--out", default="grammar.json")
    t.set_defaults(fn=cmd_train)
    s = sub.add_parser("score")
    s.add_argument("qmd")
    s.add_argument("--measurements")
    s.add_argument("--grammar", default="grammar.json")
    s.add_argument("--annotated", action="store_true")
    s.set_defaults(fn=cmd_score)
    a = sub.add_parser("annotate")
    a.add_argument("qmd")
    a.add_argument("--measurements")
    a.add_argument("--out")
    a.set_defaults(fn=cmd_annotate)
    args = p.parse_args(argv)
    return args.fn(args)


if __name__ == "__main__":
    raise SystemExit(main())
