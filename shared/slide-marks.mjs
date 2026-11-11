// What each laid-over mark on a slide touches, read in the deck document
// where the slide is laid out: its gesture, the words under it (for a
// horizontal line, whether it underlines or strikes through them), the
// figures it is on, and its box in the slide's authored px.
//
// It runs inside the deck page, in two places: the viewer capture's bridge
// (server/lib/html-injector.mjs inlines its source) and the headless runner
// (cli/lib/deck-capture.mjs evaluates its source in the deck frame). It is
// written in ES5 with no outside references so its source runs as is in both.
// KaTeX and MathJax keep a hidden MathML copy of each formula; only the
// visible one is read, or every symbol is read twice.

export function readSlideMarks(section) {
  var marks = Array.prototype.slice.call(section.querySelectorAll(':scope > svg.tlda-annotation-overlay g.tlda-mark'));
  if (!marks.length) return [];
  var words = [];
  var walker = document.createTreeWalker(section, NodeFilter.SHOW_TEXT, {
    acceptNode: function(n) {
      return (!n.nodeValue.trim() || (n.parentElement && n.parentElement.closest('svg.tlda-annotation-overlay, script, style, .katex-mathml, mjx-assistive-mml, .MJX_Assistive_MathML')))
        ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
    },
  });
  var range = document.createRange();
  for (var n = walker.nextNode(); n; n = walker.nextNode()) {
    var re = /\S+/g;
    var m;
    while ((m = re.exec(n.nodeValue))) {
      range.setStart(n, m.index);
      range.setEnd(n, m.index + m[0].length);
      var r = range.getBoundingClientRect();
      if (r.width && r.height) words.push({ text: m[0], left: r.left, right: r.right, top: r.top, bottom: r.bottom });
    }
  }
  var sr = section.getBoundingClientRect();
  var scale = section.offsetWidth ? sr.width / section.offsetWidth : 1;
  var figures = Array.prototype.slice.call(section.querySelectorAll('img, svg, canvas, video, iframe')).filter(function(el) {
    return !el.closest('svg.tlda-annotation-overlay') && !(el.tagName.toLowerCase() === 'svg' && el.parentElement && el.parentElement.closest('svg'));
  }).map(function(el) { return { el: el, r: el.getBoundingClientRect() }; }).filter(function(f) {
    return f.r.width > 40 * scale && f.r.height > 40 * scale;
  });
  return marks.map(function(g) {
    var box = g.getBoundingClientRect();
    var base = { id: g.dataset.mark, kind: g.dataset.kind, color: g.dataset.color };
    if (g.dataset.written) base.written = g.dataset.written;
    if (!box.width && !box.height) { base.gesture = g.dataset.gesture; base.empty = true; base.words = ''; return base; }
    var gesture = g.dataset.gesture;
    var hit;
    if (gesture === 'horizontal line') {
      var y = (box.top + box.bottom) / 2;
      var over = words.filter(function(w) { return w.right > box.left && w.left < box.right; });
      var through = over.filter(function(w) { return y > w.top + (w.bottom - w.top) * 0.3 && y < w.bottom - (w.bottom - w.top) * 0.2; });
      var under = over.filter(function(w) { return y >= w.bottom - (w.bottom - w.top) * 0.2 && y < w.bottom + 30 * scale; });
      if (through.length && through.length >= under.length) { hit = through; gesture = 'strikes through'; }
      else if (under.length) { hit = under; gesture = 'underlines'; }
      else hit = [];
    } else {
      var pad = 6 * scale;
      hit = words.filter(function(w) { return w.right > box.left - pad && w.left < box.right + pad && w.bottom > box.top - pad && w.top < box.bottom + pad; });
    }
    var onFigures = [];
    figures.forEach(function(f, i) {
      if (f.r.right > box.left && f.r.left < box.right && f.r.bottom > box.top && f.r.top < box.bottom) {
        var alt = f.el.getAttribute('alt');
        onFigures.push('figure ' + (i + 1) + ' of ' + figures.length + (alt ? ' (' + alt.slice(0, 60) + ')' : ''));
      }
    });
    base.gesture = gesture;
    base.words = hit.map(function(w) { return w.text; }).join(' ').slice(0, 160);
    if (onFigures.length) base.figures = onFigures;
    base.box = { x: Math.round((box.left - sr.left) / scale), y: Math.round((box.top - sr.top) / scale), w: Math.round(box.width / scale), h: Math.round(box.height / scale) };
    return base;
  });
}
