import { posix } from 'node:path'
import { appLinkAccessScript } from './app-link-access.mjs'
import { lastBodyCloseIndex } from './html-body.mjs'

export function injectPresentationSwitch(html, href, label, { appReaderMode = null } = {}) {
  const control = `<a class="presentation-mode-switch" href="${href}"${appReaderMode ? ' hidden' : ''} style="position:fixed;top:12px;left:12px;z-index:10000">${label}</a>${appReaderMode ? appLinkAccessScript(appReaderMode) : ''}`
  const body = lastBodyCloseIndex(html)
  return body === -1 ? `${html}${control}` : `${html.slice(0, body)}${control}${html.slice(body)}`
}

/** Same file in the reader, with no identity-bearing query in the link. */
export function injectFileAppSwitch(html, file, courseId) {
  const start = '<!--tlda-file-app-switch-->', end = '<!--/tlda-file-app-switch-->'
  const previous = new RegExp(`${start}[\\s\\S]*?${end}`, 'g')
  const source = html.replace(previous, '')
  const query = new URLSearchParams({ location: file, course: courseId })
  const href = `${posix.relative(posix.dirname(file), 'app.html')}?${query}`.replace(/&/g, '&amp;')
  const control = injectPresentationSwitch('', href, 'App', { appReaderMode: 'files' })
  const at = lastBodyCloseIndex(source)
  const addition = `${start}${control}${end}`
  return at < 0 ? source + addition : source.slice(0, at) + addition + source.slice(at)
}
