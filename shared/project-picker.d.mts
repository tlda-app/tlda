export function nearestEnclosingProjects(bindings: { project: string; sourceDir?: string }[]): Map<string, string[]>
export function projectPickerRows(projects: string[], parents: Record<string, string | null | undefined>, matches?: (project: string) => boolean): { project: string; depth: number }[]
