import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { parseRevealSlides } from '../../server/lib/slides-parser.mjs';
import { createDeckRehearsal, deckInventory, renderRehearsalMarkdown } from './deck-rehearsal.mjs';

const rects = Array.from({ length: 50 }, (_, i) => `<rect x="${i}" y="0" width="1" height="${i}"></rect>`).join('');
const DECK = `<!doctype html><html><body><div class="reveal"><div class="slides">
<section id="title-slide" class="quarto-title-block center"><h1 class="title">Deck Title</h1><p class="author">Ada Author</p></section>
<section id="columns" class="slide level2"><h2>Columns and figure</h2>
  <div class="columns">
    <div class="column" style="width:50%;"><h3>Left: the data</h3><p>Ten draws of X.</p></div>
    <div class="column" style="width:50%;"><div class="cell-output-display"><img src="hist.png" alt="histogram of the draws"></div></div>
  </div>
  <aside class="notes"><p>SECRET NOTE text here about the slide</p></aside>
</section>
<section id="fragments" class="slide level2"><h2>Fragments</h2>
  <p><strong>Q.</strong> What is E[X+Y]?</p>
  <p><span class="math display">\\[E[X]\\]</span></p>
  <div class="fragment"><p>By linearity, E[X] + E[Y].</p></div>
</section>
<section id="facets" class="slide level2"><h2>Facets</h2>
  <figure><svg viewBox="0 0 100 100"><g id="strip-1"><text>Group A</text></g><g id="strip-2"><text>Group B</text></g>${rects}<path d="M0 0L1 1"></path></svg><figcaption>Draws by group</figcaption></figure>
</section>
<section id="future" class="slide level2"><h2>FUTURE SECRET TITLE</h2><p>FUTURE CONTENT</p></section>
</div></div></body></html>`;

const SLIDES = parseRevealSlides(DECK).slides;
const VISIBLE = {
  '1:1': 'Deck Title\n\nAda Author',
  '2:1': 'Columns and figure\n\nLeft: the data\nTen draws of X.\n\nSECRET NOTE text here about the slide',
  '3:1': 'Fragments\n\nQ. What is E[X+Y]?\n\nE[X]',
  '3:2': 'Fragments\n\nQ. What is E[X+Y]?\n\nE[X]\n\nBy linearity, E[X] + E[Y].',
  '4:1': 'Facets\n\nDraws by group',
  '5:1': 'FUTURE SECRET TITLE\n\nFUTURE CONTENT',
};

function fakeReader({ readGate = null } = {}) {
  const reads = [];
  const resolves = [];
  return {
    reads,
    resolves,
    async resolveDeckForRead(project, opts = {}) {
      resolves.push({ project, ...opts });
      const { version } = opts;
      return {
        deckFile: 'deck.html', sourceFile: 'deck.qmd', sourceRevision: 'a'.repeat(40), buildId: 'build-1',
        pageEntry: { file: 'deck.html', title: 'Deck Title', source: { file: 'deck.qmd' } },
        deckHtml: DECK, slides: SLIDES, version: version || null,
      };
    },
    async runDeckRead(project, args) {
      reads.push(args);
      if (readGate) await readGate(args);
      const content = [];
      for (const n of String(args.range).split(',').map(Number)) {
        const slide = SLIDES[n - 1];
        for (let f = 1; f <= slide.frames; f++) {
          content.push({ type: 'text', text: `Slide ${n} · frame ${f}/${slide.frames} · ${slide.title} · ref ${slide.id}:frame-${f}\nslide id ${slide.id} · source deck.qmd:${n * 10} (slide-level)\n\n${VISIBLE[`${n}:${f}`]}` });
          content.push({ type: 'image', data: Buffer.from(`png ${n}:${f}`).toString('base64'), mimeType: 'image/png' });
        }
      }
      return { content };
    },
  };
}

// The accepted source as the server keeps it: every revision's tree, so a read
// at a revision answers with that revision's text.
// Wire shapes follow server/routes/projects.mjs: `source-files` lists paths as
// strings; a daemon-bound project answers `source-room/files` 202 queued with no
// revision and the commit lands a few polls later; `/parts` refuses a path the
// accepted head does not hold.
function fakeServer({ raceOnce = false, raceCount = raceOnce ? 1 : 0, submitError = null, beforeRace = null, partsGate = null, queued = null } = {}) {
  const trees = new Map([[null, new Map()]]);
  let head = null;
  let counter = 0;
  let racesLeft = raceCount;
  const calls = [];
  let pending = null; // a queued submission: { files, pollsLeft }
  let onQueuedHook = null; // runs once when the next submission is queued
  const commit = changes => {
    const tree = new Map(trees.get(head));
    for (const [file, content] of changes) tree.set(file, content);
    head = (++counter).toString(16).padStart(40, '0');
    trees.set(head, tree);
    return head;
  };
  const fetch = async (url, options = {}) => {
    calls.push({ url, method: options.method || 'GET', body: options.body, raw: options.raw === true });
    if (url.endsWith('/source-head')) return { revision: head };
    if (url.endsWith('/source-files')) {
      if (pending) {
        pending.pollsLeft -= 1;
        if (pending.pollsLeft === 1 && queued?.unrelatedFirst) commit([['other.md', `unrelated ${counter}`]]);
        if (pending.pollsLeft <= 0) {
          commit(pending.files);
          pending = null;
        }
      }
      return { sourceRevision: head, files: head ? [...trees.get(head).keys()] : null };
    }
    if (url.includes('/source/') && !options.method) {
      const [filePart, query = ''] = url.split('/source/')[1].split('?');
      const file = decodeURIComponent(filePart);
      const revision = new URLSearchParams(query).get('revision');
      const content = trees.get(revision ?? head)?.get(file);
      if (!options.raw) {
        // tldaFetch parses a JSON-looking body, as the real client does.
        if (content === undefined) throw Object.assign(new Error('not found'), { status: 404 });
        try { return JSON.parse(content); } catch { return content; }
      }
      return content === undefined
        ? { ok: false, status: 404, text: async () => 'File not found' }
        : { ok: true, status: 200, text: async () => content };
    }
    if (url.endsWith('/source-room/files')) {
      if (submitError) throw submitError;
      if (racesLeft > 0) {
        racesLeft -= 1;
        // Someone else committed meanwhile.
        commit(beforeRace ? beforeRace(trees.get(head)) : []);
        throw Object.assign(new Error('stale base'), { status: 409 });
      }
      if (options.body.expectedRevision !== head) throw Object.assign(new Error('stale base'), { status: 409 });
      const changes = options.body.files.map(f => [f.path, f.content]);
      if (queued) {
        pending = { files: changes, pollsLeft: queued.polls };
        if (onQueuedHook) {
          const hook = onQueuedHook;
          onQueuedHook = null;
          hook(changes[0][0]);
        }
        // Like source-room-daemon.mjs (202 { ok: true, status: 'submitted', revision }),
        // a queued proposal response already carries the proposed revision SHA before
        // publication advances the accepted head.
        return { ok: true, status: 'submitted', revision: (counter + 1).toString(16).padStart(40, '0') };
      }
      return { ok: true, status: 'submitted', revision: commit(changes) };
    }
    if (url.endsWith('/parts')) {
      if (partsGate) await partsGate();
      if (!trees.get(head)?.has(options.body.sourcePath)) {
        throw Object.assign(new Error(`deck-project: ${options.body.sourcePath} is not in the accepted source at ${head}`), { status: 404 });
      }
      return { ok: true, projectPath: options.body.sourcePath };
    }
    throw new Error(`unexpected ${url}`);
  };
  const files = {
    get: file => trees.get(head)?.get(file),
    set: (file, content) => commit([[file, content]]),
  };
  return {
    fetch, files, calls, head: () => head,
    rearm: () => { racesLeft = 1; },
    setSubmitError: next => { submitError = next; },
    queueNext: next => { queued = next; },
    onQueued: hook => { onQueuedHook = hook; },
  };
}

