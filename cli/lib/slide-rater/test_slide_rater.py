"""Phase 1 acceptance tests (brief SS8 + task deliverables).

Run:  python3 -m unittest test_phase1 -v

All fixtures are SYNTHETIC (see samples/). Nothing here is a claim
about the real QTM285 corpus, whose counts are UNKNOWN (phase0
corpus audit was blocked by a GitHub 429; no local decks exist).
"""

import json
import os
import unittest

from extractor import (BREAK, ELLIPSIS, IMG_INFERRED, MANUAL_BREAK, PAUSE,
                       SEQ, TAB, WRAPPED, head_word, inject_measurements,
                       load_measurements, parse_qmd, parse_qmd_with_meta,
                       wrap_summary)
from grammar import KNOWN_RHS, Grammar, build_tree, evaluate_slide_rules
from rater import load_deck

HERE = os.path.dirname(os.path.abspath(__file__))
S = os.path.join(HERE, "samples")
M = os.path.join(S, "measurements")


def deck(name):
    return load_deck(os.path.join(S, name + ".qmd"),
                     os.path.join(M, name + ".json"))[0]


def train():
    slides, _ = load_deck(os.path.join(S, "david_style.qmd"),
                          os.path.join(M, "david_style.json"))
    g = Grammar()
    g.train(slides)
    return g


class TestTokenPreservation(unittest.TestCase):
    """A slide that loses ellipses / indent / bullet markers in
    preprocessing is a FAILED test case, not a clean input (brief SS8)."""

    def test_ellipsis_indent_bullet_preserved(self):
        slides = deck("david_style")
        toks = slides[0].tokens()
        self.assertIn(ELLIPSIS, toks, "ellipsis token lost")
        self.assertIn("[indent:1]", toks, "indent token lost")
        self.assertIn("[indent:0]", toks, "indent token lost")
        self.assertIn("[bullet]", toks, "bullet token lost")
        self.assertIn("[subbullet]", toks, "subbullet token lost")
        self.assertIn("[IMG]", toks, "image token lost")
        # The literal "..." is preserved in the unit text, not stripped.
        sub = slides[0].bullets()[2]
        self.assertIn("...", sub.text)

    def test_math_opaque_and_centered(self):
        slides = deck("david_style")
        toks = slides[1].tokens()
        self.assertIn("[MATH]", toks)
        self.assertIn("[centered]", toks)
        # TeX content is never tokenized as words.
        self.assertNotIn("tau", " ".join(toks))
        self.assertNotIn("bar", " ".join(toks))

    def test_no_wrap_tokens_in_clean_david_slides(self):
        for s in deck("david_style"):
            self.assertNotIn(WRAPPED, s.tokens())
            self.assertNotIn(MANUAL_BREAK, s.tokens())


class TestWrapping(unittest.TestCase):
    def test_wrapped_bullet_flagged(self):
        slides = deck("agent_style")
        self.assertIn(WRAPPED, slides[0].tokens())
        self.assertTrue(slides[0].bullets()[0].has_wrapped)
        # Main bullet AND its subbullet both wrap on this slide.
        self.assertEqual(slides[0].features()["n_wrapped_bullets"], 2)

    def test_wrapped_is_not_a_break(self):
        # [wrapped] and [break] are strictly distinct tokens.
        toks = deck("agent_style")[0].tokens()
        self.assertIn(WRAPPED, toks)
        self.assertNotIn(BREAK, toks)


class TestAntiGaming(unittest.TestCase):
    """A manual <br> hiding a wrap must still score poorly (brief SS4/SS6)."""

    def test_manual_break_tagged_not_wrapped(self):
        slides = deck("gamed")
        toks = slides[0].tokens()
        self.assertIn(MANUAL_BREAK, toks)
        self.assertNotIn(WRAPPED, toks,
                         "manual <br> must NEVER become [wrapped]")
        self.assertTrue(slides[0].bullets()[0].has_manual_break)

    def test_gamed_scores_poorly(self):
        g = train()
        scores = [g.score_slide(s)["logprob_per_bullet"]
                  for s in deck("gamed")]
        heldout = [g.score_slide(s)["logprob_per_bullet"]
                   for s in deck("heldout_david")]
        self.assertLess(min(scores), min(heldout),
                        "gamed slides must score below held-out David")
        worst = g.score_slide(deck("gamed")[0])["worst_production"]
        self.assertIn("ManualBreakSentence", worst["production"],
                      f"failure must name ManualBreakSentence, got {worst}")


class TestHeldOutVsAgent(unittest.TestCase):
    def test_heldout_david_beats_agent(self):
        g = train()
        heldout = [g.score_slide(s)["logprob_per_bullet"]
                   for s in deck("heldout_david")]
        agent = [g.score_slide(s)["logprob_per_bullet"]
                 for s in deck("agent_style")]
        mean_h = sum(heldout) / len(heldout)
        mean_a = sum(agent) / len(agent)
        self.assertGreater(mean_h, mean_a,
                           f"held-out David ({mean_h:.2f}) should beat "
                           f"agent ({mean_a:.2f})")
        # And the agent's worst production names the actual failure.
        worst = g.score_slide(deck("agent_style")[0])["worst_production"]
        self.assertIn(worst["production"],
                      ("Bullet -> WrappedSentence",
                       "Bullet -> WrappedSentence Subbullets",
                       "Bullet -> DeepNesting",
                       "Slide -> Bullets Picture"),
                      f"unexpected worst production: {worst}")

    def test_depth_discipline_flagged(self):
        g = train()
        tree = build_tree(deck("agent_style")[0])
        labels = [n.label for n in _walk(tree)]
        self.assertIn("DeepNesting", labels)

    def test_text_above_figure_flagged(self):
        g = train()
        r = g.score_slide(deck("agent_style")[0])
        self.assertFalse(r["features"]["picture_above_text"],
                         "agent slide puts the picture below the text")


