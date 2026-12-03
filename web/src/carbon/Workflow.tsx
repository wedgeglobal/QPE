// Sculpt · the workflow. Five steps down the left, always in view and in order: Model, Voxelise,
// Transform, Mesh, Export. One step is open at a time; a finished step folds to one line that says
// what it holds. Each open step ends in one primary button: run the step when it is missing or out of
// date, otherwise go on to the next. The view in the middle shows the step that is open.
import { useRef, useState, type ReactNode } from 'react'
import {
  Accordion, AccordionItem, ActionableNotification, Button, Checkbox, InlineLoading, InlineNotification, NumberInput, RadioTile, Select, SelectItem,
  Tag, TextInput, TileGroup, Toggle, Tooltip,
} from '@carbon/react'
import { ArrowRight, CheckmarkFilled, CircleDash, Download, Incomplete, Information, Locked, Play, Renew, Upload } from '@carbon/react/icons'
import { useStore, evolveCells, type Stage as StageName } from '../store'
import { hasHistory, type ExportFormat, type Field, type Fill, type Mode, type UpAxis, type Values, type VFilter } from '../api'
import { IN_BROWSER } from '../engine'
import { MODEL_EXT } from '../screens/modelExt'
import { ShapePicker } from '../screens/Shapes'
import { FINISHES, finishOf, setFinish, type Finish } from '../screens/finish'
import { AxisToggle } from '../qs/Segmented'
import { Choice, FieldLabel, Note, Param } from './controls'

export type StepId = 'model' | 'voxels' | 'transform' | 'mesh' | 'export'
export const stepOf = (s: StageName): StepId => (s === 'evolve' || s === 'scan' || s === 'quantum' ? 'transform' : s)
export type Method = 'blur' | 'evolve' | 'subdivide'
export const methodOf = (mode: Mode): Method => (mode === 'nations' ? 'evolve' : mode === 'subdivide' ? 'subdivide' : 'blur')
export const METHOD_NAME: Record<Method, string> = { blur: 'Blur', evolve: 'Evolve', subdivide: 'Subdivide' }
const fmtInt = (v: number) => v.toLocaleString()

interface Action { label: string; go: () => void; icon?: typeof Play; disabled?: boolean; kind?: 'primary' | 'tertiary' }

/** One step of the workflow: its header (state, number, title, summary) and, when open, its body and action. */
function Step({ no, title, tip, summary, state, open, busy, stale, lockedBy, onOpen, action, second, children }: {
  no: number; title: string; tip: string; summary?: string; state: 'done' | 'todo' | 'locked'; open: boolean; busy?: string | null; stale?: boolean
  lockedBy?: string; onOpen: () => void; action?: Action | null; second?: Action | null; children: ReactNode
}) {
  const icon = state === 'locked' ? <Locked size={16} /> : busy ? <InlineLoading className="cq-step__spin" /> : state === 'done' && !stale ? <CheckmarkFilled size={16} className="cq-step__ok" />
    : open ? <Incomplete size={16} className="cq-step__now" /> : <CircleDash size={16} />
  return (
    <section className={'cq-step' + (open ? ' cq-step--open' : '') + (state === 'locked' ? ' cq-step--locked' : '')} aria-current={open ? 'step' : undefined}>
      <button type="button" className="cq-step__head" data-tip={title} data-tip-desc={tip} data-tip-side="right" onClick={onOpen} disabled={state === 'locked'} aria-expanded={open}>
        <span className="cq-step__icon">{icon}</span>
        <span className="cq-step__title"><span className="cq-step__no">{no}</span>{title}</span>
        <span className="cq-step__sum">{state === 'locked' ? lockedBy : busy ?? (stale ? <Tag size="sm" type="warm-gray">Out of date</Tag> : !open ? summary : null)}</span>
      </button>
      {open && (
        <div className="cq-step__body">
          {children}
          {(action || second) && (
            <div className="cq-step__actions">
              {second && <Button size="md" kind="tertiary" renderIcon={second.icon} disabled={second.disabled} onClick={second.go}>{second.label}</Button>}
              {action && <Button size="md" kind={action.kind ?? 'primary'} renderIcon={action.icon ?? ArrowRight} disabled={action.disabled} onClick={action.go}>{action.label}</Button>}
            </div>
          )}
        </div>
      )}
    </section>
  )
}

