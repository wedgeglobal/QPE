// The view before there is a model. What the tool does, drawn rather than listed: a qubit you can
// set and measure, the five steps as small diagrams, and two ways in (open a file, choose a shape).
// The drawings are dot matrices and hairlines, after the Bit vs Qubit sheets.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowRight } from '@carbon/react/icons'
import { useStore } from '../store'
import { MODEL_EXT } from '../screens/modelExt'
import { SHAPES, shapeFile } from '../primitives'
import { ShapeIcon } from '../screens/Shapes'

const still = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches

/** A canvas that fills its box, sharp on any screen, redrawn every frame while `run` (once otherwise). */
function useCanvas(draw: (c: CanvasRenderingContext2D, w: number, h: number, t: number, ink: string) => void, run: boolean) {
  const ref = useRef<HTMLCanvasElement>(null)
  const fn = useRef(draw)
  fn.current = draw
  useEffect(() => {
    const el = ref.current
    if (!el) return
    let raf = 0, alive = true
    const frame = (t: number) => {
      if (!alive) return
      const w = el.clientWidth, h = el.clientHeight, k = Math.min(2, devicePixelRatio || 1)
      if (el.width !== Math.round(w * k) || el.height !== Math.round(h * k)) { el.width = Math.round(w * k); el.height = Math.round(h * k) }
      const c = el.getContext('2d')
      if (c && w && h) {
        c.setTransform(k, 0, 0, k, 0, 0)
        c.clearRect(0, 0, w, h)
        fn.current(c, w, h, t / 1000, getComputedStyle(el).color)
      }
      if (run && !still()) raf = requestAnimationFrame(frame)
    }
    raf = requestAnimationFrame(frame)
    const ro = new ResizeObserver(() => { if (!run || still()) requestAnimationFrame(frame) })
    ro.observe(el)
    return () => { alive = false; cancelAnimationFrame(raf); ro.disconnect() }
  }, [run])
  return ref
}

// ── the qubit ────────────────────────────────────────────────────────────────────────────────────
type Shot = 0 | 1

/** 640 points spread evenly over a unit sphere (y down, so −1 is the answer 0 at the top). */
const SPHERE: [number, number, number][] = Array.from({ length: 640 }, (_, i) => {
  const y = 1 - (2 * (i + 0.5)) / 640, rad = Math.sqrt(1 - y * y), a = i * 2.399963
  return [Math.cos(a) * rad, y, Math.sin(a) * rad]
})

/** A Bloch sphere as a dot matrix in 3D. The share of bright dots is the chance of 0. The pointer sets the
 *  state, a click measures it, a drag turns the sphere and the wheel (or a pinch) zooms. */
const REST = { pitch: 0.32, spin: 0.16 }   // the resting tilt, and the slow turn (one turn in about 40 seconds)

