import os from 'os'
import path from 'path'
import fs from 'fs'
import { parse as parseYaml } from 'yaml'

export const SHARED_FLEET_SKILLS_DIR = path.join(os.homedir(), 'work', 'dot-claude', 'skills')

function normalizePath(filePath) {
  if (!filePath) return ''
  const raw = String(filePath)
  if (raw.startsWith('~/')) return path.join(os.homedir(), raw.slice(2))
  return path.resolve(raw)
}

function skillNameFromBase(absPath, baseDir) {
  const base = normalizePath(baseDir)
  if (!absPath.startsWith(base + path.sep)) return null
  const rel = absPath.slice(base.length + 1)
  const parts = rel.split(path.sep)
  if (parts.length === 2 && parts[1] === 'SKILL.md' && parts[0]) return parts[0]
  return null
}

function skillNameFromAgentsSkills(absPath) {
  const parts = absPath.split(path.sep)
  for (let i = 0; i < parts.length - 3; i++) {
    if (parts[i] === '.agents' && parts[i + 1] === 'skills' && parts[i + 2] && parts[i + 3] === 'SKILL.md') {
      return parts[i + 2]
    }
  }
  return null
}

export function skillNameFromSkillMdPath(filePath, env = process.env) {
  const abs = normalizePath(filePath)
  if (!abs.endsWith(path.sep + 'SKILL.md')) return null
  const home = os.homedir()
  const bases = [
    env?.TLDA_AGENT_CONFIG_DIR && path.join(env.TLDA_AGENT_CONFIG_DIR, 'skills'),
    path.join(home, '.claude', 'skills'),
    path.join(home, '.codex', 'skills'),
    path.join(home, '.gemini', 'config', 'skills'),
    path.join(home, '.gemini', 'antigravity-cli', 'skills'),
    SHARED_FLEET_SKILLS_DIR,
    path.join(home, '.agents', 'skills'),
    path.join(path.sep, 'etc', 'codex', 'skills'),
  ].filter(Boolean)
  for (const base of bases) {
    const name = skillNameFromBase(abs, base)
    if (name) return name
  }
  for (const dirName of ['configs', 'configs-team']) {
    const generated = path.join(home, '.tlda', dirName) + path.sep
    if (abs.startsWith(generated)) {
      const match = abs.slice(generated.length).match(/^[^/]+\/[^/]+\/skills\/([^/]+)\/SKILL\.md$/)
      if (match) return match[1]
    }
  }
  const refs = normalizePath(process.env.TLDA_INBOX_REFS_DIR || path.join(home, '.config', 'tlda', 'inbox-refs'))
  const relative = path.relative(refs, abs)
  if (/^[^/]+\/\d{4}-\d{2}-\d{2}\/event-[^/]+\/SKILL\.md$/.test(relative)) {
    try {
      const front = fs.readFileSync(abs, 'utf8').match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
      const name = front && parseYaml(front[1])?.name
      return typeof name === 'string' && /^[\w][\w.:-]*$/.test(name) ? name : null
    } catch { return null }
  }
  return skillNameFromAgentsSkills(abs)
}

export function skillKeyFromSkillMdPath(filePath) {
  const name = skillNameFromSkillMdPath(filePath)
  return name ? `skill:${name}` : null
}