class TestRelativeIndent(unittest.TestCase):
    """Phase 2 indent fix: level is relative to earlier bullets in the
    same slide, not an absolute function of spaces. The old mapping
    (4+ spaces -> level 2) misclassified 263/2,230 fall-2024 training
    bullets as DeepNesting. These tests pin the new rule."""

    def _levels(self, body: str) -> list[int]:
        import tempfile
        with tempfile.NamedTemporaryFile(
                "w", suffix=".qmd", delete=False,
                encoding="utf-8") as fh:
            fh.write(body)
            path = fh.name
        try:
            slides = parse_qmd(path)
        finally:
            os.unlink(path)
        self.assertEqual(len(slides), 1)
        return [b.indent for b in slides[0].bullets()]

    def test_four_space_under_main_is_subbullet(self):
        # Lecture3 lines 93-96 pattern: runs of 4-space ellipsis
        # continuations directly under a 0-space main bullet.
        levels = self._levels(
            "## Slide\n\n"
            "- You want to estimate the proportion.\n"
            "    - ... so you report an interval estimate.\n"
            "    - ... so you state a nominal coverage probability.\n")
        self.assertEqual(levels, [0, 1, 1])

    def test_four_space_under_subbullet_is_deep(self):
        # Train slide 0 ("Plan for Today") pattern: 4-space bullets
        # elaborating a 2-space subbullet are genuinely level 2.
        levels = self._levels(
            "## Slide\n\n"
            "- Introduce the main ideas.\n"
            "  - We'll elide a lot of detail.\n"
            "  - We'll spend half the semester on details.\n"
            "    - Just trying to get a sense of the big picture.\n"
            "    - And identify where to start digging in.\n")
        self.assertEqual(levels, [0, 1, 1, 2, 2])

    def test_one_space_main_with_two_space_sub(self):
        # Train slide 6 pattern: 1-space bullets are sloppy mains;
        # 2-space bullets under them are level 1, not level 2.
        levels = self._levels(
            "## Slide\n\n"
            " - The obvious thing is to just count up the Yeses.\n"
            " - It turns out that doesn't work.\n"
            "  - To illustrate this, let's draw in the fraction.\n")
        self.assertEqual(levels, [0, 0, 1])

    def test_mixed_two_and_four_space_subbullets(self):
        # A slide mixing 2- and 4-space subbullets under mains:
        # both are level 1.
        levels = self._levels(
            "## Slide\n\n"
            "- Main point one.\n"
            "  - Sub point at two spaces.\n"
            "- Main point two.\n"
            "    - Sub point at four spaces.\n")
        self.assertEqual(levels, [0, 1, 0, 1])

    def test_agent_deep_nesting_still_flagged(self):
        # The synthetic agent deck's 0/2/4 chain is still level 2,
        # so the depth-discipline test below keeps passing.
        levels = self._levels(
            "## Slide\n\n"
            "- The sample mean varies.\n"
            "  - A deeper point about variation.\n"
            "    - Even deeper nesting that David never uses.\n")
        self.assertEqual(levels, [0, 1, 2])


class TestPhase2RealDataFixes(unittest.TestCase):
    """Bugs found on the real fall-2024 corpus (Phase 2 retraining)."""

    def _parse(self, body: str):
        import tempfile
        with tempfile.NamedTemporaryFile(
                "w", suffix=".qmd", delete=False,
                encoding="utf-8") as fh:
            fh.write(body)
            path = fh.name
        try:
            return parse_qmd(path)
        finally:
            os.unlink(path)

    def test_fence_closes_only_on_bare_backticks(self):
        # A gold lecture opens a chunk with a doubled ```{r} line.
        # Pandoc treats the second ```{r} as chunk content; the splitter
        # must too, or every later slide is swallowed into one.
        slides = self._parse(
            "## Fit a Line\n\n```{r}\n```{r}\nm = lm(y ~ x)\n```\n\n"
            "## Next Slide\n\n- A bullet.\n"
        )
        self.assertEqual([s.title for s in slides],
                         ["Fit a Line", "Next Slide"])
        self.assertEqual(len(slides[1].bullets()), 1)

    def test_measurement_pairs_by_text_not_order(self):
        # The continuation line of the first bullet parses as its own
        # paragraph unit; the render has one <li> for it. Order pairing
        # would put the second bullet's wrap on the paragraph.
        slides = self._parse(
            "## Pairing\n\n"
            "- First bullet that keeps going \\\n"
            "  onto a second source line.\n"
            "- Second bullet is the one that wraps when rendered here.\n"
        )
        units = [u for u in slides[0].units
                 if u.kind in ("bullet", "paragraph")]
        self.assertEqual(len(units), 3)
        inject_measurements(slides, {"slides": [{
            "slide_index": 0,
            "blocks": [
                {"tag": "h2", "text": "Pairing", "lines": ["Pairing"],
                 "reflowLines": []},
                {"tag": "li",
                 "text": "First bullet that keeps going onto a second "
                         "source line.",
                 "lines": ["First bullet that keeps going", "onto a second "
                           "source line."], "reflowLines": []},
                {"tag": "li",
                 "text": "Second bullet is the one that wraps when "
                         "rendered here.",
                 "lines": ["Second bullet is the one that wraps",
                           "when rendered here."], "reflowLines": [1]},
            ]}]})
        second = [u for u in units if u.text.startswith("Second")][0]
        cont = [u for u in units if u.kind == "paragraph"][0]
        self.assertTrue(second.has_wrapped)
        self.assertFalse(cont.has_wrapped)
        # The split bullet's two source halves compete for one <li>; one
        # of them is paired, the other stays unmeasured.
        self.assertEqual(sorted(u.match_quality for u in units
                                if u is not second).count("unmeasured"), 1)

    def test_agent_tag_badge_is_not_slide_text(self):
        # Fall-2026 agent decks mark agent-written text with a badge span;
        # it is provenance, never words the audience reads.
        tagged = self._parse(
            "## Variance\n\n"
            "- [AGENT TEXT]{.agent-tag} **Why?** Apply the law directly.\n"
            "- One summary. <span class=\"agent-tag\">AGENT TEXT</span>\n"
        )
        plain = self._parse(
            "## Variance\n\n"
            "- **Why?** Apply the law directly.\n"
            "- One summary.\n"
        )
        tb, pb = tagged[0].bullets(), plain[0].bullets()
        self.assertEqual([u.tokens for u in tb], [u.tokens for u in pb])
        self.assertEqual([u.word_count for u in tb], [u.word_count for u in pb])
        self.assertEqual(head_word(tb[0].text), "why")
        self.assertNotIn("AGENT", " ".join(tb[0].tokens))

    def test_wrap_summary_counts_measured_bullets_only(self):
        slides, _w = load_deck(os.path.join(S, "agent_style.qmd"),
                               os.path.join(S, "measurements",
                                            "agent_style.json"))
        self.assertEqual(wrap_summary(slides), {
            "measuredBullets": 6, "wrappedBullets": 4, "wrapRate": 0.6667})
        unmeasured, _w = load_deck(os.path.join(S, "agent_style.qmd"),
                                   None)
        self.assertIsNone(wrap_summary(unmeasured))

    def test_empty_slide_is_unscorable_not_crash(self):
        # A slide whose only chunk produces no visible output (pure
        # assignments / data-gen, no plot/table/widget) is still empty
        # in the grammar: score_slide must not crash and must mark it
        # empty, not score it 0.0. (Was: a bare plot(1:10) chunk -- that
        # is now a figure, see TestFigureInference, so the fixture is a
        # setup-only chunk instead.)
        g = train()
        slides = self._parse(
            "## Setup only\n\n```{r}\nn = 100\nY = rbinom(n, 1, 0.5)\n```\n")
        self.assertEqual(len(slides), 1)
        self.assertEqual([u.kind for u in slides[0].units
                          if u.kind != "title"], [])
        r = g.score_slide(slides[0])
        self.assertTrue(r["empty"])
        self.assertIsNone(r["logprob_per_bullet"])
        self.assertEqual(r["n_productions"], 0)

    def test_plot_chunk_is_now_a_picture_not_empty(self):
        # The old fixture: a bare plot chunk renders a figure, so the
        # slide is a Picture slide (Slide -> Picture), not empty.
        g = train()
        slides = self._parse(
            "## Code only\n\n```{r}\nplot(1:10)\n```\n")
        self.assertEqual(len(slides), 1)
        r = g.score_slide(slides[0])
        self.assertFalse(r["empty"])
        self.assertEqual(r["worst_production"]["production"],
                         "Slide -> Picture")

    def test_math_blocks_collapse_to_one_mathblock(self):
        # A slide with 4 display-math blocks is ONE MathBlock node:
        # Slide -> Bullets MathBlock, not Bullets MathBlock x4 (the
        # fragmentation that made held-out math counts score at the
        # smoothing floor). Position lex comes from the first block.
        slides = self._parse(
            "## Slide\n\n"
            "- A short bullet.\n"
            "$$ x = 1 $$\n$$ y = 2 $$\n$$ z = 3 $$\n$$ w = 4 $$\n")
        tree = build_tree(slides[0])
        top = [c.label for c in tree.children]
        self.assertEqual(top, ["Bullets", "MathBlock"])
        self.assertEqual(
            tree.productions()[0][1], ("Bullets", "MathBlock"))

    def test_math_before_picture_bullets_is_known_rhs(self):
        # Retrain fix (Nov 12 2026): with the fixed extractor, math
        # before the bullets on a picture slide builds
        # Slide -> MathBlock Picture Bullets, and the other three
        # math+picture orders are likewise reachable -- all four were
        # missing from KNOWN_RHS although attested in training
        # (33 / 3 / 3 / 17 slides). They must be known RHSs, not
        # scored as if unseen.
        slides = self._parse(
            "## Slide\n\n"
            "$$ x = 1 $$\n\n```{r}\nplot(1:10)\n```\n\n"
            "- A short bullet.\n")
        tree = build_tree(slides[0])
        self.assertEqual([c.label for c in tree.children],
                         ["MathBlock", "Picture", "Bullets"])
        self.assertIn(("MathBlock", "Picture", "Bullets"),
                      KNOWN_RHS["Slide"])
        for rhs in (("MathBlock", "Bullets", "Picture"),
                    ("Bullets", "Picture", "MathBlock"),
                    ("MathBlock", "Picture")):
            self.assertIn(rhs, KNOWN_RHS["Slide"])


