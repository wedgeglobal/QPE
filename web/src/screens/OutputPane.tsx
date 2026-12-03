// OUTPUT: what each step produced. Read-only readouts and charts, plus the export.
import { hasHistory } from '../api'
import { useCallback, useContext, useEffect, useEffectEvent, useMemo, useState, type ReactNode } from 'react'
import { useStore, mm } from '../store'
import { api, type QrngSummary } from '../api'
import { Segmented } from '../qs/Segmented'
import { Slider } from '../qs/Slider'
import { QReadout } from '../qs/QReadout'
import { QPill } from '../qs/QPill'
import { Icon } from '../qs/Icon'
import { EvolveSections } from './EvolvePanel'
import { QuantumSections } from './QuantumPanel'
import { IconButton } from '../qs/Icon'
import { LevelHistogram } from '../qs/LevelHistogram'
import { histogram, solidPerLayer, type Axis } from '../qs/grid'
import { SectionMap } from './SectionMap'
import { fmt } from './fmt'
import { SLICE_COLORS, SLICE_OF, useSection, type SliceColor, type SliceOf } from '../qs/sectionColor'
import { Note, Panel, Row } from '../ui/Panel'
import { usePresent } from '../present'
import { PresentStyle } from './presentStyle'
import { ComposeSections, OutputSections } from './PresentPanel'
import { RunBar } from './RunBar'
import { Count } from '../hud/Num'


/** A block: a folding panel in Lab; plain (title and content) when drawn as a HUD card. */
function Blk({ id, label, note, tools, children }: { id: string; label: string; note?: ReactNode; tools?: ReactNode; children: ReactNode }) {
  const card = useContext(PresentStyle)
  if (!card) return <Panel id={id} title={label} aside={note} tools={tools}>{children}</Panel>
  return (
    <div className="blk" data-mark={id}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', minHeight: 22 }}>
        <span className="blk__title">{label}</span>
        <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {note != null && <span className="qs-mono" style={{ color: 'var(--qs-ink3)' }}>{note}</span>}
          {tools}
        </span>
      </div>
      {children}
    </div>
  )
}

/** A large number with its label, infographic style. */
function Hero({ k, v, unit, note, wide }: { k: string; v: ReactNode; unit?: string; note?: ReactNode; wide?: boolean }) {
  return (
    <div className={'hero' + (wide ? ' hero--wide' : '')}>
      <span className="hero__k">{k}</span>
      <span className="hero__v"><Count>{v}</Count>{unit && <small>{unit}</small>}</span>
      {note != null && <span className="hero__n">{note}</span>}
    </div>
  )
}

interface Fig { k: string; v: ReactNode; unit?: string; note?: ReactNode; wide?: boolean }
function Figures({ items }: { items: Fig[] }) {
  const present = useContext(PresentStyle)
  if (present) return <div className="heroes">{items.map((f) => <Hero key={f.k} {...f} />)}</div>
  return (
    <div className="figs">
      {items.map((f) => (
        <div key={f.k} className="figs__row">
          <span className="figs__k">{f.k}</span>
          <span className="figs__v">{f.v}{f.unit && <small> {f.unit}</small>}</span>
          {f.note != null && <span className="figs__n">{f.note}</span>}
        </div>
      ))}
    </div>
  )
}

const Empty = ({ children }: { children: ReactNode }) => <p className="qs-help ux-note">{children}</p>

/** The groups of Properties: one per step, so the rail matches the Parameters rail, then what goes on
 *  the view (Compose) and what leaves the app (Output). */
const GROUPS: { id: GroupId; icon: string; t: string }[] = [
  { id: 'model', icon: 'model', t: 'Model' },
  { id: 'voxels', icon: 'grid', t: 'Grid' },
  { id: 'quantum', icon: 'quantum', t: 'Quantum' },
  { id: 'mesh', icon: 'print', t: 'Mesh' },
  { id: 'compose', icon: 'layers', t: 'Compose' },
  { id: 'output', icon: 'export', t: 'Animate and Output' },
]
type GroupId = 'model' | 'voxels' | 'quantum' | 'mesh' | 'compose' | 'output'
const KEY = 'qs-props'
const savedGroup = (): GroupId => {
  try { const v = localStorage.getItem(KEY); return GROUPS.some((x) => x.id === v) ? (v as GroupId) : 'model' } catch { return 'model' }
}

/** Lab · properties, one group at a time: what a step produced, or the composition and the output.
 *  It has its own rail and keeps what you pick on it, whatever step Parameters has open. */
