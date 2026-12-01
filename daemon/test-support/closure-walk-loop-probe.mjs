// Child process for a-closure-walk-does-not-freeze-the-daemon.test.mjs: builds a
// checkout whose Lean companions import a local Lean library, runs one of the
// daemon's closure walks on it, and prints the walk's duration and the longest
// event-loop gap a 10 ms ticker saw. The walk is `watched` (watchedMembers(), the
// disk walk every settle and startup runs; the default), `revision`
// (projectRevision(HEAD), the walk over the settled tree every settle submits),
// or `markdown` (projectRevision(HEAD) of a Markdown root linking many notes).
// A plain process, because the walk's blocking measured inside the test runner
// did not match the daemon's (7.5 s walk, 49 ms gap there; 8-15 s gaps here).
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const [dir, modulePath, libraryArg, walk = 'watched'] = process.argv.slice(2)
const LIBRARY = Number(libraryArg) || 300
const COMPANIONS = 20
fs.rmSync(dir, { recursive: true, force: true })
for (const sub of ['parts', 'checks/Proofs', 'checks/Lib']) fs.mkdirSync(path.join(dir, sub), { recursive: true })
fs.writeFileSync(path.join(dir, 'checks/lakefile.toml'), 'name = "proofs"\n[[lean_lib]]\nname = "Proofs"\n')
fs.writeFileSync(path.join(dir, 'checks/lean-toolchain'), 'leanprover/lean4:v4.0.0\n')
for (let i = 0; i < LIBRARY; i++) {
  const imports = [i + 1, i + 2].filter(k => k < LIBRARY).map(k => `import Lib.M${k}\n`).join('')
  fs.writeFileSync(path.join(dir, 'checks/Lib', `M${i}.lean`), `${imports}\ntheorem m${i} : True := trivial\n${'-- c\n'.repeat(100)}`)
}
let main = '\\documentclass{article}\n\\begin{document}\n'
for (let i = 0; i < COMPANIONS; i++) {
  fs.writeFileSync(path.join(dir, 'parts', `p${i}.tex`), `\\section{P}\\label{l${i}}\ntext\n`)
  main += `\\input{parts/p${i}}\n`
  fs.writeFileSync(path.join(dir, 'checks/Proofs', `P${i}.lean`), `import Lib.M${i * Math.floor(LIBRARY / COMPANIONS)}\n\n-- ----- \\ref{l${i}} claim ------\ntheorem t${i} : True := trivial\n`)
}
fs.writeFileSync(path.join(dir, 'main.tex'), `${main}\\end{document}\n`)
fs.mkdirSync(path.join(dir, 'notes'))
const NOTES = LIBRARY * 5
fs.writeFileSync(path.join(dir, 'index.md'), `# Notes\n\n${Array.from({ length: NOTES }, (_, i) => `- [note ${i}](notes/n${i}.md)`).join('\n')}\n`)
for (let i = 0; i < NOTES; i++) fs.writeFileSync(path.join(dir, 'notes', `n${i}.md`), `# Note ${i}\n\n${'Some prose. '.repeat(50)}\n`)
const git = args => promisify(execFile)('git', args, { cwd: dir })
for (const args of [['init', '-qb', 'main'], ['config', 'user.name', 'fixture'], ['config', 'user.email', 'fixture@example.test'], ['add', 'main.tex', 'checks'], ['commit', '-qm', 'root and Lean checks'], ['checkout', '-qb', 'tlda/paper']]) await git(args)

// The settled tree holds what is committed, so the revision walk needs the parts
// committed for the companions to attach.
if (walk === 'revision') for (const args of [['add', 'parts'], ['commit', '-qm', 'parts']]) await git(args)
if (walk === 'markdown') for (const args of [['add', 'index.md', 'notes'], ['commit', '-qm', 'notes']]) await git(args)

const { createGitProjectSync } = await import(modulePath)
const sync = createGitProjectSync({ sourceDir: dir, project: 'paper', daemonId: 'probe', bindingId: 'paper', documentRoots: [walk === 'markdown' ? 'index.md' : 'main.tex'], log: { info() {}, warn() {}, error() {} } })
let last = Date.now()
let longest = 0
const ticker = setInterval(() => { const now = Date.now(); longest = Math.max(longest, now - last); last = now }, 10)
const started = Date.now()
const members = walk !== 'watched'
  ? (await sync.projectRevision((await git(['rev-parse', 'HEAD'])).stdout.trim())).members
  : await sync.watchedMembers()
const ms = Date.now() - started
clearInterval(ticker)
console.log(JSON.stringify({ ms, longestGapMs: Math.max(longest, Date.now() - last), members: members.length }))
fs.rmSync(dir, { recursive: true, force: true })
process.exit(0)
