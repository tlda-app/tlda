import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { checkDeckSlidePreservation, isQmdDeck } from '../shared/deck-slide-preservation.mjs'
import { decideDeckSlideEdit } from '../shared/deck-slide-hook.mjs'
import { normalizeBridgeInput } from '../bin/lane-hook-bridge.mjs'
import { modeFilePath } from '../shared/agent-mode.mjs'
import { checkAgentDeckEdits } from '../server/lib/agent-slide-preservation.mjs'
import { applyDeckOutline, parseDeckOutlineArgs, serializeMaterializedDeckOutline } from '../bin/tlda-deck-outline.mjs'
import { formatEditableDeckOutline } from '../shared/deck-outline.mjs'

const first = "## Imagining Something That Isn't There {#imagining-something-that-isnt-there}\nKeep this plot.\n\n"
const experiment = '## Experiments: Imagining the Sample {#experiments-imagining-the-sample}\nFix this plot.\n\n'
const observation = '## Observational: Imagining Randomization {#observational-imagining-randomization}\nFix this plot.\n\n'
const header = '---\nformat: revealjs\n---\n\n'
const before = header + first + experiment + observation
const cut = header + first
const library = '\n## Spare {#spare .library}\nSpare material.\n'

test('the reported plot repair cannot delete, demote or hide either presented slide', () => {
  for (const after of [cut, before.replace('{#experiments-imagining-the-sample}', '{#experiments-imagining-the-sample .library}'), before.replace('## Observational:', '### Observational:'), before.replace('{#experiments-imagining-the-sample}', '{#experiments-imagining-the-sample visibility="hidden"}')]) {
    const result = checkDeckSlidePreservation(before, after)
    assert.equal(result.allow, false)
    assert.match(result.reason, /(?:experiments-imagining-the-sample|observational-imagining-randomization)/)
    assert.match(result.reason, /--approval-id/)
  }
  assert.equal(checkDeckSlidePreservation(before, before.replaceAll('Fix this plot.', 'Repaired plot.')).allow, true)
  assert.equal(checkDeckSlidePreservation(before, header + first + observation + experiment).allow, true)
  assert.equal(checkDeckSlidePreservation(before, cut, { approved: true }).allow, true)
})

test('library cleanup succeeds unless a remaining presented slide links to the removed target', () => {
  assert.equal(checkDeckSlidePreservation(before + library, before).allow, true)
  const linked = before.replace('Keep this plot.', 'See [the spare](#spare).')
  const result = checkDeckSlidePreservation(linked + library, linked, { approved: true })
  assert.equal(result.allow, false)
  assert.match(result.reason, /imagining-something-that-isnt-there.*still links.*#spare/)
  assert.equal(checkDeckSlidePreservation(linked + library, linked + library).allow, true)
})

test('inherited library status and fenced fake headings use the real outline parser', () => {
  assert.equal(checkDeckSlidePreservation(before, header + '# Library {.library}\n' + first + experiment + observation).allow, false)
  const code = '\n```r\n## Fake {#fake}\n```\n'
  assert.equal(checkDeckSlidePreservation(before + code, before).allow, true)
  assert.equal(isQmdDeck('# Chapter\n## Section', 'chapter.qmd'), false)
})

test('native hook wire refuses the reported Write, Edit and apply_patch deletion and allows the plot fix', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-preservation-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'deck.qmd')
  fs.writeFileSync(file, before)
  const env = { ...process.env, HOME: root, FLEET_ID: 'fleet:test', FLEET_LOCAL_ID: '', FLEET_MINT_ID: '' }
  const mode = modeFilePath(env.FLEET_ID, env)
  fs.mkdirSync(path.dirname(mode), { recursive: true })
  fs.writeFileSync(mode, JSON.stringify({ mode: 'write' }))
  const hook = new URL('../bin/agent-mode-hook.mjs', import.meta.url)
  for (const [tool_name, tool_input] of [
    ['Write', { file_path: file, content: cut }],
    ['Edit', { file_path: file, old_string: experiment + observation, new_string: '' }],
    ['apply_patch', `*** Begin Patch\n*** Update File: ${file}\n@@\n-${experiment.trimEnd().split('\n').join('\n-')}\n-\n*** End Patch`],
  ]) {
    const output = JSON.parse(execFileSync(process.execPath, [hook.pathname], { env, encoding: 'utf8', input: JSON.stringify({ tool_name, tool_input }) }))
    assert.equal(output.hookSpecificOutput?.permissionDecision, 'deny', tool_name)
    assert.match(output.hookSpecificOutput.permissionDecisionReason, /#experiments-imagining-the-sample/)
  }
  assert.equal(decideDeckSlideEdit({ toolName: 'Edit', toolInput: { file_path: file, old_string: 'Keep this plot.', new_string: 'Repaired plot.' } }).allow, true)
  assert.equal(decideDeckSlideEdit({ toolName: 'MultiEdit', toolInput: { file_path: file, edits: [{ old_string: experiment, new_string: '' }, { old_string: observation, new_string: '' }] } }).allow, false)
  fs.writeFileSync(file, before + library)
  assert.equal(decideDeckSlideEdit({ toolName: 'Write', toolInput: { file_path: file, content: before } }).allow, true)
})

