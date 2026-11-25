export function nearestEnclosingProjects(bindings: { project: string; sourceDir?: string }[]): Map<string, string[]>
export function projectPickerRows(projects: string[], parents: Record<string, string | null | undefined>, matches?: (project: string) => boolean): { project: string; depth: number }[]
export function bookPickerRows(projects: string[], parents: Record<string, string | null | undefined>, collections: { owner: string; primary?: boolean; members: { name: string; state: string }[] }[] | null | undefined, matches?: (project: string) => boolean): { project: string; depth: number }[]
export function duplicateProjectTitles(projects: { name: string; title?: string | null }[]): Set<string>
export function currentProjectFirst(rows: { project: string; depth: number }[], currentProject: string): { project: string; depth: number }[]