export function Workflow() {
  const st = useStore()
  const { model, grid, proc, report, stale, q, job } = st
  // Export shows the mesh too, so which of the two steps is open is kept here
  const [exporting, setExporting] = useState(false)
  const at = stepOf(st.focus.stage)
  const open: StepId = at === 'mesh' && exporting && report ? 'export' : at
  const go = (s: StepId) => {
    setExporting(s === 'export')
    st.setFocus(s === 'transform' ? (hasHistory(q.mode) ? 'evolve' : 'quantum') : s === 'export' ? 'mesh' : s, `Opened ${s}`)
  }
  const method = methodOf(q.mode)
  const running = job?.status === 'running'
  const qBusy = running || !!st.busy.proc || !!st.busy.evolve
  // the result on screen belongs to the method that is picked
  const procFits = !!proc && methodOf(proc.mode) === method && (method !== 'blur' || proc.mode === q.mode)
  const atlas = q.mode === 'atlas'
  const dice = hasHistory(q.mode) && q.source === 'qrng'
  const needsKey = (atlas || dice) && !st.key?.set

  // ── the action of each step ──
  const voxAct: Action = !grid || stale.vox
    ? { label: grid ? 'Voxelise' : 'Voxelise', icon: Play, go: () => { st.voxelize() }, disabled: !!st.busy.vox }
    : { label: 'Next: Transform', go: () => go('transform') }

  let qAct: Action, qSecond: Action | null = null
  const submit = () => { st.process({ submit: true }) }
  if (needsKey) qAct = { label: 'Add API Key', icon: Play, go: () => useStore.setState({ keyOpen: true }) }
  else if (running) qAct = { label: 'Running on Atlas API…', icon: Play, go: () => {}, disabled: true }
  else if (atlas) {
    if (procFits && !stale.proc) { qAct = { label: 'Next: Mesh', go: () => go('mesh') }; qSecond = { label: 'Run Again', icon: Renew, go: submit } }
    else qAct = { label: 'Run on Atlas API', icon: Play, go: submit, disabled: qBusy }
  } else if (dice) {
    if (procFits && proc?.qrng && !stale.proc) { qAct = { label: 'Next: Mesh', go: () => go('mesh') }; qSecond = { label: 'Run Again', icon: Renew, go: submit } }
    else if (st.pool) { qAct = { label: 'Run', icon: Play, go: () => { st.process() }, disabled: qBusy }; qSecond = { label: 'Run Again', icon: Renew, go: submit } }
    else qAct = { label: 'Run on Atlas API', icon: Play, go: submit, disabled: qBusy }
  } else if (procFits && !stale.proc) qAct = { label: 'Next: Mesh', go: () => go('mesh') }
  else qAct = { label: 'Run', icon: Play, go: () => { st.process() }, disabled: qBusy || !grid }

  const meshAct: Action = !report || stale.mesh
    ? { label: report ? 'Build Mesh' : 'Build Mesh', icon: Play, go: () => { st.buildMesh() }, disabled: !!st.busy.mesh || !proc }
    : { label: 'Next: Export', go: () => go('export') }
  const exAct: Action = { label: st.busy.export ? 'Exporting…' : 'Export', icon: Download, go: () => { st.exportStl() }, disabled: !!st.busy.export || !report || stale.mesh || st.ex.formats.length === 0 }

  const qBusyText = running ? (job?.kind === 'qrng' ? 'Waiting for Atlas' : `Atlas · ${job?.tiles_done} of ${job?.tiles_total} tiles`) : qBusy ? 'Running' : null
  const qSummary = proc ? `${METHOD_NAME[methodOf(proc.mode)]}${proc.mode === 'atlas' ? ' · Atlas' : proc.mode === 'gaussian' ? ' · Gaussian' : ''} · ${proc.run}` : undefined

  return (
    <aside className="cq-flow" aria-label="Workflow">
      <div className="cq-flow__steps">
        <Step no={1} title="Model" tip="Choose the form to start from: a template or your own mesh file." open={open === 'model'} onOpen={() => go('model')} state={model ? 'done' : 'todo'} busy={st.busy.model ? 'Opening' : null}
          summary={model ? `${model.builtin ? 'Test cup' : model.file}` : undefined}
          action={model ? { label: 'Next: Voxelise', go: () => go('voxels') } : null}>
          <ModelStep />
        </Step>
        <Step no={2} title="Voxelise" tip="Turn the model into a grid of cells. More cells keep more detail and take longer." open={open === 'voxels'} onOpen={() => go('voxels')} state={!model ? 'locked' : grid ? 'done' : 'todo'} lockedBy="Choose a model first"
          busy={st.busy.vox ? 'Voxelising' : null} stale={stale.vox} summary={grid ? `${grid.n}³ · ${fmtInt(grid.solid)} cells` : undefined} action={voxAct}>
          <VoxStep />
        </Step>
        <Step no={3} title="Transform" tip="Reshape the grid with a quantum process: Blur, Evolve or Subdivide." open={open === 'transform'} onOpen={() => go('transform')} state={!grid ? 'locked' : proc ? 'done' : 'todo'} lockedBy="Voxelise first"
          busy={qBusyText} stale={stale.proc} summary={qSummary} action={qAct} second={qSecond}>
          <TransformStep needsKey={needsKey} />
        </Step>
        <Step no={4} title="Mesh" tip="Cut a printable surface from the result." open={open === 'mesh'} onOpen={() => go('mesh')} state={!proc ? 'locked' : report ? 'done' : 'todo'} lockedBy="Run a transform first"
          busy={st.busy.mesh ? 'Meshing' : null} stale={stale.mesh} summary={report ? `${fmtInt(report.faces)} faces · ${report.watertight ? 'watertight' : 'open'}` : undefined} action={meshAct}>
          <MeshStep />
        </Step>
        <Step no={5} title="Export" tip="Save the mesh: choose the file formats and what goes with them." open={open === 'export'} onOpen={() => go('export')} state={!report ? 'locked' : st.exported ? 'done' : 'todo'} lockedBy="Build the mesh first"
          busy={st.busy.export ? 'Exporting' : null} summary={st.exported ? `${(st.exported.files ?? [st.exported.file]).length} files saved` : undefined} action={exAct}>
          <ExportStep />
        </Step>
      </div>
      <footer className="cq-flow__foot">
        <Toggle id="cq-auto" size="sm" labelText="Process Automatically" hideLabel toggled={st.auto} onToggle={(v) => st.setAuto(v)} />
        <Tooltip align="top-left" label={st.auto ? 'Steps run again when a setting changes. Atlas always waits for its button.' : 'Each step waits for its button.'}>
          <button type="button" className="cq-info" aria-label="About processing automatically"><Information size={16} /></button>
        </Tooltip>
      </footer>
    </aside>
  )
}