export function OutputPane() {
  const evolve = useStore((s) => s.q.mode === 'nations')
  // nothing computed yet for this mode: the run sits on top of the quantum group
  const ran = useStore((s) => (s.q.mode === 'nations' ? !!s.evolve.history : !!s.proc && s.proc.mode !== 'nations'))
  const [g, setG] = useState<GroupId>(savedGroup)
  const pick = (x: GroupId) => { setG(x); try { localStorage.setItem(KEY, x) } catch { /* per-viewer */ } }
  return (
    <div className="lab-in lab-in--right">
      <div className="lab-in__page">
        <header className="lab-in__head">
          <span className="lab-in__no">{String(GROUPS.findIndex((x) => x.id === g) + 1).padStart(2, '0')}</span>
          <span className="lab-in__t">{g === 'quantum' && evolve ? 'Evolve' : GROUPS.find((x) => x.id === g)!.t}</span>
        </header>
        <div className="lab-props" key={g}>
          {g === 'model' && <ModelOut />}
          {g === 'voxels' && <><GridOut /><SliceOut /></>}
          {g === 'quantum' && <>{!ran && <RunBar inline />}<QuantumOut />{evolve ? <EvolveSections /> : <QuantumSections />}</>}
          {g === 'mesh' && <><PrintOut /><ExportOut /></>}
          {g === 'compose' && <ComposeSections />}
          {g === 'output' && <OutputSections />}
          <div style={{ height: 24 }} />
        </div>
      </div>
      <nav className="lab-rail lab-rail--right" aria-label="Properties by stage">
        {GROUPS.map((x, k) => (
          <button key={x.id} className={'lab-rail__b' + (g === x.id ? ' lab-rail__b--on' : '') + (x.id === 'compose' ? ' lab-rail__b--sep' : '')} onClick={() => pick(x.id)}
            aria-current={g === x.id ? 'page' : undefined} data-tip={`${String(k + 1).padStart(2, '0')} ${x.id === 'quantum' && evolve ? 'Evolve' : x.t}`} data-tip-side="left">
            <Icon name={x.id === 'quantum' && evolve ? 'entangle' : x.icon} size={16} />
          </button>
        ))}
      </nav>
    </div>
  )
}

/** A show/hide toggle for something this panel draws in the workspace. */
function Shows({ on, what, set }: { on: boolean; what: string; set: (v: boolean) => void }) {
  return <IconButton size={22} name={on ? 'eye' : 'eyeOff'} title={`${on ? 'Hide' : 'Show'} ${what} in the view`} on={on} onClick={() => set(!on)} />
}

export function ModelOut() {
  const model = useStore((s) => s.model)
  const dims = useStore((s) => s.hud.dims)
  const setHud = useStore((s) => s.setHud)
  if (!model) return <Blk id="out-model" label="Model"><Empty>No model yet.</Empty></Blk>
  const max = Math.max(...model.extents)
  return (
    <Blk id="out-model" label="Extents" note="mm" tools={<Shows on={dims} what="size marks" set={(v) => setHud({ dims: v })} />}>
      <div className="qs-mono" style={{ display: 'grid', gridTemplateColumns: '14px 1fr 56px', rowGap: 8, alignItems: 'center' }}>
        {model.extents.map((v, i) => (
          <span key={i} style={{ display: 'contents' }}>
            <span style={{ color: 'var(--qs-ink2)' }}>{'XYZ'[i]}</span>
            <span style={{ height: 6, background: 'var(--qs-line)', position: 'relative' }}>
              <span style={{ position: 'absolute', inset: 0, width: `${(v / max) * 100}%`, background: 'var(--qs-ink)' }} />
            </span>
            <span style={{ textAlign: 'right' }}>{mm(v)}</span>
          </span>
        ))}
      </div>
    </Blk>
  )
}

