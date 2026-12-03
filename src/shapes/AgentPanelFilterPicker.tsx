import type { AgentPanelFilter } from './agent-panel-filter'
import { EMPTY_AGENT_PANEL_FILTER } from './agent-panel-filter'
import type { AgentPanelFilterOptions } from './useAgentPanelFilter'

export type AgentFilterField = 'activity' | 'project' | 'model' | 'name' | 'talked'
const FIELDS: readonly [AgentFilterField, string][] = [
  ['activity', 'active'], ['project', 'project'], ['model', 'model'], ['name', 'name'], ['talked', 'talked to'],
]
function localDateValue(value: string): string {
  if (!value) return ''
  const date = new Date(value)
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}

export function AgentPanelFilterPicker({ filter, field, query, options, currentProject, loading, error, onField, onChange, onClose }: {
  filter: AgentPanelFilter; field: AgentFilterField; query: string; options: AgentPanelFilterOptions; currentProject: string
  loading: boolean; error: string; onField: (field: AgentFilterField) => void
  onChange: (value: AgentPanelFilter) => void; onClose: () => void
}) {
  const candidates = field === 'name' ? options.names : field === 'model' ? options.models : field === 'project' ? options.projects : []
  const matches = candidates.filter(value => value.toLowerCase().includes(query.toLowerCase()))
  const visibleChoices = matches.slice(0, 100)
  visibleChoices.splice(field === 'project' && currentProject && matches[0] === currentProject ? 1 : 0, 0, '')
  const apply = (value: AgentPanelFilter) => { onChange(value); onClose() }
  return <div className="fleet-agents-mint-picker fleet-agents-filter-picker" aria-label="Agent filter selector">
    <div className="fleet-agents-mint-fields">
      {FIELDS.map(([key, label]) => <button key={key} type="button"
        className={'fleet-agents-mint-field' + (field === key ? ' is-active' : '')}
        onMouseDown={e => e.preventDefault()} onClick={() => onField(key)}>{label}</button>)}
      <button type="button" className="fleet-agents-mint-field" onMouseDown={e => e.preventDefault()} onClick={() => apply({ ...EMPTY_AGENT_PANEL_FILTER })}>Clear filter</button>
      <button type="button" className="fleet-agents-mint-field" onMouseDown={e => e.preventDefault()} onClick={onClose}>Done</button>
    </div>
    <div className="fleet-agents-mint-choices">
      {field === 'activity' ? <>
        {[['Last hour', 1], ['Last day', 24], ['Last week', 168]].map(([label, hours]) => <button key={label} type="button" className="fleet-agents-mint-choice"
          onMouseDown={e => e.preventDefault()} onClick={() => apply({ ...filter, activeWithinMs: Number(hours) * 3600000, activeSince: '', activeUntil: '' })}>{label}</button>)}
        <button type="button" className="fleet-agents-mint-choice" onMouseDown={e => e.preventDefault()} onClick={() => apply({ ...filter, activeWithinMs: 0, activeSince: '', activeUntil: '' })}>Any time</button>
        {(['activeSince', 'activeUntil'] as const).map(key => <label key={key} className="fleet-agents-filter-date">
          {key === 'activeSince' ? 'From' : 'Until'}
          <input type="datetime-local" aria-label={key === 'activeSince' ? 'Activity from' : 'Activity until'} value={localDateValue(filter[key])}
            onChange={e => onChange({ ...filter, activeWithinMs: 0, [key]: e.target.value ? new Date(e.target.value).toISOString() : '' })} />
        </label>)}
        <span className="fleet-agents-mint-empty">Actual activity, including hibernating agents</span>
      </> : field === 'talked' ? <>
        <button type="button" className={'fleet-agents-mint-choice' + (filter.talkedToMe ? ' is-active' : '')}
          onMouseDown={e => e.preventDefault()} onClick={() => apply({ ...filter, talkedToMe: true })}>Agents I have talked to</button>
        <button type="button" className={'fleet-agents-mint-choice' + (!filter.talkedToMe ? ' is-active' : '')}
          onMouseDown={e => e.preventDefault()} onClick={() => apply({ ...filter, talkedToMe: false })}>Anyone</button>
      </> : <>
        {visibleChoices.map(value => <button key={value} type="button"
          className={'fleet-agents-mint-choice' + ((value || field === 'project') && filter[field] === value ? ' is-active' : '')}
          aria-pressed={field === 'project' ? filter.project === value : undefined}
          onMouseDown={e => e.preventDefault()} onClick={() => apply({ ...filter, [field]: value })}>{value || `Any ${field}`}</button>)}
        {matches.length > 100 && <span className="fleet-agents-mint-empty">{matches.length} values — type to narrow</span>}
        {field === 'project' && <span className="fleet-agents-mint-empty">Includes descendant projects</span>}
      </>}
      {loading && <span className="fleet-agents-mint-empty" role="status">Loading agents…</span>}
      {error && <span className="fleet-agents-mint-empty" role="alert">{error}</span>}
    </div>
  </div>
}

export function AgentFilterGlyph() {
  return <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M1 2h14M3 7h10M6 12h4" /></svg>
}

export function MintGlyph() {
  return <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <circle cx="8" cy="8" r="6.4" stroke="currentColor" strokeWidth="1" />
    {[0, 60, 120, 180, 240, 300].map(angle => <path key={angle} d="M8 8 C5 8 3.3 5.4 4.8 2.5 C6.4 1.7 8 1.5 9.2 1.8 C6.9 3.9 6.8 6.4 8 8Z" fill="currentColor" opacity=".75" transform={`rotate(${angle} 8 8)`} />)}
  </svg>
}
