// The shared WebR prelude already has one lazy runtime. Autorun/setup cells
// were opening it during OJS startup, before the reader ran anything.
const ORIGINAL_PROCESS = /  const process = async \(context, inputs\) => \{\s*const webR = await ensureWebR\(\);\s*const evaluator = new WebREvaluator\(webR, context\)\s*await evaluator\.process\(inputs\);\s*return evaluator\.container;\s*\}/

export const LIVE_R_PROCESS = `  // tlda-live-r-on-demand: retain startup work until an existing Run action.
  const runCellIds = new Set(TLDA_RUN_CELL_IDS);
  const startupRuns = new WeakMap();
  const startupWork = [];
  let requested = false;
  let firstContext;
  let firstReplacement;
  let releaseRun;
  let releaseEvaluation;
  const firstRun = new Promise(resolve => { releaseRun = resolve; });
  const firstEvaluation = new Promise(resolve => { releaseEvaluation = resolve; });
  indicatorContainer.classList.add("d-none");

  const requestRun = event => {
    const context = event.target && event.target.value;
    if (!event.detail || event.detail.commit !== true || !runCellIds.has(context?.options?.id)) return;
    requested = true;
    firstContext = context;
    firstReplacement = startupRuns.get(context);
    if (!firstReplacement) releaseEvaluation();
    document.removeEventListener("input", requestRun, true);
    indicatorContainer.classList.remove("d-none");
    releaseRun();
  };
  document.addEventListener("input", requestRun, true);

  const process = (context, inputs) => {
      // Replace only the first clicked cell's deferred startup evaluation.
      // Remove this slot immediately: every later input gets its own work.
      if (firstReplacement && context === firstContext) {
        const job = firstReplacement;
        firstReplacement = null;
        job.context = context;
        job.inputs = inputs;
        releaseEvaluation();
        return job.work;
      }
      const startup = !requested;
      const job = { context: startup ? { ...context } : context, inputs };
      if (startup) {
        // Enable the existing Run Code controls without starting their runtime.
        if (context.indicator) context.indicator.finished();
        startupRuns.set(context, job);
      }
      job.work = (async () => {
      // Even the click-triggered evaluation waits on this gate. That keeps it
      // behind startup setup work already waiting when the click releases it.
      await firstRun;
      // All startup work waits for the replacement, preserving setup order
      // even when the first clicked cell precedes other autorun cells.
      await firstEvaluation;
      const webR = await ensureWebR();
      const evaluator = new WebREvaluator(webR, job.context);
      await evaluator.process(job.inputs);
      return evaluator.container;
      })();
      if (startup) startupWork.push(job.work);
      return job.work;
  };

  // The deck console is another explicit Run action on this same runtime.
  // Release the retained setup before evaluating a calculation in globalenv.
  process.startConsole = async () => {
    if (!requested) {
      requested = true;
      document.removeEventListener("input", requestRun, true);
      indicatorContainer.classList.remove("d-none");
      releaseRun();
      releaseEvaluation();
    }
    await Promise.all(startupWork);
    return ensureWebR();
  }`

/** Change only the known shared-runtime prelude in an app-served reveal deck. */
export function deferLiveRUntilRun(html) {
  const runCellIds = []
  for (const match of html.matchAll(/<script\b[^>]*\btype=["'](webr-\d+-contents)["'][^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    try {
      const block = JSON.parse(Buffer.from(match[2].trim(), 'base64').toString('utf8'))
      // The emitted editor defaults runbutton to true. Only actual R Run
      // controls may open this explicitly opted-in document's gate.
      if (block.attr?.edit === true && block.attr.runbutton !== false && block.attr.eval !== false) runCellIds.push(match[1])
    } catch { /* A foreign cell is outside this recognized prelude transform. */ }
  }
  // This helper is called only for explicitly configured compatible projects.
  // A setup-only deck has no R interaction and never needs to open the gate.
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
