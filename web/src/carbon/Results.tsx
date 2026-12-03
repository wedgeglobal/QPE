// The right column. Sculpt: what the open step produced, read-only apart from playing a history.
// Present: the composition over the view, and animation and output.
import { useEffect, useState } from 'react'
import { Button, IconButton, Slider } from '@carbon/react'
import { ChevronDown, PauseFilled, PlayFilledAlt, SidePanelClose, SidePanelOpen } from '@carbon/react/icons'
import { useStore, mm } from '../store'
import type { SubdivAsk } from '../api'
import { ExportOut, GridOut, ModelOut, PrintOut, QuantumOut, SliceOut } from '../screens/OutputPane'
import { QuantumSections } from '../screens/QuantumPanel'
import { EvolveSections } from '../screens/EvolvePanel'
import { ComposeSections, OutputSections } from '../screens/PresentPanel'
import { nationColor, nationName } from '../view/nations'
import { METHOD_NAME, methodOf, stepOf, type StepId } from './Workflow'

const TITLE: Record<StepId, string> = { model: 'Model', voxels: 'Grid', transform: 'Result', mesh: 'Mesh', export: 'Export' }

/** Play or scrub the steps of a history: Evolve's turns, Subdivide's generations. */
function Playback({ unit }: { unit: string }) {
  const ev = useStore((s) => s.evolve)
  const setTurn = useStore((s) => s.setTurn)
  const play = useStore((s) => s.play)
  const pause = useStore((s) => s.pause)
  if (!ev.history || ev.turns < 1) return null
  return (
    <div className="cq-play">
      <IconButton size="sm" kind="ghost" label={ev.playing ? 'Pause' : `Play the ${unit}s`} onClick={() => (ev.playing ? pause() : play(unit === 'generation' ? 1.5 : undefined))}>
        {ev.playing ? <PauseFilled /> : <PlayFilledAlt />}
      </IconButton>
      <Slider id="cq-turn" labelText="" hideLabel ariaLabelInput={unit} hideTextInput min={0} max={ev.turns} step={1} value={ev.turn}
        onChange={({ value }: { value: number }) => { if (value !== ev.turn) setTurn(value) }} />
      <span className="cq-play__n">{unit} {ev.turn} of {ev.turns}</span>
    </div>
  )
}