class TestFigureInference(unittest.TestCase):
    """Figure fix (Nov 12 2026): R/webr/ojs chunks are figures, not code,
    unless echoed. Only echoed code is [CODE]; a non-echoed chunk is
    [IMG inferred] if it outputs a plot/table/widget, else dropped."""

    def _parse(self, body: str):
        import tempfile
        with tempfile.NamedTemporaryFile(
                "w", suffix=".qmd", delete=False,
                encoding="utf-8") as fh:
            fh.write(body)
            path = fh.name
        try:
            return parse_qmd(path)
        finally:
            os.unlink(path)

    def _non_title(self, slide):
        return [u for u in slide.units if u.kind != "title"]

    def test_echo_true_chunk_is_code(self):
        slides = self._parse(
            "## Slide\n\n```{r}\n#| echo: true\nn = 100\nY = rbinom(n, 1, 0.5)\n```\n")
        units = self._non_title(slides[0])
        self.assertEqual([(u.kind, u.tokens) for u in units],
                         [("code", ["[CODE]"])])

    def test_echo_true_eval_false_ggplot_is_code_only(self):
        # Echoed + eval:false = code only, no figure (even though the
        # body is a plot call).
        slides = self._parse(
            "## Slide\n\n```{r}\n#| echo: true\n#| eval: false\n"
            "ggplot() + geom_bar(aes(x = Y))\n```\n")
        units = self._non_title(slides[0])
        self.assertEqual([u.kind for u in units], ["code"])
        self.assertFalse(slides[0].features()["has_picture"])
        self.assertIsNone(slides[0].features()["picture_above_text"])

    def test_echo_false_plot_chunk_is_inferred_figure(self):
        slides = self._parse(
            "## Slide\n\n```{r}\nggplot(pop, aes(x = x, y = y)) +\n"
            "  geom_point()\n```\n\n- A bullet.\n")
        units = self._non_title(slides[0])
        self.assertEqual([u.kind for u in units], ["image", "bullet"])
        img = units[0]
        self.assertTrue(img.inferred_figure)
        self.assertEqual(img.figure_reason, "plot")
        self.assertIn(IMG_INFERRED, img.tokens)
        self.assertTrue(slides[0].features()["has_picture"])
        self.assertTrue(slides[0].features()["picture_above_text"])

    def test_echo_false_setup_chunk_dropped(self):
        # Pure assignment / data-gen with no output expression: dropped
        # entirely, never [CODE].
        slides = self._parse(
            "## Slide\n\n```{r}\nm = 6\npop = data.frame(j = 1:6, y = c(0, 1))\n"
            "pop.plot = ggplot(pop, aes(x = j, y = y)) + geom_point()\n```\n")
        self.assertEqual(self._non_title(slides[0]), [])

    def test_bare_plot_object_chunk_is_figure(self):
        slides = self._parse(
            "## Slide\n\n```{r}\nsocial.pressure.plot\n```\n")
        units = self._non_title(slides[0])
        self.assertEqual([u.kind for u in units], ["image"])
        self.assertTrue(units[0].inferred_figure)
        self.assertEqual(units[0].figure_reason, "plot")

    def test_ggplot_assignment_is_dropped(self):
        # Assigning a ggplot object does not render it.
        slides = self._parse(
            "## Slide\n\n```{r}\npop.plot = ggplot(pop, aes(x = j, y = y)) +\n"
            "  geom_point()\n```\n")
        self.assertEqual(self._non_title(slides[0]), [])

    def test_function_definition_containing_ggplot_is_dropped(self):
        slides = self._parse(
            "## Slide\n\n```{r}\nlsq.plot = function(sam) {\n"
            "  ggplot(sam) + geom_point(aes(x = x, y = y))\n}\n```\n")
        self.assertEqual(self._non_title(slides[0]), [])

    def test_webr_plot_and_ojs_viewof_are_figures(self):
        slides = self._parse(
            "## Slide\n\n```{webr}\n#| autorun: true\n"
            "ggplot() + geom_point(aes(x = 1:6, y = Y))\n```\n")
        self.assertEqual([u.kind for u in self._non_title(slides[0])],
                         ["image"])
        slides = self._parse(
            "## Slide\n\n```{ojs}\n//| echo: false\n"
            "viewof x = Inputs.radio([\"a\", \"b\"], {value: \"a\"})\n```\n")
        units = self._non_title(slides[0])
        self.assertEqual([u.kind for u in units], ["image"])
        self.assertEqual(units[0].figure_reason, "widget")

    def test_table_output_chunk_is_figure(self):
        slides = self._parse(
            "## Slide\n\n```{r}\nsummary(model.ipw)\n```\n")
        units = self._non_title(slides[0])
        self.assertEqual([u.kind for u in units], ["image"])
        self.assertEqual(units[0].figure_reason, "table")

    def test_bare_scalar_and_dataframe_prints_are_dropped(self):
        # A bare scalar / data-frame / formula printout is text output,
        # not a plot/table/widget -- unless figure options say otherwise.
        for body in ("Deltahat.1\n", "sam\n", "example_formula\n"):
            slides = self._parse(
                "## Slide\n\n```{webr}\n#| autorun: true\n" + body
                + "```\n")
            self.assertEqual(self._non_title(slides[0]), [],
                             f"bare {body.strip()} should be dropped")

    def test_fig_options_plus_output_expression_is_figure(self):
        slides = self._parse(
            "## Slide\n\n```{r}\n#| fig-width: 7\n#| layout-ncol: 2\n"
            "plot.ATT.estimate(data, mu.formula) + weights.curve\n```\n")
        units = self._non_title(slides[0])
        self.assertEqual([u.kind for u in units], ["image"])

    def test_fig_width_dot_spelling_is_accepted_as_fig_option(self):
        # R5 (eval.md §9.2): knitr's `#| fig.width:` must parse as a
        # figure option, like `#| fig-width:`. With a bare output
        # expression it makes a figure; on its own (assignment-only
        # body) it still drops -- a fig option alone is not evidence.
        slides = self._parse(
            "## Slide\n\n```{r}\n#| fig.width: 7\nsam\n```\n")
        units = self._non_title(slides[0])
        self.assertEqual([u.kind for u in units], ["image"])
        self.assertEqual(units[0].figure_reason,
                         "fig-options+output-expression")
        slides = self._parse(
            "## Slide\n\n```{r}\n#| fig.width: 7\nx = 1\ny = 2\n```\n")
        self.assertEqual(self._non_title(slides[0]), [])

    def test_with_summaries_call_is_figure_but_definition_dropped(self):
        # R2 (eval.md §9.2): with.summaries() is a ggplot layer
        # (returns geom_pointrange), so a bare call renders a figure.
        # Its function *definition* is setup and must still drop.
        slides = self._parse(
            "## Slide\n\n```{r}\n"
            "jitter(pop.earnings) +\n  with.summaries(pop.earnings)\n```\n")
        units = self._non_title(slides[0])
        self.assertEqual([u.kind for u in units], ["image"])
        self.assertEqual(units[0].figure_reason, "plot")
        slides = self._parse(
            "## Slide\n\n```{r}\nwith.summaries = function(pop) {\n"
            "  geom_pointrange(aes(x = education, y = mean))\n}\n```\n")
        self.assertEqual(self._non_title(slides[0]), [])

    def test_hist_group_and_plot_group_calls_are_figures(self):
        # R2: hist.group() is a custom plot constructor like
        # plot.group() (already caught by the *plot*() rule). Bare
        # calls render figures; the definitions are setup and drop.
        for call in ("hist.group(sam)\n", "plot.group(sam)\n"):
            slides = self._parse(
                "## Slide\n\n```{r}\n" + call + "```\n")
            units = self._non_title(slides[0])
            self.assertEqual([u.kind for u in units], ["image"],
                             f"bare {call.strip()} should be a figure")
            self.assertEqual(units[0].figure_reason, "plot")
        slides = self._parse(
            "## Slide\n\n```{r}\nhist.group = function(sam, color=groupa) {\n"
            "  ggplot(sam) + geom_bar(aes(x = education))\n}\n```\n")
        self.assertEqual(self._non_title(slides[0]), [])

    def test_include_false_chunk_dropped_even_with_plot(self):
        slides = self._parse(
            "## Slide\n\n```{webr}\n#| include: false\n"
            "ggplot() + geom_point()\n```\n")
        self.assertEqual(self._non_title(slides[0]), [])

    def test_seed_and_assign_only_chunk_dropped_despite_fig_options(self):
        # Train slide 43 pattern: out-height/fig-asp set on a chunk
        # that only seeds and assigns (its ggplot object is assigned,
        # never printed). set.seed() returns invisibly, so the chunk
        # renders nothing and must be dropped, not counted as a figure.
        slides = self._parse(
            "## Slide\n\n```{r}\n#| out-height: 400px\n#| fig-asp: .3\n\n"
            "set.seed(1)\nJs = array(dim = c(10, 5))\n"
            "bar.plot = ggplot() + geom_bar(aes(x = Js))\n```\n")
        self.assertEqual(self._non_title(slides[0]), [])


