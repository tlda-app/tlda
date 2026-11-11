import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

// An agent that changed a figure and the prose beside it is asked what the
// prose change does.
//
// Skip, 2026-11-11 (chat#10329466, relayed by app-pm): "every edit a fucking
// agent makes, attached to a fucking figure like, I think there should almost
// be a [linter] ... that says, like, hey. It looks like you edited both the
// figure and text. Recently. Like, what does your text change do ... there
// should be a like 'did you fuck up? if so, unfuck it'".
//
// The finding rides the build card's lint findings to the agent that saved. It
// never goes into the document's build status, which is what a person sees.

const PROSE_REACH = 12
const FIGURE_SOURCE = /\.(qmd|md|markdown|rmd|tex)$/i

// New-side line numbers each file's unified diff (-U0) touches. A pure
// deletion touches the line it was removed before.
export function changedLinesByFile(diff) {
  const files = new Map()
  let current = null
  for (const line of String(diff || '').split('\n')) {
    const file = /^\+\+\+ b\/(.+)$/.exec(line)
    if (file) { current = file[1]; if (!files.has(current)) files.set(current, new Set()); continue }
    if (line.startsWith('+++ /dev/null')) { current = null; continue }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (!hunk || !current) continue
    const start = Number(hunk[1])
    const count = hunk[2] === undefined ? 1 : Number(hunk[2])
    const lines = files.get(current)
    if (count === 0) lines.add(Math.max(1, start))
    for (let n = start; n < start + count; n++) lines.add(n)
  }
  return files
}

// Figures in a source file, as 1-based inclusive line ranges: a Quarto or R
// Markdown chunk whose label or options make it a figure, a Markdown image,
// or a LaTeX figure environment. Also every fenced block, which is not prose.
export function figuresIn(text, file) {
  const lines = String(text || '').split('\n')
  const figures = []
  const code = []
  if (/\.tex$/i.test(file)) {
    let open = null
    lines.forEach((line, index) => {
      if (/\\begin\{figure\*?\}/.test(line) && open == null) open = index + 1
      if (/\\end\{figure\*?\}/.test(line) && open != null) {
        const body = lines.slice(open - 1, index + 1).join('\n')
        const label = /\\label\{([^}]+)\}/.exec(body)?.[1] || `figure at line ${open}`
        figures.push({ start: open, end: index + 1, label })
        open = null
      }
    })
    return { figures, code }
  }
  let fence = null
  lines.forEach((line, index) => {
    const n = index + 1
    const marker = /^(\s*)(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (marker && marker[2][0] === fence.marker[0] && marker[2].length >= fence.marker.length && !marker[3].trim()) {
        code.push({ start: fence.start, end: n })
        const body = lines.slice(fence.start - 1, n).join('\n')
        const label = /#\|\s*label:\s*(fig-[\w-]+)/.exec(body)?.[1] || /\{[^}]*#(fig-[\w-]+)/.exec(fence.info)?.[1]
        const figure = label || /#\|\s*fig-/.test(body) || /\blabel\s*=\s*["']?fig-/.test(fence.info)
        if (figure) figures.push({ start: fence.start, end: n, label: label || `figure chunk at line ${fence.start}` })
        fence = null
      }
      return
    }
    if (marker) { fence = { start: n, marker: marker[2], info: marker[3] }; return }
    const image = /!\[[^\]]*\]\([^)]+\)(\{[^}]*#(fig-[\w-]+)[^}]*\})?/.exec(line)
    if (image) figures.push({ start: n, end: n, label: image[2] || `image at line ${n}` })
  })
  return { figures, code }
}

// For each figure, whether this diff changed it and whether it changed prose
// within reach of it (not inside any code block, not blank).
export function figureProseChanges({ file, text, changed }) {
  if (!FIGURE_SOURCE.test(file) || !changed?.size) return []
  const { figures, code } = figuresIn(text, file)
  if (!figures.length) return []
  const lines = String(text || '').split('\n')
  const inCode = n => code.some(block => n >= block.start && n <= block.end)
  const isProse = n => {
    const line = lines[n - 1]
    return line != null && line.trim() !== '' && !inCode(n) && !/^\s*(#{1,6}\s|:::|\\(begin|end)\{figure)/.test(line)
  }
  return figures.map(figure => {
    const figureChanged = [...changed].some(n => n >= figure.start && n <= figure.end)
    const prose = [...changed].filter(n => (n < figure.start && n >= figure.start - PROSE_REACH)
      || (n > figure.end && n <= figure.end + PROSE_REACH)).filter(isProse)
    return { file, label: figure.label, figureChanged, prose }
  }).filter(change => change.figureChanged || change.prose.length)
}

function lineSpan(numbers) {
  const sorted = [...numbers].sort((a, b) => a - b)
  return sorted.length === 1 ? `line ${sorted[0]}` : `lines ${sorted[0]}–${sorted.at(-1)}`
}

// One agent's figure and prose changes are remembered for a while per
// project, so a figure changed in one save and its prose in the next is
// "both, recently". Each figure is asked about once per window.
export function createFigureProseMemory({ windowMs = 30 * 60 * 1000, now = () => Date.now() } = {}) {
  const seen = new Map()
  return function findings({ project, agent, changes }) {
    if (!project || !agent) return []
    const at = now()
    const out = []
    for (const change of changes) {
      const key = `${project}\0${agent}\0${change.file}\0${change.label}`
      const prior = seen.get(key)
      const fresh = prior && at - prior.at <= windowMs ? prior : { figure: false, prose: [], asked: false, at }
      const state = {
        figure: fresh.figure || change.figureChanged,
        prose: change.prose.length ? change.prose : fresh.prose,
        asked: fresh.asked,
        at,
      }
      if (state.figure && state.prose.length && !state.asked) {
        state.asked = true
        out.push({
          source: 'figure-and-prose',
          text: `You changed the figure ${change.label} in ${change.file} and, recently, the prose beside it (${lineSpan(state.prose)}). What does that text change do? If it now describes the figure instead of making the point the passage was making, put the point back.`,
        })
      }
      seen.set(key, state)
    }
    return out
  }
}

// The figure and prose changes in one recorded build: the shadow repository's
// commit for that build against its parent. `git` runs a git command in the
// shadow repository and resolves to its stdout.
export async function figureProseChangesAt({ git, hash }) {
  if (!hash) return []
  const diff = await git(['diff', '-U0', `${hash}~1`, hash, '--', '*.qmd', '*.md', '*.markdown', '*.Rmd', '*.rmd', '*.tex'])
  const changes = []
  for (const [file, changed] of changedLinesByFile(diff)) {
    if (!FIGURE_SOURCE.test(file)) continue
    const text = await git(['show', `${hash}:${file}`])
    changes.push(...figureProseChanges({ file, text, changed }))
  }
  return changes
}

// The same, read from a project's shadow repository.
export function figureProseChangesInShadow({ shadowDir, hash }) {
  const git = async args => (await execFileAsync('git', args, { cwd: shadowDir, encoding: 'utf8', timeout: 10000, maxBuffer: 16 * 1024 * 1024 })).stdout
  return figureProseChangesAt({ git, hash })
}