// ── 1 model ──────────────────────────────────────────────────────────────────────────────────────
const UP: { value: UpAxis; label: string }[] = [
  { value: '+z', label: '+Z · 3D print' }, { value: '+y', label: '+Y · Blender, glTF' }, { value: '+x', label: '+X' },
  { value: '-z', label: '−Z · upside down' }, { value: '-y', label: '−Y' }, { value: '-x', label: '−X' },
]

function ModelStep() {
  const st = useStore()
  const file = useRef<HTMLInputElement>(null)
  const { model } = st
  return (
    <>
      <Note>Start with a template or open a mesh file.</Note>
      <div className="cq-field">
        <FieldLabel label="Templates" />
        <ShapePicker />
      </div>
      <input ref={file} type="file" hidden accept={MODEL_EXT.join(',')} onChange={(e) => {
        const f = e.target.files?.[0]
        if (f) st.upload(f)
        e.target.value = ''
      }} />
      <div className="cq-field cq-field--row">
        <Button size="md" kind="tertiary" renderIcon={Upload} onClick={() => file.current?.click()}>Open File…</Button>
        <span className="cq-note" data-tip="File types" data-tip-desc={`${MODEL_EXT.join(' ')}. A .zip is an asset pack from Fab or Quixel: the mesh with its texture maps.`}>STL, OBJ, FBX, GLB and more</span>
      </div>
      {st.recent.length > 0 && (
        <Select id="cq-recent" size="sm" labelText="Recent files" value={model && !model.builtin ? model.file : ''} onChange={(e) => { if (e.target.value) st.openRecent(e.target.value) }}>
          <SelectItem value="" text="Choose…" />
          {st.recent.map((r) => <SelectItem key={r.name} value={r.name} text={`${r.name} · ${r.mb} MB`} />)}
        </Select>
      )}
      {!model?.material && (
        <div className="cq-mat">
          <div className="cq-mat__head">
            <span className="cq-mat__title">Material <Tag size="sm" type="purple">Beta</Tag></span>
          </div>
          <p className="cq-note">Open a .zip with a model and its textures, and the colour follows the form through every step.</p>
        </div>
      )}
      {model?.material && (
        <div className="cq-mat">
          <div className="cq-mat__head">
            <span className="cq-mat__title">Material <Tag size="sm" type="purple">Beta</Tag></span>
          </div>
          <p className="cq-note">{model.material.ready
            ? 'The colour follows the form through every step. See it with Material shading in the view. Export can save it with the mesh.'
            : 'No base colour map with UVs in this file, so the form stays plain.'}</p>
          <div className="cq-mat__maps">
            {model.material.maps.map((m) => (
              <Tag key={m.kind} size="sm" type={m.used ? 'blue' : 'outline'} data-tip={m.label} data-tip-desc={m.used ? 'Used: baked into the cells and carried through the transform.' : 'Found in the pack. Not used yet.'}>{m.label}</Tag>
            ))}
          </div>
        </div>
      )}
      {model?.lying && <InlineNotification lowContrast hideCloseButton kind="warning" title="Model on its side?" subtitle={`It seems to lie along ${model.lying}. Change the up axis under Advanced.`} />}
      <Accordion size="sm" className="cq-adv">
        <AccordionItem title="Advanced">
          <Select id="cq-up" size="sm" labelText="Up axis" value={st.up} onChange={(e) => st.setUp(e.target.value as UpAxis)}>
            {UP.map((u) => <SelectItem key={u.value} value={u.value} text={u.label} />)}
          </Select>
        </AccordionItem>
      </Accordion>
    </>
  )
}

