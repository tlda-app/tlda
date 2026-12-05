/**
 * Injects a bridge script into HTML pages served for html-format tlda projects.
 * The bridge:
 *   - Strips Quarto sidebar/nav for clean embedding
 *   - Reports document height to parent via postMessage
 *   - Observes DOM mutations to re-report height (e.g. webR cell expansion)
 *   - Reads _tldaShape query param to identify itself
 *   - Processes WebR cells: hides echo:false/include:false, strips #| directives
 *   - Dark mode via CSS invert with semantic color preservation
 */


// Document health, reported to /api/log and to the parent as `tlda-doc-health`.
// Catches a throw, and the silent non-render an error handler cannot see: an
// undefined macro is literal text with a clean console, but KaTeX leaves
// `.katex-error` in the DOM, and a non-KaTeX render leaves `mjx-merror`.
//
// Probes are three-valued. `absent` must never collapse into `ok`, or a page
// with no maths reads as a page whose maths works.
// Transport and envelope copy src/crashBeacon.ts; keep them in step.
import { privatePageCaptureScript } from './private-page-capture.mjs'
import { fitMarkdownFenceScrollRange, markdownFenceWheelX, overflowingCodeFence, scrollMarkdownFence } from '../../shared/markdown-fence-wheel.mjs'
import { OVERLAY_SVG_ATTRIBUTES, OVERLAY_SVG_ELEMENTS } from '../../shared/overlay-svg.mjs'
import { EMBEDDED_PAGE_CHROME_CSS } from '../../shared/html-snapshot-resources.mjs'
import { readSlideMarks } from '../../shared/slide-marks.mjs'
import { deferLiveRUntilRun } from './live-r-on-demand.mjs'
import { foldHiddenOnlySlides } from './slides-parser.mjs'
import { lastBodyCloseIndex } from './html-body.mjs'
import { DECK_STEP_CUE_RUNTIME_JS, SLIDE_STEP_CUE_STYLE } from './deck-step-cue.mjs'

const FAULT_BEACON_SCRIPT = `
<script>
(function () {
  var MAX_FIELD = 2000;
  var params = new URLSearchParams(window.location.search);
  var shapeId = params.get('_tldaShape') || '';

  function clip(value) {
    if (value === undefined || value === null) return undefined;
    var s = typeof value === 'string' ? value : String(value);
    if (!s) return undefined;
    return s.length > MAX_FIELD ? s.slice(0, MAX_FIELD) + '…[+' + (s.length - MAX_FIELD) + ']' : s;
  }

  // A published page framed by its reader reports to the back end the reader
  // is configured with, never to the page's own host; with no back end
  // configured the report goes to the console. A served page uses its server.
  function endpoint() {
    try {
      var config = window.parent !== window && window.parent.__TLDA_CONFIG__;
      if (config && config.pages === 'files') return config.database && config.database.http ? config.database.http + '/api/log' : null;
    } catch (e) {
      // A cross-origin parent is not a reader of this page.
    }
    return '/api/log';
  }

  // sendBeacon survives a dying page; keepalive fetch is the fallback. A
  // cross-origin beacon must carry a CORS-safelisted type, so it goes as text.
  function send(ns, msg, data) {
    var payload = {
      ts: new Date().toISOString(),
      level: 'error',
      ns: ns,
      msg: msg,
      data: Object.assign({
        url: location.href,
        shapeId: shapeId,
        userAgent: navigator.userAgent,
        online: navigator.onLine,
        embedded: window.parent !== window,
      }, data),
    };
    try {
      var body = JSON.stringify(payload);
      var url = endpoint();
      if (!url) { console.error('[doc-health]', payload); return; }
      var type = /^https?:/.test(url) ? 'text/plain' : 'application/json';
      if (navigator.sendBeacon &&
          navigator.sendBeacon(url, new Blob([body], { type: type }))) return;
      fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': type },
        body: body,
        keepalive: true,
      }).catch(function () {
        // Nowhere left to report a failed report, and rethrowing would be
        // caught by the rejection handler below and posted, which loops.
      });
    } catch (e) {
      // Circular payload, or no Blob. Called FROM the error handlers, so a
      // throw here re-enters them and buries the original fault.
    }
  }

  function tell(report) {
    try {
      window.parent.postMessage({ type: 'tlda-doc-health', shapeId: shapeId, report: report }, '*');
    } catch (e) {
      // Served standalone, so no parent is listening. Supported, not a fault:
      // the report has already gone to /api/log.
    }
  }

  // KaTeX render errors, caught at render time inside the wrapper. This runs in
  // <head> before the page's own math block, so it installs first and Quarto's
  // hardcoded non-throwing loop renders through it. Setting throwOnError here
  // turns a silent literal-text render into a throw the catch reports — the
  // throw is the signal. It never looks at the page.
  var katexReported = {};
  function reportKatexError(tex, err) {
    try {
      var detail = clip(err && err.message);
      if (!detail) return;
      // One report per distinct error per page load: a single broken macro
      // used fifty times is one defect, not fifty cards.
      if (katexReported[detail]) return;
      katexReported[detail] = true;
      send('katex-error', 'KaTeX render error', {
        error: detail,
        tex: clip(tex),
      });
    } catch (e) {
      // Called FROM the render path, so a throw here re-enters the wrapper
      // and buries the original fault.
    }
  }

  function installKatexHook() {
    try {
      if (!window.katex || !window.katex.render || window.__tldaKatexHooked) return false;
      var inner = window.katex.render.bind(window.katex);
      window.katex.render = function (tex, el, opts) {
        opts = opts || {};
        // Quarto hardcodes the non-throwing options in its own template and
        // the schema accepts only method+url, so this cannot be configuration.
        // Callers that set it explicitly keep their own value.
        if (opts.throwOnError === undefined || opts.throwOnError === false) opts.throwOnError = true;
        try {
          return inner(tex, el, opts);
        } catch (err) {
          reportKatexError(tex, err);
          // Paint what KaTeX would have painted had it not thrown: callers
          // and page layout see the same shape as a non-throwing render.
          try {
            var fallbackOpts = {};
            for (var k in opts) fallbackOpts[k] = opts[k];
            fallbackOpts.throwOnError = false;
            return inner(tex, el, fallbackOpts);
          } catch (e2) {
            return el;
          }
        }
      };
      window.__tldaKatexHooked = true;
      return true;
    } catch (e) {
      return false;
    }
  }

  // katex.min.js is deferred, so it may not exist yet when this head script
  // runs. Poll briefly; give up quietly if KaTeX never loads.
  (function waitForKatex(tries) {
    if (installKatexHook()) return;
    if (tries > 0) setTimeout(function () { waitForKatex(tries - 1); }, 250);
  })(40);
  window.__tldaKatexHookInstall = installKatexHook;

  window.addEventListener('error', function (event) {
    try {
      // 'error' also fires for failed subresources, where target is the element
      // rather than window. Unlike crashBeacon.ts these are kept — a macros.js
      // that 404s is the fault we are looking for — but under their own kind.
      var target = event.target;
      if (target && target !== window) {
        var src = target.src || target.href;
        if (!src) return;
        send('doc-fault', 'subresource failed to load', {
          kind: 'subresource',
          source: clip(src),
          tag: target.tagName,
        });
        if (target.tagName === 'IMG') scheduleImageCheck();
        return;
      }
      send('doc-fault', event.message || 'error', {
        kind: 'error',
        message: clip(event.message),
        stack: clip(event.error && event.error.stack),
        source: clip(event.filename),
        line: event.lineno,
        column: event.colno,
      });
    } catch (e) {
      // This IS the error handler: a throw here fires 'error' again and
      // recurses. Reading event.target cross-origin can throw.
    }
  }, true);

  window.addEventListener('unhandledrejection', function (event) {
    try {
      var reason = event.reason;
      send('doc-fault', 'unhandled rejection', {
        kind: 'unhandledrejection',
        message: clip((reason && reason.message) || reason),
        stack: clip(reason && reason.stack),
      });
    } catch (e) {
      // A rejection can carry a getter that throws when read, and throwing
      // here rejects again and re-enters this handler.
    }
  });

  function probeMath() {
    var rendered = document.querySelectorAll('.katex, mjx-container').length;
    var errored = document.querySelectorAll('.katex-error, mjx-merror').length;
    // Source delimiters still in the text mean the renderer never ran over
    // them. The backslash is a charcode, not an escape: this script rides
    // inside a template literal, so every backslash here is read twice and a
    // written escape ships wrong while looking right.
    var BS = String.fromCharCode(92);
    var body = document.body ? (document.body.innerText || '') : '';
    var residue = (body.split(BS + '(').length - 1) + (body.split(BS + '[').length - 1);

    if (errored > 0) {
      var sample = document.querySelector('.katex-error, mjx-merror');
      return {
        state: 'broken',
        why: 'math rendered with errors',
        errored: errored,
        rendered: rendered,
        // KaTeX's title names the undefined control sequence; the count alone
        // does not tell a reader what to fix.
        detail: clip(sample && (sample.getAttribute('title') || sample.textContent)),
      };
    }
    if (rendered === 0 && residue > 0) {
      return { state: 'broken', why: 'math present but nothing rendered it', residue: residue, rendered: 0 };
    }
    if (rendered === 0) return { state: 'absent', why: 'no math on this page' };
    return {
      state: 'ok',
      rendered: rendered,
      engine: window.katex ? 'katex' : 'unknown',
      macros: window.__tldaKatexMacros ? Object.keys(window.__tldaKatexMacros).length : 0,
    };
  }

  function probeWebR() {
    // The markers are a div with id webr-N and class exercise-cell, beside a
    // script of type webr-N-contents. Match those and nothing broader:
    // .cell-code .sourceCode is every static code listing on every Quarto page.
    //
    // No backticks in this comment — it lives inside a template literal, and one
    // backtick closes it and takes the module down.
    var cells = document.querySelectorAll('div.exercise-cell[id^="webr-"]');
    if (cells.length === 0) return { state: 'absent', why: 'no webR cells on this page' };
    // The div ships EMPTY and the runtime mounts into it, so liveness is
    // readable from the DOM alone: no children means a student cannot run it.
    var live = 0;
    for (var i = 0; i < cells.length; i++) if (cells[i].childElementCount > 0) live++;
    if (live === 0) return { state: 'broken', why: 'webR never mounted any cell', cells: cells.length, live: 0 };
    if (live < cells.length) {
      return { state: 'broken', why: 'some webR cells never mounted', cells: cells.length, live: live };
    }
    return { state: 'ok', cells: cells.length, live: live };
  }

  function probeReveal() {
    if (!document.querySelector('.reveal')) return { state: 'absent', why: 'not a deck' };
    if (!window.Reveal || typeof window.Reveal.isReady !== 'function' || !window.Reveal.isReady()) {
      return { state: 'broken', why: 'reveal never initialised' };
    }
    return { state: 'ok', slides: document.querySelectorAll('.reveal .slides section').length };
  }

  function requestedImages() {
    return Array.from(document.querySelectorAll('img')).filter(function (img) {
      // Reveal keeps future pictures in data-src. They have not failed: the
      // browser has not been asked to load them yet.
      return !!(img.currentSrc || img.getAttribute('src'));
    });
  }

  function failedImage(img) { return img.complete && img.naturalWidth === 0; }

  function probeImages() {
    var images = requestedImages();
    var failed = images.filter(failedImage).length;
    var pending = images.filter(function (img) { return !img.complete; }).length;
    return {
      state: failed ? 'broken' : pending ? 'pending' : images.length ? 'ok' : 'absent',
      why: failed ? failed + ' images failed to load' : pending ? 'images are still loading' : undefined,
      failed: failed,
      pending: pending,
      loaded: images.length - failed - pending,
    };
  }

  var imageCheckTimer = null;
  function scheduleImageCheck() {
    // Initial failures are included in the existing after-load health check.
    // Do not diagnose Reveal or math before their startup has finished.
    if (document.readyState !== 'complete') return;
    if (imageCheckTimer !== null) return;
    imageCheckTimer = setTimeout(function () {
      imageCheckTimer = null;
      check();
    }, 150);
  }

  function retryFailedImages() {
    requestedImages().filter(failedImage).forEach(function (img) {
      // Keep the current document, its Reveal state and the canvas overlay.
      // A fresh request for this failed resource must not reload the iframe.
      var url = new URL(img.currentSrc || img.src, location.href);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
      url.searchParams.set('_tldaImageRetry', String(Date.now()));
      // currentSrc may have come from srcset. Keep its chosen resource on this
      // retry so the unchanged srcset cannot select the failed request again.
      var picture = img.closest('picture');
      if (picture) picture.querySelectorAll('source[srcset]').forEach(function (source) {
        source.removeAttribute('srcset');
      });
      img.removeAttribute('srcset');
      img.addEventListener('load', scheduleImageCheck, { once: true });
      img.addEventListener('error', scheduleImageCheck, { once: true });
      img.src = url.href;
    });
    check();
  }

  window.addEventListener('message', function (event) {
    if (window.parent === window || event.source !== window.parent) return;
    if (event.data && event.data.type === 'tlda-retry-images') retryFailedImages();
    if (event.data && event.data.type === 'tlda-request-doc-health') check();
  });

  // Without this a throwing probe takes check() down: no report, no badge, and
  // a page that reads as healthy. 'unknown' never folds into 'ok'.
  function attempt(name, probe) {
    try {
      return probe();
    } catch (e) {
      return { state: 'unknown', why: 'the ' + name + ' check could not run', error: clip(e && e.message) };
    }
  }

  function check() {
    var report = {
      math: attempt('math', probeMath),
      webr: attempt('webR', probeWebR),
      reveal: attempt('reveal', probeReveal),
      images: attempt('images', probeImages),
    };
    var names = ['math', 'webr', 'reveal', 'images'];
    var broken = names.filter(function (k) { return report[k].state === 'broken'; });
    var unknown = names.filter(function (k) { return report[k].state === 'unknown'; });
    report.broken = broken;
    report.unknown = unknown;
    // Reported either way: a check that only speaks when unhappy is
    // indistinguishable from one that never ran.
    tell(report);
    if (broken.length || unknown.length) {
      send('doc-capability',
        'document capability check: ' +
          (broken.length ? 'failed ' + broken.join(', ') : '') +
          (broken.length && unknown.length ? '; ' : '') +
          (unknown.length ? 'could not measure ' + unknown.join(', ') : ''),
        report);
    }
    return report;
  }

  // After load plus a settle window: KaTeX renders on a deferred pass and webR
  // mounts after its wasm load, so probing earlier reports every page broken.
  function schedule() { setTimeout(check, 1500); }
  if (document.readyState === 'complete') schedule();
  else window.addEventListener('load', schedule);

  // Reads the result out. Deliberately not a fault injector: a detector proved
  // against a failure it staged for itself was measured on a fixture.
  window.__tldaDocHealthCheck = check;
})();
</script>
`

// The link preview eye (src/previewEye.ts) inside rendered pages and decks.
// Frames do not load the app's stylesheet, so the eye's rules from
// src/shapes/fleet-chat.css travel inline.
const PREVIEW_EYE_CSS = [
  '.tlda-preview-eye{appearance:none;border:0;background:transparent;padding:0 2px;font-size:10px;line-height:1;cursor:pointer;opacity:0;transition:opacity 120ms ease;user-select:none;}',
  ".tlda-preview-eye::before{content:'\\1F441';}",
  ':hover>.tlda-preview-eye{opacity:0.55;}',
  '.tlda-preview-eye:hover{opacity:1;}',
  '@media (hover:none){.tlda-preview-eye{opacity:0.55;}}',
].join('\n')

// Bridge half of the eye. tldaPreviewEyes(selector, accept, open, close) puts
// an empty eye before each outermost link matching selector and accept, and
// calls open(link, 'hover'|'click') when the eye is rested on or clicked, and
// close(link, event) when the pointer leaves it. The parent decides whether a
// trigger opens under the reader's Link previews setting. The eye is a
// sibling, so the link's own click and pointerdown paths never see it.
export const PREVIEW_EYE_BRIDGE = `
  function tldaPreviewEyes(selector, accept, open, close) {
    var eyeClass = 'tlda-preview-eye';
    function insert(root) {
      if (!root || !root.querySelectorAll) return;
      var links = Array.prototype.slice.call(root.querySelectorAll(selector));
      if (root.matches && root.matches(selector)) links.unshift(root);
      for (var i = 0; i < links.length; i++) {
        var link = links[i];
        if (link.parentElement && link.parentElement.closest(selector)) continue;
        if (!accept(link)) continue;
        var prev = link.previousElementSibling;
        if (prev && prev.classList.contains(eyeClass)) continue;
        var eye = document.createElement('span');
        eye.className = eyeClass;
        eye.setAttribute('role', 'button');
        eye.setAttribute('aria-label', 'Preview');
        eye.setAttribute('title', 'Preview');
        link.parentNode.insertBefore(eye, link);
      }
    }
    function hit(target) {
      var eye = target && target.closest ? target.closest('.' + eyeClass) : null;
      var link = eye && eye.nextElementSibling;
      return link && link.matches(selector) ? { eye: eye, link: link } : null;
    }
    function start() {
      var style = document.createElement('style');
      style.textContent = ${JSON.stringify(PREVIEW_EYE_CSS)};
      (document.head || document.documentElement).appendChild(style);
      insert(document.body);
      new MutationObserver(function(records) {
        for (var r = 0; r < records.length; r++) {
          var added = records[r].addedNodes;
          for (var n = 0; n < added.length; n++) {
            if (added[n].nodeType === 1 && !added[n].classList.contains(eyeClass)) insert(added[n]);
          }
        }
      }).observe(document.body, { childList: true, subtree: true });
    }
    if (document.body) start();
    else document.addEventListener('DOMContentLoaded', start);
    document.addEventListener('mouseover', function(e) {
      var h = hit(e.target);
      if (!h || (e.relatedTarget && h.eye.contains(e.relatedTarget))) return;
      open(h.link, 'hover');
    }, true);
    document.addEventListener('mouseout', function(e) {
      var h = hit(e.target);
      if (!h || (e.relatedTarget && h.eye.contains(e.relatedTarget))) return;
      close(h.link, e);
    }, true);
    // No text selection or drag from the eye; the page's own pointerdown
    // report to the parent still runs.
    document.addEventListener('pointerdown', function(e) {
      if (hit(e.target)) e.preventDefault();
    }, true);
    document.addEventListener('click', function(e) {
      var h = hit(e.target);
      if (!h) return;
      e.preventDefault();
      open(h.link, 'click');
    }, true);
  }
`

