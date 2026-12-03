// Diagrams for the Research chapters: line drawings in the page's own ink, so they follow light and dark.
import type { ReactNode } from 'react'

const S = { fill: 'none', stroke: 'currentColor', strokeWidth: 1, vectorEffect: 'non-scaling-stroke' as const }
const T = { fill: 'currentColor', stroke: 'none', fontSize: 12, fontFamily: 'inherit' }
const T2 = { ...T, fontSize: 11, opacity: 0.62 }

export function Fig({ label, children, caption }: { label: string; children: ReactNode; caption: ReactNode }) {
  return (
    <figure className="cq-fig">
      <div className="cq-fig__art" role="img" aria-label={label}>{children}</div>
      <figcaption>{caption}</figcaption>
    </figure>
  )
}

/** A row of boxes joined by arrows. `loop` brackets boxes from..to with a note under them. */
export function Flow({ steps, loop }: { steps: { t: string; d: string }[]; loop?: { from: number; to: number; note: string } }) {
  const w = 132, gap = 24, h = 64, x0 = 1, y0 = 1
  const W = steps.length * w + (steps.length - 1) * gap + 2
  const H = h + (loop ? 46 : 2)
  const x = (i: number) => x0 + i * (w + gap)
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" style={{ maxWidth: W }}>
      {steps.map((s, i) => (
        <g key={s.t}>
          <rect {...S} x={x(i)} y={y0} width={w} height={h} />
          <text {...T} x={x(i) + 12} y={y0 + 24} fontWeight={600}>{s.t}</text>
          <text {...T2} x={x(i) + 12} y={y0 + 44}>{s.d}</text>
          {i < steps.length - 1 && <path {...S} d={`M${x(i) + w} ${y0 + h / 2}H${x(i + 1)}m-6 -4l6 4l-6 4`} />}
        </g>
      ))}
      {loop && (
        <g>
          <path {...S} strokeDasharray="3 3" d={`M${x(loop.to) + w / 2} ${y0 + h}v18H${x(loop.from) + w / 2}V${y0 + h}m-4 6l4 -6l4 6`} />
          <text {...T2} x={(x(loop.from) + x(loop.to) + w) / 2} y={y0 + h + 36} textAnchor="middle">{loop.note}</text>
        </g>
      )}
    </svg>
  )
}

/** One quad before and after a split: the face point, four edge points, and the moved corners. */
export function SplitFig() {
  const q = (x: number) => (
    <g transform={`translate(${x} 16)`}>
      <rect {...S} x={0} y={0} width={120} height={120} />
    </g>
  )
  const dot = (x: number, y: number, r = 3.5, fill = true) => <circle key={`${x}-${y}`} cx={x} cy={y} r={r} fill={fill ? 'currentColor' : 'var(--cds-background)'} stroke="currentColor" strokeWidth={1} />
  return (
    <svg viewBox="0 0 560 190" width="100%" style={{ maxWidth: 560 }}>
      {q(1)}
      <text {...T2} x={1} y={160}>One face of the cage</text>
      <path {...S} d="M138 76h36m-6 -4l6 4l-6 4" />
      <g transform="translate(190 16)">
        <rect {...S} x={0} y={0} width={120} height={120} />
        <path {...S} d="M60 0v120M0 60h120" />
        {dot(60, 60, 5)}
        {[[60, 0], [120, 60], [60, 120], [0, 60]].map(([x, y]) => dot(x, y, 3.5, false))}
        {[[0, 0], [120, 0], [120, 120], [0, 120]].map(([x, y]) => <rect key={`${x}${y}`} x={x - 3} y={y - 3} width={6} height={6} fill="currentColor" />)}
      </g>
      <text {...T2} x={190} y={160}>Split into four</text>
      <g transform="translate(360 22)">
        {dot(6, 6, 5)}<text {...T} x={22} y={10}>Face point</text><text {...T2} x={22} y={26}>Moved by the face weight</text>
        {dot(6, 52, 3.5, false)}<text {...T} x={22} y={56}>Edge point</text><text {...T2} x={22} y={72}>Moved by the edge weight</text>
        <rect x={3} y={95} width={6} height={6} fill="currentColor" /><text {...T} x={22} y={102}>Old vertex</text><text {...T2} x={22} y={118}>Moved by the vertex weight</text>
      </g>
    </svg>
  )
}