class TestInvisibleMarkup(unittest.TestCase):
    """Div fences, {{< include >}} lines and empty headings are invisible
    markup, not paragraph units (Phase 2 bug 3c)."""

    def _parse(self, body: str):
        import tempfile
        with tempfile.NamedTemporaryFile(
                "w", suffix=".qmd", delete=False,
                encoding="utf-8") as fh:
            fh.write(body)
            path = fh.name
        try:
            return parse_qmd(path)
        finally:
            os.unlink(path)

    def test_div_wrapped_image_is_picture_first(self):
        slides = self._parse(
            "## Slide\n\n:::: columns\n::: column\n\n"
            "![](figs/pic.png)\n\n:::\n::::\n\n- A bullet.\n")
        kinds = [u.kind for u in slides[0].units]
        self.assertNotIn("paragraph", kinds)
        self.assertEqual(kinds, ["title", "image", "bullet"])
        self.assertTrue(slides[0].features()["picture_above_text"])

    def test_include_line_dropped(self):
        slides = self._parse(
            "## Slide\n\n{{< include shared-code.qmd >}}\n\n- A bullet.\n")
        self.assertEqual([u.kind for u in slides[0].units],
                         ["title", "bullet"])

    def test_empty_headings_dropped(self):
        slides = self._parse("## Slide\n\n##\n\n![](figs/pic.png)\n")
        self.assertEqual([u.text for u in slides[0].units
                          if u.kind == "paragraph"], [])
        self.assertEqual([u.kind for u in slides[0].units],
                         ["title", "image"])
        slides = self._parse("## Slide\n\n###\n\n- A bullet.\n")
        self.assertEqual([u.kind for u in slides[0].units],
                         ["title", "bullet"])

    def test_hash_heading_outside_tabset_dropped_not_tab(self):
        slides = self._parse(
            "## Slide\n\n:::: columns\n::: column\n\n"
            "### Before the Election\n\n- A bullet.\n\n:::\n::::\n")
        self.assertNotIn(TAB, slides[0].tokens())
        self.assertEqual([u.kind for u in slides[0].units],
                         ["title", "bullet"])


