// Tool contracts shared by the local and hosted document readers.
export const SOURCE_TOOL = {
      name: 'ref',
      mutates: 'no',
      description: 'Read a tlda project\'s source (read-only) — project- and version-aware. Resolves the project name to a source file and reads a paginated line window (default 400 lines). Pass `version` (a git hash) to read a past version from the project\'s snapshot history, or `sourceRevision` to pin a source commit in the owning checkout. These selectors are mutually exclusive; omit both for current synchronized source. Pass `ref` (a label/theorem number like "thm:main" or "2.1") to jump straight to that location. Header reports the window + total lines, with a hint to page. For annotations use annotations.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project name (e.g. "bregman").' },
          file: { type: 'string', description: 'Project-relative source file. With ref, restrict the declaration to this file.' },
          startLine: { type: 'number', description: '1-based start line for a plain read (optional).' },
          endLine: { type: 'number', description: 'Explicit end line (optional; otherwise a window of `lines` is read).' },
          lines: { type: 'number', description: 'Window height: how many lines to read (default 400 for a plain read, 80 for a ref).' },
          version: { type: 'string', description: 'Project snapshot-history Git hash, such as the version recorded by a build (optional; excludes sourceRevision).' },
          sourceRevision: { type: 'string', description: 'Source Git commit in the owning checkout, distinct from a build/history version (optional; excludes version).' },
          target: { type: 'string', description: 'With ref, select an exact compiled target by its texBase, for labels defined in multiple targets.' },
          ref: { type: 'string', description: 'Label or theorem number to jump to, e.g. "thm:main" or "2.1" (optional).' },
          include: { type: 'string', enum: ['location', 'source'], description: 'For a ref lookup, return its location or surrounding source. In a location, page and localPage use target-local numbering. viewerPage requires verified target counts from the same build. A pinned label can have a source line with compiledPageStatus unavailable. Defaults to source.' },
          before: { type: 'number', description: 'With `ref`: how many lines above the anchor to start (default 3).' },
        },
        required: ['project'],
      },
    };