const dirs = [];
after(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));

function setup(serverOpts = {}, timing = {}) {
  const configDir = mkdtempSync(path.join(tmpdir(), 'deck-rehearsal-'));
  dirs.push(configDir);
  const reader = fakeReader({ readGate: serverOpts?.readGate });
  const server = fakeServer(serverOpts);
  let who = { id: 'fleet:presenter', name: 'presenter' };
  const tools = createDeckRehearsal({
    reader, serverFetch: server.fetch, configDir, environment: 'unit',
    publicUrl: () => 'https://tlda.example', caller: () => who,
    acceptPollIntervalMs: 5, acceptTimeoutMs: 1_000, ...timing,
  });
  return { tools, reader, server, configDir, as: next => { who = next; } };
}

const textOf = result => result.content.filter(b => b.type === 'text').map(b => b.text).join('\n');
const idOf = result => textOf(result).match(/Rehearsal (\S+) started/)[1];

async function walkToFinish(tools) {
  const start = await tools.rehearse({ action: 'start', project: 'deck-project' });
  const rehearsalId = idOf(start);
  const step = args => tools.rehearse({ action: 'step', rehearsalId, ...args });
  const outputs = [start];
  outputs.push(await step({ say: 'Welcome; today is about expectations.' }));
  outputs.push(await step({ say: 'On the left, ten draws of X.', point: ['s2-col-1'], flag: [{ target: 's2-fig-1', issue: 'histogram has no axis label' }] }));
  outputs.push(await step({ say: 'What is E of X plus Y? Here is E of X.', point: ['s3-math-1'] }));
  outputs.push(await step({ say: 'By linearity, it is E X plus E Y.', point: ['s3-frag-1'] }));
  outputs.push(await step({ say: 'Two groups of draws.', dismiss: [{ targets: ['s4-fig-1-panel-1', 's4-fig-1-panel-2'], why: 'the two panels read the same way' }] }));
  outputs.push(await step({ say: 'Future content now.' }));
  return { rehearsalId, outputs };
}

test('inventory: columns, fragments, display math and figure panels, never raw SVG primitives', () => {
  const inv = deckInventory(DECK, SLIDES);
  assert.deepEqual(inv.map(s => s.targets.map(t => t.id)), [
    [],
    ['s2-col-1', 's2-fig-1'],
    ['s3-math-1', 's3-frag-1'],
    ['s4-fig-1-panel-1', 's4-fig-1-panel-2'],
    [],
  ]);
  const [, columns, fragments, facets] = inv;
  assert.equal(columns.targets[0].label, 'Left: the data');
  assert.equal(columns.targets[1].label, 'figure');
  assert.ok(!columns.targets[1].label.includes('histogram of the draws'), 'img[alt] must never leak into presenter targets');
  assert.deepEqual(fragments.targets.map(t => t.visibleAt), [1, 2]);
  assert.deepEqual(facets.targets.map(t => t.label), ['Group A', 'Group B']);
  assert.equal(facets.targets[0].figureLabel, 'Draws by group');
  assert.ok(!JSON.stringify(inv.map(s => s.targets)).match(/rect|path/), 'no SVG primitive targets');
  assert.ok(!JSON.stringify(inv.map(s => [s.targets, s.prompts])).includes('SECRET NOTE'), 'notes never reach targets or prompts');
  assert.deepEqual(fragments.prompts, { 1: 'Q. What is E[X+Y]?' });
  assert.deepEqual(columns.prompts, {});
});

test('rehearse is chronologically blind: no notes, no later slide or frame in any output', async () => {
  const { tools } = setup();
  const { outputs } = await walkToFinish(tools);
  // outputs[k] presents the frame reached after k steps; until slide 5 is on screen nothing of it may appear.
  for (const [k, out] of outputs.entries()) {
    const shown = textOf(out);
    assert.ok(!shown.includes('SECRET NOTE'), `notes leaked at output ${k}`);
    assert.ok(!shown.includes('<aside'), `notes markup leaked at output ${k}`);
    assert.ok(!shown.includes('deck.qmd:'), `source line leaked at output ${k}`);
    if (k < 5) assert.ok(!/FUTURE/.test(shown), `future slide leaked at output ${k}: ${shown}`);
    if (k === 2) assert.ok(!shown.includes('By linearity'), 'the next fragment leaked on frame 1');
    if (k === 2) assert.ok(!shown.includes('s3-frag-1'), 'a not-yet-revealed target was listed');
  }
  assert.equal(outputs[0].content.filter(b => b.type === 'image').length, 1);
});

