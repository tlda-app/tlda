import assert from 'node:assert/strict';
import test from 'node:test';
import { createDocumentReader } from './document-reader.mjs';

const project = 'reader-selection-example';
const sourceFile = 'decks/presentation.qmd';
const pageFile = 'decks/presentation.html';
const metadataUrl = `/api/projects/${project}?include=page-info`;

function projectInfo({ documentRoots = [{ path: sourceFile, format: 'slides' }], pageInfo = [
  { file: pageFile, variant: 'slides', source: { file: sourceFile } },
] } = {}) {
  return { pages: pageInfo.length, documentRoots, pageInfo };
}

function readerFor(info) {
  const requests = [];
  const reader = createDocumentReader({
    serverFetch: async url => {
      requests.push(url);
      if (url === metadataUrl) return info;
      throw new Error('stopped before requesting or capturing page contents');
    },
  });
  return { reader, requests };
}

for (const [description, selector, documentRoots] of [
  ['file with an exact declared source path', { file: sourceFile }, [{ path: sourceFile }]],
  ['deckFile with an exact declared source path', { deckFile: sourceFile }, [sourceFile]],
  ['file with a unique bare source name', { file: 'presentation.qmd' }, [{ path: sourceFile }]],
  ['deckFile with a unique bare source name', { deckFile: 'presentation.qmd' }, [{ path: sourceFile }]],
]) {
  test(`view resolves ${description} to its built page`, async () => {
    const { reader, requests } = readerFor(projectInfo({ documentRoots }));
    const result = await reader.runView({ project, range: '1', ...selector });

    assert.equal(requests[0], metadataUrl);
    assert.deepEqual(requests.slice(1), [`/docs/${project}/${pageFile}`]);
    assert.match(result.content[0].text, new RegExp(`cannot fetch built deck "${pageFile}"`));
    assert.doesNotMatch(result.content[0].text, /no eligible deck file/);
  });
}

for (const selector of [{ file: pageFile }, { deckFile: pageFile }]) {
  test(`view keeps explicit built-page selection via ${Object.keys(selector)[0]}`, async () => {
    const { reader, requests } = readerFor(projectInfo());
    const result = await reader.runView({ project, range: '1', ...selector });

    assert.equal(requests[0], metadataUrl);
    assert.deepEqual(requests.slice(1), [`/docs/${project}/${pageFile}`]);
    assert.match(result.content[0].text, new RegExp(`cannot fetch built deck "${pageFile}"`));
  });
}

test('view refuses a bare name shared by multiple declared roots', async () => {
  const roots = ['decks/first/slides.qmd', 'decks/second/slides.qmd'];
  const pages = roots.map((source, index) => ({
    file: `decks/page-${index + 1}.html`,
    variant: 'slides',
    source: { file: source },
  }));
  const { reader, requests } = readerFor(projectInfo({ documentRoots: roots.map(path => ({ path })), pageInfo: pages }));
  const result = await reader.runView({ project, range: '1', file: 'slides.qmd' });

  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /source basename "slides\.qmd" is ambiguous/);
  for (const value of [...roots, ...pages.map(page => page.file)]) assert.ok(result.content[0].text.includes(value));
  assert.deepEqual(requests, [metadataUrl]);
});

test('a nonmatching source selection reports eligible pages and their source roots', async () => {
  const { reader, requests } = readerFor(projectInfo());
  const result = await reader.runView({ project, range: '1', file: 'decks/missing.qmd' });

  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /has no eligible deck file/);
  assert.match(result.content[0].text, /eligible pages and source roots/);
  assert.ok(result.content[0].text.includes(pageFile));
  assert.ok(result.content[0].text.includes(sourceFile));
  assert.deepEqual(requests, [metadataUrl]);
});

