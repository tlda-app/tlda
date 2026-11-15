import assert from 'node:assert/strict'
import test from 'node:test'
import * as preview from '../src/fleet/reference-preview.mjs'
import { chatWithFilter, fleetFilterForPillDrop } from '../src/shapes/fleet-pill-drop-filter.ts'
import { fileWindow, parseCommitReference, resolveCommitReference } from '../server/lib/chat-reference-lookup.mjs'
import { skillNamesFromManifest } from '../shared/guidance-project.mjs'
import { parseCanonicalEventRangeReference, parseCanonicalReference } from '../shared/canonical-references.mjs'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const agents = [
  { id: 'fleet:daac9052', friendly_name: 'app-lead-carbon', model: 'opus', labels: ['app'] },
  { id: 'fleet:aaaa1111', friendly_name: 'skip', human: true },
]
const deref = html => preview.autoDereferenceChatHtml(html, { agents, skills: ['talking-to-people'] })
const json = value => ({ ok: true, json: async () => value, text: async () => String(value) })

test('an inline code span that is one reference becomes that reference, keeping its markdown', () => {
  const html = deref('<p>see <code>chat#10478733</code></p>')
  assert.equal(html, '<p>see <span class="ref-chip" data-md-src="`chat#10478733`" data-canonical-event-ref="chat#10478733" data-token="chat#10478733">chat#10478733</span></p>')
  for (const [code, attr] of [
    ['fleet:fec9-mwg8lllu', 'data-task-ref="fleet:fec9-mwg8lllu"'],
    ['app-lead-carbon', 'class="agent-nick [^"]+"[^>]*data-agent-id="fleet:daac9052"'],
    ['43dc15166', 'data-commit-ref="43dc15166"'],
    ['src/shapes/FleetChatShape.tsx:5031', 'data-file-ref="src/shapes/FleetChatShape.tsx:5031"'],
    ['README.md', 'data-file-ref="README.md"'],
    ['talking-to-people', 'data-skill-ref="talking-to-people"'],
    ['#sec-intro', 'data-canvas-place-ref="anchor:sec-intro"'],
  ]) {
    const out = deref(`<p><code>${code}</code></p>`)
    assert.doesNotMatch(out, /<code>/, code)
    assert.match(out, new RegExp(attr), code)
    assert.match(out, new RegExp(`data-md-src="\`${code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\`"`), code)
  }
  assert.doesNotMatch(deref('<p><code>app-lead-carbon</code></p>'), /ref-chip/, 'agent names never render as special ref-chip cards')
})

test('real code stays code', () => {
  for (const code of ['x = 1', 'foo(bar)', 'npm test', 'const skip = 1', 'staffing', 'git log -3']) {
    const html = `<p><code>${code}</code></p>`
    assert.equal(deref(html), html, code)
  }
  const fenced = '<pre><code>chat#123 app-lead-carbon 43dc15166</code></pre>'
  assert.equal(deref(fenced), fenced)
  const fencedNoLang = '<pre><code class="language-js">fleet:daac9052</code></pre>'
  assert.equal(deref(fencedNoLang), fencedNoLang)
})

test('inside longer code only unmistakable references are marked', () => {
  const out = deref('<p><code>run fleet:daac9052 then skip 43dc15166</code></p>')
  assert.match(out, /^<p><code>run <span class="agent-nick [^"]+" data-agent-id="fleet:daac9052" data-agent-name="app-lead-carbon">fleet:daac9052<\/span>/)
  assert.doesNotMatch(out, /ref-chip/)
  assert.doesNotMatch(out, /data-commit-ref/)
  assert.doesNotMatch(out, /data-agent-id="fleet:aaaa1111"/)
})