export function GridOut() {
  const grid = useStore((s) => s.grid)
  const g = useStore((s) => s.gridData)
  const sliceIdx = useStore((s) => s.slice)
  const setSlice = useStore((s) => s.setSlice)
  const counts = useMemo(() => (g ? solidPerLayer(g, 'z') : []), [g])
  if (!grid) return <Blk id="out-grid" label="Grid"><Empty>Voxelise to see the grid.</Empty></Blk>
  const peak = Math.max(1, ...counts)
  return (
    <Blk id="out-grid" label="Grid" note={`${grid.n}³`}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div className="qs-field-head"><span>Solid cells per layer</span><output>max {fmt.int(peak)}</output></div>
        <svg width="100%" height="40" viewBox={`0 0 ${counts.length} 40`} preserveAspectRatio="none">
          {counts.map((c, i) => (
            <g key={i} className="spark-bar" onClick={() => setSlice({ axis: 'z', index: i })} data-tip={`z ${i} · ${c} solid cells`} data-tip-side="top">
              <rect x={i} width={1} y={0} height={40} fill="transparent" />
              <rect x={i + 0.15} width={0.7} y={40 - (c / peak) * 39} height={(c / peak) * 39}
                fill={sliceIdx.axis === 'z' && i === sliceIdx.index ? 'var(--qs-ink)' : 'var(--qs-ink3)'} />
            </g>
          ))}
        </svg>
        <p className="qs-help">Click a bar to cut there.</p>
      </div>
    </Blk>
  )
}

