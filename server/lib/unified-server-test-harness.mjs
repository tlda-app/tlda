// Shared harness for the durable source wire tests.
//
// These spawn a real unified-server child process, so a test written with them
// crosses the boundary the feature crosses in production rather than calling
// both ends from one process.
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { join } from 'node:path'

export async function unusedPort() {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

export async function startServer({ port, projectsDir, fleetDb, crashBoundary = null, bindingRegistry = null, helloDelayMs = null, env = {} }) {
  const child = spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
    cwd: join(import.meta.dirname, '..', '..'),
    env: {
      ...process.env,
      ...env,
      HOST: '127.0.0.1',
      PORT: String(port),
      PROJECTS_DIR: projectsDir,
      TLDA_FLEET_DB: fleetDb,
      TLDA_DEV_SERVER: '1',
      TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1',
      ...(bindingRegistry ? { TLDA_SOURCE_BINDING_REGISTRY_PATH: bindingRegistry } : {}),
      ...(crashBoundary ? { TLDA_TEST_SOURCE_CRASH_BOUNDARY: crashBoundary } : {}),
      ...(helloDelayMs != null ? { TLDA_TEST_DAEMON_HELLO_DELAY_MS: String(helloDelayMs) } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const deadline = Date.now() + 90_000
  while (!output.includes('Unified server running')) {
    if (child.exitCode != null) throw new Error(`server exited ${child.exitCode}: ${output}`)
    if (Date.now() >= deadline) throw new Error(`server did not start: ${output}`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  // The server serves HTTPS only where it can read its mkcert pair, and falls
  // back to HTTP otherwise; callers take the scheme from what it announced.
  const origin = output.match(/Unified server running on (https?):\/\//)[1] + `://127.0.0.1:${port}`
  return { child, origin, output: () => output }
}

export async function stopServer(server) {
  if (!server || server.child.exitCode != null) return
  server.child.kill('SIGTERM')
  await new Promise(resolve => server.child.once('exit', resolve))
}
