import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { accessSync, constants, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  CODEX_PERSONALITIES,
  normalizeSpawnModelKwargs,
  resolveLaunchModelSpec,
} from './models.mjs'
import { buildCmd as buildCodexCmd } from './harness/codex.mjs'
import { resolveHarnessLaunchOptions, resolveLaunchPolicy } from './permissions.mjs'
import { readDaemonConfig, withDaemonModelAliases } from './permission-ledger.mjs'
import { compilePermissionGrant } from '../server/lib/permission-grants.mjs'

function extractConfigArgs(cmd) {
  const args = []
  for (const match of cmd.matchAll(/-c '((?:[^']|'\\'')*)'/g)) {
    args.push('-c', match[1].replace(/'\\''/g, "'"))
  }
  return args
}

function findCodexOnPath(envPath = process.env.PATH || '') {
  for (const dir of envPath.split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, 'codex')
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // keep scanning PATH
    }
  }
  return null
}

const CODEX_CONFIG = {
  modelSpecs: {
    sol: {
      alias: 'sol',
      id: 'gpt-6.1-sol',
      harness: 'codex',
      harnessOptions: {
        required: ['--dangerously-bypass-approvals-and-sandbox'],
        controls: false,
        developer_instructions: 'Speak plainly.\nCheck your work before reporting.',
      },
      options: {
        effort: {
          default: 'high',
          values: { low: {}, medium: {}, high: {}, xhigh: {}, max: {}, ultra: {} },
        },
        personality: {
          default: 'pragmatic',
          values: {
            friendly: { warn: 'Friendly personality requested.' },
            pragmatic: {},
            none: {},
          },
        },
      },
    },
    gpt: {
      alias: 'gpt',
      id: 'gpt-5.6-sol',
      harness: 'codex',
      options: {
        effort: {
          default: 'medium',
          values: { low: {}, medium: {}, high: {} },
        },
      },
    },
    opus: {
      alias: 'opus',
      id: 'claude-opus-5-5',
      harness: 'claude',
      options: {
        effort: {
          default: 'medium',
          values: { low: {}, medium: {}, high: {} },
        },
      },
    },
  },
  modelCatalog: { default: 'sol', values: {} },
}

test('models.mjs normalizes Codex personality, effort, developer_instructions, and model_instructions_file with validation', () => {
  assert.deepEqual(CODEX_PERSONALITIES, ['friendly', 'pragmatic', 'none'])

  // Configured defaults flow onto options and spec.harnessOptions
  const def = normalizeSpawnModelKwargs({ model: 'sol' }, { config: CODEX_CONFIG })
  assert.equal(def.options.effort, 'high')
  assert.equal(def.options.personality, 'pragmatic')
  assert.equal(def.warnings.length, 0)
  assert.equal(def.spec.harnessOptions.personality, 'pragmatic')
  assert.equal(def.spec.harnessOptions.effort, 'high')
  assert.equal(def.spec.harnessOptions.developerInstructions, 'Speak plainly.\nCheck your work before reporting.')

  // Explicit overrides + warning on warned personality choice + model_instructions_file
  const overridden = normalizeSpawnModelKwargs({
    model: 'sol',
    effort: 'ultra',
    personality: 'friendly',
    developer_instructions: 'Override line 1\nOverride "line 2"',
    model_instructions_file: '~/instructions/sol.md',
  }, { config: CODEX_CONFIG })
  assert.equal(overridden.options.effort, 'ultra')
  assert.equal(overridden.options.personality, 'friendly')
  assert.equal(overridden.warnings.length, 1)
  assert.match(overridden.warnings[0].message, /Friendly personality/)
  assert.equal(overridden.spec.harnessOptions.developerInstructions, 'Override line 1\nOverride "line 2"')
  assert.equal(overridden.spec.harnessOptions.modelInstructionsFile, '~/instructions/sol.md')

  // Codex model without options.personality declared still accepts valid personality kwargs
  const gpt = normalizeSpawnModelKwargs({ model: 'gpt', personality: 'none' }, { config: CODEX_CONFIG })
  assert.equal(gpt.options.personality, 'none')
  assert.equal(gpt.spec.harnessOptions.personality, 'none')

  // Counterfactuals: invalid personality and Codex-only kwargs on non-Codex models are rejected
  assert.throws(
    () => normalizeSpawnModelKwargs({ model: 'gpt', personality: 'chatty' }, { config: CODEX_CONFIG }),
    /invalid model "gpt" personality "chatty"; allowed: friendly, pragmatic, none/,
  )
  assert.throws(
    () => normalizeSpawnModelKwargs({ model: 'sol', model_instructions_file: 'bad\npath.md' }, { config: CODEX_CONFIG }),
    /single-line file path/,
  )
  assert.throws(
    () => normalizeSpawnModelKwargs({ model: 'opus', personality: 'pragmatic' }, { config: CODEX_CONFIG }),
    /unknown model option\(s\) for "opus": personality/,
  )
  assert.throws(
    () => normalizeSpawnModelKwargs({ model: 'opus', developer_instructions: 'hi' }, { config: CODEX_CONFIG }),
    /unknown model option\(s\) for "opus": developer_instructions/,
  )
})

