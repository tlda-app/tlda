// A fold hides content past a height. Content only a little past it is shown
// whole: folding it saves almost nothing and costs a click (Skip, chat#10951649,
// and again chat#11044266: "always getting folded with like one line to unfold").
//
// The slack is two lines or a fifth of the fold, whichever is larger, and every
// fold in chat asks this module -- a fold that kept its own threshold (the
// thinking rows' 3 lines / 240 characters) is how the slack went missing.
export const FOLD_SLACK_LINES = 2
export const FOLD_SLACK_SHARE = 0.2

export const foldSlackLines = height => Math.max(FOLD_SLACK_LINES, Math.ceil(height * FOLD_SLACK_SHARE))

export const foldsPast = (lineCount, height) => height > 0 && lineCount > height + foldSlackLines(height)

// A fold measured in characters as well as lines, for prose that arrives as one
// long paragraph (Gemini thinking): the character limit gets the same slack, in
// lines' worth of characters at the fold's own characters per line.
export function foldsPastText(text, { lines, chars }) {
  const value = String(text ?? '')
  if (foldsPast(value.split('\n').length, lines)) return true
  if (!(chars > 0)) return false
  const perLine = chars / Math.max(1, lines)
  return value.length > chars + Math.max(FOLD_SLACK_LINES * perLine, chars * FOLD_SLACK_SHARE)
}