function Qubit() {
  const state = useRef({ theta: 1.25, phi: 0.4, goal: null as { theta: number; phi: number } | null, flash: 0, landed: null as Shot | null, trail: [] as { x: number; y: number; z: number }[] })
  // yaw and pitch carry a velocity (a flick keeps turning and slows down), zoom eases to its goal, and
  // a few seconds after the last touch the pitch and the zoom drift back to where they started
  const view = useRef({ yaw: -0.5, pitch: REST.pitch, zoom: 1, zoomTo: 1, vyaw: REST.spin, vpitch: 0, touched: -1e9 })
  const calm = useRef(typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches)
  const clock = useRef(0)
  const drag = useRef<{ x: number; y: number; moved: number; at: number } | null>(null)
  const touches = useRef(new Map<number, { x: number; y: number }>())
  const pinch = useRef(0)
  const [p0, setP0] = useState(0.66)
  const [shots, setShots] = useState<Shot[]>([])
  const shown = useRef(0.66)
  const geo = useRef({ cx: 0, cy: 0, r: 1 })

  const ref = useCanvas((c, w, h, t, ink) => {
    const s = state.current, v = view.current
    const dt = Math.min(0.1, Math.max(0, t - clock.current)); clock.current = t
    if (!drag.current) {
      // momentum: the turn keeps its speed and settles into the slow spin; the tilt coasts to a stop
      const k = 1 - Math.exp(-2.2 * dt)
      v.vyaw += (REST.spin - v.vyaw) * k
      v.vpitch -= v.vpitch * (1 - Math.exp(-3.5 * dt))
      v.yaw += v.vyaw * dt
      v.pitch += v.vpitch * dt
      if (v.pitch > 1.45 || v.pitch < -1.45) { v.pitch = Math.max(-1.45, Math.min(1.45, v.pitch)); v.vpitch = 0 }
      // left alone for a while, it eases home
      if (t - v.touched > 3.5) {
        const home = 1 - Math.exp(-0.9 * dt)
        v.pitch += (REST.pitch - v.pitch) * home
        v.zoomTo += (1 - v.zoomTo) * home
      }
    }
    v.zoom += (v.zoomTo - v.zoom) * (1 - Math.exp(-9 * dt))
    const r = Math.max(40, Math.min(280, Math.min(w, h) / 2 - 34)) * v.zoom, cx = w / 2, cy = h / 2
    geo.current = { cx, cy, r }
    const cyw = Math.cos(v.yaw), syw = Math.sin(v.yaw), cp = Math.cos(v.pitch), sp = Math.sin(v.pitch)
    /** State coordinates → screen x, y and depth (z towards the viewer). */
    const turn = (x: number, y: number, z: number): [number, number, number] => {
      const X = x * cyw + z * syw, Z = -x * syw + z * cyw
      return [X, y * cp - Z * sp, y * sp + Z * cp]
    }
    // the state: it drifts in a slow spiral until the pointer takes it; after a measurement it rests on a pole
    if (s.landed != null) {
      const to = s.landed === 0 ? 0.02 : Math.PI - 0.02
      s.theta += (to - s.theta) * 0.2
      s.flash = Math.max(0, s.flash - 0.012)
      if (s.flash === 0) s.landed = null
    } else if (s.goal) {
      s.theta += (s.goal.theta - s.theta) * 0.12
      let d = s.goal.phi - s.phi
      d = Math.atan2(Math.sin(d), Math.cos(d))
      s.phi += d * 0.12
    } else {
      s.theta = 1.2 + 0.75 * Math.sin(t * 0.23)
      s.phi = t * 0.5
    }
    const chance = Math.cos(s.theta / 2) ** 2
    if (Math.abs(chance - shown.current) > 0.004) { shown.current = chance; setP0(chance) }

    const line = (a: number) => { c.strokeStyle = ink; c.globalAlpha = a; c.lineWidth = 1 }
    const dot = (x: number, y: number, rad: number, a: number) => { c.globalAlpha = a; c.beginPath(); c.arc(x, y, rad, 0, 6.2832); c.fill() }
    c.fillStyle = ink

    // ticks round the rim
    line(0.35)
    for (let i = 0; i < 72; i++) {
      const a = (i / 72) * 6.2832, len = i % 6 === 0 ? 9 : 4
      c.beginPath(); c.moveTo(cx + Math.cos(a) * (r + 6), cy + Math.sin(a) * (r + 6)); c.lineTo(cx + Math.cos(a) * (r + 6 + len), cy + Math.sin(a) * (r + 6 + len)); c.stroke()
    }
    // the dot matrix on the sphere: dots above the line of odds are bright; the far side is fainter
    const cut = -1 + 2 * chance, k = Math.max(0.7, Math.min(2.2, r / 150))
    for (const [x, y, z] of SPHERE) {
      const [X, Y, Z] = turn(x, y, z), above = y < cut, front = Z >= 0
      dot(cx + X * r, cy + Y * r, (above ? 1.9 : 0.8) * k * (front ? 1 : 0.6), (above ? 0.95 : 0.34) * (front ? 1 : 0.3))
    }
    // meridians and parallels, dashed, turning with the sphere
    const curve = (f: (a: number) => [number, number, number]) => {
      c.beginPath()
      for (let i = 0; i <= 64; i++) { const [X, Y] = turn(...f((i / 64) * 6.2832)); if (i) c.lineTo(cx + X * r, cy + Y * r); else c.moveTo(cx + X * r, cy + Y * r) }
      c.stroke()
    }
    c.setLineDash([2, 4])
    line(0.5)
    for (let m = 0; m < 4; m++) { const g = (m * Math.PI) / 4; curve((a) => [Math.sin(a) * Math.cos(g), Math.cos(a), Math.sin(a) * Math.sin(g)]) }
    for (const lat of [-0.55, 0, 0.55]) { const rr = Math.sqrt(1 - lat * lat); curve((a) => [Math.cos(a) * rr, lat, Math.sin(a) * rr]) }
    c.setLineDash([])
    line(0.9)
    c.beginPath(); c.arc(cx, cy, r, 0, 6.2832); c.stroke()
    // the axis and its two answers
    const top = turn(0, -1, 0), bottom = turn(0, 1, 0), out = 1 + 18 / r, far = 1 + 30 / r
    line(0.35)
    c.beginPath(); c.moveTo(cx + top[0] * r * out, cy + top[1] * r * out); c.lineTo(cx + bottom[0] * r * out, cy + bottom[1] * r * out); c.stroke()
    c.globalAlpha = 1
    c.font = '400 16px "IBM Plex Sans", sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle'
    c.globalAlpha = s.landed === 0 ? 1 : 0.85; c.fillText('0', cx + top[0] * r * far, cy + top[1] * r * far)
    c.globalAlpha = s.landed === 1 ? 1 : 0.85; c.fillText('1', cx + bottom[0] * r * far, cy + bottom[1] * r * far)

    // the state and where it has been
    const px = Math.sin(s.theta) * Math.cos(s.phi), pz = Math.sin(s.theta) * Math.sin(s.phi), py = -Math.cos(s.theta)
    const last = s.trail[s.trail.length - 1]
    if (!last || Math.hypot(last.x - px, last.y - py, last.z - pz) > 0.07) s.trail.push({ x: px, y: py, z: pz })
    if (s.trail.length > 40) s.trail.shift()
    s.trail.forEach((q, i) => {
      const age = i / s.trail.length, [X, Y, Z] = turn(q.x, q.y, q.z)
      dot(cx + X * r, cy + Y * r, (1 + 3 * age) * (0.75 + 0.25 * Z), (Z < 0 ? 0.35 : 1) * age)
    })
    const [SX, SY] = turn(px, py, pz)
    line(0.8)
    c.beginPath(); c.moveTo(cx, cy); c.lineTo(cx + SX * r, cy + SY * r); c.stroke()
    dot(cx + SX * r, cy + SY * r, 5.5, 1)
    line(1)
    c.beginPath(); c.arc(cx + SX * r, cy + SY * r, 10 + 26 * s.flash, 0, 6.2832); c.globalAlpha = s.flash ? s.flash : 0.9; c.stroke()
    c.globalAlpha = 1
  }, true)

  /** The point of the near side of the sphere under the pointer becomes the state's goal. */
  const aim = (e: React.PointerEvent) => {
    const box = e.currentTarget.getBoundingClientRect(), { cx, cy, r } = geo.current, v = view.current
    let X = (e.clientX - box.left - cx) / r, Y = (e.clientY - box.top - cy) / r
    const d = Math.hypot(X, Y)
    if (d > 1) { X /= d; Y /= d }
    const Z = Math.sqrt(Math.max(0, 1 - X * X - Y * Y))
    // back through the pitch, then the yaw
    const cp = Math.cos(v.pitch), sp = Math.sin(v.pitch), cyw = Math.cos(v.yaw), syw = Math.sin(v.yaw)
    const y = Y * cp + Z * sp, z1 = -Y * sp + Z * cp
    const x = X * cyw - z1 * syw, z = X * syw + z1 * cyw
    state.current.goal = { theta: Math.acos(Math.max(-1, Math.min(1, -y))), phi: Math.atan2(z, x) }
  }
  const zoomBy = (f: number) => {
    const v = view.current
    v.zoomTo = Math.max(0.5, Math.min(2.2, v.zoomTo * f)); v.touched = clock.current
    if (calm.current) v.zoom = v.zoomTo
  }
  const down = (e: React.PointerEvent) => {
    e.currentTarget.setPointerCapture(e.pointerId)
    touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (touches.current.size === 2) { const [a, b] = [...touches.current.values()]; pinch.current = Math.hypot(a.x - b.x, a.y - b.y); drag.current = null }
    else { drag.current = { x: e.clientX, y: e.clientY, moved: 0, at: performance.now() }; view.current.vyaw = 0; view.current.vpitch = 0 }
  }
  const move = (e: React.PointerEvent) => {
    if (touches.current.has(e.pointerId)) touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (touches.current.size === 2) {
      const [a, b] = [...touches.current.values()], d = Math.hypot(a.x - b.x, a.y - b.y)
      if (pinch.current) zoomBy(d / pinch.current)
      pinch.current = d
      return
    }
    const g = drag.current
    if (!g) return aim(e)
    const dx = e.clientX - g.x, dy = e.clientY - g.y
    g.moved += Math.abs(dx) + Math.abs(dy); g.x = e.clientX; g.y = e.clientY
    if (g.moved < 4) return
    const v = view.current, now = performance.now(), ds = Math.max(0.008, (now - g.at) / 1000)
    g.at = now
    v.yaw += dx * 0.008
    v.pitch = Math.max(-1.45, Math.min(1.45, v.pitch + dy * 0.008))
    // the speed of the hand, smoothed, is what the sphere keeps when it is let go
    v.vyaw += (dx * 0.008 / ds - v.vyaw) * 0.35
    v.vpitch += (dy * 0.008 / ds - v.vpitch) * 0.35
    v.touched = clock.current
  }
  const up = (e: React.PointerEvent) => {
    touches.current.delete(e.pointerId)
    pinch.current = 0
    const g = drag.current
    drag.current = null
    if (g && g.moved >= 4) {
      const v = view.current
      // a hand that stopped before letting go leaves no spin; neither does reduced motion
      if (calm.current || performance.now() - g.at > 90) { v.vyaw = 0; v.vpitch = 0 }
      v.vyaw = Math.max(-9, Math.min(9, v.vyaw)); v.vpitch = Math.max(-6, Math.min(6, v.vpitch))
      v.touched = clock.current
    }
    if (g && g.moved < 4) measure()
  }
  // the wheel zooms the sphere and never scrolls the page under it
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const wheel = (e: WheelEvent) => { e.preventDefault(); zoomBy(Math.exp(-e.deltaY * 0.001)) }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
  }, [ref])
  const measure = () => {
    const s = state.current
    const out: Shot = Math.random() < Math.cos(s.theta / 2) ** 2 ? 0 : 1
    s.landed = out; s.flash = 1; s.goal = null; s.trail = []
    setShots((a) => [...a.slice(-47), out])
  }
  const reset = () => { const v = view.current; v.zoomTo = 1; v.vpitch = 0; v.touched = -1e9 }
  const zeros = shots.filter((v) => v === 0).length
  return (
    <figure className="cq-qubit">
      <canvas ref={ref} className="cq-qubit__c" role="img" tabIndex={0}
        aria-label="A qubit drawn as a sphere of dots. Move the pointer to set its state, click to measure it, drag to turn the sphere and scroll to zoom."
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onPointerLeave={() => { if (!drag.current) state.current.goal = null }} onDoubleClick={reset}
        onKeyDown={(e) => {
          const v = view.current
          if (e.key === 'ArrowLeft') { v.touched = clock.current; v.vyaw = -1.2 } else if (e.key === 'ArrowRight') { v.touched = clock.current; v.vyaw = 1.2 }
          else if (e.key === 'ArrowUp') v.pitch = Math.max(-1.45, v.pitch - 0.15); else if (e.key === 'ArrowDown') v.pitch = Math.min(1.45, v.pitch + 0.15)
          else if (e.key === '+' || e.key === '=') zoomBy(1.15); else if (e.key === '-') zoomBy(1 / 1.15)
          else if (e.key === 'Enter' || e.key === ' ') measure(); else return
          e.preventDefault()
        }} />
      <figcaption className="cq-qubit__cap">
        <span className="cq-qubit__odds">Chance of 0 <b>{Math.round(p0 * 100)}%</b></span>
        <span className="cq-qubit__shots" aria-label={`${shots.length} measurements`}>
          {shots.length === 0 ? 'Move to set the odds. Click to measure. Drag to turn, scroll to zoom.' : shots.map((v, i) => <i key={i} className={v === 0 ? 'on' : ''} />)}
        </span>
        {shots.length > 0 && <span className="cq-qubit__tally">{shots.length} shots · 0 × {zeros} · 1 × {shots.length - zeros}</span>}
      </figcaption>
    </figure>
  )
}