test('prose forms: events, ranges, tasks, agents, versions, files, skills and places', () => {
  const out = deref('<p>app-lead-carbon asked in #10478733 (message 10478881) about chat#10435572–chat#10435576 and fleet:fec9-mwg8lllu; '
    + 'fixed in 43dc15166, homework-07@61fec7c, ed00c3c0..43dc15166, ~/work/notes/plan.md and [[staffing]]; see Slide 4, frame 2 and #exr-3.</p>')
  for (const attr of [
    'data-agent-id="fleet:daac9052"', 'data-agent-name="app-lead-carbon"',
    'data-canonical-event-ref="#10478733"', 'data-canonical-event-ref="#10478881"',
    'data-canonical-range-ref="chat#10435572–chat#10435576"', 'data-task-ref="fleet:fec9-mwg8lllu"',
    'data-commit-ref="43dc15166"', 'data-commit-ref="homework-07@61fec7c"', 'data-commit-ref="ed00c3c0..43dc15166"',
    'data-file-ref="~/work/notes/plan.md"', 'data-skill-ref="staffing"',
    'data-canvas-place-ref="slide-num:4:2"', 'data-canvas-place-ref="anchor:exr-3"',
  ]) assert.ok(out.includes(attr), attr)
})

test('look-alikes are left alone', () => {
  for (const text of ['color #aaaaaa', 'on 2026-11-14', 'id e221dfaa-a619-4ff7', 'deadbeef', 'fleet:nobody-known', 'Skip said', 'import \'./a.mjs\'']) {
    assert.equal(deref(`<p>${text}</p>`), `<p>${text}</p>`, text)
  }
})

test('links, existing references and math are not re-read', () => {
  for (const html of [
    '<p><a href="/x">app-lead-carbon</a></p>',
    '<p><span class="ref-chip" data-token="x">43dc15166</span></p>',
    '<p><span class="katex">abc1234f</span></p>',
    '<p><span data-md-src="$x$">app-lead-carbon</span></p>',
    '<p><template>chat#123</template></p>',
    '<span class="chat-nick"><span class="agent-nick" data-agent-id="fleet:daac9052">app-lead-carbon</span>:</span>',
  ]) assert.equal(deref(html), html)
})

test('range references parse with typed or untyped ends', () => {
  assert.deepEqual(parseCanonicalEventRangeReference('chat#10341804–#10343040'), { type: 'chat', startId: 10341804, endId: 10343040, canonical: 'chat#10341804–#10343040' })
  assert.equal(parseCanonicalReference('chat#10435576-chat#10435572').startId, 10435572)
})

test('a fragmentless document previews at its top; a viewer link names its project', () => {
  const base = 'https://tlda.example.test/?project=x'
  assert.deepEqual(preview.documentPreviewTarget('/docs/course/app/decks/d.html', base), {
    path: '/docs/course/decks/d.html', project: 'course', version: null, file: 'decks/d.html',
    place: { kind: 'slide', slideId: '' }, href: 'https://tlda.example.test/docs/course/app/decks/d.html',
  })
  assert.equal(preview.documentPreviewTarget('/docs/course/history/shadow-abc1234/quarto/d.html', base).version, 'abc1234')
  assert.equal(preview.documentPreviewTarget('/docs/course/d.html#their-peers', base), null, 'a fragment is a place')
  assert.equal(preview.documentPreviewTarget('/docs/course/d.html?token=t', base), null)
  assert.equal(preview.documentPreviewTarget('https://elsewhere.test/docs/course/d.html', base), null)
  assert.deepEqual(preview.projectLinkTarget('/?project=homework-07&page=3', base), { project: 'homework-07', page: 3 })
  assert.equal(preview.projectLinkTarget('https://elsewhere.test/?project=a', base), null)
})

