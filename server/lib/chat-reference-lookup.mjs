// Server-side lookups behind chat reference previews: a version named in a
// message, and a window of a file named in one.
import { execFile } from 'child_process'
import { promisify } from 'util'

const execFileAsync = promisify(execFile)
const HEX_RE = /^[0-9a-f]{7,40}$/i

/**
 * A commit reference as written: `<project>@<hash>`, `@<hash>`, `<a>..<b>`,
 * or a bare hash. Null for anything else.
 */
export function parseCommitReference(value) {
  const text = String(value || '').trim()
  let match
  if ((match = /^([A-Za-z0-9][\w-]*)@([0-9a-f]{7,40})$/i.exec(text))) return { project: match[1], sha: match[2] }
  if ((match = /^@([0-9a-f]{7,40})$/i.exec(text))) return { project: null, sha: match[1] }
  if ((match = /^([0-9a-f]{7,40})\.\.([0-9a-f]{7,40})$/i.exec(text))) return { project: null, range: { start: match[1], end: match[2] } }
  if (HEX_RE.test(text)) return { project: null, sha: text }
  return null
}

async function git(dir, args) {
  const { stdout } = await execFileAsync('git', args, { cwd: dir, timeout: 5000, maxBuffer: 4 * 1024 * 1024 })
  return stdout
}

async function hasCommit(dir, sha) {
  try {
    await git(dir, ['cat-file', '-e', `${sha}^{commit}`])
    return true
  } catch (error) {
    // `cat-file -e` exits 1 for an object the repository does not hold, and
    // `git` fails outright in a directory that is not a repository; both mean
    // this candidate does not have the commit.
    if (typeof error?.code === 'number' || error?.code === 'ENOENT') return false
    throw error
  }
}

/**
 * Resolve a parsed reference against candidate repositories, in order:
 * `{ dir, repo, project }` with `project` set for a document's shadow history.
 * Returns the first repository that holds it, or null.
 */
export async function resolveCommitReference(parsed, candidates) {
  const lines = out => out.split('\n').filter(Boolean)
  for (const candidate of candidates) {
    const probe = parsed.range ? parsed.range.end : parsed.sha
    if (!await hasCommit(candidate.dir, probe)) continue
    if (parsed.range) {
      if (!await hasCommit(candidate.dir, parsed.range.start)) continue
      const span = `${parsed.range.start}..${parsed.range.end}`
      const commits = lines(await git(candidate.dir, ['log', '--max-count=10', '--format=%h%x09%cI%x09%an%x09%s', span]))
        .map(line => {
          const [shortSha, isoDate, author, subject] = line.split('\t')
          return { shortSha, isoDate, author, subject }
        })
      const files = lines(await git(candidate.dir, ['diff', '--name-only', span])).slice(0, 25)
      return { isRange: true, repo: candidate.repo, project: candidate.project || null, commits, files }
    }
    const [sha, shortSha, isoDate, author, subject] = (await git(candidate.dir, ['show', '-s', '--format=%H%n%h%n%cI%n%an%n%s', `${parsed.sha}^{commit}`])).split('\n')
    const files = lines(await git(candidate.dir, ['diff-tree', '--no-commit-id', '--name-only', '-r', '--root', sha])).slice(0, 25)
    // A document's past version is served, rendered on demand, at its shadow
    // history route; the commit's own Quarto root names the page.
    const root = candidate.project ? files.find(file => /\.qmd$/i.test(file)) : null
    const shadowPreviewUrl = root
      ? `/docs/${encodeURIComponent(candidate.project)}/history/shadow-${sha.slice(0, 7)}/quarto/${root.replace(/\.qmd$/i, '.html').split('/').map(encodeURIComponent).join('/')}`
      : null
    return { isRange: false, repo: candidate.repo, project: candidate.project || null, sha, shortSha, isoDate, author, subject, files, shadowPreviewUrl }
  }
  return null
}

/** The lines of `text` around `line` (or its opening, with no line). */
export function fileWindow(text, line = null, endLine = null, { context = 12, opening = 40 } = {}) {
  const lines = String(text).split(/\r?\n/)
  const hasLine = Number.isSafeInteger(line) && line > 0
  const last = hasLine && Number.isSafeInteger(endLine) && endLine >= line ? endLine : line
  const startLine = hasLine ? Math.max(1, line - context) : 1
  const endLineShown = Math.min(lines.length, hasLine ? last + context : opening)
  return { startLine, endLineShown, totalLines: lines.length, content: lines.slice(startLine - 1, endLineShown).join('\n') }
}
