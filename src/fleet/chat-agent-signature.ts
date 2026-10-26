export function chatAgentSignature(agents: any[]): string {
  return JSON.stringify(agents.map((a: any) => [
    a.id,
    a.friendly_name,
    // agentDisplayLabel shows the pretty name first.
    a.pretty_name,
    a.name,
    !!a.human,
    !!a.dead,
    a.is_manager,
    a.labels || [],
    // The participant resolver matches status labels (awake, hibernating, ...)
    // through labelsForAgent, which reads these.
    a.runtime_status?.kind,
    a.runtime_status?.status,
    a.metadata?.inPlanMode,
    a.metadata?.permission_mode,
    a.metadata?.planModeType,
    a.metadata?.model,
    a.metadata?.modelOptions,
    a.metadata?.effort,
    a.metadata?.launchWarnings,
  ]))
}
