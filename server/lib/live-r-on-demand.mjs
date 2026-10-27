// The shared WebR prelude already has one lazy runtime. Autorun/setup cells
// were opening it during OJS startup, before the reader ran anything.
const ORIGINAL_PROCESS = /  const process = async \(context, inputs\) => \{\s*const webR = await ensureWebR\(\);\s*const evaluator = new WebREvaluator\(webR, context\)\s*await evaluator\.process\(inputs\);\s*return evaluator\.container;\s*\}/

export const LIVE_R_PROCESS = `  // tlda-live-r-on-demand: retain startup work until an existing Run action.
  const runCellIds = new Set(TLDA_RUN_CELL_IDS);
  let requested = false;
  let releaseRun;
  const firstRun = new Promise(resolve => { releaseRun = resolve; });
  indicatorContainer.classList.add("d-none");

  const requestRun = event => {
    const context = event.target && event.target.value;
    if (!event.detail || event.detail.commit !== true || !runCellIds.has(context?.options?.id)) return;
    requested = true;
    document.removeEventListener("input", requestRun, true);
    indicatorContainer.classList.remove("d-none");
    releaseRun();
  };
  document.addEventListener("input", requestRun, true);

  const process = async (context, inputs) => {
      if (!requested) {
        // Enable the existing Run Code controls without starting their runtime.
        if (context.indicator) context.indicator.finished();
      }
      // Even the click-triggered evaluation waits on this gate. That keeps it
      // behind startup setup work already waiting when the click releases it.
      await firstRun;
      const webR = await ensureWebR();
      const evaluator = new WebREvaluator(webR, context);
      await evaluator.process(inputs);
      return evaluator.container;
  }`

/** Change only the known shared-runtime prelude in an app-served reveal deck. */
export function deferLiveRUntilRun(html) {
  const runCellIds = []
  for (const match of html.matchAll(/<script\b[^>]*\btype=["'](webr-\d+-contents)["'][^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    try {
      const block = JSON.parse(Buffer.from(match[2].trim(), 'base64').toString('utf8'))
      // The emitted editor defaults runbutton to true. Output-only cells and
      // editors which explicitly omit Run keep their original autorun behavior.
      if (block.attr?.edit === true && block.attr.runbutton !== false && block.attr.eval !== false) runCellIds.push(match[1])
    } catch { /* A foreign cell is outside this recognized prelude transform. */ }
  }
  if (runCellIds.length === 0) return html
  return html.replace(/(<script\b[^>]*\btype=["']ojs-module-contents["'][^>]*>)([\s\S]*?)(<\/script\s*>)/gi,
    (whole, open, encoded, close) => {
      let data
      try { data = JSON.parse(Buffer.from(encoded.trim(), 'base64').toString('utf8')) }
      catch { return whole }
      if (!Array.isArray(data.contents)) return whole
      let changed = false
      for (const cell of data.contents) {
        if (cell.cellName !== 'webr-prelude' || typeof cell.source !== 'string') continue
        if (!cell.source.includes('const ensureWebR =') || cell.source.includes('tlda-live-r-on-demand')) continue
        if (!ORIGINAL_PROCESS.test(cell.source)) continue
        cell.source = cell.source.replace(ORIGINAL_PROCESS, LIVE_R_PROCESS.replace('TLDA_RUN_CELL_IDS', JSON.stringify(runCellIds)))
        changed = true
      }
      return changed ? open + '\n' + Buffer.from(JSON.stringify(data)).toString('base64') + '\n' + close : whole
    })
}
