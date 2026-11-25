import { STORE_HTTP } from './activeConfig'
import { appendToken } from './authToken'

export const requestReading: typeof fetch = (path, options) => fetch(appendToken(STORE_HTTP.replace(/\/$/, '') + path), options)