export const TEX_OUTLINE_TOOL = {
  name: 'tex_outline',
  mutates: 'conditional',
  description: 'Open a revision-pinned TeX outline as editable Markdown. Use output to write it to a local file, edit that file, then preview or commit with draft set to its path. A .locked line accepts structural moves; remove .locked to edit its text. A stale commit returns 409.',
  inputSchema: { type: 'object', required: ['action'], properties: {
    action: { type: 'string', enum: ['open', 'preview', 'commit'] },
    project: { type: 'string', description: 'Project to open; recorded in the draft.' },
    file: { type: 'string', description: 'Project-relative .tex source to open.' },
    section: { type: 'string', description: 'Exact heading title, label, or 1-based section index. Omit for the whole file.' },
    depth: { type: 'integer', minimum: 1, maximum: 5, description: '1 headings, 2 named blocks, 3 paragraph leads, 4 sentences, displays and footnotes, 5 nested prose clauses. Defaults to 4 for a section, 3 for a file.' },
    lock: { type: 'string', enum: ['moves', 'none'], description: 'Existing lines default to moves-only.' },
    draft: { type: 'string', description: 'Local outline file to preview or commit.' },
    markdown: { type: 'string', description: 'Complete draft including frontmatter, as an alternative to a file path.' },
    allowLockedEdit: { type: 'boolean', description: 'Explicitly allow text edits on lines still marked .locked.' },
  } },
}
export const VIEW_TOOL = {
      name: 'view',
      mutates: 'conditional',
      description: 'Agent-focused view of one tlda document. Returns a preparation receipt promptly; the completion in chat carries the exact captured images, text, artifact identity and document revision/build. No repeat call is needed. Decks: select exactly one of range/title/slideId (or pass overview: true or outline: true for synchronous text without launching a browser); optional fragments, resolution, file, version (a recorded build), depth (1..5 with outline: true) and annotations (draw the canvas marks over the slides). Reveal slides have a 1000px base height and stretch downward as needed without vertical clipping. Chapters: select exactly one of lines or heading; optional file and state. Chapter state selects existing tab, figure button, callout or explanation-hover controls inside that section; available labels, callout ids, hover indexes and observed state accompany the completed view. Omit state for the initial view.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Document project name.' },
          // Deck selectors
          range: { type: 'string', description: 'Decks: 1-based slide selection, e.g. "2-4" or "1-3,5".' },
          title: { type: 'string', description: 'Decks: exact slide title (must match uniquely).' },
          slideId: { type: 'string', description: 'Decks: exact nonempty slide section id (must match uniquely).' },
          fragments: { type: 'string', description: 'Decks: 1-based frame selection within each slide, e.g. "1-2"; omit for all states.' },
          resolution: { type: 'string', description: 'Decks: capture resolution, "full" (default) or "half".' },
          version: { type: 'string', description: 'Decks: a recorded build to capture instead of the current one, by the hash project_version lists (7+ hex), e.g. the build taught from in class. Its figures are still served live.' },
          annotations: {
            description: 'Decks: draw the marks people made on the deck over the captured slides, where they were drawn. true for every kind, or a list of kinds: "pen", "highlight", "arrow", "geo", "text", "line", "note". The completion lists the marks drawn per slide.',
            anyOf: [
              { type: 'boolean' },
              { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string', enum: ['pen', 'highlight', 'arrow', 'geo', 'text', 'line', 'note'] } },
            ],
          },
          overview: { type: 'boolean', description: 'Decks: return the lightweight slide index (numbers, titles, ids, fragment counts/refs, source lines, prepared capture refs) synchronously without launching a browser.' },
          outline: { type: 'boolean', description: 'Decks: return the multi-resolution outline synchronously without launching a browser (sections, slide titles, beats, .r-stack frames, non-bullet block annotations, and library/locked flags).' },
          depth: { type: 'integer', minimum: 1, maximum: 5, description: 'Decks (with outline: true): outline depth 1..5 (1: sections, 2: slide titles, 3: main beats [default], 4: sub-bullets, 5: full slide + speaker notes).' },
          showIds: { type: 'boolean', description: 'Decks (with outline: true): give the editable outline, every line ending in the stable id of its section, slide ({#slide-id}) or beat ({#slide-id:n}, sub-bullets {#slide-id:n:m}); ids name source blocks for structural revision.' },
          // Chapter selection
          lines: { type: 'string', description: 'Chapters: source-line window, "120" or "120-186"; selects the overlapping rendered source blocks. Unmapped lines refuse explicitly.' },
          heading: { type: 'string', description: 'Chapters: exact heading text; selects that section.' },
          state: {
            type: 'object', additionalProperties: false,
            description: 'Chapters only: explicit native controls within the selected section. Omit for the initial view. Missing or ambiguous controls refuse with available choices.',
            properties: {
              tab: { type: 'string', description: 'Exact visible tab label, e.g. Solution within You Give It a Shot.' },
              button: { type: 'string', description: 'Exact visible figure-step button label, e.g. Barbells.' },
              openCallouts: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string' }, description: 'Existing collapse ids from this section\'s reader output; open those callouts.' },
              hover: { type: 'integer', minimum: 1, description: '1-based visible explanation-marker index from this section\'s reader output; capture its visible tooltip.' },
            },
          },
          // Shared
          file: { type: 'string', description: 'The page to view when the project holds more than one (decks: the deck file; chapters: the HTML page file).' },
          deckFile: { type: 'string', description: 'Decks: deck file, when the project holds more than one eligible deck.' },
          human: { type: 'string', description: 'Decks are captured in a small hidden frame in a person\'s open viewer. Name that person here (friendly name or fleet ID, e.g. "skip"); the capture then fails if they have no active browser connection. Omitted, the person this agent most recently spoke to is tried first, then any other person with the app open; only when no viewer can take the capture is it drawn by the headless capture instead, which the completion says.' },
        },
        required: ['project'],
      },
    };
