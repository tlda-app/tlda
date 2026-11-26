// The published Lean file as plain numbered lines, the cited declaration
// marked. It is the source as published; nothing here claims it compiles.
export function renderLeanSource(text: string, start: number, end: number) {
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return <ol className="paper-lean-lines">{lines.map((line, index) => {
    const number = index + 1
    const cited = number >= start && number <= end
    return <li key={number} value={number} className={cited ? 'paper-lean-cited' : undefined}
      data-cited={number === start ? 'start' : cited ? 'within' : undefined}><code>{line || ' '}</code></li>
  })}</ol>
}