// ── 2 voxelise ───────────────────────────────────────────────────────────────────────────────────
function VoxStep() {
  const st = useStore()
  const { vox } = st
  return (
    <>
      <Note>More cells keep more detail and take longer.</Note>
      <Choice label="Resolution" value={String(vox.n)} options={[16, 32, 64, 128, 256].map((n) => ({ value: String(n), label: `${n}³` }))} onChange={(v) => st.setVox({ n: +v })} />
      <Accordion size="sm" className="cq-adv">
        <AccordionItem title="Advanced">
          <Choice<Fill> label="Inside" value={vox.fill} onChange={(v) => st.setVox({ fill: v })} help="How the inside is filled. Cap first for scans that are open underneath."
            options={[{ value: 'holes', label: 'Solid' }, { value: 'capped', label: 'Cap, then fill' }, { value: 'none', label: 'Shell' }]} />
          <Choice<Values> label="Cell values" value={vox.values} onChange={(v) => st.setVox({ values: v })}
            help="Coverage stores how much of each cell the model occupies, so 0.5 is the true surface. 0 or 1 comes out about half a cell fat."
            options={[{ value: 'coverage', label: 'Coverage' }, { value: 'binary', label: '0 or 1' }]} />
          <Param label="Padding" value={vox.pad} min={0} max={6} step={1} format={(v) => `${v} cells`} onChange={(v) => st.setVox({ pad: v })} help="Empty cells kept around the model, room for the form to grow into." />
        </AccordionItem>
      </Accordion>
    </>
  )
}

// ── 3 transform ──────────────────────────────────────────────────────────────────────────────────
const METHODS: { id: Method; t: string; d: string; beta?: boolean }[] = [
  { id: 'blur', t: 'Blur', d: 'A quantum circuit spreads every cell into its neighbours. The form softens, fuses and erodes.' },
  { id: 'evolve', t: 'Evolve', d: 'The form splits into nations, one qubit each. Turn by turn they grow, fortify, attack and split.' },
  { id: 'subdivide', t: 'Subdivide', beta: true, d: 'Faces split generation by generation. Each generation a measurement sets how regions fold and extrude.' },
]

const newName = () => `run-${Math.random().toString(36).slice(2, 6)}`

function TransformStep({ needsKey }: { needsKey: boolean }) {
  const st = useStore()
  const { q, grid } = st
  const method = methodOf(q.mode)
  const world = grid ? evolveCells(grid, q.spread) : 0
  const tooBig = method === 'evolve' && !!grid && world > grid.nations_max_cells
  const pick = (m: Method) => { if (m !== method) st.setQ({ mode: m === 'blur' ? 'emulator' : m === 'evolve' ? 'nations' : 'subdivide' }) }
  return (
    <>
      <TileGroup name="cq-method" legend="Method" valueSelected={method} onChange={(v) => pick(v as Method)} className="cq-methods">
        {METHODS.map((m) => (
          <RadioTile key={m.id} id={`cq-method-${m.id}`} value={m.id}>
            <span className="cq-method__t">{m.t}{m.beta && <Tag size="sm" type="purple">Beta</Tag>}</span>
            <span className="cq-method__d">{m.d}</span>
          </RadioTile>
        ))}
      </TileGroup>
      {tooBig && (
        <ActionableNotification inline lowContrast hideCloseButton kind="warning" title="Evolve is too heavy here"
          subtitle={`Its world is ${(world / 1e6).toFixed(1)} million cells. The limit is ${(grid!.nations_max_cells / 1e6).toFixed(0)} million.`}
          actionButtonLabel={`Use ${grid!.n / 2}³`} onActionButtonClick={() => st.setVox({ n: grid!.n / 2 })} />
      )}
      {method === 'blur' && <BlurSettings />}
      {method === 'evolve' && <EvolveSettings />}
      {method === 'subdivide' && <SubdivideSettings />}
      {needsKey && <InlineNotification lowContrast hideCloseButton kind="info" title="Add an API key to use Atlas" subtitle="The key stays on this computer." />}
    </>
  )
}