export const REHEARSE_TOOL = {
      name: 'rehearse',
      mutates: 'yes',
      description: 'Rehearse a Reveal deck at the podium, one frame at a time. start returns slide 1, frame 1 as you would see it presenting: the rendered image, its visible text and the targets on screen (columns, revealed fragments, display equations, figures or their panels). You never see the source, the speaker notes, or a later slide or frame. On frame > 1, step returns both the previous frame image and the current frame image so you see the exact click delta. Each step records what you say aloud on the current frame and what you point at, then returns the next frame. Speak only from what the slides so far have shown: never invent spoken narrative transitions to bridge silent visual jumps, and do not supply a definition, explanation or reading of a plot that the slides have not given; flag ⚠ whenever a single click makes more than one uncoupled visual change in a plot or advances picture and math without visible words or a .step-cue supporting what changed. Leaving a slide\'s last frame is refused until every target on the slide was pointed at, dismissed with a reason, or flagged. The last step files a folded rehearsal document, rehearsals/<rehearsalId>.md in the project, which attend later replays.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['start', 'step', 'status', 'finish'], description: 'start a rehearsal, step to the next frame, status of the current frame, or finish (idempotent; files the document).' },
          project: { type: 'string', description: 'start: the deck project.' },
          file: { type: 'string', description: 'start: the deck file, when the project holds more than one deck.' },
          deckFile: { type: 'string', description: 'start: alias of file.' },
          version: { type: 'string', description: 'start: a recorded build to rehearse instead of the current one (the hash project_version lists).' },
          range: { type: 'string', description: 'start: 1-based slides to rehearse, e.g. "1-12"; default the whole deck.' },
          resolution: { type: 'string', enum: ['half', 'full'], description: 'start: capture resolution, "half" (default) or "full".' },
          human: { type: 'string', description: 'start: whose open viewer takes the captures, as in view.' },
          fileToProject: { type: 'boolean', description: 'start: file the rehearsal document into the project (default true); false writes it on this box only.' },
          rehearsalId: { type: 'string', description: 'step, status, finish: the id start returned.' },
          say: { type: 'string', description: 'step: the words you say aloud on this frame, as spoken at the podium.' },
          point: { type: 'array', items: { type: 'string' }, description: 'step: target ids you point at while saying them.' },
          dismiss: {
            type: 'array',
            description: 'step: targets you deliberately pass over, grouped with the reason, e.g. { targets: ["s4-fig-1-panel-2", "s4-fig-1-panel-3"], why: "3x3 grid: margins and diagonal cover the interior cells" }.',
            items: { type: 'object', properties: { targets: { type: 'array', items: { type: 'string' } }, why: { type: 'string' } }, required: ['targets', 'why'] },
          },
          flag: {
            type: 'array',
            description: 'step: ⚠ defects seen on this frame, each a string or { target, issue }. Flagging a target accounts for it.',
            items: { anyOf: [{ type: 'string' }, { type: 'object', properties: { target: { type: 'string' }, issue: { type: 'string' } }, required: ['issue'] }] },
          },
          abort: { type: 'boolean', description: 'finish: file what was walked even though slides remain.' },
        },
        required: ['action'],
      },
    };
export const ATTEND_TOOL = {
      name: 'attend',
      mutates: 'yes',
      description: 'Attend a recorded rehearsal, beat by beat, as an audience member watching a recorded lecture. Each beat shows the rendered frame, its visible text and what the presenter said, pointed at, passed over and flagged; later beats stay hidden. On an ordinary beat pass, or raise a hand with question when the presenter uses a symbol or term not introduced so far, refers to a plot mark nobody keyed, says something the slide does not support, or a reveal does not match its prompt. On a question-prompt beat an answer is required before the next reveal, in your own words (for "why is this true?", point at the step and name the reason). Respond from what the rehearsal has shown, not from what you already know. The last beat merges your responses into the rehearsal document.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['start', 'step', 'status', 'finish'], description: 'start attending, step to the next beat, status of the current beat, or finish (idempotent; merges into the document).' },
          rehearsalId: { type: 'string', description: 'start: the rehearsal to attend.' },
          attendee: { type: 'string', description: 'start: your name as an attendee (default: this agent).' },
          attendanceId: { type: 'string', description: 'step, status, finish: the id start returned.' },
          pass: { type: 'boolean', description: 'step: keep watching with nothing to say (not accepted on a question prompt).' },
          answer: { type: 'string', description: 'step: your answer at a question prompt.' },
          question: { type: 'string', description: 'step: a hand raised on this beat.' },
          flag: { type: 'string', description: 'step: a defect noticed on this beat.' },
          abort: { type: 'boolean', description: 'finish: merge what was watched even though beats remain.' },
        },
        required: ['action'],
      },
    };
