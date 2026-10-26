import { posix } from 'node:path'

export function injectPresentationSwitch(html, href, label) {
  const control = `<a class="presentation-mode-switch" href="${href}" style="position:fixed;top:12px;left:12px;z-index:10000">${label}</a>`
  const body = html.toLowerCase().lastIndexOf('</body>')
  return body === -1 ? `${html}${control}` : `${html.slice(0, body)}${control}${html.slice(body)}`
}

/** Same file in the reader, with no identity-bearing query in the link. */
export function injectFileAppSwitch(html, file, courseId) {
  const start = '<!--tlda-file-app-switch-->', end = '<!--/tlda-file-app-switch-->'
  const previous = new RegExp(`${start}[\\s\\S]*?${end}`, 'g')
  const source = html.replace(previous, '')
  const query = new URLSearchParams({ location: file, course: courseId })
  const href = `${posix.relative(posix.dirname(file), 'app.html')}?${query}`.replace(/&/g, '&amp;')
  const control = injectPresentationSwitch('', href, 'App')
  const script = `<script data-tlda-file-app-switch>
(()=>{const a=document.currentScript.previousElementSibling;const params=new URLSearchParams(location.search);
if(params.has('_tldaShape')){a.hidden=true;return;}
const course=params.get('course');if(course){const url=new URL(a.href);url.searchParams.set('course',course);a.href=url.href;}})();
</script>`
  const at = source.toLowerCase().lastIndexOf('</body>')
  const addition = `${start}${control}${script}${end}`
  return at < 0 ? source + addition : source.slice(0, at) + addition + source.slice(at)
}