function RunName({ seeded }: { seeded?: boolean }) {
  const q = useStore((s) => s.q)
  const setQ = useStore((s) => s.setQ)
  return (
    <TextInput id="cq-run" size="sm" labelText="Run name" value={q.run} onChange={(e) => setQ({ run: e.target.value.replace(/[^\w-]/g, '_').slice(0, 40) })}
      helperText={seeded ? 'The name is the seed: the same name gives the same result.' : 'Results are filed under this name.'} />
  )
}

function BlurSettings() {
  const st = useStore()
  const { q, grid } = st
  const where = q.mode === 'atlas' ? 'atlas' : 'local'
  const gauss = q.mode === 'gaussian'
  return (
    <>
      <Choice label="Run on" value={where} onChange={(v) => st.setQ({ mode: v === 'atlas' ? 'atlas' : 'emulator' })}
        options={[{ value: 'local', label: 'Simulator' }, { value: 'atlas', label: 'Atlas API' }]}
        help="Simulator imitates the quantum circuit here, in the app. It is free, needs no key and updates as you drag. Atlas API sends the job to Moth’s quantum platform and brings back the real result. It needs an API key, uses credits and takes a little longer."
        note={where === 'atlas' ? 'Quantum Blur Core through the Atlas API. Large grids go as several jobs; results are cached and never paid for twice.' : 'A simulation of Quantum Blur Core. It updates as you drag.'} />
      {gauss ? (
        <Param label="Sigma" value={q.sigma} min={0.3} max={3} step={0.1} format={(v) => v.toFixed(1)} onChange={(v) => st.setQ({ sigma: v })} />
      ) : (
        <>
          <Param label="Strength" value={q.strength} min={0} max={1} step={0.01} format={(v) => v.toFixed(2)} onChange={(v) => st.setQ({ strength: v })} help="How far each qubit rotates. More strength blurs more." />
          <Param label="Reach" value={q.reach} min={0} max={1} step={0.01} format={(v) => v.toFixed(2)} onChange={(v) => st.setQ({ reach: v })} help="0 blurs locally. 1 mixes far cells as much as near ones." />
        </>
      )}
      <Accordion size="sm" className="cq-adv">
        <AccordionItem title="Advanced">
          {!gauss && (
            <>
              <Choice label="Gates" value={q.style} onChange={(v) => st.setQ({ style: v })} help="Which rotation each qubit gets: Rx, Ry, or both in either order."
                options={[{ value: 'x', label: 'Rx' }, { value: 'y', label: 'Ry' }, { value: 'xy', label: 'Rx Ry' }, { value: 'yx', label: 'Ry Rx' }]} />
              <div className="cq-field">
                <FieldLabel label="Blur along" />
                <AxisToggle value={q.axes.map((a) => 'xyz'[a] as 'x' | 'y' | 'z')} onChange={(v) => { if (v.length) st.setQ({ axes: v.map((a) => 'xyz'.indexOf(a)).sort() }) }} />
              </div>
              <NumberInput id="cq-shots" size="sm" label="Shots" helperText="Leave empty for the exact state." allowEmpty hideSteppers min={1} step={1000} value={q.shots ?? ''}
                onChange={(_e, { value }) => st.setQ({ shots: value ? Math.max(1, Number(value)) : null })} />
              {grid && grid.tiles.cube.jobs > 1 && (
                <Choice label="Tiling" value={q.tiling} onChange={(v) => st.setQ({ tiling: v })} help="How a large grid is cut into Atlas jobs."
                  options={[{ value: 'cube', label: 'Cubes' }, { value: 'layers', label: 'Layers' }]} />
              )}
            </>
          )}
          {q.mode !== 'atlas' && (
            <Toggle id="cq-gauss" size="sm" labelText="Plain Gaussian blur" labelA="Off" labelB="On" toggled={gauss} onToggle={(v) => st.setQ({ mode: v ? 'gaussian' : 'emulator' })} />
          )}
          <RunName />
        </AccordionItem>
      </Accordion>
    </>
  )
}