test('source submissions verify Skip approvals; human and unattributed local edits remain allowed', async () => {
  const fleetStore = {
    findAgent: async id => ({ id, human: id === 'fleet:skip' }),
    getEventById: async id => ({ type: 'chat', from: id === 7 ? 'fleet:skip' : 'fleet:other' }),
  }
  const args = { fleetStore, editedBy: 'fleet:writer', files: [{ path: 'deck.qmd', content: cut }], readBefore: async () => before }
  await assert.rejects(checkAgentDeckEdits(args), /Presented slide removed/)
  await assert.rejects(checkAgentDeckEdits({ ...args, approvalId: 8 }), /not a chat message from fleet:skip/)
  await checkAgentDeckEdits({ ...args, approvalId: 7 })
  await checkAgentDeckEdits({ ...args, editedBy: 'fleet:skip' })
  await checkAgentDeckEdits({ ...args, editedBy: null })
})

test('outline apply refuses before POST; authorized cuts carry approval_id through the wire', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'outline-preservation-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'deck.outline.md')
  const revision = 'a'.repeat(40), accepted = 'b'.repeat(40)
  fs.writeFileSync(file, serializeMaterializedDeckOutline({ meta: { project: 'deck', file: 'deck.qmd', depth: 2, baseRevision: revision, server: 'https://example.invalid' }, outlineMarkdown: formatEditableDeckOutline(cut, { depth: 2 }) }))
  let payload
  const fetchImpl = async (url, init = {}) => {
    if (init.method === 'POST') { payload = JSON.parse(init.body); return Response.json({ ok: true, revision: accepted }) }
    return new Response(payload ? payload.files[0].content : before, { headers: { 'x-tlda-source-revision': payload ? accepted : revision } })
  }
  await assert.rejects(applyDeckOutline({ outlineFile: file, deleteRemoved: true, by: 'fleet:writer' }, { fetchImpl }), /Presented slide removed/)
  assert.equal(payload, undefined)
  const options = parseDeckOutlineArgs(['apply', file, '--delete-removed', '--approval-id', '7'])
  await applyDeckOutline(options, { fetchImpl })
  assert.equal(payload.approval_id, 7)
  assert.doesNotMatch(payload.files[0].content, /## Experiments:/)
})

