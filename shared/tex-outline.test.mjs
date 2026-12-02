import test from 'node:test'
import assert from 'node:assert/strict'
import { formatEditableTexOutline as format, previewTexOutlineEdits as preview, applyTexOutlineEdits as apply, parseTexOutline } from './tex-outline.mjs'
import { CHOSEN_DEPTH_PAPER } from '../server/lib/outline/chosen-depth-paper.fixture.mjs'
import { STRUCTURED_PAPER } from '../server/lib/outline/structured-paper.fixture.mjs'

const paper = String.raw`\documentclass{article}
% \section{Fake}
\begin{document}
\section*{Intro}\label{sec:intro}
An introduction.
\subsection{Nested}\label{sec:nested}
\subsubsection{Within}
\paragraph{More}
First sentence. This one continues.

Second prose paragraph.
\begin{lemma}[Bound]\label{lem:a}
One claim.
\end{lemma}
\begin{proof}
It follows.
\end{proof}
\section{Last}
Outside.
\end{document}
`
const settings = (baseSource, editedOutlineMarkdown, extra = {}) => ({ baseSource, depth: 4, editedOutlineMarkdown, ...extra })
const md = (source, opts = {}) => format(source, { depth: 4, ...opts })
const lines = source => md(source).trimEnd().split('\n')
const edit = (source, rows) => apply(settings(source, rows.join('\n')))

test('each projection round-trips all source bytes and has no changes', () => {
  for (const source of [paper, paper.replaceAll('\n', '\r\n'), ...Object.values(STRUCTURED_PAPER), ...Object.values(CHOSEN_DEPTH_PAPER)]) {
    for (const depth of [1, 2, 3, 4]) {
      const result = preview(settings(source, format(source, { depth }), { depth }))
      assert.deepEqual(result.errors, [])
      assert.equal(result.nextSource, source)
      assert.deepEqual(result.structural, { moved: [], inserted: [], deleted: [] })
      assert.deepEqual(result.textEdits, [])
    }
  }
})

