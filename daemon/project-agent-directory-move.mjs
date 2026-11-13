import fs from 'node:fs'
import path from 'node:path'

// Capture paths before the move, while aliases still resolve. Only current
// working directories change: session identity, transcript paths and grants stay.
export function prepareProjectAgentDirectoryMove({
  sourceDir,
  directoryName,
  destinationDir = null,
  envName,
  mintStore,
  permissionLedger,
  projectWorldsFile = null,
}) {
  const from = fs.realpathSync(sourceDir)
  const to = destinationDir === null ? path.join(path.dirname(from), directoryName) : path.resolve(destinationDir)
  const relocated = cwd => {
    if (!cwd) return undefined
    let canonical
    try { canonical = fs.realpathSync(cwd) } catch { canonical = path.resolve(cwd) }
    const relative = path.relative(from, canonical)
    return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
      ? undefined : path.join(to, relative)
  }
  const changes = []
  if (projectWorldsFile && fs.existsSync(projectWorldsFile)) {
    const raw = fs.readFileSync(projectWorldsFile, 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      let movedWorld = false
      const nextWorlds = {}
      for (const [dir, world] of Object.entries(parsed)) {
        const nextDir = relocated(dir)
        if (nextDir !== undefined && nextDir !== dir) {
          nextWorlds[nextDir] = world
          movedWorld = true
        } else {
          nextWorlds[dir] = world
        }
      }
      if (movedWorld) {
        changes.push({
          label: `project worlds ${projectWorldsFile}`,
          apply: () => fs.writeFileSync(projectWorldsFile, `${JSON.stringify(nextWorlds, null, 2)}\n`),
          restore: () => fs.writeFileSync(projectWorldsFile, raw),
        })
      }
    }
  }
  for (const facts of mintStore.list()) {
    if (facts.envName !== envName) continue
    const launchCwd = relocated(facts.launchRecipe?.cwd)
    const processCwd = relocated(facts.processState?.cwd)
    if (launchCwd === undefined && processCwd === undefined) continue
    changes.push({
      label: `mint ${facts.mintId}`,
      apply: () => mintStore.updateWorkingDirectories(facts.mintId, { launchCwd, processCwd }),
      restore: () => mintStore.updateWorkingDirectories(facts.mintId, {
        ...(launchCwd !== undefined ? { launchCwd: facts.launchRecipe.cwd } : {}),
        ...(processCwd !== undefined ? { processCwd: facts.processState.cwd } : {}),
      }),
    })
  }
  for (const row of permissionLedger.listProcessBindings()) {
    const cwd = row.envName === envName ? relocated(row.cwd) : undefined
    if (cwd === undefined) continue
    changes.push({
      label: `agent ${row.id}`,
      apply: () => permissionLedger.setWorkingDirectorySync(row.id, cwd),
      restore: () => permissionLedger.setWorkingDirectorySync(row.id, row.cwd),
    })
  }
  return () => {
    const applied = []
    const restore = () => {
      const errors = []
      for (const change of applied.toReversed()) {
        try { change.restore() } catch (error) { errors.push(new Error(`${change.label}: ${error.message}`, { cause: error })) }
      }
      if (errors.length) throw new AggregateError(errors, `Agent working directory rollback failed: ${errors.map(error => error.message).join('; ')}`)
    }
    try {
      for (const change of changes) { applied.push(change); change.apply() }
    } catch (error) {
      try { restore() } catch (restoreError) {
        throw new AggregateError([error, restoreError], `${error.message}; ${restoreError.message}`)
      }
      throw error
    }
    return restore
  }
}
