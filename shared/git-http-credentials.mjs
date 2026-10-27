function httpUrl(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return null
  try { return new URL(value) } catch { return null }
}

export function credentialFreeGitUrl(value) {
  if (typeof value !== 'string') return value
  let url
  try { url = new URL(value) } catch { return value }
  if (!url.username && !url.password) return value
  url.username = ''
  url.password = ''
  return url.href
}

export function sourceOperationGitOptions(target, operation, teaching = {}, options = {}) {
  const url = httpUrl(credentialFreeGitUrl(target))
  if (!url) return options
  const env = { ...(options.env || process.env) }
  let count = Number(env.GIT_CONFIG_COUNT || 0)
  if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid Git environment configuration count')
  const headers = [`X-Tlda-Source-Operation: ${operation || 'unknown'}`]
  if (teaching.override === true) headers.push('X-Tlda-Teaching-Override: true')
  if (teaching.messageId !== undefined) {
    if (typeof teaching.messageId !== 'string' || !/^[1-9]\d*$/.test(teaching.messageId)) throw new Error('invalid teaching message ID for source push')
    headers.push(`X-Tlda-Teaching-Message-Id: ${teaching.messageId}`)
  }
  for (const header of headers) {
    env[`GIT_CONFIG_KEY_${count}`] = `http.${url.href}.extraHeader`
    env[`GIT_CONFIG_VALUE_${count++}`] = header
  }
  env.GIT_CONFIG_COUNT = String(count)
  return { ...options, env }
}

/** Keep transport credentials in this Git child's environment, never its argv. */
export function gitHttpInvocation(args, options = {}) {
  const headers = new Map()
  const network = args.some(arg => ['push', 'fetch', 'ls-remote', 'clone'].includes(arg))
  const cleanArgs = args.map(arg => {
    const url = httpUrl(arg)
    if (!url || (!url.username && !url.password)) return arg
    const credentials = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`
    const clean = credentialFreeGitUrl(arg)
    if (network) headers.set(clean, `Authorization: Basic ${Buffer.from(credentials).toString('base64')}`)
    return clean
  })
  if (!headers.size) return { args: cleanArgs, options }
  const env = { ...(options.env || process.env) }
  // Curl tracing can print the Basic header even though the URL is clean.
  // This applies only to children receiving this invocation's credentials.
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_TRACE') || key === 'GIT_CURL_VERBOSE') delete env[key]
  }
  let count = Number(env.GIT_CONFIG_COUNT || 0)
  if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid Git environment configuration count')
  for (const [url, header] of headers) {
    // Git matches this URL scope to the project and its HTTP service paths.
    env[`GIT_CONFIG_KEY_${count}`] = `http.${url}.extraHeader`
    env[`GIT_CONFIG_VALUE_${count}`] = header
    count++
    // A discovery redirect can change the base used by the later RPC while
    // Git reapplies this original URL's custom header to that new endpoint.
    env[`GIT_CONFIG_KEY_${count}`] = `http.${url}.followRedirects`
    env[`GIT_CONFIG_VALUE_${count}`] = 'false'
    count++
  }
  env.GIT_CONFIG_COUNT = String(count)
  return { args: cleanArgs, options: { ...options, env } }
}
