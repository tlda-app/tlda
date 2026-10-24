import { execFile } from 'node:child_process'

// Variables `claude` needs to run and reach its API, and nothing else. A
// server started from a Claude session carries that session's identity
// (CLAUDE_CODE_SESSION_ID and friends); a child that inherited it would act as
// that session rather than as the configured account context.
const PASSED = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE']

export function cliEnvironment(accountContext, environment = process.env) {
  const env = Object.fromEntries(PASSED.filter(key => environment[key] !== undefined).map(key => [key, environment[key]]))
  env.CLAUDE_CONFIG_DIR = accountContext
  return env
}

// The queueCli executor for createClaudeCloudDispatcher. Arguments go to the
// binary as an array, the notice on stdin; nothing passes through a shell.
export function createCliQueue({ command = 'claude', run = execFile, environment = process.env, timeoutMs = 60000 } = {}) {
  return ({ accountContext, argv, stdin }) => new Promise((resolve, reject) => {
    const child = run(command, argv, { env: cliEnvironment(accountContext, environment), timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      // A nonzero exit is the CLI's answer and the dispatcher judges it. Only a
      // process that never produced one (not found, killed) is an error.
      if (error && typeof error.code !== 'number') return reject(error)
      resolve({ stdout: String(stdout), stderr: String(stderr ?? ''), exitCode: error ? error.code : 0 })
    })
    child.stdin.end(stdin)
  })
}