test('daemon YAML -> PermissionLedger -> resolveLaunchModelSpec -> resolveLaunchPolicy -> codex.buildCmd preserves all Codex controls', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'codex-ledger-opts-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const instructionsPath = path.join(dir, 'gpt6-dev.md')
  writeFileSync(instructionsPath, 'Verify on the user-visible surface.\n')

  const daemonYaml = [
    'models:',
    '  default: sol',
    '  values:',
    '    sol:',
    '      id: gpt-6.1-sol',
    '      harness:',
    '        kind: codex',
    '        required:',
    '          - --dangerously-bypass-approvals-and-sandbox',
    '        controls: false',
    '        personality: pragmatic',
    '        developer_instructions: |',
    '          Direct developer-priority steering for GPT-6.',
    '          Never paraphrase dictated equations.',
    `        model_instructions_file: ${JSON.stringify(instructionsPath)}`,
    '      options:',
    '        effort:',
    '          default: xhigh',
    '          values:',
    '            medium: {}',
    '            high: {}',
    '            xhigh: {}',
    '            max: {}',
    'regions:',
    '  cwd: [cwd]',
    'profiles:',
    '  wd:',
    '    read: { allow: [cwd], deny: [] }',
    '    write: { allow: [cwd], deny: [] }',
    'default: wd',
    'grants: {}',
    'environments:',
    '  default: local',
    '  values:',
    '    local:',
    '      database: http://127.0.0.1:5176',
    '      store: http://127.0.0.1:5176',
    '      licenseKey: ""',
  ].join('\n')
  writeFileSync(path.join(dir, 'daemon.yaml'), daemonYaml)

  const loaded = withDaemonModelAliases({}, readDaemonConfig(path.join(dir, 'daemon.yaml')))

  const launchSpec = resolveLaunchModelSpec('sol', { config: loaded })
  const policy = resolveLaunchPolicy({
    harness: 'codex',
    model: launchSpec.id,
    cwd: dir,
    config: loaded,
    permissionGrant: 'wd',
    permissionSet: compilePermissionGrant(loaded, 'wd', { cwd: dir }),
    harnessOptions: launchSpec.harnessOptions,
  })
  assert.equal(policy.harnessOptions.personality, 'pragmatic')
  assert.match(policy.harnessOptions.developerInstructions, /Direct developer-priority steering for GPT-6\.\nNever paraphrase dictated equations\./)
  assert.equal(policy.harnessOptions.modelInstructionsFile, instructionsPath)

  const cmd = buildCodexCmd({
    fleetId: 'fleet:sol-test',
    localAgentId: 'local:sol-test',
    tmuxSession: 'fleet-sol-test',
    model: launchSpec.id,
    effort: launchSpec.normalizedOptions.effort,
    cwd: dir,
    harnessOptions: policy.harnessOptions,
  })

  assert.match(cmd, /-m 'gpt-6\.1-sol'/)
  assert.match(cmd, /-c 'model_reasoning_effort="xhigh"'/)
  assert.match(cmd, /-c 'personality="pragmatic"'/)
  assert.match(cmd, /-c 'developer_instructions="Direct developer-priority steering for GPT-6\.\\nNever paraphrase dictated equations\.\\n"'/)
  assert.ok(cmd.includes(`-c 'model_instructions_file=${JSON.stringify(instructionsPath)}'`), cmd)

  // Tilde expansion on model_instructions_file in buildCmd
  const tildeOpts = resolveHarnessLaunchOptions({
    harness: 'codex',
    harnessOptions: { modelInstructionsFile: '~/custom-instructions.md', required: ['--dangerously-bypass-approvals-and-sandbox'] },
  })
  const tildeCmd = buildCodexCmd({
    fleetId: 'fleet:tilde',
    localAgentId: 'local:tilde',
    tmuxSession: 'fleet-tilde',
    cwd: dir,
    env: { ...process.env, HOME: '/Users/example' },
    harnessOptions: tildeOpts,
  })
  assert.match(tildeCmd, /-c 'model_instructions_file="\/Users\/example\/custom-instructions\.md"'/)
})

