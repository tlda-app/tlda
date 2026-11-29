// A fold hides content past a height. Content only a line or two past it is
// shown whole: folding it saves almost nothing and costs a click (Skip,
// chat#10951649).
export const FOLD_SLACK_LINES = 2

export const foldsPast = (lineCount, height) => height > 0 && lineCount > height + FOLD_SLACK_LINES