// ── tiles whose drawing gathers out of dots on hover ─────────────────────────────────────────────
type Pt = [number, number]
const along = (pts: Pt[], n: number): Pt[] => {
  const seg = pts.slice(1).map((p, i) => Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1]))
  const total = seg.reduce((a, b) => a + b, 0)
  return Array.from({ length: n }, (_, k) => {
    let d = (k / Math.max(1, n - 1)) * total, i = 0
    while (i < seg.length - 1 && d > seg[i]) d -= seg[i++]
    const f = seg[i] ? d / seg[i] : 0
    return [pts[i][0] + (pts[i + 1][0] - pts[i][0]) * f, pts[i][1] + (pts[i + 1][1] - pts[i][1]) * f] as Pt
  })
}
const ring = (cx: number, cy: number, rx: number, ry: number, n: number): Pt[] => Array.from({ length: n }, (_, k) => [cx + Math.cos((k / n) * 6.2832) * rx, cy + Math.sin((k / n) * 6.2832) * ry] as Pt)

/** Drawings in a unit square: an arrow rising out of a tray, and a sphere with its meridians. */
const GLYPHS: Record<string, Pt[]> = {
  open: [...along([[0.5, 0.74], [0.5, 0.2]], 46), ...along([[0.28, 0.42], [0.5, 0.2], [0.72, 0.42]], 54), ...along([[0.14, 0.62], [0.14, 0.88], [0.86, 0.88], [0.86, 0.62]], 80)],
  shape: [...ring(0.5, 0.5, 0.4, 0.4, 84), ...ring(0.5, 0.5, 0.4, 0.13, 50), ...ring(0.5, 0.5, 0.15, 0.4, 46)],
}