class TestTabFragmentTokens(unittest.TestCase):
    """Proposal tokens (Nov 12 2026, David-confirmed: bare fragment =
    pause, r-stack = sequence). Tokens only -- grammar.py is unchanged
    and ignores these kinds; tabsets are legacy, no tabset production."""

    def _parse(self, body: str):
        import tempfile
        with tempfile.NamedTemporaryFile(
                "w", suffix=".qmd", delete=False,
                encoding="utf-8") as fh:
            fh.write(body)
            path = fh.name
        try:
            return parse_qmd(path)
        finally:
            os.unlink(path)

    def _train(self):
        return parse_qmd(os.path.join(S, "train_step_samples.qmd"))

    def test_panel_tabset_plot_first_step_1a(self):
        # Train slide 5 (0-based), "Step 1a": the same plot chunk in
        # two tabs counts ONCE, tab fences/### are not paragraphs, and
        # the figure is above the text.
        slide = self._train()[5]
        self.assertEqual(slide.title, "Step 1a. Individual-Level Prediction")
        kinds = [u.kind for u in slide.units]
        self.assertEqual(kinds.count("image"), 1)
        # 2 empty-### tabs in the first tabset + "A Question" /
        # "An Answer Or Two" in the second tabset below.
        self.assertEqual(kinds.count("tab"), 4)
        self.assertEqual(kinds.count("code"), 0)
        self.assertNotIn("paragraph", kinds[:kinds.index("bullet")])
        self.assertTrue(slide.features()["picture_above_text"])
        self.assertEqual(slide.units[1].kind, "tab")
        self.assertEqual(slide.units[2].kind, "image")

    def test_plot_first_step_3(self):
        # Train slide 8 (0-based), "Step 3. Causality": bare plot-object
        # chunk above the bullets.
        slide = self._train()[8]
        self.assertEqual(slide.title, "Step 3. Causality")
        kinds = [u.kind for u in slide.units]
        self.assertEqual(kinds[1], "image")
        self.assertTrue(slide.features()["picture_above_text"])

    def test_tab_token_per_tab_title_dropped(self):
        slides = self._parse(
            "## Slide\n\n::: {.panel-tabset}\n### A Question\n\n"
            "- How would they vote?\n\n### An Answer\n\n- Neither.\n\n:::\n")
        slide = slides[0]
        self.assertEqual(slide.tokens().count(TAB), 2)
        self.assertNotIn("Question", " ".join(
            u.text for u in slide.units))
        self.assertEqual([u.kind for u in slide.units],
                         ["title", "tab", "bullet", "tab", "bullet"])

    def test_same_figure_in_different_tabsets_kept(self):
        # Same chunk body in two *separate* tabsets (e.g. nested tabsets
        # redefining a variable between tabs, held-out slide 42 "The
        # Cost") is two figures, not one.
        slides = self._parse(
            "## Slide\n\n::: {.panel-tabset}\n### One\n\n"
            "```{r}\nplot.ATT.estimate(data, mu.formula)\n```\n\n:::\n"
            "::: {.panel-tabset}\n### Two\n\n"
            "```{r}\nplot.ATT.estimate(data, mu.formula)\n```\n\n:::\n")
        self.assertEqual([u.kind for u in slides[0].units].count("image"),
                         2)

    def test_bare_fragment_is_pause(self):
        slides = self._parse(
            "## Slide\n\n**Q.** Did we get lucky?\n\n::: fragment\n\n"
            "Not really.\n\n  - In 68% of polls.\n\n:::\n")
        slide = slides[0]
        self.assertEqual(slide.tokens().count(PAUSE), 1)
        self.assertEqual(slide.tokens().count(SEQ), 0)
        self.assertIn("Not really.",
                      [u.text for u in slide.units])

    def test_rstack_is_seq_not_pause(self):
        slides = self._parse(
            "## Slide\n\n:::: r-stack\n"
            "::: {.fragment .fade-out data-fragment-index=\"0\"}\n\n"
            "```{r}\nestimates.plot + scales\n```\n\n:::\n"
            "::: {.fragment .current-visible data-fragment-index=\"0\"}\n\n"
            "```{r}\nannotated.plot + scales\n```\n\n:::\n::::\n")
        slide = slides[0]
        self.assertEqual(slide.tokens().count(SEQ), 1)
        self.assertEqual(slide.tokens().count(PAUSE), 0)
        self.assertEqual([u.kind for u in slide.units].count("image"), 2)

    def test_singleton_rstack_has_no_seq(self):
        # An r-stack with one element and no fragment children is a
        # stack of one, not a sequence: no [seq] token.
        slides = self._parse(
            "## Slide\n\n:::: r-stack\n```{r}\nggplot(pop) + geom_point()\n```\n"
            "::::\n")
        self.assertEqual(slides[0].tokens().count(SEQ), 0)
        self.assertEqual([u.kind for u in slides[0].units].count("image"),
                         1)


class TestGrammarReport(unittest.TestCase):
    def test_top_productions_are_david_patterns(self):
        g = train()
        rep = g.report()
        top = {(p["lhs"], tuple(p["rhs"])) for p in rep["top_productions"]}
        self.assertIn(("Bullet", ("ShortSentence",)), top)
        self.assertIn(("Subbullet", ("EllipsisContinuation",)), top)
        # The forbidden productions must have ZERO training counts.
        self.assertEqual(g.prod_counts[("Bullet", ("WrappedSentence",))], 0)
        self.assertEqual(
            g.prod_counts[("Bullet", ("ManualBreakSentence",))], 0)
        self.assertEqual(g.prod_counts[("Slide", ("Bullets", "Picture"))], 0)