test('agent names in prose and code use colorized draggable agent-nick spans, matching message headers', () => {
  const agent = preview.findReferencedAgent('app-lead-carbon', agents)
  assert.equal(preview.findReferencedAgent('fleet:app-lead-carbon', agents), agent)
  assert.equal(preview.findReferencedAgent('fleet:daac9052', agents), agent)
  const html = preview.autoDereferenceChatHtml('<p>Ask app-lead-carbon and <code>skip</code>.</p>', {
    agents,
    getNickClass: (id) => id === 'fleet:daac9052' ? 'nick-agent-3' : 'nick-agent-0',
  })
  assert.equal(
    html,
    '<p>Ask <span class="agent-nick nick-agent-3" data-agent-id="fleet:daac9052" data-agent-name="app-lead-carbon">app-lead-carbon</span> and '
    + '<span class="agent-nick nick-human" data-md-src="`skip`" data-agent-id="fleet:aaaa1111" data-agent-name="skip">skip</span>.</p>',
  )
  assert.doesNotMatch(html, /ref-chip/)
})

test('bare human friendly names in prose stay plain English while fleet:handle and backticked name resolve', () => {
  assert.equal(deref('<p>skip post-sort</p>'), '<p>skip post-sort</p>')
  assert.equal(
    deref('<p>Ask fleet:skip or <code>skip</code>, then skip post-sort.</p>'),
    '<p>Ask <span class="agent-nick nick-human" data-agent-id="fleet:aaaa1111" data-agent-name="skip">fleet:skip</span> or '
    + '<span class="agent-nick nick-human" data-md-src="`skip`" data-agent-id="fleet:aaaa1111" data-agent-name="skip">skip</span>, then skip post-sort.</p>',
  )
})