const RENDERED_LINE_MEASUREMENT_BRIDGE = `
  // Installed by the Reveal bridge after init. Ordinary document rasters do
  // not request a fragment snapshot and retain their existing path.
  var tldaPrepareCaptureSnapshot = null;
  // Identity survives repeated state measurements in this document. A new DOM
  // element receives a different key, so layout position never invents a
  // replacement relationship.
  var tldaVisualIdentityMap = new WeakMap();
  var tldaVisualIdentityNext = 1;
  function tldaVisualIdentity(element) {
    if (!element) return null;
    var identity = tldaVisualIdentityMap.get(element);
    if (!identity) {
      identity = tldaVisualIdentityNext++;
      tldaVisualIdentityMap.set(element, identity);
    }
    return identity;
  }

  // The text an agent reads for a block, for a widened (chapter view) request only. KaTeX puts
  // every formula in the DOM three times -- MathML text, the TeX source in an annotation, and a
  // hidden visual copy -- so textContent runs them together ("E[X]=..x..." beside the TeX beside
  // "E[X]=x...", and an inline t reads "ttt"). A formula is read once, as its TeX source: $...$
  // inline, $$...$$ when it is display math. Everything else is its text, as before.
  function tldaReadableBlockText(el) {
    var out = '';
    var kids = el.childNodes || [];
    for (var kidIndex = 0; kidIndex < kids.length; kidIndex++) {
      var kid = kids[kidIndex];
      if (kid.nodeType === 3) { out += kid.textContent; continue; }
      if (kid.nodeType !== 1) continue;
      if (kid.classList && kid.classList.contains('katex') && kid.querySelector) {
        var annotation = kid.querySelector('annotation[encoding="application/x-tex"]');
        var tex = annotation ? (annotation.textContent || '').trim() : '';
        if (tex) {
          var isDisplay = !!(kid.closest && kid.closest('.katex-display, .math.display'));
          out += isDisplay ? '$$' + tex + '$$' : '$' + tex + '$';
          continue;
        }
      }
      out += tldaReadableBlockText(kid);
    }
    return out;
  }

  // Read once from the page by the capture driver, which checks the headings measured here against
  // the page's own headings by text: both sides must read a heading with the same reader, or a heading
  // that holds a formula ("Why Must X Be Nonnegative?") makes the two lists differ and the view refuse.
  window.__tldaReadableBlockText = tldaReadableBlockText;

  // The title of the callout that holds a closed (collapsed) block, without the screen-reader
  // word Quarto puts in front of it ("Note", "Warning"). Empty when the callout has no title.
  function tldaCalloutTitle(host) {
    var callout = host.closest ? host.closest('.callout') : null;
    var titleEl = callout && callout.querySelector ? callout.querySelector('.callout-title-container') : null;
    if (!titleEl) return '';
    var title = '';
    var kids = titleEl.childNodes || [];
    for (var kidIndex = 0; kidIndex < kids.length; kidIndex++) {
      var kid = kids[kidIndex];
      if (kid.nodeType === 1 && kid.classList && kid.classList.contains('screen-reader-only')) continue;
      title += kid.nodeType === 1 ? tldaReadableBlockText({ childNodes: [kid] }) : (kid.nodeType === 3 ? kid.textContent : '');
    }
    return title.replace(/\\s+/g, ' ').trim();
  }

  function tldaMeasureRenderedLines(candidatesSelector, includePictureLayout, includeLineBreaks, includeDiagnostics) {
    // In a Reveal deck after a scroll-view goto, section.present stays on the
    // title slide while the address moves; getCurrentSlide() reads the
    // addressed slide. Measure that first (the hidden!==root guard below keeps
    // its slide-level aria-hidden text measurable); present, then main/body,
    // preserve every non-deck path exactly.
    var addressed = null;
    try {
      if (typeof Reveal !== 'undefined' && Reveal.getCurrentSlide) {
        var slide = Reveal.getCurrentSlide();
        if (slide && slide.tagName === 'SECTION') addressed = slide;
      }
    } catch (e) { /* pre-init Reveal: fall through to present */ }
    var presentSlide = document.querySelector('.reveal .slides section.present');
    var revealSlide = addressed || presentSlide;
    var root = revealSlide ||
      document.querySelector('main') || document.body;
    var isRevealSlide = root === addressed || (root === presentSlide && root.classList && (
      root.classList.contains('slide') || root.classList.contains('quarto-title-block') || root.classList.contains('footnotes')
    ));
    if (isRevealSlide && root && typeof root.querySelectorAll === 'function') {
      var lazyMedia = root.querySelectorAll('img[data-src], video[data-src], source[data-src], iframe[data-src]');
      for (var lmi = 0; lmi < lazyMedia.length; lmi++) {
        var lm = lazyMedia[lmi];
        if (!lm.getAttribute('src') && lm.getAttribute('data-src')) lm.setAttribute('src', lm.getAttribute('data-src'));
      }
    }
    // Pictures still settle and activate addressed media through this bridge,
    // but consume no export diagnostics. Null means unmeasured, not clean.
    if (includeDiagnostics === false) return null;
    var blocks = [];
    // The default candidate set is the prose skeleton, and it is what every
    // deck walk gets: the walk passes no selector, so deck output is the same
    // blocks in the same order as before this parameter existed. A caller may
    // widen the set per request -- the chapter view asks for captions, tables
    // and display math alongside prose -- and every match comes back in the
    // one block shape below. The parameter is request-local; no caller reads
    // or writes any state outside its own call.
    var candidates = root.querySelectorAll(candidatesSelector || 'h1, h2, h3, h4, li, p');
    var widenedRequest = typeof candidatesSelector === 'string' && candidatesSelector !== '';
    var pictureLayoutRequest = includePictureLayout === true;
    var intrinsicGraphicText = 'svg,canvas,.modebar,.plotly-notifier';
    var intrinsicMathText = 'math,.katex,.MathJax,.MathJax_Display,mjx-container';
    var renderedMathSelector = '.katex-display, .katex, .math.display, .MathJax, .MathJax_Display, mjx-container, math';
    var displayMathSelector = '.katex-display, .math.display, .MathJax_Display, mjx-container[display="true"], math[display="block"]';
    var assistiveMathSelector = 'mjx-assistive-mml, .MJX_Assistive_MathML, .katex-mathml';
    /**
     * Whether a BR still breaks the line it sits on. A display of none removes an
     * element and its break from layout entirely; a hidden visibility and a
     * zero opacity only stop it being painted, and the break it causes is
     * still there. So this walks for a removed ancestor and deliberately does
     * not reuse the visibility test, which would discard real breaks.
     */
    function breaksLayoutLine(element) {
      for (var current = element; current; current = current.parentElement) {
        var style = getComputedStyle(current);
        if (!style) break;
        if (style.display === 'none' || style.contentVisibility === 'hidden') return false;
        if (current === document.documentElement) break;
      }
      return true;
    }

    function isVisibleLayoutElement(element) {
      for (var current = element; current; current = current.parentElement) {
        var currentStyle = getComputedStyle(current);
        var opacity = parseFloat(currentStyle.opacity);
        // MathJax and KaTeX insert visually clipped MathML for screen readers
        // beside their visible rendering. It remains in the accessibility
        // tree, but its text ranges are not visible slide content.
        if (current.matches && current.matches(assistiveMathSelector)) return false;
        if (currentStyle.display === 'none' || currentStyle.visibility === 'hidden' || currentStyle.visibility === 'collapse' || currentStyle.contentVisibility === 'hidden' || opacity === 0) return false;
        if (current === document.documentElement) break;
      }
      return true;
    }
    function isIntrinsicGraphicText(owner) {
      var graphic = owner.closest && owner.closest(intrinsicGraphicText);
      if (!graphic) return false;
      var math = owner.closest && owner.closest(intrinsicMathText);
      if (math && math.contains(graphic)) {
        // MathJax can render a separate equation as SVG. Its visible glyph
        // text is still slide text unless the equation is inside another
        // graphic, where it is an intrinsic label of that graphic.
        var outerGraphic = math.parentElement && math.parentElement.closest(intrinsicGraphicText);
        if (!outerGraphic) return false;
      }
      return true;
    }
    function visibleDomText(element, fragmentBoundary) {
      var values = [];
      var mathWithVisibleText = new Set();
      var walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      var node;
      while ((node = walker.nextNode())) {
        var owner = node.parentElement;
        var value = String(node.textContent || '').replace(/\\s+/g, ' ').trim();
        if (!value || !owner || isIntrinsicGraphicText(owner) || !isVisibleLayoutElement(owner)) continue;
        if (fragmentBoundary && owner.closest && owner.closest('.fragment.visible') !== fragmentBoundary) continue;
        var range = document.createRange();
        range.selectNodeContents(node);
        if (!Array.from(range.getClientRects()).some(function(rect) { return rect.width > 1 && rect.height > 1; })) continue;
        values.push(value);
        for (var current = owner; current; current = current.parentElement) {
          if (current.matches && current.matches(renderedMathSelector)) mathWithVisibleText.add(current);
          if (current === element) break;
        }
      }
      var mathNodes = (element.matches && element.matches(renderedMathSelector) ? [element] : [])
        .concat(Array.from(element.querySelectorAll(renderedMathSelector)));
      for (var mathIndex = 0; mathIndex < mathNodes.length; mathIndex++) {
        var math = mathNodes[mathIndex];
        if (!isVisibleLayoutElement(math) || mathWithVisibleText.has(math)) continue;
        if (fragmentBoundary && math.closest && math.closest('.fragment.visible') !== fragmentBoundary) continue;
        var outerMath = math.parentElement && math.parentElement.closest ? math.parentElement.closest(renderedMathSelector) : null;
        if (outerMath) continue;
        var outerGraphic = math.parentElement && math.parentElement.closest ? math.parentElement.closest(intrinsicGraphicText) : null;
        if (outerGraphic) continue;
        var mathRect = math.getBoundingClientRect ? math.getBoundingClientRect() : null;
        if (!mathRect || !(mathRect.width > 1 && mathRect.height > 1)
            || !Number.isFinite(mathRect.top) || !Number.isFinite(mathRect.bottom)) continue;
        values.push('[visible standalone math; rendered glyph text unavailable]');
      }
      return values.join(' ').replace(/\\s+/g, ' ').trim();
    }
    function visibleTextLayoutRects() {
      var rects = [];
      var mathWithVisibleText = new Set();
      var slideTitle = null;
      if (isRevealSlide) {
        // Quarto marks a slide's heading level on the Reveal section. Only a
        // direct heading at that level is the slide title; a titleless slide's
        // first body heading remains part of the picture-order measurement.
        var titleLevel = root.classList && root.classList.contains('quarto-title-block') ? '1' : null;
        for (var level = 1; !titleLevel && level <= 6; level++) {
          if (root.classList && root.classList.contains('level' + level)) titleLevel = String(level);
        }
        if (titleLevel) {
          var titleTag = 'H' + titleLevel;
          var directChildren = Array.from(root.children || []);
          for (var childIndex = 0; childIndex < directChildren.length; childIndex++) {
            if (String(directChildren[childIndex].tagName || '').toUpperCase() === titleTag) {
              slideTitle = directChildren[childIndex];
              break;
            }
          }
        }
      }
      function isSlideTitleText(owner) {
        for (var current = owner; current && current !== root; current = current.parentElement) {
          if (current === slideTitle) return true;
        }
        return false;
      }
      var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      var textNode;
      while ((textNode = walker.nextNode())) {
        var text = textNode.textContent || '';
        var owner = textNode.parentElement;
        // SVG is measured as a picture; its internal labels belong to that
        // image. Text siblings in an SVG-containing block still count. The
        // slide title is also excluded; body headings and captions still count.
        if (!/\\S/.test(text) || !owner || isSlideTitleText(owner)
            || (owner.closest && owner.closest('svg,canvas')) || !isVisibleLayoutElement(owner)) continue;
        var range = document.createRange();
        range.setStart(textNode, 0);
        range.setEnd(textNode, text.length);
        var visibleRects = Array.from(range.getClientRects()).filter(function(rect) {
          return rect.width > 1 && rect.height > 1 && Number.isFinite(rect.top) && Number.isFinite(rect.bottom);
        });
        visibleRects.forEach(function(rect) {
          rects.push({ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom });
        });
        if (visibleRects.length) {
          for (var current = owner; current; current = current.parentElement) {
            if (current.matches && current.matches(renderedMathSelector)) mathWithVisibleText.add(current);
            if (current === root) break;
          }
        }
      }
      // MathJax's SVG output can have no text node with a rendered range.
      // Its visible container box is the text bound in that case. Prefer one
      // outer math box and skip math SVGs when pictures are measured below.
      var mathNodes = root.querySelectorAll(renderedMathSelector);
      for (var mathIndex = 0; mathIndex < mathNodes.length; mathIndex++) {
        var math = mathNodes[mathIndex];
        if (isSlideTitleText(math) || !isVisibleLayoutElement(math) || mathWithVisibleText.has(math)) continue;
        var outerMath = math.parentElement && math.parentElement.closest ? math.parentElement.closest(renderedMathSelector) : null;
        if (outerMath && outerMath !== root) continue;
        var mathRect = math.getBoundingClientRect ? math.getBoundingClientRect() : null;
        if (mathRect && mathRect.width > 1 && mathRect.height > 1 && Number.isFinite(mathRect.top) && Number.isFinite(mathRect.bottom)) {
          rects.push({ left: mathRect.left, right: mathRect.right, top: mathRect.top, bottom: mathRect.bottom });
        }
      }
      return rects;
    }
    function outerInlineMathContainer(element, block) {
      if (element.closest && element.closest(displayMathSelector)) return null;
      if (block.matches && block.matches(displayMathSelector)) return null;
      var container = null;
      for (var current = element; current && current !== block; current = current.parentElement) {
        if (current.matches && current.matches(displayMathSelector)) return null;
        if (current.matches && current.matches(renderedMathSelector)) container = current;
      }
      return container;
    }
    for (var blockIndex = 0; blockIndex < candidates.length; blockIndex++) {
      var block = candidates[blockIndex];
      if (block.closest('svg') || block.querySelector('svg')) continue;
      // Display math written inside a paragraph or list item is part of that block's text now;
      // measuring it again as its own block would read the same equation twice.
      if (widenedRequest && block.matches && block.matches('.math.display') && block.parentElement && block.parentElement.closest(candidatesSelector)) continue;
      var style = getComputedStyle(block);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      var listItemHasOwnParagraph = false;
      if (pictureLayoutRequest && block.tagName === 'LI' && block.querySelectorAll) {
        listItemHasOwnParagraph = Array.from(block.querySelectorAll('p')).some(function(paragraph) {
          return paragraph.closest && paragraph.closest('li') === block;
        });
      }
      var words = [];
      // Inline fractions expose numerator and denominator text on separate baselines.
      // Use their outer inline box once per fragment, while leaving display math out.
      var inlineMathContainers = [];
      var inlineMathContainerSet = new Set();
      if (pictureLayoutRequest && block.querySelectorAll) {
        var mathCandidates = block.matches && block.matches(renderedMathSelector) ? [block] : [];
        mathCandidates = mathCandidates.concat(Array.from(block.querySelectorAll(renderedMathSelector)));
        for (var mathCandidateIndex = 0; mathCandidateIndex < mathCandidates.length; mathCandidateIndex++) {
          var mathContainer = outerInlineMathContainer(mathCandidates[mathCandidateIndex], block);
          if (!mathContainer || inlineMathContainerSet.has(mathContainer) || !isVisibleLayoutElement(mathContainer)) continue;
          if (block.tagName === 'LI') {
            var mathListItem = mathContainer.closest ? mathContainer.closest('li') : null;
            if (mathListItem && mathListItem !== block) continue;
            if (listItemHasOwnParagraph && mathContainer.closest && mathContainer.closest('p')) continue;
          }
          inlineMathContainerSet.add(mathContainer);
          inlineMathContainers.push(mathContainer);
        }
      }
      var measuredInlineMathContainers = new Set();
      function appendInlineMathWords(container) {
        if (!container || measuredInlineMathContainers.has(container)) return;
        measuredInlineMathContainers.add(container);
        var rects = Array.from(container.getClientRects ? container.getClientRects() : []).filter(function(rect) {
          return rect.width > 1 && rect.height > 1 && Number.isFinite(rect.top) && Number.isFinite(rect.bottom);
        });
        if (!rects.length && container.getBoundingClientRect) {
          var box = container.getBoundingClientRect();
          if (box && box.width > 1 && box.height > 1 && Number.isFinite(box.top) && Number.isFinite(box.bottom)) rects.push(box);
        }
        if (!rects.length) return;
        var mathText = visibleDomText(container) || '[inline math]';
        var mathSegment = typeof segmentOf === 'function' ? segmentOf(container) : 0;
        rects.forEach(function(rect) {
          words.push({ word: mathText, center: rect.top + rect.height / 2, height: rect.height, left: rect.left, segment: mathSegment });
        });
      }
      // Which authored segment each node sits in. A line partition alone cannot
      // tell an author's own line break from reflow: both put text on a second
      // baseline, and BR carries no text, so the walk below never sees it.
      // Number the segments between BR elements here, in document order, and
      // every word can say which one it came from. Document order is used
      // rather than a BR's own box, which is zero-width and not reliably
      // measurable.
      //
      // Only the deck measurement asks for this. The chapter view requests its
      // own candidate set with includeLineBreaks false, takes one range per
      // text node rather than per word, and has no use for the distinction, so
      // it pays for no second walk and its block shape is left exactly as it
      // was.
      var segmentByNode = new Map();
      var authoredSegments = 0;
      if (pictureLayoutRequest) {
        var segmentWalker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
        var segmentNode;
        while ((segmentNode = segmentWalker.nextNode())) {
          // Only elements carry tagName, so this needs no nodeType check.
          if (String(segmentNode.tagName || '').toUpperCase() === 'BR') {
            // A BR removed from layout breaks nothing. Counting it would open
            // a new segment across text that in fact reflowed, and the
            // boundary comparison would then exempt a real wrap. Paint-only
            // invisibility is different: a BR that is merely transparent or
            // visibility:hidden still occupies layout and still breaks the
            // line, so it counts. The test is participation in layout, not
            // visibility.
            if (breaksLayoutLine(segmentNode)) authoredSegments++;
            continue;
          }
          segmentByNode.set(segmentNode, authoredSegments);
        }
      }
      function segmentOf(target) {
        var found = segmentByNode.get(target);
        return Number.isInteger(found) ? found : 0;
      }
      var walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
      var node;
      while ((node = walker.nextNode())) {
        var hidden = node.parentElement ? node.parentElement.closest('[aria-hidden="true"]') : null;
        if (hidden && hidden !== root) continue;
        if (pictureLayoutRequest && node.parentElement) {
          var owner = node.parentElement;
          if (!isVisibleLayoutElement(owner)) continue;
          // Deck wrapping describes prose, not child bullets or the stacked
          // glyph rows used to typeset a display equation. Paragraphs measure
          // their own wraps; list items retain their bullet record without
          // duplicating the paragraph's line count.
          if (owner.closest && owner.closest(displayMathSelector)) continue;
          if (block.tagName === 'LI') {
            var ownerListItem = owner.closest ? owner.closest('li') : null;
            if (ownerListItem && ownerListItem !== block) continue;
            if (listItemHasOwnParagraph && owner.closest && owner.closest('p')) continue;
          }
          var ownerMath = owner.closest ? owner.closest(renderedMathSelector) : null;
          if (ownerMath) {
            var inlineMathContainer = outerInlineMathContainer(ownerMath, block);
            if (inlineMathContainer && inlineMathContainerSet.has(inlineMathContainer)) appendInlineMathWords(inlineMathContainer);
            continue;
          }
          if (owner.closest && owner.closest(displayMathSelector)) continue;
        }
        // Chapter views use readable block text, not wrapped word lines. One
        // Range per text node establishes the same visibility without paying
        // one layout query per word. Deck/export callers keep wrapped lines.
        var pattern = includeLineBreaks === false ? /\\S[\\s\\S]*/g : /\\S+/g;
        var match;
        while ((match = pattern.exec(node.textContent || ''))) {
          var range = document.createRange();
          range.setStart(node, match.index);
          range.setEnd(node, match.index + match[0].length);
          var rects = Array.from(range.getClientRects()).filter(function(rect) {
            return rect.width > 1 && rect.height > 1;
          });
          if (!rects.length) continue;
          words.push({
            word: match[0],
            center: rects[0].top + rects[0].height / 2,
            height: rects[0].height,
            left: rects[0].left,
            segment: segmentOf(node),
          });
        }
      }
      // Inline math reaches the word list out of reading order. KaTeX marks its
      // visible rendering aria-hidden and keeps its MathML for screen readers,
      // so every text node inside an equation is skipped by the walk above and
      // the container is collected by this trailing sweep instead -- after the
      // prose that surrounds it. Grouping alone would therefore report
      // "Does treated men give us enough power? n = 185" for a line that reads
      // "Does n = 185 treated men give us enough power?", and a producer told
      // to shorten that line could not find it on the slide. Each word carries
      // its own horizontal position, so ordering a line by that position
      // restores what the line actually reads, whenever its words were
      // appended.
      inlineMathContainers.forEach(appendInlineMathWords);
      var lines = [];
      words.forEach(function(word) {
        var line = lines.find(function(candidate) {
          return Math.abs(candidate.center - word.center) < word.height * 0.5;
        });
        if (!line) {
          line = { center: word.center, words: [] };
          lines.push(line);
        }
        line.words.push(word);
      });
      lines.forEach(function(line) {
        line.words.sort(function(a, b) {
          var left = Number.isFinite(a.left) ? a.left : 0;
          var right = Number.isFinite(b.left) ? b.left : 0;
          return left - right;
        });
      });
      // Lines are created in word-arrival order, which is not reading order:
      // every inline-math container arrives in the trailing sweep after all
      // prose, so a line made only of an equation is created after the line
      // below it. Order the lines by their own baseline before anything reads
      // them, so line 1 is the top line on the slide. Without this, an
      // equation alone above an authored break is emitted below the prose
      // that follows it, and the boundary test then calls the author's break
      // a wrap.
      //
      // Deck requests only, like the segment walk and reflowLines above. The
      // non-deck path keeps the order it has always emitted: its existing key
      // test fixes the shape of one example, not the ordering of every
      // request, so leaving the sort ungated would change a contract nothing
      // here measures.
      if (pictureLayoutRequest) lines.sort(function(a, b) { return a.center - b.center; });
      // Which line boundaries are reflow. A boundary is the author's own break
      // when the next line starts in a later authored segment than the one the
      // previous line ended in; otherwise the text ran past the edge and came
      // back on its own. A segment that both breaks and wraps reports the wrap,
      // because each boundary is judged separately.
      var reflowBoundaries = [];
      for (var lineIndex = 1; lineIndex < lines.length; lineIndex++) {
        var previousEnd = -1;
        var currentStart = Infinity;
        lines[lineIndex - 1].words.forEach(function(entry) {
          var segment = Number.isInteger(entry.segment) ? entry.segment : 0;
          if (segment > previousEnd) previousEnd = segment;
        });
        lines[lineIndex].words.forEach(function(entry) {
          var segment = Number.isInteger(entry.segment) ? entry.segment : 0;
          if (segment < currentStart) currentStart = segment;
        });
        if (currentStart <= previousEnd) reflowBoundaries.push(lineIndex);
      }
      // A block inside a closed (collapsed) callout has no layout box, so it has no rendered lines
      // and used to be dropped, though a reader can open the callout. A widened request keeps it,
      // marked with the callout it is closed in.
      var closedCallout = null;
      if (widenedRequest && !lines.length && block.closest) {
        var closedHost = block.closest('.callout-collapse');
        if (closedHost && getComputedStyle(closedHost).display === 'none') closedCallout = closedHost;
      }
      var visibleListItem = pictureLayoutRequest && block.tagName === 'LI'
        && !!String(block.textContent || '').trim() && isVisibleLayoutElement(block);
      var visibleDisplayMath = false;
      if (pictureLayoutRequest && !lines.length && isVisibleLayoutElement(block)) {
        var displayMathNodes = (block.matches && block.matches(displayMathSelector) ? [block] : [])
          .concat(block.querySelectorAll ? Array.from(block.querySelectorAll(displayMathSelector)) : []);
        visibleDisplayMath = displayMathNodes.some(function(mathNode) {
          if (!isVisibleLayoutElement(mathNode)) return false;
          if (block.tagName === 'LI') {
            var mathListItem = mathNode.closest ? mathNode.closest('li') : null;
            if (mathListItem && mathListItem !== block) return false;
            if (listItemHasOwnParagraph && mathNode.closest && mathNode.closest('p')) return false;
          }
          return !!visibleDomText(mathNode);
        });
      }
      if (lines.length || closedCallout || visibleListItem || visibleDisplayMath) {
        // A widened request (the chapter view passes a candidate selector;
        // the deck walk never does) gets two additions on the block shape:
        //   - tables join cells with " | " and rows with " / ", because a
        //     table's textContent concatenates cells with no separator and
        //     "AB12" is not a readable row (tables are never matched under
        //     the default set, so this can only fire for a widened request);
        //   - sourceLine (from the build's data-source-line stamp; null when
        //     unstamped, absence stated rather than guessed) and rect
        //     (viewport coordinates at measurement time, for region math on
        //     an unscrolled page).
        // A default request takes the exact object it always took: no new
        // keys, so deck measurement output is byte-identical field for
        // field, not merely compatible.
        var viewRequest = typeof candidatesSelector === 'string' && candidatesSelector !== '';
        var blockText = (pictureLayoutRequest
          ? visibleDomText(block)
          : (viewRequest ? tldaReadableBlockText(block) : (block.textContent || ''))).replace(/\\s+/g, ' ').trim();
        if (viewRequest && block.tagName === 'TABLE' && typeof block.querySelectorAll === 'function') {
          var rows = [];
          var trs = block.querySelectorAll('tr');
          for (var rowIndex = 0; rowIndex < trs.length; rowIndex++) {
            var cells = [];
            var tds = trs[rowIndex].querySelectorAll('th, td');
            for (var cellIndex = 0; cellIndex < tds.length; cellIndex++) {
              cells.push(tldaReadableBlockText(tds[cellIndex]).replace(/\\s+/g, ' ').trim());
            }
            rows.push(cells.join(' | '));
          }
          if (rows.length) blockText = rows.join(' / ');
        }
        var entry = {
          tag: block.tagName.toLowerCase(),
          id: block.id || null,
          text: blockText,
          lines: lines.map(function(line) {
            return line.words.map(function(entry) { return entry.word; }).join(' ');
          }),

        };
        // The index of each line that continues the previous one by reflow
        // rather than by an authored break. An empty array on a multi-line
        // block means every break was the author's. Deck requests only: the
        // chapter view's object keeps the keys it always had.
        if (pictureLayoutRequest) entry.reflowLines = reflowBoundaries;
        if (viewRequest) {
          var blockRect = block.getBoundingClientRect ? block.getBoundingClientRect() : null;
          var sourceLineAttr = block.getAttribute ? block.getAttribute('data-source-line') : null;
          var sourceLineNum = sourceLineAttr == null ? null : Number(sourceLineAttr);
          entry.sourceLine = Number.isInteger(sourceLineNum) ? sourceLineNum : null;
          entry.sourceFile = block.getAttribute ? block.getAttribute('data-source-file') : null;
          var endLineAttr = block.getAttribute ? block.getAttribute('data-source-end-line') : null;
          entry.sourceEndLine = endLineAttr == null ? entry.sourceLine : Number(endLineAttr);
          entry.domIndex = blockIndex;
          entry.rect = blockRect && !closedCallout ? { x: blockRect.left, y: blockRect.top, w: blockRect.width, h: blockRect.height } : null;
          if (closedCallout) {
            entry.closedCallout = { id: closedCallout.id || null, title: tldaCalloutTitle(closedCallout) };
          }
        }
        blocks.push(entry);
      }
    }
    var measurement = { url: window.location.href, title: document.title, blocks: blocks };
    if (pictureLayoutRequest) {
      measurement.visibleTextRects = visibleTextLayoutRects();
      // Delivery checks use rendered evidence only: source strings can sit in
      // comments, hidden chunks, or an unused helper. These are the actual
      // text fragments visible in this addressed state, after Reveal settled.
      var visibleTextFragments = [];
      var fragmentNodes = root.querySelectorAll('.fragment.visible');
      var slideRect = root.getBoundingClientRect();
      for (var fragmentIndex = 0; fragmentIndex < fragmentNodes.length; fragmentIndex++) {
        var fragment = fragmentNodes[fragmentIndex];
        // Measure each fragment's own text separately from visible nested
        // fragments, while keeping grouped Reveal steps together by index.
        if (!isVisibleLayoutElement(fragment)) continue;
        var fragmentText = visibleDomText(fragment, fragment);
        if (!fragmentText) continue;
        var fragmentAttr = fragment.getAttribute('data-fragment-index');
        visibleTextFragments.push({
          index: fragmentAttr == null ? 'auto:' + fragmentIndex : 'index:' + fragmentAttr,
          tag: (fragment.tagName || '').toLowerCase(),
          text: fragmentText,
        });
      }
      measurement.visibleTextFragments = visibleTextFragments;

      // Native heading weight is layout, not inline emphasis. Capture other
      // rendered bold text, including strong/b tags and explicit CSS weight.
      var boldText = [];
      var boldWalker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      var boldNode;
      while ((boldNode = boldWalker.nextNode())) {
        var boldOwner = boldNode.parentElement;
        var boldValue = String(boldNode.textContent || '').replace(/\\s+/g, ' ').trim();
        if (!boldValue || !boldOwner || (boldOwner.closest && boldOwner.closest('h1,h2,h3,h4,h5,h6,svg,.katex,.MathJax,mjx-container'))) continue;
        if (!isVisibleLayoutElement(boldOwner)) continue;
        var boldWeight = parseFloat(getComputedStyle(boldOwner).fontWeight);
        if (!Number.isFinite(boldWeight) || boldWeight < 600) continue;
        var boldRange = document.createRange();
        boldRange.selectNodeContents(boldNode);
        if (!Array.from(boldRange.getClientRects()).some(function(rect) { return rect.width > 1 && rect.height > 1; })) continue;
        boldText.push({ tag: (boldOwner.tagName || '').toLowerCase(), text: boldValue, weight: boldWeight });
      }
      measurement.boldText = boldText;

      var pictures = [];
      var pictureNodes = root.querySelectorAll('img, svg, canvas');
      var figureSelector = 'figure, .quarto-figure, .cell-output-display';
      var figureBoxes = (root.matches && root.matches(figureSelector) ? [root] : [])
        .concat(Array.from(root.querySelectorAll(figureSelector)));
      var figureBoxIndices = new Map(figureBoxes.map(function(box, index) { return [box, index + 1]; }));
      for (var pictureIndex = 0; pictureIndex < pictureNodes.length; pictureIndex++) {
        var picture = pictureNodes[pictureIndex];
        var tag = (picture.tagName || '').toLowerCase();
        // An embedded SVG (including KaTeX/MathJax glyphs) is part of its
        // enclosing picture or equation, not a separate picture box.
        if (picture.parentElement && picture.parentElement.closest && picture.parentElement.closest('svg')) continue;
        if (tag === 'svg' && picture.closest && picture.closest('.katex, .math, .MathJax, .MathJax_Display, mjx-container')) continue;
        if (!isVisibleLayoutElement(picture)) continue;
        var figureBox = picture.closest && picture.closest('figure, .quarto-figure, .cell-output-display');
        var pictureRect = picture.getBoundingClientRect ? picture.getBoundingClientRect() : null;
        if (!pictureRect || pictureRect.width < 2 || pictureRect.height < 2) continue;
        pictures.push({
          tag: tag,
          id: picture.id || null,
          alt: tag === 'img' && picture.getAttribute ? picture.getAttribute('alt') : null,
          kind: figureBox ? 'figure' : 'picture',
          figureIndex: figureBox ? figureBoxIndices.get(figureBox) : null,
          pictureIndex: pictureIndex + 1,
          elementIdentity: tldaVisualIdentity(figureBox || picture),
          layoutRect: {
            x: pictureRect.left - slideRect.left,
            y: pictureRect.top - slideRect.top,
            left: pictureRect.left,
            right: pictureRect.right,
            top: pictureRect.top,
            bottom: pictureRect.bottom,
            width: pictureRect.width,
            height: pictureRect.height,
          },
        });
      }
      measurement.pictures = pictures;

      // Scroll extents include hidden Reveal fragments. Measure the visible
      // text ranges and graphics in this settled state against the slide box.
      var visibleContentRects = measurement.visibleTextRects.concat(pictures.map(function(picture) {
        var rect = picture.layoutRect;
        return {
          left: slideRect.left + rect.x,
          right: slideRect.left + rect.x + rect.width,
          top: slideRect.top + rect.y,
          bottom: slideRect.top + rect.y + rect.height,
        };
      }));
      if (slideRect.width > 0 && slideRect.height > 0
          && [slideRect.left, slideRect.right, slideRect.top, slideRect.bottom].every(Number.isFinite)) {
        var overflowX = 0;
        visibleContentRects.forEach(function(rect) {
          overflowX = Math.max(overflowX, slideRect.left - rect.left, rect.right - slideRect.right);
        });
        measurement.overflowXPx = Math.max(0, overflowX);
      } else {
        measurement.overflowXPx = null;
      }

      // A plot's Reveal fragment may contain graphics only. Prose synchronized
      // with it belongs in a separate parallel fragment sequence. SVG/canvas
      // labels are intrinsic to the graphic and deliberately excluded here.
      var figureFragmentText = [];
      var visibleFragments = root.querySelectorAll('.fragment.visible');
      for (var figureFragmentIndex = 0; figureFragmentIndex < visibleFragments.length; figureFragmentIndex++) {
        var figureFragment = visibleFragments[figureFragmentIndex];
        var graphicSelector = 'img, svg, canvas';
        var graphics = (figureFragment.matches && figureFragment.matches(graphicSelector) ? [figureFragment] : [])
          .concat(Array.from(figureFragment.querySelectorAll(graphicSelector)));
        var hasVisibleGraphic = graphics.some(function(graphic) {
          if ((graphic.tagName || '').toLowerCase() === 'svg' && graphic.closest && graphic.closest('.katex, .math, .MathJax, .MathJax_Display, mjx-container')) return false;
          if (!isVisibleLayoutElement(graphic)) return false;
          var rect = graphic.getBoundingClientRect ? graphic.getBoundingClientRect() : null;
          return rect && rect.width > 1 && rect.height > 1;
        });
        if (!hasVisibleGraphic) continue;
        var fragmentText = visibleDomText(figureFragment);
        if (!fragmentText) continue;
        var figureFragmentAttr = figureFragment.getAttribute('data-fragment-index');
        figureFragmentText.push({
          index: figureFragmentAttr == null ? 'auto:' + figureFragmentIndex : 'index:' + figureFragmentAttr,
          text: fragmentText,
        });
      }
      measurement.figureFragmentText = figureFragmentText;
    }
    return measurement;
  }

  window.addEventListener('message', function(event) {
    if (event.data?.type !== 'tlda-measure-rendered-lines') return;
    var requestId = event.data.requestId || null;
    Promise.resolve(document.fonts?.ready).then(function() {
      requestAnimationFrame(function() {
        requestAnimationFrame(function() {
          var target = event.source || window.parent;
          target.postMessage({
            type: 'tlda-rendered-lines',
            shapeId: shapeId,
            requestId: requestId,
            measurement: tldaMeasureRenderedLines(
              typeof event.data.candidates === 'string' && event.data.candidates
                ? event.data.candidates
                : null,
              event.data.includePictureLayout === true,
              event.data.includeLineBreaks !== false,
              event.data.includeDiagnostics !== false,
            ),
          }, '*');
        });
      });
    });
  });

  // Figure serialization for the client-side linearizer. The app and the
  // deck often live on different origins (cross-origin asset server is the
  // shipped topology), so the parent cannot read pixels itself: the frame
  // serializes its own current-slide figures — static SVGs through canvas
  // to PNG, live canvases via toDataURL — and posts the data back. One
  // figure's failure is a note on that figure, never a failed roundtrip.
  function tldaRasterSvg(svg, width, height) {
    return new Promise(function(resolve, reject) {
      try {
        var clone = svg.cloneNode(true);
        clone.setAttribute('width', String(width));
        clone.setAttribute('height', String(height));
        var source = new XMLSerializer().serializeToString(clone);
        var url = URL.createObjectURL(new Blob([source], { type: 'image/svg+xml;charset=utf-8' }));
        var image = new Image();
        image.onload = function() {
          try {
            var canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            var ctx = canvas.getContext('2d');
            if (!ctx) { URL.revokeObjectURL(url); reject(new Error('no 2d context')); return; }
            ctx.drawImage(image, 0, 0, width, height);
            var png = canvas.toDataURL('image/png');
            URL.revokeObjectURL(url);
            resolve(png);
          } catch (e) { URL.revokeObjectURL(url); reject(e); }
        };
        image.onerror = function() { URL.revokeObjectURL(url); reject(new Error('SVG raster failed to load')); };
        image.src = url;
      } catch (e) { reject(e); }
    });
  }

  function tldaSerializeFigures() {
    var doc = document;
    // Same addressing as measurement: after a scroll-view goto,
    // section.present stays on the title slide while the address moves;
    // getCurrentSlide() reads the addressed slide.
    var addressed = null;
    try {
      if (typeof Reveal !== 'undefined' && Reveal.getCurrentSlide) {
        var current = Reveal.getCurrentSlide();
        if (current && current.tagName === 'SECTION') addressed = current;
      }
    } catch (e) { /* pre-init Reveal: fall through to present */ }
    var slide = addressed
      || doc.querySelector('.reveal .slides section.present')
      || doc.querySelector('.reveal .slides section');
    var renderedMathSelector = '.katex-display, .katex, .math.display, .MathJax, .MathJax_Display, mjx-container, math';
    function isVisibleFigureElement(element) {
      for (var current = element; current; current = current.parentElement) {
        var currentStyle = typeof getComputedStyle === 'function' ? getComputedStyle(current) : null;
        if (!currentStyle) break;
        var opacity = parseFloat(currentStyle.opacity);
        if (currentStyle.display === 'none' || currentStyle.visibility === 'hidden' || currentStyle.visibility === 'collapse' || currentStyle.contentVisibility === 'hidden' || opacity === 0) return false;
        if (current === doc.documentElement) break;
      }
      return true;
    }
    var found = slide ? slide.querySelectorAll('img, svg, canvas') : [];
    var nodes = Array.prototype.slice.call(found);
    var figures = [];
    var chain = Promise.resolve();
    nodes.forEach(function(node) {
      chain = chain.then(function() {
        if (!isVisibleFigureElement(node)) return null;
        var tag = (node.tagName || '').toLowerCase();
        if (tag === 'svg') {
          if (node.parentElement && node.parentElement.closest && node.parentElement.closest('svg')) return null;
          if (node.closest && node.closest(renderedMathSelector)) return null;
          var rect = node.getBoundingClientRect();
          var width = Math.max(1, Math.round(rect.width));
          var height = Math.max(1, Math.round(rect.height));
          if (rect.width < 2 || rect.height < 2) return null;
          return tldaRasterSvg(node, width, height).then(function(png) {
            figures.push({ kind: 'svg', png: png, width: width, height: height, note: null });
          }, function(e) {
            figures.push({ kind: 'svg', png: null, width: width, height: height,
              note: 'SVG did not raster: ' + (e && e.message ? e.message : String(e)) });
          });
        }
        if (tag === 'img') {
          var imgRect = node.getBoundingClientRect();
          var imgW = Math.max(1, Math.round(imgRect.width));
          var imgH = Math.max(1, Math.round(imgRect.height));
          if (imgRect.width < 2 || imgRect.height < 2) return null;
          try {
            var imgCanvas = doc.createElement('canvas');
            imgCanvas.width = imgW;
            imgCanvas.height = imgH;
            var imgCtx = imgCanvas.getContext('2d');
            if (!imgCtx) throw new Error('no 2d context');
            imgCtx.drawImage(node, 0, 0, imgW, imgH);
            figures.push({ kind: 'img', png: imgCanvas.toDataURL('image/png'), width: imgW, height: imgH, note: null });
          } catch (e) {
            var imgSrc = node.currentSrc || (node.getAttribute && (node.getAttribute('src') || node.getAttribute('data-src'))) || null;
            figures.push({ kind: 'img', png: imgSrc, width: imgW, height: imgH,
              note: imgSrc ? null : 'image unreadable: ' + (e && e.message ? e.message : String(e)) });
          }
          return null;
        }
        if (tag === 'canvas') {
          if (node.width < 2 || node.height < 2) return null;
          try {
            figures.push({ kind: 'canvas', png: node.toDataURL('image/png'),
              width: node.width, height: node.height, note: null });
          } catch (e) {
            figures.push({ kind: 'canvas', png: null, width: node.width, height: node.height,
              note: 'canvas unreadable (tainted or empty): ' + (e && e.message ? e.message : String(e)) });
          }
          return null;
        }
        return null;
      });
    });
    return chain.then(function() { return figures; });
  }

  window.addEventListener('message', function(event) {
    if (event.data?.type !== 'tlda-serialize-figures') return;
    var requestId = event.data.requestId || null;
    var target = event.source || window.parent;
    tldaSerializeFigures().then(function(figures) {
      target.postMessage({
        type: 'tlda-figures',
        shapeId: shapeId,
        requestId: requestId,
        figures: figures,
      }, '*');
    }, function(e) {
      target.postMessage({
        type: 'tlda-figures',
        shapeId: shapeId,
        requestId: requestId,
        figures: [],
        error: e && e.message ? e.message : String(e),
      }, '*');
    });
  });

  // ---- in-viewer slide rasterizer -------------------------------------------
  //
  // A capture in a viewer's window cannot take a native screenshot, so the
  // slide is drawn into an SVG image and from there onto a canvas. An SVG
  // image loads nothing from outside itself, so it carries everything the
  // slide's look depends on: the deck's own style sheets (so pseudo-element
  // bullets, list markers and fragment states render as in the deck), their
  // fonts and url() images inlined as data, and the slide inside a copy of
  // its ancestors' classes so descendant selectors still match. The first
  // version copied each element's computed style instead; it lost the fonts,
  // the pseudo-elements and the ground, and drew white slides with
  // overlapping lines (nsw-identification-nov03 slide 17, 2026-11-10).
  var tldaRasterAssets = null;

  function tldaFetchDataUrl(url, cache) {
    if (cache[url]) return cache[url];
    cache[url] = fetch(url, { credentials: 'same-origin' }).then(function(r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.blob();
    }).then(function(blob) {
      return new Promise(function(resolve, reject) {
        var reader = new FileReader();
        reader.onload = function() { resolve(reader.result); };
        reader.onerror = function() { reject(reader.error); };
        reader.readAsDataURL(blob);
      });
    }).catch(function() { return null; });
    return cache[url];
  }

  // Every url(...) in a CSS text, resolved against base and replaced by data.
  function tldaInlineCssUrls(css, base, cache) {
    var parts = [];
    var urls = [];
    var at = 0;
    for (;;) {
      var i = css.indexOf('url(', at);
      if (i < 0) break;
      var j = css.indexOf(')', i);
      if (j < 0) break;
      var raw = css.slice(i + 4, j).trim();
      var q = raw.charAt(0);
      if (q === '"' || q === "'") raw = raw.slice(1, -1);
      parts.push(css.slice(at, i));
      if (!raw || raw.indexOf('data:') === 0 || raw.charAt(0) === '#') {
        parts.push(css.slice(i, j + 1));
      } else {
        var abs;
        try { abs = new URL(raw, base).href; } catch (e) { abs = null; }
        parts.push(abs ? { url: abs } : css.slice(i, j + 1));
        if (abs) urls.push(abs);
      }
      at = j + 1;
    }
    parts.push(css.slice(at));
    return Promise.all(urls.map(function(u) { return tldaFetchDataUrl(u, cache); })).then(function() {
      return Promise.all(parts.map(function(p) {
        if (typeof p === 'string') return p;
        return tldaFetchDataUrl(p.url, cache).then(function(data) { return data ? 'url("' + data + '")' : 'url("' + p.url + '")'; });
      }));
    }).then(function(done) { return done.join(''); });
  }

  // The deck's style sheets as one CSS text with every url() inlined.
  // Computed once per document: the sheets and fonts do not change per slide.
  function tldaRasterCss() {
    if (tldaRasterAssets) return tldaRasterAssets;
    var cache = {};
    // A sheet's text with its @import rules expanded in place: an SVG image
    // loads no imports, and the deck's Roboto arrives through one (the
    // Quarto theme imports Google Fonts). A cross-origin sheet hides its
    // rules, so its text is fetched instead.
    function sheetText(sheet, href) {
      var base = href || sheet && sheet.href || document.baseURI;
      var rules = null;
      try { rules = sheet ? sheet.cssRules : null; } catch (e) { rules = null; }
      if (!rules) {
        if (!href && !(sheet && sheet.href)) return Promise.resolve('');
        return fetch(href || sheet.href).then(function(r) { return r.ok ? r.text() : ''; }).catch(function() { return ''; })
          .then(function(css) { return tldaInlineCssUrls(css, base, cache); });
      }
      return Promise.all(Array.prototype.map.call(rules, function(rule) {
        if (rule.type === 3) {
          var target = null;
          try { target = new URL(rule.href, base).href; } catch (e) { target = null; }
          var inner = null;
          var readable = false;
          try { inner = rule.styleSheet; readable = !!(inner && inner.cssRules); } catch (e) { readable = false; }
          return readable ? sheetText(inner, null) : sheetText(null, target);
        }
        return tldaInlineCssUrls(rule.cssText, base, cache);
      })).then(function(parts) { return parts.join('\\n'); });
    }
    tldaRasterAssets = Promise.all(Array.prototype.map.call(document.styleSheets, function(sheet) { return sheetText(sheet, null); }))
      .then(function(texts) { return texts.join('\\n'); });
    return tldaRasterAssets;
  }

  function tldaImageDataUrl(img) {
    try {
      var c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      c.getContext('2d').drawImage(img, 0, 0);
      return c.toDataURL('image/png');
    } catch (e) {
      return null;
    }
  }

  // Source stamps travel with the raster, in its coordinate system. This
  // keeps Library copy targets paired with the pixels they describe even
  // after the short-lived capture frame has been removed.
  function tldaRasterSourceBoxes(slide, w, h) {
    var base = slide.getBoundingClientRect();
    if (!(base.width > 0 && base.height > 0)) return [];
    var sx = slide.offsetWidth / base.width;
    var sy = slide.offsetHeight / base.height;
    return Array.from(slide.querySelectorAll('[data-source-line]')).flatMap(function(el) {
      var line = Number(el.getAttribute('data-source-line'));
      if (!(line > 0) || el.closest('.fragment:not(.visible), .notes, .discussion')) return [];
      var source = el.closest('[data-source-file]');
      var target = el.closest('figure, .quarto-figure, table') || el;
      var r = target.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) return [];
      var left = Math.max(0, (r.left - base.left) * sx / w);
      var top = Math.max(0, (r.top - base.top) * sy / h);
      var right = Math.min(1, (r.right - base.left) * sx / w);
      var bottom = Math.min(1, (r.bottom - base.top) * sy / h);
      if (!(right > left && bottom > top)) return [];
      return [{ file: source ? source.getAttribute('data-source-file') : null,
        line: line, endLine: Number(el.getAttribute('data-source-end-line')) || line,
        kind: target.tagName.toLowerCase(), left: left, top: top, width: right - left, height: bottom - top }];
    });
  }

  function tldaRasterizeCurrentSlide(opts) {
    var snapshot = null;
    if (opts && opts.expectedState !== undefined) {
      if (!tldaPrepareCaptureSnapshot) return Promise.reject(new Error('Requested PNG state is unsupported by this document'));
      try { snapshot = tldaPrepareCaptureSnapshot(opts.expectedState); }
      catch (err) { return Promise.reject(err); }
    }
    var slide = (window.Reveal && typeof window.Reveal.getCurrentSlide === 'function' && window.Reveal.getCurrentSlide())
      || document.querySelector('.reveal .slides section.present')
      || document.querySelector('.reveal .slides section');
    if (!slide) return Promise.reject(new Error('No active slide section to rasterize'));
    if (typeof slide.querySelectorAll === 'function') {
      var lazyEls = slide.querySelectorAll('img[data-src], video[data-src], source[data-src], iframe[data-src]');
      for (var li = 0; li < lazyEls.length; li++) {
        var le = lazyEls[li];
        if (!le.getAttribute('src') && le.getAttribute('data-src')) le.setAttribute('src', le.getAttribute('data-src'));
      }
    }
    return Promise.all([tldaRasterCss(), snapshot ? snapshot.ready : null]).then(function(prepared) {
      var css = prepared[0];
      // No asynchronous work between establishing the requested state and
      // freezing its geometry, source regions, marks and DOM below.
      var copiedState = snapshot ? snapshot.freeze() : null;
      if (snapshot) slide = snapshot.slide;
      var authoredW = Math.max(1, Math.ceil(slide.offsetWidth || 1290));
      var w = Math.max(authoredW, Math.ceil(slide.scrollWidth || 0));
      var h = Math.max(1, Math.ceil(Math.max(slide.offsetHeight, slide.scrollHeight) || 1000));
      var sRect = typeof slide.getBoundingClientRect === 'function' ? slide.getBoundingClientRect() : null;
      if (sRect && sRect.width > 0 && sRect.height > 0 && typeof slide.querySelectorAll === 'function') {
        var scaleX = authoredW / sRect.width;
        var scaleY = (slide.offsetHeight || sRect.height) / sRect.height;
        var contentNodes = slide.querySelectorAll('p, li, dd, dt, blockquote, figcaption, caption, h1, h2, h3, h4, h5, h6, pre, table, .math.display, mjx-container[display="true"], .katex-display, .callout, img, svg, canvas, video, figure, .cell-output-display');
        for (var ci = 0; ci < contentNodes.length; ci++) {
          var cn = contentNodes[ci];
          if (!cn || typeof cn.getBoundingClientRect !== 'function') continue;
          if (cn.closest && cn.closest('mjx-assistive-mml, .MJX_Assistive_MathML, .katex-mathml, .fragment:not(.visible)')) continue;
          var cnVisible = true;
          if (typeof getComputedStyle === 'function') {
            for (var cur = cn; cur && cur !== slide; cur = cur.parentElement) {
              var cs = getComputedStyle(cur);
              if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse' || cs.contentVisibility === 'hidden' || parseFloat(cs.opacity) === 0)) {
                cnVisible = false;
                break;
              }
            }
          }
          if (!cnVisible) continue;
          var cr = cn.getBoundingClientRect();
          if (cr && cr.width > 0 && cr.height > 0) {
            w = Math.max(w, Math.ceil((cr.right - sRect.left) * scaleX));
            h = Math.max(h, Math.ceil((cr.bottom - sRect.top) * scaleY));
          }
        }
      }
      // The ground: the viewer canvas's own colour when the walk found an
      // opaque one, else the deck theme's background (--r-background-color),
      // which is what the canvas takes on from the deck. The deck document
      // itself is transparent in deck mode, so neither comes from its boxes.
      var themeGround = getComputedStyle(document.documentElement).getPropertyValue('--r-background-color').trim();
      var ground = (opts && typeof opts.ground === 'string' && opts.ground) || themeGround || '#ffffff';
      var sourceBoxes = opts && opts.sourceBoxes ? tldaRasterSourceBoxes(slide, w, h) : [];
      var frozenMarks = snapshot ? readRasterMarks() : null;
      function readRasterMarks() {
        try { return tldaReadSlideMarks(slide); }
        catch (markErr) { return [{ kind: 'marks', color: 'all', gesture: 'could not be read (' + (markErr && markErr.message ? markErr.message : String(markErr)) + ')', words: '', written: '' }]; }
      }
      var clone = slide.cloneNode(true);
      var origEls = [slide].concat(Array.prototype.slice.call(slide.querySelectorAll('*')));
      var cloneEls = [clone].concat(Array.prototype.slice.call(clone.querySelectorAll('*')));
      var imageJobs = [];
      for (var i = 0; i < origEls.length && i < cloneEls.length; i++) {
        var orig = origEls[i];
        var copy = cloneEls[i];
        var tag = orig.tagName;
        if (tag === 'CANVAS') {
          try {
            var ci = document.createElement('img');
            ci.setAttribute('src', orig.toDataURL('image/png'));
            ci.setAttribute('style', 'width:' + orig.offsetWidth + 'px;height:' + orig.offsetHeight + 'px;' + (copy.getAttribute('style') || ''));
            ci.className = copy.className;
            if (copy.parentNode) copy.parentNode.replaceChild(ci, copy);
          } catch (e) { /* a tainted canvas stays as drawn: blank */ }
        } else if (tag === 'IMG') {
          var data = orig.complete && orig.naturalWidth > 0 ? tldaImageDataUrl(orig) : null;
          var imgUrl = orig.currentSrc || orig.src || (orig.getAttribute && (orig.getAttribute('src') || orig.getAttribute('data-src'))) || '';
          if (data) {
            copy.setAttribute('src', data);
            copy.removeAttribute('srcset');
          } else if (imgUrl) {
            (function(c, u) {
              imageJobs.push(fetch(u).then(function(r) { return r.ok ? r.blob() : null; }).then(function(b) {
                if (!b) return;
                return new Promise(function(res) { var fr = new FileReader(); fr.onload = function() { c.setAttribute('src', fr.result); c.removeAttribute('srcset'); res(); }; fr.readAsDataURL(b); });
              }).catch(function(err) {
                // An image the viewer cannot fetch would draw as nothing;
                // mark its place instead so the capture does not pass a gap
                // off as content.
                c.setAttribute('alt', 'image not loaded: ' + (err && err.message ? err.message : 'fetch failed'));
                c.setAttribute('style', (c.getAttribute('style') || '') + ';outline:2px dashed #888;');
              }));
            })(copy, imgUrl);
          }
        } else if (tag === 'IFRAME' || tag === 'VIDEO' || tag === 'OBJECT' || tag === 'EMBED') {
          // An embedded document cannot be drawn into an image. Say so in
          // its place rather than leave a blank that reads as content.
          var note = document.createElement('div');
          note.setAttribute('style', 'box-sizing:border-box;width:' + orig.offsetWidth + 'px;height:' + orig.offsetHeight + 'px;border:2px dashed #888;color:#666;font:16px sans-serif;display:flex;align-items:center;justify-content:center;text-align:center;');
          note.textContent = 'embedded ' + tag.toLowerCase() + ' (not drawn in a viewer capture)';
          if (copy.parentNode) copy.parentNode.replaceChild(note, copy);
        }
      }
      return Promise.all(imageJobs).then(function() {
        // Place the slide at the origin, at its authored layout width so prose
        // never reflows, while the outer root/SVG expands to w x h so wide
        // display math or tall content is never clipped.
        ['position', 'left', 'top', 'right', 'bottom', 'inset', 'margin', 'transform', 'width', 'height', 'display', 'opacity', 'visibility'].forEach(function(p) { clone.style.removeProperty(p); });
        clone.style.setProperty('position', 'relative', 'important');
        clone.style.setProperty('inset', 'auto', 'important');
        clone.style.setProperty('left', '0', 'important');
        clone.style.setProperty('top', '0', 'important');
        clone.style.setProperty('margin', '0', 'important');
        clone.style.setProperty('transform', 'none', 'important');
        clone.style.setProperty('width', authoredW + 'px', 'important');
        clone.style.setProperty('min-height', h + 'px', 'important');
        clone.style.setProperty('overflow', 'visible', 'important');
        clone.style.setProperty('display', 'block', 'important');
        clone.style.setProperty('opacity', '1', 'important');
        clone.style.setProperty('visibility', 'visible', 'important');
        // The slide's ancestors as plain boxes with the same classes, so the
        // deck's descendant selectors (.reveal .slides section ...) match.
        var node = clone;
        for (var el = slide.parentElement; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
          var box = document.createElement('div');
          if (el.className && typeof el.className === 'string') box.className = el.className;
          if (el.id) box.id = el.id;
          box.setAttribute('style', 'position:relative !important;inset:auto !important;left:0 !important;top:0 !important;margin:0 !important;padding:0 !important;transform:none !important;width:' + authoredW + 'px !important;height:auto !important;min-height:0 !important;overflow:visible !important;display:block !important;background:transparent !important;zoom:1 !important;');
          box.appendChild(node);
          node = box;
        }
        // Body-level inheritance (font, colour) that selectors on body supply.
        var bs = getComputedStyle(document.body);
        var root = document.createElement('div');
        root.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
        root.className = (document.documentElement.className || '') + ' ' + (document.body.className || '');
        root.setAttribute('style', 'width:' + w + 'px;height:' + h + 'px;overflow:hidden;background:transparent;font-family:' + bs.fontFamily.split('"').join("'") + ';font-size:' + bs.fontSize + ';color:' + bs.color + ';line-height:' + bs.lineHeight + ';');
        var style = document.createElement('style');
        style.textContent = css;
        root.appendChild(style);
        root.appendChild(node);
        var serialized = new XMLSerializer().serializeToString(root);
        var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '" viewBox="0 0 ' + w + ' ' + h + '">'
          + '<rect width="100%" height="100%" fill="' + String(ground).split('"').join('&quot;') + '"/>'
          + '<foreignObject x="0" y="0" width="' + w + '" height="' + h + '">' + serialized + '</foreignObject></svg>';
        var viewportW = Number(opts && opts.viewportW) || 1400;
        var dsf = Number(opts && opts.dsf) || 1;
        var pixelWidth = Number(opts && opts.pixelWidth);
        var scale = Number.isFinite(pixelWidth) && pixelWidth > 0
          ? pixelWidth / w : Math.min(1, viewportW / 1400) * dsf;
        var outW = Math.max(1, Math.ceil(w * scale));
        var outH = Math.max(1, Math.ceil(h * scale));
        // A data: URL, not a blob: URL: Chrome taints a canvas that draws a
        // foreignObject SVG from a blob, and a tainted canvas cannot export.
        var url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
        return new Promise(function(resolve, reject) {
          var img = new Image();
          img.onload = function() {
            try {
              if (snapshot) snapshot.assertOwned();
              var outCanvas = document.createElement('canvas');
              outCanvas.width = outW;
              outCanvas.height = outH;
              var ctx = outCanvas.getContext('2d');
              ctx.fillStyle = ground;
              ctx.fillRect(0, 0, outW, outH);
              ctx.drawImage(img, 0, 0, outW, outH);
              var dataUrl = outCanvas.toDataURL('image/png');
              var comma = dataUrl.indexOf(',');
              resolve({
                pngBase64: comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl,
                box: { x: 0, y: 0, w: w, h: h },
                clip: { x: 0, y: 0, width: outW, height: outH },
                ground: ground,
                marks: frozenMarks || readRasterMarks(),
                sourceBoxes: sourceBoxes,
                copiedState: copiedState,
              });
            } catch (err) {
              reject(err);
            }
          };
          img.onerror = function() {
            reject(new Error('Failed to load serialized slide SVG into Image'));
          };
          img.src = url;
        });
      });
    });
  }

  // ---- canvas marks over the slides (view's annotations) --------------------
  //
  // The walk sends the marks drawn on the deck's canvas as SVG per slide, in
  // the slide's authored px; each is laid into its slide's section so it is
  // drawn with the slide. At raster time the marks on the drawn slide are read
  // back: the words each one touches (a horizontal line underlines or strikes
  // through them), the figures it lies on, and its box. The headless runner
  // does the same from outside (cli/lib/deck-capture.mjs); here it runs in
  // the deck, since a viewer's window cannot reach into the clone.
  var TLDA_OVERLAY_ELEMENTS = ${JSON.stringify(OVERLAY_SVG_ELEMENTS)};
  var TLDA_OVERLAY_ATTRIBUTES = ${JSON.stringify(OVERLAY_SVG_ATTRIBUTES)};
  function tldaOverlayValueUnsafe(value) {
    var v = String(value).toLowerCase();
    if (v.indexOf('javascript:') >= 0 || v.indexOf('data:') >= 0) return true;
    return v.split('url(#tlda-overlay-arrow)').join('').indexOf('url(') >= 0;
  }
  function tldaCleanOverlay(root) {
    var all = Array.prototype.slice.call(root.getElementsByTagName('*'));
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (!el.parentNode) continue;
      if (TLDA_OVERLAY_ELEMENTS.indexOf(el.localName) < 0) { el.parentNode.removeChild(el); continue; }
      var attrs = Array.prototype.slice.call(el.attributes);
      for (var j = 0; j < attrs.length; j++) {
        if (TLDA_OVERLAY_ATTRIBUTES.indexOf(attrs[j].name) < 0 || tldaOverlayValueUnsafe(attrs[j].value)) el.removeAttribute(attrs[j].name);
      }
    }
  }

  function tldaLayOverlay(overlay) {
    var laid = 0;
    var slides = overlay && overlay.slides ? overlay.slides : [];
    for (var i = 0; i < slides.length; i++) {
      var o = slides[i];
      var section = o.id ? document.getElementById(o.id) : null;
      if (!section && window.Reveal && window.Reveal.getSlide) section = window.Reveal.getSlide(o.h, o.v);
      if (!section || section.querySelector(':scope > svg.tlda-annotation-overlay')) continue;
      // Parsed as XML and rebuilt from the allowlist the server also checks
      // (shared/overlay-svg.mjs), never assigned as markup: an overlay is
      // data from an agent's request, and markup could carry script.
      var parsed = new DOMParser().parseFromString('<svg xmlns="http://www.w3.org/2000/svg">' + String(overlay.defs || '') + String(o.svg || '') + '</svg>', 'image/svg+xml');
      if (parsed.getElementsByTagName('parsererror').length) continue;
      tldaCleanOverlay(parsed.documentElement);
      var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('class', 'tlda-annotation-overlay');
      svg.setAttribute('aria-hidden', 'true');
      svg.setAttribute('style', 'position:absolute;left:0;top:0;width:100%;height:100%;overflow:visible;pointer-events:none;z-index:2147483647');
      Array.prototype.slice.call(parsed.documentElement.childNodes).forEach(function(child) {
        svg.appendChild(document.importNode(child, true));
      });
      section.appendChild(svg);
      laid++;
    }
    return laid;
  }

  var tldaReadSlideMarks = ${readSlideMarks.toString()};

  window.addEventListener('message', function(event) {
    if (!event.data || event.data.type !== 'tlda-lay-overlay') return;
    // Only the capture walk that owns this clone may lay marks into it: the
    // parent window, in a capture clone. Any other sender is ignored.
    if (event.source !== window.parent || window.parent === window) return;
    if (typeof captureHold === 'undefined' || !captureHold) return;
    var target = window.parent;
    var laid = 0;
    var error = null;
    try { laid = tldaLayOverlay(event.data.overlay); } catch (e) { error = e && e.message ? e.message : String(e); }
    target.postMessage({ type: 'tlda-overlay-laid', requestId: event.data.requestId || null, laid: laid, error: error }, '*');
  });

  window.addEventListener('message', function(event) {
    if (event.data?.type !== 'tlda-raster-slide') return;
    if (event.data.expectedState !== undefined && event.source !== window.parent) return;
    var requestId = event.data.requestId || null;
    var target = event.source || window.parent;
    tldaRasterizeCurrentSlide(event.data).then(function(res) {
      target.postMessage({
        type: 'tlda-slide-png',
        shapeId: shapeId,
        requestId: requestId,
        ok: true,
        pngBase64: res.pngBase64,
        box: res.box,
        clip: res.clip,
        ground: res.ground,
        marks: res.marks || [],
        sourceBoxes: res.sourceBoxes || [],
        copiedState: res.copiedState,
      }, '*');
    }, function(e) {
      target.postMessage({
        type: 'tlda-slide-png',
        shapeId: shapeId,
        requestId: requestId,
        ok: false,
        error: e && e.message ? e.message : String(e),
      }, '*');
    });
  });
`

