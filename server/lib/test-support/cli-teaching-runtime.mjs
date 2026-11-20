import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse, stringify } from 'yaml'

// Root-declaration CLI tests exercise the real CLI/router/daemon protocol,
// independently of the deployment-owned teaching schedule. Install this
// admission double only in their disposable configuration directory. This is
// not evidence about teaching-window enforcement or a deployed application.
export function installCliTestTeachingRuntime(configDir, envName = null) {
  const configPath = join(configDir, 'daemon.yaml')
  const config = parse(readFileSync(configPath, 'utf8'))
  const name = envName || config.environments.default
  const deploy = join(configDir, 'test-deploy')
  const runtimeRoot = join(deploy, 'testing-current')
  mkdirSync(runtimeRoot, { recursive: true })
  mkdirSync(join(deploy, '_utils'), { recursive: true })
  mkdirSync(join(deploy, 'config'), { recursive: true })
  writeFileSync(join(deploy, '_utils/teaching-window.mjs'),
    'export const TEACHING_GUARD_VERSION = 2;\nexport function checkTeachingWindow() { return "isolated root-declaration test admission" }\n')
  writeFileSync(join(deploy, 'config/teaching-windows.json'), '{}\n')
  config.environments.values[name].runtimeRoot = runtimeRoot
  writeFileSync(configPath, stringify(config))
}
