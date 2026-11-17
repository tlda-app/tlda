import { useEffect, useId, useRef, useState } from 'react'

interface Choice { value: string; label: string; group?: string }

/** The Agents panel's choice buttons, opened from an Outline-style header pill. */
export function DeckLibraryPicker({ label, title, value, choices, onChange }: {
  label: string
  title: string
  value: string
  choices: Choice[]
  onChange: (value: string) => void
}) {
  const [open, setOpen] = useState(false)
  const container = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const id = useId()
  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => {
      if (!container.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', outside, true)
    return () => document.removeEventListener('pointerdown', outside, true)
  }, [open])

  return <div ref={container} className="fleet-deck-library-picker"
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false) }}
    onKeyDown={event => {
      if (event.key === 'Escape' && open) {
        event.stopPropagation()
        setOpen(false)
        trigger.current?.focus()
      }
    }}>
    <button ref={trigger} type="button" className={`fleet-source-editor-face-btn${open ? ' is-active' : ''}`}
      aria-label={label} aria-expanded={open} aria-controls={id} title={title}
      onClick={() => setOpen(!open)}>
      <span>{choices.find(choice => choice.value === value)?.label || value}</span>
      <span aria-hidden="true">▾</span>
    </button>
    {open && <div id={id} role="group" aria-label={label} className="fleet-agents-mint-choices fleet-deck-library-choices">
      {choices.map((choice, index) => <div key={choice.value}>
        {choice.group && choice.group !== choices[index - 1]?.group && <div className="fleet-deck-library-choice-group">{choice.group}</div>}
        <button type="button" className={`fleet-agents-mint-choice${choice.value === value ? ' is-active' : ''}`}
          aria-pressed={choice.value === value} onClick={() => {
            onChange(choice.value)
            setOpen(false)
            trigger.current?.focus()
          }}>{choice.label}</button>
      </div>)}
    </div>}
  </div>
}