test('slide-exit gate: an unaccounted target refuses by name; point, dismiss with why, or flag lets the slide go', async () => {
  const { tools } = setup();
  const start = await tools.rehearse({ action: 'start', project: 'deck-project' });
  const rehearsalId = idOf(start);
  const step = args => tools.rehearse({ action: 'step', rehearsalId, ...args });
  await step({ say: 'Welcome.' });
  // Counterfactual: leaving slide 2 with nothing accounted for.
  const refused = await step({ say: 'Ten draws.' });
  assert.equal(refused.isError, true);
  assert.match(textOf(refused), /s2-col-1/);
  assert.match(textOf(refused), /s2-fig-1/);
  assert.match(textOf(refused), /Nothing was recorded/);
  // Still on slide 2.
  assert.match(textOf(await tools.rehearse({ action: 'status', rehearsalId })), /Slide 2\/5 · Frame 1\/1/);
  // Pointing at one target alone still names the other.
  const partial = await step({ say: 'Ten draws.', point: ['s2-col-1'] });
  assert.equal(partial.isError, true);
  assert.doesNotMatch(textOf(partial).split('\n').filter(l => l.startsWith('- ')).join('\n'), /s2-col-1/);
  assert.match(textOf(partial), /s2-fig-1/);
  // A dismissal needs a reason.
  const noWhy = await step({ say: 'Ten draws.', point: ['s2-col-1'], dismiss: [{ targets: ['s2-fig-1'], why: ' ' }] });
  assert.equal(noWhy.isError, true);
  assert.match(textOf(noWhy), /why/);
  // Unknown or not-yet-shown ids are refused, listing only what is on screen.
  const unknown = await step({ say: 'Ten draws.', point: ['s3-frag-1'] });
  assert.equal(unknown.isError, true);
  assert.match(textOf(unknown), /Targets on screen now: s2-col-1, s2-fig-1/);
  // Point + flag accounts for everything: the slide is left.
  const ok = await step({ say: 'Ten draws.', point: ['s2-col-1'], flag: [{ target: 's2-fig-1', issue: 'no axis label' }] });
  assert.ok(!ok.isError, textOf(ok));
  assert.match(textOf(ok), /Slide 3\/5 · Frame 1\/2/);
  // A target pointed at on frame 1 stays accounted for when frame 2 leaves the slide.
  await step({ say: 'E of X.', point: ['s3-math-1'] });
  const frag = await step({ say: 'Linearity.', point: ['s3-frag-1'] });
  assert.match(textOf(frag), /Slide 4\/5/);
  // Grouped dismissal with a reason lets the facet slide go.
  const facets = await step({ say: 'Two groups.', dismiss: [{ targets: ['s4-fig-1-panel-1', 's4-fig-1-panel-2'], why: 'both panels read the same way' }] });
  assert.match(textOf(facets), /Slide 5\/5/);
});

