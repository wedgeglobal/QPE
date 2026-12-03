// Sheet marks: the run as a plain data readout (a column of labelled figures), the shot pill and the
// shot frame. All figures come from the session: model, grid, method, Evolve history and mesh report.
import type { ReactNode } from 'react'
import { useStore } from '../store'
import { base, qubitsPerAxis } from './metaFmt'
import { Quantum, Scene } from './meta'
import type { HudCtx } from './types'
import './sheet.css'

const fmt = (n: number) => n.toLocaleString('en-US')
const METHOD: Record<string, string> = { gaussian: 'Gaussian blur', emulator: 'Quantum blur · this computer', atlas: 'Quantum blur · Atlas', nations: 'Evolve', subdivide: 'Subdivide' }
const AX = ['X', 'Y', 'Z']

type Row = [string, ReactNode]

function Section({ title, rows }: { title: string; rows: Row[] }) {
  return (
    <section className="qs-sheet__sec">
      <h4 className="qs-sheet__h">{title}</h4>
      {rows.map(([k, v]) => (
        <div key={k} className="qs-sheet__row">
          <span className="qs-sheet__k">{k}</span>
          <span className="qs-sheet__v">{v}</span>
        </div>
      ))}
    </section>
  )
}

/** A ten-cell bar and its percentage. */
function Bar({ share }: { share: number }) {
  const on = Math.round(Math.max(0, Math.min(1, share)) * 10)
  return (
    <span className="qs-sheet__bar">
      <span className="qs-sheet__cells" aria-hidden>{Array.from({ length: 10 }, (_, i) => <i key={i} className={i < on ? 'is-on' : ''} />)}</span>
      {Math.round(share * 100)}%
    </span>
  )
}

/** Where the run stands: the turn or generation of a history, else the pipeline step. */
function useShot(ctx: HudCtx): { unit: string; at: number; of: number } {
  const ev = useStore((s) => s.evolve)
  const mode = ctx.proc?.mode
  if ((mode === 'nations' || mode === 'subdivide') && ev.history) return { unit: mode === 'subdivide' ? 'Generation' : 'Turn', at: ev.turn, of: ev.turns }
  return { unit: 'Step', at: ctx.steps.done.filter(Boolean).length, of: 4 }
}

/** The whole run as a column of figures. */
export function DataSheet({ ctx }: { ctx: HudCtx }) {
  const ev = useStore((s) => s.evolve)
  const shot = useShot(ctx)
  const mode = ctx.proc?.mode ?? ctx.q.mode
  const file = ctx.model ? base(ctx.model.file || ctx.model.name) : 'No model'
  const g = ctx.grid, r = ctx.report
  const n = g?.n ?? ctx.n
  const done = ctx.steps.done.filter(Boolean).length
  const history = mode === 'nations' || mode === 'subdivide' ? ev.history : null
  const turn = history?.turns[Math.min(ev.turn, history.turns.length - 1)]
  const alive = turn ? turn.size.filter((v) => v > 0).length : 0
  const qa = qubitsPerAxis(n)
  const transform: Row[] = history
    ? [
        [mode === 'subdivide' ? 'Regions' : 'Nations', `${history.k} founded · ${history.total} in all`],
        [shot.unit, `${shot.at} of ${shot.of}`],
        ['Alive', `${alive} of ${history.total}`],
        ['History', <Bar share={shot.of ? shot.at / shot.of : 0} />],
      ]
    : [
        ['Qubits', `${qa} per axis · ${qa * Math.max(1, ctx.q.axes.length)}`],
        ['Strength', ctx.q.strength.toFixed(2)],
        ['Reach', ctx.q.reach.toFixed(2)],
        ['Axes', ctx.q.axes.length ? ctx.q.axes.map((a) => AX[a] ?? a).join('  ') : 'None'],
        ['Shots', ctx.q.shots != null ? fmt(ctx.q.shots) : 'Exact'],
      ]
  return (
    <div className="qs-sheet">
      <div className="qs-sheet__title">Quantum Designer</div>
      <Section title="Session" rows={[['Model', file], ['Run', ctx.proc?.run ?? ctx.q.run], ['Method', METHOD[mode] ?? mode]]} />
      <Section title="Progress" rows={[['Steps done', `${done} of 4`], ['Showing', ctx.steps.labels[ctx.steps.live]?.[0] ?? ctx.view], ['Pipeline', <Bar share={done / 4} />]]} />
      <Section title="Form" rows={[
        ['Grid', `${n} × ${n} × ${n}`],
        ['Solid cells', g ? `${fmt(g.solid)} of ${fmt(g.total)}` : 'Not voxelised'],
        ['Cell size', g ? `${(g.voxel_size).toFixed(2)} mm` : '—'],
        ['Camera', `${Math.round(ctx.cam.az)}°  ${Math.round(ctx.cam.el)}°  ${ctx.cam.dist.toFixed(2)}`],
      ]} />
      <Section title={history ? (mode === 'subdivide' ? 'Subdivide' : 'Evolve') : 'Quantum'} rows={transform} />
      <Section title="Mesh" rows={r ? [
        ['Level', r.level.toFixed(2)],
        ['Faces', fmt(r.faces)],
        ['Parts', `${r.parts} of ${r.total_parts}`],
        ['Size', `${r.extents.map((v) => Math.round(v)).join(' × ')} mm`],
        ['Surface', r.watertight ? 'Watertight' : 'Open'],
      ] : [['Level', ctx.level.toFixed(2)], ['Faces', 'Not meshed yet']]} />
    </div>
  )
}

/** The shot pill: where the run stands, as one framed line. */
export function ShotPill({ ctx }: { ctx: HudCtx }) {
  const s = useShot(ctx)
  return <div className="qs-shot">{s.unit} {s.at} / {s.of}</div>
}

/** A square frame round the object for a single shot, carrying its own pill and figures on its edges. */
export function ShotFrame({ ctx }: { ctx: HudCtx }) {
  const s = useShot(ctx)
  const r = ctx.rect
  const cx = r ? (r.l + r.r) / 2 : ctx.w / 2, cy = r ? (r.t + r.b) / 2 : ctx.h / 2
  const short = Math.min(ctx.w, ctx.h)
  const side = Math.min(Math.max(r ? Math.max(r.r - r.l, r.b - r.t) * 1.12 : 0, short * 0.58), short - 300)
  const left = cx - side / 2, top = cy - side / 2
  return (
    <div className="qs-shot-wrap" style={{ left, top, width: side, height: side }}>
      <div className="qs-shot-frame" aria-hidden />
      <div className="qs-shot-wrap__tl"><div className="qs-shot">{s.unit} {s.at} / {s.of}</div></div>
      <div className="qs-shot-wrap__tr"><Scene ctx={ctx} /></div>
      <div className="qs-shot-wrap__bl"><Quantum ctx={ctx} /></div>
    </div>
  )
}