for (const [description, error, expected] of [
  ['a metadata timeout', new Error('Request timed out at https://tlda.example.test: GET /api/projects/reader-selection-example?include=page-info'), /cannot fetch project metadata/],
  ['an HTTP/2 transport failure', new Error('Server not reachable at https://tlda.example.test (ERR_HTTP2_STREAM_ERROR)'), /cannot fetch project metadata/],
  ['a project 404', Object.assign(new Error('Project not found'), { status: 404 }), /unknown project/],
]) {
  for (const entryPoint of ['view', 'overview', 'source']) test(`${entryPoint} reports ${description} accurately`, async () => {
    const requests = [];
    const reader = createDocumentReader({
      serverFetch: async url => {
        requests.push(url);
        throw error;
      },
    });
    let message;
    if (entryPoint === 'overview') {
      await assert.rejects(reader.resolveDeckForRead(project), failure => {
        message = failure.message;
        return true;
      });
    } else {
      const result = entryPoint === 'source'
        ? await reader.readSource({ project })
        : await reader.runView({ project, range: '1' });
      assert.equal(result.isError, true);
      message = result.content[0].text;
    }
    assert.deepEqual(requests, [entryPoint === 'source' ? `/api/projects/${project}` : metadataUrl]);
    assert.match(message, expected);
    assert.ok(message.includes(error.message));
    if (error.status !== 404) assert.doesNotMatch(message, /unknown project/);
  });
}

test('correlated deck metadata failures return the same request ID sent to the server', async t => {
  for (const [description, error, expected] of [
    ['timeout', new Error('Request timed out at https://tlda.example.test: GET metadata'), /cannot fetch project metadata/],
    ['server error', Object.assign(new Error('temporary server failure'), { status: 503 }), /cannot fetch project metadata/],
    ['not found', Object.assign(new Error('Project not found'), { status: 404 }), /unknown project/],
  ]) await t.test(description, async () => {
    let requestOptions
    const reader = createDocumentReader({
      correlateMetadataRequests: true,
      serverFetch: async (_url, options) => {
        requestOptions = options
        throw error
      },
    })

    const result = await reader.runView({ project, range: '1' })
    const requestId = requestOptions.headers['X-Tlda-Request-Id']

    assert.match(requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, expected)
    assert.ok(result.content[0].text.includes(`Request ID: ${requestId}.`))
    assert.ok(result.content[0].text.includes(error.message))
  })
})

