import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { createGitProjectSync } from './git-project-sync.mjs'

const run = promisify(execFile)

// A project whose roots are Markdown files settles from the files its roots
// reach, not from an archive of the whole checkout. qtm285-book's two Markdown
// roots made every settle extract a 738 MB tree.
test('Markdown roots settle from their closure without extracting the rest of the checkout', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tlda-markdown-selective-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const sourceDir = path.join(dir, 'source')
  const git = async (...args) => (await run('git', args, { cwd: sourceDir, encoding: 'utf8' })).stdout.trim()
  const remote = path.join(dir, 'remote.git')
  await run('git', ['init', '--bare', remote])
  await run('git', ['init', '-b', 'main', sourceDir])
  await git('config', 'user.name', 'source control')
  await git('config', 'user.email', 'source@example.test')
  await git('remote', 'add', 'tlda', remote)
  const write = async (file, body) => {
    await mkdir(path.dirname(path.join(sourceDir, file)), { recursive: true })
    await writeFile(path.join(sourceDir, file), body)
  }
  await write('notes/index.md', '# Index\n![figure](img/figure.png)\n[Next](part.md)\n')
  await write('notes/part.md', '# Part\n[Chapter](../chapters/one.qmd)\n')
  await write('notes/img/figure.png', 'png bytes\n')
  await write('chapters/one.qmd', '# One\n![plot](plot.svg)\n')
  await write('chapters/plot.svg', '<svg/>\n')
  await write('README.md', '# Readme\n')
  await write('archive/large.bin', 'x'.repeat(1_000_000))
  await write('archive/old/notes.md', '# Old\n')
  await git('add', '.')
  await git('commit', '-m', 'base')

  const info = []
  const sync = createGitProjectSync({
    sourceDir, project: 'notes', daemonId: 'control', bindingId: 'control',
    documentRoots: ['notes/index.md', 'README.md'],
    log: { info: message => info.push(message), warn() {} },
  })
  await sync.standOnWorkBranch()
  await write('notes/index.md', '# Index, edited\n![figure](img/figure.png)\n[Next](part.md)\n')
  const result = await sync.editClusterSettled()

  assert.equal(result.status, 'SubmittedToBuildQueue')
  const members = (await git('ls-tree', '-r', '--name-only', result.revision)).split('\n').sort()
  assert.deepEqual(members, [
    'README.md', 'chapters/one.qmd', 'chapters/plot.svg',
    'notes/img/figure.png', 'notes/index.md', 'notes/part.md',
  ])
  const population = info.find(message => /selective population materialized/.test(message))
  assert.ok(population, `the settle populated selectively; its log was:\n${info.join('\n')}`)
  const [, placed, total] = population.match(/materialized (\d+) of (\d+) tree entries/).map(Number)
  assert.equal(placed, 6, 'exactly the six closure files were extracted')
  assert.ok(total > placed, `the tree has entries outside the closure (${total})`)
})
