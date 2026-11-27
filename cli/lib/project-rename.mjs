// `tlda project rename <project> --name <new>`: what the CLI prints for a
// rename's phases (server/lib/project-rename-operation.mjs), and for a
// rename that stopped.

const PHASE_TITLES = {
  'phase-0': 'checked',
  'phase-1': 'server renamed',
  'phase-2': 'checkouts followed',
  'phase-3': 'open clients told',
}

export function renameCommand(from, to) {
  return `tlda project rename ${from} --name ${to}`
}

export function renameReportLines(report) {
  const lines = []
  for (const phase of report.phases || []) {
    let detail = ''
    if (phase.phase === 'phase-0') {
      detail = phase.state === 'moved' ? 'the server had already moved; finishing' : `${(phase.checkouts || []).length} linked checkout(s)`
      if (phase.checkouts?.length) detail += `: ${phase.checkouts.map(c => `${c.daemonKey} ${c.sourceDir}`).join('; ')}`
    } else if (phase.phase === 'phase-1') {
      detail = (phase.steps || []).filter(step => !['already', 'none'].includes(step.action)).map(step => `${step.step} ${step.action}`).join(', ') || 'already done'
      if (phase.crossReferences?.length) detail += `; pointers in ${phase.crossReferences.join(', ')}`
    } else if (phase.phase === 'phase-2') {
      detail = (phase.followed || []).map(f => `${f.daemonKey} ${f.sourceDir}`).join('; ') || 'no linked checkouts'
    }
    lines.push(`${PHASE_TITLES[phase.phase] || phase.phase}${detail ? `: ${detail}` : ''}`)
  }
  return lines
}

// A refusal before anything changed needs its cause fixed, not a re-run; a
// rename that stopped after the server moved (the server says `resumable`)
// is finished by the same command.
export function renameFailureLines(error, from, to) {
  const lines = [error?.message || String(error)]
  if (error?.body?.resumable === true) lines.push(`To finish it, run again: ${renameCommand(from, to)}`)
  return lines
}