function Dots({ glyph, on }: { glyph: keyof typeof GLYPHS; on: boolean }) {
  const parts = useRef<{ x: number; y: number; hx: number; hy: number; j: number }[] | null>(null)
  const mix = useRef(0)
  const [busy, setBusy] = useState(false)
  useEffect(() => { setBusy(true) }, [on])
  const ref = useCanvas((c, w, h, t, ink) => {
    const target = GLYPHS[glyph]
    if (!parts.current) parts.current = target.map(() => ({ x: Math.random(), y: Math.random(), hx: Math.random(), hy: Math.random(), j: Math.random() * 6.2832 }))
    mix.current += ((on ? 1 : 0) - mix.current) * 0.09
    const m = mix.current
    if (!on && m < 0.004) { mix.current = 0; if (busy) setBusy(false); return }
    const side = Math.min(w, h) * 0.62, ox = (w - side) / 2, oy = (h - side) / 2
    c.fillStyle = ink
    parts.current.forEach((p, i) => {
      const [tx, ty] = target[i]
      // each dot keeps a little of its own wander, so the drawing breathes
      const wob = 0.012 * Math.sin(t * 2.2 + p.j)
      p.x += ((on ? tx + wob * Math.cos(p.j) : p.hx) - p.x) * 0.1
      p.y += ((on ? ty + wob * Math.sin(p.j) : p.hy) - p.y) * 0.1
      c.globalAlpha = m
      c.beginPath(); c.arc(ox + p.x * side, oy + p.y * side, 1.5, 0, 6.2832); c.fill()
    })
    c.globalAlpha = 1
  }, busy)
  return <canvas ref={ref} className="cq-tile__dots" aria-hidden />
}

