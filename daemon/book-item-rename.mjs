// A book item's project name is its `.qmd` file's stem (bookItemProjectName),
// so renaming a book item renames the file, and the course's references to it,
// as one commit on the item's work branch: the file moves to `<to>.qmd` in its
// directory, and `<from>.qmd` and `<from>.html` references are rewritten in
// every file of the book's dependency closure (the `_quarto.yml` chapter
// entry, links between chapters). A file outside the closure that names the
// old file is left as it is and reported by name.
//
// No journal. The commit carries `Tlda-Renamed-From: <from>`, and it is made
// before the working tree is updated, so a stop between the two leaves a
// HEAD that names the exact unfinished operation: its trailer, and an index
// that still matches its parent on the paths it changed. Anything else that
// is not the starting state or the finished state is refused.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'
import { BOOK_NAMES, QUARTO_NAMES, bookRootsFrom } from '../shared/quarto-project-config.mjs'
import { scanMarkdownDependencyClosure } from '../shared/markdown-deps.mjs'

export const BOOK_ITEM_STEPS = ['commit', 'update-tree']
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const nul = text => text.split('\0').filter(Boolean)

// `<stem>.qmd` or `<stem>.html` as a whole path component: not the tail of a
// longer name (`x-alpha.qmd`), not followed by more name characters.
export function referencePattern(stem) {
  return new RegExp(`(?<![A-Za-z0-9_.-])${escape(stem)}\\.(qmd|html)(?![A-Za-z0-9_-])`, 'g')
}

/**
 * Read the checkout and decide, changing nothing. Every refusal happens here,
 * so the caller plans before any other part of the rename changes anything.
 *
 * @param sourceDir  the item's worktree, standing on its work branch
 * @param git        async (args, { env } = {}) => stdout, run in sourceDir; throws on failure
 */
export async function planBookItemRename({ sourceDir, from, to, git }) {
  const inTree = async treeish => nul(await git(['ls-tree', '-r', '-z', '--name-only', treeish]))
  const stemFiles = (files, stem) => files.filter(file => path.posix.basename(file) === `${stem}.qmd`)
  const head = (await git(['rev-parse', 'HEAD'])).trim()
  const files = await inTree('HEAD')
  const [olds, news] = [stemFiles(files, from), stemFiles(files, to)]
  const message = (await git(['log', '-1', '--format=%B', 'HEAD'])).trim()
  const ours = new RegExp(`^Tlda-Renamed-From: ${escape(from)}$`, 'm').test(message)
    && new RegExp(`^Tlda-Renamed-To: ${escape(to)}$`, 'm').test(message)

  if (olds.length === 0 && news.length === 1) {
    // Finished earlier, and the branch has moved on since.
    if (!ours) return { kind: 'finished', from, to, file: news[0], head }
    const changed = nul(await git(['diff', '--name-only', '-z', 'HEAD^', 'HEAD']))
    const indexAt = async treeish => { try { await git(['diff', '--cached', '--quiet', treeish, '--', ...changed]); return true } catch { return false } }
    if (await indexAt('HEAD')) return { kind: 'finished', from, to, file: news[0], head, commit: head }
    if (!(await indexAt('HEAD^'))) {
      throw new Error(`${from} → ${to} refused, nothing changed: HEAD ${head} is the rename commit, but the index matches neither it nor its parent on ${changed.join(', ')}`)
    }
    // The rename commit is in and the working tree is not yet at it.
    return { kind: 'resume', from, to, file: news[0], head, commit: head }
  }
  if (olds.length !== 1 || news.length !== 0) {
    throw new Error(`${from} → ${to} refused, nothing changed: a book item's name is its file's stem, and this checkout's HEAD has ${olds.length ? olds.join(', ') : `no ${from}.qmd`}${news.length ? ` and ${news.join(', ')}` : ''}`)
  }

  // ---- the starting state: the renamed tree, from HEAD ----------------------
  const file = olds[0]
  const target = path.posix.join(path.posix.dirname(file), `${to}.qmd`)
  const config = files.find(name => [...QUARTO_NAMES, ...BOOK_NAMES].includes(name)) || null
  const parsed = config ? parseYaml(await git(['show', `HEAD:${config}`])) : null
  const closure = new Set(config ? [config] : [])
  for (const root of bookRootsFrom(parsed)) {
    for (const member of scanMarkdownDependencyClosure(root, sourceDir).files) closure.add(member)
  }
  closure.add(file)
  const pattern = referencePattern(from)
  const named = nul(await git(['grep', '-l', '-z', '-I', '-F', '-e', `${from}.qmd`, '-e', `${from}.html`, 'HEAD', '--'])
    .catch(error => { if (error.code === 1) return ''; throw error }))
    .map(entry => entry.replace(/^HEAD:/, ''))
  const edits = new Map()
  const outside = []
  for (const name of named) {
    const text = await git(['show', `HEAD:${name}`])
    pattern.lastIndex = 0
    if (!pattern.test(text)) continue
    pattern.lastIndex = 0
    if (!closure.has(name)) { outside.push(name); continue }
    edits.set(name, text.replace(pattern, `${to}.$1`))
  }
  const touched = [file, ...edits.keys()]
  // The rename commit must not carry, or overwrite, local work on a path it changes.
  for (const args of [['diff', '--quiet', 'HEAD', '--', ...touched], ['diff', '--cached', '--quiet', 'HEAD', '--', ...touched]]) {
    try { await git(args) } catch {
      const dirty = (await git(['status', '--porcelain', '--', ...touched])).trimEnd()
      throw new Error(`${from} → ${to} refused, nothing changed: paths the rename changes have local changes in ${sourceDir}:\n${dirty}`)
    }
  }
  return { kind: 'start', from, to, file, target, head, edits, rewritten: [...edits.keys()].sort(), outside: outside.sort() }
}