/** Where the random numbers of a history come from (Evolve and Subdivide). */
function Dice() {
  const q = useStore((s) => s.q)
  const setQ = useStore((s) => s.setQ)
  return (
    <>
      <Choice label="Random numbers from" value={q.source} onChange={(v) => setQ({ source: v })} options={[{ value: 'local', label: 'Simulator' }, { value: 'qrng', label: 'Atlas API' }]}
        help="Everything random in the run draws on these: how the form is split into regions, what each region is asked, what each measurement gives. Simulator makes them here with a seeded generator: free, no key, repeatable. Atlas API asks Moth’s quantum platform for measured random bytes. It needs an API key and uses credits."
        note={q.source === 'qrng' ? 'One Atlas job (5 credits) returns a pool of random bytes. After that, changing a setting reuses the same bytes.' : 'A seeded generator in the app. Nothing is sent to Atlas.'} />
      {q.source === 'qrng' && (
        <Choice label="Measured on" value={q.device} onChange={(v) => setQ({ device: v })} options={[{ value: 'emu', label: 'Atlas simulator' }, { value: 'qpu', label: 'Real chip' }]}
          help="The Atlas simulator returns pseudo-random bytes. A real chip is an IBM quantum processor; it takes about two minutes." />
      )}
    </>
  )
}

function Variation() {
  const q = useStore((s) => s.q)
  const setQ = useStore((s) => s.setQ)
  if (q.source === 'qrng') return null
  return (
    <div className="cq-field cq-field--row">
      <Button size="md" kind="tertiary" renderIcon={Renew} onClick={() => setQ({ run: newName() })}>New Variation</Button>
      <span className="cq-note">Another outcome from the same settings.</span>
    </div>
  )
}

function EvolveSettings() {
  const q = useStore((s) => s.q)
  const setQ = useStore((s) => s.setQ)
  return (
    <>
      <Param label="Nations" value={q.k} min={3} max={16} step={1} onChange={(v) => setQ({ k: v })} help="Regions the form is split into at the start, one qubit each." />
      <Param label="Turns" value={q.turns} min={5} max={300} step={5} onChange={(v) => setQ({ turns: v })} help="How long the history runs. A shorter run is the beginning of a longer one." />
      <Variation />
      <Dice />
      <Accordion size="sm" className="cq-adv">
        <AccordionItem title="Advanced">
          <Param label="Growth reach" value={q.spread} min={0} max={8} step={0.5} format={(v) => `${v.toFixed(1)} %`} onChange={(v) => setQ({ spread: v })}
            help="How far walls and growth may reach beyond the original surface, as a share of the grid. At 0 the form only loses cells." />
          <Choice label="Borders" value={q.grooves ? 'grooves' : 'flush'} onChange={(v) => setQ({ grooves: v === 'grooves' })} options={[{ value: 'flush', label: 'Flush' }, { value: 'grooves', label: 'Grooves' }]}
            help="Grooves cut a channel along every border of the last turn, so the nations still read on a one-colour print." />
          <RunName seeded={q.source !== 'qrng'} />
        </AccordionItem>
      </Accordion>
    </>
  )
}

function SubdivideSettings() {
  const q = useStore((s) => s.q)
  const setQ = useStore((s) => s.setQ)
  const f2 = (v: number) => v.toFixed(2)
  return (
    <>
      <Param label="Generations" value={q.generations} min={1} max={6} step={1} onChange={(v) => setQ({ generations: v })}
        help="How many times every face splits into four. Each generation is one measurement of all the regions." />
      <Param label="Extrusion" value={q.amount} min={0} max={1} step={0.01} format={f2} onChange={(v) => setQ({ amount: v })}
        help="How far new points are pushed along their normals. At 0 with interpolation 0 this is plain Catmull-Clark smoothing." />
      <Param label="Regions" value={q.subK} min={2} max={12} step={1} onChange={(v) => setQ({ subK: v })}
        help="Patches of the surface, one qubit each. Each generation a region is asked about its faces, its edges or its vertices, and the answer sets its weights." />
      <Variation />
      <Dice />
      <Accordion size="sm" className="cq-adv">
        <AccordionItem title="Advanced">
          <Param label="Cage" value={q.cells} min={2} max={16} step={1} format={(v) => `${v} blocks across`} onChange={(v) => setQ({ cells: v })}
            help="The coarse control mesh taken from the grid. Fewer blocks give bolder folds, more blocks follow the model closely." />
          <Param label="Interpolation" value={q.interp} min={0} max={1} step={0.01} format={f2} onChange={(v) => setQ({ interp: v })}
            help="How strongly a measurement bends the averaging of edge and vertex points: creases one way, bulges the other." />
          <Param label="Decay" value={q.decay} min={0.2} max={1} step={0.01} format={f2} onChange={(v) => setQ({ decay: v })}
            help="Each generation extrudes this much of the one before. Lower settles into fine detail, 1 keeps every generation as bold as the first." />
          <Param label="Entanglement" value={q.entangle} min={0} max={1} step={0.01} format={f2} onChange={(v) => setQ({ entangle: v })}
            help="How strongly neighbouring regions are entangled. Entangled neighbours answer together, and their unasked weights soften." />
          <Param label="Blend" value={q.blend} min={0} max={1} step={0.01} format={f2} onChange={(v) => setQ({ blend: v })}
            help="0 keeps a hard line between regions. Higher values mix each face's weights from the regions around it." />
          <RunName seeded={q.source !== 'qrng'} />
        </AccordionItem>
      </Accordion>
    </>
  )
}

