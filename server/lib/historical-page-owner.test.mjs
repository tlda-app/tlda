/**
 * One output name, one document.
 *
 * A Markdown project's main document is its default column, so
 * `tuesday-deck-storyboard.md` is served at `index.html`. A stray `index.qmd`
 * in the same tree produces that same output name. Recording the root in a
 * cache marker stops one root's marker ANSWERING for another, but it does not
 * stop two roots WRITING the same page: whichever rendered last owns the
 * bytes, and the other document's request is then answered with them.
 *
 * The counterexample these tests freeze, from the source review of
 * `7123ce62b`:
 *   1. the column root owns `index.html`;
 *   2. an `index.qmd` marker points at `index.html`;
 *   3. resolving `index.qmd` must be REFUSED, before any marker is read or
 *      written, so neither the stale read nor the overwrite can happen;
 *   4. with the refusal removed, step 3 resolves and hands back the column's
 *      page — the counterfactual.
 *
 * No project store here on purpose: `historicalDocumentForRoot` takes the
 * project record, and the column listers read the source tree, so a path
 * override and a plain object exercise the real code without a database
 * client (and its open handles) in a question that does not involve one.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { liveMarkdownColumnForPage, liveMarkdownColumnForRoot } from './historical-markdown.mjs'
import { historicalDocumentForRoot } from './historical-page.mjs'
import { setProjectPathOverride } from './project-store.mjs'

const PROJECT = 'alias-owner-check'
const COLUMN_ROOT = 'tuesday-deck-storyboard.md'
const STRAY_ROOT = 'index.qmd'
const HASH = 'abc1234'

function projectTree() {
  const root = mkdtempSync(join(tmpdir(), 'tlda-alias-owner-'))
  setProjectPathOverride(PROJECT, root)
  const source = join(root, 'source')
  mkdirSync(source, { recursive: true })
  writeFileSync(join(source, COLUMN_ROOT), '# Tuesday deck — storyboard\n\nThe storyboard body.\n')
  writeFileSync(join(source, STRAY_ROOT), '---\ntitle: Course index\n---\n\nClass meetings.\n')
  return root
}

const PROJECT_RECORD = { name: PROJECT, format: 'markdown', mainFile: COLUMN_ROOT }

test('the default column owns index.html', async () => {
  const tree = projectTree()
  try {
    const resolved = await historicalDocumentForRoot(PROJECT, HASH, COLUMN_ROOT, PROJECT_RECORD)
    assert.equal(resolved.root, COLUMN_ROOT)
    assert.equal(resolved.page, 'index.html', 'the default column is served at index.html')
    assert.equal(resolved.renderer, 'markdown')
  } finally {
    setProjectPathOverride(PROJECT, null)
    rmSync(tree, { recursive: true, force: true })
  }
})

test('a root whose output name another document owns is refused, not rendered over it', async () => {
  const tree = projectTree()
  try {
    await assert.rejects(
      () => historicalDocumentForRoot(PROJECT, HASH, STRAY_ROOT, PROJECT_RECORD),
      error => {
        // The message has to name both documents: the reader's question is
        // "why can I not see this version", and the answer is "something else
        // is served under that name".
        assert.match(String(error.message), /index\.html is served from tuesday-deck-storyboard\.md/)
        assert.match(String(error.message), /index\.qmd has no page of its own/)
        return true
      },
    )
  } finally {
    setProjectPathOverride(PROJECT, null)
    rmSync(tree, { recursive: true, force: true })
  }
})

test('a removed historical root, which no current column claims, still resolves', async () => {
  const tree = projectTree()
  try {
    // A root the VERSION has and the current tree does not. That is the real
    // "no owner" case: `markdownDocumentColumnForOutputFile` probes the disk,
    // so any `<stem>.md` still present answers as a column -- an earlier
    // version of this test used `notes.md`, wrote it to disk, and so was
    // quietly exercising the ordinary matching-column path instead.
    const removed = 'retired-doc.md'

    assert.equal(
      await liveMarkdownColumnForRoot(PROJECT, PROJECT_RECORD, removed),
      null,
      'a removed root must not be a column, or this test never reaches the guard',
    )
    assert.equal(
      await liveMarkdownColumnForPage(PROJECT, PROJECT_RECORD, 'retired-doc.html'),
      null,
      'nothing must own retired-doc.html, or this test is checking the refusal instead',
    )

    // The guard must let it through: its output name is unclaimed, so serving
    // that version harms nothing. Refusing here would break exactly the
    // removed-root history the repair promises to preserve.
    const resolved = await historicalDocumentForRoot(PROJECT, HASH, removed, PROJECT_RECORD)
    assert.equal(resolved.root, removed)
    assert.equal(resolved.page, 'retired-doc.html')
    assert.equal(resolved.renderer, 'markdown')
  } finally {
    setProjectPathOverride(PROJECT, null)
    rmSync(tree, { recursive: true, force: true })
  }
})

test('an ordinary column root whose own name owns its page is not refused', async () => {
  const tree = projectTree()
  try {
    // The owner exists and IS this root, so the guard must allow it. This is
    // the case the refusal must never catch.
    writeFileSync(join(tree, 'source', 'notes.md'), '# Notes\n')
    const owner = await liveMarkdownColumnForPage(PROJECT, PROJECT_RECORD, 'notes.html')
    assert.equal(owner?.sourceFile, 'notes.md', 'notes.md should own notes.html')

    const resolved = await historicalDocumentForRoot(PROJECT, HASH, 'notes.md', PROJECT_RECORD)
    assert.equal(resolved.root, 'notes.md')
    assert.equal(resolved.page, 'notes.html')
  } finally {
    setProjectPathOverride(PROJECT, null)
    rmSync(tree, { recursive: true, force: true })
  }
})