function Tile({ title, note, glyph, onClick, children }: { title: string; note: string; glyph: keyof typeof GLYPHS; onClick?: () => void; children?: ReactNode }) {
  const [on, setOn] = useState(false)
  const hover = { onPointerEnter: () => setOn(true), onPointerLeave: () => setOn(false), onFocus: () => setOn(true), onBlur: () => setOn(false) }
  const body = (
    <>
      <span className="cq-tile__t">{title}</span>
      <span className="cq-tile__n">{note}</span>
    </>
  )
  return onClick
    ? <button type="button" className={'cq-tile' + (on ? ' is-on' : '')} onClick={onClick} {...hover}>{body}<Dots glyph={glyph} on={on} /><ArrowRight size={24} className="cq-tile__go" /></button>
    : <div className="cq-tile cq-tile--hold">{body}<div className="cq-tile__in">{children}</div></div>
}

// ── shapes to choose ─────────────────────────────────────────────────────────────────────────────
/** The shapes as flat line drawings, the same as under Model; each one moves a little under the pointer. */
function StartShapes() {
  const upload = useStore((s) => s.upload)
  const busy = useStore((s) => s.busy.model)
  return (
    <div className="cq-spins" role="group" aria-label="Start with a template">
      {SHAPES.map((s) => (
        <button key={s.id} type="button" className="cq-spins__b" disabled={busy} onClick={() => upload(shapeFile(s.id), '+z')} data-tip={s.t} data-tip-desc={s.d}>
          <ShapeIcon id={s.id} size={40} />
          <span>{s.t}</span>
        </button>
      ))}
    </div>
  )
}

