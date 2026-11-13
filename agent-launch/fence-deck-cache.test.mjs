import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { fenceSettings } from './fence.mjs'
import { buildSeatbeltProfile, pathPatternMatcher } from '../bin/fence-seatbelt.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const seatbelt = path.join(here, '..', 'bin', 'fence-seatbelt.mjs')
const policy = { workspace: '/opt/example/workspace', read_roots: [], write_roots: [], git: 'read' }

test('a scoped grant permits reader cache writes without granting the config directory', () => {
  const config = path.join(os.homedir(), '.config', 'tlda')
  const settings = fenceSettings(policy, { env: {} })
  const roots = settings.filesystem.allowWrite
  assert.ok(roots.includes(path.join(config, 'deck-capture-artifacts')))
  assert.ok(roots.includes(path.join(config, 'deck-capture-artifacts', '**')))
  assert.ok(roots.includes(path.join(config, 'document-view-artifacts')))
  assert.ok(roots.includes(path.join(config, 'document-view-artifacts', '**')))
  // rehearse/attend keep their state under the reader's config dir too.
  assert.ok(roots.includes(path.join(config, 'deck-rehearsals')))
  assert.ok(roots.includes(path.join(config, 'deck-rehearsals', '**')))
  assert.ok(!roots.includes(config))
  assert.ok(!roots.includes(path.join(config, '**')))
  for (const prefix of ['deck-capture', 'document-view']) {
    const pointer = path.join(config, `${prefix}.*.json`)
    assert.ok(roots.includes(pointer))
    const regex = new RegExp(pathPatternMatcher(pointer).match(/^\(regex #"(.*)"\)$/)[1])
    assert.ok(regex.test(path.join(config, `${prefix}.testing.json`)))
    assert.ok(!regex.test(path.join(config, 'tokens.json')))
    assert.ok(!regex.test(path.join(config, `${prefix}.testing.json.bak`)))
  }
  assert.ok(buildSeatbeltProfile(settings).includes('(deny file-write* (subpath "/"))'))
})

test('the cache follows the effective config override rather than the harness config', () => {
  for (const value of ['/opt/example/config', 'relative-config']) {
    const config = path.resolve(policy.workspace, value)
    const roots = fenceSettings(policy, { env: { TLDA_CONFIG_DIR: value, CODEX_HOME: '/opt/example/codex' } }).filesystem.allowWrite
    assert.ok(roots.includes(path.join(config, 'deck-capture-artifacts')))
    assert.ok(roots.includes(path.join(config, 'deck-capture-artifacts', '**')))
    assert.ok(roots.includes(path.join(config, 'document-view-artifacts')))
    assert.ok(roots.includes(path.join(config, 'document-view-artifacts', '**')))
    assert.ok(roots.includes(path.join(config, 'deck-rehearsals')))
    assert.ok(roots.includes(path.join(config, 'deck-rehearsals', '**')))
    assert.ok(roots.includes(path.join(config, 'deck-capture.*.json')))
    assert.ok(roots.includes(path.join(config, 'document-view.*.json')))
    assert.ok(!roots.includes(path.join(os.homedir(), '.config', 'tlda', 'deck-capture-artifacts')))
    assert.ok(!roots.includes(path.join(os.homedir(), '.config', 'tlda', 'document-view-artifacts')))
    assert.ok(!roots.includes(path.join(os.homedir(), '.config', 'tlda', 'deck-rehearsals')))
    assert.ok(!roots.includes(config))
  }
})

test('explicit denies remain after cache allowances and empty grants gain no cache roots', () => {
  const config = '/opt/example/config'
  const artifact = path.join(config, 'deck-capture-artifacts')
  const denied = `${artifact}/private/**`
  const pointerDenied = path.join(config, 'document-view.testing.json')
  const chapterArtifacts = path.join(config, 'document-view-artifacts')
  const settings = fenceSettings({ ...policy, deny_write_roots: [denied, pointerDenied] }, { env: { TLDA_CONFIG_DIR: config } })
  assert.ok(settings.filesystem.allowWrite.includes(chapterArtifacts))
  assert.ok(settings.filesystem.allowWrite.includes(`${chapterArtifacts}/**`))
  assert.ok(settings.filesystem.denyWrite.includes(denied))
  const profile = buildSeatbeltProfile(settings)
  assert.ok(profile.indexOf('(deny file-write*\n') > profile.indexOf(`(subpath "${artifact}")`))
  assert.ok(profile.includes(pathPatternMatcher(denied)))
  assert.ok(profile.indexOf(`(literal "${pointerDenied}")`) > profile.indexOf(pathPatternMatcher(path.join(config, 'document-view.*.json'))))
  const empty = fenceSettings({ ...policy, empty: true }, { env: { TLDA_CONFIG_DIR: config } })
  assert.equal(empty.filesystem.defaultDenyRead, true)
  assert.ok(!empty.filesystem.allowWrite.some(root => /deck-capture|document-view|deck-rehearsals/.test(root)))
  assert.ok(buildSeatbeltProfile(empty).includes('(deny file-write* (subpath "/"))'))
})

function sandboxUsable() {
  try {
    return execFileSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/bin/echo', 'ok'], { encoding: 'utf8', timeout: 10000 }).trim() === 'ok'
  } catch {
    return false
  }
}

test('wd Seatbelt profile permits every file createDeckRehearsal and document-view-artifacts write while keeping configDir root denied', async () => {
  const configDir = fs.mkdtempSync(path.join(here, '.seatbelt-config-'))
  const workspace = fs.mkdtempSync(path.join(here, '.seatbelt-wd-'))
  try {
    const wdPolicy = {
      workspace,
      read_roots: ['/'],
      write_roots: [workspace],
      deny_read_roots: ['**/*.pem'],
      deny_write_roots: ['**/*.pem'],
      git: 'write',
    }
    const settings = fenceSettings(wdPolicy, { env: { TLDA_CONFIG_DIR: configDir } })
    const profile = buildSeatbeltProfile(settings)
    const { parseRevealSlides } = await import('../server/lib/slides-parser.mjs')
    const { createDeckRehearsal } = await import('../mcp-server/lib/deck-rehearsal.mjs')
    const { chapterViewArtifactsRoot } = await import('../mcp-server/lib/document-view.mjs')

    const deckHtml = '<!doctype html><html><body><div class="reveal"><div class="slides"><section id="s1" class="slide level2"><h2>Slide One</h2><p>Hello world.</p></section></div></div></body></html>'
    const slides = parseRevealSlides(deckHtml).slides
    const reader = {
      async resolveDeckForRead() {
        return {
          deckFile: 'deck.html', sourceFile: 'deck.qmd', sourceRevision: 'a'.repeat(40), buildId: 'b1',
          pageEntry: { file: 'deck.html', title: 'Deck One', source: { file: 'deck.qmd' } },
          deckHtml, slides, version: null,
        }
      },
      async runDeckRead() {
        return {
          content: [
            { type: 'text', text: 'Slide 1 · frame 1/1 · Slide One · ref s1:frame-1\nslide id s1 · source deck.qmd:10 (slide-level)\n\nSlide One\n\nHello world.' },
            { type: 'image', data: Buffer.from('png').toString('base64'), mimeType: 'image/png' },
          ],
        }
      },
    }
    let head = null
    const files = new Map()
    const serverFetch = async (url, options = {}) => {
      if (url.endsWith('/source-files')) return { sourceRevision: head, files: head ? [...files.keys()] : null }
      if (url.includes('/source/') && !options.method) {
        const [filePart] = url.split('/source/')[1].split('?')
        const content = files.get(decodeURIComponent(filePart))
        return content === undefined ? { ok: false, status: 404, text: async () => 'Not found' } : { ok: true, status: 200, text: async () => content }
      }
      if (url.endsWith('/source-room/files')) {
        for (const f of options.body.files) files.set(f.path, f.content)
        head = 'b'.repeat(40)
        return { ok: true, status: 'submitted', revision: head }
      }
      if (url.endsWith('/parts')) return { ok: true, projectPath: options.body.sourcePath }
      throw new Error(`unexpected ${url}`)
    }
    const tools = createDeckRehearsal({
      reader, serverFetch, configDir, environment: 'testing',
      publicUrl: () => 'https://tlda.example', caller: () => ({ id: 'fleet:test', name: 'tester' }),
    })
    const start = await tools.rehearse({ action: 'start', project: 'deck-project' })
    assert.ok(!start.isError, start.content?.[0]?.text)
    const rehearsalId = start.content[0].text.match(/Rehearsal (\S+) started/)[1]
    const step = await tools.rehearse({ action: 'step', rehearsalId, say: 'Slide one aloud.' })
    assert.ok(!step.isError, step.content?.[0]?.text)
    const attStart = await tools.attend({ action: 'start', rehearsalId, attendee: 'student' })
    assert.ok(!attStart.isError, attStart.content?.[0]?.text)
    const attendanceId = attStart.content[0].text.match(/Attendance (\S+) started/)[1]
    const attStep = await tools.attend({ action: 'step', attendanceId, pass: true })
    assert.ok(!attStep.isError, attStep.content?.[0]?.text)
    const fin = await tools.rehearse({ action: 'finish', rehearsalId })
    assert.ok(!fin.isError, fin.content?.[0]?.text)

    const docViewDir = chapterViewArtifactsRoot(configDir, 'testing')
    fs.mkdirSync(docViewDir, { recursive: true })
    const docViewFile = path.join(docViewDir, 'page-1.png')
    fs.writeFileSync(docViewFile, 'png')

    const rehearsalFile = path.join(configDir, 'deck-rehearsals', 'testing', `${rehearsalId}.json`)
    const attendanceFile = path.join(configDir, 'deck-rehearsals', 'testing', 'attendance', `${attendanceId}.json`)
    assert.ok(fs.existsSync(rehearsalFile))
    assert.ok(fs.existsSync(attendanceFile))
    assert.ok(fs.existsSync(docViewFile))

    assert.ok(profile.includes(`(subpath "${path.join(configDir, 'deck-rehearsals')}")`))
    assert.ok(profile.includes(`(subpath "${path.join(configDir, 'document-view-artifacts')}")`))
    assert.ok(!profile.includes(`(subpath "${configDir}")`))
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true })
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('live: wd Seatbelt profile allows deck-rehearsals and document-view-artifacts while denying configDir root', {
  skip: process.platform !== 'darwin' || !sandboxUsable(),
}, () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seatbelt-deck-rehearsals-')))
  // Place configDir and workspace outside /tmp so FENCE_TEMP_ROOTS does not mask Seatbelt write rules.
  const configDir = fs.mkdtempSync(path.join(here, '.seatbelt-config-'))
  const workspace = fs.mkdtempSync(path.join(here, '.seatbelt-wd-'))
  try {
    const wdPolicy = {
      workspace,
      read_roots: ['/'],
      write_roots: [workspace],
      deny_read_roots: ['**/*.pem'],
      deny_write_roots: ['**/*.pem'],
      git: 'write',
    }
    const settingsFile = path.join(tmp, 'settings.json')
    fs.writeFileSync(settingsFile, JSON.stringify(fenceSettings(wdPolicy, { env: { TLDA_CONFIG_DIR: configDir } })))

    const runnerScript = path.join(tmp, 'run-rehearse.mjs')
    const deckRehearsalModule = path.join(here, '..', 'mcp-server', 'lib', 'deck-rehearsal.mjs')
    const slidesParserModule = path.join(here, '..', 'server', 'lib', 'slides-parser.mjs')
    fs.writeFileSync(runnerScript, `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import path from 'node:path';
      import { parseRevealSlides } from ${JSON.stringify(slidesParserModule)};
      import { createDeckRehearsal } from ${JSON.stringify(deckRehearsalModule)};

      const configDir = ${JSON.stringify(configDir)};
      const deckHtml = '<!doctype html><html><body><div class="reveal"><div class="slides"><section id="s1" class="slide level2"><h2>Slide One</h2><p>Hello world.</p></section></div></div></body></html>';
      const slides = parseRevealSlides(deckHtml).slides;
      const reader = {
        async resolveDeckForRead() {
          return {
            deckFile: 'deck.html', sourceFile: 'deck.qmd', sourceRevision: 'a'.repeat(40), buildId: 'b1',
            pageEntry: { file: 'deck.html', title: 'Deck One', source: { file: 'deck.qmd' } },
            deckHtml, slides, version: null,
          };
        },
        async runDeckRead() {
          return {
            content: [
              { type: 'text', text: 'Slide 1 · frame 1/1 · Slide One · ref s1:frame-1\\nslide id s1 · source deck.qmd:10 (slide-level)\\n\\nSlide One\\n\\nHello world.' },
              { type: 'image', data: Buffer.from('png').toString('base64'), mimeType: 'image/png' },
            ],
          };
        },
      };
      let head = null;
      const files = new Map();
      const serverFetch = async (url, options = {}) => {
        if (url.endsWith('/source-files')) return { sourceRevision: head, files: head ? [...files.keys()] : null };
        if (url.includes('/source/') && !options.method) {
          const [filePart] = url.split('/source/')[1].split('?');
          const content = files.get(decodeURIComponent(filePart));
          return content === undefined ? { ok: false, status: 404, text: async () => 'Not found' } : { ok: true, status: 200, text: async () => content };
        }
        if (url.endsWith('/source-room/files')) {
          for (const f of options.body.files) files.set(f.path, f.content);
          head = 'b'.repeat(40);
          return { ok: true, status: 'submitted', revision: head };
        }
        if (url.endsWith('/parts')) return { ok: true, projectPath: options.body.sourcePath };
        throw new Error('unexpected ' + url);
      };
      const tools = createDeckRehearsal({
        reader, serverFetch, configDir, environment: 'testing',
        publicUrl: () => 'https://tlda.example', caller: () => ({ id: 'fleet:test', name: 'tester' }),
      });
      const start = await tools.rehearse({ action: 'start', project: 'deck-project' });
      assert.ok(!start.isError, start.content?.[0]?.text);
      const rehearsalId = start.content[0].text.match(/Rehearsal (\\S+) started/)[1];
      const step = await tools.rehearse({ action: 'step', rehearsalId, say: 'Slide one aloud.' });
      assert.ok(!step.isError, step.content?.[0]?.text);
      const attStart = await tools.attend({ action: 'start', rehearsalId, attendee: 'student' });
      assert.ok(!attStart.isError, attStart.content?.[0]?.text);
      const attendanceId = attStart.content[0].text.match(/Attendance (\\S+) started/)[1];
      const attStep = await tools.attend({ action: 'step', attendanceId, pass: true });
      assert.ok(!attStep.isError, attStep.content?.[0]?.text);
      const fin = await tools.rehearse({ action: 'finish', rehearsalId });
      assert.ok(!fin.isError, fin.content?.[0]?.text);

      const docViewDir = path.join(configDir, 'document-view-artifacts', 'testing');
      fs.mkdirSync(docViewDir, { recursive: true });
      fs.writeFileSync(path.join(docViewDir, 'page-1.png'), 'png');
    `)

    execFileSync(process.execPath, [seatbelt, '--settings', settingsFile, '--', process.execPath, runnerScript], {
      encoding: 'utf8',
      timeout: 15000,
    })

    for (const forbidden of ['tokens.json', 'daemon.yaml']) {
      let status = 0
      try {
        execFileSync(process.execPath, [
          seatbelt, '--settings', settingsFile, '--',
          process.execPath, '-e', `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(path.join(configDir, forbidden))}, "x");`,
        ], { encoding: 'utf8', timeout: 15000 })
      } catch (err) {
        status = err.status ?? 1
      }
      assert.notEqual(status, 0, `${forbidden} in configDir root must remain write-denied under Seatbelt`)
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
    fs.rmSync(configDir, { recursive: true, force: true })
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})