test('real codex CLI accepts buildCmd personality, effort, multiline developer_instructions, and model_instructions_file overrides', t => {
  const codexBin = findCodexOnPath()
  if (!codexBin) {
    t.skip('codex binary not found on PATH')
    return
  }
  const codexHome = mkdtempSync(path.join(tmpdir(), 'codex-opts-cli-'))
  t.after(() => rmSync(codexHome, { recursive: true, force: true }))
  const instrFile = path.join(codexHome, 'instructions.md')
  writeFileSync(instrFile, 'Follow project instructions.\n')
  const env = { ...process.env, CODEX_HOME: codexHome }

  const cmd = buildCodexCmd({
    fleetId: 'fleet:cli-check',
    localAgentId: 'local:cli-check',
    tmuxSession: 'fleet-cli-check',
    model: 'gpt-6.1-sol',
    effort: 'xhigh',
    personality: 'pragmatic',
    developerInstructions: 'Line 1 with "quotes" and \\backslash\n\tLine 2 indented',
    modelInstructionsFile: instrFile,
    cwd: codexHome,
  })
  const configArgs = extractConfigArgs(cmd)
  const out = execFileSync(codexBin, [...configArgs, 'features', 'list'], {
    encoding: 'utf8',
    env,
    timeout: 20000,
  })
  assert.match(out, /^apps\s+\S+\s+false$/m)

  // Counterfactual: invalid personality variant is rejected by real Codex CLI bootstrap config parser
  assert.throws(
    () => execFileSync(codexBin, ['-c', 'personality="invalid_variant"', 'features', 'list'], { encoding: 'utf8', env, stdio: 'pipe' }),
    /expected one of `none`, `friendly`, `pragmatic`/,
  )
})

test('GPT-6 entries in ~/.codex/models_cache.json have no personality template variable (verifying developer_instructions guidance)', t => {
  const cachePath = path.join(homedir(), '.codex', 'models_cache.json')
  if (!existsSync(cachePath)) {
    t.skip('~/.codex/models_cache.json not present on this machine')
    return
  }
  const cache = JSON.parse(readFileSync(cachePath, 'utf8'))
  const gpt6 = (cache.models || []).filter(m => String(m.slug || '').startsWith('gpt-6'))
  if (!gpt6.length) {
    t.skip('no gpt-6* models in models_cache.json')
    return
  }
  for (const m of gpt6) {
    const tmpl = String(m.model_messages?.instructions_template || '')
    assert.equal(/\{\{\s*personality\s*\}\}/.test(tmpl), false, `${m.slug} instructions_template unexpectedly gained {{ personality }}`)
  }
})

test('astra supports xhigh effort in live daemon.yaml when present and in model normalization', t => {
  const daemonYamlPath = path.join(homedir(), '.config', 'tlda', 'daemon.yaml')
  if (!existsSync(daemonYamlPath)) {
    t.skip('~/.config/tlda/daemon.yaml not present on this machine')
    return
  }
  const loaded = withDaemonModelAliases({}, readDaemonConfig(daemonYamlPath))
  if (!loaded.modelSpecs?.astra) {
    t.skip('astra alias not configured in daemon.yaml')
    return
  }
  const normalized = normalizeSpawnModelKwargs({ model: 'astra', effort: 'xhigh' }, { config: loaded })
  assert.equal(normalized.options.effort, 'xhigh')
  assert.equal(normalized.spec.harnessOptions.effort, 'xhigh')
})