// ── 4 mesh ───────────────────────────────────────────────────────────────────────────────────────
const SMOOTHERS: { value: VFilter; label: string }[] = [
  { value: 'none', label: 'None' }, { value: 'gaussian', label: 'Gaussian' }, { value: 'curvature', label: 'Laplacian' }, { value: 'median', label: 'Median' },
]
const FIELDS: { value: Field; label: string }[] = [
  { value: 'threshold', label: 'Toward the result' }, { value: 'difference', label: 'Amplify difference' }, { value: 'gradient', label: 'Along the gradient' },
]
const SURFACE_ERR = /surface vanished|outside the data range|No cells at or above/

function MeshStep() {
  const st = useStore()
  const { m, grid } = st
  const n = grid?.n ?? 32
  const push = m.method === 'advect'
  const failed = st.error && SURFACE_ERR.test(st.error) ? st.error : null
  const finish = finishOf(st)
  const skipped = st.report?.skipped ?? []
  return (
    <>
      <Note>Cut a printable surface from the result.</Note>
      <Choice<Finish> label="Finish" value={finish} onChange={setFinish} options={FINISHES.map((f) => ({ value: f.value, label: f.label }))} note={FINISHES.find((x) => x.value === finish)!.d} />
      {(!push || m.field === 'threshold') && (
        <Param label="Level" value={m.level} min={0.05} max={0.95} step={0.01} format={(v) => v.toFixed(2)} onChange={(v) => st.setM({ level: v })}
          help="Where the skin sits in the result's values. 0.5 matches the original solid; lower swells and fuses, higher thins and erodes." />
      )}
      <NumberInput id="cq-height" size="sm" label="Print height (mm)" min={5} max={1000} step={1} value={m.height} onChange={(_e, { value }) => st.setM({ height: Math.max(5, Math.min(1000, Number(value) || 90)) })} />
      {skipped.length > 0 && <InlineNotification lowContrast hideCloseButton kind="warning" title="Some smoothing was skipped" subtitle="The walls are too thin for it; it would erase them." />}
      {failed && (
        <ActionableNotification inline lowContrast hideCloseButton kind="error" title="No surface with these settings" subtitle={failed}
          actionButtonLabel="Back to safe settings" onActionButtonClick={() => st.setM({ level: 0.5, amount: Math.min(m.amount, 2), grow: 0, close: 0 })} />
      )}
      <Accordion size="sm" className="cq-adv">
        <AccordionItem title="Advanced">
          <Choice label="Surface from" value={m.method} onChange={(v) => st.setM({ method: v })} options={[{ value: 'threshold', label: 'Cutting the result' }, { value: 'advect', label: 'Pushing the model' }]}
            note={push ? 'Starts from the model’s own skin and moves it by the result, so the model’s detail survives.' : 'Keeps every cell at or above the level and wraps a skin round them.'} />
          {push && (
            <>
              <Param label="Push" value={m.amount} min={0} max={8} step={0.25} format={(v) => `${v} cells`} onChange={(v) => st.setM({ amount: v })} help="How far the result may move the skin. Too far and the form can vanish." />
              <Select id="cq-field" size="sm" labelText="Push toward" value={m.field} onChange={(e) => st.setM({ field: e.target.value as Field })}>
                {FIELDS.map((f) => <SelectItem key={f.value} value={f.value} text={f.label} />)}
              </Select>
            </>
          )}
          <Choice label="Detail" value={String(m.refine)} onChange={(v) => st.setM({ refine: +v })} options={[1, 2, 4, 8].filter((r) => n * r <= 256).map((r) => ({ value: String(r), label: `×${r}` }))}
            help="Builds the skin on a finer grid: rounder curves, and it takes longer." />
          <Select id="cq-vfilter" size="sm" labelText="Smooth the volume" value={m.vfilter === 'mean' ? 'gaussian' : m.vfilter} onChange={(e) => st.setM({ vfilter: e.target.value as VFilter })}>
            {SMOOTHERS.map((f) => <SelectItem key={f.value} value={f.value} text={f.label} />)}
          </Select>
          {m.vfilter !== 'none' && <Param label="Smoothing amount" value={m.vwidth} min={0.5} max={4} step={0.25} format={(v) => `${v} cells`} onChange={(v) => st.setM({ vwidth: v })} />}
          <Param label="Polish the mesh" value={m.smooth} min={0} max={30} step={1} format={(v) => (v ? `${v} passes` : 'off')} onChange={(v) => st.setM({ smooth: v })} help="Evens out facets on the finished triangles without shrinking the form." />
          <Param label="Thicken" value={m.grow} min={-4} max={4} step={0.25} format={(v) => `${v > 0 ? '+' : ''}${v} cells`} onChange={(v) => st.setM({ grow: v })} help="Positive thickens the whole form, negative thins it." />
          <Param label="Close gaps" value={m.close} min={0} max={4} step={0.5} format={(v) => (v ? `${v} cells` : 'off')} onChange={(v) => st.setM({ close: v })} help="Fills slots and holes narrower than this." />
          <Choice label="Keep" value={m.keep} onChange={(v) => st.setM({ keep: v })} options={[{ value: 'largest', label: 'Largest piece' }, { value: 'all', label: 'All large pieces' }]} />
        </AccordionItem>
      </Accordion>
    </>
  )
}

