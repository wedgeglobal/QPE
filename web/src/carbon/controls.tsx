// Small wrappers over Carbon's form controls, so a step reads as a short list of labelled settings.
import { useId, type ReactNode } from 'react'
import { ContentSwitcher, Slider, Switch, Toggletip, ToggletipButton, ToggletipContent } from '@carbon/react'
import { Information } from '@carbon/react/icons'

/** A label with its value on the right and, when there is something to explain, an info button. */
export function FieldLabel({ label, value, help }: { label: ReactNode; value?: ReactNode; help?: ReactNode }) {
  return (
    <div className="cq-field__label">
      <span className="cq-field__k">{label}</span>
      {help && (
        <Toggletip align="bottom" autoAlign>
          <ToggletipButton label={typeof label === 'string' ? `About ${label}` : 'More'}><Information size={14} /></ToggletipButton>
          <ToggletipContent><p>{help}</p></ToggletipContent>
        </Toggletip>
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