/** The same face seen from the side: a weight above zero pushes its point out, below zero presses it in. */
export function PushFig() {
  const prof = (x: number, lift: number, label: string, note: string) => (
    <g transform={`translate(${x} 0)`}>
      <path {...S} strokeDasharray="3 3" d="M0 70h150" />
      <path {...S} d={`M0 70L75 ${70 - lift}L150 70`} />
      <circle cx={75} cy={70 - lift} r={4} fill="currentColor" />
      {lift !== 0 && <path {...S} d={`M75 70V${70 - lift + (lift > 0 ? 8 : -8)}`} />}
      <text {...T} x={0} y={122}>{label}</text>
      <text {...T2} x={0} y={138}>{note}</text>
    </g>
  )
  return (
    <svg viewBox="0 0 560 146" width="100%" style={{ maxWidth: 560 }}>
      {prof(1, 44, 'Answer 1', 'Weight +: pushed out')}
      {prof(200, 0, 'Not asked', 'Weight near 0: smooth')}
      {prof(400, -28, 'Answer 0', 'Weight −: pressed in, a little less')}
    </svg>
  )
}

/** One region's qubit: three axes for the three questions; the asked one snaps to an end. */
export function QubitFig() {
  const ball = (x: number, title: string, note: string, asked = false) => (
    <g transform={`translate(${x} 8)`}>
      <circle {...S} cx={80} cy={80} r={64} />
      <ellipse {...S} strokeDasharray="2 3" cx={80} cy={80} rx={64} ry={20} />
      <path {...S} d="M80 16v128M16 80h128M36 113l88 -66" opacity={0.5} />
      <text {...T2} x={150} y={84}>Edge</text><text {...T2} x={74} y={10} textAnchor="end">Vertex</text><text {...T2} x={4} y={134}>Face</text>
      {asked
        ? <><path {...S} strokeWidth={2} d="M80 80L36 113" /><circle cx={36} cy={113} r={5} fill="currentColor" /></>
        : <><path {...S} strokeWidth={2} d="M80 80L104 70" /><circle cx={104} cy={70} r={5} fill="currentColor" /></>}
      <text {...T} x={0} y={176}>{title}</text>
      <text {...T2} x={0} y={192}>{note}</text>
    </g>
  )
  return (
    <svg viewBox="0 0 560 208" width="100%" style={{ maxWidth: 560 }}>
      {ball(1, 'Before the measurement', 'The arrow leans a little towards each axis')}
      <path {...S} d="M214 88h60m-6 -4l6 4l-6 4" />
      <text {...T2} x={244} y={76} textAnchor="middle">Asked: face</text>
      {ball(300, 'After', 'The face axis is now a full +1 or −1', true)}
    </svg>
  )
}

/** A row of cells: blurring colour alone darkens the edge; blurring colour × weight and weight, then dividing, does not. */
export function CarryFig() {
  const row = (y: number, vals: (number | null)[], label: string) => (
    <g transform={`translate(1 ${y})`}>
      {vals.map((v, i) => (
        <rect key={i} x={170 + i * 34} y={0} width={30} height={22} stroke="currentColor" strokeWidth={1} vectorEffect="non-scaling-stroke"
          fill={v == null ? 'none' : 'currentColor'} fillOpacity={v ?? 0} strokeDasharray={v == null ? '2 3' : undefined} />
      ))}
      <text {...T} x={0} y={15}>{label}</text>
    </g>
  )
  return (
    <svg viewBox="0 0 560 112" width="100%" style={{ maxWidth: 560 }}>
      {row(4, [null, null, 0.8, 0.8, 0.8, 0.8, null, null, null, null], 'Baked colour')}
      {row(44, [null, 0.2, 0.55, 0.8, 0.8, 0.55, 0.2, null, null, null], 'Colour blurred alone')}
      {row(84, [null, 0.8, 0.8, 0.8, 0.8, 0.8, 0.8, null, null, null], 'Blurred, then divided')}
    </svg>
  )
}

/** A two-column table of plain facts. */
export function Facts({ head, rows }: { head: [string, string]; rows: [string, ReactNode][] }) {
  return (
    <table className="cq-facts">
      <thead><tr><th>{head[0]}</th><th>{head[1]}</th></tr></thead>
      <tbody>{rows.map(([k, v]) => <tr key={k}><th scope="row">{k}</th><td>{v}</td></tr>)}</tbody>
    </table>
  )
}