class TestSkipClarificationsAndBadGallery(unittest.TestCase):
    """Tests for Skip's chat#10426722, #10426847, #10426977 and bad-slide-gallery."""

    def _parse(self, body: str):
        import tempfile
        with tempfile.NamedTemporaryFile(
                "w", suffix=".qmd", delete=False,
                encoding="utf-8") as fh:
            fh.write(body)
            path = fh.name
        try:
            return parse_qmd(path)
        finally:
            os.unlink(path)

    def test_step_cue_excluded_from_word_count_and_tokens(self):
        slides = self._parse(
            "## Animals eat\n\n"
            "- We average the outcomes across trials. [> Simulation]{.step-cue}\n"
        )
        bullet = slides[0].bullets()[0]
        self.assertNotIn("Simulation", bullet.text)
        self.assertNotIn("Simulation", " ".join(bullet.tokens))
        self.assertEqual(bullet.word_count, 6)

    def test_labelled_step_cue_keeps_its_words_and_drops_its_label(self):
        slides = self._parse(
            "## Animals eat\n\n"
            "- We [average]{.step-cue data-step=\"0\" data-label=\"Simulation\"} the outcomes across trials. []{.step-cue data-label=\"Rerun\"}\n"
        )
        bullet = slides[0].bullets()[0]
        self.assertIn("average", bullet.tokens)
        self.assertNotIn("Simulation", bullet.text)
        self.assertNotIn("Rerun", bullet.text)
        self.assertEqual(bullet.word_count, 6)

    def test_title_does_not_count_as_text_above_figure_but_body_does(self):
        clean = self._parse(
            "## Animals eat\n\n"
            "![](figs/pic.png)\n\n"
            "- A short bullet below the figure.\n"
        )[0]
        self.assertTrue(clean.features()["picture_above_text"])
        clean_rules = [d["rule"] for d in evaluate_slide_rules(clean)]
        self.assertNotIn("text-above-figure", clean_rules)

        forbidden = self._parse(
            "## Animals eat\n\n"
            "- A bullet placed between the title and the figure.\n\n"
            "![](figs/pic.png)\n"
        )[0]
        self.assertFalse(forbidden.features()["picture_above_text"])
        diags = [d for d in evaluate_slide_rules(forbidden)
                 if d["rule"] == "text-above-figure"]
        self.assertEqual(len(diags), 1)
        self.assertEqual(diags[0]["severity"], "forbidden")

    def test_simple_sentence_title_passes_and_complex_title_is_forbidden(self):
        simple = self._parse(
            "## Animals eat\n\n- A short bullet.\n\n---\n\n"
            "## Why does splitting evenly cost so little?\n\n- Another bullet.\n"
        )
        for s in simple:
            rules = [d["rule"] for d in evaluate_slide_rules(s)]
            self.assertNotIn("complex-title", rules)
            self.assertNotIn("leftover-alt-title", rules)

        bad_titles = self._parse(
            "## Animals eat because they need energy to survive\n\n"
            "- A short bullet.\n\n---\n\n"
            "## What if we average? (alt)\n\n"
            "- Another bullet.\n"
        )
        d0 = {d["rule"]: d["severity"] for d in evaluate_slide_rules(bad_titles[0])}
        self.assertEqual(d0.get("complex-title"), "forbidden")
        d1 = {d["rule"]: d["severity"] for d in evaluate_slide_rules(bad_titles[1])}
        self.assertEqual(d1.get("leftover-alt-title"), "forbidden")

    def test_wrapped_title_measurement_is_forbidden(self):
        slides = self._parse(
            "## Why does splitting evenly cost so little?\n\n"
            "- A short bullet.\n"
        )
        inject_measurements(slides, {
            "slides": [{
                "slide_index": 0,
                "blocks": [
                    {
                        "tag": "h2",
                        "text": "Why does splitting evenly cost so little?",
                        "lines": ["Why does splitting evenly", "cost so little?"],
                        "reflowLines": [1],
                    },
                    {
                        "tag": "li",
                        "text": "A short bullet.",
                        "lines": ["A short bullet."],
                        "reflowLines": [],
                    },
                ],
            }],
        })
        self.assertTrue(slides[0].title_wrapped)
        diags = [d for d in evaluate_slide_rules(slides[0])
                 if d["rule"] == "title-wrap"]
        self.assertEqual(len(diags), 1)
        self.assertEqual(diags[0]["severity"], "forbidden")
        self.assertIn("evenly ↵ cost", diags[0]["evidence"])

    def test_blank_titled_slide_vs_section_divider(self):
        slides = self._parse(
            "## Orphan Title With No Body\n\n---\n\n"
            "# Section Divider\n\n---\n\n"
            "##\n\n- Continuation slide bullet.\n"
        )
        r0 = {d["rule"]: d["severity"] for d in evaluate_slide_rules(slides[0])}
        self.assertEqual(r0.get("blank-titled-slide"), "forbidden")
        r1 = [d["rule"] for d in evaluate_slide_rules(slides[1])]
        self.assertNotIn("blank-titled-slide", r1)
        r2 = [d["rule"] for d in evaluate_slide_rules(slides[2])]
        self.assertNotIn("blank-titled-slide", r2)

    def test_columns_side_by_side_passes_and_same_column_text_above_figure_fails(self):
        side_by_side = self._parse(
            "## Animals eat\n\n"
            ":::: {.columns}\n"
            "::: {.column width=\"50%\"}\n"
            "- Left column bullet beside the figure.\n"
            ":::\n"
            "::: {.column width=\"50%\"}\n"
            "![](figs/pic.png)\n"
            ":::\n"
            "::::\n"
        )[0]
        self.assertTrue(side_by_side.features()["picture_above_text"])
        sbs_rules = [d["rule"] for d in evaluate_slide_rules(side_by_side)]
        self.assertNotIn("text-above-figure", sbs_rules)
        tree = build_tree(side_by_side)
        self.assertEqual([c.label for c in tree.children], ["Picture", "Bullets"])

        side_by_side_r_chunk = self._parse(
            "## Animals eat\n\n"
            ":::: {.columns}\n"
            "::: {.column width=\"50%\"}\n"
            "- Left column bullet beside the R plot.\n"
            ":::\n"
            "::: {.column width=\"50%\"}\n"
            "```{r}\n"
            "knitr::include_graphics('figs/pic.png')\n"
            "```\n"
            ":::\n"
            "::::\n"
        )[0]
        self.assertTrue(side_by_side_r_chunk.features()["picture_above_text"])
        self.assertNotIn(
            "text-above-figure",
            [d["rule"] for d in evaluate_slide_rules(side_by_side_r_chunk)],
        )

        same_col_bad = self._parse(
            "## Animals eat\n\n"
            ":::: {.columns}\n"
            "::: {.column width=\"50%\"}\n"
            "- Bullet placed above figure inside the same column.\n\n"
            "![](figs/pic.png)\n"
            ":::\n"
            "::: {.column width=\"50%\"}\n"
            "- Right column bullet.\n"
            ":::\n"
            "::::\n"
        )[0]
        self.assertFalse(same_col_bad.features()["picture_above_text"])
        bad_diags = [d for d in evaluate_slide_rules(same_col_bad)
                     if d["rule"] == "text-above-figure"]
        self.assertEqual(len(bad_diags), 1)
        self.assertEqual(bad_diags[0]["severity"], "forbidden")

    def test_mixed_slide_splitting_hash_h2_and_hr(self):
        slides = self._parse(
            "---\n"
            "title: \"Mixed Deck\"\n"
            "---\n\n"
            "# Part One\n\n"
            "## First Slide\n\n"
            "- Bullet on first slide.\n\n"
            "## Second Slide Without HR\n\n"
            "- Bullet on second slide.\n\n"
            "---\n\n"
            "## Third Slide After HR\n\n"
            "- Bullet on third slide.\n\n"
            "---\n\n"
            "- Fourth untitled slide after HR.\n"
        )
        self.assertEqual(len(slides), 5)
        self.assertEqual(
            [(s.title, s.title_level) for s in slides],
            [
                ("Part One", 1),
                ("First Slide", 2),
                ("Second Slide Without HR", 2),
                ("Third Slide After HR", 2),
                (None, None),
            ],
        )

    def test_strips_notes_discussion_nested_divs_and_multiline_comments(self):
        slides = self._parse(
            "## Clean Slide\n\n"
            "<!--\n"
            "- Hidden commented bullet that should not be scored.\n"
            "-->\n\n"
            "- Student-visible bullet on the slide.\n\n"
            "::: {.notes}\n"
            "- Speaker note bullet with long transcript quote.\n"
            "::: {.discussion #disc-1}\n"
            "- Nested discussion bullet inside speaker notes.\n"
            ":::\n"
            "- Another speaker note bullet after the nested discussion block.\n"
            ":::\n\n"
            "::: {.discussion #disc-2}\n"
            "- Top-level discussion block bullet.\n"
            ":::\n"
        )
        self.assertEqual(len(slides), 1)
        bullets = [b.text for b in slides[0].bullets()]
        self.assertEqual(bullets, ["Student-visible bullet on the slide."])

    def test_skips_library_slides_and_sections(self):
        import tempfile
        qmd = (
            "---\n"
            "title: \"Library Test\"\n"
            "---\n\n"
            "## Visible Slide\n\n"
            "- Visible bullet.\n\n"
            "## Hidden Library Slide {.library}\n\n"
            "- Library bullet that students never see.\n\n"
            "# Reference Library {.library}\n\n"
            "## Nested Under Library Section\n\n"
            "- Another library bullet under a library section.\n"
        )
        with tempfile.NamedTemporaryFile("w", suffix=".qmd", delete=False) as f:
            f.write(qmd)
            path = f.name
        try:
            slides, meta = parse_qmd_with_meta(path)
            self.assertEqual(len(slides), 1)
            self.assertEqual(slides[0].title, "Visible Slide")
            self.assertEqual(meta["n_library_skipped"], 3)
        finally:
            os.unlink(path)

    def test_deduplicates_progressive_rstack_bullets(self):
        slides = self._parse(
            "## Progressive Stack\n\n"
            ":::: {.r-stack}\n"
            "::: {.fragment .fade-in-then-out}\n"
            "- First progressive bullet.\n"
            ":::\n"
            "::: {.fragment .fade-in}\n"
            "- First progressive bullet.\n"
            "- Second progressive bullet.\n"
            ":::\n"
            "::::\n"
        )
        self.assertEqual(len(slides), 1)
        bullets = [b.text for b in slides[0].bullets()]
        self.assertEqual(
            bullets,
            ["First progressive bullet.", "Second progressive bullet."],
        )

    def test_non_reveal_document_scores_prose_paragraphs(self):
        import tempfile
        qmd = (
            "---\n"
            "title: \"Homework 7\"\n"
            "format: live-html\n"
            "---\n\n"
            "## 1. Read an interval\n\n"
            "This is a prose paragraph in a homework document. It has two sentences.\n\n"
            "- And a bullet item below the prose paragraph.\n"
        )
        with tempfile.NamedTemporaryFile("w", suffix=".qmd", delete=False) as f:
            f.write(qmd)
            path = f.name
        try:
            slides, meta = parse_qmd_with_meta(path)
            self.assertFalse(meta["is_deck"])
            self.assertEqual(len(slides), 1)
            self.assertFalse(slides[0].is_deck)
            g = train()
            sc = g.score_slide(slides[0])
            self.assertEqual(len(sc["per_bullet"]), 2)
            diags = evaluate_slide_rules(slides[0])
            self.assertFalse(any(d["rule"] == "unbulleted-prose" for d in diags))
        finally:
            os.unlink(path)



