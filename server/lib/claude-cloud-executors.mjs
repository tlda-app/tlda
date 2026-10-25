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

// Fires a Claude Code routine (POST /v1/claude_code/routines/<trig>/fire) with
// its per-routine bearer token, read from the named environment variable at
// fire time. Resolves with the HTTP answer for the caller to judge. Rejects
// with notSent when nothing was sent; any other rejection may have reached the
// provider.
export function createRoutineFire({ fetchImpl = globalThis.fetch, environment = process.env, timeoutMs = 30000 } = {}) {
  return async ({ routineId, tokenEnv, text }) => {
    const token = environment[tokenEnv]
    if (!token) throw Object.assign(new Error(`the server has no ${tokenEnv} (the routine's fire token)`), { notSent: true })
    const response = await fetchImpl(`https://api.anthropic.com/v1/claude_code/routines/${routineId}/fire`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    const retryAfter = Number(response.headers.get('retry-after'))
    return { status: response.status, body: await response.text(), retryAfter: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null }
  }
}