/**
 * Carry a plan out. `afterStep` is a test hook, called with each step's name
 * once it is done.
 */
export async function applyBookItemRename(plan, { git, afterStep = () => {} }) {
  const { from, to } = plan
  const report = { from, to, file: plan.target || plan.file, rewritten: plan.rewritten || [], outside: plan.outside || [], commit: plan.commit || null, steps: [] }
  const done = (step, action) => { report.steps.push({ step, action }); afterStep(step) }
  if (plan.kind === 'finished') { done('commit', 'already'); done('update-tree', 'already'); return report }
  if (plan.kind === 'resume') {
    done('commit', 'already')
    // Git refuses if a changed path was edited locally since.
    await git(['read-tree', '-m', '-u', 'HEAD^', 'HEAD'])
    done('update-tree', 'updated')
    return report
  }
  const { file, target, head, edits } = plan
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-book-item-rename-'))
  try {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(scratch, 'index') }
    await git(['read-tree', head], { env })
    const modeOf = async name => (await git(['ls-files', '-s', '--', name], { env })).split(' ')[0]
    const blobOf = async text => {
      const at = path.join(scratch, 'blob')
      fs.writeFileSync(at, text)
      return (await git(['hash-object', '-w', '--', at])).trim()
    }
    const mode = await modeOf(file)
    let moved = (await git(['rev-parse', `${head}:${file}`])).trim()
    for (const [name, text] of edits) {
      const blob = await blobOf(text)
      if (name === file) moved = blob
      else await git(['update-index', '--cacheinfo', `${await modeOf(name)},${blob},${name}`], { env })
    }
    await git(['update-index', '--force-remove', '--', file], { env })
    await git(['update-index', '--add', '--cacheinfo', `${mode},${moved},${target}`], { env })
    const tree = (await git(['write-tree'], { env })).trim()
    const body = [
      `Rename book item ${from} to ${to}`,
      '',
      `${file} → ${target}.`,
      report.rewritten.length ? `References rewritten in the book's closure: ${report.rewritten.join(', ')}.` : 'No reference in the book\'s closure named it.',
      ...(report.outside.length ? [`Outside the closure, left as they are: ${report.outside.join(', ')}.`] : []),
      '',
      `Tlda-Renamed-From: ${from}`,
      `Tlda-Renamed-To: ${to}`,
    ].join('\n')
    fs.writeFileSync(path.join(scratch, 'message'), `${body}\n`)
    report.commit = (await git(['commit-tree', tree, '-p', head, '-F', path.join(scratch, 'message')])).trim()
  } finally { fs.rmSync(scratch, { recursive: true, force: true }) }
  // The commit point: the branch moves only if it is still where it was read.
  await git(['update-ref', '-m', `rename book item ${from} to ${to}`, 'HEAD', report.commit, head])
  done('commit', 'committed')
  await git(['read-tree', '-m', '-u', 'HEAD^', 'HEAD'])
  done('update-tree', 'updated')
  return report
}
