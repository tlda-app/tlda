# Slide rater: rendered-wrap measurement, retrain, and agent-deck evaluation

Nov 14, 2026. Summary only. The raw report, the measurement files and
their provenance live with the gold corpus in the slide-rater research
repository, not in tlda. Deck names here are placeholders.

## Headline

1. **The course author's own slides wrap.** Measured against the gold
   decks as published, 65 of 2,084 measured training bullets (3.1%) and
   12 of 288 held-out bullets (4.2%) wrap. `WrappedSentence` is attested,
   not zero-count. The earlier signal ("no gold slide's worst production
   is zero-count; every agent slide's is") held only because nothing had
   been measured.
2. **The slide-level score does not separate gold from agent decks.**
   With measurements and the retrained grammar, −7.0 passes 50/58 (86%)
   of held-out gold slides and 104/117 (89%) of slides from six real
   agent-written decks. The AUC for "agent slide scores below gold slide"
   is 0.54. `THRESHOLD` stays −7.0 as a ranking aid. It is not a gate.
3. **Wrap rate is the measured difference.** `wrapSummary` reports it per
   deck (below).
4. **Fragments are not penalized.** Removing every fragment and pause
   marker from the six agent decks left every slide's score identical.
   The grammar has no `[tab]` / `[pause]` / `[seq]` token. Unmeasured
   tabset panes in the gold corpus had undercounted its wraps;
   `checkSlideGeometry` now measures every pane.

## `wrapSummary` (retrained grammar, with measurements)

| Deck | measuredBullets | wrappedBullets | wrapRate |
|---|---:|---:|---:|
| Gold, training (14 lectures) | 2,084 | 65 | 0.0312 |
| Gold, held-out (2 lectures) | 288 | 12 | 0.0417 |
| Agent deck A | 86 | 17 | 0.1977 |
| Agent deck B | 86 | 2 | 0.0233 |
| Agent deck C | 159 | 9 | 0.0566 |
| Agent deck D | 148 | 21 | 0.1419 |
| Agent deck E | 132 | 26 | 0.1970 |
| Agent deck F | 111 | 25 | 0.2252 |

## Slide scores

| Deck | Mean lp/bullet (meas) | Scored | > −7.0 | Worst production wrapped |
|---|---:|---:|---:|---:|
| Gold, training | −3.046 | 338 | 331 | 11 |
| Gold, held-out | −4.605 | 58 | 50 | 7 |
| Agent decks A–F | −3.17 to −5.63 | 117 | 104 | 40 |
| SYNTHETIC agent_style | −7.892 | 3 | 1 | 2 |
| SYNTHETIC gamed | −11.134 | 2 | 0 | 0 (`ManualBreakSentence`, still zero-count) |

Retrained grammar: 405 slides, 2,536 bullets. Learned wrap productions:
`Bullet -> WrappedSentence` 18 (log p −4.37),
`Bullet -> WrappedSentence Subbullets` 16 (−4.49),
`Subbullet -> WrappedSentence` 30 (−3.62).

## Defects fixed while measuring

- A doubled "```{r}" fence line in a gold lecture closed the fence in
  the splitter and swallowed the next lecture. A fence now closes only
  on a bare "```".
- Measured blocks were paired to source units by order, and a
  continuation line parsed as its own unit shifted every later pairing.
  Pairing is now a monotone word-overlap alignment.
- Tabset panes other than the default were never measured (38% of
  bullets on gold tabset slides measured; now 83%).
- `[...]{.agent-tag}` provenance badges were scored as words. They are
  now stripped like `.step-cue` spans.

## Reproduce

```bash
node cli/lib/slide-rater/measure-corpus.mjs --qmd <corpus.qmd> --first Lecture1 \
  --html-dir <rendered LectureN.html dir> --out <measurements.json>
python3 cli/lib/slide-rater/rater.py train <train.qmd> \
  --measurements <train-measurements.json> --out cli/lib/slide-rater/grammar.json
python3 cli/lib/slide-rater/eval_decks.py \
  --deck reference:train=<train.qmd>::<train-measurements.json> \
  --deck heldout:heldout=<heldout.qmd>::<heldout-measurements.json> \
  --deck agent:A=<deck.qmd>::<deck-measurements.json> ...
python3 cli/lib/slide-rater/eval_decks.py   # synthetic samples only: shows the shape
```
