import test from 'node:test'
import assert from 'node:assert/strict'
import { loadMultiTargetTocHeadings, type MultiTargetLookupPayload, type MultiTargetTocSpec } from '../src/panels/multiTargetToc.ts'
import type { TocEntry } from '../src/panels/helpers.ts'

const stubParse = (lines: MultiTargetLookupPayload['lines']): TocEntry[] =>
  Object.entries(lines).map(([key, entry], idx) => ({
    level: 'section',
    title: entry.content || key,
    line: idx + 1,
    entry,
  }))

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

test('multi-target TOC keeps canonical page offsets when a later target finishes downloading before an earlier one', async () => {
  // Mirrors idiosyncratic-randomization: manuscript (54p, smallest) resolves 1st,
  // reading-through-s7 (118p) resolves 2nd, supplementary_appendix (135p, largest)
  // resolves 3rd. Previously a shared mutable pageOffset inside Promise.all gave
  // reading-through-s7 offset 54 and supplementary_appendix offset 172.
  const targets: MultiTargetTocSpec[] = [
    { name: 'manuscript', title: 'Manuscript', pages: 54 },
    { name: 'supplementary_appendix', title: 'Supplement', pages: 135 },
    { name: 'reading-through-s7', title: 'Reading S7', pages: 118 },
  ]
  const delays: Record<string, number> = {
    manuscript: 5,
    'reading-through-s7': 15,
    supplementary_appendix: 35,
  }
  const merged = await loadMultiTargetTocHeadings(
    targets,
    async (target) => {
      await delay(delays[target.name])
      return {
        lines: {
          '10': { page: 2, x: 72, y: 100, content: `${target.name}:first` },
        },
      }
    },
    stubParse,
  )

  const byTitle = Object.fromEntries(merged.map(item => [item.title, item.entry.page]))
  assert.equal(byTitle['manuscript:first'], 2, 'manuscript stays at offset 0')
  assert.equal(byTitle['Supplement'], 56, 'supplement divider aligns with supplement first heading (54 + 2)')
  assert.equal(byTitle['supplementary_appendix:first'], 56, 'supplement gets offset 54, not 172')
  assert.equal(byTitle['Reading S7'], 191, 'reading-through-s7 divider aligns with its first heading (54 + 135 + 2)')
  assert.equal(byTitle['reading-through-s7:first'], 191, 'reading-through-s7 gets offset 189, not 54')
})

test('a failed target lookup does not shift page offsets for subsequent targets', async () => {
  const targets: MultiTargetTocSpec[] = [
    { name: 'manuscript', pages: 54 },
    { name: 'supplementary_appendix', pages: 135 },
    { name: 'reading-through-s7', pages: 118 },
  ]
  const merged = await loadMultiTargetTocHeadings(
    targets,
    async (target) => {
      if (target.name === 'supplementary_appendix') return null
      return { lines: { '1': { page: 3, x: 72, y: 50, content: `${target.name}:h` } } }
    },
    stubParse,
  )
  const byTitle = Object.fromEntries(merged.map(item => [item.title, item.entry.page]))
  assert.equal(byTitle['manuscript:h'], 3)
  assert.equal(byTitle['supplementary_appendix'], 55, 'failed target divider still points to its start page (54 + 1)')
  assert.equal(byTitle['reading-through-s7:h'], 192, 'third target still gets offset 54 + 135 = 189')
})