// Quarto reads resolved anchor.href in its DOMContentLoaded index fixup. A
// fragment inherits the document query, so an authenticated iframe URL would
// otherwise become both href and data-original-href. Keep that transport URL
// for reload/authentication; only navigation's resolution base is credential-free.
const NAVIGATION_BASE_SCRIPT = `
<script>
(function credentialFreeNavigationBase() {
  var params = new URLSearchParams(window.location.search);
  if (!params.has('_tldaShape') || (!params.has('token') && !params.has('classroomToken'))) return;
  if (document.querySelector('base[href]')) return;
  var url = new URL(window.location.href);
  url.searchParams.delete('token');
  url.searchParams.delete('classroomToken');
  var base = document.createElement('base');
  base.href = url.href;
  document.head.appendChild(base);
})();
</script>
`

const BRIDGE_SCRIPT = `
<script>
(function() {
  // Read shape ID from query string
  var params = new URLSearchParams(window.location.search);
  var shapeId = params.get('_tldaShape') || '';
  var tldaWheelOwner = 'page';
  var tldaWheelViewportId = '';
${RENDERED_LINE_MEASUREMENT_BRIDGE}
${PREVIEW_EYE_BRIDGE}

  // Keep the static content layout, including its named grid tracks. The app
  // supplies navigation around the embedded chapter, so Quarto's duplicate
  // book/sidebar TOCs and their mobile toggle stay hidden inside the frame.
  // Hide with CSS rather than removing nodes Quarto's own scripts reference.
  function hideEmbeddedTocs() {
    if (window.parent === window) return;
    var style = document.createElement('style');
    style.textContent = ${JSON.stringify(EMBEDDED_PAGE_CHROME_CSS)};
    document.head.appendChild(style);
  }
  // Let the canvas show through: the document's own background goes
  // transparent so the page paints the fog canvas instead of Quarto white.
  // The deck bridge already does the same for slides; this is the chapter
  // half the parity commit dropped, and the pages went white without it.
  function letCanvasShowThrough() {
    document.body.style.background = 'transparent';
    document.documentElement.style.background = 'transparent';
  }
  function installCanvasListeners() {
    // Dark mode: toggle via postMessage from parent, only change backgrounds
    // and default text color — leave semantic colors (plots, colored text) alone
    window.addEventListener('message', function(e) {
      if (e.data?.type === 'tlda-dark-mode') {
        document.documentElement.classList.toggle('tlda-dark', !!e.data.dark);
      }
      if (e.data?.type === 'tlda-wheel-owner') {
        tldaWheelOwner = e.data.owner === 'clip' ? 'clip' : 'page';
        tldaWheelViewportId = tldaWheelOwner === 'clip' ? (e.data.viewportId || '') : '';
      }
      if (e.data?.type === 'tlda-scroll-to-id') {
        var el = document.getElementById(e.data.id);
        if (el) {
          // Report element position back to parent for camera scrolling
          var rect = el.getBoundingClientRect();
          var scrollY = window.scrollY || document.documentElement.scrollTop || 0;
          window.parent.postMessage({
            type: 'tlda-element-position',
            shapeId: shapeId,
            id: e.data.id,
            offsetTop: rect.top + scrollY,
            offsetLeft: rect.left,
            height: rect.height,
            docWidth: document.documentElement.clientWidth,
          }, '*');
          // Flash the element briefly
          el.style.outline = '2px solid rgba(255, 100, 100, 0.6)';
          el.style.outlineOffset = '4px';
          setTimeout(function() { el.style.outline = ''; el.style.outlineOffset = ''; }, 2000);
        }
      }
    });
    // Prevent iframe from capturing wheel/touch scroll events (Safari ignores
    // pointer-events:none on iframes for scroll gestures).
    // Forward to parent so TLDraw still scrolls when text-select tool is active.
    function tldaAllowsInternalScroll(target) {
      return !!(target && target.closest && target.closest('.tlda-scroll'));
    }
    ${markdownFenceWheelX}
    ${overflowingCodeFence}
    ${fitMarkdownFenceScrollRange}
    ${scrollMarkdownFence}
    function documentCodeFence(target) {
      return document.body.hasAttribute('data-tlda-markdown') && overflowingCodeFence(target);
    }
    document.addEventListener('wheel', function(e) {
      if (tldaAllowsInternalScroll(e.target)) return;
      e.preventDefault();
      if (window.parent !== window) {
        var dx = e.deltaX;
        var sideways = markdownFenceWheelX(e);
        var fence = sideways && documentCodeFence(e.target);
        if (fence) {
          if (tldaWheelOwner !== 'clip') fitMarkdownFenceScrollRange(fence);
          scrollMarkdownFence(fence, sideways, e.deltaMode);
          if (e.shiftKey || !e.deltaY) return;
          dx = 0;
        }
        window.parent.postMessage({
          type: tldaWheelOwner === 'clip' ? 'tlda-clip-wheel' : 'tlda-wheel',
          shapeId: shapeId,
          viewportId: tldaWheelViewportId,
          deltaX: dx, deltaY: e.deltaY, deltaMode: e.deltaMode,
          clientX: e.clientX, clientY: e.clientY,
          ctrlKey: e.ctrlKey, metaKey: e.metaKey,
        }, '*');
      }
    }, { passive: false });
    // The mouse side buttons (3 and 4) toggle pan mode in the parent window. A press
    // over a page that takes pointer events lands HERE, in this document, where the
    // parent's listener cannot see it, so it is forwarded like the wheel above. The
    // matching mouseup and auxclick are claimed so the browser does not navigate
    // history on them.
    function tldaIsSideButton(e) { return e.button === 3 || e.button === 4; }
    document.addEventListener('mousedown', function(e) {
      if (!tldaIsSideButton(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (window.parent !== window) {
        window.parent.postMessage({
          type: 'tlda-pan-toggle',
          shapeId: shapeId,
          clientX: e.clientX, clientY: e.clientY,
        }, '*');
      }
    }, true);
    ['mouseup', 'auxclick'].forEach(function(name) {
      document.addEventListener(name, function(e) {
        if (!tldaIsSideButton(e)) return;
        e.preventDefault();
        e.stopPropagation();
      }, true);
    });
    var tldaLastTouch = null;
    function tldaTouchCenter(touches) {
      var x = 0, y = 0;
      for (var i = 0; i < touches.length; i++) {
        x += touches[i].clientX;
        y += touches[i].clientY;
      }
      return { x: x / touches.length, y: y / touches.length };
    }
    document.addEventListener('touchstart', function(e) {
      if (tldaAllowsInternalScroll(e.target)) {
        tldaLastTouch = null;
        return;
      }
      if (e.touches?.length === 1 && tldaWheelOwner !== 'clip') {
        var fence = documentCodeFence(e.target);
        if (fence) fitMarkdownFenceScrollRange(fence);
      }
      if (!e.touches || e.touches.length < 2) {
        tldaLastTouch = null;
        return;
      }
      tldaLastTouch = tldaTouchCenter(e.touches);
      tldaPostTouches(e);
    }, { passive: true });
    // Send the touches themselves, not a scroll derived from them.
    //
    // This used to post the centroid delta as a WHEEL event, and that was the
    // judder: a wheel carries translation and nothing else, so a pinch inside a
    // page could only ever pan. Skip: "the slide seemed to refuse pinch
    // gestures, and they comply with drag gestures but they vibrate while you
    // do them." Pan arrived by one mechanism with its own timing while the
    // scale it implied was thrown away.
    //
    // The parent already converts this frame's CSS pixels to screen pixels for
    // the wheel path, and it owns the same pan/zoom classifier the canvas uses.
    // So hand it the raw points and let one classifier read them, wherever the
    // fingers happen to be.
    function tldaPostTouches(e) {
      if (window.parent === window) return;
      var pts = [];
      for (var i = 0; i < e.touches.length; i++) {
        pts.push({ id: e.touches[i].identifier, x: e.touches[i].clientX, y: e.touches[i].clientY });
      }
      window.parent.postMessage({
        type: 'tlda-touches',
        shapeId: shapeId,
        viewportId: tldaWheelViewportId,
        points: pts,
      }, '*');
    }
    document.addEventListener('touchmove', function(e) {
      if (tldaAllowsInternalScroll(e.target)) return;
      if (!e.touches || e.touches.length < 2) return;
      e.preventDefault();
      tldaPostTouches(e);
    }, { passive: false });
    document.addEventListener('touchend', function(e) {
      tldaLastTouch = null;
      tldaPostTouches(e);
    }, { passive: true });
    document.addEventListener('touchcancel', function(e) {
      tldaLastTouch = null;
      tldaPostTouches(e);
    }, { passive: true });

    function tldaElementFromNode(node) {
      if (!node) return null;
      return node.nodeType === 1 ? node : node.parentElement;
    }
    function tldaSelectionLine(range) {
      var node = tldaElementFromNode(range.commonAncestorContainer) || tldaElementFromNode(range.startContainer);
      while (node && node !== document.body && node !== document.documentElement) {
        if (node.id) {
          var m = String(node.id).match(/^line-(\\d+)$/);
          if (m) return parseInt(m[1], 10);
        }
        node = node.parentElement;
      }
      return null;
    }
    function tldaPostTextSelection() {
      if (window.parent === window) return;
      var sel = window.getSelection && window.getSelection();
      var text = sel ? String(sel.toString() || '').trim() : '';
      if (!sel || sel.rangeCount === 0 || !text) return;
      var range = sel.getRangeAt(0);
      var rect = range.getBoundingClientRect();
      if (!rect || (rect.width <= 0 && rect.height <= 0)) return;
      var scrollY = window.scrollY || document.documentElement.scrollTop || 0;
      var scrollX = window.scrollX || document.documentElement.scrollLeft || 0;
      window.parent.postMessage({
        type: 'tlda-text-selection',
        shapeId: shapeId,
        text: text,
        line: tldaSelectionLine(range),
        rect: {
          left: rect.left,
          top: rect.top,
          right: rect.right,
          bottom: rect.bottom,
          width: rect.width,
          height: rect.height,
          offsetLeft: rect.left + scrollX,
          offsetTop: rect.top + scrollY,
        },
        docSize: {
          width: document.documentElement.clientWidth || document.body.clientWidth || 800,
          height: Math.max(document.body.scrollHeight || 0, document.documentElement.scrollHeight || 0),
        },
      }, '*');
    }
    document.addEventListener('selectionchange', function() {
      setTimeout(tldaPostTextSelection, 0);
    });
    document.addEventListener('pointerup', tldaPostTextSelection, true);

    function docLinkPayload(el) {
      var rect = el.getBoundingClientRect();
      var scrollY = window.scrollY || document.documentElement.scrollTop || 0;
      var scrollX = window.scrollX || document.documentElement.scrollLeft || 0;
      return {
        type: '',
        shapeId: shapeId,
        refType: el.dataset.refType || '',
        refValue: el.dataset.refValue || '',
        refLabel: el.dataset.refLabel || '',
        refFile: el.dataset.refFile || '',
        refLine: el.dataset.refLine || '',
        text: (el.textContent || '').trim(),
        rect: {
          left: rect.left,
          top: rect.top,
          right: rect.right,
          bottom: rect.bottom,
          width: rect.width,
          height: rect.height,
          offsetLeft: rect.left + scrollX,
          offsetTop: rect.top + scrollY,
        },
        docSize: {
          width: document.documentElement.clientWidth || document.body.clientWidth || 800,
          height: Math.max(document.body.scrollHeight || 0, document.documentElement.scrollHeight || 0),
        },
      };
    }

    function parsePageLinkAnchor(a) {
      if (!a || !a.getAttribute) return null;
      if (a.classList && a.classList.contains('doc-link')) return null;
      if (a.hasAttribute('data-tlda-app-shell')) return null;
      if (a.hasAttribute('download')) return null;
      if (a.getAttribute('role') === 'tab' || a.getAttribute('data-bs-toggle') === 'tab') return null;
      if (a.classList && a.classList.contains('anchorjs-link')) return null;
      if (a.getAttribute('role') === 'doc-noteref') return null;
      if (a.closest && a.closest('.reveal .controls, .reveal .progress')) return null;
      var href = a.getAttribute('href');
      if (!href || href.startsWith('javascript:') || href.startsWith('mailto:')) return null;
      if (/^https?:\\/\\//.test(href) && !href.includes(window.location.host)) return null;
      var parsed = href;
      if (/^https?:\\/\\//.test(href) && href.includes(window.location.host)) {
        var hashIdx = href.indexOf('#');
        try {
          var linkUrl = new URL(href, window.location.href);
          var selfUrl = new URL(window.location.href);
          if (linkUrl.pathname === selfUrl.pathname && linkUrl.search === selfUrl.search) {
            parsed = hashIdx >= 0 ? href.slice(hashIdx) : '';
          } else {
            parsed = linkUrl.pathname + linkUrl.search + (hashIdx >= 0 ? href.slice(hashIdx) : '');
          }
        } catch (parseErr) {
          parsed = hashIdx >= 0 ? href.slice(hashIdx) : '';
        }
      }
      var parts = parsed.split('#');
      var targetFile = (parts[0] || '').replace(/^\\.\\//,'').replace(/^.*\\//,'') || null;
      if (targetFile) targetFile = targetFile.split('?')[0] || null;
      var anchor = (parts[1] || '').replace(/^\\/+/, '') || null;
      // Quarto relativizes authored /docs/<project>/ routes against its output root.
      var targetPath = (parts[0] || '').replace(/^(?:\\.\\.?\\/)+(?=docs\\/[^/]+\\/)/, '/') || null;
      var targetTitle = ((a.textContent || '').trim()) || null;
      return {
        targetFile: targetFile,
        targetPath: targetPath,
        targetTitle: targetTitle,
        anchor: anchor,
      };
    }

    function isPreviewablePageLink(info, a) {
      if (!info) return false;
      if (info.anchor) {
        if (!info.targetFile && a && a.classList && a.classList.contains('quarto-xref')) return false;
        return true;
      }
      return /^\\/docs\\/[^/]+\\/.+\\.html(?:\\?|$)/i.test(info.targetPath || '');
    }

    // Previews open from the eye before a link (src/previewEye.ts), never
    // from its words. The payload is still built from the link.
    if (window.parent !== window) {
      tldaPreviewEyes('.doc-link, a[href]', function(link) {
        if (link.classList.contains('doc-link')) return !link.classList.contains('doc-link-unresolved');
        if (window.location.search.indexOf('_tldaH=') !== -1) return false;
        return isPreviewablePageLink(parsePageLinkAnchor(link), link);
      }, function(link, trigger) {
        if (link.classList.contains('doc-link')) {
          var payload = docLinkPayload(link);
          payload.type = 'tlda-doc-link-hover';
          payload.eyeTrigger = trigger;
          window.parent.postMessage(payload, '*');
          return;
        }
        var info = parsePageLinkAnchor(link);
        var rect = link.getBoundingClientRect();
        window.parent.postMessage({
          type: 'tlda-page-link-hover',
          shapeId: shapeId,
          targetFile: info.targetFile,
          targetPath: info.targetPath,
          anchor: info.anchor,
          text: info.targetTitle || '',
          rect: {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height,
          },
          eyeTrigger: trigger,
        }, '*');
      }, function(link, e) {
        if (link.classList.contains('doc-link')) {
          window.parent.postMessage({ type: 'tlda-doc-link-out', shapeId: shapeId }, '*');
          return;
        }
        window.parent.postMessage({
          type: 'tlda-page-link-out',
          shapeId: shapeId,
          clientX: e.clientX,
          clientY: e.clientY,
        }, '*');
      });
    }

    function postDocLinkClick(e, docLink) {
      if (!docLink || docLink.classList.contains('doc-link-unresolved')) return false;
      e.preventDefault();
      var payload = docLinkPayload(docLink);
      payload.type = 'tlda-doc-link-click';
      if (window.parent !== window) window.parent.postMessage(payload, '*');
      return true;
    }

    document.addEventListener('pointerdown', function(e) {
      if (window.parent !== window) {
        window.parent.postMessage({ type: 'tlda-pointerdown', shapeId: shapeId }, '*');
      }
      var docLink = e.target.closest && e.target.closest('.doc-link');
      postDocLinkClick(e, docLink);
    }, true);

    // Tab-pane state sync across same-document iframe instances.
    //
    // The docview renders its OWN iframe of the target document (measured: two
    // iframes serve chapter-social-pressure-experiment.html with the same
    // _tldaShape after a peek). A pane opened by a link click exists only in
    // the clicked instance, so the docview's copy keeps default tabs and shows
    // the wrong figure in the right slot (measured: Figure 3.1 in the Figure
    // 3.4 slot). Instances sync open panes over a BroadcastChannel keyed by
    // document path: the click path broadcasts to live instances, and the
    // parent posts tlda-activate-pane to the target's iframes as load
    // signals arrive so late joiners converge too.
    var tabSyncChannel = null;
    try {
      tabSyncChannel = ('BroadcastChannel' in window) ? new BroadcastChannel('tlda-tab-panes') : null;
    } catch (bcErr) { tabSyncChannel = null; }
    function tabSyncDocKey() {
      try { return window.location.pathname; } catch (e) { return ''; }
    }
    function broadcastOpenPane(paneId) {
      if (!tabSyncChannel || !paneId) return;
      // Best-effort cross-instance sync: if the broadcast fails the clicked
      // instance still navigates correctly and only the mirror stays stale.
      try { tabSyncChannel.postMessage({ t: 'tlda-tab-open', doc: tabSyncDocKey(), pane: paneId }); } catch (e) { /* sync is advisory */ }
    }
    // Open the tab pane holding an anchor, through its tab, so a link to a
    // figure in a closed pane lands on the figure and not on whichever pane
    // happens to be open (measured: the book keeps one letter-figure per pane
    // with only the first open; clicks landed on the slot showing Figure 3.1
    // whatever the link named). Manipulates Bootstrap tab classes directly
    // rather than clicking the tab, so no second navigation is posted.
    function openTabPaneById(paneId, broadcast) {
      if (!paneId || !document.getElementById) return false;
      var pane = document.getElementById(paneId);
      if (!pane || !pane.classList || !pane.classList.contains('tab-pane')) return false;
      if (pane.classList.contains('active')) return false;
      var tab = null;
      if (pane.id) {
        tab = document.querySelector('[role="tab"][aria-controls="' + pane.id + '"]');
        if (!tab) {
          tab = document.querySelector(
            'a[data-bs-toggle="tab"][href="#' + pane.id + '"],' +
            'button[data-bs-toggle="tab"][data-bs-target="#' + pane.id + '"]'
          );
        }
      }
      // Scope to the whole tabset: the tablist is a sibling of .tab-content,
      // so scoping to .tab-content clears the panes but leaves the old tab
      // button marked selected alongside the new one (measured: Civic Duty
      // and Neighbors both aria-selected after a Figure 3.4 click).
      var tabset = pane.closest('.panel-tabset') || pane.parentElement;
      if (tabset) {
        tabset.querySelectorAll('.tab-pane.active').forEach(function(p) {
          p.classList.remove('active');
          p.classList.remove('show');
        });
        tabset.querySelectorAll('[role="tab"][aria-selected="true"]').forEach(function(t) {
          t.setAttribute('aria-selected', 'false');
          t.classList.remove('active');
        });
      }
      pane.classList.add('active');
      pane.classList.add('show');
      if (tab) {
        tab.classList.add('active');
        tab.setAttribute('aria-selected', 'true');
      }
      // A remote apply must not rebroadcast: the sender already has it open,
      // and an echo would ping-pong between instances.
      if (broadcast) broadcastOpenPane(pane.id);
      return true;
    }
    function activateTabPaneForAnchor(anchorId) {
      if (!anchorId || !document.getElementById) return false;
      var el = document.getElementById(anchorId);
      // Quarto xref tooltips clone the target (id included) into the link's
      // vicinity on click, ahead of the original in document order — so
      // getElementById returns the clone (measured: an IMG in the link's LI
      // while the real figure sits in its tab pane) and the pane lookup
      // below finds nothing. Walk every copy to the one outside tooltips.
      if (el && el.closest && el.closest('[data-tippy-root], .tippy-box, .tippy-content')) {
        var copies = document.querySelectorAll('[id]');
        el = null;
        for (var i = 0; i < copies.length; i++) {
          if (copies[i].id === anchorId
            && !(copies[i].closest && copies[i].closest('[data-tippy-root], .tippy-box, .tippy-content'))) {
            el = copies[i];
            break;
          }
        }
      }
      var pane = el && el.closest ? el.closest('.tab-pane:not(.active)') : null;
      if (!pane || !pane.id) return false;
      return openTabPaneById(pane.id, true);
    }
    // Folds (callouts, code folds, <details>) and tabs are mirrored the same
    // way, so every frame showing this document shows it the same: the
    // canvas and a doc-view panel are two cameras on one page, not two pages
    // that drift apart. A change made here is sent; a change applied from
    // another frame is not sent again (remoteExpect), so nothing echoes.
    var remoteExpect = {};
    function foldKeyOf(el) {
      if (!el) return null;
      if (el.tagName === 'DETAILS') {
        if (el.id) return '#' + el.id;
        return 'details:' + Array.prototype.indexOf.call(document.querySelectorAll('details'), el);
      }
      return el.id ? '#' + el.id : null;
    }
    function foldElement(key) {
      if (!key) return null;
      if (key.indexOf('details:') === 0) return document.querySelectorAll('details')[Number(key.slice(8))] || null;
      return document.getElementById(key.slice(1));
    }
    function foldIsOpen(el) {
      return el.tagName === 'DETAILS' ? !!el.open : el.classList.contains('show');
    }
    function sendFold(el, open) {
      var key = foldKeyOf(el);
      if (!key || !tabSyncChannel) return;
      if (remoteExpect[key] === open) { delete remoteExpect[key]; return; }
      foldStateSettled = true;
      try { tabSyncChannel.postMessage({ t: 'tlda-fold', doc: tabSyncDocKey(), key: key, open: !!open }); } catch (e) { /* mirroring is advisory */ }
    }
    function applyFold(key, open) {
      var el = foldElement(key);
      if (!el || foldIsOpen(el) === open) return;
      remoteExpect[key] = open;
      if (el.tagName === 'DETAILS') { el.open = open; return; }
      var B = window.bootstrap;
      if (B && B.Collapse) {
        var c = B.Collapse.getOrCreateInstance(el, { toggle: false });
        if (open) c.show(); else c.hide();
      } else {
        el.classList.toggle('show', open);
        delete remoteExpect[key];
      }
      var sel = '[data-bs-target="#' + el.id + '"], [href="#' + el.id + '"], [data-bs-target=".' + el.id + '-contents"]';
      document.querySelectorAll(sel).forEach(function(h) {
        h.setAttribute('aria-expanded', open ? 'true' : 'false');
        h.classList.toggle('collapsed', !open);
      });
    }
    // Bootstrap fires show/hide as the change starts, before its animation.
    document.addEventListener('show.bs.collapse', function(e) { sendFold(e.target, true); });
    document.addEventListener('hide.bs.collapse', function(e) { sendFold(e.target, false); });
    document.addEventListener('toggle', function(e) {
      if (e.target && e.target.tagName === 'DETAILS') sendFold(e.target, e.target.open);
    }, true);
    // A tab the reader clicks, not only one a link opened.
    document.addEventListener('shown.bs.tab', function(e) {
      var target = e.target && (e.target.getAttribute('data-bs-target') || e.target.getAttribute('href') || '');
      if (target && target.charAt(0) === '#') broadcastOpenPane(target.slice(1));
    });
    function foldState() {
      var folds = {};
      document.querySelectorAll('.collapse[id], details').forEach(function(el) {
        var key = foldKeyOf(el);
        if (key) folds[key] = foldIsOpen(el);
      });
      var panes = [];
      document.querySelectorAll('.tab-pane.active[id]').forEach(function(p) { panes.push(p.id); });
      return { folds: folds, panes: panes };
    }
    if (tabSyncChannel) {
      tabSyncChannel.onmessage = function(ev) {
        var msg = ev && ev.data;
        if (!msg || msg.doc !== tabSyncDocKey()) return;
        if (msg.t === 'tlda-tab-open') {
          openTabPaneById(msg.pane, false);
        } else if (msg.t === 'tlda-fold') {
          applyFold(msg.key, !!msg.open);
        } else if (msg.t === 'tlda-fold-query') {
          // Only a frame whose state is settled answers. A frame that has just
          // loaded holds every fold shut, and the first answer wins, so its
          // answer could tell a sibling loading beside it that nothing was open.
          if (!foldStateSettled) return;
          try { tabSyncChannel.postMessage({ t: 'tlda-fold-state', doc: tabSyncDocKey(), to: msg.from, state: foldState() }); } catch (e) { /* advisory */ }
        } else if (msg.t === 'tlda-fold-state' && msg.to === foldSyncId && !foldStateApplied) {
          // The first answer wins; every settled frame holds the same state.
          foldStateApplied = true;
          foldStateSettled = true;
          var folds = (msg.state && msg.state.folds) || {};
          Object.keys(folds).forEach(function(key) { applyFold(key, !!folds[key]); });
          ((msg.state && msg.state.panes) || []).forEach(function(pane) { openTabPaneById(pane, false); });
        }
      };
      // A frame that loads after the others (a panel opened later, a page
      // reloaded by a rebuild) takes the state the others are showing.
      var foldSyncId = Math.random().toString(36).slice(2);
      var foldStateApplied = false;
      var foldStateSettled = false;
      var askFoldState = function() {
        try { tabSyncChannel.postMessage({ t: 'tlda-fold-query', doc: tabSyncDocKey(), from: foldSyncId }); } catch (e) { /* advisory */ }
        // No settled frame answered: this one is the first showing the page,
        // and what it shows is the state.
        setTimeout(function() { foldStateSettled = true; }, 600);
      };
      // Ask once the document is parsed, not on load: the folds exist then,
      // and load waits for every subresource, which can be a long time or never.
      if (document.readyState !== 'loading') askFoldState();
      else document.addEventListener('DOMContentLoaded', askFoldState);
    }
    // Late joiners (a docview iframe mounting after the click missed the
    // broadcast) converge through the parent instead: on a peek the parent
    // posts tlda-activate-pane to every iframe serving the target document,
    // immediately and again as load signals arrive. A peer query was tried
    // first and removed: late mounts never observed asking, while the
    // addressed post reaches exactly the instances showing the target.
    window.addEventListener('message', function(ev) {
      var msg = ev && ev.data;
      if (!msg || msg.type !== 'tlda-activate-pane' || !msg.anchor) return;
      if (msg.doc && msg.doc !== tabSyncDocKey()) return;
      activateTabPaneForAnchor(msg.anchor);
    });
    window.addEventListener('message', function(ev) {
      var msg = ev && ev.data;
      if (!msg || msg.type !== 'tlda-request-figures') return;
      // On-demand authoritative report: the parent asks for this after room
      // hydration when a keyed report already arrived pre-hydration (its
      // retire saw a partial store). Answers with the same keyed
      // tlda-figures post as the scheduled reports — not the keyless
      // serialize path, which serves deck export.
      // A loaded frame also receives this request when it gains layout
      // ownership; refresh the heading outline and anchor positions then.
      reportHeadings();
      reportFigures();
    });
    // Intercept link clicks — route navigation through parent canvas
    document.addEventListener('click', function(e) {
      var docLink = e.target.closest && e.target.closest('.doc-link');
      if (postDocLinkClick(e, docLink)) return;
      var a = e.target.closest('a[href]');
      if (!a) return;
      if (a.hasAttribute('data-tlda-app-shell')) return;
      // Download links must retain the browser's native file-download behavior.
      if (a.hasAttribute('download')) return;
      // Tab controls are not document navigation: the element switches its own
      // pane through data-bs-target. Quarto's nav fixup rewrites a tab's empty
      // href attribute to this page's own URL, which the anchor path below
      // would reduce to an all-null navigate — the page-top jump on a tab click.
      if (a.getAttribute('role') === 'tab' || a.getAttribute('data-bs-toggle') === 'tab') return;
      var href = a.getAttribute('href');
      if (!href || href.startsWith('javascript:') || href.startsWith('mailto:')) return;
      // External links: open in new tab
      if (/^https?:\\/\\//.test(href) && !href.includes(window.location.host)) {
        e.preventDefault();
        window.open(href, '_blank');
        return;
      }
      e.preventDefault();
      // Parse href: same-host full URLs, relative paths, or bare anchors
      // Same-host full URLs (Quarto cross-refs like "http://host/docs/name/...#fig-id")
      // → treat as in-page anchor if they point to this same iframe URL
      var parsed = href;
      if (/^https?:\\/\\//.test(href) && href.includes(window.location.host)) {
        // Same document (matching path): keep just the hash portion.
        // Cross-chapter path: keep the full path so the parent chapter
        // matcher can find the target shape; keep any hash as the anchor.
        // (A bare cross-chapter URL with no hash used to be reduced to the
        // empty string here, shipping targetFile/targetPath/anchor all null
        // — so no target shape ever resolved and the parent fell back to
        // centering the current page top.)
        var hashIdx = href.indexOf('#');
        try {
          var linkUrl = new URL(href, window.location.href);
          var selfUrl = new URL(window.location.href);
          if (linkUrl.pathname === selfUrl.pathname && linkUrl.search === selfUrl.search) {
            parsed = hashIdx >= 0 ? href.slice(hashIdx) : '';
          } else {
            parsed = linkUrl.pathname + linkUrl.search + (hashIdx >= 0 ? href.slice(hashIdx) : '');
          }
        } catch (parseErr) {
          parsed = hashIdx >= 0 ? href.slice(hashIdx) : '';
        }
      }
      var parts = parsed.split('#');
      var targetFile = (parts[0] || '').replace(/^\\.\\//,'').replace(/^.*\\//,'') || null;
      // Strip query params from targetFile (e.g. "file.html?_tldaShape=..." -> "file.html")
      if (targetFile) targetFile = targetFile.split('?')[0] || null;
      var anchor = parts[1] || null;
      // targetFile is a basename and stays one — every existing consumer matches
      // on it. targetPath keeps the whole path, which is what you need to OPEN a
      // document of this project that has no shape on the canvas yet, and
      // targetTitle is what the link called it.
      var targetPath = (parts[0] || '').replace(/^(?:\\.\\.?\\/)+(?=docs\\/[^/]+\\/)/, '/') || null;
      var targetTitle = ((a.textContent || '').trim()) || null;
      // Same-document anchors only: a cross-chapter anchor lives in an iframe
      // this document cannot reach. Re-measure after opening so the parent
      // navigates with the pane open; same-channel ordering delivers the fresh
      // positions before the navigation.
      if (anchor && !targetFile && activateTabPaneForAnchor(anchor)) {
        reportHeadings();
        reportHeight();
      }
      if (window.parent !== window) {
        window.parent.postMessage({
          type: 'tlda-navigate',
          shapeId: shapeId,
          targetFile: targetFile,
          targetPath: targetPath,
          targetTitle: targetTitle,
          anchor: anchor,
        }, '*');
      }
    }, true);
    // Scroll non-deck HTML preview iframes to [data-source-line] when explicitly addressed via ?_tldaLine=<n>.
    scrollPreviewToSourceLine();
    // Keep authored content styling. Duplicate embedded TOCs are hidden
    // separately above; these rules are dark-mode states the parent toggles.
    var style = document.createElement('style');
    style.textContent = [
      // Dark mode: CSS invert on html element, counter-rotate semantic color classes.
      // invert(0.92) lands body text at soft off-white; semantic color counter-filter
      // uses invert(0.92) which isn't a perfect identity but keeps colors recognizable.
      'html.tlda-dark { filter: invert(0.92) hue-rotate(180deg); background: #fff; }',
      // Counter-filter for semantic color classes (text labeled "the red curve" must stay red)
      // Applying the same filter undoes the parent: invert(invert(x)) = x
      'html.tlda-dark .twocolor-red, html.tlda-dark .twocolor-green, html.tlda-dark .groupa, html.tlda-dark .groupb, html.tlda-dark .midnight, html.tlda-dark .polla, html.tlda-dark .pink, html.tlda-dark .pollb, html.tlda-dark .teal, html.tlda-dark .pollc, html.tlda-dark .polld, html.tlda-dark .magenta, html.tlda-dark .counterfactual, html.tlda-dark .green, html.tlda-dark .cyan, html.tlda-dark .population, html.tlda-dark .blue, html.tlda-dark .sample, html.tlda-dark .red, html.tlda-dark .purple, html.tlda-dark .target, html.tlda-dark .shadedred, html.tlda-dark .todofix { filter: invert(0.92) hue-rotate(180deg); }',
      // Counter-filter for semantic colors in inline SVG plots (tagged by inline-svg.lua)
      'html.tlda-dark .darkmode-invariant { filter: invert(0.92) hue-rotate(180deg); }',
    ].join('\\n');
    document.head.appendChild(style);
  }

  // Hide WebR cells when WebR runtime is not available.
  // With live-html format, WebR is embedded — don't call this.
  function processWebRCells() {
    var pres = document.querySelectorAll('pre[class="{webr}"]');
    pres.forEach(function(pre) {
      var cell = pre.closest('.cell');
      if (cell) cell.style.display = 'none';
      else pre.style.display = 'none';
    });
  }

  // Prefer <main> bottom to avoid hidden Quarto sidebar/nav inflating height,
  // and because body/documentElement scrollHeight include the height the parent
  // sets on the embed — they stay put while the page reflows.
  function contentHeight() {
    var main = document.querySelector('main');
    if (main) {
      var rect = main.getBoundingClientRect();
      return Math.ceil(rect.bottom + window.scrollY);
    }
    return Math.max(
      document.body.scrollHeight,
      document.body.offsetHeight,
      document.documentElement.scrollHeight
    );
  }

  // Report height to parent
  function reportHeight() {
    var h = contentHeight();
    if (h > 0 && window.parent !== window) {
      window.parent.postMessage({
        type: 'tlda-resize',
        shapeId: shapeId,
        height: h,
      }, '*');
    }
  }

  // Report anchor Y positions for navigation (headings, figures, tables, sections)
  // An element inside an inactive tab pane reports offsetTop 0 (the pane is
  // display:none, which collapses the whole offset chain), so the position
  // would register as the top of the document instead of the real location.
  // Measure those elements with their pane chain temporarily activated and
  // restored in the same synchronous pass, so no paint happens in between.
  // Note: toggling the Bootstrap active class (not inline display) is what
  // makes the pane visible — the hiding rule targets panes without the
  // active class, which outranks any inline display value.
  // The reveal must be isolated, not stacked: activating the hidden pane
  // alongside the currently-active sibling lays both out, and the revealed
  // content measures below the sibling's (measured: y=7456 stacked against
  // a true y=6833). Park the active siblings while measuring, restoring each
  // pane's exact classes afterwards.
  function measureWithHiddenPanesShown(el, measure) {
    var reveal = [];
    var node = el;
    while (node && node !== document.body && node !== document.documentElement) {
      if (node.classList && node.classList.contains('tab-pane') &&
          !node.classList.contains('active')) {
        reveal.push(node);
      }
      node = node.parentElement;
    }
    if (reveal.length === 0) return measure();
    // Collect every pane touched — the reveal chain plus the active sibling
    // in each of its tabsets — snapshot each once, then swap: deactivating
    // and snapshotting interleaved would catch an already-revealed pane in a
    // nested tabset and measure it hidden again.
    var parked = [];
    var seen = [];
    reveal.forEach(function(pane) {
      var tabset = pane.closest('.panel-tabset') || pane.parentElement;
      if (tabset) {
        tabset.querySelectorAll('.tab-pane.active').forEach(function(p) {
          if (seen.indexOf(p) === -1) { seen.push(p); parked.push(p); }
        });
      }
      if (seen.indexOf(pane) === -1) { seen.push(pane); parked.push(pane); }
    });
    var saved = parked.map(function(p) {
      return {
        pane: p,
        active: p.classList.contains('active'),
        show: p.classList.contains('show'),
      };
    });
    parked.forEach(function(p) {
      p.classList.remove('active');
      p.classList.remove('show');
    });
    reveal.forEach(function(pane) {
      pane.classList.add('active');
      pane.classList.add('show');
    });
    var value;
    try {
      value = measure();
    } finally {
      saved.forEach(function(entry) {
        if (entry.active) entry.pane.classList.add('active');
        else entry.pane.classList.remove('active');
        if (entry.show) entry.pane.classList.add('show');
        else entry.pane.classList.remove('show');
      });
    }
    return value;
  }
  function reportHeadings() {
    var elements = document.querySelectorAll('[id]');
    var positions = {};
    // Geometry already reported to the reader also carries the callout edge
    // needed by saved sticky anchors across the static/backend origin split.
    // This observes the page; it never opens, resizes or styles a solution.
    var markingPositions = {};
    var exercises = Array.prototype.slice.call(document.querySelectorAll('.callout-exercise,[id^="exr-"]'))
      .filter(function(el) { return !el.parentElement.closest('.callout-exercise'); });
    function markingRect(el) {
      var rect = el.getBoundingClientRect();
      return { x: rect.left + window.scrollX, y: rect.top + window.scrollY, w: rect.width, h: rect.height };
    }
    document.querySelectorAll('.callout-solution').forEach(function(solution) {
      var preceding = null;
      exercises.forEach(function(exercise) { if (exercise.compareDocumentPosition(solution) & Node.DOCUMENT_POSITION_FOLLOWING) preceding = exercise; });
      if (preceding && preceding.id && solution.getBoundingClientRect().height > 0) markingPositions[preceding.id] = markingRect(solution);
    });
    document.querySelectorAll('[id^="ans-"]').forEach(function(answer) {
      var callout = answer.closest('.callout') || answer;
      if (callout.getBoundingClientRect().height > 0) markingPositions[answer.id] = markingRect(callout);
    });
    elements.forEach(function(el) {
      var id = el.id;
      if (!id) return;
      // Tooltip clones carry the target's id (see activateTabPaneForAnchor);
      // duplicates overwrite by document order, so measuring one replaces
      // the real position with the tooltip's. Skip tooltip subtrees.
      if (el.closest && el.closest('[data-tippy-root], .tippy-box, .tippy-content')) return;
      positions[id] = measureWithHiddenPanesShown(el, function() {
        var y = 0;
        var node = el;
        while (node) {
          y += node.offsetTop || 0;
          node = node.offsetParent;
        }
        return y;
      });
    });
    if (Object.keys(positions).length > 0 && window.parent !== window) {
      var outline = Array.prototype.slice.call(document.querySelectorAll('h1,h2,h3,h4')).map(function(heading) {
        var owner = heading.id ? heading : heading.closest('[id]');
        var titleNode = heading.cloneNode(true);
        titleNode.querySelectorAll('a.anchorjs-link, a[aria-label="Anchor"]').forEach(function(anchor) { anchor.remove(); });
        return {
          id: owner ? owner.id : '',
          title: (titleNode.textContent || '').trim(),
          level: parseInt(heading.tagName.slice(1), 10),
        };
      }).filter(function(entry) { return entry.id && entry.title; });
      window.parent.postMessage({
        type: 'tlda-headings',
        shapeId: shapeId,
        positions: positions,
        markingPositions: markingPositions,
        outline: outline,
      }, '*');
    }
    scrollPreviewToSourceLine();
  }

  function scrollPreviewToSourceLine() {
    var line = Number(params.get('_tldaLine'));
    if (!Number.isInteger(line) || line < 1) return;
    var file = (params.get('_tldaLineFile') || '').replace(/^\\.\\//, '');
    function findMatch(strictFile) {
      var best = null;
      var bestScore = Infinity;
      document.querySelectorAll('[data-source-line], [id^="line-"]').forEach(function(el) {
        var sf = (el.getAttribute('data-source-file') || '').replace(/^\\.\\//, '');
        if (strictFile) {
          if (file ? (sf !== file && !(sf && sf.slice(-file.length) === file)) : !!sf) return;
        }
        var match = el.id ? el.id.match(/^line-(\\d+)$/) : null;
        var start = Number(match ? match[1] : el.getAttribute('data-source-line'));
        var end = Number(el.getAttribute('data-source-end-line')) || start;
        if (!(start > 0)) return;
        var score;
        if (start <= line && line <= end) score = 0;
        else if (start > line && start - line <= 20) score = start - line;
        else if (start < line) score = 20 + (line - start);
        else score = 10000 + (start - line);
        if (score < bestScore) {
          best = el;
          bestScore = score;
        }
      });
      return best;
    }
    var best = findMatch(true) || (!file ? findMatch(false) : null);
    if (best) {
      var pane = best.closest && best.closest('.tab-pane');
      if (pane && pane.id) openTabPaneById(pane.id, false);
      if (best.scrollIntoView) best.scrollIntoView({ block: 'start' });
    }
  }

  // Report figure positions and hide originals (replaced by TLDraw shapes on canvas)
  function getOffsetY(el) {
    var y = 0;
    while (el) {
      y += el.offsetTop || 0;
      el = el.offsetParent;
    }
    return y;
  }
  function getOffsetX(el) {
    var x = 0;
    while (el) {
      x += el.offsetLeft || 0;
      el = el.offsetParent;
    }
    return x;
  }

  // Figures stay in the page. They used to be lifted onto the canvas: an
  // image figure was hidden here and redrawn over the page on a plate, and an
  // inline SVG got a transparent pane over it that turned the wheel into a
  // zoom of that figure. The plates trailed the text after every reflow and the
  // panes took the wheel away from the canvas (Skip: "some images take scroll",
  // "misplaced white plate scrolling svgs"; "ZOOM WORKS ON THE FULL CANVAS").
  //
  // What remains: inline SVGs are made to scale with their container, and the
  // page still says it has no figures to lift. That empty report, under a key,
  // is what retires the figure records earlier loads left in the room.
  function reportFigures() {
    var inlineSvgs = document.querySelectorAll('div.inlined-svg > svg');
    inlineSvgs.forEach(function(svg) {
      // Fix case-sensitive viewBox attribute (svglite outputs lowercase "viewbox")
      // and make SVG scale responsively within its container
      if (!svg.getAttribute('viewBox') && svg.getAttribute('viewbox')) {
        svg.setAttribute('viewBox', svg.getAttribute('viewbox'));
      }
      if (!svg.getAttribute('viewBox')) {
        var w = svg.getAttribute('width'), h = svg.getAttribute('height');
        if (w && h) svg.setAttribute('viewBox', '0 0 ' + parseFloat(w) + ' ' + parseFloat(h));
      }
      svg.style.width = '100%';
      svg.style.height = 'auto';
      svg.removeAttribute('width');
      svg.removeAttribute('height');
    });
    if (window.parent !== window) {
      window.parent.postMessage({ type: 'tlda-figures', shapeId: shapeId, figuresKey: 'in-page', figures: [] }, '*');
    }
  }

  function reportMermaidDiagrams() {
    var placeholders = document.querySelectorAll('.tlda-mermaid-placeholder[data-tlda-mermaid-id]');
    if (placeholders.length === 0 || window.parent === window) return;
    var diagrams = [];
    placeholders.forEach(function(el) {
      var rect = el.getBoundingClientRect();
      if (rect.height < 10) return;
      var sourceEl = el.querySelector('template[data-tlda-mermaid-source]');
      var source = sourceEl ? ((sourceEl.content && sourceEl.content.textContent) || sourceEl.textContent || '') : '';
      if (!source.trim()) return;
      diagrams.push({
        id: el.getAttribute('data-tlda-mermaid-id'),
        source: source,
        offsetX: getOffsetX(el),
        offsetY: getOffsetY(el),
        w: rect.width,
        h: rect.height,
        docWidth: Math.max(document.body.scrollWidth, document.documentElement.scrollWidth, 800),
      });
    });
    if (diagrams.length > 0) {
      window.parent.postMessage({ type: 'tlda-mermaid-diagrams', shapeId: shapeId, diagrams: diagrams }, '*');
    }
  }

  // Report scrollytelling region metadata to parent for overlay rendering.
  // The overlay shows the figure in a floating panel; step text stays inline.
  // Note: image-toggle.js (Quarto extension) restructures the DOM before this
  // runs — sidebar toggles get wrapped in .image-toggle-sidebar with step text
  // moved into .image-toggle-steps. Cells get .image-toggle-cell class.
  function reportScrollyRegions() {
    var containers = document.querySelectorAll('.image-toggle');
    if (containers.length === 0) return;

    function getOffsetY(el) {
      var y = 0;
      while (el) { y += el.offsetTop || 0; el = el.offsetParent; }
      return y;
    }

    var regions = [];
    containers.forEach(function(container, idx) {
      var containerY = getOffsetY(container);
      var labels = (container.getAttribute('data-labels') || '').split(',').map(function(s) { return s.trim(); });
      var stepSel = container.getAttribute('data-steps');

      // Find images: image-toggle.js wraps cells in .image-toggle-stack > .image-toggle-cell
      // With inline SVGs (from the Lua filter), there are no <img> tags — serialize SVGs to blob URLs.
      var cells = container.querySelectorAll('.image-toggle-cell');
      var imgUrls = Array.from(cells).map(function(cell) {
        var img = cell.querySelector('img');
        if (img) return img.src;
        var inlineSvg = cell.querySelector('div.inlined-svg > svg');
        if (inlineSvg) {
          var serialized = new XMLSerializer().serializeToString(inlineSvg);
          return 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(serialized)));
        }
        return '';
      });

      // Find step text elements — location depends on layout:
      // Sidebar: moved into .image-toggle-sidebar > .image-toggle-steps
      // Non-sidebar: still siblings of the container
      var stepTextEls = [];
      var sidebar = container.closest('.image-toggle-sidebar');
      if (sidebar) {
        var stepsCol = sidebar.querySelector('.image-toggle-steps');
        if (stepsCol && stepSel) {
          stepTextEls = Array.from(stepsCol.querySelectorAll(stepSel));
        }
      } else if (stepSel) {
        var sibling = container.nextElementSibling;
        while (sibling) {
          if (sibling.matches && sibling.matches(stepSel)) {
            stepTextEls.push(sibling);
          } else if (stepTextEls.length > 0) {
            break;
          }
          sibling = sibling.nextElementSibling;
        }
      }

      // Build steps array
      var numSteps = Math.max(imgUrls.length, stepTextEls.length, labels.length);
      if (numSteps === 0) return;

      var steps = [];
      for (var s = 0; s < numSteps; s++) {
        var stepEl = stepTextEls[s];
        var stepY = stepEl ? getOffsetY(stepEl) : containerY;
        // Extract bold lead-in as label, remainder as text
        var stepLabel = labels[s] || ('Step ' + (s + 1));
        var stepText = '';
        if (stepEl) {
          var strong = stepEl.querySelector('strong, b');
          if (strong) {
            stepLabel = strong.textContent.replace(/[.\s]+$/, '');
            // Get text after the bold element
            var clone = stepEl.cloneNode(true);
            var boldClone = clone.querySelector('strong, b');
            if (boldClone) boldClone.remove();
            stepText = clone.textContent.trim();
          } else {
            stepText = stepEl.textContent.trim();
          }
        }
        steps.push({
          y: stepY,
          label: stepLabel,
          imageUrl: imgUrls[s] || imgUrls[0] || '',
          text: stepText,
        });
      }

      // Click step text → switch figure + highlight active step
      var cellArr = Array.from(cells);
      var stepArr = Array.from(stepTextEls);
      // Mark first step as active initially
      if (stepArr.length > 0) {
        var activeIdx = cellArr.findIndex(function(c) { return c.classList.contains('active'); });
        if (activeIdx >= 0 && activeIdx < stepArr.length) {
          stepArr[activeIdx].classList.add('scrolly-active');
        }
      }
      for (var s2 = 0; s2 < stepArr.length; s2++) {
        (function(stepIdx) {
          stepArr[stepIdx].addEventListener('click', function() {
            for (var c = 0; c < cellArr.length; c++) {
              cellArr[c].classList.toggle('active', c === stepIdx);
            }
            for (var t = 0; t < stepArr.length; t++) {
              stepArr[t].classList.toggle('scrolly-active', t === stepIdx);
            }
          });
        })(s2);
      }

      // Region bounds: top of container to bottom of last step element
      var startY = containerY;
      var endY = containerY + (container.offsetHeight || 200);
      // For sidebar, use the sidebar wrapper bounds
      if (sidebar) {
        startY = getOffsetY(sidebar);
        endY = startY + sidebar.offsetHeight;
      }
      if (stepTextEls.length > 0) {
        var lastEl = stepTextEls[stepTextEls.length - 1];
        var lastY = getOffsetY(lastEl) + lastEl.offsetHeight;
        if (lastY > endY) endY = lastY;
      }

      regions.push({
        id: container.id || ('scrolly-' + idx),
        startY: startY,
        endY: endY,
        steps: steps,
      });
    });

    if (regions.length > 0 && window.parent !== window) {
      window.parent.postMessage({
        type: 'tlda-scrolly-regions',
        shapeId: shapeId,
        regions: regions,
      }, '*');
    }
  }

  // Install parent listeners on DOMContentLoaded, then measure
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function() {
      installCanvasListeners();
      hideEmbeddedTocs();
      letCanvasShowThrough();
      // processWebRCells(); // Disabled — live-html includes WebR runtime
      // Early reports for fast anchor resolution, later reports for render accuracy
      setTimeout(reportHeight, 200);
      setTimeout(reportHeight, 500);
      setTimeout(reportHeight, 2000);
      setTimeout(reportHeight, 5000);
      setTimeout(reportHeadings, 200);
      setTimeout(reportHeadings, 1000);
      setTimeout(reportHeadings, 3000);
      setTimeout(reportHeadings, 6000);
      setTimeout(reportScrollyRegions, 200);
      setTimeout(reportScrollyRegions, 1000);
      setTimeout(reportScrollyRegions, 3000);
      setTimeout(reportFigures, 500);
      setTimeout(reportFigures, 2000);
      setTimeout(reportFigures, 5000);
      setTimeout(reportMermaidDiagrams, 500);
      setTimeout(reportMermaidDiagrams, 2000);
      setTimeout(reportMermaidDiagrams, 5000);
    });
  } else {
    installCanvasListeners();
    hideEmbeddedTocs();
    letCanvasShowThrough();
    // processWebRCells(); // Disabled — live-html includes WebR runtime
    setTimeout(reportHeight, 100);
    setTimeout(reportHeight, 2000);
    setTimeout(reportHeadings, 500);
    setTimeout(reportHeadings, 2500);
    setTimeout(reportScrollyRegions, 500);
    setTimeout(reportScrollyRegions, 2500);
    setTimeout(reportFigures, 500);
    setTimeout(reportFigures, 2000);
    setTimeout(reportMermaidDiagrams, 500);
    setTimeout(reportMermaidDiagrams, 2000);
  }

  // Observe DOM mutations (webR output, KaTeX rendering, etc.)
  var lastHeight = 0;
  var debounceTimer = null;
  var observer = new MutationObserver(function(mutations) {
    // A tab pane becoming active changes which figures are on screen, and the
    // load-time reports only ever covered the pane that was active at load —
    // nothing else publishes figures afterwards, so a pane opened later would
    // keep whatever record an earlier report left at its figures' indices.
    // Re-report here instead. Only a class change on a pane that is active now
    // counts, so figure style writes (which never touch a pane's class) cannot
    // re-enter this.
    for (var mi = 0; mi < mutations.length; mi++) {
      var mt = mutations[mi];
      if (mt.type === 'attributes' && mt.attributeName === 'class' &&
          mt.target && mt.target.classList &&
          mt.target.classList.contains('tab-pane') &&
          mt.target.classList.contains('active')) {
        reportFigures();
        break;
      }
    }
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(function() {
      var h = contentHeight();
      if (Math.abs(h - lastHeight) > 10) {
        lastHeight = h;
        reportHeight();
        reportHeadings();
        reportScrollyRegions();
        // A height change means the page reflowed — a callout or code fold, an
        // image settling — and the figures moved with their text, so re-report
        // them; otherwise the canvas plates keep covering the spot the text
        // has flowed into.
        reportFigures();
        reportMermaidDiagrams();
      }
    }, 300);
  });

  // Follow <main>'s size as it changes, one report per frame, so the page on
  // the canvas grows and shrinks with a callout's own animation instead of
  // 300 ms after it. <main>, not body: body includes the height the parent
  // gives the frame, so observing it would feed back (measured on a chapter
  // and an exam: <main> is the same height in an 800 px and a 20000 px frame).
  var mainSizeFrame = 0;
  var mainSizeFollowed = false;
  function followMainSize() {
    var main = document.querySelector('main');
    if (mainSizeFollowed || !main || typeof ResizeObserver !== 'function') return;
    mainSizeFollowed = true;
    new ResizeObserver(function() {
      if (mainSizeFrame) return;
      mainSizeFrame = requestAnimationFrame(function() {
        mainSizeFrame = 0;
        var h = contentHeight();
        if (Math.abs(h - lastHeight) <= 10) return;
        lastHeight = h;
        reportHeight();
        reportHeadings();
        reportScrollyRegions();
        reportMermaidDiagrams();
      });
    }).observe(main);
  }

  // Start observing once DOM is ready
  function startObserver() {
    // <main> may not be parsed yet when body first exists.
    followMainSize();
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', followMainSize);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: false,
    });
  }

  if (document.body) {
    startObserver();
  } else {
    document.addEventListener('DOMContentLoaded', startObserver);
  }
})();
</script>
`

