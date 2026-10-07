// The edit hook (bin/reread-notice-hook.mjs) driven the way Claude Code drives
// it: a PostToolUse payload on stdin, never $CLAUDE_TOOL_INPUT. Each case is a
// fresh process with the sandbox config dir; daemon.yaml is rewritten between
// cases. Exit code is 0 in every case — a notice hook must never break an edit.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const HOOK = join(ROOT, 'bin', 'reread-notice-hook.mjs')
const { DEFAULT_REREAD_NOTICE_TEXT } = await import('../shared/config.mjs')

const dir = mkdtempSync(join(tmpdir(), 'reread-hook-'))
const daemonYamlPath = join(dir, 'daemon.yaml')
writeFileSync(daemonYamlPath, 'statusScanSeconds: 3\n')

function runHook(stdin, daemonYaml = null) {
  if (daemonYaml !== null) writeFileSync(daemonYamlPath, daemonYaml)
  const input = typeof stdin === 'string' ? stdin : JSON.stringify(stdin)
  const child = spawnSync(process.execPath, [HOOK], {
    input,
    encoding: 'utf8',
    env: { ...process.env, TLDA_CONFIG_DIR: dir },
    timeout: 15000,
  })
  return { stdout: child.stdout || '', stderr: child.stderr || '', code: child.status }
}

function editPayload(toolName, filePath) {
  return { hook_event_name: 'PostToolUse', tool_name: toolName, tool_input: { file_path: filePath } }
}

test('a content edit prints the default text exactly', () => {
  for (const file of ['/tmp/x.qmd', '/tmp/x.md', '/tmp/x.tex', '/tmp/x.Rmd', '/tmp/x.rmd', '/tmp/x.QMD']) {
    const result = runHook(editPayload('Edit', file))
    assert.equal(result.code, 0, `${file}: exit ${result.code} stderr=${result.stderr}`)
    assert.equal(result.stdout, `${DEFAULT_REREAD_NOTICE_TEXT}\n`, file)
  }
})

test('Write and MultiEdit fire; other tools stay silent', () => {
  assert.equal(runHook(editPayload('Write', '/tmp/x.qmd')).stdout, `${DEFAULT_REREAD_NOTICE_TEXT}\n`)
  assert.equal(runHook(editPayload('MultiEdit', '/tmp/x.qmd')).stdout, `${DEFAULT_REREAD_NOTICE_TEXT}\n`)
  for (const tool of ['Read', 'NotebookEdit', 'Bash']) {
    const result = runHook(editPayload(tool, '/tmp/x.qmd'))
    assert.equal(result.code, 0, tool)
    assert.equal(result.stdout, '', tool)
  }
})

test('a code edit stays silent under the default extensions', () => {
  for (const file of ['/tmp/x.mjs', '/tmp/x.js', '/tmp/x.ts', '/tmp/Makefile', '/tmp/x']) {
    const result = runHook(editPayload('Edit', file))
    assert.equal(result.code, 0, `${file}: exit ${result.code} stderr=${result.stderr}`)
    assert.equal(result.stdout, '', file)
  }
})

test('custom text, the off switch, and the surface gate are honored', () => {
  const custom = runHook(editPayload('Edit', '/tmp/x.qmd'), 'rereadNotice:\n  text: "HOOK CUSTOM"\n')
  assert.equal(custom.stdout, 'HOOK CUSTOM\n')

  const widened = runHook(
    editPayload('Edit', '/tmp/x.mjs'),
    'rereadNotice:\n  editExtensions: [mjs]\n',
  )
  assert.equal(widened.stdout, `${DEFAULT_REREAD_NOTICE_TEXT}\n`)

  const off = runHook(editPayload('Edit', '/tmp/x.qmd'), 'rereadNotice:\n  text: ""\n')
  assert.equal(off.code, 0)
  assert.equal(off.stdout, '')

  const gated = runHook(editPayload('Edit', '/tmp/x.qmd'), 'rereadNotice:\n  surfaces: [chat]\n')
  assert.equal(gated.code, 0)
  assert.equal(gated.stdout, '')
})

test('a malformed block prints its reason instead of the notice', () => {
  const result = runHook(editPayload('Edit', '/tmp/x.qmd'), 'rereadNotice:\n  text: 5\n')
  assert.equal(result.code, 0)
  assert.equal(result.stdout, 'reread notice disabled: daemon.yaml: rereadNotice.text must be a string, got number\n')
})

test('unreadable input fails silent, never loud', () => {
  // Reset the file the malformed-config case left behind: these cases assert
  // silence, which a broken config would rightly violate.
  assert.equal(runHook(editPayload('Edit', '/tmp/x.mjs'), 'statusScanSeconds: 3\n').stdout, '')
  assert.equal(runHook('not json{{').code, 0)
  assert.equal(runHook('not json{{').stdout, '')
  assert.equal(runHook('').code, 0)
  assert.equal(runHook('').stdout, '')
  const missing = runHook({ hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: {} })
  assert.equal(missing.code, 0)
  assert.equal(missing.stdout, '')
  const noTool = runHook({ hook_event_name: 'PostToolUse', tool_input: { file_path: '/tmp/x.qmd' } })
  assert.equal(noTool.code, 0)
  assert.equal(noTool.stdout, '')
})