test('successful metadata correlation is returned in result metadata, not view text', async () => {
  let requestOptions
  const reader = createDocumentReader({
    correlateMetadataRequests: true,
    serverFetch: async (url, options) => {
      if (url === metadataUrl) {
        requestOptions = options
        return projectInfo()
      }
      throw new Error('built deck unavailable')
    },
  })

  const result = await reader.runView({ project, range: '1' })
  const requestId = requestOptions.headers['X-Tlda-Request-Id']

  assert.match(requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
  assert.equal(result.provenance.metadataRequestId, requestId)
  assert.match(result.content[0].text, /cannot fetch built deck/)
  assert.doesNotMatch(result.content[0].text, /Metadata request ID/)
})

// 2026-11-11, app-qc-reviewer: the first view of evicted version 30de139 failed
// with "The operation was aborted due to timeout" while the server rebuilt it.
test('a deck at a version waits for the server to rebuild it, and says it was rebuilt', async () => {
  const { VERSION_DECK_WAIT_MS } = await import('./document-reader.mjs');
  const versionUrl = `/docs/${project}/history/shadow-30de139/quarto/${pageFile}`;
  const calls = [];
  const reader = createDocumentReader({
    serverFetch: async (url, options = {}) => {
      calls.push({ url, timeoutMs: options.timeoutMs });
      if (url === metadataUrl) return projectInfo();
      await new Promise(resolve => setTimeout(resolve, 5_200));
      return '<html><body><div class="reveal"><div class="slides"><section class="slide"><h1>Deck</h1></section></div></div></body></html>';
    },
  });
  const resolved = await reader.resolveDeckForRead(project, { version: '30de139' });
  assert.deepEqual(calls.map(c => c.url), [metadataUrl, versionUrl]);
  assert.equal(calls[1].timeoutMs, VERSION_DECK_WAIT_MS);
  assert.ok(resolved.rebuiltMs >= 5_000, `rebuiltMs ${resolved.rebuiltMs}`);
  const current = await createDocumentReader({
    serverFetch: async (url, options = {}) => {
      if (url === metadataUrl) return projectInfo();
      assert.equal(options.timeoutMs, undefined);
      return '<html><body><div class="reveal"><div class="slides"><section class="slide"><h1>Deck</h1></section></div></div></body></html>';
    },
  }).resolveDeckForRead(project);
  assert.equal(current.rebuiltMs, null);
});

test('an unavailable pinned deck waits through the active build and keeps its exact version', async () => {
  let time = 0;
  let attempts = 0;
  const calls = [];
  const pinned = `/docs/${project}/history/shadow-abcdef1/quarto/${pageFile}`;
  const reader = createDocumentReader({
    now: () => time, sleep: async ms => { time += ms; }, buildWaitMs: 3000,
    serverFetch: async url => {
      calls.push(url);
      if (url === metadataUrl) return projectInfo();
      if (url.endsWith('/build/status')) return { status: 'building' };
      assert.equal(url, pinned);
      if (++attempts < 3) throw new Error('Old version unavailable');
      return '<div class="reveal"><div class="slides"><section class="slide">Ready</section></div></div>';
    },
  });
  await reader.resolveDeckForRead(project, { version: 'abcdef1' });
  assert.equal(time, 2000);
  assert.equal(attempts, 3);
  assert.equal(calls.filter(url => url === pinned).length, 3);
});

test('view stops waiting when a build fails or its bounded wait expires', async () => {
  for (const status of ['failed', 'building']) {
    let time = 0;
    let attempts = 0;
    const reader = createDocumentReader({
      now: () => time, sleep: async ms => { time += ms; }, buildWaitMs: 2000,
      serverFetch: async url => {
        if (url === metadataUrl) return projectInfo();
        if (url.endsWith('/build/status')) return { status };
        attempts++;
        throw new Error('Old version unavailable');
      },
    });
    await assert.rejects(reader.resolveDeckForRead(project, { version: 'abcdef1' }), /Old version unavailable/);
    assert.equal(time, status === 'failed' ? 0 : 2000);
    assert.equal(attempts, status === 'failed' ? 1 : 3);
  }
});

// 2026-11-11, crisis-coordinator-astra: a viewer capture of conditioning-nov12
// failed at 10 s with "Request timed out" because the POST that waits for the
// viewer's browser was given the ordinary request limit.
test('a viewer capture waits on the server longer than the server waits on the browser', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const dir = mkdtempSync(join(tmpdir(), 'reader-viewer-capture-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let post = null;
  const reader = createDocumentReader({
    configDir: dir, projectRoot: fileURLToPath(new URL('../..', import.meta.url)), environment: 'fixture', serverUrl: 'http://fixture.invalid',
    serverFetch: async (url, options = {}) => {
      if (url === metadataUrl) return { ...projectInfo({ pageInfo: [{ file: pageFile, variant: 'slides', source: { file: sourceFile }, build: { sourceRevision: 'fixture-revision', buildId: 'fixture-build' } }] }), sourceRevision: 'fixture-revision' };
      if (url === `/docs/${project}/${pageFile}`) return '<html><body><div class="reveal"><div class="slides"><section class="slide"><h1>Deck</h1></section></div></div><script>/* tlda-fragment-state setCurrentScrollPage fixture */</script></body></html>';
      if (url === `/api/projects/${project}/viewer-deck-capture`) {
        post = { timeoutMs: options.timeoutMs, body: JSON.parse(options.body) };
        throw new Error('stopped at the viewer capture request');
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  await assert.rejects(reader.runView({ project, range: '1', human: 'skip' }), /stopped at the viewer capture request/);
  assert.ok(post.body.timeoutMs > 10_000, `server wait ${post.body.timeoutMs}`);
  assert.ok(post.timeoutMs > post.body.timeoutMs, `HTTP limit ${post.timeoutMs} ms against a server wait of ${post.body.timeoutMs} ms`);
});

test('viewer capture records walkVersion, counts rendered pictures in figureCount, and rejects stale implicit viewer walk versions', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { readWalkVersion } = await import('./deck-capture.mjs');
  const projectRoot = fileURLToPath(new URL('../..', import.meta.url));
  const currentWalk = readWalkVersion(projectRoot);
  const dir = mkdtempSync(join(tmpdir(), 'reader-viewer-walk-version-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const validPngBase64 = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64');
  let servedWalkVersion = currentWalk;
  const makeReader = () => createDocumentReader({
    configDir: dir,
    projectRoot,
    environment: 'fixture',
    serverUrl: 'http://fixture.invalid',
    serverFetch: async (url) => {
      if (url === metadataUrl) {
        return {
          ...projectInfo({
            pageInfo: [{
              file: pageFile,
              variant: 'slides',
              source: { file: sourceFile },
              build: { sourceRevision: 'fixture-revision', buildId: 'fixture-build' },
            }],
          }),
          sourceRevision: 'fixture-revision',
        };
      }
      if (url === `/docs/${project}/${pageFile}`) {
        return '<html><body><div class="reveal"><div class="slides"><section class="slide"><h1>Deck</h1></section></div></div><script>/* tlda-fragment-state setCurrentScrollPage fixture */</script></body></html>';
      }
      if (url === `/api/projects/${project}/viewer-deck-capture`) {
        return {
          ok: true,
          walkVersion: servedWalkVersion,
          walkSummary: { walkVersion: servedWalkVersion, slideCount: 1, frameCount: 1 },
          states: [{
            walkVersion: servedWalkVersion,
            slideIndex: 1,
            indexh: 0,
            indexv: 0,
            slideId: 'slide-1',
            frame: 1,
            totalFrames: 1,
            fragmentResetElapsedMs: 12,
            pngBase64: validPngBase64,
            slideBox: { x: 0, y: 0, w: 1290, h: 1000 },
            clip: { x: 0, y: 0, width: 645, height: 500 },
            ground: '#ffffff',
            sample: {
              blocks: [{ tag: 'p', id: null, text: '$$x = 1$$', lines: [], reflowLines: [] }],
              figureCount: 0,
              pictures: [{ tag: 'img', id: 'r-plot', kind: 'picture', pictureIndex: 1 }],
            },
          }],
        };
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });

  const okResult = await makeReader().runView({ project, range: '1', human: 'skip' });
  assert.equal(okResult.isError, undefined);
  assert.match(okResult.content[0].text, new RegExp(`walk ${currentWalk}`));
  assert.match(okResult.content[0].text, /1 figure PNG\(s\) embedded in the linear export for this state/);
  assert.match(okResult.content[0].text, /\$\$x = 1\$\$/);

  // Stale viewer tab with a different walk version on an explicit human call stamps the actual walkVersion
  // so it is never cached as currentWalk; on an implicit viewer call, runViewer rejects the stale walkVersion.
  const staleDir = mkdtempSync(join(tmpdir(), 'reader-viewer-stale-walk-test-'));
  t.after(() => rmSync(staleDir, { recursive: true, force: true }));
  servedWalkVersion = currentWalk - 1;
  const staleExplicitReader = createDocumentReader({
    configDir: staleDir,
    projectRoot,
    environment: 'fixture',
    serverUrl: 'http://fixture.invalid',
    serverFetch: async (url) => {
      if (url === metadataUrl) {
        return {
          ...projectInfo({
            pageInfo: [{
              file: pageFile,
              variant: 'slides',
              source: { file: sourceFile },
              build: { sourceRevision: 'fixture-revision-2', buildId: 'fixture-build-2' },
            }],
          }),
          sourceRevision: 'fixture-revision-2',
        };
      }
      if (url === `/docs/${project}/${pageFile}`) {
        return '<html><body><div class="reveal"><div class="slides"><section class="slide"><h1>Deck</h1></section></div></div><script>/* tlda-fragment-state setCurrentScrollPage fixture */</script></body></html>';
      }
      if (url === `/api/projects/${project}/viewer-deck-capture`) {
        return {
          ok: true,
          walkVersion: servedWalkVersion,
          walkSummary: { walkVersion: servedWalkVersion, slideCount: 1, frameCount: 1 },
          states: [{
            walkVersion: servedWalkVersion,
            slideIndex: 1,
            indexh: 0,
            indexv: 0,
            slideId: 'slide-1',
            frame: 1,
            totalFrames: 1,
            pngBase64: validPngBase64,
            slideBox: { x: 0, y: 0, w: 1290, h: 1000 },
            clip: { x: 0, y: 0, width: 645, height: 500 },
            ground: '#ffffff',
            sample: {
              blocks: [{ tag: 'p', id: null, text: 'Deck', lines: ['Deck'], reflowLines: [] }],
              figureCount: 0,
              pictures: [],
            },
          }],
        };
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  const staleExplicitResult = await staleExplicitReader.runView({ project, range: '1', human: 'skip' });
  assert.equal(staleExplicitResult.isError, undefined);
  assert.match(staleExplicitResult.content[0].text, new RegExp(`walk ${currentWalk - 1}`));
});

test('runDeckRead with pinRevision: true reuses cached capture when project sourceRevision advances past entry.build.sourceRevision', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { readWalkVersion } = await import('./deck-capture.mjs');
  const projectRoot = fileURLToPath(new URL('../..', import.meta.url));
  const currentWalk = readWalkVersion(projectRoot);
  const dir = mkdtempSync(join(tmpdir(), 'reader-pin-revision-cache-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const validPngBase64 = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64');
  let currentProjectSourceRevision = 'deck-rev-1';
  let viewerCaptureCalls = 0;

  const reader = createDocumentReader({
    configDir: dir,
    projectRoot,
    environment: 'fixture',
    serverUrl: 'http://fixture.invalid',
    serverFetch: async (url) => {
      if (url === metadataUrl) {
        return {
          ...projectInfo({
            pageInfo: [{
              file: pageFile,
              variant: 'slides',
              source: { file: sourceFile },
              build: { sourceRevision: 'deck-rev-1', buildId: 'deck-build-1' },
            }],
          }),
          sourceRevision: currentProjectSourceRevision,
        };
      }
      if (url === `/docs/${project}/${pageFile}`) {
        return '<html><body><div class="reveal"><div class="slides"><section class="slide"><h1>Deck</h1></section></div></div><script>/* tlda-fragment-state setCurrentScrollPage fixture */</script></body></html>';
      }
      if (url === `/api/projects/${project}/viewer-deck-capture`) {
        viewerCaptureCalls += 1;
        return {
          ok: true,
          walkVersion: currentWalk,
          walkSummary: { walkVersion: currentWalk, slideCount: 1, frameCount: 1 },
          states: [{
            walkVersion: currentWalk,
            slideIndex: 1,
            indexh: 0,
            indexv: 0,
            slideId: 'slide-1',
            frame: 1,
            totalFrames: 1,
            pngBase64: validPngBase64,
            slideBox: { x: 0, y: 0, w: 1290, h: 1000 },
            clip: { x: 0, y: 0, width: 645, height: 500 },
            ground: '#ffffff',
            sample: {
              blocks: [{ tag: 'p', id: null, text: 'Pinned deck frame', lines: ['Pinned deck frame'], reflowLines: [] }],
              figureCount: 0,
              pictures: [],
            },
          }],
        };
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });

  const first = await reader.runDeckRead(project, { range: '1', human: 'skip', pinRevision: true });
  assert.equal(first.isError, undefined);
  assert.equal(viewerCaptureCalls, 1);

  // Filing rehearsals/<id>.md advances the project's git HEAD (info.sourceRevision),
  // while the served deck's entry.build.sourceRevision stays at 'deck-rev-1'.
  currentProjectSourceRevision = 'rehearsal-doc-rev-2';

  const second = await reader.runDeckRead(project, { range: '1', human: 'skip', pinRevision: true });
  assert.equal(second.isError, undefined);
  assert.equal(viewerCaptureCalls, 1, 'pinRevision: true reuses the cached capture with zero cold recapture');

  // Counterfactual: without pinRevision: true, the advanced info.sourceRevision misses the cache.
  const unpinned = await reader.runDeckRead(project, { range: '1', human: 'skip' });
  assert.equal(unpinned.isError, undefined);
  assert.equal(viewerCaptureCalls, 2, 'without pinRevision: true, advancing info.sourceRevision misses the cache');
});
