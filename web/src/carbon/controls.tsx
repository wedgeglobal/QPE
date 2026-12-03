// Small wrappers over Carbon's form controls, so a step reads as a short list of labelled settings.
import { useId, type ReactNode } from 'react'
import { ContentSwitcher, Slider, Switch, Tooltip } from '@carbon/react'
import { Information } from '@carbon/react/icons'

/** The one info icon of the app: hover or focus it and its explanation shows above, at once. */
export function Info({ about, children, align = 'top' }: { about: string; children: ReactNode; align?: 'top' | 'top-left' | 'top-right' | 'bottom' | 'bottom-left' | 'bottom-right' }) {
  return (
    <Tooltip align={align} autoAlign enterDelayMs={0} leaveDelayMs={80} label={children}>
      <button type="button" className="cq-info" aria-label={about}><Information size={16} /></button>
    </Tooltip>
  )
}

/** A label with its value on the right and, when there is something to explain, an info button. */
export function FieldLabel({ label, value, help }: { label: ReactNode; value?: ReactNode; help?: ReactNode }) {
  return (
    <div className="cq-field__label">
      <span className="cq-field__k">{label}</span>
      {help && (
        <Info about={typeof label === 'string' ? `About ${label}` : 'More'}>{help}</Info>
      )}
      {value != null && <span className="cq-field__v">{value}</span>}
    </div>
  )
}

/** A slider: label, the value as text, the track. */
export function Param({ label, value, min, max, step, format, help, onChange, disabled }: {
  label: string; value: number; min: number; max: number; step: number
  format?: (v: number) => string; help?: ReactNode; onChange: (v: number) => void; disabled?: boolean
}) {
  const id = useId()
  return (
    <div className="cq-field">
      <FieldLabel label={label} value={format ? format(value) : String(value)} help={help} />
      <Slider id={id} ariaLabelInput={label} labelText="" hideLabel hideTextInput min={min} max={max} step={step} value={value} disabled={disabled}
        onChange={({ value: v }: { value: number }) => { if (v !== value) onChange(v) }} />
    </div>
  )
}

/** A choice between a few named options, as Carbon's content switcher. */
export function Choice<T extends string>({ label, value, options, help, onChange, note }: {
  label: string; value: T; options: { value: T; label: string; disabled?: boolean }[]
  help?: ReactNode; onChange: (v: T) => void; note?: ReactNode
}) {
  const at = Math.max(0, options.findIndex((o) => o.value === value))
  return (
    <div className="cq-field">
      <FieldLabel label={label} help={help} />
      <ContentSwitcher size="sm" selectedIndex={at} onChange={(e) => { const v = String(e.name) as T; if (v !== value) onChange(v) }}>
        {options.map((o) => <Switch key={o.value} name={o.value} text={o.label} disabled={o.disabled} />)}
      </ContentSwitcher>
      {note && <p className="cq-note">{note}</p>}
    </div>
  )
}

export const Note = ({ children }: { children: ReactNode }) => <p className="cq-note">{children}</p>
