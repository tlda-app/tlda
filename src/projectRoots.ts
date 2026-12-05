/**
 * A project's declared document roots as the client reads them from a project
 * record. A project has no main file: where the client used to ask for one, it
 * asks for the first declared root, or the first that passes `test`.
 */
export function declaredRootPaths(record: unknown): string[] {
  const roots = (record as { documentRoots?: unknown } | null | undefined)?.documentRoots
  if (!Array.isArray(roots)) return []
  return roots
    .map(root => typeof root === 'string' ? root : (root as { path?: unknown } | null)?.path)
    .filter((path): path is string => typeof path === 'string' && path.length > 0)
}

export function firstDeclaredRootPath(record: unknown, test: (path: string) => boolean = () => true): string | null {
  return declaredRootPaths(record).find(test) ?? null
}
