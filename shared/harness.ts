export type Kind = 'agy' | 'claude' | 'codex' | 'goose' | 'muse'

export interface HarnessOps {
  kind: Kind
  educationGate: boolean
  requiresClaudeSession: boolean
  filtersSkillSections: boolean
  // Whether this harness hydrates MCP `{ type: "image", data }` blocks into the
  // model's vision context. AGY's call_mcp_tool wrapper never populates `media`
  // from MCP image blocks (it offloads unlabeled media_k.png files and spills
  // the text response to output.txt); AGY agents inspect rendered images via
  // read_file on verified local file paths instead.
  hydratesMcpImages: boolean
  // The harness's natural on-disk skills directory — where THIS harness's agents
  // read SKILL.md from. The skill gate points an agent here instead of at any one
  // machine's checkout path, so it stays portable: each box symlinks its skills
  // into the harness-native place. A leading '~/' is the agent's home dir; a
  // relative path (goose) resolves against the agent's workspace.
  skillsDir: string
}

export function assertNever(value: never): never {
  throw new Error(`Unhandled harness kind: ${String(value)}`)
}

function normalize(value: unknown): string {
  return String(value || '').toLowerCase()
}

export const HARNESS: Record<Kind, HarnessOps> = {
  agy: {
    kind: 'agy',
    educationGate: true,
    requiresClaudeSession: false,
    filtersSkillSections: true,
    hydratesMcpImages: false,
    skillsDir: '~/.gemini/config/skills',
  },
  muse: {
    kind: 'muse',
    educationGate: true,
    requiresClaudeSession: false,
    filtersSkillSections: true,
    hydratesMcpImages: true,
    skillsDir: '~/.agents/skills',
  },
  claude: {
    kind: 'claude',
    educationGate: false,
    requiresClaudeSession: true,
    filtersSkillSections: false,
    hydratesMcpImages: true,
    skillsDir: '~/.claude/skills',
  },
  codex: {
    kind: 'codex',
    educationGate: true,
    requiresClaudeSession: false,
    filtersSkillSections: true,
    hydratesMcpImages: true,
    skillsDir: '~/.codex/skills',
  },
  goose: {
    kind: 'goose',
    educationGate: true,
    requiresClaudeSession: false,
    filtersSkillSections: true,
    hydratesMcpImages: true,
    skillsDir: '.agents/skills',
  },
}

export function isKind(value: unknown): value is Kind {
  return typeof value === 'string' && value in HARNESS
}

export function normalizeKind(value: unknown): Kind {
  const kind = normalize(value)
  if (isKind(kind)) return kind
  throw new Error(`Unknown harness kind: ${String(value)}`)
}
