import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { servedMemberTitle } from './book-collections.mjs'
import { setProjectPathOverride } from './project-store.mjs'

// WHAT WAS HERE AND WHY IT IS NOT. Eight tests covered the member-resolution ladder that
// ranked every root-bound record by `lastBuildSuccess`, the `boundProjectSet` registry
// gate, the pinned `PRIMARY_BOOK_OWNER`, and `primaryManifestError`. All four mechanisms
// are gone: a book is now a repository with a manifest, and membership comes from that
// manifest within the book's own group.
//
// One of those tests asserted "freshest build wins among bound candidates" as correct
// behaviour. On 2026-10-06 that behaviour was serving Skip's sampling chapter from a
// control fixture whose copy of it had probe markers written into the prose, and his
// calibration homework from a seventeen-day-old build in a /tmp classroom fence. The test
// was green throughout. It was a tripwire guarding the defect, which is what AGENTS.md
// means by a test that "rots into a tripwire that fails once someone makes the app
// correct" — so it is deleted with the mechanism rather than rewritten against the new one.
//
// Nothing replaces them here. The new grouping and resolution were checked against the
// live project records rather than against fixtures: his repository yields one book of 25
// items, 18 linked and 7 named holes, no ambiguity, and the four in-repo projects the
// manifest does not name appear as neither books nor members.

test('servedMemberTitle reads the built page title, null when there is none', () => {
  const dir = mkdtempSync(join(tmpdir(), 'book-titles-'))
  try {
    const built = join(dir, 'built')
    mkdirSync(join(built, 'output'), { recursive: true })
    writeFileSync(join(built, 'output', 'toc.json'), JSON.stringify([{ title: '14 Means and Markov’s Inequality', level: 'chapter', page: 1 }]))
    setProjectPathOverride('book-title-built', built)
    assert.equal(servedMemberTitle('book-title-built'), '14 Means and Markov’s Inequality')
    const unbuilt = join(dir, 'unbuilt')
    mkdirSync(join(unbuilt, 'output'), { recursive: true })
    setProjectPathOverride('book-title-unbuilt', unbuilt)
    assert.equal(servedMemberTitle('book-title-unbuilt'), null)
  } finally {
    setProjectPathOverride('book-title-built')
    setProjectPathOverride('book-title-unbuilt')
    rmSync(dir, { recursive: true, force: true })
  }
})