// ── the five steps ───────────────────────────────────────────────────────────────────────────────
const P = { fill: 'none', stroke: 'currentColor', strokeWidth: 1, vectorEffect: 'non-scaling-stroke' as const }
const inDisk = (x: number, y: number) => (x - 24) ** 2 + (y - 24) ** 2 < 17 * 17
const GRID = Array.from({ length: 49 }, (_, i) => [6 + (i % 7) * 6, 6 + Math.floor(i / 7) * 6] as Pt)

const STEPS: { t: string; d: string; art: ReactNode }[] = [
  { t: 'Model', d: 'Template or file.',
    art: <><circle {...P} cx="24" cy="24" r="17" /><ellipse {...P} className="cq-art__spin" cx="24" cy="24" rx="17" ry="6" /><ellipse {...P} className="cq-art__spin cq-art__spin--b" cx="24" cy="24" rx="6" ry="17" strokeDasharray="2 3" /></> },
  { t: 'Voxelise', d: 'Grid of cells.',
    art: <>{GRID.map(([x, y], i) => <circle key={i} className={inDisk(x, y) ? 'cq-art__cell' : 'cq-art__void'} cx={x} cy={y} r={inDisk(x, y) ? 1.8 : 0.7} fill="currentColor" style={{ transitionDelay: `${(x + y) * 6}ms` }} />)}</> },
  { t: 'Transform', d: 'Change the form.',
    art: <>{GRID.map(([x, y], i) => { const d = Math.hypot(x - 24, y - 24); return <circle key={i} className="cq-art__wave" cx={x} cy={y} r={Math.max(0.5, 2.6 - d / 9)} fill="currentColor" style={{ animationDelay: `${d * 28}ms` }} /> })}</> },
  { t: 'Mesh', d: 'Printable surface.',
    art: <><path {...P} className="cq-art__draw" pathLength={1} d="M24 6c8 0 15 5 17 12s-2 15-9 20-17 4-22-3-5-17 1-23 8-6 13-6z" /><path {...P} strokeDasharray="2 3" d="M24 6L12 38M24 6l17 12M41 18L12 38M41 18l-9 20M7 22l25 16M7 22l17-16" /></> },
  { t: 'Export', d: 'Save the files.',
    art: <><path {...P} d="M10 30v8h28v-8" /><path {...P} className="cq-art__draw" pathLength={1} d="M24 8v22M16 22l8 8 8-8" /></> },
]

export function Start() {
  const upload = useStore((s) => s.upload)
  const file = useRef<HTMLInputElement>(null)
  const [over, setOver] = useState(false)
  return (
    <div className={'cq-start' + (over ? ' is-over' : '')}
      onDragOver={(e) => { e.preventDefault(); setOver(true) }} onDragLeave={() => setOver(false)}
      onDrop={(e) => { e.preventDefault(); setOver(false); const f = e.dataTransfer.files?.[0]; if (f) upload(f) }}>
      <input ref={file} type="file" hidden accept={MODEL_EXT.join(',')} onChange={(e) => { const f = e.target.files?.[0]; if (f) upload(f); e.target.value = '' }} />
      <section className="cq-start__main">
        <div className="cq-start__hero">
          <div className="cq-start__copy">
            <h1 className="cq-start__t">Create with uncertainty.</h1>
            <p className="cq-start__p">Start from a primitive: a column, a wall, a vase. Each turn, a qubit is measured and the form grows from the answer. No two runs repeat.</p>
          </div>
          <Qubit />
        </div>
        <ol className="cq-start__steps">
          {STEPS.map((s, i) => (
            <li key={s.t} className="cq-stepcard">
              <svg className="cq-art" viewBox="0 0 48 48" aria-hidden>{s.art}</svg>
              <span className="cq-stepcard__k"><span className="cq-stepcard__no">{i + 1}</span>{s.t}</span>
              <span className="cq-stepcard__d">{s.d}</span>
            </li>
          ))}
        </ol>
      </section>
      <aside className="cq-start__tiles">
        <Tile title="Open a File" note="STL, OBJ, FBX, glTF, GLB, PLY or OFF, or a .zip with the model and its textures. Drop it anywhere." glyph="open" onClick={() => file.current?.click()} />
        <Tile title="Start with a Template" note="Pick a ready-made form and start exploring right away." glyph="shape"><StartShapes /></Tile>
      </aside>
    </div>
  )
}