// ── 5 export ─────────────────────────────────────────────────────────────────────────────────────
const FORMATS: { id: ExportFormat; t: string; d: string; colour: boolean }[] = [
  { id: 'stl', t: 'STL', d: 'For 3D printing. Geometry only.', colour: false },
  { id: 'obj', t: 'OBJ', d: 'Opens almost everywhere.', colour: true },
  { id: 'glb', t: 'GLB', d: 'For the web, Blender and game engines.', colour: true },
  { id: 'ply', t: 'PLY', d: 'For scanning and research tools.', colour: true },
]

function ExportStep() {
  const st = useStore()
  const { ex, exported, model, report } = st
  const material = !!model?.material?.ready
  const toggle = (id: ExportFormat, on: boolean) => st.setEx({ formats: FORMATS.map((f) => f.id).filter((f: ExportFormat) => (f === id ? on : ex.formats.includes(f))) })
  const colourGoes = material && ex.material && ex.formats.some((f) => f !== 'stl')
  return (
    <>
      <Note>{report ? `${fmtInt(report.faces)} faces at ${report.extents.map((v) => Math.round(v)).join(' × ')} mm.` : 'Build the mesh first.'}</Note>
      <div className="cq-field">
        <FieldLabel label="Formats" />
        {FORMATS.map((f) => (
          <Checkbox key={f.id} id={`cq-ex-${f.id}`} labelText={f.t} helperText={f.d} checked={ex.formats.includes(f.id)} disabled={IN_BROWSER && f.id !== 'stl'} onChange={(_e, { checked }) => toggle(f.id, checked)} />
        ))}
        {IN_BROWSER && <span className="cq-note">On the website only STL is saved. The other formats come with the app on your computer.</span>}
      </div>
      <div className="cq-field">
        <FieldLabel label="Include" />
        <Checkbox id="cq-ex-mat" labelText={<>Material colour <Tag size="sm" type="purple">Beta</Tag></>} disabled={!material || IN_BROWSER}
          helperText={!material ? 'Needs an asset pack with a base colour map.' : colourGoes ? 'Saved as vertex colours in OBJ, GLB and PLY.' : 'Pick OBJ, GLB or PLY to carry the colour.'}
          checked={material && ex.material} onChange={(_e, { checked }) => st.setEx({ material: checked })} />
        <Checkbox id="cq-ex-json" labelText="Settings file" helperText="A .json with every setting of this run, to reproduce it." checked={ex.sidecar} disabled={IN_BROWSER} onChange={(_e, { checked }) => st.setEx({ sidecar: checked })} />
      </div>
      {ex.formats.length === 0 && <InlineNotification lowContrast hideCloseButton kind="warning" title="Pick a format" subtitle="Nothing is chosen to save." />}
      {exported && <InlineNotification lowContrast hideCloseButton kind="success" title={`Saved to ${exported.folder}`} subtitle={(exported.files ?? [exported.file]).join(', ')} />}
    </>
  )
}