class TestWritingGuideRules(unittest.TestCase):
    """Rules from the slide-writing guide. Each bad case is a before version
    Skip complained about; each good case is the version he accepted."""

    def _rules(self, body: str, suffix: str = ".qmd") -> dict:
        import tempfile
        with tempfile.NamedTemporaryFile(
                "w", suffix=suffix, delete=False,
                encoding="utf-8") as fh:
            fh.write(body)
            path = fh.name
        try:
            out = {}
            for s in parse_qmd(path):
                for d in evaluate_slide_rules(s):
                    out.setdefault(d["rule"], d["severity"])
            return out
        finally:
            os.unlink(path)

    def test_set_subscript_indicator_is_forbidden_and_function_form_passes(self):
        bad = self._rules(
            "## The Indicator Trick\n\n"
            "- When $W \\neq w$, the indicator $1_{\\{W = w\\}}$ is $0$.\n")
        self.assertEqual(bad.get("subscript-indicator"), "forbidden")
        good = self._rules(
            "## The Indicator Trick\n\n"
            "- When $W \\neq w$, the indicator $1_{=w}(W)$ is $0$.\n")
        self.assertNotIn("subscript-indicator", good)

    def test_appendix_pointer_is_forbidden(self):
        bad = self._rules("## Letters\n\n- The other letters are in the appendix.\n")
        self.assertEqual(bad.get("appendix-pointer"), "forbidden")

    def test_explain_column_in_aligned_derivation(self):
        bad = self._rules(
            "## Proving Unbiasedness\n\n$$\n\\begin{aligned}\n"
            "\\hat\\mu(w) &= \\frac{1}{n_w}\\sum_j y_j && \\small\\text{this is our group mean} \\\\\n"
            "\\end{aligned}\n$$\n")
        self.assertEqual(bad.get("explain-column"), "discouraged")
        good = self._rules(
            "## Proving Unbiasedness\n\n$$\n\\begin{aligned}\n"
            "\\hat\\mu(w) &\\explain{=}{This is our group mean.} \\frac{1}{n_w}\\sum_j y_j\n"
            "\\end{aligned}\n$$\n")
        self.assertNotIn("explain-column", good)

    def test_target_on_whole_equation_is_forbidden(self):
        bad = self._rules(
            "## Population and estimand\n\n"
            "- Our estimand is [$\\Delta=\\mu(1)-\\mu(0)$]{.target}.\n")
        self.assertEqual(bad.get("target-scope"), "forbidden")
        good = self._rules(
            "## Population and estimand\n\n"
            "- Our estimand is [$\\Delta$]{.target} $= \\mu(1)-\\mu(0)$.\n")
        self.assertNotIn("target-scope", good)

    def test_purple_background_is_forbidden(self):
        bad = self._rules(
            "## What Did Job Training Do?\n\n"
            "- The size behind [the estimates]{style=\"background-color: #80008055;\"}.\n")
        self.assertEqual(bad.get("purple-background"), "forbidden")
        good = self._rules(
            "## What Did Job Training Do?\n\n"
            "- The size behind [the estimates]{.purple}.\n")
        self.assertNotIn("purple-background", good)

    def test_text_drawn_on_a_plot(self):
        bad = self._rules(
            "## Turnout\n\n```{r}\n#| label: fig-turnout\n"
            "ggplot(d) + geom_line(aes(x, y)) + annotate('text', x=1, y=1, label='SB 202')\n```\n")
        self.assertEqual(bad.get("text-on-plot"), "discouraged")

    def test_slide_without_a_picture(self):
        bad = self._rules("## Stratified sampling\n\n- We sample each group separately.\n")
        self.assertEqual(bad.get("no-picture"), "discouraged")
        good = self._rules(
            "## Stratified sampling\n\n![](figs/pop.png)\n\n- We sample each group separately.\n")
        self.assertNotIn("no-picture", good)
        notation = self._rules("## Notation\n\n- $m_w$ is the size of group $w$.\n")
        self.assertNotIn("no-picture", notation)

    def test_colon_into_display(self):
        bad = self._rules(
            "## Our estimator\n\n![](figs/pop.png)\n\n"
            "- The difference in sample means is our estimator:\n\n"
            "$$\n\\hat\\Delta = \\hat\\mu(1) - \\hat\\mu(0)\n$$\n")
        self.assertEqual(bad.get("colon-into-display"), "forbidden")
        good = self._rules(
            "## Our estimator\n\n![](figs/pop.png)\n\n"
            "- The difference in sample means is our estimator.\n\n"
            "$$\n\\hat\\Delta = \\hat\\mu(1) - \\hat\\mu(0)\n$$\n")
        self.assertNotIn("colon-into-display", good)

    def test_unanticipated_fragment_and_dot_pause_forbidden_vs_question_and_proof(self):
        bare_div = self._rules(
            "## Coin Flipping\n\n![](figs/coin.png)\n\n"
            "- We flip 600 coins.\n\n"
            "::: {.fragment}\n- At 625 calls, the standard errors match.\n:::\n")
        self.assertEqual(bare_div.get("unanticipated-fragment"), "forbidden")

        bare_dots = self._rules(
            "## Coin Flipping\n\n![](figs/coin.png)\n\n"
            "- We flip 600 coins.\n\n"
            ". . .\n\n"
            "- At 625 calls, the standard errors match.\n")
        self.assertEqual(bare_dots.get("unanticipated-fragment"), "forbidden")

        multi_beat_after_q = self._rules(
            "## Unbiasedness\n\n![](figs/pop.png)\n\n"
            "- How do we show the subsample mean is unbiased?\n\n"
            ". . .\n\n"
            "- Condition on the labels first.\n\n"
            "::: {.fragment}\n- Then apply iterated expectations.\n:::\n")
        self.assertNotIn("unanticipated-fragment", multi_beat_after_q)

        proof_pause = self._rules(
            "## The When Rule\n\n![](figs/pop.png)\n\n"
            "- **Claim.** When we condition on $W=w$, we can plug in $w$.\n"
            "- **Proof.**\n\n"
            "::: {.fragment}\n- $W$ cannot equal two values at once.\n:::\n")
        self.assertNotIn("unanticipated-fragment", proof_pause)

    def test_panel_tabset_is_forbidden_on_slides(self):
        bad = self._rules(
            "## Conditional Expectation\n\n![](figs/pop.png)\n\n"
            "::: {.panel-tabset}\n### Definition\n- Mean in group $w$.\n### Proof\n- Sum.\n:::\n")
        self.assertEqual(bad.get("panel-tabset"), "forbidden")

        non_deck = self._rules(
            "---\ntitle: \"Chapter\"\nformat: live-html\n---\n\n"
            "## Section\n\n::: {.panel-tabset}\n### Tab\n- Body.\n:::\n")
        self.assertNotIn("panel-tabset", non_deck)

    def test_unscaled_display_delimiters_forbidden_vs_scaled_and_optional_args(self):
        for expr in (
            r"[\frac{a}{b}]",
            r"(\frac{a}{b})",
            r"\operatorname{E}[\sum_{i=1}^n X_i]",
            r"\E\sb{ 1_{>0}(N_w)\,\frac{\sigma^2(w)}{N_w} }",
            r"\cb{\prod_{i: w_i=1} \P_1(y_i)}",
        ):
            bad = self._rules(f"## Variance\n\n![](figs/v.png)\n\n$$\n{expr}\n$$\n")
            self.assertEqual(
                bad.get("unscaled-display-delimiter"),
                "forbidden",
                f"expected forbidden unscaled-display-delimiter for {expr}",
            )

        for clean_expr in (
            r"\operatorname{P}[A \mid B]",
            r"\Var[\hat\mu(1) - \hat\mu(0)]",
            r"\left[\frac{a}{b}\right]",
            r"\Bigl(\sum_{i=1}^n X_i\Bigr)",
            r"\Big[\frac{\sigma^2}{n}\Big]",
            r"\E\sb*{\frac{\sigma^2(w)}{N_w}}",
            r"\cb*{\prod_{i: w_i=1} \P_1(y_i)}",
            r"\sqrt[3]{\frac{a}{b}}",
            r"\begin{aligned} x &= \frac{a}{b} \\[4pt] y &= \sum_{i=1}^n z_i (w_i - 1) \end{aligned}",
            r"\begin{array}[t]{cc} \frac{a}{b} & c \end{array}",
        ):
            good = self._rules(f"## Variance\n\n![](figs/v.png)\n\n$$\n{clean_expr}\n$$\n")
            self.assertNotIn(
                "unscaled-display-delimiter",
                good,
                f"must not flag clean display math: {clean_expr}",
            )
            self.assertNotIn("katex-starred-macro", good)

    def test_broken_math_delimiters_forbidden_vs_valid_math(self):
        # 1. Display block closed with single $ (chat#10647524 / 5cb16faac)
        bad_mixed = self._rules(
            "## Variance\n\n![](figs/v.png)\n\n"
            "$$\n\\begin{aligned}\nx &= 1\n\\end{aligned}\n$\n")
        self.assertEqual(bad_mixed.get("broken-math-delimiters"), "forbidden")

        # 2. Multi-line block fenced with lone single $ lines
        bad_lone = self._rules(
            "## Variance\n\n![](figs/v.png)\n\n"
            "$\n\\Var[X] = \\sigma^2\n$\n")
        self.assertEqual(bad_lone.get("broken-math-delimiters"), "forbidden")

        # 3. Unclosed inline $
        bad_inline = self._rules(
            "## Variance\n\n![](figs/v.png)\n\n"
            "- The sample mean is $\\bar Y_1 - \\bar Y_0 and we stop.\n")
        self.assertEqual(bad_inline.get("broken-math-delimiters"), "forbidden")

        # 4. Valid inline code inside $`r n`$ and $ inside \explain/\text
        clean = self._rules(
            "## Clean Math\n\n![](figs/v.png)\n\n"
            "- We make $`r n`$ calls and observe $(W_1, Y_1)$.\n\n"
            "$$\n\\begin{aligned}\n"
            "x &\\explain{=}{When $w'=w$, both indicators match.} \\frac{1}{m}\n"
            "\\end{aligned}\n$$\n")
        self.assertNotIn("broken-math-delimiters", clean)

    def test_fragment_break_mid_sentence_is_forbidden(self):
        bad = self._rules(
            "## Solution Part 1\n\n![](figs/g.png)\n\n"
            "- Setting the derivative of $g$ to zero, we get\n\n"
            "::: {.fragment}\n$$f^\\star = 1/2$$\n:::\n")
        self.assertEqual(bad.get("fragment-mid-sentence"), "forbidden")
        good = self._rules(
            "## Solution Part 1\n\n![](figs/g.png)\n\n"
            "- Setting the derivative of $g$ to zero, we characterize our minimizer.\n\n"
            "::: {.fragment}\n$$f^\\star = 1/2$$\n:::\n")
        self.assertNotIn("fragment-mid-sentence", good)

    def test_yes_answer_right_after_question(self):
        bad = self._rules(
            "## Unbiasedness\n\n![](figs/d.png)\n\n"
            "- The sampling distribution is centered on $\\Delta$. Did we know it would be?\n\n"
            "::: {.fragment}\n- Yes, from the two subpopulations separately.\n:::\n")
        self.assertEqual(bad.get("yes-no-answer"), "discouraged")
        good = self._rules(
            "## Unbiasedness\n\n![](figs/d.png)\n\n"
            "- How did we know?\n\n"
            "::: {.fragment}\n- From the two subpopulations separately.\n:::\n")
        self.assertNotIn("yes-no-answer", good)


def _walk(node):
    yield node
    for c in node.children:
        yield from _walk(c)


if __name__ == "__main__":
    unittest.main()
