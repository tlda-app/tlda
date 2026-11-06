import { open, rename, unlink } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export function withOutputOption(tool) {
  return { ...tool, inputSchema: { ...tool.inputSchema, properties: {
    ...tool.inputSchema.properties,
    output: { type: 'string', minLength: 1, description: 'Omit or use "context" for the usual response. Otherwise, a file path on the MCP process machine: write the exact UTF-8 text blocks in order, without added separators, and return the absolute path. Relative paths use the process working directory; existing files are replaced; parent directories must exist. Images remain in the response. For view, saves the completed view message and returns the path in its completion. Hosted MCP cannot write to your filesystem and refuses file destinations.' },
  } } }
}

export function outputPath(output) {
  if (output === undefined || output === 'context') return null
  if (typeof output !== 'string' || !output.length || output.includes('\0')) {
    throw new Error(`Cannot write output ${JSON.stringify(output)}: expected "context" or a nonempty file path without NUL bytes`)
  }
  return path.resolve(output)
}

// Replace only after all bytes are written. A failed write must not destroy
// an existing accepted passage or leave a partial result at the destination.
export async function writeOutputText(destination, text) {
  const temporary = path.join(path.dirname(destination), `.tlda-output-${randomUUID()}`)
  let handle
  try {
    handle = await open(temporary, 'wx', 0o600)
    await handle.writeFile(text, 'utf8')
    await handle.close()
    handle = null
    await rename(temporary, destination)
  } catch (error) {
    throw new Error(`Cannot write output ${JSON.stringify(destination)}: ${error.code ? `${error.code}: ` : ''}${error.message}`)
  } finally {
    await handle?.close().catch(() => {})
    await unlink(temporary).catch(() => {})
  }
}

export const outputFailure = error => ({ isError: true, content: [{ type: 'text', text: error.message }] })

function isCompletedFailingDeckCheck(name, args, result) {
  const check = result?.structuredContent
  return (name === 'deck_read' || name === 'view')
    && args?.check === true
    && result?.isError === true
    && check?.status === 'FAIL'
    && Array.isArray(check.issues)
    && check.issues.length > 0
    && check.identity != null
    && check.selection != null
}

export async function outputResult(result, destination, { allowErrorOutput = false } = {}) {
  if (!destination || (result.isError && !allowErrorOutput)) return result
  try {
    await writeOutputText(destination, result.content.filter(block => block.type === 'text').map(block => block.text).join(''))
  } catch (error) { return outputFailure(error) }
  // structuredContent can duplicate the entire text; do not leak it back into
  // context after the caller explicitly requested file delivery.
  const { structuredContent, ...rest } = result
  return { ...rest, content: [{ type: 'text', text: destination }, ...result.content.filter(block => block.type !== 'text')] }
}

export function withToolOutput(handler, { hosted = false } = {}) {
  return async request => {
    const supplied = request.params.arguments
    if (!supplied || typeof supplied !== 'object' || !Object.hasOwn(supplied, 'output')) return handler(request)
    const { output, ...args } = supplied
    let destination
    try {
      destination = outputPath(output)
      if (hosted && destination) throw new Error(`Cannot write output ${JSON.stringify(output)}: hosted MCP has no access to the caller's filesystem; use the local MCP for file output`)
    } catch (error) { return outputFailure(error) }
    const deferred = request.params.name === 'view' && !args.overview && !args.check && destination
    let delivered = false
    const deliverToolOutput = destination && request.params.name === 'inbox'
      ? async result => { delivered = true; return outputResult(result, destination) }
      : undefined
    const result = await handler({ ...request, deliverToolOutput, params: { ...request.params,
      arguments: deferred ? { ...args, output: destination } : args } })
    return deferred || delivered ? result : outputResult(result, destination, {
      allowErrorOutput: isCompletedFailingDeckCheck(request.params.name, args, result),
    })
  }
}
