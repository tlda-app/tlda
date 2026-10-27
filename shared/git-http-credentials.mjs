function httpUrl(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return null
  try { return new URL(value) } catch { return null }
}

export function credentialFreeGitUrl(value) {
  const url = httpUrl(value)
  if (!url || (!url.username && !url.password)) return value
  url.username = ''
  url.password = ''
  return url.href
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
  let count = Number(env.GIT_CONFIG_COUNT || 0)
  if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid Git environment configuration count')
  for (const [url, header] of headers) {
    // Git matches this URL scope to the project and its HTTP service paths.
    env[`GIT_CONFIG_KEY_${count}`] = `http.${url}.extraHeader`
    env[`GIT_CONFIG_VALUE_${count}`] = header
    count++
  }
  env.GIT_CONFIG_COUNT = String(count)
  return { args: cleanArgs, options: { ...options, env } }
}