export function SliceOut() {
  const st = useStore()
  const { slice, gridData, procData, view } = st
  // what the section cuts (voxels, result, mesh) is one setting for this map, the slice card and the plane
  const sec = useSection()
  const g = sec.grid
  const n = g?.n ?? 32
  const [w, setW] = useState(260)
  // the card can be folded, and then there is no box to measure: watch it only while it is on the page
  const box = useCallback((el: HTMLDivElement | null) => {
    if (!el) return
    const ro = new ResizeObserver(() => setW(el.clientWidth))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  // only a new grid size re-centres the slice; the index itself is read, not watched
  const fitSlice = useEffectEvent(() => { if (slice.index > n - 1) st.setSlice({ index: Math.floor(n / 2) }) })
  useEffect(() => { fitSlice() }, [n])
  // a new grid whose form does not reach the layer on show (a low form, cut at the middle of the grid):
  // move the cut to the middle of the form, so the section is not empty
  const formBox = st.grid?.box
  const intoForm = useEffectEvent(() => {
    const r = formBox?.[{ x: 0, y: 1, z: 2 }[slice.axis]]
    if (r && (slice.index < r[0] || slice.index >= r[1])) st.setSlice({ index: Math.floor((r[0] + r[1] - 1) / 2) })
  })
  useEffect(() => { intoForm() }, [st.grid?.grid_id, slice.axis])
  const nationsOn = hasHistory(st.proc?.mode)
  const scanning = view === 'scan'
  const canScan = !!procData && !!gridData
  const live = st.job?.status === 'running'
  // the plane and its sweep are one setting with Compose (the Cutting plane piece) and Animate and
  // output (Motion · Cutting plane): the same switch, clock, speed, step and range
  const p = usePresent()
  // the eye shows the slicer on the slice's own axis
  const myId = ({ z: 'v1', x: 'v2', y: 'v3' } as const)[slice.axis]
  const shown = (p.compose.plane ?? 'off').split(',').includes(myId)
  const r = p.stageReel
  const sweeping = p.playing && r.plane !== 'off'
  const show = (v: boolean) => (v ? p.place('plane', myId) : p.removePiece(`plane:${myId}`))
  const sweep = () => {
    if (sweeping) { p.setPlaying(false); return }
    if (!shown) p.place('plane', myId)   // starts the sweep and the clock
    else { if (r.plane === 'off') p.setStageReel({ plane: 'loop' }); p.setPlaying(true) }
  }
  return (
    <Blk id="out-slice" label="Slice" note={`${slice.axis} ${slice.index} / ${n - 1}`}
      tools={<Shows on={shown} what="the cutting plane" set={show} />}>
      <div ref={box} style={{ width: '100%' }}>
        {g ? <SectionMap size={w} grid={g} input={sec.input} axis={slice.axis} index={slice.index} level={sec.level} scheme={sec.scheme} owner={sec.owner} kind={sec.kind}
          onIndex={(i) => { st.setSlice({ index: i }); if (!shown) show(true) }} />
          : <Empty>Voxelise to see slices.</Empty>}
      </div>
      <div className="out-pair">
        <Segmented<Axis> size="s" options={(['x', 'y', 'z'] as Axis[]).map((a) => ({ value: a, label: a.toUpperCase(), disabled: scanning && a !== 'z' }))} value={slice.axis} onChange={(a) => st.setSlice({ axis: a })} />
      </div>
      <Row label="Cuts">
        <Segmented<SliceOf> size="s" options={SLICE_OF.map((c) => ({ ...c, disabled: (c.value === 'result' || c.value === 'mesh') && !procData }))} value={st.sliceOf} onChange={st.setSliceOf} aria-label="What the section cuts" />
      </Row>
      <Row label="Colour">
        <Segmented<SliceColor> size="s" options={SLICE_COLORS.map((c) => ({ ...c, disabled: c.value === 'nations' && !nationsOn }))} value={st.sliceColor} onChange={st.setSliceColor} aria-label="Section colour" />
      </Row>
      <Slider label="Layer" value={slice.index} min={0} max={n - 1} step={1} ticks={8} disabled={scanning && live}
        onChange={(v) => { if (sweeping) p.setPlaying(false); st.setSlice({ index: v }); if (!shown) show(true) }}
        format={(v) => `${v} · ${(v * (st.grid?.voxel_size ?? 0)).toFixed(1)} mm`} />
      <Panel id="out-slice-sweep" title="Sweep" sub aside={sweeping ? `${r.planeSec} s a pass` : 'paused'}>
        <div className="row" style={{ gap: 4 }}>
          <IconButton name={sweeping ? 'pause' : 'play'} disabled={!g}
            title={sweeping ? 'Pause Sweep' : 'Play Sweep'} desc="The same sweep as Animate and output · Motion · Cutting plane." on={sweeping} onClick={sweep} />
          <IconButton name="scan" title={scanning ? 'Leave the scan view' : 'Scan view: result below the plane, original above'} on={scanning} disabled={!canScan}
            onClick={() => (scanning ? st.setFocus(hasHistory(st.proc?.mode) ? 'evolve' : 'quantum', 'Left the scan') : st.setFocus('scan', 'Scan view'))} />
        </div>
        <Segmented<typeof r.planeMode> size="s" value={r.planeMode} onChange={(v) => p.setStageReel({ planeMode: v })} aria-label="Sweep direction"
          options={[{ value: 'bounce', label: 'Up and down' }, { value: 'up', label: 'Up' }, { value: 'down', label: 'Down' }]} />
        <Slider label="One pass" value={r.planeSec} min={2} max={30} step={1} ticks={7} format={(v) => `${v} s`} onChange={(v) => p.setStageReel({ planeSec: v })} />
        <Slider label="Step" value={r.planeStep} min={1} max={8} step={1} ticks={8} format={(v) => (v === 1 ? 'every layer' : `${v} layers`)} onChange={(v) => p.setStageReel({ planeStep: v })} />
        {live && st.job?.frontier != null && <Note>Following the Atlas run.</Note>}
      </Panel>
    </Blk>
  )
}

/** Where an Evolve history's random bytes came from, in the engine's own terms (see app/qrng.py). */
function diceNote(d: QrngSummary) {
  return [
    d.device === 'qpu' ? `IBM processor${d.qpu_seconds != null ? ` · ${d.qpu_seconds} s` : ''}` : 'pseudo-random',
    d.grade,
    d.stretched ? `${fmt.int(d.bytes)} bytes, used up in turn ${d.dry_turn}` : `${fmt.int(d.used)} of ${fmt.int(d.bytes)} bytes used`,
    d.bell ? `Bell S ${d.bell.s.toFixed(2)}` : null,
    d.reused ? 'same bytes again' : null,
  ].filter(Boolean).join(' · ')
}

export function QuantumOut() {
  const proc = useStore((s) => s.proc)
  const procData = useStore((s) => s.procData)
  const level = useStore((s) => s.m.level)
  const setM = useStore((s) => s.setM)
  const legend = useStore((s) => s.hud.legend)
  const setHud = useStore((s) => s.setHud)
  const bins = useMemo(() => (procData ? histogram(procData, 48) : new Array(48).fill(0)), [procData])
  if (!proc) return <Blk id="out-quantum" label="Blur result"><Empty>Run Modify to see the result.</Empty></Blk>
  const src = proc.mode === 'atlas' ? (proc.cached ? 'Atlas · cache' : 'Atlas') : proc.mode === 'emulator' ? 'emulation' : 'gaussian'
  const nat = proc.mode === 'nations' ? proc.nations : undefined
  const sub = proc.mode === 'subdivide' ? proc.subdiv : undefined
  if (sub) return (
    <Blk id="out-quantum" label="Subdivide result" note={proc.run}>
      <Figures items={[
        { k: 'Regions', v: `${sub.k}`, note: `one qubit each · measured ${sub.generations} times` },
        { k: 'Faces', v: fmt.int(sub.faces), note: `from a cage of ${fmt.int(sub.cage_faces)} after ${sub.generations} generations` },
        { k: 'Solid cells', v: fmt.int(sub.end), note: `${fmt.int(sub.start)} at the start · +${fmt.int(sub.grown)} grown · −${fmt.int(sub.carved)} carved` },
        ...(proc.qrng ? [{ k: 'Random numbers', v: proc.qrng.device === 'qpu' ? proc.qrng.backend ?? 'real chip' : 'simulator', note: diceNote(proc.qrng) }] : []),
      ]} />
    </Blk>
  )
  if (nat) return (
    <Blk id="out-quantum" label="Evolve result" note={proc.run}>
      <Figures items={[
        { k: 'Nations', v: `${nat.alive}`, note: `alive of ${nat.total} after ${nat.turns} turns` },
        { k: 'Wars', v: nat.wars, note: `${nat.annexed} annexed · ${nat.died} fell` },
        { k: 'Splits', v: nat.split, note: `${nat.exiled} left the continent` },
        { k: 'Solid cells', v: fmt.int(nat.end), note: `${fmt.int(nat.start)} at the start · +${fmt.int(nat.grown)} grown · −${fmt.int(nat.carved)} carved` },
        ...(proc.qrng ? [{ k: 'Random numbers', v: proc.qrng.device === 'qpu' ? proc.qrng.backend ?? 'real chip' : 'simulator', note: diceNote(proc.qrng) }] : []),
      ]} />
    </Blk>
  )
  return (
    <Blk id="out-quantum" label="Blur result" note={proc.run} tools={<Shows on={legend} what="value scale" set={(v) => setHud({ legend: v })} />}>
      <Figures items={[
        { k: 'Peak value', v: proc.max.toFixed(2), note: `range ${proc.min.toFixed(2)} – ${proc.max.toFixed(2)}` },
        { k: 'Computed', v: proc.seconds != null ? (proc.seconds < 1 ? Math.round(proc.seconds * 1000) : proc.seconds) : '—', unit: proc.seconds != null && proc.seconds < 1 ? 'ms' : 's',
          note: `${src}${proc.tiles ? ` · ${proc.tiles.jobs} tile${proc.tiles.jobs === 1 ? '' : 's'}` : ''}` },
      ]} />
      <div style={{ paddingTop: 4 }}>
        <LevelHistogram bins={bins} level={level} onLevel={(v) => setM({ level: v })} height={64} />
      </div>
    </Blk>
  )
}

export function PrintOut() {
  const r = useStore((s) => s.report)
  if (!r) return <Blk id="out-print" label="Print check"><Empty>Build the mesh to see the print check.</Empty></Blk>
  return (
    <Blk id="out-print" label="Print check" note={r.method === 'advect' ? 'push' : 'threshold'}>
      <Figures items={[
        { k: 'Volume', v: r.volume_cm3 ?? '—', unit: r.volume_cm3 != null ? 'cm³' : undefined, note: r.extents.map((v) => v.toFixed(0)).join(' × ') + ' mm' },
        { k: 'Parts', v: r.parts, note: r.total_parts > r.parts ? `kept ${r.parts} of ${r.total_parts}` : 'single piece' },
      ]} />
      <QReadout w="100%" leader rows={[
        { k: 'Watertight', v: r.watertight ? 'yes' : 'no', flag: r.watertight ? '✓' : '!' },
        { k: 'Faces', v: fmt.int(r.faces) },
        { k: 'Cell', v: r.refine > 1 ? `${r.fine_voxel_mm} mm fine` : `${r.voxel_mm} mm` },
      ]} />
      {!r.watertight && <p className="qs-help qs-help--warn">! Not watertight. Try closing gaps or a lower level.</p>}
    </Blk>
  )
}

export function ExportOut() {
  const st = useStore()
  return (
    <Blk id="out-export" label="Export" note="output/">
      <div className="row">
        <QPill kind={st.report ? 'commit' : 'disabled'} size="s" label="Export" loading={st.busy.export} onClick={st.exportStl} />
      </div>
      {st.exported ? (
        <div className="qs-mono" style={{ display: 'flex', flexDirection: 'column', gap: 6, lineHeight: 1.3 }}>
          {(st.exported.files ?? [st.exported.file]).map((f) => (
            <a key={f} href={api.downloadUrl(f)} style={{ color: 'inherit' }} data-tip="Download">{f}{f === st.exported!.painted ? ' · with colour (Beta)' : f.endsWith('.json') ? ' · every setting' : ''}</a>
          ))}
        </div>
      ) : <Empty>Choose the formats under Export, on the left.</Empty>}
    </Blk>
  )
}
