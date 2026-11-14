// The tlda project that holds the fleet's guidance checkout: its skills are
// `skills/<name>/SKILL.md` in this project's source, and the education gate
// reads its surface manifest from the same project.
export const GUIDANCE_PROJECT = 'dot-claude'

export function guidanceSkillPath(name) {
  return `skills/${name}/SKILL.md`
}

/** The skill names in a source manifest (a list of project-relative paths). */
export function skillNamesFromManifest(paths) {
  const names = []
  for (const file of paths || []) {
    const match = /^skills\/([a-z0-9][a-z0-9_-]*)\/SKILL\.md$/i.exec(String(file))
    if (match) names.push(match[1])
  }
  return names.sort()
}