test('absolute heading ranks, multi-paragraph TeX paragraph headers, exact section selectors', () => {
  const opts = { section: 'sec:nested' }
  const selected = md(paper, opts)
  assert.match(selected, /^## Nested /)
  assert.match(selected, /^#### More /m)
  assert.match(selected, /^- First sentence\. \{#p\d+ \.lead \.locked\}/m)
  assert.match(selected, /^- Second prose paragraph\. \{#p\d+ \.lead \.locked\}/m)
  assert.match(selected, /^#### \\begin\{lemma\}\[Bound\]\\label\{lem:a\}/m)
  assert.match(selected, /^#### \\begin\{proof\}/m)
  assert.equal(md(paper, { section: 'Nested' }), selected)
  assert.equal(md(paper, { section: '1' }), md(paper, { section: 'Intro' }))
  assert.throws(() => md(paper + '', { section: 'Missing' }), /matched 0/)
  assert.throws(() => md('\\section{A}\n\\section{A}', { section: 'A' }), /matched 2/)
  const result = apply(settings(paper, selected.replace('First sentence.', 'New sentence.').replace(/(New sentence\..*?) \.locked/, '$1'), opts))
  assert.equal(result, paper.replace('First sentence.', 'New sentence.'))
  const paragraph = parseTexOutline(paper, opts).children[0].children[0].children.find(n => n.rank === 4)
  assert.equal(paragraph.children.filter(n => n.kind === 'paragraph').length, 2)
})

test('depth 1 hides named blocks; depth 2 moves an intact environment independently of ordinary prose', () => {
  const src = '\\section{A}\nBefore.\n\\begin{lemma}[One]\\label{a}\nProof text.\n\\end{lemma}\nAfter.\n\\section{B}\nOther.'
  const out = format(src, { depth: 2 })
  const [a, open, close, b] = out.trimEnd().split('\n')
  assert.match(open, /^#### /)
  assert.doesNotMatch(format(src, { depth: 1 }), /lemma|Before/)
  const next = apply(settings(src, [a, b, open, close].join('\n'), { depth: 2 }))
  assert.match(next, /Before\.\s+After\.\s+\\section\{B\}/)
  assert.match(next, /\\begin\{lemma\}\[One\]\\label\{a\}\nProof text\.\n\\end\{lemma\}/)
})

test('the scope picker can select two subsections with the same title without shadowing a literal title', () => {
  const src = '\\section{A}\n\\subsection{Methods}\nFirst.\n\\subsection{Methods}\nSecond.\n\\section{@h2}\nLiteral.'
  assert.match(md(src, { section: '@h2' }), /Literal\./)
  assert.match(md(src, { section: '@@h2' }), /First\./)
  assert.match(md(src, { section: '@h3' }), /Second\./)
})

test('paragraph move, sentence hoist, deletion, insertion and lead promotion', () => {
  const src = 'One.  Two.\n\nThree. Four.'
  const [one, two, three, four] = lines(src)
  assert.equal(edit(src, [three, four, one, two]), 'Three. Four.\n\nOne.  Two.')
  assert.equal(edit(src, [one, three, two, four]), 'One.\n\nThree. Two. Four.')
  assert.equal(edit(src, [three, four, '  ' + one, two]), 'Three. Four. One.  Two.')
  assert.equal(edit(src, [two, three, four, '- Five.']), 'Two.\n\nThree. Four.\n\nFive.')
  assert.equal(edit(src, [two, three, four, '  ' + one]), 'Two.\n\nThree. Four. One.')
  assert.equal(edit(src, [one, two.trimStart(), three, four]), 'One.\n\nTwo.\n\nThree. Four.')
  assert.equal(edit(src, [one, two, '  ' + three, four]), 'One.  Two. Three. Four.')
})

test('whole folded paragraphs carry their source, including non-ASCII, citations, math and attached notes', () => {
  const a = "A naïve 😀 result with \\citep{paper} and $x.y$\\footnote{See \\emph{a {nested} note}.}. % keep this\nNext."
  const b = 'Other.'
  const src = a + '\n\n' + b
  const [one, two] = format(src, { depth: 3 }).trimEnd().split('\n')
  assert.equal(apply(settings(src, two + '\n' + one, { depth: 3 })), b + '\n\n' + a)
  const rows = lines(src)
  const note = rows.find(r => /^    - \\footnote/.test(r))
  assert.ok(note.includes('\\emph{a {nested} note}'))
  const moved = edit(src, [rows.at(-1), '  ' + rows[0], ...rows.slice(1, -1)])
  assert.match(moved, /\\citep\{paper\}/)
  assert.equal(moved.split('\\footnote{').length, 2)
  assert.match(moved, /% keep this\n/)
})

test('annotated paragraphs can move or lose, gain and edit their handle', () => {
  const src = '%  outline:   A handle\nOne. Two.\n\nThree.'
  const [handle, one, two, three] = lines(src)
  assert.match(handle, /^- A handle \{#p1 \.locked\}$/)
  assert.match(one, /^ {2}- One\./)
  assert.equal(edit(src, [three, handle, one, two]), 'Three.\n\n%  outline:   A handle\nOne. Two.')
  assert.equal(edit('  ' + src, [three, handle, one, two]), 'Three.\n\n  %  outline:   A handle\nOne. Two.')
  assert.equal(edit(src, [handle.replace('A handle', 'The handle').replace(' .locked', ''), one, two, three]), src.replace('A handle', 'The handle'))
  assert.equal(edit(src, [one, two, three]), 'One. Two.\n\nThree.')
  assert.equal(edit('  ' + src.replace('\nOne.', '\n    One.'), [one, two, three]), '    One. Two.\n\nThree.')
  const plain = 'One. Two.\n\nThree.'
  const [lead, child, other] = lines(plain)
  assert.equal(edit(plain, ['- A handle', '  ' + lead, child, other]), '% outline: A handle\n' + plain)
  const shallow = format(src, { depth: 3 }).trimEnd().split('\n')
  assert.equal(apply(settings(src, shallow[1], { depth: 3 })), plain)
  const [folded, rest] = format(plain, { depth: 3 }).trimEnd().split('\n')
  assert.equal(apply(settings(plain, ['- A handle', '  ' + folded, rest].join('\n'), { depth: 3 })), '% outline: A handle\n' + plain)
})

test('a moved sentence keeps the exact insertion points of its footnotes even when only the host line moves', () => {
  const s = 'One. ' + String.raw`A \emph{word\footnote{A {nested} note}} again\footnote{Second}.` + '\n\nThree.'
  const [one, second, note, otherNote, three] = lines(s)
  assert.match(second, /\\emph\{word\[\^f1\]\} again\[\^f2\]/)
  assert.doesNotMatch(second, /\\footnote/)
  assert.match(otherNote, /\\footnote\{Second\}/)
  const after = edit(s, [one, note, otherNote, three, second])
  assert.equal(after, s.replace(/^One\. (.*)\n\nThree\.$/, 'One.\n\nThree. $1'))
  const changed = second.replace('again', 'twice').replace(' .locked', '')
  const diff = preview(settings(s, [one, changed, note, otherNote, three].join('\n')))
  assert.deepEqual(diff.textEdits, [{ id: 's1', before: s.slice(5, -8), after: s.slice(5, -8).replace('again', 'twice') }])
  assert.equal(diff.nextSource, s.replace('again', 'twice'))
  const newNote = note.replace('nested', 'edited').replace(' .locked', '')
  assert.equal(edit(s, [one, second, newNote, otherNote, three]), s.replace('nested', 'edited'))
  assert.equal(edit(s, [one, second, note, three]), s.replace('\\footnote{Second}', ''))
  assert.throws(() => edit(s, [one, second.replace('[^f1]', '').replace(' .locked', ''), note, otherNote, three]), /Missing reference/)
})

test('preview refuses silent text changes, permits explicit unlock, and separates structural changes', () => {
  const src = 'One. Two.'
  const [lead, child] = lines(src)
  const draft = [lead, child.replace('Two.', 'Three.'), '- Added.'].join('\n')
  const refused = preview(settings(src, draft))
  assert.equal(refused.ok, false)
  assert.equal(refused.nextSource, null)
  assert.deepEqual(refused.lockViolations, [{ id: 's1', before: 'Two.', after: 'Three.' }])
  const ok = preview(settings(src, draft.replace('{#s1 .locked}', '{#s1}')))
  assert.deepEqual(ok.textEdits, refused.lockViolations)
  assert.deepEqual(ok.structural, { moved: [], deleted: [], inserted: [{ line: 3, text: 'Added.' }] })
  assert.equal(ok.nextSource, 'One. Three.\n\nAdded.')
  assert.equal(apply(settings(src, draft, { allowLockedEdit: true })), ok.nextSource)
  for (const bad of [lead + '\n' + lead, child.replace('#s1', '#bogus'), lead.replace('.locked', '.oops'), 'free text']) {
    assert.ok(preview(settings(src, bad)).errors.length)
  }
})

test('each display is a verbatim unit; continuations retain TeX punctuation, labels and comments', () => {
  for (const display of ['\\[a.b\\]', '$$x.y$$', ...['equation', 'align*', 'gather', 'multline'].map(env => '\\begin{' + env + '}\n  x &= y % } ignored\n\\end{' + env + '}')]) {
    const src = 'Before.\n' + display + '\nAfter.'
    const rows = lines(src)
    assert.match(rows[1], /^ {2}- /)
    assert.equal(parseTexOutline(src).children[0].children[1].kind, 'display')
    assert.equal(edit(src, [rows[0], rows.at(-1), ...rows.slice(1, -1)]), 'Before.\nAfter.\n' + display)
  }
})

test('split at a heading boundary, insert a multi-sentence paragraph and retain comment termination', () => {
  const src = '\\section{A}\nOne. Two.\n\\begin{lemma}Three.\\end{lemma}'
  const [h, lead, second, ...env] = lines(src)
  assert.equal(edit(src, [h, lead, second.trimStart(), ...env]), src.replace('One. Two.', 'One.\n\nTwo.'))
  assert.equal(edit('', ['- New. {.lead}', '  - Next.']), 'New. Next.')
  const proof = '\\begin{proof}A. % preserve\nB.\\end{proof}'
  const [start, a, b, close] = lines(proof)
  assert.equal(edit(proof, [start, b.trimStart(), '  ' + a, close]), '\\begin{proof}B.\nA. % preserve\n\\end{proof}')
  const literal = 'Use \\verb|%|. Next.'
  assert.equal(apply(settings(literal, md(literal))), literal)
  const labeled = '\\section{Scope}% comment\n\\label{sec:scope}\nInside.\n\\section{Next}'
  assert.equal(md(labeled, { section: 'sec:scope' }), md(labeled, { section: 'Scope' }))
})
