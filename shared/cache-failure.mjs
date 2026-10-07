// cache-failure.mjs — is this build failure a compiler-cache failure?
//
// A cache failure is a build that died reading a stale or broken chunk cache
// rather than executing code: knitr validates an unchanged chunk against a
// carried cache entry and the load fails. Observed specimen (2026-10-06,
// chapter-normal-approximation-slides, b801beae): the deck flipped from
// `cache: false` back to the project's `cache: true`, knitr consulted a
// seed-carried `.xxx_cache/` tree written for older content, and died at an
// unchanged chunk:
//
//   Error in get(name, envir = knit_global(), ...) :
//     object '.chapter-normal-approximation-slides_cache/revealjs/unnamed-chunk-1_<hash>'
//     of mode 'character' was not found
//   Quitting from ...qmd:12-28 [unnamed-chunk-1]
//   Execution halted
//
// The rule is deliberately path-anchored: the text must name a `*_cache/`
// path AND carry a knitr/load marker. Prose about "the cache" without a path
// is not evidence, and a bare "was not found" without a cache path is any
// missing file. Extend with fixtures from observed failures, never by
// guessing at unseen error shapes. Quarto `_freeze` failures are out of
// scope: freeze does not warm the single-document render path, so a freeze
// problem cannot fail these builds the way a chunk-cache problem can.

const CACHE_PATH_RE = /(?:^|[\s"'`(/])\.?[\w][\w.-]*_cache\//
const KNITR_MARKERS = [
  /knit_global/,
  /lazy-?load/i,
  /cache database/i,
  /\bcorrupt\b/i,
]

export function isCacheFailure(text) {
  if (typeof text !== 'string' || text.length === 0) return false
  if (!CACHE_PATH_RE.test(text)) return false
  return KNITR_MARKERS.some(re => re.test(text))
}
