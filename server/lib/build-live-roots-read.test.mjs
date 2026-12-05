import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { liveRootsDeclaredAt } from './build-dispatch.mjs'
import { closeProjectStore, createProject, initProjectStore, sourceLifecycleStore } from './project-store.mjs'

test('batched declaration reads preserve candidate order, absence, empty roots and invalid YAML', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tlda-live-roots-read-'))
  await initProjectStore(root)
  try {
    createProject({ name: 'deck', documentRoots: [{ path: 'deck.qmd', format: 'qmd' }] })
    const git = await (await sourceLifecycleStore('deck')).gitRepository()
    for (const [configs, expected] of [
      [{}, null],
      [{ '_quarto.yml': '_quarto_book.yml', '_quarto_book.yml': 'project: book\ntlda:\n  liveRoots: [deck.qmd]' }, ['deck.qmd']],
      [{ '_quarto.yml': 'project: book\ntlda:\n  liveRoots: []', '_quarto_book.yml': 'project: book\ntlda:\n  liveRoots: [other.qmd]' }, []],
      [{ '_quarto.yaml': 'project: book' }, null],
    ]) {
      const revision = await git.acceptRevision({ project: 'deck', files: Object.entries({ 'deck.qmd': '# Deck', ...configs }).map(([path, content]) => ({ path, content })) })
      assert.deepEqual(await liveRootsDeclaredAt('deck', revision), expected)
    }
    const invalid = await git.acceptRevision({ project: 'deck', files: [{ path: '_quarto.yml', content: 'project: [broken' }] })
    await assert.rejects(liveRootsDeclaredAt('deck', invalid), /not readable as YAML/)
  } finally {
    await closeProjectStore()
    await rm(root, { recursive: true, force: true })
  }
})