test('task, range, skill, file, version and project previews read their record and report failure inline', async () => {
  const seen = []
  const fetcher = routes => async url => {
    seen.push(url)
    const value = routes[url]
    if (value === undefined) return { ok: false, status: 404, json: async () => ({ error: 'no such record' }) }
    return json(value)
  }
  const task = await preview.loadTaskReferencePreview('fleet:fec9-mwg8lllu', agents, fetcher({
    '/api/fleet/task-preview/fleet%3Afec9-mwg8lllu': {
      task: { id: 'fleet:fec9-mwg8lllu', status: 'pending', agent: 'fleet:daac9052', delegated_by: 'fleet:aaaa1111', description: 'Finish it' },
      brief: 'The brief.', latestReport: { id: 9, type: 'report', from: 'fleet:daac9052', text: 'Half done.' },
    },
  }))
  assert.match(task, /Task fleet:fec9-mwg8lllu · pending · app-lead-carbon · from skip/)
  assert.match(task, /The brief\./)
  assert.match(task, /Latest report #9 from app-lead-carbon/)

  const range = await preview.loadRangeReferencePreview(parseCanonicalEventRangeReference('chat#1000011-chat#1000012'), null, fetcher({
    '/api/events/range?start=1000011&end=1000012&type=chat': { events: [{ id: 1000011, type: 'chat', text: 'one', timestamp: '2026-11-14T10:00:00Z' }, { id: 1000012, type: 'chat', text: 'two', timestamp: '2026-11-14T10:01:00Z' }] },
  }))
  assert.match(range, /one.*reference-preview-divider.*two/s)

  const skill = await preview.loadSkillReferencePreview('staffing', md => `<md>${md}</md>`, async url => {
    assert.equal(url, '/api/projects/dot-claude/source/skills%2Fstaffing%2FSKILL.md')
    return { ok: true, text: async () => '---\nname: staffing\ndescription: Load when you mint.\n---\n# Staffing\nbody' }
  })
  assert.match(skill, /Skill <strong>staffing<\/strong> — Load when you mint\./)
  assert.match(skill, /<md># Staffing\nbody<\/md>/)

  const file = await preview.loadFileReferencePreview({ eventId: 77, path: 'a.mjs', line: 3, endLine: null }, fetcher({
    '/api/file-preview?event=77&path=a.mjs&line=3': { path: 'a.mjs', startLine: 2, endLineShown: 4, totalLines: 9, content: 'b\nc\nd' },
  }))
  assert.match(file, /a\.mjs · lines 2–4 of 9/)
  assert.match(file, /class="reference-preview-file-line marked"><span class="reference-preview-file-number">3<\/span><span>c<\/span>/)
  assert.match(await preview.loadFileReferencePreview({ eventId: null, path: 'a.mjs' }), /File a\.mjs unavailable \(the reference is not in a recorded message\)/)

  const commit = await preview.loadCommitReferencePreview('43dc15166', fetcher({
    '/api/ref-commit/43dc15166': { isRange: false, repo: 'tlda', isoDate: '2026-11-14T09:00:00Z', author: 'A', subject: 'feat: outline', files: ['src/x.ts'], shadowPreviewUrl: null },
  }))
  assert.match(commit, /<strong>feat: outline<\/strong>/)
  assert.match(commit, /src\/x\.ts/)
  assert.match(await preview.loadCommitReferencePreview('ffffff1', fetcher({})), /Version ffffff1 unavailable \(HTTP 404: no such record\)/)

  const project = await preview.loadProjectLinkPreview({ project: 'homework-07', page: 2 }, fetcher({
    '/api/projects/homework-07': { name: 'homework-07', title: 'Homework 7', format: 'quarto', mainFile: 'hw.qmd', buildStatus: 'success' },
  }))
  assert.match(project, /quarto · hw\.qmd · build success · page 2/)
  assert.match(project, /<strong>Homework 7<\/strong>/)
  assert.ok(seen.length >= 5)
})

test('skill names come from the guidance manifest', () => {
  assert.deepEqual(skillNamesFromManifest(['skills/staffing/SKILL.md', 'skills/x/notes.md', 'reference/a.md', 'skills/reviewer/SKILL.md']), ['reviewer', 'staffing'])
})

test('clicking an agent finds the reader’s chat addressed to it in either clause order', () => {
  const filter = fleetFilterForPillDrop('agent', 'app-lead-carbon')
  const chats = [
    { id: 'a', props: { filter: [[['to', 'skip']], [['from', 'skip']]] } },
    { id: 'b', props: { filter: [[['from', 'app-lead-carbon']], [['to', 'app-lead-carbon']]] } },
  ]
  assert.equal(chatWithFilter(chats, filter)?.id, 'b')
  assert.equal(chatWithFilter(chats.slice(0, 1), filter), null)
})

test('commit references resolve in the repository that holds them', async () => {
  assert.deepEqual(parseCommitReference('homework-07@61fec7c'), { project: 'homework-07', sha: '61fec7c' })
  assert.deepEqual(parseCommitReference('a1b2c3d..e4f5a6b'), { project: null, range: { start: 'a1b2c3d', end: 'e4f5a6b' } })
  assert.equal(parseCommitReference('not-a-ref'), null)
  const dir = mkdtempSync(join(tmpdir(), 'chat-ref-commit-'))
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
  git('init', '-q')
  writeFileSync(join(dir, 'deck.qmd'), 'one\n')
  git('add', '.'); git('-c', 'user.name=T', '-c', 'user.email=t@example.test', 'commit', '-qm', 'first version')
  const sha = git('rev-parse', 'HEAD')
  const empty = mkdtempSync(join(tmpdir(), 'chat-ref-none-'))
  const found = await resolveCommitReference({ sha: sha.slice(0, 9) }, [{ dir: empty, repo: 'none' }, { dir, repo: 'course history', project: 'course' }])
  assert.equal(found.subject, 'first version')
  assert.deepEqual(found.files, ['deck.qmd'])
  assert.equal(found.shadowPreviewUrl, `/docs/course/history/shadow-${sha.slice(0, 7)}/quarto/deck.html`)
  assert.equal(await resolveCommitReference({ sha: 'abcdef1' }, [{ dir, repo: 'x' }]), null)
})

test('a file window centres on its line', () => {
  const text = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join('\n')
  assert.deepEqual(fileWindow(text, 20, null, { context: 2 }), { startLine: 18, endLineShown: 22, totalLines: 50, content: 'line 18\nline 19\nline 20\nline 21\nline 22' })
  assert.equal(fileWindow(text).endLineShown, 40)
})
