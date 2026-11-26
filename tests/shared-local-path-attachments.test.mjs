import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { detectAttachments, processMessageText } from '../shared/message-processing.mjs'

test('existing bare local path can remain readable without attachment materialization', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-shared-path-'))
  const file = path.join(dir, 'AGENTS.md')
  fs.writeFileSync(file, '# guidance\n')

  const result = detectAttachments(
    `Read ${file} before acting.`,
    dir,
    'https://fleet.example',
    { preserveBarePath: () => true },
  )

  assert.equal(result.resolvedMessage, `Read ${file} before acting.`)
  assert.deepEqual(result.inlineAttachments, [])
})

test('bare local path still becomes an attachment when not preserved', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-cross-path-'))
  const file = path.join(dir, 'AGENTS.md')
  fs.writeFileSync(file, '# guidance\n')

  const result = detectAttachments(`Read ${file} before acting.`, dir, 'https://fleet.example')

  assert.equal(result.resolvedMessage, 'Read {{att:0}} before acting.')
  assert.equal(result.inlineAttachments.length, 1)
  assert.equal(result.inlineAttachments[0].path, file)
})

test('a bare local Lean path becomes an attachment like other source files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-lean-path-'))
  const file = path.join(dir, 'reading.lean')
  fs.writeFileSync(file, 'theorem t : True := trivial\n')

  const result = detectAttachments(`Read ${file} before acting.`, dir, 'https://fleet.example')

  assert.equal(result.resolvedMessage, 'Read {{att:0}} before acting.')
  assert.equal(result.inlineAttachments[0].path, file)
})

test('explicit markdown file links remain attachments even when bare paths are preserved', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-explicit-link-'))
  const file = path.join(dir, 'AGENTS.md')
  fs.writeFileSync(file, '# guidance\n')

  const result = detectAttachments(
    `Read [guidance](${file}) before acting.`,
    dir,
    'https://fleet.example',
    { preserveBarePath: () => true },
  )

  assert.equal(result.resolvedMessage, 'Read {{att:0}} before acting.')
  assert.equal(result.inlineAttachments.length, 1)
  assert.equal(result.inlineAttachments[0].path, file)
})

test('explicit markdown image syntax preserves image presentation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-explicit-image-'))
  const file = path.join(dir, 'plot.png')
  fs.writeFileSync(file, 'png')

  const result = detectAttachments(
    `See ![plot](${file}).`,
    dir,
    'https://fleet.example',
    { preserveBarePath: () => true },
  )

  assert.equal(result.resolvedMessage, 'See ![plot](image#0).')
  assert.equal(result.inlineAttachments.length, 1)
  assert.equal(result.inlineAttachments[0].path, file)
})

test('bare local image path remains ordinary text when bare paths are preserved', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-bare-image-'))
  const file = path.join(dir, 'plot.png')
  fs.writeFileSync(file, 'png')

  const result = detectAttachments(
    `See ${file}.`,
    dir,
    'https://fleet.example',
    { preserveBarePath: () => true },
  )

  assert.equal(result.resolvedMessage, `See ${file}.`)
  assert.deepEqual(result.inlineAttachments, [])
})

test('documented relative app/workspace routes pass through processMessageText untouched while real local paths attach', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-relative-routes-'))
  try {
    const msg = [
      'Open [Open tlda](/?project=tlda) or [Query only](?project=qtm285-book).',
      'Read [Open section](/docs/qtm285-book/app/index.html#schedule) and [Pinned](/docs/qtm285-book/app/index.html?version=abc1234#schedule).',
      'Also check [App](/app/workspace) and [Classroom](/classroom/qtm285).',
    ].join('\n')
    const routeResult = await processMessageText(msg, dir, 'http://127.0.0.1:9')
    assert.equal(routeResult.resolvedMessage, msg)
    assert.deepEqual(routeResult.inlineAttachments, [])
    assert.deepEqual(routeResult.brokenPaths, [])

    const localFile = path.join(dir, 'notes.md')
    fs.writeFileSync(localFile, '# Notes\n')
    const localCheck = detectAttachments(
      `Attach [abs](${localFile}), [rel](./notes.md), and [home](~/missing-test-note.md).`,
      dir,
      'https://fleet.example',
    )
    assert.equal(localCheck.resolvedMessage, 'Attach {{att:0}}, {{att:1}}, and {{att:2}}.')
    assert.equal(localCheck.inlineAttachments.length, 3)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
