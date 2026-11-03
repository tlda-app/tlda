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
  ['a project 404', Object.assign(new Error('Project not found'), { status: 404 }), /unknown project/],
]) {
  test(`view reports ${description} accurately`, async () => {
    const requests = [];
    const reader = createDocumentReader({
      serverFetch: async url => {
        requests.push(url);
        throw error;
      },
    });
    const result = await reader.runView({ project, range: '1' });

    assert.equal(result.isError, true);
    assert.deepEqual(requests, [metadataUrl]);
    assert.match(result.content[0].text, expected);
    assert.ok(result.content[0].text.includes(error.message));
    if (error.status !== 404) assert.doesNotMatch(result.content[0].text, /unknown project/);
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
