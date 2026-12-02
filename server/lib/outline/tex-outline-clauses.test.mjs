import test from 'node:test'
import assert from 'node:assert/strict'
import { addTexOutlineClauses } from './tex-outline-clauses.mjs'
import { parseTexOutline, formatEditableTexOutline, previewTexOutlineEdits } from '../../../shared/tex-outline.mjs'

test('clause rows retain TeX, locks, note anchors and CRLF across structural edits', async () => {
  const first = 'We observe 😀 $a;b$;'
  const second = 'the conclusion follows\\footnote{See \\emph{the note; exactly as written}.}.'
  const source = ['\\section{A}', first + '  ' + second, '', '% outline: An explicit handle',
    'The model fits; the estimate is stable.', '\\[x;y\\]', '\\section{B}', 'Outside.'].join('\r\n')
  const opts = { depth: 5, section: 'A' }
  const root = await addTexOutlineClauses(source, parseTexOutline(source, opts))
  const md = formatEditableTexOutline(source, opts, root)
  const preview = body => previewTexOutlineEdits({ ...opts, baseSource: source, editedOutlineMarkdown: body }, root)
  assert.equal(preview(md).nextSource, source)
  assert.deepEqual(preview(md).structural, { moved: [], inserted: [], deleted: [] })
  const rows = md.trimEnd().split('\n')
  const firstClause = rows.find(line => line.includes('#p1:c1 '))
  const secondClause = rows.find(line => line.includes('#p1:c2 '))
  assert.ok(firstClause.includes(first))
  assert.ok(secondClause.includes('follows[^f1]'))
  assert.equal(rows.filter(l => /#p1:c\d+ /.test(l)).length, 2)
  const changed = md.replace(secondClause, secondClause.replace('follows', 'holds'))
  const refused = preview(changed)
  assert.deepEqual(refused.lockViolations.map(c => c.id), ['p1:c2'])
  assert.equal(refused.nextSource, null)
  const unlocked = changed.replace('#p1:c2 .locked', '#p1:c2')
  assert.equal(preview(unlocked).nextSource, source.replace('follows', 'holds'))
  const conflicting = unlocked.replace('We observe', 'We see').replace('#p1 .lead .locked', '#p1 .lead')
  assert.match(preview(conflicting).errors.join(' '), /sentence or its clauses/)
  const reverse = md.replace(firstClause + '\n' + secondClause, secondClause + '\n' + firstClause)
  assert.equal(preview(reverse).nextSource, source.replace(first + '  ' + second, second + '  ' + first))
  assert.equal(preview(reverse).structural.moved.length, 1)
  const lastClause = rows.find(line => line.includes('#s1:c2 '))
  const transfer = md.replace(secondClause + '\n', '').replace(lastClause, lastClause + '\n' + secondClause)
  assert.equal(preview(transfer).nextSource, source.replace('  ' + second, '').replace('stable.', 'stable. ' + second))
  const insertion = md.replace(firstClause, firstClause + '\n    - a new clause;')
  assert.equal(preview(insertion).nextSource, source.replace('  ' + second, '  a new clause; ' + second))
})