test('AGY edit_file supports capital Edits arrays, simultaneous pre-call targets, and default replace-all semantics', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-agy-edit-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'deck.qmd')
  fs.writeFileSync(file, before)

  // 1. Default replace-all on AGY edit_file allows uniform mechanical replacements
  // ("Fix this plot." appears twice in `before`), while Claude Edit without replace_all still refuses.
  const agySingle = decideDeckSlideEdit({
    toolName: 'edit_file',
    toolInput: { Path: file, Target: 'Fix this plot.', Replacement: 'Repaired plot.' },
  })
  assert.equal(agySingle.allow, true)

  const claudeAmbiguous = decideDeckSlideEdit({
    toolName: 'Edit',
    toolInput: { file_path: file, old_string: 'Fix this plot.', new_string: 'Repaired plot.' },
  })
  assert.equal(claudeAmbiguous.allow, false)
  assert.match(claudeAmbiguous.reason, /matches more than once/)

  // 2. Capital Edits array on AGY edit_file allows multi-hunk safe edits and denies slide cuts.
  const agyMultiSafe = decideDeckSlideEdit({
    toolName: 'edit_file',
    toolInput: {
      Path: file,
      Edits: [
        { Target: 'Keep this plot.', Replacement: 'Updated first plot.' },
        { Target: 'Fix this plot.', Replacement: 'Updated repeated plot.' },
      ],
    },
  })
  assert.equal(agyMultiSafe.allow, true)

  const agyMultiCut = decideDeckSlideEdit({
    toolName: 'edit_file',
    toolInput: {
      Path: file,
      Edits: [
        { Target: 'Keep this plot.', Replacement: 'Updated first plot.' },
        { Target: observation, Replacement: '' },
      ],
    },
  })
  assert.equal(agyMultiCut.allow, false)
  assert.match(agyMultiCut.reason, /observational-imagining-randomization/)

  // 3. Simultaneous pre-call matching: edit 1 turns `Keep this plot.` into `Fix this plot.`,
  //    and edit 2 targets `Fix this plot.` in the pre-call file — both succeed without chaining
  //    edit 2 onto edit 1's replacement; overlapping targets fail closed.
  const agySwap = decideDeckSlideEdit({
    toolName: 'edit_file',
    toolInput: {
      Path: file,
      Edits: [
        { Target: 'Keep this plot.', Replacement: 'Fix this plot.' },
        { Target: 'Fix this plot.', Replacement: 'Repaired plot.' },
      ],
    },
  })
  assert.equal(agySwap.allow, true)

  const agyOverlap = decideDeckSlideEdit({
    toolName: 'edit_file',
    toolInput: {
      Path: file,
      Edits: [
        { Target: 'Keep this', Replacement: 'Hold this' },
        { Target: 'this plot.', Replacement: 'that plot.' },
      ],
    },
  })
  assert.equal(agyOverlap.allow, false)
  assert.match(agyOverlap.reason, /overlap/)

  // 4. lane-hook-bridge normalizes AGY edit_file Edits and replace_all for downstream hooks.
  const bridgedMulti = normalizeBridgeInput({
    tool_name: 'edit_file',
    tool_input: {
      Path: file,
      Edits: [{ Target: 'Keep this plot.', Replacement: 'Updated.' }],
    },
  })
  assert.equal(bridgedMulti.canonicalToolName, 'Edit')
  assert.equal(bridgedMulti.toolInput.file_path, file)
  assert.equal(bridgedMulti.toolInput.replace_all, true)
  assert.deepEqual(bridgedMulti.toolInput.edits, [
    { Target: 'Keep this plot.', Replacement: 'Updated.', old_string: 'Keep this plot.', new_string: 'Updated.', replace_all: true },
  ])
  assert.equal(decideDeckSlideEdit({ toolName: bridgedMulti.canonicalToolName, toolInput: bridgedMulti.toolInput }).allow, true)

  const bridgedSingle = normalizeBridgeInput({
    tool_name: 'edit_file',
    tool_input: { Path: file, Target: 'Fix this plot.', Replacement: 'Repaired plot.' },
  })
  assert.equal(bridgedSingle.toolInput.replace_all, true)
  assert.equal(decideDeckSlideEdit({ toolName: bridgedSingle.canonicalToolName, toolInput: bridgedSingle.toolInput }).allow, true)
})