const ASK_NAME: Record<SubdivAsk, string> = { face: 'Faces', edge: 'Edges', vertex: 'Vertices' }
const signed = (v: number) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(2)}`

/** Subdivide: for the generation on screen, what each region was asked, its odds, its answer and the weights that gave. */
function SubdivSections() {
  const history = useStore((s) => s.evolve.history)
  const turn = useStore((s) => s.evolve.turn)
  const theme = useStore((s) => s.theme)
  if (!history) return null
  const rec = history.turns[Math.min(turn, history.turns.length - 1)]
  if (!rec.asked) {
    return (
      <div className="cq-block">
        <h3 className="cq-block__t">Control cage</h3>
        <p className="cq-note">Generation 0 is the coarse cage taken from the grid, split into {history.k} regions. Each region is one qubit. Play the generations to see what each measurement did.</p>
      </div>
    )
  }
  return (
    <div className="cq-block">
      <h3 className="cq-block__t">Measurement of generation {rec.turn}</h3>
      <table className="cq-table">
        <thead><tr><th>Region</th><th>Asked</th><th>Odds</th><th>Answer</th><th>Extrude</th></tr></thead>
        <tbody>
          {rec.asked.map((a, i) => {
            const w = rec.weights?.[i], ask = a as SubdivAsk
            const yes = !!rec.said?.[i]
            return (
              <tr key={i}>
                <td><span className="cq-swatch" style={{ background: nationColor(i, theme) }} />{nationName(i)}</td>
                <td>{ASK_NAME[ask]}</td>
                <td>{Math.round((rec.odds?.[i] ?? 0) * 100)}%</td>
                <td>{yes ? 'Out' : 'In'}</td>
                <td className="cq-num">{w ? signed(w[ask]) : '—'}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
      <p className="cq-note">Each region is asked about one family of weights. The answer pushes that family out or in at full strength; the two it was not asked about stay at their gentler expected values.</p>
    </div>
  )
}

const int = (v: number) => v.toLocaleString()

/** What is in the scene, whichever step is open: the model, its grid, the transform and the surface. */
function Properties() {
  const model = useStore((s) => s.model)
  const grid = useStore((s) => s.grid)
  const proc = useStore((s) => s.proc)
  const report = useStore((s) => s.report)
  // folded while the Modify step is open, to leave the room to the slice, the layers and the result
  const step = useStore((s) => stepOf(s.focus.stage))
  const [open, setOpen] = useState(step !== 'transform')
  useEffect(() => { setOpen(step !== 'transform') }, [step])
  const rows: [string, string, string?][] = []
  if (model) {
    rows.push(['Name', model.builtin ? 'Test cup' : model.file])
    rows.push(['Size', `${model.extents.map(mm).join(' × ')} mm`])
    rows.push(['Faces', int(model.faces), `${int(model.vertices)} vertices · ${model.watertight ? 'watertight' : 'open'}`])
  }
  if (grid) {
    rows.push(['Grid', `${grid.n}³`, `${mm(grid.voxel_size)} mm per cell`])
    rows.push(['Solid cells', int(grid.solid), `${((grid.solid / grid.total) * 100).toFixed(1)}% of the grid`])
    if (grid.box) rows.push(['Occupied', `${grid.box.map(([a, b]) => b - a).join(' × ')} cells`])
    const jobs = grid.tiles.cube.jobs
    rows.push(['Atlas jobs', int(jobs), 'for one Blur on Atlas'])
  }
  if (proc) rows.push(['Modify', METHOD_NAME[methodOf(proc.mode)], proc.run])
  if (report) rows.push(['Surface', `${int(report.faces)} faces`, report.watertight ? 'watertight' : 'open'])
  return (
    <section className={'cq-props' + (open ? '' : ' cq-props--shut')} aria-label="Properties">
      <h2 className="cq-props__t">
        <button type="button" className="cq-props__fold" aria-expanded={open} onClick={() => setOpen(!open)}>
          <ChevronDown size={16} className="cq-props__chev" />Properties
        </button>
      </h2>
      {!open ? null : rows.length === 0 ? <p className="cq-note">No model yet.</p> : (
        <dl className="cq-props__list">
          {rows.map(([k, v, note]) => (
            <div key={k} className="cq-props__row">
              <dt>{k}</dt>
              <dd title={v}>{v}{note && <small>{note}</small>}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  )
}

function SculptResults() {
  const step = useStore((s) => stepOf(s.focus.stage))
  const mode = useStore((s) => s.proc?.mode)
  return (
    <>
      <Properties />
      <header className="cq-side__head"><h2>{TITLE[step]}</h2></header>
      <div className="cq-side__body">
        {step === 'model' && <ModelOut />}
        {step === 'voxels' && <><GridOut /><SliceOut /></>}
        {step === 'transform' && (
          <>
            {/* the replay of a history sits first, where it is found at once: Evolve's turns, Subdivide's generations */}
            {mode === 'subdivide' ? <Playback unit="generation" /> : mode === 'nations' ? <Playback unit="turn" /> : null}
            <QuantumOut />
            <SliceOut />
            <GridOut />
            {mode === 'subdivide' ? <SubdivSections /> : mode === 'nations' ? <EvolveSections /> : mode ? <QuantumSections /> : null}
          </>
        )}
        {step === 'mesh' && <><PrintOut /><Exported /></>}
      </div>
    </>
  )
}

function PresentResults() {
  return (
    <>
      <header className="cq-side__head"><h2>Animate and Output</h2></header>
      <div className="cq-side__body cq-side__body--legacy"><OutputSections /></div>
    </>
  )
}

/** Visual's left column, where Sculpt has its steps: what goes on the view. */
export function ComposeSide() {
  return (
    <aside className="cq-flow cq-flow--compose" aria-label="Compose">
      <header className="cq-side__head"><h2>Compose</h2></header>
      <div className="cq-side__body cq-side__body--legacy"><ComposeSections /></div>
    </aside>
  )
}

export function Results({ present }: { present?: boolean }) {
  const [open, setOpen] = useState(true)
  if (!open) {
    return (
      <aside className="cq-side cq-side--closed">
        <IconButton size="sm" kind="ghost" align="left" label="Show the panel" onClick={() => setOpen(true)}><SidePanelOpen /></IconButton>
      </aside>
    )
  }
  return (
    <aside className={'cq-side' + (present ? ' cq-side--present' : '')} aria-label={present ? 'Animate and Output' : 'Results'}>
      <Button className="cq-side__fold" size="sm" kind="ghost" hasIconOnly iconDescription="Hide the panel" tooltipAlignment="end" renderIcon={SidePanelClose} onClick={() => setOpen(false)} />
      {present ? <PresentResults /> : <SculptResults />}
    </aside>
  )
}

/** The exported files, once there are some; the button itself is the step's own. */
function Exported() {
  const done = useStore((s) => !!s.exported)
  return done ? <ExportOut /> : null
}
