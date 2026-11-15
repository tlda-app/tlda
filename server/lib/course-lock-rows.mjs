import { fleetAgentProject, fleetProjectDescendants } from '../../shared/fleet-agent-project.mjs'
import { bookPickerParents } from '../../shared/project-picker.mjs'

/**
 * Which of one daemon's agents belong to the course (shared/course-lock.mjs).
 *
 * The course is the configured primary book and everything under it in the
 * Agents filter's hierarchy: the same picker rows (`bookPickerParents`), the
 * same agent project (`fleetAgentProject`) and the same descent
 * (`fleetProjectDescendants`) that `/api/fleet-table?project=` filters by. Every
 * live agent of the daemon gets a row, so a missing file on the machine means
 * the mirror has not arrived rather than "not a course agent".
 */
export function courseLockRows({ daemonKey, courseProject, agents = [], knownProjects = [], parents = {}, collections = [] }) {
  const course = courseProject
    ? fleetProjectDescendants(courseProject, bookPickerParents(knownProjects, parents, collections))
    : new Set()
  return agents
    .filter(agent => agent && !agent.human && !agent.dead
      && (agent.route_daemon_key || agent.metadata?.spawn_daemon_key) === daemonKey)
    .map(agent => ({ fleetId: agent.id, course: course.has(fleetAgentProject(agent, knownProjects)) }))
}