// A figure keeps its own size, whatever else is on its slide (Skip,
// 2026-11-11): slides have unbounded height and grow downward; nothing
// resizes to fit, neither pictures nor text. "Both clipping and resizing turn
// slides that might be a little ungainly into slides that are unusable."
//
// Two rules in reveal and its Quarto theme size a figure from the slide box:
//
// - `r-stretch`/`stretch`. Quarto adds `r-stretch` to a slide's lone figure
//   unless the slide is `.nostretch`, and reveal's layout then writes inline
//   width and height that fit the figure into the configured height minus
//   everything else on the slide. On a slide whose text passes that height the
//   remainder is 0 and the figure is drawn as a speck ("How to Write Subsample
//   Means", nsw-identification-nov03, 2026-11-11); every added line of text
//   shrinks it. Reveal re-runs that sizing on every layout pass, and it
//   overwrites the figure's authored inline width (`style="width:100.0%"`
//   there), so it cannot be undone afterwards -- only not started.
//   `unstretchSlideFigures` drops the classes from the HTML before reveal
//   loads, which is `.nostretch` for every slide: reveal finds nothing to
//   size and the figure keeps its authored width.
// - The theme's `.reveal img, .reveal video {max-height:95%}`: for a figure
//   that is a direct child of the section, 95% of the section's height. In the
//   canvas strip a section is as tall as its grown rect, so the cap moved with
//   the slide's text. The width cap stays: width is authored and fixed, and
//   figures, like text, wrap left to right.
//
// Quarto aligns an extracted figure with rules qualified by the stretch class
// (`.reveal .slide > img.r-stretch.quarto-figure-center`); the first three rules
// below are those, unqualified, so an alignment the author asked for survives.
// One style element, injected into every deck and never removed, so the
// canvas strip, Classroom and a published deck opened directly size a figure
// the same way.
const SLIDE_FIGURE_OWN_SIZE_CSS = [
  '.reveal .slides section>img,.reveal .slides section>video{max-height:none!important;align-self:flex-start}',
  '.reveal .slide>img.quarto-figure-center{display:block;margin-left:auto;margin-right:auto;align-self:center}',
  '.reveal .slide>img.quarto-figure-left{display:block;margin-left:0;margin-right:auto;align-self:flex-start}',
  '.reveal .slide>img.quarto-figure-right{display:block;margin-left:auto;margin-right:0;align-self:flex-end}',
].join('\n')
const SLIDE_FIGURE_OWN_SIZE_STYLE = `
<style id="tlda-slide-figure-own-size">
${SLIDE_FIGURE_OWN_SIZE_CSS}
</style>
`