test('finish files a folded document: flagged slides open, clean slides folded, revision-checked and declared', async () => {
  const { tools, server } = setup();
  const { rehearsalId, outputs } = await walkToFinish(tools);
  const final = textOf(outputs.at(-1));
  assert.match(final, /finished: 5 of 5 slides, 6 beats, 1 ⚠ flags/);
  assert.match(final, new RegExp(`https://tlda.example/docs/deck-project/rehearsals/${rehearsalId}.html`));
  const markdown = server.files.get(`rehearsals/${rehearsalId}.md`);
  assert.ok(markdown, 'document submitted through source-room/files');
  const sections = markdown.split('<details').slice(1);
  assert.equal(sections.length, 5);
  assert.match(sections[1], /^ open>/, 'flagged slide 2 is unfolded');
  for (const i of [0, 2, 3, 4]) assert.match(sections[i], /^>/, `clean slide ${i + 1} is folded`);
  assert.match(markdown, /## Open attention index\n\n- \[Slide 2: Columns and figure\]\(\/docs\/deck-project\/deck.html#\/columns\) — ⚠ 1/);
  assert.match(markdown, /`s2-fig-1` figure “figure” — ⚠ flagged \(frame 1\): histogram has no axis label/);
  assert.match(markdown, /dismissed \(frame 1\): the two panels read the same way/);
  assert.ok(!markdown.includes('SECRET NOTE'));
  const submit = server.calls.find(c => c.url.endsWith('/source-room/files'));
  assert.equal(submit.body.expectedRevision, null, 'first write pins an absent head');
  const parts = server.calls.find(c => c.url.endsWith('/parts'));
  assert.deepEqual(parts.body, { sourcePath: `rehearsals/${rehearsalId}.md`, title: `Rehearsal: Deck Title (${rehearsalId})` });
  // finish is idempotent and does not resubmit unchanged bytes or redeclare.
  const before = server.calls.length;
  const again = await tools.rehearse({ action: 'finish', rehearsalId });
  assert.ok(!again.isError, textOf(again));
  assert.equal(server.calls.filter((c, i) => i >= before && c.method === 'POST').length, 0);
});

test('finish refuses while slides remain, unless abort', async () => {
  const { tools } = setup();
  const rehearsalId = idOf(await tools.rehearse({ action: 'start', project: 'deck-project' }));
  const refused = await tools.rehearse({ action: 'finish', rehearsalId });
  assert.equal(refused.isError, true);
  assert.match(textOf(refused), /slides 1, 2, 3, 4, 5 are not walked yet/);
  const aborted = await tools.rehearse({ action: 'finish', rehearsalId, abort: true });
  assert.ok(!aborted.isError, textOf(aborted));
  assert.match(textOf(aborted), /stopped before the end/);
});

test('attend plays beats blind, gates question prompts, and merges every attendee onto its beat', async () => {
  const { tools, server, as } = setup({ raceOnce: false });
  const { rehearsalId } = await walkToFinish(tools);
  const headAfterRehearsal = server.head();

  as({ id: 'fleet:student-a', name: 'student-a' });
  const start = await tools.attend({ action: 'start', rehearsalId });
  const attendanceId = textOf(start).match(/Attendance (\S+) started/)[1];
  assert.match(textOf(start), /Beat 1\/6 · Slide 1/);
  assert.match(textOf(start), /Presenter \(presenter\) says: Welcome; today is about expectations\./);
  assert.ok(!textOf(start).includes('ten draws'), 'a later beat leaked into beat 1');
  assert.equal(start.content.filter(b => b.type === 'image').length, 1);
  const step = args => tools.attend({ action: 'step', attendanceId, ...args });
  const beat2 = await step({ pass: true });
  assert.match(textOf(beat2), /Beat 2\/6/);
  assert.ok(!textOf(beat2).includes('linearity'), 'a later beat leaked into beat 2');
  assert.ok(!textOf(beat2).includes('SECRET NOTE'));
  const beat3 = await step({ question: 'What is on the histogram axis?' });
  assert.match(textOf(beat3), /QUESTION PROMPT: “Q\. What is E\[X\+Y\]\?”/);
  // Counterfactual: pass is not an answer at a prompt; nothing advances.
  const refused = await step({ pass: true });
  assert.equal(refused.isError, true);
  assert.match(textOf(refused), /question prompt/);
  assert.match(textOf(await tools.attend({ action: 'status', attendanceId })), /beat 3 of 6/);
  const beat4 = await step({ answer: 'E[X] + E[Y], by linearity of expectation.' });
  assert.match(textOf(beat4), /Beat 4\/6/);
  // Ordinary beats take pass or nothing at all.
  await step({ pass: true });
  await step({});
  const done = await step({ pass: true });
  assert.ok(!done.isError, textOf(done));
  assert.match(textOf(done), /1 prompt answers, 1 questions/);
  let markdown = server.files.get(`rehearsals/${rehearsalId}.md`);
  assert.match(markdown, /\[Attendee student-a\] ✋ Question: What is on the histogram axis\?/);
  assert.match(markdown, /\[Attendee student-a\] Prompt answer: E\[X\] \+ E\[Y\], by linearity of expectation\./);
  const updates = server.calls.filter(c => c.url.endsWith('/source-room/files'));
  assert.equal(updates.at(-1).body.expectedRevision, headAfterRehearsal, 'the update pins the head the rehearsal left');

  // A second attendee merges onto the same beats; the earlier one stays.
  as({ id: 'fleet:student-b', name: 'student-b' });
  const b = textOf(await tools.attend({ action: 'start', rehearsalId })).match(/Attendance (\S+) started/)[1];
  const stepB = args => tools.attend({ action: 'step', attendanceId: b, ...args });
  await stepB({ pass: true });
  await stepB({ flag: 'the histogram has no units' });
  await stepB({ answer: 'Add the two expectations.' });
  await stepB({ pass: true });
  await stepB({ pass: true });
  await stepB({ pass: true });
  markdown = server.files.get(`rehearsals/${rehearsalId}.md`);
  assert.match(markdown, /Attendees: student-a, student-b/);
  const slide2 = markdown.split('<details').slice(1).find(s => s.includes('Slide 2:'));
  assert.match(slide2, /\[Attendee student-a\] ✋ Question/);
  assert.match(slide2, /\[Attendee student-b\] ⚠ Flag: the histogram has no units/);
  const slide3 = markdown.split('<details').slice(1).find(s => s.includes('Slide 3:'));
  assert.match(slide3, /^>/, 'a slide with only prompt answers stays folded');
  assert.match(slide3, /student-a\] Prompt answer[\s\S]*student-b\] Prompt answer/);
  // finish is idempotent.
  const again = await tools.attend({ action: 'finish', attendanceId: b });
  assert.ok(!again.isError, textOf(again));
});

test('a stale base on update is retried against the new head', async () => {
  const { tools, server } = setup({ raceOnce: true });
  const { outputs } = await walkToFinish(tools);
  assert.ok(!outputs.at(-1).isError, textOf(outputs.at(-1)));
  const submits = server.calls.filter(c => c.url.endsWith('/source-room/files'));
  assert.equal(submits.length, 2);
  assert.notEqual(submits[0].body.expectedRevision, submits[1].body.expectedRevision);
});

