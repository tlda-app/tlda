// Tool contracts shared by the local and hosted document readers.
export const SOURCE_TOOL = {
      name: 'ref',
      description: 'Read a tlda project\'s source (read-only) — project- and version-aware. Resolves the project name to a source file and reads a paginated line window (default 400 lines). Pass `version` (a git hash) to read a past version from the project\'s snapshot history, or `sourceRevision` to pin a source commit in the owning checkout. These selectors are mutually exclusive; omit both for current synchronized source. Pass `ref` (a label/theorem number like "thm:main" or "2.1") to jump straight to that location. Header reports the window + total lines, with a hint to page. For annotations use annotations.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project name (e.g. "bregman").' },
          file: { type: 'string', description: 'Source file within the project (default: the project\'s main file).' },
          startLine: { type: 'number', description: '1-based start line for a plain read (optional).' },
          endLine: { type: 'number', description: 'Explicit end line (optional; otherwise a window of `lines` is read).' },
          lines: { type: 'number', description: 'Window height: how many lines to read (default 400 for a plain read, 80 for a ref).' },
          version: { type: 'string', description: 'Project snapshot-history Git hash, such as the version recorded by a build (optional; excludes sourceRevision).' },
          sourceRevision: { type: 'string', description: 'Source Git commit in the owning checkout, distinct from a build/history version (optional; excludes version).' },
          ref: { type: 'string', description: 'Label or theorem number to jump to, e.g. "thm:main" or "2.1" (optional).' },
          include: { type: 'string', enum: ['location', 'source'], description: 'For a ref lookup, return only its resolved location or include surrounding source. Defaults to source.' },
          before: { type: 'number', description: 'With `ref`: how many lines above the anchor to start (default 3).' },
        },
        required: ['project'],
      },
    };
export const VIEW_TOOL = {
      name: 'view',
      description: 'Agent-focused view of one tlda document. Returns a preparation receipt promptly; the completion in chat carries the exact captured images, text, artifact identity and document revision/build. No repeat call is needed. Decks: select exactly one of range/title/slideId; optional fragments, resolution, file, version (a recorded build) and annotations (draw the canvas marks over the slides). Reveal slides have a 1000px base height and stretch downward as needed without vertical clipping. Chapters: select exactly one of lines or heading; optional file and state. Chapter state selects existing tab, figure button, callout or explanation-hover controls inside that section; available labels, callout ids, hover indexes and observed state accompany the completed view. Omit state for the initial view.',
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
          human: { type: 'string', description: 'Decks are captured in a small hidden frame in a person\'s open viewer. Name that person here (friendly name or fleet ID, e.g. "skip"); the capture then fails if they have no active browser connection. Omitted, it is the connected person this agent most recently spoke to, and when no viewer can take the capture it is drawn by the headless capture instead, which the completion says.' },
        },
        required: ['project'],
      },
    };