// Quarto's Reveal theme pins `.reveal .slide aside, .reveal .slide div.aside`
// with `position: absolute; bottom: 20px` (and omits `bottom: auto` on
// `.scrollable`). Under unbounded-height slides, an out-of-flow aside collides
// with body content near or past the authored slide height and is invisible to
// `sec.scrollHeight` before growth, while a plain `position: relative` floats
// the aside in the middle of a short slide instead of pinning it to the bottom.
// Make visible non-stack slide sections column flexboxes and give slide asides
// `margin-top: auto` (`order: 99`) so an aside sits at the bottom of a short
// slide and below all body content on a tall slide across `_tldaDeck=1`,
// Classroom, and standalone/published decks. Speaker notes (`aside.notes`,
// owned by SPEAKER_NOTES_CSS) and `.reveal > aside.controls` stay untouched.
const SLIDE_ASIDE_FLOW_CSS = [
  '.reveal .slides section.present:not(.stack):not([hidden]),.reveal-viewport.reveal-scroll .scroll-page section:not(.stack):not([hidden]){display:flex!important;flex-direction:column;box-sizing:border-box}',
  '.reveal .slides section.present:not(.stack):not(.center):not([hidden]){min-height:100%}',
  '.reveal-viewport.reveal-scroll .scroll-page-content>section:not(.stack):not([hidden]){height:calc(var(--slide-height,100%) - var(--tlda-section-top,0px))!important;min-height:0!important}',
  '.reveal .slides section:not(.stack)>*{flex-shrink:0}',
  '.reveal .slides section aside:not(.notes),.reveal .slides section div.aside{position:relative!important;bottom:auto!important;top:auto!important;margin-top:auto!important;padding-top:0.75em;order:99}',
  '.reveal .slides section aside:not(.notes)~aside:not(.notes),.reveal .slides section div.aside~div.aside{margin-top:0.25em!important;padding-top:0}',
  '.reveal .slides section aside:not(.notes):empty,.reveal .slides section div.aside:empty{display:none;margin-top:0;padding-top:0}',
  '.reveal .slides section aside.notes{order:100}',
].join('\n')
const SLIDE_ASIDE_FLOW_STYLE = `
<style id="tlda-slide-aside-flow">
${SLIDE_ASIDE_FLOW_CSS}
</style>
`

const STRETCH_CLASS_TOKENS = new Set(['r-stretch', 'stretch'])

/**
 * Remove reveal's stretch classes from every img and video in a deck, so no
 * figure is sized from the room its slide has left. See
 * SLIDE_FIGURE_OWN_SIZE_CSS.
 */