test('an edit made to the filed document by someone else is never overwritten', async () => {
  const { tools, server, as } = setup();
  const { rehearsalId } = await walkToFinish(tools);
  const file = `rehearsals/${rehearsalId}.md`;
  server.files.set(file, `${server.files.get(file)}\nA reviewer's note.\n`);
  as({ id: 'fleet:student', name: 'student' });
  const attendanceId = textOf(await tools.attend({ action: 'start', rehearsalId })).match(/Attendance (\S+) started/)[1];
  let last;
  for (const args of [{ pass: true }, { pass: true }, { answer: 'linearity' }, { pass: true }, { pass: true }, { pass: true }]) {
    last = await tools.attend({ action: 'step', attendanceId, ...args });
  }
  assert.equal(last.isError, true);
  assert.match(textOf(last), /changed since this tool last wrote it/);
  assert.match(server.files.get(file), /A reviewer's note\./);
});

test('an update that races a manual edit to the filed document re-reads and refuses on the retry', async () => {
  let armed = false;
  let fileName = null;
  const { tools, server, as } = setup({
    raceOnce: true,
    beforeRace: tree => (armed ? [[fileName, `${tree.get(fileName)}\nA reviewer's note.\n`]] : []),
  });
  // The rehearsal's own filing takes the first (harmless) race.
  const { rehearsalId } = await walkToFinish(tools);
  fileName = `rehearsals/${rehearsalId}.md`;
  assert.ok(server.files.get(fileName));
  // Re-arm: the attendance merge is answered 409 by a person's edit at the new head.
  armed = true;
  server.rearm();
  as({ id: 'fleet:student', name: 'student' });
  const attendanceId = textOf(await tools.attend({ action: 'start', rehearsalId })).match(/Attendance (\S+) started/)[1];
  let last;
  for (const args of [{ pass: true }, { pass: true }, { answer: 'linearity' }, { pass: true }, { pass: true }, { pass: true }]) {
    last = await tools.attend({ action: 'step', attendanceId, ...args });
  }
  assert.equal(last.isError, true, textOf(last));
  assert.match(textOf(last), /changed since this tool last wrote it/);
  assert.match(server.files.get(fileName), /A reviewer's note\./);
  const raws = server.calls.filter(c => c.raw && c.url.includes('?revision='));
  assert.ok(raws.length >= 2, 'the file is read at each attempt\'s head');
});

test('a file whose text parses as JSON is still checked before it is overwritten', async () => {
  const { tools, server } = setup();
  const start = await tools.rehearse({ action: 'start', project: 'deck-project', range: '1' });
  const rehearsalId = idOf(start);
  server.files.set(`rehearsals/${rehearsalId}.md`, '{}');
  const done = await tools.rehearse({ action: 'step', rehearsalId, say: 'Welcome.' });
  assert.equal(done.isError, true, textOf(done));
  assert.match(textOf(done), /not written by this rehearsal/);
  assert.equal(server.files.get(`rehearsals/${rehearsalId}.md`), '{}');
});

test('a presenter step recorded while an attendance is being filed survives', async () => {
  let release = null;
  let gate = null;
  const { tools, server, configDir, as } = setup({ partsGate: () => gate });
  // A rehearsal still in progress: two slides walked, filed by nobody yet.
  const rehearsalId = idOf(await tools.rehearse({ action: 'start', project: 'deck-project' }));
  await tools.rehearse({ action: 'step', rehearsalId, say: 'Welcome; today is about expectations.' });
  await tools.rehearse({ action: 'step', rehearsalId, say: 'On the left, ten draws of X.', point: ['s2-col-1'], flag: [{ target: 's2-fig-1', issue: 'no axis label' }] });
  const onDisk = () => JSON.parse(readFileSync(path.join(configDir, 'deck-rehearsals', 'unit', `${rehearsalId}.json`), 'utf8'));
  assert.equal(onDisk().beats.length, 2);

  as({ id: 'fleet:student', name: 'student' });
  const attendanceId = textOf(await tools.attend({ action: 'start', rehearsalId })).match(/Attendance (\S+) started/)[1];
  gate = new Promise(resolve => { release = resolve; });
  const finishing = tools.attend({ action: 'finish', attendanceId, abort: true });
  // Wait until filing is parked on the declaration.
  while (!server.calls.some(c => c.url.endsWith('/parts'))) await new Promise(r => setImmediate(r));
  as({ id: 'fleet:presenter', name: 'presenter' });
  const stepped = await tools.rehearse({ action: 'step', rehearsalId, say: 'What is E of X plus Y? Here is E of X.', point: ['s3-math-1'] });
  assert.ok(!stepped.isError, textOf(stepped));
  assert.equal(onDisk().beats.length, 3);
  release();
  const finished = await finishing;
  assert.ok(!finished.isError, textOf(finished));
  const after = onDisk();
  assert.equal(after.beats.length, 3, 'the beat recorded during filing was kept');
  assert.equal(after.document?.projectFile, `rehearsals/${rehearsalId}.md`, 'the filing record was written');
});

test('ids that are not tool-issued are refused before any file is touched', async () => {
  const { tools } = setup();
  for (const rehearsalId of ['../../x', '../x', 'a/b', '']) {
    const res = await tools.rehearse({ action: 'step', rehearsalId, say: 'x' });
    assert.equal(res.isError, true, rehearsalId);
    assert.match(textOf(res), /rehearsalId must be the id rehearse start returned/);
  }
  for (const attendanceId of ['../x', '../../x', 'a/b']) {
    const res = await tools.attend({ action: 'step', attendanceId, pass: true });
    assert.equal(res.isError, true, attendanceId);
    assert.match(textOf(res), /attendanceId must be the id attend start returned/);
  }
});

test('a queued submission is awaited until the accepted head holds the document, then declared on the first call', async () => {
  const { tools, server, as } = setup({ queued: { polls: 2 } });
  const { rehearsalId, outputs } = await walkToFinish(tools);
  const finished = outputs.at(-1);
  assert.ok(!finished.isError, textOf(finished));
  const result = JSON.parse(textOf(finished).slice(textOf(finished).lastIndexOf('\n\n{') + 2));
  assert.equal(result.declareError, null, 'declared on the first call');
  assert.equal(result.revision, server.head(), 'the revision is the accepted head that holds the document');
  const file = `rehearsals/${rehearsalId}.md`;
  assert.match(server.files.get(file), /# Rehearsal: Deck Title/);
  const parts = server.calls.filter(c => c.url.endsWith('/parts'));
  assert.equal(parts.length, 1);

  // Re-filing on attend: the head first advances on an unrelated commit that
  // still carries the previous text, then the queued write lands.
  as({ id: 'fleet:student', name: 'student' });
  const before = server.files.get(file);
  server.queueNext({ polls: 3, unrelatedFirst: true });
  const attendanceId = textOf(await tools.attend({ action: 'start', rehearsalId })).match(/Attendance (\S+) started/)[1];
  let last;
  for (const args of [{ pass: true }, { pass: true }, { answer: 'linearity' }, { pass: true }, { pass: true }, { pass: true }]) {
    last = await tools.attend({ action: 'step', attendanceId, ...args });
  }
  assert.ok(!last.isError, textOf(last));
  assert.notEqual(server.files.get(file), before);
  assert.match(server.files.get(file), /\[Attendee student\] Prompt answer: linearity/);
});

test('a queued write overtaken by someone else\'s edit to the document is reported, not overwritten', async () => {
  const { tools, server } = setup({ queued: { polls: 3 } });
  const rehearsalId = idOf(await tools.rehearse({ action: 'start', project: 'deck-project', range: '1' }));
  server.onQueued(file => server.files.set(file, 'A reviewer wrote this first.\n'));
  const done = await tools.rehearse({ action: 'step', rehearsalId, say: 'Welcome.' });
  assert.equal(done.isError, true, textOf(done));
  assert.match(textOf(done), /changed by someone else while this tool's write was queued/);
});

test('a queued write that never lands times out with what was observed', async () => {
  const { tools } = setup({ queued: { polls: 1e9 } }, { acceptTimeoutMs: 60 });
  const rehearsalId = idOf(await tools.rehearse({ action: 'start', project: 'deck-project', range: '1' }));
  const done = await tools.rehearse({ action: 'step', rehearsalId, say: 'Welcome.' });
  assert.equal(done.isError, true, textOf(done));
  assert.match(textOf(done), /rehearsals\/\S+\.md was submitted to deck-project but had not reached the accepted source after \d+ ms \(last accepted revision/);
});

test('a 503 on source-room/files fails finish without calling /parts or recording unwritten contentSha, and retries cleanly after recovery', async () => {
  const err503 = Object.assign(new Error('HTTP 503: daemon offline'), { status: 503 });
  const { tools, server, configDir } = setup({ submitError: err503 });
  const rehearsalId = idOf(await tools.rehearse({ action: 'start', project: 'deck-project', range: '1' }));
  const failed = await tools.rehearse({ action: 'step', rehearsalId, say: 'Welcome.' });
  assert.equal(failed.isError, true, textOf(failed));
  assert.match(textOf(failed), /submitting rehearsals\/\S+\.md to deck-project failed: HTTP 503: daemon offline/);
  assert.equal(server.calls.filter(c => c.url.endsWith('/parts')).length, 0, 'must not call /parts when submission failed');
  const saved = JSON.parse(readFileSync(path.join(configDir, 'deck-rehearsals', 'unit', `${rehearsalId}.json`), 'utf8'));
  assert.equal(saved.document, undefined, 'unwritten contentSha must not be recorded on failure');

  // After the 503 clears, retrying finish succeeds cleanly without a false clobber refusal.
  server.setSubmitError(null);
  const retried = await tools.rehearse({ action: 'finish', rehearsalId });
  assert.ok(!retried.isError, textOf(retried));
  assert.match(server.files.get(`rehearsals/${rehearsalId}.md`), /# Rehearsal: Deck Title/);
  assert.equal(server.calls.filter(c => c.url.endsWith('/parts')).length, 1);
});

test('three consecutive 409 conflicts on source-room/files fail finish and do not call /parts', async () => {
  const { tools, server } = setup({ raceCount: 3 });
  const rehearsalId = idOf(await tools.rehearse({ action: 'start', project: 'deck-project', range: '1' }));
  const failed = await tools.rehearse({ action: 'step', rehearsalId, say: 'Welcome.' });
  assert.equal(failed.isError, true, textOf(failed));
  assert.match(textOf(failed), /submitting rehearsals\/\S+\.md to deck-project failed: stale base/);
  assert.equal(server.calls.filter(c => c.url.endsWith('/source-room/files')).length, 3);
  assert.equal(server.calls.filter(c => c.url.endsWith('/parts')).length, 0, 'must not call /parts after exhausting 409 retries');
});

test('fileToProject false writes the document on this box and leaves the project alone', async () => {
  const { tools, server, configDir } = setup();
  const rehearsalId = idOf(await tools.rehearse({ action: 'start', project: 'deck-project', fileToProject: false, range: '1' }));
  const done = await tools.rehearse({ action: 'step', rehearsalId, say: 'Welcome.' });
  assert.ok(!done.isError, textOf(done));
  const local = path.join(configDir, 'deck-rehearsals', 'unit', `${rehearsalId}.md`);
  assert.match(readFileSync(local, 'utf8'), /# Rehearsal: Deck Title/);
  assert.equal(server.calls.filter(c => c.method === 'POST').length, 0);
});

test('render: a slide with only clean beats folds; a presenter flag opens it', () => {
  const base = {
    rehearsalId: 'r1', project: 'p', deckFile: 'd.html', deckTitle: 'D', sourceRevision: 'x', buildId: 'b', presenter: 'me', createdAt: 't',
    slides: [{ slideIndex: 1, id: 'one', title: 'One', totalFrames: 1, targets: [] }],
    accounting: {},
  };
  const clean = renderRehearsalMarkdown({ ...base, beats: [{ slideIndex: 1, frame: 1, say: 'hi', point: [], dismiss: [], flag: [] }] });
  assert.match(clean, /<details>\n<summary><strong>Slide 1: One<\/strong><\/summary>/);
  const flagged = renderRehearsalMarkdown({ ...base, beats: [{ slideIndex: 1, frame: 1, say: 'hi', point: [], dismiss: [], flag: ['broken'] }] });
  assert.match(flagged, /<details open>\n<summary><strong>Slide 1: One<\/strong> · ⚠ 1<\/summary>/);
});

test('in-flight presentCurrent capture does not rewind newer beats or clobber document.contentSha', async () => {
  let releaseSlide2;
  let armGate = false;
  let slide2Entered = false;
  const slide2Gate = new Promise(r => { releaseSlide2 = r; });
  const { tools, server, configDir, as } = setup({
    readGate: async args => {
      if (armGate && args.range === '2' && !slide2Entered) {
        slide2Entered = true;
        await slide2Gate;
      }
    },
  });
  const onDisk = id => JSON.parse(readFileSync(path.join(configDir, 'deck-rehearsals', 'unit', `${id}.json`), 'utf8'));

  const rehearsalId = idOf(await tools.rehearse({ action: 'start', project: 'deck-project', range: '1-2' }));
  // Let rehearseStart's fire-and-forget prewarm(r, 1) complete before arming the gate on presentCurrent's captureFrame.
  await new Promise(r => setImmediate(r));
  armGate = true;
  // Beat 1 on slide 1 saves beat 1, advances cursor to slide 2, and enters presentCurrent(r) -> captureFrame for slide 2.
  const firstStepPromise = tools.rehearse({ action: 'step', rehearsalId, say: 'Welcome; today is about expectations.' });
  while (!slide2Entered) await new Promise(r => setImmediate(r));

  // While presentCurrent for slide 2 is still parked on runDeckRead:
  // 1) An attendee aborts and files rehearsals/<rehearsalId>.md, setting document.contentSha on disk.
  as({ id: 'fleet:student-1', name: 'student-1' });
  const att1 = textOf(await tools.attend({ action: 'start', rehearsalId })).match(/Attendance (\S+) started/)[1];
  const abortRes = await tools.attend({ action: 'finish', attendanceId: att1, abort: true });
  assert.ok(!abortRes.isError, textOf(abortRes));
  const filedDoc = onDisk(rehearsalId).document;
  assert.ok(filedDoc?.contentSha, 'attend finish recorded document.contentSha on disk');

  // 2) Presenter records beat 2 on slide 2 (finishing the 2-slide rehearsal and re-filing the document).
  as({ id: 'fleet:presenter', name: 'presenter' });
  const secondStep = await tools.rehearse({
    action: 'step', rehearsalId,
    say: 'On the left, ten draws of X.',
    point: ['s2-col-1'],
    flag: [{ target: 's2-fig-1', issue: 'no axis label' }],
  });
  assert.ok(!secondStep.isError, textOf(secondStep));
  assert.equal(onDisk(rehearsalId).beats.length, 2);
  assert.ok(onDisk(rehearsalId).finishedAt);
  const shaAfterSecondStep = onDisk(rehearsalId).document?.contentSha;
  assert.ok(shaAfterSecondStep, 'document.contentSha updated after beat 2 finish');
  assert.notEqual(shaAfterSecondStep, filedDoc.contentSha);

  // Now release the late slide-2 capture from the first rehearse step.
  releaseSlide2();
  const firstStep = await firstStepPromise;
  assert.ok(!firstStep.isError, textOf(firstStep));

  // On-disk state must NOT have been rewound to beat 1 or had document clobbered.
  const afterLatePresent = onDisk(rehearsalId);
  assert.equal(afterLatePresent.beats.length, 2, 'late presentCurrent must not rewind beats.length to 1');
  assert.ok(afterLatePresent.finishedAt, 'late presentCurrent must not clear finishedAt');
  assert.equal(afterLatePresent.document?.contentSha, shaAfterSecondStep, 'late presentCurrent must not clobber document.contentSha');

  // A subsequent rehearse finish and a second attendee finishing must succeed without clobber refusal.
  const explicitFinish = await tools.rehearse({ action: 'finish', rehearsalId });
  assert.ok(!explicitFinish.isError, textOf(explicitFinish));

  as({ id: 'fleet:student-2', name: 'student-2' });
  const att2 = textOf(await tools.attend({ action: 'start', rehearsalId })).match(/Attendance (\S+) started/)[1];
  await tools.attend({ action: 'step', attendanceId: att2, pass: true });
  const att2Done = await tools.attend({ action: 'step', attendanceId: att2, question: 'Why ten draws?' });
  assert.ok(!att2Done.isError, textOf(att2Done));
  const finalMd = server.files.get(`rehearsals/${rehearsalId}.md`);
  assert.match(finalMd, /On the left, ten draws of X\./);
  assert.match(finalMd, /\[Attendee student-2\] ✋ Question: Why ten draws\?/);
});

test('attend step when caught up on a live rehearsal does not early-finish the attendance', async () => {
  const { tools, server, configDir, as } = setup();
  const rehearsalId = idOf(await tools.rehearse({ action: 'start', project: 'deck-project', range: '1-2' }));
  // Presenter records beat 1 on slide 1; rehearsal is still live (!r.finishedAt).
  const b1 = await tools.rehearse({ action: 'step', rehearsalId, say: 'Welcome; today is about expectations.' });
  assert.ok(!b1.isError, textOf(b1));

  as({ id: 'fleet:student', name: 'student' });
  const attendanceId = textOf(await tools.attend({ action: 'start', rehearsalId })).match(/Attendance (\S+) started/)[1];
  const attPath = path.join(configDir, 'deck-rehearsals', 'unit', 'attendance', `${attendanceId}.json`);
  const attOnDisk = () => JSON.parse(readFileSync(attPath, 'utf8'));

  // First attend step records reaction to beat 1 and reports caught-up on live rehearsal.
  const s1 = await tools.attend({ action: 'step', attendanceId, pass: true });
  assert.ok(!s1.isError, textOf(s1));
  assert.match(textOf(s1), /you have watched every beat recorded so far \(1\); the rehearsal is still in progress/);
  assert.equal(attOnDisk().finishedAt, undefined);

  // Calling attend step again while still caught up on the live rehearsal must NOT finish the attendance!
  const s1Again = await tools.attend({ action: 'step', attendanceId, pass: true });
  assert.ok(!s1Again.isError, textOf(s1Again));
  assert.match(textOf(s1Again), /you have watched every beat recorded so far \(1\); the rehearsal is still in progress/);
  assert.equal(attOnDisk().finishedAt, undefined, 'caught-up attend step on live rehearsal must leave finishedAt unset');
  assert.equal(attOnDisk().cursor, 1, 'cursor stays at 1 while waiting for beat 2');
  assert.equal(server.files.get(`rehearsals/${rehearsalId}.md`), undefined, 'must not file rehearsal document on caught-up poll');

  // Presenter records beat 2 (finishing the 2-slide rehearsal).
  as({ id: 'fleet:presenter', name: 'presenter' });
  const b2 = await tools.rehearse({
    action: 'step', rehearsalId,
    say: 'On the left, ten draws of X.',
    point: ['s2-col-1'],
    flag: [{ target: 's2-fig-1', issue: 'no axis label' }],
  });
  assert.ok(!b2.isError, textOf(b2));

  // Same attendanceId now sees Beat 2/2 and steps beat 2 to completion.
  as({ id: 'fleet:student', name: 'student' });
  const status = await tools.attend({ action: 'status', attendanceId });
  assert.ok(!status.isError, textOf(status));
  assert.match(textOf(status), /Beat 2\/2 · Slide 2 · Frame 1\/1/);

  const s2 = await tools.attend({ action: 'step', attendanceId, question: 'Why ten draws?' });
  assert.ok(!s2.isError, textOf(s2));
  assert.match(textOf(s2), /2 beats answered, 0 prompt answers, 1 questions/);
  assert.ok(attOnDisk().finishedAt, 'attendance finishes after final beat of finished rehearsal');
  assert.match(server.files.get(`rehearsals/${rehearsalId}.md`), /\[Attendee student\] ✋ Question: Why ten draws\?/);
});

test('rehearse and attend pass pinRevision: true, and attendStart prewarms from slide 0 with attendee agentId', async () => {
  const { tools, reader, as } = setup();
  const rehearsalId = idOf(await tools.rehearse({ action: 'start', project: 'deck-project' }));
  // Wait for rehearseStart's fire-and-forget prewarm(r, 1) to complete.
  await new Promise(r => setImmediate(r));

  assert.equal(reader.resolves.length, 1);
  assert.equal(reader.resolves[0].pinRevision, true, 'rehearseStart pins the rendered deck revision');
  assert.ok(reader.reads.every(call => call.pinRevision === true && call.agentId === 'fleet:presenter'),
    'presenter captures and prewarm pass pinRevision: true and presenter agentId');
  assert.ok(reader.reads.some(call => call.range === '2,3,4'), 'rehearseStart prewarmed slides 2..4');

  await tools.rehearse({ action: 'step', rehearsalId, say: 'Welcome; today is about expectations.' });
  await new Promise(r => setImmediate(r));

  const readsBeforeAttend = reader.reads.length;
  as({ id: 'fleet:student-1', name: 'student-1' });
  const startAttend = await tools.attend({ action: 'start', rehearsalId });
  assert.ok(!startAttend.isError, textOf(startAttend));
  await new Promise(r => setImmediate(r));

  const attendReads = reader.reads.slice(readsBeforeAttend);
  assert.ok(attendReads.some(call => call.range === '1' && call.agentId === 'fleet:student-1' && call.pinRevision === true),
    'beatView captures beat 1 with attendee agentId and pinRevision: true');
  assert.ok(attendReads.some(call => call.range === '1,2,3' && call.agentId === 'fleet:student-1' && call.pinRevision === true),
    'attendStart prewarms from pos 0 (slides 1,2,3) with attendee agentId and pinRevision: true');
  assert.ok(attendReads.some(call => call.range === '4,5' && call.agentId === 'fleet:student-1' && call.pinRevision === true),
    'attendStart prewarms remaining slides 4,5 with attendee agentId and pinRevision: true');
});

test('rehearse never leaks img[alt] or aria-label, emits per-frame .r-stack figure targets inside .cell-output-display, and returns previous+current images on frame > 1', async () => {
  const RSTACK_DECK = `<!doctype html><html><body><div class="reveal"><div class="slides">
    <section id="s-rstack" class="slide level2">
      <h2>Stacked Figures</h2>
      <div class="cell-output-display">
        <div class="r-stack">
          <div class="fragment fade-out" data-fragment-index="0"><img src="a.svg" alt="SECRET ALT FRAME 1" aria-label="SECRET ARIA 1"></div>
          <div class="fragment current-visible" data-fragment-index="0"><img src="b.svg" alt="SECRET ALT FRAME 2"></div>
          <div class="fragment fade-in" data-fragment-index="1"><figure><img src="c.svg" alt="SECRET ALT FRAME 3"><figcaption>Visible caption 3</figcaption></figure></div>
        </div>
      </div>
    </section>
  </div></div></body></html>`;
  const rstackSlides = parseRevealSlides(RSTACK_DECK).slides;
  const inv = deckInventory(RSTACK_DECK, rstackSlides);
  const targets = inv[0].targets;
  assert.equal(targets.length, 3, 'each .r-stack figure fragment inside .cell-output-display gets its own target');
  assert.deepEqual(targets.map(t => t.visibleAt), [1, 2, 3], 'fade-out is visible at frame 1; subsequent fragments at frames 2 and 3');
  assert.equal(targets[0].label, 'figure (frame 1)');
  assert.equal(targets[1].label, 'figure (frame 2)');
  assert.equal(targets[2].label, 'Visible caption 3');
  assert.ok(!JSON.stringify(targets).includes('SECRET ALT'), 'fig-alt never leaks into targets');
  assert.ok(!JSON.stringify(targets).includes('SECRET ARIA'), 'aria-label never leaks into targets');

  // Verify presentCurrent returns 1 image on frame 1 and both previous + current images on frame > 1.
  const { tools } = setup();
  const start = await tools.rehearse({ action: 'start', project: 'deck-project' });
  const rehearsalId = idOf(start);
  const step = args => tools.rehearse({ action: 'step', rehearsalId, ...args });
  await step({ say: 'Slide 1.' });
  await step({ say: 'Slide 2.', point: ['s2-col-1', 's2-fig-1'] });
  const slide3Frame1 = await tools.rehearse({ action: 'status', rehearsalId });
  assert.equal(slide3Frame1.content.filter(b => b.type === 'image').length, 1, 'frame 1 returns only the current image');
  const slide3Frame2 = await step({ say: 'Look at the sum.', point: ['s3-math-1'] });
  const frame2Images = slide3Frame2.content.filter(b => b.type === 'image');
  assert.equal(frame2Images.length, 2, 'frame > 1 returns both previous and current frame images');
  assert.equal(Buffer.from(frame2Images[0].data, 'base64').toString('utf8'), 'png 3:1', 'first image is Previous frame (Frame 1)');
  assert.equal(Buffer.from(frame2Images[1].data, 'base64').toString('utf8'), 'png 3:2', 'second image is Current frame (Frame 2)');
  const frame2Text = textOf(slide3Frame2);
  assert.match(frame2Text, /Previous frame \(Frame 1\)/);
  assert.match(frame2Text, /Current frame \(Frame 2\)/);
  assert.match(frame2Text, /do not invent spoken narrative transitions/);
  assert.match(frame2Text, /more than one uncoupled visual change/);
});
