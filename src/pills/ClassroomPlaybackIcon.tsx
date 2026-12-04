export function ClassroomPlaybackIcon({ active }: { active: boolean }) {
  return <svg viewBox="0 0 20 20" width={20} height={20} aria-hidden="true" style={{ display: 'block', flexShrink: 0 }}>
    <rect x={2.5} y={2.5} width={15} height={15} rx={4} fill="none" stroke="currentColor" strokeWidth={1.6} />
    <circle cx={10} cy={10} r={3.4} fill={active ? '#e5484d' : 'none'} stroke={active ? 'none' : 'currentColor'} strokeWidth={1.4}>
      {active && <animate attributeName="opacity" values="1;0.45;1" dur="1.5s" repeatCount="indefinite" />}
    </circle>
  </svg>
}