export function unstretchSlideFigures(html) {
  return html.replace(/<(?:img|video)\b[^>]*>/gi, tag =>
    tag.replace(/(\sclass\s*=\s*)(["'])(.*?)\2/i, (attr, prefix, quote, value) => {
      const kept = value.split(/\s+/).filter(token => token && !STRETCH_CLASS_TOKENS.has(token))
      if (kept.length === value.split(/\s+/).filter(Boolean).length) return attr
      return kept.length ? `${prefix}${quote}${kept.join(' ')}${quote}` : ''
    }))
}

// Bridge script for reveal.js slides format.
// Navigates to the target slide, disables reveal's own navigation,
// and handles fragment stepping via postMessage from parent.
const SLIDES_BRIDGE_SCRIPT = `
<script>
(function() {
  var params = new URLSearchParams(window.location.search);
  var shapeId = params.get('_tldaShape') || '';
  var indexh = parseInt(params.get('_tldaH') || '0', 10);
  var indexv = parseInt(params.get('_tldaV') || '0', 10);
${PREVIEW_EYE_BRIDGE}
  var deckMode = params.get('_tldaDeck') === '1';
  var captureHold = deckMode && params.get('_tldaCapture') === '1';
  // Legacy per-slide iframes lock to their slide; a standalone deck page
  // (no parent) navigates natively instead. The lock exists for book-viewer
  // iframes that each show one slide -- without it, keys inside one frame
  // would walk the whole deck. Standalone has no parent to drive it, so
  // locking there strands every deck on slide 1 with dead keys.
  var legacySlideLock = legacySlideLockApplies(deckMode, window.parent !== window);
  var tldaWheelOwner = 'page';
  var tldaWheelViewportId = '';
  var slideBackground = null;
${RENDERED_LINE_MEASUREMENT_BRIDGE}

  function isVisibleColor(color) {
    return color && color !== 'transparent' && !/^rgba\\([^)]*,\\s*0\\s*\\)$/.test(color);
  }

  // The lock matrix, one definition for both lock sites so they cannot
  // drift: legacy mode pins its slide only when embedded. Deck mode never
  // locks (the parent drives it); standalone never locks (nothing would
  // drive it back, so the snap-back would eat all navigation, keys and
  // fragments included).
  function legacySlideLockApplies(deckModeFlag, isEmbedded) {
    return !deckModeFlag && isEmbedded;
  }

  function readSlideBackground() {
    // Effective color only: the theme var (--r-background-color) names what the
    // deck would paint opaque, not what shows once the containers go
    // transparent, and reporting it re-colors the solo canvas away from the
    // book canvas. Nothing visible means the canvas shows.
    var candidates = [
      document.querySelector('.reveal'),
      document.querySelector('.reveal .slides'),
      document.body,
      document.documentElement,
    ].filter(Boolean);
    for (var i = 0; i < candidates.length; i++) {
      var style = getComputedStyle(candidates[i]);
      if (isVisibleColor(style.backgroundColor)) return style.backgroundColor;
    }
    return 'transparent';
  }

  // ---- deck mode: the external coordinate frame ----------------------------
  //
  // In reveal, h/v are navigation structure. Only the current slide has a box,
  // so nothing is spatially anywhere:
  //
  //   reveal  gives  existence + address   (h, v, f)
  //   tlda    gives  position
  //
  // Reveal's scroll view supplies the first half: it wraps every slide in a
  // generated .scroll-page and gives each a real box. Measured on a 31-slide
  // deck, stacked vs view=scroll: sections with a real box went 4 -> 31.
  // It must be requested at INITIALIZE (the URL carries view=scroll); calling
  // configure({view:'scroll'}) or toggleScrollView() after load sets the config
  // and does NOT activate it.
  //
  // We take only the boxes, never reveal's placement. Every !important rule in
  // reveal's scroll CSS is on section -- those give the slide its box and its
  // scale, so we leave them alone. .scroll-page carries none, which is why
  // positioning the WRAPPERS does not fight anything.
  //
  // The rectangles are computed by the parent (src/loaders/deckLayout.ts) and
  // posted here. This side only applies numbers: one implementation of the
  // layout rule rather than one on each side of the iframe, and changing the
  // layout never touches this injected script.
  var pendingDeckLayout = null;
  var deckLayoutRetry = null;
  var deckLayoutStyle = null;
  // The page the parent last addressed: { section, index }. The only legitimate
  // moves in the strip are the parent's gotos, so this is where reveal belongs.
  var deckHeld = null;
  // Freshness counter for delayed capture fragment-gotos: a newer request
  // supersedes a still-settling one, whose delayed half must not step or
  // report for a slide the clone no longer addresses.
  var captureGotoSeq = 0;
  var walkthroughHeights = {};

  // The pages reveal actually built, in the order it built them.
  //
  // Enumerating .slides section instead is off by the hidden macro-definition
  // sections Quarto emits: measured on one deck, that gives 33 where reveal
  // builds 31 .scroll-page wrappers, so every rect after the first hidden
  // section lands on the wrong slide. The wrappers are what we position, so
  // they are also what we count -- one list, no correspondence to maintain.
  function deckPageElements() {
    return Array.prototype.slice.call(document.querySelectorAll('.scroll-page'));
  }

  function deckSectionOf(page) {
    return page.querySelector('section');
  }

  // Align full-layout capture clones with their native scroll bands.
  // Compact layout and the live strip keep their existing path.
  function nativeCaptureScroll() {
    return captureHold && !deckLayoutStyle && Reveal.isScrollView && Reveal.isScrollView()
      && Reveal.getConfig().scrollLayout === 'full' ? Reveal.scroll : null;
  }

  // The page whose slide carries a given reveal address.
  function deckPageAtAddress(h, v) {
    var captureScroll = nativeCaptureScroll();
    if (captureScroll) {
      // Auto-animate steps share a wrapper: its first section is not the
      // requested page. Reveal already owns that address-to-page mapping.
      var section = captureScroll.getSlideByIndices(h, v || 0);
      return section ? { section: section, index: h } : null;
    }
    var pages = document.querySelectorAll('.scroll-page');
    for (var i = 0; i < pages.length; i++) {
      var section = deckSectionOf(pages[i]);
      if (!section) continue;
      var at = Reveal.getIndices(section);
      if (at && at.h === h && (at.v || 0) === (v || 0)) return { section: section, index: i };
    }
    return null;
  }

  // Point reveal at the slide a fragment command names, so the step lands on
  // the slide the reader is looking at.
  //
  // Reveal's scroll view takes its active page from
  // scrollTop / (scrollHeight - offsetHeight). The deck strip never scrolls, so
  // that ratio is structurally 0 and always resolves to page 0 -- and it is
  // recomputed from layout(), not only from onScroll, so any layout pass puts
  // the active slide back to the first one however the address was set.
  // Addressing the slide when the command arrives wins that race by not
  // entering it; making the address stick does not. The same sync drives lazy
  // loading, which is why it is left alone rather than suppressed.
  //
  // Re-address only when needed. setCurrentScrollPage's third argument is
  // the vertical slide index; scroll-view triggers separately set fragments.
  function addressFragmentTarget(data) {
    if (!data || data.indexh === undefined || data.indexh === null) return;
    if (!Reveal.isScrollView || !Reveal.isScrollView() || !Reveal.setCurrentScrollPage) return;
    var found = deckPageAtAddress(data.indexh, data.indexv || 0);
    // Hold what the parent last addressed even when reveal is already there.
    if (found) deckHeld = { section: found.section, index: found.index };
    if (!found || Reveal.getCurrentSlide() === found.section) return;
    Reveal.setCurrentScrollPage(found.section, found.index, nativeCaptureScroll() ? (data.indexv || 0) : 0);
  }

  // Put reveal back on the page the parent addressed after a layout pass moved
  // it. In the strip nothing scrolls, so reveal's scroll-view address resolves
  // to the first page on every layout or resize pass (see addressFragmentTarget),
  // and it does so after layout() returns, so a re-assert made inside the pass
  // sees nothing to correct. A change onto the first page that the parent did
  // not ask for is that reset; any other move is left alone. It holds from the
  // first address, before the strip layout exists: the pass that resets the
  // address can come first.
  function holdDeckAddress(current) {
    if (!deckHeld || !Reveal.setCurrentScrollPage || !Reveal.isScrollView || !Reveal.isScrollView()) return false;
    if (current === deckHeld.section) return false;
    if (typeof captureHold === 'undefined' || !captureHold) {
      if (deckHeld.index === 0) return false;
      var pages = document.querySelectorAll('.scroll-page');
      if (!pages.length || current !== deckSectionOf(pages[0])) return false;
    }
    var heldV = nativeCaptureScroll() ? (Reveal.getIndices(deckHeld.section).v || 0) : 0;
    Reveal.setCurrentScrollPage(deckHeld.section, deckHeld.index, heldV);
    return true;
  }

  // The extent is enumerated per slide. Reveal's own getHorizontalSlides() and
  // getVerticalSlides() disagree with the slides themselves -- measured on one
  // deck in one call, they answered 2 and 0 against 4 real columns and verticals
  // to v=20, while getTotalSlides() answered 33 against 31 slides. So they are
  // not a source of extent here or anywhere.
  // Last per-slide content heights posted to the parent. The settle observer
  // below re-posts only when a height actually moves, so late arrivals
  // (figures, fonts) correct the layout once each instead of chattering.
  var lastPostedHeights = null;
  var lastPostedWidths = null;
  var deckHeightObserver = null;

  function deckContentHeights(pages) {
    // Measure the SLIDE SECTION, never the page: the page carries layout
    // scaffold (sticky clone, snap points) sized to whatever box was last
    // posted, so its scrollHeight grows with the box and ratchets upward
    // without bound -- measured live: box 8000 with scroll 16000 while the
    // section inside sat at box 1000 with scroll 1398. The section's box is
    // reveal-sized and independent of our layout, so its scrollHeight is the
    // content height and re-measures identically after every relayout.
    var groups = pages.map(function(page) {
      return Array.prototype.slice.call(page.querySelectorAll('section'));
    });
    var saved = [];
    groups.forEach(function(sections) {
      sections.forEach(function(sec) {
        if (!sec.classList.contains('stack')) saved.push({
          section: sec,
          height: sec.style.getPropertyValue('height'),
          priority: sec.style.getPropertyPriority('height'),
        });
      });
    });
    // Keep earlier real mutations, but discard only the temporary writes made
    // by this synchronous measurement. Otherwise our style observer schedules
    // another measurement after every read, even when no content has changed.
    var pendingMutations = deckHeightObserver ? deckHeightObserver.takeRecords() : [];
    try {
      saved.forEach(function(item) { item.section.style.setProperty('height', 'auto', 'important'); });
      // All writes precede all layout reads; restoring a section between reads
      // invalidated layout again for every remaining section of the deck.
      return groups.map(function(sections) {
        var tallest = 0;
        sections.forEach(function(sec) {
          tallest = Math.max(tallest, sec.scrollHeight || 0);
          var secRect = typeof sec.getBoundingClientRect === 'function' ? sec.getBoundingClientRect() : null;
          if (secRect && secRect.height > 0 && typeof sec.querySelectorAll === 'function') {
            var scale = (sec.offsetHeight || secRect.height) / secRect.height;
            var nodes = sec.querySelectorAll('p, li, dd, dt, blockquote, figcaption, caption, h1, h2, h3, h4, h5, h6, pre, table, .math.display, mjx-container[display="true"], .katex-display, .callout, img, svg, canvas, video, figure, .cell-output-display, .step-cue-margin-label');
            for (var j = 0; j < nodes.length; j++) {
              var n = nodes[j];
              if (!n || typeof n.getBoundingClientRect !== 'function') continue;
              if (n.closest && n.closest('mjx-assistive-mml, .MJX_Assistive_MathML, .katex-mathml, .fragment:not(.visible)')) continue;
              if (typeof getComputedStyle === 'function') {
                var visible = true;
                for (var cur = n; cur && cur !== sec; cur = cur.parentElement) {
                  var cs = getComputedStyle(cur);
                  if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse' || cs.contentVisibility === 'hidden' || parseFloat(cs.opacity) === 0)) {
                    visible = false;
                    break;
                  }
                }
                if (!visible) continue;
              }
              var r = n.getBoundingClientRect();
              if (r && r.width > 0 && r.height > 0 && r.bottom > secRect.top) {
                tallest = Math.max(tallest, (r.bottom - secRect.top) * scale);
              }
            }
          }
        });
        return Math.round(tallest);
      });
    } finally {
      saved.forEach(function(item) {
        if (item.height) item.section.style.setProperty('height', item.height, item.priority);
        else item.section.style.removeProperty('height');
      });
      if (deckHeightObserver) deckHeightObserver.takeRecords();
      if (pendingMutations.length) maybeRepostDeckExtent();
    }
  }

  function deckContentWidths(pages) {
    return pages.map(function(page) {
      var sections = page.querySelectorAll('section');
      var widest = 0;
      for (var i = 0; i < sections.length; i++) {
        var sec = sections[i];
        widest = Math.max(widest, sec.scrollWidth || 0, sec.offsetWidth || 0);
        var secRect = typeof sec.getBoundingClientRect === 'function' ? sec.getBoundingClientRect() : null;
        if (secRect && secRect.width > 0 && typeof sec.querySelectorAll === 'function') {
          var scale = (sec.offsetWidth || secRect.width) / secRect.width;
          // Step-cue labels sit in a column off the slide to the right.
          var nodes = sec.querySelectorAll('.math.display, mjx-container[display="true"], .katex-display, pre, table, img, svg, canvas, video, figure, .cell-output-display, .step-cue-margin-label');
          for (var j = 0; j < nodes.length; j++) {
            var n = nodes[j];
            if (!n || typeof n.getBoundingClientRect !== 'function') continue;
            if (n.closest && n.closest('mjx-assistive-mml, .MJX_Assistive_MathML, .katex-mathml')) continue;
            var r = n.getBoundingClientRect();
            if (r && r.width > 0 && r.height > 0 && r.right > secRect.left) {
              widest = Math.max(widest, (r.right - secRect.left) * scale);
            }
          }
        }
      }
      return Math.round(widest);
    });
  }

  function heightsMoved(heights) {
    if (!lastPostedHeights || lastPostedHeights.length !== heights.length) return true;
    for (var i = 0; i < heights.length; i++) {
      if (Math.abs(heights[i] - lastPostedHeights[i]) > 5) return true;
    }
    return false;
  }

  function widthsMoved(widths) {
    if (!lastPostedWidths || lastPostedWidths.length !== widths.length) return true;
    for (var i = 0; i < widths.length; i++) {
      if (Math.abs(widths[i] - lastPostedWidths[i]) > 5) return true;
    }
    return false;
  }

  /*__DECK_STEP_CUE_RUNTIME__*/

  function reportDeckExtent() {
    if (window.parent === window) return;
    var pages = deckPageElements();
    // Nothing to report until reveal has built its pages; the retry below is
    // what brings us back, the same wait the layout needs.
    if (!pages.length) return false;
    var heights = deckContentHeights(pages);
    var widths = deckContentWidths(pages);
    var slides = pages.map(function(page, i) {
      var el = deckSectionOf(page) || page;
      var at = Reveal.getIndices(el) || {};
      var entry = { index: i, indexh: at.h || 0, indexv: at.v || 0, id: el.id || '', contentHeight: heights[i], contentWidth: widths[i] };
      var heading = el.querySelector('h1[data-source-line],h2[data-source-line]');
      if (heading && !heading.hasAttribute('data-source-file')) entry.sourceLine = Number(heading.getAttribute('data-source-line'));
      if (params.get('_tldaWriting') === '1' && walkthroughHeights[i]) entry.walkthroughHeight = walkthroughHeights[i];
      enrichDeckExtentSlide(entry, el, i);
      return entry;
    });
    // The authored slide size travels with the extent so the parent can compute
    // placement from this one message. Threading it through document state
    // instead would give the layout a second input that can disagree.
    var config = Reveal.getConfig ? Reveal.getConfig() : {};
    window.parent.postMessage({
      type: 'tlda-deck-extent',
      shapeId: shapeId,
      slides: slides,
      width: config.width || 960,
      height: config.height || 700,
      scale: Reveal.getScale ? Reveal.getScale() : 1,
    }, '*');
    lastPostedHeights = heights;
    lastPostedWidths = widths;
    observeDeckHeights();
  }

  // Re-post the extent when slide content settles at a new height. Figures
  // and fonts arrive after reveal builds its pages, so the first post often
  // measures short; the parent grows that slide's box to fit -- a tall slide
  // stays tall. Deliberately NOT a ResizeObserver: our boxes are fixed by
  // design and content growth is overflow, which no box resize reports.
  // Widths never change here, so a taller box cannot reflow text and move
  // heights again: posts stop when the content stops, by the check below.
  //
  // Late arrivals are not only images and fonts. A webR or OJS cell adds its
  // output (editor, plots, tables) by script seconds after the deck loads,
  // and reveal's own lazy loading and fragment steps add and resize nodes
  // too. None of those fire a load event. On 2026-11-10 Skip's slide 13
  // ("Exercise: CausalDoku Again") kept its authored height while the two
  // plots its code drew landed below the frame, where the next slide painted
  // over them: "MY SLIDE 13 CLIPS ... SLIDES ARE NEVER TO CLIP". So every
  // mutation under .slides is a candidate: the debounce coalesces bursts and
  // heightsMoved() drops the ones that changed nothing, which is what keeps
  // this from chattering during reveal's own layout passes.
  var deckHeightsSettled = false;
  var deckHeightTimer = null;
  function maybeRepostDeckExtent() {
    if (deckHeightTimer) clearTimeout(deckHeightTimer);
    deckHeightTimer = setTimeout(function() {
      deckHeightTimer = null;
      var pages = deckPageElements();
      if (!pages.length) return;
      if (heightsMoved(deckContentHeights(pages)) || widthsMoved(deckContentWidths(pages))) reportDeckExtent();
    }, 250);
  }
  function observeDeckHeights() {
    if (deckHeightsSettled) return;
    deckHeightsSettled = true;
    window.addEventListener('load', maybeRepostDeckExtent);
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(maybeRepostDeckExtent);
    }
    var slidesEl = document.querySelector('.slides');
    if (slidesEl) slidesEl.addEventListener('load', maybeRepostDeckExtent, true);
    if (slidesEl && window.MutationObserver) {
      deckHeightObserver = new MutationObserver(maybeRepostDeckExtent);
      deckHeightObserver.observe(slidesEl, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['style', 'class', 'src', 'hidden', 'width', 'height'],
      });
    }
  }

  function applyDeckLayout(layout) {
    if (!layout || !layout.rects || !layout.rects.length) return;
    pendingDeckLayout = layout;

    // The parent's reply usually arrives BEFORE reveal has finished switching
    // into scroll view, and the wrappers we position do not exist until it has.
    // Measured on pic-dev: the extent went out, the layout came back, and every
    // slide stayed at (0,0) because this returned early and nothing ever ran
    // again. Storing it and waiting for a caller that never comes is the whole
    // bug, so the retry is the fix rather than an optimisation.
    if (!Reveal.isScrollView || !Reveal.isScrollView() || !document.querySelector('.scroll-page')) {
      if (deckLayoutRetry) clearTimeout(deckLayoutRetry);
      deckLayoutRetry = setTimeout(function() { applyDeckLayout(pendingDeckLayout); }, 100);
      return;
    }
    if (deckLayoutRetry) { clearTimeout(deckLayoutRetry); deckLayoutRetry = null; }

    var pages = document.querySelectorAll('.scroll-page');
    if (!pages.length) return;

    if (!deckLayoutStyle) {
      deckLayoutStyle = document.createElement('style');
      document.head.appendChild(deckLayoutStyle);
    }
    // =========================================================================
    // DO NOT CHANGE — SLIDE UNCLIPPING INVARIANT (Skip, 2026-11-05):
    //
    // Skip's rule, in his words minus the swearing (this script ships inside
    // every served and published page, so his exact quote cannot live here):
    // slide rects must not clip; if content overflows, let it, and a faint
    // line through it does not matter. Make it less brittle rather than
    // designing around correct measurement. This was done once and then
    // undone, so the comment says: don't change it.
    //
    // Every wrapper in the Reveal scroll-view strip (.reveal-viewport, .reveal,
    // .slides, .scroll-page, .scroll-page-sticky, .scroll-page-content, and
    // section / section.scrollable) MUST stay overflow:visible!important with
    // max-height:none!important. Slide rects position the slide and draw the
    // faint parent frame; they MUST NEVER clip overflowing content, even when
    // contentHeight has not been measured yet or under-measures.
    // =========================================================================
    deckLayoutStyle.textContent = [
      '.reveal-viewport.reveal-scroll{overflow:visible!important}',
      '.reveal-viewport.reveal-scroll .slides{display:block!important;position:relative!important;width:max-content!important;height:max-content!important;overflow:visible!important}',
      '.reveal-viewport.reveal-scroll .scroll-page{position:absolute!important;margin:0!important;overflow:visible!important;max-height:none!important;contain:none!important}',
      // Reveal sizes these from the VIEWPORT, and our viewport is the whole
      // strip -- measured, each page's inner box came out 31000px tall with the
      // slide centred 14500px down it, which is why the canvas looked empty.
      // They belong to the slide's own rect instead.
      '.reveal-viewport.reveal-scroll .scroll-page-sticky{position:relative!important;height:100%!important;top:auto!important;overflow:visible!important;max-height:none!important}',
      // Height pins the box to the slide; overflow must NOT clip it.
      //
      // Reveal gives .scroll-page-content overflow:hidden because in its own
      // scroll view a page is a viewport-sized window. Here the page IS the
      // slide and the canvas is infinite, so a slide whose content runs long
      // should spill downward onto empty canvas rather than be cut off.
      //
      // Measured: content ending at 1535px inside a 1000px box was clipped at
      // 1000; with overflow visible it renders in full. Everything else in the
      // chain -- sticky, section, page -- was already visible, so this one rule
      // was the whole of it.
      '.reveal-viewport.reveal-scroll .scroll-page-content{height:100%!important;overflow:visible!important;max-height:none!important;contain:none!important}',
      '.reveal-viewport.reveal-scroll .slides section,.reveal-viewport.reveal-scroll .slides section.scrollable{overflow:visible!important;max-height:none!important}',
      // Reveal's .r-stack > * sets margin:auto, which in CSS Grid vertically
      // centres shorter fragments inside the tallest fragment's grid cell even
      // when align-items:start is set on .r-stack -- making equations jump from
      // the middle of the slide to the top on fragment advance. Pin to top.
      '.reveal .r-stack>*{margin-top:0!important}',
      // The slide section is reveal-centred (top:50% plus translate(-50%,-50%))
      // inside its page, so in a grown page the content starts (H-1000)/2 below
      // the top and ends that far past the box: measured, every grown slide on
      // one deck overshot by exactly its offset (worst 234px), and the
      // strip-sized iframe viewport cut it there -- the severed equation at the
      // frame with empty canvas below. Pin grown sections to the page top:
      // tops parallel, bottoms free.
      //
      // Fitting pages keep paged reveal's vertical placement instead. Paged
      // reveal offsets each non-stack slide top=(H-contentH)/2 when centring
      // is on (its layout(), measured in the served bundle); pinning those
      // too dragged every title/section slide to the top-left corner
      // (measured: "Review" at y~25 in the app against y~455 static). So the
      // section top is a per-page value, not a constant: grown and
      // uncentred pages sit at 0 (the pin), fitting centred pages sit at
      // reveal's own offset. A stylesheet !important carrying a per-page
      // custom property holds against reveal's later inline tops, which
      // would otherwise re-assert its scroll-view numbers over ours.
      // Nothing about the section's display changes: this reuses reveal's
      // positioning path rather than restyling slide contents. Direct child
      // only: anything nested keeps reveal's behaviour relative to its
      // outer.
      '.reveal-viewport.reveal-scroll .scroll-page-content>section{top:var(--tlda-section-top,0px)!important;left:0!important;transform:none!important}',
      // Reveal's scroll-snap markers. They are siblings of the slide inside
      // .scroll-page, they inherit the strip's height the same way the boxes
      // above did -- measured at 1290 x 31000, 39 of them -- and being later in
      // DOM order they paint over the slide and take every pointer. That is
      // Skip's report that the browse tool doesn't interact with anything: a real click landed on
      // .scroll-snap-point and never reached the code cell underneath.
      //
      // We drive navigation from the canvas, so reveal's snapping has nothing
      // to do here. Size them to their page and take them out of hit-testing.
      '.reveal-viewport.reveal-scroll .scroll-snap-point{height:100%!important;pointer-events:none!important}',
      // A slide's images are part of the flat page, not objects to pick up.
      // Left draggable, a pen or finger pressed on a plot in Browse starts the
      // browser's native image drag, which swallows the gesture.
      '.reveal-viewport.reveal-scroll img{-webkit-user-drag:none!important;user-select:none!important;-webkit-touch-callout:none!important}',
      // The canvas is the slide background. Authored per-slide backgrounds
      // still paint inside the page; otherwise only the hairline below defines
      // the slide boundary.
      '.reveal-viewport.reveal-scroll .scroll-page{background:transparent!important}',
    ].join('\\n');

    // The parent grows a rect exactly when the measured content height
    // exceeds the authored height (deckLayout), so a rect taller than
    // authored IS grown by the same numbers -- not a second opinion, and
    // the same getConfig() call the extent reported, so it cannot disagree.
    var deckConfig = Reveal.getConfig ? Reveal.getConfig() : {};
    var authoredHeight = deckConfig.height || 700;
    var byIndex = {};
    for (var i = 0; i < layout.rects.length; i++) byIndex[layout.rects[i].index] = layout.rects[i];
    for (var p = 0; p < pages.length; p++) {
      var rect = byIndex[p];
      if (!rect) continue;
      pages[p].style.setProperty('left', rect.x + 'px', 'important');
      pages[p].style.setProperty('top', rect.y + 'px', 'important');
      pages[p].style.setProperty('width', rect.width + 'px', 'important');
      pages[p].style.setProperty('height', rect.height + 'px', 'important');
      // Reveal's own --slide-scale is fitted to the viewport too (measured at 2
      // against a strip-sized one). The rect IS the authored slide box, so the
      // slide draws at 1:1 inside it and the CANVAS does the scaling.
      pages[p].style.setProperty('--slide-width', rect.width + 'px');
      pages[p].style.setProperty('--slide-height', rect.height + 'px');
      pages[p].style.setProperty('--slide-scale', '1');
    }

    // The parent already supplied the page boxes. Native Reveal.layout()
    // rebuilds viewport-sized scroll pages and progress markers here, forcing
    // layout after the writes above and resetting the current slide/fragment.
    // Figures keep their own size by stylesheet (SLIDE_FIGURE_OWN_SIZE_CSS).

    // Section tops. Grown
    // pages pin at 0 (the severed-equation repair); fitting pages take
    // reveal's own offset when its centring condition holds --
    // config.center, or the slide's own .center class -- and stacks and
    // uncentred pages pin like grown ones. The scroll view forces section
    // height to the slide box, so content height needs the temporary
    // height:auto, with the previous inline value put back exactly.
    var centerDefault = deckConfig.center !== false;
    for (var q = 0; q < pages.length; q++) {
      var rectQ = byIndex[q];
      if (!rectQ) continue;
      var sec = deckSectionOf(pages[q]);
      var secTop = 0;
      if (
        sec &&
        rectQ.height <= authoredHeight &&
        !sec.classList.contains('stack') &&
        (centerDefault || sec.classList.contains('center'))
      ) {
        var prevH = sec.style.getPropertyValue('height');
        var prevPri = sec.style.getPropertyPriority('height');
        sec.style.setProperty('height', 'auto', 'important');
        var contentH = sec.scrollHeight || 0;
        if (prevH) sec.style.setProperty('height', prevH, prevPri);
        else sec.style.removeProperty('height');
        secTop = Math.max((rectQ.height - contentH) / 2, 0);
      }
      pages[q].style.setProperty('--tlda-section-top', Math.round(secTop) + 'px');
    }
  }

  // ---- tlda navigator handshake -------------------------------------------
  //
  // A deck-mode iframe hides Reveal's native controls only once tlda's own
  // navigator is up to replace them. The default state of a deck is native
  // controls visible; the parent posts {type:'tlda-nav-active'} on navigator
  // mount/unmount and whenever the iframe reports ready (which covers rebuilds
  // and late loads). A page where both are hidden is unnavigable, and that
  // state is unreachable by construction: no navigator, no hiding.
  //
  // Legacy per-slide iframes (!deckMode) are always parent-driven, so they keep
  // the unconditional hide they always had.
  var tldaNavHideRules = [
    '.reveal .controls { display: none !important; }',
    '.reveal .progress { display: none !important; }',
    '.reveal .slide-number { display: none !important; }',
    '.reveal .slide-menu-button { display: none !important; }',
    '.slide-menu-wrapper { display: none !important; }',
    '.slide-menu { display: none !important; }',
    '.slide-menu-overlay { display: none !important; }',
    '.reveal .slide-chalkboard-buttons { display: none !important; }',
    '.reveal .footer { display: none !important; }',
    '.reveal .slide-logo { display: none !important; }',
  ];
  var tldaNavStyle = null;
  var tldaNativeConfig = null;
  var tldaNavWanted = false;

  function setTldaNavActive(active) {
    tldaNavWanted = !!active;
    if (typeof Reveal === 'undefined' || !Reveal.isReady || !Reveal.isReady()) return;
    if (!deckMode) return;
    if (tldaNavWanted) {
      if (!tldaNativeConfig && Reveal.getConfig) {
        var c = Reveal.getConfig() || {};
        tldaNativeConfig = {
          keyboard: c.keyboard, controls: c.controls, touch: c.touch,
          mouseWheel: c.mouseWheel, embedded: c.embedded, progress: c.progress,
          slideNumber: c.slideNumber, hash: c.hash, history: c.history,
          overview: c.overview,
        };
      }
      Reveal.configure({
        keyboard: false,
        controls: false,
        touch: false,
        mouseWheel: false,
        embedded: true,
        progress: false,
        slideNumber: false,
        hash: false,
        history: false,
        overview: false,
      });
      if (!tldaNavStyle) {
        tldaNavStyle = document.createElement('style');
        tldaNavStyle.textContent = tldaNavHideRules.join('\\n');
        document.head.appendChild(tldaNavStyle);
      }
    } else {
      if (tldaNavStyle) { tldaNavStyle.remove(); tldaNavStyle = null; }
      if (tldaNativeConfig) Reveal.configure(tldaNativeConfig);
    }
  }

  // Registered outside init: a handshake arriving before Reveal is ready is
  // stored, not lost, and init() applies it.
  window.addEventListener('message', function(e) {
    if (e.source === window.parent && e.data && e.data.type === 'tlda-walkthrough-heights' && params.get('_tldaWriting') === '1') {
      var nextHeights = e.data.heights || {};
      if (JSON.stringify(nextHeights) !== JSON.stringify(walkthroughHeights)) {
        walkthroughHeights = nextHeights;
        if (typeof Reveal !== 'undefined' && Reveal.isReady && Reveal.isReady()) reportDeckExtent();
      }
    }
    if (e.data && e.data.type === 'tlda-nav-active' && deckMode) setTldaNavActive(!!e.data.active);
  });

  // Quarto/Reveal speaker notes (::: {.notes} -> <aside class="notes">).
  // Hidden by default; shown below the slide's content when toggled on from
  // the deck toolbar ({ type: 'tlda-speaker-notes', show: boolean }).
  var SPEAKER_NOTES_CSS = [
    'html[data-tlda-notes="hide"] .reveal aside.notes { display: none !important; }',
    'html[data-tlda-notes="show"] .reveal .slides section aside.notes:not(:empty) {',
    '  display: block !important;',
    '  position: static !important;',
    '  box-sizing: border-box !important;',
    '  width: 100% !important;',
    '  max-height: none !important;',
    '  overflow: visible !important;',
    '  margin-top: 1.25em !important;',
    '  padding: 0.75em 0.95em !important;',
    '  border-top: 1px solid rgba(128, 128, 128, 0.28) !important;',
    '  border-radius: 6px !important;',
    '  background: rgba(128, 128, 128, 0.06) !important;',
    '  color: inherit !important;',
    '  font-size: 0.62em !important;',
    '  line-height: 1.45 !important;',
    '  text-align: left !important;',
    '}',
    'html[data-tlda-notes="show"] .reveal .slides section aside.notes:not(:empty)::before {',
    '  content: "Notes";',
    '  display: block;',
    '  margin-bottom: 0.35em;',
    '  font-size: 0.78em;',
    '  font-weight: 600;',
    '  letter-spacing: 0.06em;',
    '  text-transform: uppercase;',
    '  opacity: 0.6;',
    '}',
    'html[data-tlda-notes="show"] .reveal .slides section aside.notes > :first-child { margin-top: 0 !important; }',
    'html[data-tlda-notes="show"] .reveal .slides section aside.notes > :last-child { margin-bottom: 0 !important; }',
  ].join('\\n');
  function ensureSpeakerNotesStyle() {
    if (document.getElementById('tlda-speaker-notes-style')) return;
    var style = document.createElement('style');
    style.id = 'tlda-speaker-notes-style';
    style.textContent = SPEAKER_NOTES_CSS;
    (document.head || document.documentElement).appendChild(style);
  }
  function setSpeakerNotesShown(show) {
    ensureSpeakerNotesStyle();
    var next = show ? 'show' : 'hide';
    var prev = document.documentElement.getAttribute('data-tlda-notes');
    if (prev === next) return;
    document.documentElement.setAttribute('data-tlda-notes', next);
    if (prev !== null || deckHeightsSettled) {
      if (typeof Reveal !== 'undefined' && Reveal.isReady && Reveal.isReady()) {
        reportDeckExtent();
      } else {
        maybeRepostDeckExtent();
      }
    }
  }
  if (deckMode) {
    setSpeakerNotesShown(false);
  }

  // Mid-zoom sketch of a deck (the parent asks for it below a zoom level):
  // text drawn as gray bars, headings darker, figures kept and stilled, every
  // fragment in its final state. A slide the parent marks revealed shows in
  // full. CSS only; the layout is the deck's own.
  var GESTALT_SLIDE = 'html.tlda-gestalt .reveal .slides section:not(.tlda-gestalt-reveal)';
  var GESTALT_TEXT = ':is(p, li, dt, dd, td, th, figcaption, blockquote)';
  var GESTALT_HEAD = ':is(h1, h2, h3, h4, h5, h6)';
  var GESTALT_ALL = ':is(p, li, dt, dd, td, th, figcaption, blockquote, pre, h1, h2, h3, h4, h5, h6)';
  function gestaltBars(color) {
    return 'repeating-linear-gradient(to bottom, transparent 0 0.3lh, ' + color + ' 0.3lh 0.75lh, transparent 0.75lh 1lh) !important';
  }
  function ensureGestaltStyle() {
    if (document.getElementById('tlda-gestalt-style')) return;
    var style = document.createElement('style');
    style.id = 'tlda-gestalt-style';
    style.textContent = [
      GESTALT_SLIDE + ' ' + GESTALT_ALL + ', ' + GESTALT_SLIDE + ' ' + GESTALT_ALL + ' :not(svg):not(svg *) { color: transparent !important; text-shadow: none !important; }',
      GESTALT_SLIDE + ' ' + GESTALT_TEXT + ' { background-image: ' + gestaltBars('#cfd4d9') + '; }',
      GESTALT_SLIDE + ' ' + GESTALT_HEAD + ' { background-image: ' + gestaltBars('#8e959c') + '; }',
      GESTALT_SLIDE + ' :is(pre, mjx-container[display="true"], .math.display, .katex-display) { background: #e2e6e9 !important; border-radius: 4px; }',
      GESTALT_SLIDE + ' .fragment:not(.fade-out):not(.current-visible) { opacity: 1 !important; visibility: inherit !important; }',
      GESTALT_SLIDE + ' .fragment.fade-out { visibility: hidden !important; }',
      GESTALT_SLIDE + ' svg * { animation-play-state: paused !important; }',
    ].join(' ');
    (document.head || document.documentElement).appendChild(style);
  }
  function setGestalt(on) {
    if (on) ensureGestaltStyle();
    document.documentElement.classList.toggle('tlda-gestalt', !!on);
    var svgs = document.querySelectorAll('svg');
    for (var i = 0; i < svgs.length; i++) {
      var svg = svgs[i];
      if (on && svg.pauseAnimations) svg.pauseAnimations();
      else if (!on && svg.unpauseAnimations) svg.unpauseAnimations();
    }
    if (!on) revealGestaltSlide(null);
  }
  function revealGestaltSlide(at) {
    var shown = document.querySelectorAll('section.tlda-gestalt-reveal');
    for (var i = 0; i < shown.length; i++) shown[i].classList.remove('tlda-gestalt-reveal');
    if (!at || typeof Reveal === 'undefined' || !Reveal.getSlide) return;
    var node = Reveal.getSlide(at.h, at.v);
    // A vertical stack nests slides in an outer section; reveal both.
    while (node && node.nodeName && node.nodeName.toLowerCase() === 'section') {
      node.classList.add('tlda-gestalt-reveal');
      node = node.parentElement;
    }
  }
  window.addEventListener('message', function(e) {
    if (!e.data || !deckMode) return;
    if (e.data.type === 'tlda-gestalt') setGestalt(!!e.data.on);
    else if (e.data.type === 'tlda-gestalt-reveal') revealGestaltSlide(e.data.slide);
    else if (e.data.type === 'tlda-speaker-notes') setSpeakerNotesShown(!!e.data.show);
  });

  // Registered outside init for the same reason: images whose bytes arrive
  // before Reveal is ready are already complete at the first pass, and every
  // later arrival fires this natively. Reveal swaps data-src to src in its
  // own visibility sweep and in loadSlidesNear, but no layout pass follows
  // either. Load does not bubble, hence capture. Video elements never fire
  // load for data readiness, so they get their own earliest sufficient
  // native signal below.
  document.addEventListener('load', function(e) {
    if (!deckMode || !e.target || (e.target.nodeName || '').toLowerCase() !== 'img') return;
    // Re-evaluate --tlda-section-top after a late or lazy image load: a slide
    // whose figure was 0px at initial layout had a tall centering offset that
    // would otherwise push the now-loaded content past the bottom of the rect.
    if (pendingDeckLayout) applyDeckLayout(pendingDeckLayout);
  }, true);
  document.addEventListener('loadedmetadata', function(e) {
    if (!deckMode || !e.target || (e.target.nodeName || '').toLowerCase() !== 'video') return;
    if (pendingDeckLayout) applyDeckLayout(pendingDeckLayout);
  }, true);
  document.addEventListener('dragstart', function(e) {
    if (e.target && e.target.closest && e.target.closest('img, svg')) e.preventDefault();
  }, true);

  function init() {
    if (typeof Reveal === 'undefined' || !Reveal.isReady || !Reveal.isReady()) {
      setTimeout(init, 100);
      return;
    }

    // App deck views retain figure descriptions for assistive technology,
    // without the visible hover payloads carried by existing builds.
    if (deckMode) {
      document.querySelectorAll('[data-tip], [title]').forEach(function(node) {
        if (!node.closest('figure, .r-stack, .cell-output-display') &&
            !node.matches('img, svg, canvas, video') &&
            !node.querySelector('figure, .r-stack, img, svg, canvas, video')) return;
        var title = node.getAttribute('title');
        if (title && !node.hasAttribute('aria-label')) node.setAttribute('aria-label', title);
        node.removeAttribute('data-tip');
        node.removeAttribute('title');
      });
      document.querySelectorAll('figure svg > title, .cell-output-display svg > title').forEach(function(title) {
        var description = document.createElementNS('http://www.w3.org/2000/svg', 'desc');
        Array.from(title.attributes).forEach(function(attribute) { description.setAttribute(attribute.name, attribute.value); });
        description.textContent = title.textContent;
        title.replaceWith(description);
      });
    }

    bindXrefHovers();
    bindSplitXrefNavigation();
    bindPageLinkNavigation();
    installDeckStepCues(document, Reveal);

    // Legacy per-slide iframes lock to one slide. Deck-mode iframes keep the
    // whole Reveal instance alive and are driven by parent messages.
    // Standalone skips the pin so native navigation (and deep links) work.
    if (legacySlideLock) Reveal.slide(indexh, indexv, 0);

    if (deckMode) {
      // Reveal builds its .scroll-page wrappers asynchronously, so neither half
      // can run at init: the extent has nothing to enumerate and the layout has
      // nothing to position. One retry drives both.
      (function announceDeck() {
        if (reportDeckExtent() === false) {
          setTimeout(announceDeck, 100);
          return;
        }
        applyDeckLayout(pendingDeckLayout);
      })();
    }

    // Signal parent that this slide is ready to show (triggers fade-in)
    setTimeout(function() {
      if (window.parent !== window) {
        window.parent.postMessage({ type: 'tlda-slide-ready', shapeId: shapeId }, '*');
      }
    }, 150);

    // Reveal's own navigation stays on until tlda's navigator claims the deck
    // (see the handshake above). Legacy per-slide iframes are always
    // parent-driven, so they take the unconditional hide they always had.
    if (!deckMode) {
      Reveal.configure({
        keyboard: false,
        controls: false,
        touch: false,
        mouseWheel: false,
        embedded: true,
        progress: false,
        slideNumber: false,
        hash: false,
        history: false,
        overview: false,
      });
    } else {
      setTldaNavActive(tldaNavWanted);
    }

    // Prevent reveal from changing slides (lock to this slide). Embedded
    // legacy iframes only: standalone lets every move stand.
    Reveal.on('slidechanged', function(ev) {
      if (legacySlideLock && (ev.indexh !== indexh || ev.indexv !== indexv)) {
        Reveal.slide(indexh, indexv, 0);
      }
      if (deckMode && holdDeckAddress(ev.currentSlide)) return;
      if (deckMode) {
        reportRevealEvent();
        reportSlideHeight();
      }
    });

    // Layout rules apply always; the navigation-hiding rules join them only for
    // legacy per-slide iframes. Deck-mode hiding arrives via the handshake.
    // Decks take the chapter background treatment: the reveal containers go
    // transparent so the canvas shows through in book and solo alike (one path;
    // his forced-white line and quarto's theme white underneath it both lose to
    // the !important). Per-slide authored backgrounds on section are left
    // alone. No frame rule here: the iframe viewport is exactly strip-sized,
    // so a .scroll-page outline falls outside the viewport and clips on every
    // outer edge (measured: vertical lines only). The parent draws each
    // slide's frame as canvas overlay divs from the same layout this bridge
    // applies, with breathing room the viewport cannot give.
    var styleRules = [
      'html, body { overflow: visible !important; margin: 0; background: transparent !important; }',
      '.reveal, .reveal .slides, .reveal .slides section { overflow: visible !important; }',
      '.reveal .r-stack > * { margin-top: 0 !important; }',
      '.reveal { background: transparent !important; }',
    ];
    // The capture clone uses Reveal's own scroll view. Keep its viewport as
    // the scroller: the strip's overflow-visible rule otherwise scrolls the
    // outer document while Reveal sees scrollTop=0 and reselects slide one.
    if (captureHold) styleRules.push(
      'html { height: 100%; overflow: hidden !important; }',
      'body.reveal-viewport.reveal-scroll { height: 100%; overflow-y: auto !important; overflow-x: visible !important; --slide-scale: 1 !important; }',
      '.reveal-viewport.reveal-scroll .slides { overflow: visible !important; }',
      '.reveal-scroll .scroll-page, .reveal-scroll .scroll-page-sticky, .reveal-scroll .scroll-page-content { overflow: visible !important; max-height: none !important; contain: none !important; }',
      '.reveal .slides section, .reveal .slides section.scrollable { overflow: visible !important; max-height: none !important; contain: none !important; }',
      'body.reveal-scroll[data-tlda-capture-isolated="1"] .scroll-page:not([data-tlda-capture-active="1"]), body[data-tlda-capture-isolated="1"] .reveal-scroll .scroll-page:not([data-tlda-capture-active="1"]) { visibility: hidden !important; pointer-events: none !important; }'
    );
    if (!deckMode) styleRules = styleRules.concat(tldaNavHideRules);
    var style = document.createElement('style');
    style.textContent = styleRules.join('\\n');
    document.head.appendChild(style);

    // Read AFTER the rules above apply: reading earlier sees quarto's own
    // body background and caches it, and the +50ms report then posts that
    // stale color forever (measured: solo canvas gray against book white).
    slideBackground = slideBackground || readSlideBackground();

    function reportSlideHeight() {
      if (window.parent === window) return;
      var slide = Reveal.getCurrentSlide();
      if (!slide) return;
      var scale = Reveal.getScale ? Reveal.getScale() : 1;
      // Measure the slide, never the document. body.scrollHeight and
      // documentElement.scrollHeight are a function of the height the PARENT
      // last applied from this very report: reveal centres .slides in the
      // viewport, so half the container falls below the content and counts into
      // both. Measured on an 18-slide deck at container heights 1000..3000, they
      // came back as H/2 + 1562 — so every report asked for more than it had just
      // been given, and the parent's minH = current.props.h clamp meant the
      // height could only climb. That is the continuous bounce: a ratchet whose
      // gaps halve, which stalls against the parent's 5px gate and restarts from
      // the bottom whenever anything perturbs the height.
      //
      // scrollHeight and offsetHeight are in the deck's authored coordinate
      // space and do not move with the container — measured constant across the
      // same 1000..3000 sweep, in both directions. Because .slides is centred,
      // content that overflows its slide element by d needs d of room above it
      // as well, so the box that shows all of it is 2*scrollHeight - offsetHeight
      // (and just offsetHeight when nothing overflows). That value is what the
      // old ratchet was blindly climbing towards: it settles at the same height,
      // in two writes instead of an unbounded chase.
      var deckH = Math.max(
        2 * (slide.scrollHeight || 0) - (slide.offsetHeight || 0),
        slide.offsetHeight || 0
      );
      var h = deckH * (scale || 1);
      window.parent.postMessage({
        type: 'tlda-resize',
        shapeId: shapeId,
        height: Math.ceil(h),
      }, '*');
    }

    function reportSlideBackground() {
      if (window.parent === window) return;
      window.parent.postMessage({
        type: 'tlda-slide-background',
        shapeId: shapeId,
        color: slideBackground || 'transparent',
      }, '*');
    }

    // Capture clone only: scroll the addressed section into the clone
    // viewport. Callers do this BEFORE applying a fragment count, never
    // at report time: Reveal's scroll view derives fragment progress from
    // scroll position (onScroll -> syncScrollPosition activates the
    // fragment trigger whose scroll band holds scrollTop), so a scroll
    // after fragments are stepped re-derives and can revert their state.
    // The walk grows the clone iframe when a slide's overflowed content
    // outgrows it; that height change re-lays the scroll pages, so the
    // scroll position a goto established points at a different page and
    // the section's box becomes a document offset instead of a viewport
    // position. Scrolling here re-establishes the position; the caller
    // then waits for the scroll to settle and applies the fragment count,
    // which steps fragments directly in compact layout. Full layout uses
    // the native group position below instead. Live decks never carry the
    // capture flag, and a laid-out strip still never scrolls.
    function scrollSlideForCapture(section, request, seq) {
      if (!captureHold || deckLayoutStyle || !section) return;
      if (nativeCaptureScroll()) {
        if (seq !== captureGotoSeq) return false;
        try {
          scrollCaptureToFragment(section, 0);
        } catch (error) {
          if (seq === captureGotoSeq) {
            window.parent.postMessage({ type: 'tlda-fragment-state', requestId: request.requestId,
              shapeId: shapeId, error: error.message }, '*');
          }
          // Stop the dispatch before it schedules a success acknowledgement.
          return false;
        }
        return seq === captureGotoSeq;
      }
      try {
        if (section.scrollIntoView) section.scrollIntoView({
          behavior: 'instant',
          block: 'center',
          inline: 'center',
        });
      } catch (scrollError) { /* the reported box shows where the slide lies */ }
    }

    // Capture-only second half of tlda-fragment-goto, run after the scroll
    // settle: verify the clone still addresses the requested section
    // before stepping fragments or reporting. A superseded request (a
    // newer capture goto arrived during the settle) does nothing; the
    // newer request owns the clone and its report. A stale current-slide
    // pointer gets one bounded re-address and settle. A target that is
    // still wrong after that retry is never stepped and never reported:
    // the walk's navigation timeout is the honest outcome, not another
    // slide measured under this request's name. The delayed report
    // rechecks freshness and target again, because a superseding address
    // can land between stepping and reporting.
    // The clone is not on the slide it was sent to even after one re-address.
    // Say so, naming both slides, instead of leaving the walk to time out
    // with no cause: the walk's "timed out waiting for tlda-fragment-state"
    // was this case or plain load, and nothing told them apart.
    function reportMisaddressed(gotoData, gotoTarget, landed) {
      var want = Reveal.getIndices(gotoTarget) || {};
      var got = landed ? (Reveal.getIndices(landed) || {}) : null;
      window.parent.postMessage({
        type: 'tlda-fragment-state',
        requestId: typeof gotoData.requestId === 'string' ? gotoData.requestId : null,
        shapeId: shapeId,
        error: 'the clone is on ' + (got ? 'slide h' + got.h + 'v' + (got.v || 0) + (landed.id ? ' (' + landed.id + ')' : '') : 'no slide')
          + ', not the addressed slide h' + want.h + 'v' + (want.v || 0) + (gotoTarget.id ? ' (' + gotoTarget.id + ')' : '')
          + ', after one re-address',
      }, '*');
    }

    function applyCaptureFragmentGoto(gotoData, gotoCount, gotoTarget, gotoSeq, retried) {
      if (gotoSeq !== captureGotoSeq) return;
      var current = Reveal.getCurrentSlide && Reveal.getCurrentSlide();
      if (gotoTarget && current !== gotoTarget) {
        if (!retried) {
          addressFragmentTarget(gotoData);
          setTimeout(function() { applyCaptureFragmentGoto(gotoData, gotoCount, gotoTarget, gotoSeq, true); }, 50);
        } else {
          reportMisaddressed(gotoData, gotoTarget, current);
        }
        return;
      }
      try {
        goToVisibleFragmentCount(gotoCount);
      } catch (error) {
        if (!nativeCaptureScroll()) throw error;
        if (gotoSeq !== captureGotoSeq) return;
        window.parent.postMessage({ type: 'tlda-fragment-state', requestId: gotoData.requestId,
          shapeId: shapeId, error: error.message }, '*');
        return;
      }
      setTimeout(function() {
        if (gotoSeq !== captureGotoSeq) return;
        var now = Reveal.getCurrentSlide && Reveal.getCurrentSlide();
        if (gotoTarget && now !== gotoTarget) {
          if (!retried) {
            addressFragmentTarget(gotoData);
            setTimeout(function() { applyCaptureFragmentGoto(gotoData, gotoCount, gotoTarget, gotoSeq, true); }, 50);
          } else {
            reportMisaddressed(gotoData, gotoTarget, now);
          }
          return;
        }
        whenCurrentSlideImagesLoaded(10000, function() {
          if (gotoSeq !== captureGotoSeq) return;
          var landed = Reveal.getCurrentSlide && Reveal.getCurrentSlide();
          if (gotoTarget && landed !== gotoTarget) {
            reportMisaddressed(gotoData, gotoTarget, landed);
            return;
          }
          var actual = getVisibleFragmentCount();
          if (actual.current !== gotoCount) {
            window.parent.postMessage({ type: 'tlda-fragment-state', requestId: gotoData.requestId,
              error: 'capture goto expected visible groups ' + gotoCount + ', observed ' + actual.current + '/' + actual.total }, '*');
            return;
          }
          reportFragmentState(gotoData.requestId);
          reportSlideHeight();
        }, now || gotoTarget);
      }, 50);
    }

    function isolateCaptureSlide(slide) {
      if (!captureHold || deckLayoutStyle || !slide || !slide.closest) return;
      var activePage = slide.closest('.scroll-page');
      if (!activePage) return;
      var prior = document.querySelectorAll('.scroll-page[data-tlda-capture-active="1"]');
      for (var pi = 0; pi < prior.length; pi++) {
        if (prior[pi] !== activePage) prior[pi].removeAttribute('data-tlda-capture-active');
      }
      activePage.setAttribute('data-tlda-capture-active', '1');
      if (document.body) document.body.setAttribute('data-tlda-capture-isolated', '1');
    }

    // Report fragment state to parent (for SlidesNavigator)
    function reportFragmentState(requestId, cause) {
      if (window.parent === window) return;
      var slide = Reveal.getCurrentSlide();
      if (!slide) return;
      isolateCaptureSlide(slide);
      var fragments = slide.querySelectorAll('.fragment');
      var total = 0;
      var current = 0;
      // Count unique fragment indices
      var indices = new Set();
      for (var i = 0; i < fragments.length; i++) {
        var idx = fragments[i].getAttribute('data-fragment-index');
        if (idx !== null) indices.add(idx);
        else indices.add('auto-' + i);
      }
      total = indices.size;
      // Count visible fragments
      for (var i = 0; i < fragments.length; i++) {
        if (fragments[i].classList.contains('visible')) {
          var idx = fragments[i].getAttribute('data-fragment-index');
          if (idx !== null) indices.delete(idx);
          else indices.delete('auto-' + i);
        }
      }
      current = total - indices.size;
      // Address the SLIDE, not the strip position. In deck-strip scroll mode
      // the goto path calls setCurrentScrollPage(section, pageIndex, 0), so the
      // argumentless getIndices() answers with that page index as h and 0 as v.
      // The parent keys fragment state by the address reportDeckExtent sent,
      // which is Reveal.getIndices(element) -- the slide's real h/v. Reporting
      // the position instead files every report under a key the navigator never
      // looks up, so a deck whose slides have verticals loses fragment stepping
      // entirely and Next walks past a slide's fragments. Measured on one deck:
      // the two disagreed on 32 of 35 pages, agreeing only where page index
      // happened to equal h with v = 0.
      var at = Reveal.getIndices(slide) || {};
      // Viewport-relative box of the addressed slide, for capture invokers
      // that clip a native screenshot to it. Never throws: a report that
      // throws would break the walk's settle, so failure reads as null and
      // the invoker refuses to capture rather than guessing a region.
      var slideBox = null;
      try {
        var rect = slide.getBoundingClientRect();
        if (rect) {
          // Reveal pins the section to the authored slide box even when
          // its content is taller or wider (e.g. display math). The reader
          // must capture that overflow too, while keeping the section's
          // layout width at the authored size so prose never reflows.
          var captureWidth = captureHold && slide.offsetWidth > 0
            ? Math.max(rect.width, slide.scrollWidth * rect.width / slide.offsetWidth)
            : rect.width;
          var captureHeight = captureHold && slide.offsetHeight > 0
            ? Math.max(rect.height, slide.scrollHeight * rect.height / slide.offsetHeight)
            : rect.height;
          if (captureHold && typeof slide.querySelectorAll === 'function') {
            var contentNodes = slide.querySelectorAll('p, li, dd, dt, blockquote, figcaption, caption, h1, h2, h3, h4, h5, h6, pre, table, .math.display, mjx-container[display="true"], .katex-display, .callout, img, svg, canvas, video, figure, .cell-output-display');
            for (var ci = 0; ci < contentNodes.length; ci++) {
              var cn = contentNodes[ci];
              if (!cn || typeof cn.getBoundingClientRect !== 'function') continue;
              if (cn.closest && cn.closest('mjx-assistive-mml, .MJX_Assistive_MathML, .katex-mathml, .fragment:not(.visible)')) continue;
              var cnVisible = true;
              if (typeof getComputedStyle === 'function') {
                for (var cur = cn; cur && cur !== slide; cur = cur.parentElement) {
                  var cs = getComputedStyle(cur);
                  if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse' || cs.contentVisibility === 'hidden' || parseFloat(cs.opacity) === 0)) {
                    cnVisible = false;
                    break;
                  }
                }
              }
              if (!cnVisible) continue;
              var cr = cn.getBoundingClientRect();
              if (cr && cr.width > 0 && cr.height > 0) {
                if (cr.right - rect.left > captureWidth) captureWidth = cr.right - rect.left;
                if (cr.bottom - rect.top > captureHeight) captureHeight = cr.bottom - rect.top;
              }
            }
          }
          slideBox = { x: rect.left, y: rect.top, w: captureWidth, h: captureHeight };
          if (captureHold) {
            slideBox.authoredWidth = rect.width;
            slideBox.offsetWidth = slide.offsetWidth;
            slideBox.scrollWidth = slide.scrollWidth;
            slideBox.authoredHeight = rect.height;
            slideBox.offsetHeight = slide.offsetHeight;
            slideBox.scrollHeight = slide.scrollHeight;
          }
        }
      } catch (boxError) { slideBox = null; }
      window.parent.postMessage({
        type: 'tlda-fragment-state',
        requestId: typeof requestId === 'string' ? requestId : null,
        // The command whose carrying out sent this report: the one it answers,
        // or the one running when Reveal fired the event it reports.
        cause: typeof cause === 'string' ? cause : typeof requestId === 'string' ? requestId : null,
        shapeId: shapeId,
        indexh: at.h,
        indexv: at.v || 0,
        current: current,
        total: total,
        slideBox: slideBox,
      }, '*');
    }

    function getVisibleFragmentCount() {
      var slide = Reveal.getCurrentSlide();
      if (!slide) return { current: 0, total: 0 };
      var fragments = slide.querySelectorAll('.fragment');
      var all = new Set();
      var visible = new Set();
      for (var i = 0; i < fragments.length; i++) {
        var idx = fragments[i].getAttribute('data-fragment-index');
        var key = idx !== null ? idx : 'auto-' + i;
        all.add(key);
        if (fragments[i].classList.contains('visible')) {
          visible.add(key);
        }
      }
      return { current: visible.size, total: all.size };
    }

    // In full layout each native band is one viewport tall. Its midpoint
    // corresponds to the native snap position once the viewport midpoint is
    // subtracted. Use Reveal's ranges/groups, including auto-animate pages,
    // rather than stepping visibility independently of its scroll controller.
    function scrollCaptureToFragment(section, target) {
      var seq = captureGotoSeq;
      var scroll = nativeCaptureScroll();
      var slideTrigger = scroll.getScrollTriggerBySlide(section);
      if (!slideTrigger) throw new Error('capture scroll has no native page for ' + (section && section.id));
      var groups = slideTrigger.page.scrollTriggers;
      var count = Math.max(0, Math.min(target, Math.max(0, groups.length - 1)));
      var range = groups.length ? groups[count].range : slideTrigger.range;
      var viewport = scroll.viewportElement;
      var top = (range[0] + range[1]) / 2 * viewport.scrollHeight - viewport.offsetHeight / 2;
      viewport.scrollTo({ top: Math.max(0, Math.min(top, viewport.scrollHeight - viewport.offsetHeight)), behavior: 'instant' });
      // Apply the same operation the subsequent native scroll event runs.
      // Keeping its active triggers and position together makes that event
      // idempotent; it no longer undoes a separately stepped fragment count.
      scroll.syncScrollPosition();
      if (seq !== captureGotoSeq) return;
      if (Reveal.getCurrentSlide() !== section) throw new Error('capture scroll did not select native page ' + section.id);
      // The atomic PNG copy also calls this operation. A selected trigger
      // can already be active while its DOM was changed during readiness;
      // reapply that same native group, at its matching scroll position.
      if (groups.length && getVisibleFragmentCount().current !== count) groups[count].activate();
    }

    function goToVisibleFragmentCount(target) {
      if (nativeCaptureScroll()) {
        scrollCaptureToFragment(Reveal.getCurrentSlide(), target);
        return;
      }
      var state = getVisibleFragmentCount();
      var clamped = Math.max(0, Math.min(target, state.total));
      var guard = state.total + 2;
      while (state.current < clamped && guard-- > 0) {
        Reveal.nextFragment ? Reveal.nextFragment() : Reveal.next();
        state = getVisibleFragmentCount();
      }
      while (state.current > clamped && guard-- > 0) {
        Reveal.prevFragment ? Reveal.prevFragment() : Reveal.prev();
        state = getVisibleFragmentCount();
      }
    }

    // Per-request closure only: selection and supersession use the existing
    // native fragment operation and capture navigation generation.
    tldaPrepareCaptureSnapshot = function(expected) {
      var slide = Reveal.getCurrentSlide();
      function observed() {
        var currentSlide = Reveal.getCurrentSlide();
        var at = currentSlide && Reveal.getIndices(currentSlide);
        var groups = getVisibleFragmentCount();
        return { slideId: currentSlide ? currentSlide.id : null, indexh: at ? at.h : null,
          indexv: at ? (at.v || 0) : null, current: groups.current, total: groups.total };
      }
      function failure(reason) {
        return new Error('PNG snapshot ' + reason + ': expected ' + JSON.stringify(expected) + ', observed ' + JSON.stringify(observed()));
      }
      if (!captureHold || !expected || typeof expected.slideId !== 'string'
        || !Number.isInteger(expected.indexh) || expected.indexh < 0
        || !Number.isInteger(expected.indexv) || expected.indexv < 0
        || !Number.isInteger(expected.current) || expected.current < 0
        || !Number.isInteger(expected.total) || expected.total < expected.current) throw failure('invalid request');
      var seq = ++captureGotoSeq;
      function assertOwned() {
        if (seq !== captureGotoSeq) throw failure('superseded generation ' + seq + ' by ' + captureGotoSeq);
      }
      function select() {
        assertOwned();
        var actual = observed();
        if (Reveal.getCurrentSlide() !== slide || actual.slideId !== expected.slideId
          || actual.indexh !== expected.indexh || actual.indexv !== expected.indexv) throw failure('wrong slide');
        goToVisibleFragmentCount(expected.current);
        assertOwned();
        actual = observed();
        if (Reveal.getCurrentSlide() !== slide || actual.slideId !== expected.slideId
          || actual.indexh !== expected.indexh || actual.indexv !== expected.indexv
          || actual.current !== expected.current || actual.total !== expected.total) throw failure('unmet state');
        return actual;
      }
      function mediaState() {
        return Array.from(slide.querySelectorAll('img')).map(function(img) {
          return { img: img, src: img.getAttribute('src'), srcset: img.getAttribute('srcset'), currentSrc: img.currentSrc };
        });
      }
      var preparedMedia;
      // Select before readiness so media revealed by the native operation is
      // included. The existing loader includes hidden fragment images too.
      select();
      var ready = Promise.resolve(document.fonts && document.fonts.ready).then(function() {
        return new Promise(function(resolve) { requestAnimationFrame(function() { requestAnimationFrame(resolve); }); });
      }).then(function() {
        select();
        promoteSlideLazyMedia(slide);
        var loadingMedia = mediaState();
        return new Promise(function(resolve, reject) {
          whenCurrentSlideImagesLoaded(10000, function(result) {
            try {
              assertOwned();
              if (result && result.timedOut) throw failure('media readiness timed out');
              preparedMedia = mediaState();
              if (preparedMedia.length !== loadingMedia.length || preparedMedia.some(function(item, i) {
                var before = loadingMedia[i];
                return item.img !== before.img || item.src !== before.src || item.srcset !== before.srcset;
              })) throw failure('media changed during readiness');
              resolve();
            } catch (err) { reject(err); }
          }, slide);
        });
      });
      return { slide: slide, ready: ready, assertOwned: assertOwned, freeze: function() {
        var actual = select();
        var media = mediaState();
        // A final native restoration may reveal content, but cannot silently
        // introduce new/unprepared images. Such a request fails, never retries.
        if (!preparedMedia || media.length !== preparedMedia.length || media.some(function(item, i) {
          var prior = preparedMedia[i];
          return item.img !== prior.img || item.src !== prior.src || item.srcset !== prior.srcset
            || item.currentSrc !== prior.currentSrc || (item.src && !item.img.complete);
        })) throw failure('media changed after readiness');
        return actual;
      } };
    };

    // Bring in the images for the slides the reader can actually see.
    //
    // Quarto emits every figure as a lazy img with data-src, never an eager
    // one with src -- measured on the built deck: 34 lazy, 0 eager. Reveal
    // swaps data-src to src in its visibility sweep, and in scroll view that
    // sweep decides what is near FROM SCROLL POSITION. The strip never scrolls
    // (see the deck CSS above), so the sweep always answers with the same few
    // slides and every other figure stays unloaded for the life of the deck.
    // Skip: "the picture on the Friday's Lab slide is there. From then on, I
    // don't see pictures."
    //
    // This is the third symptom of that one cause, after navigation and
    // fragments. The next person will meet a fourth.
    //
    // The slidechanged event is NOT the missing half -- measured, it fires on
    // every move, 14 for 14. The loader is simply never called, so call it.
    //
    // Neighbours, not just the target: the deck is one row and he presents
    // zoomed out, so the camera shows more than the slide it is addressed to.
    // The distance is reveal's own configured viewDistance rather than a
    // literal -- and when reveal does not state one we load the target alone
    // rather than inventing a number. Unloading is deliberately left to reveal.
    // Run done once every img in the current slide has finished loading
    // (or failed), promoting a still-lazy data-src first, within maxMs.
    //
    // The target argument is the section the goto addressed. In the scroll-view strip
    // Reveal's own current slide can still be the one before it (setCurrentScrollPage
    // sets the address, not Reveal's pointer), so asking Reveal answers for the
    // wrong slide: a single-slide capture then waited on slide 1's pictures and
    // screenshotted slide 3 before its figure had loaded. A range from slide 1
    // hid it, because visiting slide 2 had already preloaded slide 3.
    function promoteSlideLazyMedia(section) {
      if (!section) return;
      if (Reveal.loadSlide) Reveal.loadSlide(section);
      if (typeof section.querySelectorAll !== 'function') return;
      var media = section.querySelectorAll('img, video, source, iframe');
      for (var mi = 0; mi < media.length; mi++) {
        var el = media[mi];
        var src = el.getAttribute('src');
        var dataSrc = el.getAttribute('data-src');
        if (!src && dataSrc) {
          el.setAttribute('src', dataSrc);
          src = dataSrc;
        }
        // In captureHold mode, Reveal's scroll-view visibility listener runs
        // unloadSlide() on scroll events and reverts [data-lazy-loaded] elements
        // back to data-src. Retain data-src and strip data-lazy-loaded so
        // scrollSlideForCapture cannot unload figures before the screenshot.
        if (captureHold && src) {
          if (!dataSrc) el.setAttribute('data-src', src);
          if (el.removeAttribute) el.removeAttribute('data-lazy-loaded');
        }
      }
    }

    function whenCurrentSlideImagesLoaded(maxMs, done, target) {
      var section = target || (Reveal.getCurrentSlide && Reveal.getCurrentSlide());
      promoteSlideLazyMedia(section);
      var imgs = section && typeof section.querySelectorAll === 'function'
        ? Array.prototype.slice.call(section.querySelectorAll('img'))
        : [];
      var pending = 0;
      var finished = false;
      var timer = null;
      function finish(timedOut) {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        done({ timedOut: !!timedOut });
      }
      function one() { pending -= 1; if (pending <= 0) finish(); }
      function settleDecoded(imgEl) {
        if (captureHold && typeof imgEl.decode === 'function') {
          var p = imgEl.decode();
          if (p && typeof p.then === 'function') {
            p.then(one, one);
            return;
          }
        }
        one();
      }
      for (var i = 0; i < imgs.length; i++) {
        var img = imgs[i];
        if (!img.getAttribute('src') && img.getAttribute('data-src')) img.setAttribute('src', img.getAttribute('data-src'));
        if (!img.getAttribute('src')) continue;
        // complete is terminal either way: loaded (naturalWidth > 0) or already
        // failed (naturalWidth 0). A failed image fired its error before any
        // listener could be attached, so waiting on it would run to the bound.
        if (img.complete) {
          if (captureHold && img.naturalWidth > 0 && typeof img.decode === 'function') {
            pending += 1;
            settleDecoded(img);
          }
          continue;
        }
        pending += 1;
        (function(targetImg) {
          targetImg.addEventListener('load', function() { settleDecoded(targetImg); }, { once: true });
          targetImg.addEventListener('error', one, { once: true });
        })(img);
      }
      if (pending <= 0) { finish(); return; }
      timer = setTimeout(function() { finish(true); }, maxMs);
    }

    function loadSlidesNear(pages, index) {
      if (!Reveal.loadSlide || !pages || !pages.length) return;
      var config = Reveal.getConfig ? Reveal.getConfig() : null;
      var distance = config && typeof config.viewDistance === 'number' ? config.viewDistance : 0;
      var first = Math.max(0, index - distance);
      var last = Math.min(pages.length - 1, index + distance);
      for (var li = first; li <= last; li++) {
        var section = pages[li].querySelector('section');
        if (section) promoteSlideLazyMedia(section);
      }
    }

    // Report initial fragment state
    setTimeout(reportSlideBackground, 50);
    // A frame's first report says it is a load, not a reader's step: a parent
    // that stepped the old frame (a slide hover) must not take it for one.
    setTimeout(function() { reportFragmentState(null, 'tlda-frame-load'); }, 200);
    setTimeout(reportSlideHeight, 200);
    setTimeout(reportSlideHeight, 800);
    setTimeout(reportSlideHeight, 2000);
    setTimeout(reportSlideHeight, 5000);
    setTimeout(reportSlideHeight, 8000);

    if (window.ResizeObserver) {
      var resizeObserver = new ResizeObserver(function() {
        reportSlideHeight();
      });
      resizeObserver.observe(document.documentElement);
      if (document.body) resizeObserver.observe(document.body);
      var currentSlideForResize = Reveal.getCurrentSlide();
      if (currentSlideForResize) resizeObserver.observe(currentSlideForResize);
    }
    if (window.MutationObserver && document.body) {
      var mutationTimer = null;
      var mutationObserver = new MutationObserver(function() {
        if (mutationTimer) clearTimeout(mutationTimer);
        mutationTimer = setTimeout(reportSlideHeight, 100);
      });
      mutationObserver.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
      });
    }

    // The request id of the parent's command being carried out, while it runs.
    // Reveal fires its fragment and slide events synchronously inside the call
    // that causes them, so a report sent from an event during a command names
    // that command as its cause, and any other event (the reader's own keys or
    // clicks) names none. A parent that tags its commands can then tell its own
    // changes from the reader's by what caused them. The report's requestId
    // stays what it was, the answer to a command: a walk waiting for its answer
    // must not take a report sent part way through the command for it.
    var commandRequestId = null;
    function underCommand(requestId, run) {
      var outer = commandRequestId;
      commandRequestId = typeof requestId === 'string' ? requestId : null;
      try { run(); } finally { commandRequestId = outer; }
    }
    function reportRevealEvent() {
      reportFragmentState(null, commandRequestId);
    }

    // Report on every fragment change
    Reveal.on('fragmentshown', reportRevealEvent);
    Reveal.on('fragmenthidden', reportRevealEvent);
    Reveal.on('fragmentshown', reportSlideHeight);
    Reveal.on('fragmenthidden', reportSlideHeight);

    // Listen for messages from parent (edge tap zones, dark mode)
    window.addEventListener('message', function(e) {
      if (!e.data || !e.data.type) return;
      underCommand(e.data.requestId, function() { handleParentMessage(e); });
    });
    function handleParentMessage(e) {
      // Step the fragment directly rather than through next()/prev(). In the
      // deck strip nothing scrolls, so reveal's scroll view treats next() as a
      // navigation it cannot perform and the fragment never advances -- which
      // left the deck stuck on a fragment slide once its address started
      // moving. nextFragment()/prevFragment() act on the current slide's
      // fragments without navigating, and availableFragments() above already
      // guarantees there is one to step.
      if (e.data.type === 'tlda-fragment-next') {
        if (captureHold) captureGotoSeq++;
        addressFragmentTarget(e.data);
        var avail = Reveal.availableFragments();
        if (avail && avail.next) {
          if (nativeCaptureScroll()) {
            applyCaptureFragmentGoto(e.data, getVisibleFragmentCount().current + 1,
              deckHeld && deckHeld.section, captureGotoSeq, false);
            return;
          }
          var nextReqId = e.data.requestId;
          if (Reveal.nextFragment) Reveal.nextFragment(); else Reveal.next();
          setTimeout(function() {
            if (captureHold) {
              whenCurrentSlideImagesLoaded(10000, function() { reportFragmentState(nextReqId); }, deckHeld && deckHeld.section);
            } else {
              reportFragmentState(nextReqId);
            }
          }, 50);
        }
      }
      if (e.data.type === 'tlda-fragment-prev') {
        if (captureHold) captureGotoSeq++;
        addressFragmentTarget(e.data);
        var avail = Reveal.availableFragments();
        if (avail && avail.prev) {
          if (nativeCaptureScroll()) {
            applyCaptureFragmentGoto(e.data, getVisibleFragmentCount().current - 1,
              deckHeld && deckHeld.section, captureGotoSeq, false);
            return;
          }
          var prevReqId = e.data.requestId;
          if (Reveal.prevFragment) Reveal.prevFragment(); else Reveal.prev();
          setTimeout(function() {
            if (captureHold) {
              whenCurrentSlideImagesLoaded(10000, function() { reportFragmentState(prevReqId); }, deckHeld && deckHeld.section);
            } else {
              reportFragmentState(prevReqId);
            }
          }, 50);
        }
      }
      if (e.data.type === 'tlda-read-panel-tabs' && captureHold) {
        var tabSection = (deckHeld && deckHeld.section) || Reveal.getCurrentSlide();
        var captureTabs = tabSection ? Array.from(tabSection.querySelectorAll('.panel-tabset [role="tab"][aria-controls]')).filter(function(tab) {
          return !tab.closest('aside.notes, .notes, .discussion, .hidden');
        }) : [];
        window.parent.postMessage({ type: 'tlda-panel-tabs', requestId: e.data.requestId,
          defaults: captureTabs.filter(function(tab) { return tab.getAttribute('aria-selected') === 'true'; }).map(function(tab) { return tab.getAttribute('aria-controls'); }),
          extra: captureTabs.filter(function(tab) { return tab.getAttribute('aria-selected') !== 'true'; }).map(function(tab) { return { pane: tab.getAttribute('aria-controls'), label: (tab.textContent || '').trim() }; }) }, '*');
      }
      if (e.data.type === 'tlda-fragment-goto') {
        addressFragmentTarget(e.data);
        if (captureHold && Array.isArray(e.data.tabPanes)) {
          try {
            var targetSection = (deckHeld && deckHeld.section) || Reveal.getCurrentSlide();
            e.data.tabPanes.forEach(function(pane) {
              var tab = Array.from(targetSection.querySelectorAll('.panel-tabset [role="tab"][aria-controls]')).find(function(tab) { return tab.getAttribute('aria-controls') === pane; });
              if (!tab) throw new Error('capture tab ' + pane + ' is absent');
              tab.click();
              if (tab.getAttribute('aria-selected') !== 'true') throw new Error('capture tab ' + pane + ' did not activate');
            });
          } catch (error) {
            window.parent.postMessage({ type: 'tlda-fragment-state', requestId: e.data.requestId, error: error.message }, '*');
            return;
          }
        }
        if (captureHold && !deckLayoutStyle) {
          // Capture clone: re-establish the scroll position BEFORE the
          // fragment count is applied (see scrollSlideForCapture). The
          // addressed section is the one addressFragmentTarget just held;
          // Reveal's own current slide can still be the previous one. The
          // settle lets the scroll view process the scroll (and re-derive
          // whatever fragment state it maps to the new position) before
          // applyCaptureFragmentGoto verifies the target. Full layout then
          // selects the requested native scroll band; compact keeps its
          // existing direct fragment operation.
          var gotoData = e.data;
          var gotoCount = parseInt(e.data.current || '0', 10) || 0;
          var gotoTarget = deckHeld && deckHeld.section;
          var gotoSeq = ++captureGotoSeq;
          if (scrollSlideForCapture(gotoTarget || (Reveal.getCurrentSlide && Reveal.getCurrentSlide()), gotoData, gotoSeq) === false) return;
          setTimeout(function() { applyCaptureFragmentGoto(gotoData, gotoCount, gotoTarget, gotoSeq, false); }, 50);
        } else {
          if (captureHold) captureGotoSeq++;
          goToVisibleFragmentCount(parseInt(e.data.current || '0', 10) || 0);
          setTimeout(function() { reportFragmentState(e.data.requestId); }, 50);
          setTimeout(reportSlideHeight, 50);
        }
      }
      if (e.data.type === 'tlda-slide-goto') {
        // A new capture address supersedes any fragment-goto still
        // settling: invalidate its freshness token so its delayed half
        // cannot re-address the clone back to the older slide.
        if (captureHold) captureGotoSeq++;
        var slideGotoSeq = captureGotoSeq;
        var gotoH = e.data.indexh || 0;
        var gotoV = e.data.indexv || 0;
        // The deck strip does not scroll: the CSS above makes
        // .reveal-viewport.reveal-scroll overflow:visible and absolutely
        // positions every .scroll-page, because tlda flies a camera over the
        // strip instead. Reveal's scroll view tracks its address from scroll
        // position, so with nothing scrolling Reveal.slide() moves nothing and
        // getCurrentSlide() stays on the first slide forever. That is what fed
        // reportFragmentState a permanent 0/0 and made the navigator skip every
        // fragment. setCurrentScrollPage sets the address without scrolling;
        // once it is right, availableFragments() and next() drive fragments
        // normally, so nothing else here has to change.
        var movedByScrollPage = false;
        var gotoTargetSection = null;
        if (nativeCaptureScroll()) {
          var capturePage = deckPageAtAddress(gotoH, gotoV);
          if (capturePage) {
            deckHeld = capturePage;
            Reveal.setCurrentScrollPage(capturePage.section, gotoH, gotoV);
            gotoTargetSection = capturePage.section;
            movedByScrollPage = true;
          }
        } else if (Reveal.isScrollView && Reveal.isScrollView() && Reveal.setCurrentScrollPage) {
          var gotoPages = document.querySelectorAll('.scroll-page');
          for (var gi = 0; gi < gotoPages.length; gi++) {
            var gotoSection = gotoPages[gi].querySelector('section');
            if (!gotoSection) continue;
            var gotoIdx = Reveal.getIndices(gotoSection);
            if (gotoIdx && gotoIdx.h === gotoH && (gotoIdx.v || 0) === gotoV) {
              deckHeld = { section: gotoSection, index: gi };
              // Only re-set the scroll page when moving to a DIFFERENT slide
              // (or during a capture scrollIntoView pass): setCurrentScrollPage's
              // third argument is the fragment index, so calling it with 0 when
              // Reveal is already on gotoSection rewinds the user's fragments.
              if (Reveal.getCurrentSlide() !== gotoSection || e.data.scrollIntoView === true) {
                Reveal.setCurrentScrollPage(gotoSection, gi, 0);
              }
              loadSlidesNear(gotoPages, gi);
              movedByScrollPage = true;
              gotoTargetSection = gotoSection;
              break;
            }
          }
        }
        if (!movedByScrollPage) {
          var curIdx = Reveal.getIndices ? Reveal.getIndices() : null;
          if (!curIdx || curIdx.h !== gotoH || (curIdx.v || 0) !== gotoV) {
            Reveal.slide(gotoH, gotoV, 0);
          }
        }
        // Capture hold only: the linearizer walk asks the CLONE to scroll
        // the addressed slide into its own viewport so a native screenshot
        // sees it whole. Walk-only flag — the live navigator never sends it
        // — and refused whenever the strip layout is applied (a laid-out
        // deck never scrolls, see above), so reader scroll is untouched
        // either way. The +50ms report below carries the resulting box.
        if (e.data.scrollIntoView === true && !deckLayoutStyle) {
          // Scroll the section this goto addressed, not Reveal's current
          // slide: in the scroll-view strip setCurrentScrollPage sets the
          // address without moving Reveal's pointer (see
          // whenCurrentSlideImagesLoaded's target), so getCurrentSlide()
          // can still be the previous slide and the scroll would centre
          // the wrong page.
          if (scrollSlideForCapture(gotoTargetSection || (Reveal.getCurrentSlide && Reveal.getCurrentSlide()), e.data, slideGotoSeq) === false) return;
        }
        // Capture hold only (the scrollIntoView flag is walk-only): answer
        // when the addressed slide's images have loaded, not 50 ms after the
        // address. The walk publishes the frame for a native screenshot as
        // soon as this report arrives, and a lazily loaded figure that is
        // still in flight screenshots as an empty body under its bullets.
        // Measured 2026-10-21 on Skip's quality-assurance deck: the 1 MB
        // coverage figure (sb-5-3, 9,608 points) came back empty in capture
        // after capture while the 11 KB one beside it rendered; both are
        // complete on disk and served. Bounded: a figure that never loads
        // still gets its report, with whatever is there.
        if (e.data.scrollIntoView === true) {
          var gotoRequestId = e.data.requestId;
          whenCurrentSlideImagesLoaded(10000, function() {
            reportFragmentState(gotoRequestId);
            reportSlideHeight();
          }, gotoTargetSection);
        } else {
          setTimeout(function() { reportFragmentState(e.data.requestId); }, 50);
          setTimeout(reportSlideHeight, 50);
        }
      }
      if (e.data.type === 'tlda-deck-layout') {
        // Arrives whenever the parent recomputes placement, including before
        // Reveal is ready — applyDeckLayout keeps it and the deck-mode branch in
        // init() replays it, so neither order loses the layout.
        applyDeckLayout(e.data.layout);
      }
      if (e.data.type === 'tlda-wheel-owner') {
        tldaWheelOwner = e.data.owner === 'clip' ? 'clip' : 'page';
        tldaWheelViewportId = tldaWheelOwner === 'clip' ? (e.data.viewportId || '') : '';
      }
    }

    // Pointer presses stay native; report them so parent chrome can dismiss.
    document.addEventListener('pointerdown', function() {
      if (window.parent !== window) {
        window.parent.postMessage({ type: 'tlda-pointerdown', shapeId: shapeId }, '*');
      }
    }, true);

    // Forward wheel events to parent (TLDraw handles scrolling)
    function tldaSlideAllowsInternalScroll(target) {
      return !!(target && target.closest && target.closest('.tlda-scroll'));
    }
    document.addEventListener('wheel', function(e) {
      if (tldaSlideAllowsInternalScroll(e.target)) return;
      e.preventDefault();
      if (window.parent !== window) {
        window.parent.postMessage({
          type: tldaWheelOwner === 'clip' ? 'tlda-clip-wheel' : 'tlda-wheel',
          shapeId: shapeId,
          viewportId: tldaWheelViewportId,
          deltaX: e.deltaX, deltaY: e.deltaY, deltaMode: e.deltaMode,
          clientX: e.clientX, clientY: e.clientY,
          ctrlKey: e.ctrlKey, metaKey: e.metaKey,
        }, '*');
      }
    }, { passive: false });
    // Mouse side buttons (3 and 4) toggle pan mode in the parent window; see the
    // same forwarder in injectBridge. A page gets one bridge or the other, never both.
    function tldaSlideIsSideButton(e) { return e.button === 3 || e.button === 4; }
    document.addEventListener('mousedown', function(e) {
      if (!tldaSlideIsSideButton(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (window.parent !== window) {
        window.parent.postMessage({
          type: 'tlda-pan-toggle',
          shapeId: shapeId,
          clientX: e.clientX, clientY: e.clientY,
        }, '*');
      }
    }, true);
    ['mouseup', 'auxclick'].forEach(function(name) {
      document.addEventListener(name, function(e) {
        if (!tldaSlideIsSideButton(e)) return;
        e.preventDefault();
        e.stopPropagation();
      }, true);
    });
    var tldaSlideLastTouch = null;
    function tldaSlideTouchCenter(touches) {
      var x = 0, y = 0;
      for (var i = 0; i < touches.length; i++) {
        x += touches[i].clientX;
        y += touches[i].clientY;
      }
      return { x: x / touches.length, y: y / touches.length };
    }
    // Send the touches, not a scroll derived from them. A wheel carries
    // translation and nothing else, so a pinch on a slide could only ever pan —
    // which is why slides "refuse pinch gestures and comply with drag gestures
    // but vibrate while you do them". The parent reads these with the same
    // classifier the canvas uses. This is the slides copy of the same bridge;
    // the other one is above and both had to change.
    function tldaSlidePostTouches(e) {
      if (window.parent === window) return;
      var pts = [];
      for (var i = 0; i < e.touches.length; i++) {
        pts.push({ id: e.touches[i].identifier, x: e.touches[i].clientX, y: e.touches[i].clientY });
      }
      window.parent.postMessage({
        type: 'tlda-touches',
        shapeId: shapeId,
        viewportId: tldaWheelViewportId,
        points: pts,
      }, '*');
    }
    document.addEventListener('touchstart', function(e) {
      if (tldaSlideAllowsInternalScroll(e.target)) {
        tldaSlideLastTouch = null;
        return;
      }
      tldaSlideLastTouch = e.touches && e.touches.length >= 2 ? tldaSlideTouchCenter(e.touches) : null;
      tldaSlidePostTouches(e);
    }, { passive: true });
    document.addEventListener('touchmove', function(e) {
      if (tldaSlideAllowsInternalScroll(e.target)) return;
      if (!e.touches || e.touches.length < 2) return;
      e.preventDefault();
      tldaSlidePostTouches(e);
    }, { passive: false });
    document.addEventListener('touchend', function(e) {
      tldaSlideLastTouch = null;
      tldaSlidePostTouches(e);
    }, { passive: true });
    document.addEventListener('touchcancel', function() { tldaSlideLastTouch = null; }, { passive: true });
  }

  function bindXrefHovers() {
    if (typeof window.tippy !== 'function') return;
    var xrefs = document.querySelectorAll('a.quarto-xref');
    for (var i = 0; i < xrefs.length; i++) {
      var xref = xrefs[i];
      if (!/^#\\/?fig-/.test(xref.getAttribute('href') || '')) continue;
      if (xref.getAttribute('data-tlda-xref-bound')) continue;
      xref.setAttribute('data-tlda-xref-bound', '1');
      window.tippy(xref, {
        allowHTML: true,
        maxWidth: 500,
        delay: 100,
        arrow: false,
        appendTo: function(el) { return el.closest('section.slide') || el.parentElement; },
        interactive: true,
        interactiveBorder: 10,
        theme: 'light-border',
        placement: 'bottom-start',
        content: (function(link) {
          return function() {
            var href = link.getAttribute('href') || '';
            var id = href.replace(/^#\\/?/, '');
            var note = id && document.getElementById(id);
            if (!note) return '';
            return note.children && note.children.length ? note.innerHTML : note.outerHTML;
          };
        })(xref),
      });
    }
  }

  var splitXrefBound = false;
  function bindSplitXrefNavigation() {
    if (splitXrefBound) return;
    splitXrefBound = true;
    document.addEventListener('click', function(e) {
      var link = e.target.closest && e.target.closest('a.quarto-xref');
      if (!link) return;
      var href = link.getAttribute('href') || '';
      if (href.charAt(0) !== '#') return;
      var targetFile = link.getAttribute('data-tlda-target-file');
      if (!targetFile) return;
      var anchor = href.slice(1);
      while (anchor.charAt(0) === '/') anchor = anchor.slice(1);
      if (!anchor) return;
      e.preventDefault();
      if (window.parent !== window) {
        window.parent.postMessage({
          type: 'tlda-navigate',
          shapeId: shapeId,
          targetFile: targetFile,
          targetPath: null,
          targetTitle: ((link.textContent || '').trim()) || null,
          anchor: anchor,
        }, '*');
      }
    }, true);
  }

  var pageLinkNavBound = false;
  function bindPageLinkNavigation() {
    if (pageLinkNavBound) return;
    if (window.parent === window || params.has('_tldaH')) return;
    pageLinkNavBound = true;
    function infoFor(a) {
      if (!a || !a.getAttribute) return null;
      if (a.hasAttribute('download') || a.hasAttribute('data-tlda-app-shell') ||
          a.getAttribute('role') === 'tab' || a.getAttribute('data-bs-toggle') === 'tab' ||
          a.getAttribute('role') === 'doc-noteref' ||
          (a.classList && (a.classList.contains('anchorjs-link') || a.classList.contains('doc-link')))) return null;
      if (a.closest && a.closest('.reveal .controls, .reveal .progress, .reveal .slide-menu')) return null;
      var raw = a.getAttribute('href') || '';
      if (!raw || raw.startsWith('javascript:') || raw.startsWith('mailto:') || raw.startsWith('fleet:') || raw.startsWith('chat#')) return null;
      var url;
      try { url = new URL(raw, window.location.href); } catch (_) { return null; }
      if (url.origin !== window.location.origin || !/^https?:$/.test(url.protocol)) return null;
      var anchor = url.hash.slice(1).replace(/^\\/+/, '') || null;
      var splitFile = a.getAttribute('data-tlda-target-file');
      // Carry the same server-root route to hover and click, including nested outputs.
      var targetPath = raw.split('#')[0].replace(/^(?:\\.\\.?\\/)+(?=docs\\/[^/]+\\/)/, '/') || null;
      if (/^https?:\\/\\//i.test(raw) || raw.startsWith('//')) {
        targetPath = url.pathname === window.location.pathname && !url.search
          ? null : url.pathname + url.search;
      }
      var targetFile = splitFile || (targetPath || '').split('?')[0].split('/').pop() || null;
      if (splitFile) targetPath = null;
      return {
        targetPath: targetPath,
        targetFile: targetFile,
        anchor: anchor,
        targetTitle: ((a.textContent || '').trim()),
      };
    }
    function previewable(info, a) {
      return Boolean(
        info &&
        (info.anchor || /^\\/docs\\/[^/]+\\/.+\\.html(?:\\?|$)/i.test(info.targetPath || '')) &&
        !((a.classList && a.classList.contains('quarto-xref')) && !info.targetFile)
      );
    }
    // Previews open from the eye before a link (src/previewEye.ts), never
    // from its words. The payload is still built from the link.
    tldaPreviewEyes('a[href]', function(a) {
      return previewable(infoFor(a), a);
    }, function(a, trigger) {
      var info = infoFor(a);
      var r = a.getBoundingClientRect();
      window.parent.postMessage(Object.assign({
        type: 'tlda-page-link-hover',
        shapeId: shapeId,
        text: info.targetTitle,
        rect: {
          left: r.left,
          top: r.top,
          right: r.right,
          bottom: r.bottom,
          width: r.width,
          height: r.height,
        },
      }, info, { eyeTrigger: trigger }), '*');
    }, function(a, e) {
      window.parent.postMessage({
        type: 'tlda-page-link-out',
        shapeId: shapeId,
        clientX: e.clientX,
        clientY: e.clientY,
      }, '*');
    });
    document.addEventListener('click', function(e) {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      var a = e.target.closest && e.target.closest('a[href]');
      var info = infoFor(a);
      if (!info) return;
      e.preventDefault();
      window.parent.postMessage(Object.assign({ type: 'tlda-navigate', shapeId: shapeId }, info), '*');
    }, true);
  }

  bindSplitXrefNavigation();
  bindPageLinkNavigation();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function() {
      installDeckStepCues(document, typeof Reveal !== 'undefined' ? Reveal : null);
      setTimeout(init, 50);
    });
  } else {
    setTimeout(function() {
      installDeckStepCues(document, typeof Reveal !== 'undefined' ? Reveal : null);
      init();
    }, 50);
  }
})();
</script>
`
.replace('/*__DECK_STEP_CUE_RUNTIME__*/', () => DECK_STEP_CUE_RUNTIME_JS)

/** Ties the standalone layout rules to the head script that drops them. */
const STANDALONE_DECK_LAYOUT_STYLE_ID = 'tlda-standalone-deck-layout'

// A published deck is also opened directly, with no tlda viewer around it, and
// every injected SCRIPT is gated on `_tldaShape` (see publicationScript) so none
// of it runs there. That gate is right for behaviour -- ungating it would run
// the `if (!deckMode)` branch of the slides bridge and switch reveal's own
// controls, keyboard and touch off on a page that has nothing else to drive it.
// It is wrong for layout, because the bridge is also where the anti-clipping
// rules live, so a standalone deck keeps quarto's
// `.reveal .slide:not(.center){height:100%;overflow-y:auto}` pinning every slide
// to the configured frame inside `.reveal`, `.reveal-viewport` and `html`, which
// are all `overflow:hidden`. Content past the frame is then cut off on screen
// with only an invisible inner scroller to reach it.
//
// These rules are therefore STYLE, not script: ungated, so they apply to the
// standalone page, and inert inside the viewer, where the bridge's own rules
// land later and win. A tall slide grows to its content and the page scrolls to
// it -- the same thing the viewer does by growing the slide rect, rather than a
// second layout model that has to be kept in step with it.
//
// Measured in WebKit at 1194x834 on nsw-identification-nov03, which has 31
// states: before, 17 of them held content past the 1000px frame, worst case 279
// px unreachable; after, every section reports scrollHeight === clientHeight and
// the page scrolls far enough to bring the last line of the tallest slide into
// view.
//
// `min-height:100%` rather than a pixel value: it resolves against `.slides`,
// which reveal sizes to the deck's configured height, so a deck authored at
// another height keeps its own frame. `:not(.stack)` leaves vertical-stack
// containers alone -- their children are absolutely positioned against them, and
// growing the container moves the children instead of the content.
//
// The same bytes are ALSO loaded inside the viewer, so these rules have to be
// inert there. They are scoped POSITIVELY to the standalone case: the head
// script below removes this element by id, and that script runs exactly when
// the bridge is going to run -- gated on `_tldaShape` for a publication,
// unconditional for the app's own served decks, which are always the viewer's.
// So the rules survive only on a page where no bridge runs at all, which is
// the one case measured.
//
// The removal is in the HEAD script, not the body bridge, because it has to
// land before reveal computes its first layout; the body bridge waits for
// `Reveal.isReady`, by which time reveal has already measured sections these
// rules would have grown.
//
// An earlier version scoped this negatively instead, with
// `body:not(.reveal-scroll)`, on the ground that reveal sets `reveal-scroll`
// on the body in the scroll view the viewer opens decks in. That is true for
// deck mode but does not cover a legacy per-slide iframe, which carries
// `_tldaShape` without `_tldaDeck` and so runs reveal PAGED with no
// `reveal-scroll` anywhere: the section rule below matched, and in paged
// reveal sections are absolutely positioned with their vertical placement
// computed from their height, so forcing `height:auto` changed the input to
// that computation with nothing to put it back. It also made the whole
// argument depend on reveal's viewport element being `body`, which holds for
// quarto output today only because `.reveal` is a direct child of it.
//
// Growing the slide makes the page scroll, and reveal's own chrome -- the
// arrows, progress bar, slide number and pause overlay -- is positioned
// absolutely inside `.reveal`, so it scrolled with the content and was drawn
// across it: on nsw-identification-nov03 at 1280x800, scrolled to the end of
// slide 18, the progress bar ran through the last displayed equation and the
// arrows sat at the top of the content. Fixed positioning keeps that chrome on
// the screen, where reveal places it in an unscrolled page. (Quarto's menu
// button and footer are already fixed.)
const SLIDES_STANDALONE_LAYOUT_STYLE = `
<style id="${STANDALONE_DECK_LAYOUT_STYLE_ID}">
html, body { overflow-y: auto !important; }
.reveal { overflow: visible !important; }
.reveal .slides section:not(.stack) { height: auto !important; min-height: 100% !important; overflow: visible !important; }
.reveal > .controls, .reveal > .progress, .reveal > .slide-number, .reveal > .pause-overlay { position: fixed !important; }
</style>
`

// A published deck opened on its own is presented on a phone or tablet as well
// as with keys, so swiping turns its slides there (Skip, chat#10867300). Inside
// tlda the same deck keeps touch off, because a swipe on the canvas pans: the
// bridge turns it off wherever it runs, and the deck's own format also says off.
// The surface is told apart the way the publication gate tells it, by
// `_tldaShape`, and in the opposite sense: this runs only where the bridge
// does not, so one deck source gives swipe on the static page and off in tlda.
// Reveal queues calls made before it initialises, so `on('ready')` is safe here.
const STANDALONE_DECK_TOUCH_SCRIPT = `
<script id="tlda-standalone-deck-touch">
(function() {
  if (new URLSearchParams(window.location.search).has('_tldaShape')) return;
  function enable() { Reveal.configure({ touch: true }); }
  function bind() {
    if (typeof Reveal === 'undefined' || !Reveal.configure) return false;
    if (Reveal.isReady && Reveal.isReady()) enable();
    else if (Reveal.on) Reveal.on('ready', enable);
    return true;
  }
  if (!bind()) window.addEventListener('DOMContentLoaded', function() { if (!bind()) window.addEventListener('load', bind); });
})();
</script>
`

// Injected into <head> before reveal.js loads — clears any stored slide position
// so each iframe starts fresh and navigates to its own _tldaSlide index.
const SLIDES_HEAD_SCRIPT = `
<script>
(function() {
  // This page has a bridge, so it is the viewer's, and the standalone layout
  // rules above must not reach reveal. Dropped here rather than overridden:
  // removing the element is the whole of it, where an override would have to
  // restore reveal's own section geometry rule by rule.
  var standaloneLayout = document.getElementById('tlda-standalone-deck-layout');
  if (standaloneLayout) standaloneLayout.remove();
  // Reveal's layout notification bubbles from its wrapper. It is not a native
  // window resize: feeding it back into Reveal's window listener re-enters
  // layout. Install before Reveal binds, while retaining wrapper subscribers.
  if (new URLSearchParams(window.location.search).get('_tldaDeck') === '1') {
    window.addEventListener('resize', function(event) {
      if (typeof Reveal !== 'undefined' && Reveal.getRevealElement &&
          event.target === Reveal.getRevealElement()) event.stopImmediatePropagation();
    });
  }
  try {
    Object.keys(sessionStorage).forEach(function(k) {
      if (k.indexOf('reveal') !== -1 || k.indexOf('Reveal') !== -1) {
        sessionStorage.removeItem(k);
      }
    });
  } catch(e) {}
})();
</script>
`

/**
 * Inject slides bridge into reveal.js HTML.
 * Also injects a head script to clear stored reveal state before initialization.
 */
// Published pages are also opened directly. Gate every injected executable
// before it changes that native page; ordinary server callers keep their path.
// The gate publicationScript puts on every script it attaches to a publication.
const PUBLICATION_GATE = 'if (new URLSearchParams(window.location.search).has("_tldaShape")) {'

// Outside an interactive HtmlPageShape (standalone tabs, published static pages,
// and _tldaCapture=1 headless captures), attachCanvasMarksInput never binds to
// the page's OJS runtime. Define the documented empty grid variables (<name>_marks,
// <name>_pairs, <name>_connected, <name>_live_table) so OJS cells referencing them
// render cleanly instead of failing with `<name>_live_table is not defined`.
const CANVAS_MARKS_STANDALONE_FALLBACK_SCRIPT = `
<script>
(function() {
  var grids = document.querySelectorAll('.canvas-marks[data-ojs-name]');
  if (!grids.length) return;
  var params = new URLSearchParams(window.location.search);
  var embeddedInteractive = window.parent !== window && params.has('_tldaShape') && params.get('_tldaCapture') !== '1';
  if (embeddedInteractive) return;
  function parseDeclaredHeaders(raw) {
    if (!raw || !raw.trim()) return null;
    var cols = [];
    var parts = raw.trim().split(/\\s+/);
    for (var i = 0; i < parts.length; i++) {
      var colon = parts[i].indexOf(':');
      if (colon <= 0) continue;
      cols.push(parts[i].slice(colon + 1));
    }
    return cols.length ? cols : null;
  }
  function makeFallbackTable(grid) {
    var table = document.createElement('table');
    table.setAttribute('style', 'border-collapse: collapse; font-size: 0.9em; margin: 0.2em 0 1em; font-variant-numeric: tabular-nums;');
    var declared = parseDeclaredHeaders(grid.getAttribute('data-table'));
    var isPO = grid.getAttribute('data-mode') === 'potential-outcomes';
    var showX = !isPO || grid.getAttribute('data-label-by') !== 'x';
    var headers = declared || (isPO ? (showX ? ['j', 'x_j', 'y_j(0)', 'y_j(1)'] : ['j', 'y_j(0)', 'y_j(1)']) : ['j', 'x_j', 'y_j']);
    var thead = document.createElement('thead');
    var tr = document.createElement('tr');
    for (var i = 0; i < headers.length; i++) {
      var th = document.createElement('th');
      th.setAttribute('style', 'text-align: left; padding: 0.15em 1.2em 0.15em 0; border-bottom: 1px solid #999; font-weight: 600;');
      var h = headers[i];
      var m = /^\\$(.+)\\$$/.exec(h);
      if (m && window.katex && typeof window.katex.render === 'function') {
        try { window.katex.render(m[1], th, { throwOnError: false }); } catch (_) { th.textContent = h; }
      } else {
        th.textContent = h;
      }
      tr.appendChild(th);
    }
    thead.appendChild(tr);
    table.appendChild(thead);
    table.appendChild(document.createElement('tbody'));
    return table;
  }
  var left = 80;
  function bindOjs() {
    var mod = window._ojs && window._ojs.ojsConnector && window._ojs.ojsConnector.mainModule;
    if (!mod) {
      if (--left > 0 && typeof setTimeout === 'function') setTimeout(bindOjs, 250);
      return;
    }
    for (var i = 0; i < grids.length; i++) {
      var grid = grids[i];
      var name = grid.getAttribute('data-ojs-name');
      if (!name) continue;
      var entries = [
        [name + '_marks', null],
        [name + '_pairs', []],
        [name + '_connected', false],
        [name + '_live_table', makeFallbackTable(grid)]
      ];
      for (var k = 0; k < entries.length; k++) {
        var key = entries[k][0];
        var val = entries[k][1];
        try { mod.redefine(key, val); }
        catch (_) {
          mod.variable().define(key, [], (function(v) { return function() { return v; }; })(val));
        }
      }
    }
  }
  bindOjs();
})();
</script>`

function publicationScript(script, publication) {
  if (!publication) return script
  return script.replace('<script>', `<script>\n${PUBLICATION_GATE}`)
    .replace(/<\/script>\s*$/, '}\n</script>')
}

/**
 * A normal publication already carries these scripts; do not attach them
 * twice. A page published under an earlier version of the bridge carries that
 * version's text, so it is recognised by how the bridge was attached (the
 * publication block markers, or the publication gate), not by the current
 * text: its own bridge stays the only one. Two would each step the deck.
 */
export function hasDocumentBridge(html) {
  if (html.includes('<!--tlda-publication-body-->') || html.includes(PUBLICATION_GATE)) return true
  return [BRIDGE_SCRIPT, SLIDES_BRIDGE_SCRIPT].some(script =>
    html.includes(script) || html.includes(publicationScript(script, true)))
}

/**
 * Add only gated scripts to an existing publication; keep every native byte.
 * An earlier publication's marked blocks are replaced with the current ones,
 * so a posted deck gains a later layout style even when its bridge script is
 * unchanged. A page that carries its own unmarked bridge is left as it is.
 */
export function injectPublicationBridge(html) {
  const source = html.replace(/<!--tlda-publication-(head|body)-->[\s\S]*?<!--\/tlda-publication-\1-->/g, '')
  if (hasDocumentBridge(source)) return html
  const slides = /<div\b[^>]*\bclass=["'][^"']*\breveal\b[^"']*["']/i.test(source)
  const normalized = slides
    ? unstretchSlideFigures(foldHiddenOnlySlides(source, { includeLibrary: false }))
    : source
  const head = publicationScript(FAULT_BEACON_SCRIPT, true)
    + (slides ? SLIDES_STANDALONE_LAYOUT_STYLE + SLIDE_FIGURE_OWN_SIZE_STYLE + SLIDE_ASIDE_FLOW_STYLE + SLIDE_STEP_CUE_STYLE + STANDALONE_DECK_TOUCH_SCRIPT + publicationScript(SLIDES_HEAD_SCRIPT, true) : '')
  const hasCanvasMarks = /\bcanvas-marks\b/.test(normalized)
  const body = publicationScript(slides ? SLIDES_BRIDGE_SCRIPT : BRIDGE_SCRIPT, true) + (hasCanvasMarks ? CANVAS_MARKS_STANDALONE_FALLBACK_SCRIPT : '')
  const headBlock = `<!--tlda-publication-head-->${head}<!--/tlda-publication-head-->`
  const bodyBlock = `<!--tlda-publication-body-->${body}<!--/tlda-publication-body-->`
  const open = /<head\b[^>]*>/i.exec(normalized)
  let result = open ? normalized.slice(0, open.index + open[0].length) + headBlock + normalized.slice(open.index + open[0].length) : headBlock + normalized
  const at = lastBodyCloseIndex(result)
  result = at < 0 ? result + bodyBlock : result.slice(0, at) + bodyBlock + result.slice(at)
  return result
}

export function injectSlidesBridge(html, { publication = false, deferLiveR = true, includeLibrary = false } = {}) {
  // A hidden block before the deck's first heading gets a slide of its own,
  // an empty page in every view. Skip decided to hide it (Nov 9); its content
  // moves to the next slide so the setup it holds still runs.
  html = foldHiddenOnlySlides(html, { includeLibrary: Boolean(includeLibrary && !publication) })
  html = unstretchSlideFigures(html)
  // App reading/navigation must not allocate a full R runtime. Publications
  // keep their own bytes and behavior; this is the app's served deck path.
  if (!publication && deferLiveR) html = deferLiveRUntilRun(html)
  // Escape </body> and </html> that appear inside inline scripts to prevent Safari's strict
  // HTML parser from terminating the document early when these sequences appear in JS strings.
  // Keep the last occurrence of each (the real structural tag); escape all earlier ones.
  html = html
    .replace(/<\/body>/gi, (match, offset, str) =>
      str.lastIndexOf('</body>') === offset ? match : '<\\/body>')
    .replace(/<\/html>/gi, (match, offset, str) =>
      str.lastIndexOf('</html>') === offset ? match : '<\\/html>')

  // Inject head script before the structural </head> tag.
  // Quarto reveal.js files have multiple </head> occurrences inside JS template literals
  // (e.g. the speaker notes plugin embeds a popup HTML template). The real structural </head>
  // is distinguished by being followed by <body class=... (with a class attribute), while
  // the embedded template </head> tags are followed by plain <body> with no class.
  let patched = html
  const headCloseMatch = /(<\/head>)(\s*<body\s)/i.exec(patched)
  if (headCloseMatch) {
    const headCloseIdx = headCloseMatch.index
    patched = patched.slice(0, headCloseIdx) + publicationScript(FAULT_BEACON_SCRIPT, publication) + SLIDES_STANDALONE_LAYOUT_STYLE + SLIDE_FIGURE_OWN_SIZE_STYLE + SLIDE_ASIDE_FLOW_STYLE + SLIDE_STEP_CUE_STYLE + publicationScript(SLIDES_HEAD_SCRIPT, publication) + patched.slice(headCloseIdx)
  }
  const slidesTrailing = publicationScript(SLIDES_BRIDGE_SCRIPT, publication) + (/\bcanvas-marks\b/.test(patched) ? CANVAS_MARKS_STANDALONE_FALLBACK_SCRIPT : '')
  const bodyCloseIdx = patched.lastIndexOf('</body>')
  if (bodyCloseIdx !== -1) {
    return patched.slice(0, bodyCloseIdx) + slidesTrailing + patched.slice(bodyCloseIdx)
  }
  return patched + slidesTrailing
}

/**
 * Inject bridge script into HTML content.
 * Inserts just before </body> or appends to end.
 */
/**
 * Inject only a chapter title card into already-bridged HTML.
 * Use this for markdown-format docs where the bridge is already injected at build time.
 */
// prev/next: { name, title } or null
export function injectChapterTitle(html, chapterTitle, prev = null, next = null) {
  if (!chapterTitle) return html
  const escaped = chapterTitle.replace(/&/g, '&amp;').replace(/</g, '&lt;')
  const titleCard = `
<div class="tlda-chapter-title">
  <div class="tlda-chapter-title-text">${escaped}</div>
</div>
<style>
.tlda-chapter-title {
  padding: 40px 0 32px;
  text-align: center;
  border-bottom: 1px solid #ccc;
  margin-bottom: 32px;
}
.tlda-chapter-title-text {
  font-family: -apple-system, 'Helvetica Neue', sans-serif;
  font-size: 28px;
  font-weight: 300;
  letter-spacing: 0.02em;
  color: #222;
}
.tlda-chapter-nav {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  margin-top: 48px;
  padding-top: 24px;
  border-top: 1px solid #e0e0e0;
  font-family: -apple-system, 'Helvetica Neue', sans-serif;
  font-size: 0.82rem;
  gap: 16px;
}
.tlda-chapter-nav a {
  color: #2563eb;
  text-decoration: none;
  max-width: 45%;
  line-height: 1.4;
}
.tlda-chapter-nav a:hover { text-decoration: underline; }
.tlda-chapter-nav .nav-label { color: #999; display: block; font-size: 0.75rem; margin-bottom: 2px; }
.tlda-chapter-nav .nav-spacer { flex: 1; }
</style>`

  // A JS string literal going into a double-quoted HTML attribute has to be
  // escaped for the ATTRIBUTE, not just for JS. `JSON.stringify` emits its own
  // double quotes, which close `onclick="` at the first one — the parser then
  // sees `onclick="…targetFile:"` and the filename becomes stray attributes.
  // The handler is silently truncated to invalid JS and the link does nothing.
  const attrJson = (value) => JSON.stringify(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;')

  let footer = ''
  if (prev || next) {
    const prevHtml = prev
      ? `<a href="#" onclick="event.preventDefault();window.parent.postMessage({type:'tlda-navigate',targetFile:${attrJson(prev.name)}},'*')">
           <span class="nav-label">← Previous</span>${prev.title.replace(/&/g, '&amp;').replace(/</g, '&lt;')}
         </a>`
      : '<span class="nav-spacer"></span>'
    const nextHtml = next
      ? `<a href="#" style="text-align:right" onclick="event.preventDefault();window.parent.postMessage({type:'tlda-navigate',targetFile:${attrJson(next.name)}},'*')">
           <span class="nav-label">Next →</span>${next.title.replace(/&/g, '&amp;').replace(/</g, '&lt;')}
         </a>`
      : '<span class="nav-spacer"></span>'
    footer = `<div class="tlda-chapter-nav">${prevHtml}${nextHtml}</div>`
  }

  const bodyOpenIdx = html.indexOf('<body')
  if (bodyOpenIdx === -1) return html
  const bodyCloseAngle = html.indexOf('>', bodyOpenIdx)
  if (bodyCloseAngle === -1) return html
  const bodyCloseIdx = html.lastIndexOf('</body>')
  if (bodyCloseIdx === -1) return html

  return html.slice(0, bodyCloseAngle + 1) + titleCard + html.slice(bodyCloseAngle + 1, bodyCloseIdx) + footer + html.slice(bodyCloseIdx)
}

/**
 * The control that pulls a student's own answer in beside a solution.
 *
 * Skip: "The solutions are there folded. And if they wanna pull out their work
 * in addition to the solution, that should be a little button on the fucking
 * solution callout." So it lives on the callout, it adds their answer to what is
 * already on the page, and it never navigates anywhere.
 *
 * A solution callout is rendered as the next sibling of the exercise it answers,
 * and the exercise carries the stable `exr-…` id. That pairing is what makes
 * "their work for THIS question" a fact about the document rather than a guess:
 * their own submitted render is the same homework, so the same id names the same
 * question in it.
 */
function ownWorkScript(ownWorkUrl) {
  return `
<style>
.tlda-own-work-toggle { margin-left: 8px; border: 1px solid rgba(0,0,0,.18); border-radius: 5px; background: transparent; color: inherit; font: inherit; font-size: 12px; padding: 1px 7px; cursor: pointer; }
.tlda-own-work-toggle:hover { background: rgba(0,0,0,.05); }
.tlda-own-work { margin-top: 12px; padding-top: 10px; border-top: 1px dashed rgba(0,0,0,.2); }
.tlda-own-work-label { margin-bottom: 6px; font-size: 12px; opacity: .65; }
.tlda-own-work-error { font-size: 12px; color: #9a3c32; }
</style>
<script>
(function () {
  var OWN_WORK_URL = ${JSON.stringify(ownWorkUrl)};
  var ownDocument = null;
  function loadOwnDocument() {
    if (ownDocument) return Promise.resolve(ownDocument);
    return fetch(OWN_WORK_URL, { credentials: 'include' })
      .then(function (response) {
        if (!response.ok) throw new Error('unavailable');
        return response.text();
      })
      .then(function (text) {
        ownDocument = new DOMParser().parseFromString(text, 'text/html');
        return ownDocument;
      });
  }
  // The exercise this solution answers: the callout immediately before it.
  function exerciseFor(solution) {
    var previous = solution.previousElementSibling;
    while (previous && !previous.classList.contains('callout-exercise')) {
      previous = previous.previousElementSibling;
    }
    return previous && previous.id ? previous : null;
  }
  function attach(solution) {
    var exercise = exerciseFor(solution);
    if (!exercise) return;
    var title = solution.querySelector('.callout-title-container');
    if (!title) return;
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'tlda-own-work-toggle';
    button.textContent = 'My answer';
    var shown = null;
    button.addEventListener('click', function (event) {
      // The header toggles the fold; this button is inside it and must not.
      event.preventDefault();
      event.stopPropagation();
      if (shown) {
        shown.remove();
        shown = null;
        button.textContent = 'My answer';
        return;
      }
      button.disabled = true;
      // Their work goes inside the solution body, so a folded callout would put
      // it somewhere they cannot see. The point is to read the two together.
      var collapsedBody = solution.querySelector('.callout-collapse:not(.show)');
      if (collapsedBody) {
        var header = solution.querySelector('.callout-header');
        if (header) header.click();
      }
      loadOwnDocument().then(function (parsed) {
        // Their ANSWER, not their copy of the question. The handout a student
        // edits puts the answer in its own block beside the exercise, named
        // \`ans-\` plus the exercise id — measured in the real Week 1 handout,
        // where \`#exr-die-histogram\` is followed by \`#ans-exr-die-histogram\`.
        var mine = parsed.getElementById('ans-' + exercise.id);
        var body = solution.querySelector('.callout-body-container') || solution;
        var block = document.createElement('div');
        block.className = 'tlda-own-work';
        var label = document.createElement('div');
        label.className = 'tlda-own-work-label';
        label.textContent = 'What you handed in';
        block.appendChild(label);
        if (mine) {
          block.appendChild(mine.cloneNode(true));
        } else {
          var missing = document.createElement('div');
          missing.className = 'tlda-own-work-error';
          missing.textContent = 'Your submission has nothing for this question.';
          block.appendChild(missing);
        }
        body.appendChild(block);
        shown = block;
        button.textContent = 'Hide my answer';
      }).catch(function () {
        var failed = document.createElement('div');
        failed.className = 'tlda-own-work tlda-own-work-error';
        failed.textContent = 'Could not load your submitted work.';
        (solution.querySelector('.callout-body-container') || solution).appendChild(failed);
        shown = failed;
        button.textContent = 'Hide my answer';
      }).finally(function () { button.disabled = false; });
    });
    title.appendChild(button);
  }
  function attachAll() {
    var solutions = document.querySelectorAll('.callout-solution');
    for (var i = 0; i < solutions.length; i++) attach(solutions[i]);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', attachAll);
  else attachAll();
})();
</script>`
}

export function injectBridge(html, basePath = '', ownWorkUrl = '', { publication = false, privatePageCapture = null } = {}) {
  // Quarto's relative asset references (site_libs, ../figs/) already resolve
  // against the chapter file's own /docs URL, which is where the request for
  // the chapter goes. Rewriting them against the project root breaks them: a
  // chapter at app/book/chapters/one.html naming ../figs/a.png resolves to
  // app/book/figs/a.png, while a root rewrite points at /docs/<name>/figs/a.png
  // where nothing is served. So the bridge leaves asset paths untouched.
  let patched = html

  // Opening <head> is the earliest seam in a served document, and the handler
  // has to precede anything that can throw or it reports nothing.
  const headOpenIdx = patched.indexOf('<head')
  if (headOpenIdx !== -1) {
    const headOpenClose = patched.indexOf('>', headOpenIdx)
    if (headOpenClose !== -1) {
      patched = patched.slice(0, headOpenClose + 1) + publicationScript(FAULT_BEACON_SCRIPT, publication) + patched.slice(headOpenClose + 1)
    }
  }

  // No title card, no navigation footer: the page keeps Quarto's own title
  // block and page navigation, and the bridge's link interception routes
  // their clicks to the parent (app/static parity, docs/spec/spec.md §3).
  // Markdown-format documents still get a title through injectChapterTitle,
  // which has no static twin to match.
  const trailing = publicationScript(NAVIGATION_BASE_SCRIPT, publication) + publicationScript(BRIDGE_SCRIPT, publication) + (/\bcanvas-marks\b/.test(patched) ? CANVAS_MARKS_STANDALONE_FALLBACK_SCRIPT : '') + (ownWorkUrl ? publicationScript(ownWorkScript(ownWorkUrl), publication) : '')
    + (publication ? '' : privatePageCaptureScript(privatePageCapture))

  const bodyCloseIdx = patched.lastIndexOf('</body>')
  if (bodyCloseIdx !== -1) {
    return patched.slice(0, bodyCloseIdx) + trailing + patched.slice(bodyCloseIdx)
  }
  // No </body> tag — just append
  return patched + trailing
}
