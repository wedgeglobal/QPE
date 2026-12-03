// App state: one zustand store mirroring the README "State" section of the design handoff.
// The service holds the real data in memory; this keeps what the page needs to draw it.
import type { SliceColor, SliceOf } from './qs/sectionColor'
import { create } from 'zustand'
import { IN_BROWSER } from './engine'
import { keepFile, stlOf } from './stl'
import {
  api, ApiError, hasHistory,
  type AtlasJobRow, type Field, type Fill, type GridInfo, type JobView, type KeyStatus, type MeshData,
  type MeshParams, type MeshReport, type Mode, type ModelInfo, type NationsHistory, type ProcMeta, type Tiling, type UpAxis,
  type Values, type VFilter,
  type ExportOptions,
} from './api'
import type { Axis, Grid } from './qs/grid'
import type { Camera } from './qs/QCam'

export type Step = -1 | 0 | 1 | 2 | 3
export type View = 'model' | 'voxels' | 'processed' | 'result' | 'scan'
export type MeshTab = 'threshold' | 'push' | 'export'
/** The stage being worked on. The workspace view, the side tab and the log follow it; there is no manual view switch. */
export type Stage = 'model' | 'voxels' | 'quantum' | 'evolve' | 'mesh' | 'scan'
export interface Focus {
  stage: Stage
  /** What the person just did, shown over the view ("Grid size 64³"). */
  why: string
  /** Set when a new model starts the pipeline: the focus moves on with each stage as it finishes. */
  follow: boolean
  t: number
}
const STAGE_VIEW: Record<Stage, View> = { model: 'model', voxels: 'voxels', quantum: 'processed', evolve: 'processed', mesh: 'result', scan: 'scan' }
/** The view for the focus: the stage's own, or the nearest earlier one that exists yet. */
export function viewFor(stage: Stage, s: { modelMesh: unknown; gridData: unknown; procData: unknown; resultMesh: unknown }): View {
  const have: Record<View, boolean> = { model: !!s.modelMesh, voxels: !!s.gridData, processed: !!s.procData, result: !!s.resultMesh, scan: !!s.procData && !!s.gridData }
  const chain: View[] = ['result', 'processed', 'voxels', 'model']
  const want = STAGE_VIEW[stage]
  if (have[want]) return want
  const from = want === 'scan' ? 1 : chain.indexOf(want)
  return chain.slice(from).find((v) => have[v]) ?? 'model'
}
const VOX_WHY: Record<string, (v: never) => string> = {
  n: (v: number) => `Grid size ${v}³`, fill: (v: string) => `Inside · ${({ holes: 'fill enclosed', capped: 'cap and fill', none: 'shell only' } as Record<string, string>)[v] ?? v}`,
  values: (v: string) => `Cell values · ${v}`, pad: (v: number) => `Padding ${v}`,
}
const Q_WHY: Record<string, (v: never) => string> = {
  sigma: (v: number) => `Sigma ${v}`, strength: (v: number) => `Strength ${v.toFixed(2)}`, reach: (v: number) => `Reach ${v.toFixed(2)}`,
  style: (v: string) => `Gate style ${v}`, axes: (v: number[]) => `Blur axes ${v.map((a) => 'xyz'[a]).join('')}`, shots: (v: number | null) => v ? `${v} shots` : 'Exact (no shots)',
  run: (v: string) => `Run ${v}`, tiling: (v: string) => `Tiling · ${v}`, k: (v: number) => `${v} nations`, turns: (v: number) => `${v} turns`,
  spread: (v: number) => `Growth reach ${v}%`, grooves: (v: boolean) => v ? 'Carve border grooves' : 'Flush borders',
  source: (v: string) => v === 'qrng' ? 'Random numbers from the Atlas API' : 'Random numbers from the simulator',
  device: (v: string) => v === 'qpu' ? 'Measured on a real chip' : 'Measured on the simulator',
  mode: (v: string) => `Switched to ${({ gaussian: 'Gaussian', emulator: 'Emulation', atlas: 'Atlas', nations: 'Evolve', subdivide: 'Subdivide' } as Record<string, string>)[v] ?? v}`,
  subK: (v: number) => `${v} regions`, generations: (v: number) => `${v} generations`, cells: (v: number) => `Cage ${v} cells across`, amount: (v: number) => `Extrusion ${v.toFixed(2)}`,
  interp: (v: number) => `Interpolation ${v.toFixed(2)}`, decay: (v: number) => `Decay ${v.toFixed(2)}`, entangle: (v: number) => `Entanglement ${v.toFixed(2)}`, blend: (v: number) => `Blend ${v.toFixed(2)}`,
}
const M_WHY: Record<string, (v: never) => string> = {
  level: (v: number) => `Level ${v.toFixed(2)}`, method: (v: string) => v === 'advect' ? 'Push the surface' : 'Threshold surface',
  amount: (v: number) => `Push ${v}`, field: (v: string) => `Field · ${v}`, refine: (v: number) => `Refine ×${v}`, vfilter: (v: string) => `Smooth · ${v}`,
  vwidth: (v: number) => `Smooth width ${v}`, grow: (v: number) => `Thicken ${v}`, close: (v: number) => `Close gaps ${v}`, smooth: (v: number) => `${v} smoothing passes`,
  keep: (v: string) => v === 'all' ? 'Keep all large parts' : 'Keep largest part', height: (v: number) => `Print height ${v} mm`,
}
const why = (table: Record<string, (v: never) => string>, p: object) =>
  Object.entries(p).map(([k, v]) => table[k]?.(v as never)).filter(Boolean).join(' · ') || 'Changed a setting'

export const HOME_CAM: Camera = { az: 35, el: 22, dist: 2.4 }

interface Busy { [k: string]: boolean }

export interface LogLine { t: number; text: string; level?: 'info' | 'warn' | 'error' | 'net' }

/** Display overlays and HUD elements over the workspace, each switchable. */
export interface Hud {
  bounds: boolean      // dashed n³ grid box
  floor: boolean       // floor grid
  slice: boolean       // slice plane through the voxel views
  probe: boolean       // hover readout and pins
  axes: boolean        // axis gnomon
  dims: boolean        // size marks
  camera: boolean      // az / el readout
  frame: boolean       // view corners and centre cross
  legend: boolean      // value scale for shaded views
  caption: boolean     // what the view shows
  nav: boolean         // navigation buttons under the gizmo
  tools: boolean       // tool shelf
}
export const HUD_DEFAULT: Hud = { bounds: true, floor: true, slice: true, probe: true, axes: false, dims: false, camera: true, frame: false, legend: false, caption: false, nav: false, tools: false }

export type Tool = 'navigate' | 'probe' | 'annotate' | 'measure' | 'slice'
export type Shading = 'wire' | 'solid' | 'value' | 'entangle'
export type Layer = 'model' | 'voxels' | 'processed' | 'result'
export interface LayerState { visible: boolean; pickable: boolean }

/** Evolve (mode 'nations'): the turn on screen and its territory. The processed grid (procData) is
 *  always the last turn's shape and is what gets meshed; `owner` is the frame of `frameTurn`. */
export interface Evolve {
  /** Turn on screen (0 = founding). Moves at once; `owner` follows when its frame arrives. */
  turn: number
  /** Last turn of the history. */
  turns: number
  playing: boolean
  /** Full n³ frame: owner + 1 per cell (0 = empty), index (x·n + y)·n + z. */
  owner: Uint8Array | null
  /** Turn `owner` belongs to (lags `turn` while a frame loads). */
  frameTurn: number
  n: number
  history: NationsHistory | null
  /** Nations at the founding. */
  k: number
  /** The processing run this history belongs to. */
  procId: number | null
  loading: boolean
}
export const EVOLVE_EMPTY: Evolve = { turn: 0, turns: 0, playing: false, owner: null, frameTurn: -1, n: 0, history: null, k: 0, procId: null, loading: false }
/** Cells in Evolve's world: the box round the solid cells plus room to grow and to flee (server.nations_box). */
export function evolveCells(grid: Pick<GridInfo, 'n' | 'box'>, spread: number): number {
  if (!grid.box) return 0
  const margin = Math.ceil((spread / 100) * grid.n) + Math.floor(grid.n / 8)
  return grid.box.reduce((cells, [a, b]) => cells * (Math.min(b + margin, grid.n) - Math.max(a - margin, 0)), 1)
}
/** Sizes as the panels write them, in mm: whole numbers when large, more digits when small. */
export const mm = (v: number) => (v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v >= 1 ? v.toFixed(2) : String(+v.toPrecision(2)))
/** Playback speed of the turns. */
/** Engine names as the log says them. */
const MODE_NAME: Record<string, string> = { gaussian: 'Gauss', emulator: 'Emulate', atlas: 'Atlas', nations: 'Evolve', subdivide: 'Subdivide' }

export const TURNS_PER_SECOND = 6
/** How Evolve moves between turns: snap, or morph over a short or long tween. */
export type Morph = 'off' | 'short' | 'long'
/** Tween length per setting; short sits a little under one turn at TURNS_PER_SECOND so play stays continuous. */
export const MORPH_MS: Record<Morph, number> = { off: 0, short: 140, long: 380 }

export interface S {
  step: Step
  focus: Focus
  /** Point the workspace at a stage. The view follows; `follow` lets it move on with the pipeline. */
  setFocus: (stage: Stage, why: string, follow?: boolean) => void
  meshTab: MeshTab
  view: View
  camera: Camera
  slice: { axis: Axis; index: number }
  showSlice: boolean
  hud: Hud
  tool: Tool
  setTool: (t: Tool) => void
  shading: Shading
  shade: { tables: string; thickness: number; mix: number; light: 'studio' | 'soft' | 'flat' | 'rim'; backdrop: 'plain' | 'dots' | 'lines' | 'gradient' | 'studio'; /** meshes shaded face by face instead of smooth */ facets: boolean }
  setShading: (s: Shading, opts?: Partial<S['shade']>) => void
  /** Ghost layers drawn with the main view, and which layers the probe reads. */
  layers: Record<Layer, LayerState>
  /** Processing runs this session, newest last (CAPTURES, Quantum panel). */
  runs: { id: number; label: string; mode: string; strength: number; reach: number; t: number }[]
  compose: Record<string, string>
  setCompose: (p: Record<string, string>) => void
  setLayer: (l: Layer, p: Partial<LayerState>) => void
  /** Chosen theme ('system' follows the OS) and the resolved one. */
  themePref: 'system' | 'light' | 'dark'
  theme: 'light' | 'dark'
  setTheme: (t: 'system' | 'light' | 'dark') => void
  setHud: (p: Partial<Hud>) => void
  busy: Busy
  error: string | null
  log: LogLine[]

  key: KeyStatus | null
  keyOpen: boolean
  /** A model load waiting for the answer to "replace the current model?"; null when nothing is asked. */
  swapAsk: (() => void) | null
  /** The question is about clearing the workspace, not about opening another model. */
  swapNew: boolean
  /** Close the model and clear its grid, result and mesh: back to the start page. Asks first when a mesh or result has not been exported. */
  newWorkspace: () => void
  recent: { name: string; mb: number }[]

  model: ModelInfo | null
  modelMesh: MeshData | null
  up: UpAxis

  vox: { n: number; fill: Fill; values: Values; pad: number }
  grid: GridInfo | null
  gridData: Grid | null

  /** Quantum step. k / turns / spread / grooves are Evolve's (spread = growth reach, % of the grid edge). */
  q: { mode: Mode; sigma: number; strength: number; reach: number; style: string; axes: number[]; shots: number | null; run: string; tiling: Tiling; k: number; turns: number; spread: number; grooves: boolean; source: 'local' | 'qrng'; device: 'emu' | 'qpu'
    /** Subdivide: regions (one qubit each), generations, cage cells across the model, extrusion, interpolation, decay per generation, entanglement between neighbours, blend between regions. */
    subK: number; generations: number; cells: number; amount: number; interp: number; decay: number; entangle: number; blend: number }
  proc: ProcMeta | null
  procData: Grid | null
  job: JobView | null
  /** Evolve's random numbers from Atlas: the job whose bytes are kept on this computer. With one in hand,
   *  changing a setting evolves from the same bytes again; only Run on Atlas asks for a new pool. */
  pool: string | null
  atlasJobs: AtlasJobRow[]

  m: MeshParams
  report: MeshReport | null
  resultMesh: MeshData | null
  exported: { file: string; files?: string[]; folder: string; report: MeshReport; painted?: string | null } | null
  /** What Export writes (formats, material colour, settings file). */
  ex: ExportOptions
  setEx: (p: Partial<ExportOptions>) => void

  // actions
  init: () => Promise<void>
  set: (p: Partial<S>) => void
  goStep: (s: Step) => void
  setView: (v: View) => void
  setCamera: (c: Camera) => void
  setSlice: (p: Partial<S['slice']>) => void
  /** How sections are coloured, on the section map and on the cutting plane in the view. */
  sliceColor: SliceColor
  /** What the section cuts through: the voxels, the result or the mesh; Auto follows the view. */
  sliceOf: SliceOf
  setSliceOf: (v: SliceOf) => void
  setSliceColor: (c: SliceColor) => void
  pushLog: (text: string, level?: LogLine['level']) => void

  refreshRecent: () => Promise<void>
  useTestCup: () => Promise<void>
  openRecent: (name: string) => Promise<void>
  /** Open a mesh file; `up` overrides the up axis (the built-in shapes are made with +Z up). */
  upload: (f: File, up?: UpAxis) => Promise<void>
  /** Steps run by themselves, one after another, as settings change (the built-in shapes); off, each
   *  step waits for its Run (your own models, which can be large). `stale` marks a step whose
   *  settings changed since it last ran. */
  auto: boolean
  setAuto: (v: boolean) => void
  /** Material (Beta): paint the meshes with the asset pack's colours, carried through the transform. */
  matOn: boolean
  setMatOn: (v: boolean) => void
  stale: { vox: boolean; proc: boolean; mesh: boolean }
  /** Every step that is missing or out of date, in order (Atlas reads its cache; it submits on its own button). */
  runAll: () => Promise<void>
  /** Back to the start: the model and its results leave the workspace (the file stays under Recent;
   *  settings, compositions and the Atlas cache are kept). */
  goHome: () => void
  setUp: (up: UpAxis) => Promise<void>

  setVox: (p: Partial<S['vox']>) => void
  voxelize: () => Promise<void>

  setQ: (p: Partial<S['q']>) => void
  process: (opts?: { submit?: boolean; cachedOnly?: boolean }) => Promise<void>

  evolve: Evolve
  /** The nation picked in the view, the graph or the roster (its properties show under Evolve). */
  evolveSel: number | null
  setEvolveSel: (i: number | null) => void
  /** Show turn t (clamped); frames are fetched once and kept in memory. */
  setTurn: (t: number) => Promise<void>
  /** Play the turns at `tps` a second (Animate's turns per second) from here (from 0 when at the end). */
  play: (tps?: number) => void
  pause: () => void
  /** Evolve's morph between turns (per viewer, remembered). */
  morph: Morph
  setMorph: (m: Morph) => void
  cancelWatch: () => void
  refreshAtlasJobs: () => Promise<void>

  setM: (p: Partial<MeshParams>) => void
  buildMesh: () => Promise<void>
  exportStl: () => Promise<void>

  saveKey: (k: string) => Promise<void>
  testKey: () => Promise<boolean>
  clearKey: () => Promise<void>
}

const timers: Record<string, ReturnType<typeof setTimeout>> = {}
const debounce = (key: string, ms: number, fn: () => void) => {
  clearTimeout(timers[key])
  timers[key] = setTimeout(fn, ms)
}
// Drop responses that arrive after a newer request of the same kind
const seq: Record<string, number> = {}
const ticket = (k: string) => (seq[k] = (seq[k] ?? 0) + 1)
const current = (k: string, t: number) => seq[k] === t

let watching: ReturnType<typeof setTimeout> | null = null

// Evolve frames, kept in memory per history (LRU within a byte budget: 128³ frames are 2 MB each)
const FRAME_BUDGET = 192 * 2 ** 20
const frames = new Map<number, Uint8Array>()
const framesLoading = new Map<number, Promise<Uint8Array>>()
let framesFor: number | null = null
let frameBytes = 0
let evolveEpoch = 0
let player: ReturnType<typeof setInterval> | null = null
function keepFrame(turn: number, owner: Uint8Array) {
  if (frames.has(turn)) frameBytes -= frames.get(turn)!.byteLength
  frames.delete(turn)
  frames.set(turn, owner)
  frameBytes += owner.byteLength
  for (const [t, f] of frames) {
    if (frameBytes <= FRAME_BUDGET || frames.size <= 2) break
    frames.delete(t)
    frameBytes -= f.byteLength
  }
}
function dropFrames(procId: number | null) {
  frames.clear()
  framesLoading.clear()
  frameBytes = 0
  framesFor = procId
}
let initing = false
const resuming = () => { try { return sessionStorage.getItem('qs-resume') === '1' } catch { return false } }

// One request in flight per stage; a new request cancels its own stage and everything downstream.
const VOX = 0, PROC = 1, MESH = 2
const inflight: (AbortController | null)[] = [null, null, null]
function flight(stage: number) {
  for (let s = stage; s < inflight.length; s++) inflight[s]?.abort()
  const c = new AbortController()
  inflight[stage] = c
  return c.signal
}

export const useStore = create<S>()((set, get) => {
  const counts: Record<string, number> = {}
  const busy = (k: string, v: boolean) => {
    counts[k] = Math.max(0, (counts[k] ?? 0) + (v ? 1 : -1))
    set((s) => ({ busy: { ...s.busy, [k]: counts[k] > 0 } }))
  }
  const fail = (e: unknown) => {
    if (e instanceof ApiError && e.quiet) return       // cancelled or superseded by a newer request
    const msg = e instanceof ApiError || e instanceof Error ? e.message : String(e)
    set({ error: msg })
    get().pushLog(msg, 'error')
  }
  // Loading another model clears the grid, result and mesh. With work that has not been exported, ask first;
  // the dialog runs the load on Replace Model. Otherwise load straight away.
  function guardSwap(go: () => Promise<void | undefined>): Promise<void> {
    const s = get()
    if (s.model && (s.proc || s.report) && !s.exported) { set({ swapAsk: () => { go() }, swapNew: false }); return Promise.resolve() }
    return go().then(() => undefined)
  }
  async function run<T>(k: string, fn: () => Promise<T>): Promise<T | undefined> {
    busy(k, true)
    set({ error: null })
    try {
      return await fn()
    } catch (e) {
      fail(e)
    } finally {
      busy(k, false)
    }
  }

  async function adoptModel(info: ModelInfo, chain = true) {
    try { sessionStorage.setItem('qs-resume', '1') } catch { /* private mode: always start fresh */ }
    clearEvolve()
    set({ model: info, up: info.up, grid: null, gridData: null, proc: null, procData: null, report: null, resultMesh: null, exported: null })
    // a model that brings a material is shown with it, and so is every step after
    if (info.material?.ready && get().shading !== 'wire') set({ shading: 'solid', matOn: true })
    const { mesh } = await api.modelMesh()
    set({ modelMesh: mesh })
    set({ step: 0 })
    // the workflow is walked by hand: the open step stays on Model while later steps run behind it
    if (chain) get().setFocus('model', `Opened ${info.builtin ? 'the test cup' : info.file}`, false)
    get().pushLog(`Model ${info.file} · ${info.faces.toLocaleString()} faces`)
    set({ stale: { vox: false, proc: false, mesh: false } })
    if (chain && get().auto) get().voxelize()
    else if (chain) get().pushLog('Waiting: voxelise the model when its settings are right')
  }

  async function adoptProcessed() {
    const { grid, meta } = await api.grid('processed')
    set({ procData: grid, proc: meta.proc ?? get().proc })
  }

  // ── Evolve ──
  function stopPlayer() {
    if (player) clearInterval(player)
    player = null
  }
  /** Forget the history (new model, new grid, another mode's result). */
  function clearEvolve() {
    stopPlayer()
    evolveEpoch++
    dropFrames(null)
    if (get().evolve !== EVOLVE_EMPTY) set({ evolve: EVOLVE_EMPTY })
  }
  /** One frame of the current history, from memory or the service. */
  function frame(turn: number): Promise<Uint8Array> {
    const have = frames.get(turn)
    if (have) {
      keepFrame(turn, have)                                // most recently used
      return Promise.resolve(have)
    }
    const pending = framesLoading.get(turn)
    if (pending) return pending
    const want = framesFor
    const p = api.nationsFrame(turn).then(({ meta, owner }) => {
      if (meta.proc_id !== want) throw new ApiError(409, 'The Evolve history on the service was replaced by a newer run.')
      if (framesFor === want) keepFrame(turn, owner)
      return owner
    }).finally(() => { if (framesLoading.get(turn) === p) framesLoading.delete(turn) })
    framesLoading.set(turn, p)
    return p
  }
  /** After an Evolve run: fetch its history and show the last turn. */
  async function loadEvolve(meta: ProcMeta) {
    stopPlayer()
    const epoch = ++evolveEpoch
    dropFrames(meta.proc_id)
    const turns = meta.nations?.turns ?? meta.subdiv?.turns ?? 0
    set({ evolve: { ...EVOLVE_EMPTY, turn: turns, turns, k: meta.nations?.k ?? meta.subdiv?.k ?? 0, procId: meta.proc_id, loading: true } })
    busy('evolve', true)
    try {
      const history = await api.nationsHistory()
      if (epoch !== evolveEpoch) return
      if (history.proc_id !== meta.proc_id) throw new ApiError(409, 'The Evolve history on the service was replaced by a newer run.', true)
      const last = history.turns.length - 1
      const owner = await frame(last)
      if (epoch !== evolveEpoch) return
      set({ evolve: { turn: last, turns: last, playing: false, owner, frameTurn: last, n: Math.round(Math.cbrt(owner.length)), history, k: history.k, procId: meta.proc_id, loading: false } })
      const alive = history.turns[last].size.filter((v) => v > 0).length
      get().pushLog(meta.mode === 'subdivide' ? `Subdivide ${meta.run} · ${history.k} regions · ${last} generations · ${meta.subdiv?.faces.toLocaleString()} faces`
        : `Evolve ${meta.run} · ${history.k} nations · ${last} turns · ${alive} alive at the end`)
    } catch (e) {
      if (epoch !== evolveEpoch) return
      set((s) => ({ evolve: { ...s.evolve, loading: false } }))
      if (e instanceof ApiError && e.status === 404) get().pushLog('The Evolve history is no longer on the service; run Evolve again', 'warn')
      else fail(e)
    } finally {
      busy('evolve', false)
    }
  }

  function watchJob(id: string) {
    get().cancelWatch()
    let version = -1
    const tick = async () => {
      try {
        const job = await api.job(id)
        set({ job })
        if (job.kind !== 'qrng' && job.version !== version && job.status === 'running') {
          version = job.version
          try {
            const { grid, meta } = await api.jobPreview(id)
            set({ procData: grid })
            // layer-tiled runs: the scan plane follows the real progress
            if (meta.frontier != null) {
              set({ slice: { axis: 'z', index: Math.max(0, meta.frontier - 1) } })
              if (get().focus.stage !== 'scan') get().setFocus('scan', `Atlas run ${job.run} · layer by layer`)
            }
          } catch { /* preview not ready */ }
        }
        if (job.status === 'done' && job.kind === 'qrng') {
          // the bytes are on this computer now: this history, and any later change of a setting, evolves from them
          if (job.pool) set({ pool: job.pool })
          if (job.meta) {
            const dice = job.meta.qrng
            set((s) => ({ proc: job.meta, stale: { ...s.stale, proc: false } }))
            loadEvolve(job.meta)
            await adoptProcessed()
            const from = dice ? `${dice.bytes.toLocaleString()} bytes from ${dice.device === 'qpu' ? dice.backend ?? 'a real chip' : "Atlas's simulator"}` : 'received'
            get().pushLog(`Random numbers for ${job.run}: ${from} · ${job.elapsed}s`)
            get().setFocus('evolve', `Evolved ${job.run} from Atlas's random numbers`)
            if (get().step < 2) set({ step: 2 })
            if (get().auto) get().buildMesh()
            else set((s) => ({ stale: { ...s.stale, mesh: !!s.resultMesh } }))
          } else if (job.stale) {
            get().pushLog('The grid changed while Atlas was measuring; the bytes are kept and can evolve the new grid', 'warn')
            if (get().auto) get().process()
            else set((s) => ({ stale: { ...s.stale, proc: true } }))
          }
          watching = null
          get().refreshAtlasJobs()
          return
        }
        if (job.status === 'done') {
          // the grid changed after the job finished (a later Voxelise): its result is no longer the one held
          if (job.meta && job.meta.grid_id !== get().grid?.grid_id) {
            get().pushLog('The grid changed after the Atlas run; run it again to apply the cached result', 'warn')
            watching = null
            return
          }
          if (job.meta) {
            set({ proc: job.meta })
            clearEvolve()
            await adoptProcessed()
            get().pushLog(`Atlas run ${job.run} done · ${job.tiles_total} tiles · ${job.elapsed}s`)
            if (get().focus.stage === 'scan' || get().focus.stage === 'quantum') get().setFocus('quantum', `Atlas run ${job.run} done`)
            get().buildMesh()
          }
          if (job.stale) get().pushLog('Grid changed during the run; result cached but not applied', 'warn')
          watching = null
          get().refreshAtlasJobs()
          return
        }
        if (job.status === 'failed') {
          get().pushLog(job.error ?? 'Atlas run failed', 'error')
          set({ error: job.error })
          watching = null
          return
        }
        if (job.note) get().pushLog(job.note, 'warn')
      } catch (e) {
        fail(e)
      }
      watching = setTimeout(tick, 2000)
    }
    tick()
  }

  return {
    step: -1,
    focus: { stage: 'model', why: '', follow: false, t: 0 },
    setFocus: (stage, why, follow = false) => {
      const f = get().focus
      if (f.stage === stage && f.why === why && f.follow === follow) return
      set({ focus: { stage, why, follow, t: Date.now() } })
    },
    meshTab: 'threshold',
    view: 'model',
    camera: HOME_CAM,
    slice: { axis: 'z', index: 16 },
    showSlice: false,
    hud: (() => {
      try {
        const kept = JSON.parse(localStorage.getItem('qs-hud') ?? '{}')
        // the tool shelf and navigation start off now; a browser that kept them on from before takes that once
        if (!localStorage.getItem('qs-hud-2')) { localStorage.setItem('qs-hud-2', '1'); delete kept.tools; delete kept.nav }
        return { ...HUD_DEFAULT, ...kept }
      } catch { return HUD_DEFAULT }
    })(),
    setHud: (p) => set((s) => {
      const hud = { ...s.hud, ...p }
      try { localStorage.setItem('qs-hud', JSON.stringify(hud)) } catch { /* per-viewer convenience only */ }
      return { hud }
    }),
    themePref: (() => { try { return (localStorage.getItem('qs-theme') as 'light' | 'dark' | null) ?? 'system' } catch { return 'system' } })(),
    theme: 'light',
    setTheme: (t) => {
      try { if (t === 'system') localStorage.removeItem('qs-theme'); else localStorage.setItem('qs-theme', t) } catch { /* per-viewer */ }
      if (t === 'system') delete document.documentElement.dataset.theme
      else document.documentElement.dataset.theme = t
      const dark = t === 'dark' || (t === 'system' && matchMedia('(prefers-color-scheme: dark)').matches)
      set({ themePref: t, theme: dark ? 'dark' : 'light' })
    },
    tool: 'probe',
    setTool: (t) => set({ tool: t }),
    shading: 'value',
    shade: (() => {
      const d = { tables: 'cubic', thickness: 0.9, mix: 1, light: 'studio' as const, backdrop: 'plain' as const, facets: false }
      try { return { ...d, ...JSON.parse(localStorage.getItem('qs-shade') ?? '{}') } } catch { return d }
    })(),
    setShading: (sh, opts) => set((s) => {
      const shade = { ...s.shade, ...opts }
      try { localStorage.setItem('qs-shade', JSON.stringify(shade)) } catch { /* per-viewer */ }
      return { shading: sh, shade }
    }),
    layers: {
      model: { visible: false, pickable: true }, voxels: { visible: false, pickable: true },
      processed: { visible: false, pickable: true }, result: { visible: false, pickable: true },
    },
    setLayer: (l, p) => set((s) => ({ layers: { ...s.layers, [l]: { ...s.layers[l], ...p } } })),
    runs: [],
    compose: (() => { try { return JSON.parse(localStorage.getItem('qs-compose') ?? 'null') ?? {} } catch { return {} } })(),
    setCompose: (p) => set((s) => {
      const compose = { ...s.compose, ...p }
      try { localStorage.setItem('qs-compose', JSON.stringify(compose)) } catch { /* per-viewer */ }
      return { compose }
    }),
    busy: {},
    error: null,
    log: [],

    key: null,
    keyOpen: false,
    swapAsk: null,
    swapNew: false,
    newWorkspace: () => {
      const clear = () => {
        stopPlayer(); clearEvolve()
        set({ model: null, modelMesh: null, grid: null, gridData: null, proc: null, procData: null, report: null, resultMesh: null, exported: null,
          step: 0, error: null, stale: { vox: false, proc: false, mesh: false } })
        try { sessionStorage.removeItem('qs-resume') } catch { /* private mode */ }
        get().pushLog('New workspace')
      }
      const s = get()
      if (s.model && (s.proc || s.report) && !s.exported) set({ swapAsk: clear, swapNew: true })
      else clear()
    },
    recent: [],

    model: null,
    modelMesh: null,
    up: '+z',

    vox: { n: 32, fill: 'holes', values: 'coverage', pad: 2 },
    grid: null,
    gridData: null,

    q: { mode: 'emulator', sigma: 1, strength: 0.3, reach: 0, style: 'x', axes: [0, 1, 2], shots: null, run: 'run1', tiling: 'cube', k: 12, turns: 60, spread: 4, grooves: false, source: 'local', device: 'emu', subK: 6, generations: 4, cells: 6, amount: 0.35, interp: 0.5, decay: 0.7, entangle: 0.5, blend: 0.4 },
    proc: null,
    procData: null,
    job: null,
    pool: null,
    atlasJobs: [],

    m: {
      method: 'threshold', level: 0.5, keep: 'largest', smooth: 8, height: 90, refine: 1, amount: 2,
      field: 'threshold' as Field, vfilter: 'none' as VFilter, vwidth: 1, grow: 0, close: 0,
    },
    report: null,
    resultMesh: null,
    exported: null,
    ex: { formats: ['stl'], material: true, sidecar: true },
    setEx: (p) => set((s) => ({ ex: { ...s.ex, ...p } })),

    set: (p) => set(p),
    pushLog: (text, level = 'info') => set((s) => ({ log: [...s.log.slice(-799), { t: Date.now(), text, level }] })),

    init: async () => {
      if (initing) return
      initing = true
      await run('init', async () => {
        const st = await api.state()
        set({ key: st.key })
        get().refreshRecent()
        // A fresh tab starts empty, as on another computer. Only a reload of a tab that was already
        // working (or a run still going on Atlas) picks up the model the service holds.
        if (st.model && (resuming() || st.job)) {
          await adoptModel(st.model, false)
          if (st.grid) {
            set({ grid: st.grid, vox: { n: st.grid.n, fill: st.grid.fill, values: st.grid.values, pad: st.grid.pad } })
            const { grid } = await api.grid('input')
            set({ gridData: grid, step: 1, slice: { axis: 'z', index: Math.floor(grid.n / 2) } })
          }
          if (st.processed) {
            const evolved = st.processed.mode === 'nations'
            const subdivided = st.processed.mode === 'subdivide'
            // Evolve keeps its growth reach (%) under `reach`; ours is `spread`, and q.reach stays the blur's
            const raw = st.processed.params as Partial<S['q']> & { axes?: number[] | null }
            const sp = raw as Record<string, unknown>
            const pp = subdivided
              ? Object.fromEntries(Object.entries({ subK: sp.k, generations: sp.generations, cells: sp.cells, amount: sp.amount, interp: sp.interp, decay: sp.decay, entangle: sp.entangle, blend: sp.blend, source: raw.source ?? 'local', device: raw.device }).filter(([, v]) => v != null))
              : evolved
              ? Object.fromEntries(Object.entries({ k: raw.k, turns: raw.turns, spread: raw.reach, grooves: raw.grooves, source: raw.source ?? 'local', device: raw.device }).filter(([, v]) => v != null))
              : raw
            set((s) => ({
              proc: st.processed,
              q: { ...s.q, ...pp, axes: (evolved || subdivided ? s.q.axes : raw.axes) ?? [0, 1, 2], mode: st.processed!.mode, run: st.processed!.run, tiling: st.processed!.tiles?.mode ?? s.q.tiling },
            }))
            if (st.processed.qrng && st.processed.job_id) set({ pool: st.processed.job_id })
            await adoptProcessed()
            set({ step: 2 })
            if (evolved || subdivided) loadEvolve(st.processed)
          }
          // land where the work was: Evolve's history, or the furthest stage the service has
          get().setFocus(hasHistory(st.processed?.mode) ? 'evolve' : st.processed ? 'mesh' : st.grid ? 'voxels' : 'model', 'Picked up where you left off', true)
          // run only the steps the service doesn't already have (when steps run by themselves)
          if (!get().auto) { if (st.processed) get().buildMesh() }
          else if (!st.grid) get().voxelize()
          else if (!st.processed) get().process(get().q.mode === 'atlas' ? { cachedOnly: true } : undefined)
          else get().buildMesh()
        }
        if (st.job) watchJob(st.job.job_id)
      })
      initing = false
    },

    goStep: (s) => {
      const st = get()
      if (s >= 1 && !st.model) return
      if (s >= 2 && !st.grid) return
      if (s >= 3 && !st.proc) return
      set({ step: s })
      get().setFocus((['model', 'model', 'voxels', hasHistory(st.proc?.mode) ? 'evolve' : 'quantum', 'mesh'] as Stage[])[s + 1], 'Opened the step')
      if (s === 3 && !st.resultMesh) get().buildMesh()
    },
    setView: (v) => set({ view: v }),     // internal: the view follows the focus (see the subscription below)
    setCamera: (c) => set({ camera: c }),
    setSlice: (p) => set((s) => ({ slice: { ...s.slice, ...p } })),
    sliceColor: (() => {
      try { const v = localStorage.getItem('qs-slice-color'); return v === 'grey' || v === 'heat' || v === 'diffusion' || v === 'nations' ? v : 'auto' } catch { return 'auto' }
    })(),
    sliceOf: (() => {
      try { const v = localStorage.getItem('qs-slice-of'); return v === 'voxels' || v === 'result' || v === 'mesh' ? v : 'auto' } catch { return 'auto' }
    })(),
    setSliceOf: (v) => {
      try { localStorage.setItem('qs-slice-of', v) } catch { /* per-viewer */ }
      set({ sliceOf: v })
    },
    setSliceColor: (c) => {
      try { localStorage.setItem('qs-slice-color', c) } catch { /* per-viewer */ }
      set({ sliceColor: c })
    },
    auto: (() => { try { return localStorage.getItem('qs-auto') === '1' } catch { return false } })(),
    matOn: true,
    setMatOn: (v) => set({ matOn: v }),
    setAuto: (v) => {
      try { localStorage.setItem('qs-auto', v ? '1' : '0') } catch { /* per-viewer */ }
      set({ auto: v })
    },
    stale: { vox: false, proc: false, mesh: false },
    goHome: () => {
      try { sessionStorage.removeItem('qs-resume') } catch { /* private mode */ }
      clearEvolve()
      set({
        model: null, modelMesh: null, grid: null, gridData: null, proc: null, procData: null, report: null, resultMesh: null,
        exported: null, step: 0, evolveSel: null, stale: { vox: false, proc: false, mesh: false },
      })
      get().setFocus('model', 'Back at the start', true)
      get().pushLog('Back at the start')
      get().refreshRecent()
    },
    runAll: async () => {
      const g = get
      if (!g().model) return
      if (!g().grid || g().stale.vox) await g().voxelize()
      if (!g().grid) return
      if (!g().proc || g().stale.proc) await g().process(g().q.mode === 'atlas' ? { cachedOnly: true } : undefined)
      if (g().proc && (!g().resultMesh || g().stale.mesh)) await g().buildMesh()
    },

    refreshRecent: async () => {
      try {
        set({ recent: await api.models() })
      } catch { /* list is optional */ }
    },
    useTestCup: () => run('model', async () => { get().setAuto(true); await adoptModel(await api.testCup()) }),
    openRecent: (name) => guardSwap(() => run('model', async () => { await adoptModel(await api.openModel(name, get().up)) })),
    upload: (f, up) => guardSwap(() => run('model', async () => {
      if (up) set({ up })
      await adoptModel(await api.upload(f, up ?? get().up))
      get().refreshRecent()
    })),
    setUp: (up) => run('model', async () => {
      set({ up })
      get().setFocus('model', `Up axis ${up}`)
      if (get().model) await adoptModel(await api.orient(up))
    }),

    setVox: (p) => {
      set((s) => ({ vox: { ...s.vox, ...p } }))
      if (get().model) get().setFocus('voxels', why(VOX_WHY, p))
      if (get().model && get().auto) debounce('vox', 250, () => get().voxelize())
      else if (get().grid) set((s) => ({ stale: { ...s.stale, vox: true } }))
    },
    voxelize: () => run('vox', async () => {
      const t = ticket('vox')
      const signal = flight(VOX)
      const info = await api.voxelize(get().vox, signal)
      const { grid } = await api.grid('input', signal)
      if (!current('vox', t)) return
      const st = get()
      clearEvolve()
      set({
        grid: info, gridData: grid, proc: null, procData: null, report: null, resultMesh: null,
        slice: { axis: st.slice.axis, index: Math.min(st.slice.index, grid.n - 1) || Math.floor(grid.n / 2) },
      })
      set({ step: Math.max(st.step, 1) as Step })
      get().pushLog(`Voxelised ${info.n}³ · ${info.solid.toLocaleString()} solid cells`)
      set((s) => ({ stale: { ...s.stale, vox: false } }))
      if (get().focus.follow) get().setFocus('voxels', `Voxelised ${info.n}³`, true)
      // Atlas waits for an explicit submit; it may still find a cached result for these settings
      if (get().auto) get().process(get().q.mode === 'atlas' ? { cachedOnly: true } : undefined)
    }),

    setQ: (p) => {
      set((s) => ({ q: { ...s.q, ...p } }))
      const { q, proc } = get()
      if (get().grid) get().setFocus(hasHistory(q.mode) ? 'evolve' : 'quantum', why(Q_WHY, p))
      // Local modes update live as the dials turn; Atlas waits for an explicit submit
      // Evolve computes a whole history: wait a little longer for the slider to settle
      if (get().grid && get().auto) debounce('proc', hasHistory(q.mode) ? 400 : 120, () => get().process(q.mode === 'atlas' ? { cachedOnly: true } : undefined))
      else if (get().grid) set((s) => ({ stale: { ...s.stale, proc: true } }))
      else if (proc) set({ proc: null })
    },
    process: (opts) => run('proc', async () => {
      const { q, grid } = get()
      if (!grid) return
      // Evolve with Atlas's random numbers: only its own Run asks Atlas for a pool of bytes (that is what
      // costs credits). With a pool on this computer, every other run evolves from it and asks nothing.
      const dice = hasHistory(q.mode) && q.source === 'qrng'
      const mode = dice ? q.mode : opts?.submit || opts?.cachedOnly ? 'atlas' : q.mode
      if (mode === 'atlas' && !opts?.submit && !opts?.cachedOnly) return
      const pool = dice && !opts?.submit ? get().pool : null
      if (dice && !opts?.submit && !pool) return
      const t = ticket('proc')
      const signal = opts?.submit ? undefined : flight(PROC)
      let res: Awaited<ReturnType<typeof api.process>>
      if (IN_BROWSER && opts?.submit) get().pushLog('Running on Atlas: the result comes back when every tile is done, usually within a few minutes')
      try {
        res = await api.process({ ...q, sub_k: q.subK, mode, shots: q.shots || null, cached_only: dice ? undefined : opts?.cachedOnly, ...(pool ? { qrng_job: pool } : {}) }, signal)
      } catch (e) {
        if (pool && e instanceof ApiError && e.status === 404) set({ pool: null })    // those bytes are gone: the next Run on Atlas asks for new ones
        throw e
      }
      if (!current('proc', t)) return
      if (res.status === 'missing') {
        clearEvolve()
        set({ proc: null, procData: null, resultMesh: null, report: null })
        return
      }
      if ('job_id' in res && res.status === 'failed') throw new ApiError(0, res.error ?? 'Atlas run failed')
      if ('job_id' in res && res.status === 'running') {
        set({ job: res })
        if (res.kind === 'qrng') {
          get().setFocus('evolve', `Asked Atlas for the random numbers of ${res.run}`)
          get().pushLog(`Asked Atlas (comet-qrng-v1, ${q.device === 'qpu' ? 'real chip' : 'simulator'}) for the random numbers of ${res.run}`)
        } else {
          get().setFocus('quantum', `Submitted ${res.run} to Atlas`)
          get().pushLog(`Submitted ${res.run} to Atlas · ${res.tiles_total} tiles`)
        }
        watchJob(res.job_id)
        return
      }
      if (res.status === 'done' && 'meta' in res && res.meta) {
        const mt = res.meta, pp = mt.params as { strength?: number; reach?: number; k?: number; turns?: number }
        const evolved = hasHistory(mt.mode)
        const sub = mt.mode === 'subdivide' ? mt.subdiv : undefined
        set((st) => ({ proc: mt, runs: st.runs.some((r) => r.id === mt.proc_id) ? st.runs : [...st.runs.slice(-39), {
          id: mt.proc_id,
          label: sub ? `${mt.run} · subdivide · ${sub.k} regions · ${sub.generations} generations`
            : evolved ? `${mt.run} · evolve · ${pp.k} nations · ${mt.nations?.turns ?? pp.turns} turns`
            : `${mt.run} · ${mt.mode === 'emulator' ? 'emulation' : mt.mode}${pp.strength != null ? ` · s ${pp.strength}` : ''}`,
          // Evolve's params.reach is its growth reach in %, not the blur's reach
          mode: mt.mode, strength: evolved ? 0 : pp.strength ?? 0, reach: evolved ? 0 : pp.reach ?? 0, t: Date.now(),
        }] }))
        if (mt.qrng && mt.job_id) set({ pool: mt.job_id })
        if (evolved) loadEvolve(mt)
        else clearEvolve()
        await adoptProcessed()
        if (!current('proc', t)) return
        // following a new model: Evolve stops on its history (that is the result to look at); other modes go on to the mesh
        if (get().focus.follow) get().setFocus(evolved ? 'evolve' : 'quantum', sub ? `Subdivided ${sub.generations} generations` : evolved ? `Evolved ${pp.k} nations` : `${mt.mode === 'emulator' ? 'Emulation' : mt.mode} done`, !evolved)
        if (get().step < 2) set({ step: 2 })
        if (res.meta.cached) get().pushLog(`${MODE_NAME[res.meta.mode] ?? res.meta.mode} result for ${res.meta.run} read from cache`)
        set((s) => ({ stale: { ...s.stale, proc: false } }))
        if (get().auto) debounce('mesh', 150, () => get().buildMesh())
        else set((s) => ({ stale: { ...s.stale, mesh: !!s.resultMesh } }))
      }
    }),
    evolve: EVOLVE_EMPTY,
    evolveSel: null,
    setEvolveSel: (i) => set({ evolveSel: i }),
    setTurn: async (t) => {
      const ev = get().evolve
      if (!ev.history) return
      const turn = Math.max(0, Math.min(ev.turns, Math.round(t)))
      const epoch = evolveEpoch
      if (turn !== ev.turn) set((s) => ({ evolve: { ...s.evolve, turn } }))
      if (get().focus.stage !== 'evolve') get().setFocus('evolve', `Turn ${turn}`)
      try {
        const owner = await frame(turn)
        // only the latest request lands
        if (epoch !== evolveEpoch || get().evolve.turn !== turn) return
        set((s) => ({ evolve: { ...s.evolve, owner, frameTurn: turn } }))
      } catch (e) {
        if (epoch !== evolveEpoch) return
        get().pause()
        if (e instanceof ApiError && (e.status === 404 || e.status === 409)) get().pushLog('The Evolve history on the service was replaced; run Evolve again to play it', 'warn')
        else fail(e)
      }
    },
    play: (tps = TURNS_PER_SECOND) => {
      const ev = get().evolve
      if (!ev.history || ev.turns < 1) return
      stopPlayer()
      if (ev.turn >= ev.turns) get().setTurn(0)
      set((s) => ({ evolve: { ...s.evolve, playing: true } }))
      get().setFocus('evolve', 'Playing the turns')
      player = setInterval(() => {
        const e = get().evolve
        if (!e.playing || !e.history) { get().pause(); return }
        if (e.frameTurn !== e.turn) return                  // still waiting for this frame: hold, don't skip
        if (e.turn >= e.turns) { get().pause(); return }
        get().setTurn(e.turn + 1)
        for (let k = 2; k <= 4 && e.turn + k <= e.turns; k++) frame(e.turn + k).catch(() => { /* reported when shown */ })
      }, 1000 / Math.max(0.5, tps))
    },
    pause: () => {
      stopPlayer()
      if (get().evolve.playing) set((s) => ({ evolve: { ...s.evolve, playing: false } }))
    },
    morph: (() => {
      try { const v = localStorage.getItem('qs-morph'); return v === 'off' || v === 'long' ? v : 'short' } catch { return 'short' }
    })(),
    setMorph: (m) => {
      try { localStorage.setItem('qs-morph', m) } catch { /* per-viewer */ }
      set({ morph: m })
    },

    cancelWatch: () => {
      if (watching) clearTimeout(watching)
      watching = null
    },
    refreshAtlasJobs: async () => {
      if (!get().key?.set) return
      try {
        set({ atlasJobs: (await api.atlasJobs(30)).jobs })
      } catch { /* the panel is optional */ }
    },

    setM: (p) => {
      set((s) => ({ m: { ...s.m, ...p } }))
      if (get().proc) get().setFocus('mesh', why(M_WHY, p))
      if (get().auto) debounce('mesh', 200, () => get().buildMesh())
      else if (get().proc) set((s) => ({ stale: { ...s.stale, mesh: true } }))
    },
    buildMesh: () => run('mesh', async () => {
      if (!get().proc) return
      const t = ticket('mesh')
      const { report, mesh } = await api.mesh(get().m, flight(MESH))
      if (!current('mesh', t)) return
      set((s) => ({ report, resultMesh: mesh, step: 3, stale: { ...s.stale, mesh: false } }))
      if (get().focus.follow) get().setFocus('mesh', `Surface · ${report.faces.toLocaleString()} faces`)
    }),
    exportStl: () => run('export', async () => {
      const { resultMesh, report, model } = get()
      if (IN_BROWSER) {
        // the website: the STL is the mesh on screen, saved straight to the visitor's downloads
        if (!resultMesh || !report) return
        const file = `${(model?.file ?? 'sculpture').replace(/\.[^.]+$/, '')}-quantum.stl`
        const a = Object.assign(document.createElement('a'), { href: keepFile(file, stlOf(resultMesh)), download: file })
        a.click()
        set({ exported: { file, folder: 'Downloads', report } })
        get().pushLog(`Saved ${file}`)
        return
      }
      const res = await api.export({ ...get().m, ...get().ex })
      set({ exported: res })
      get().setFocus('mesh', `Exported ${res.file}`)
      get().pushLog(`Exported ${(res.files ?? [res.file]).map((f) => `${res.folder}/${f}`).join(', ')}`)
    }),

    saveKey: (k) => run('key', async () => {
      set({ key: await api.setKey(k) })
      get().pushLog('API key saved')
    }),
    testKey: async () => {
      const ok = await run('keytest', async () => (await api.testKey()).ok)
      return !!ok
    },
    clearKey: () => run('key', async () => set({ key: await api.clearKey() })),
  }
})

// The workspace view is never picked by hand: it is the focus's view, or the nearest one that exists yet.
useStore.subscribe((s) => {
  const v = viewFor(s.focus.stage, s)
  if (v !== s.view) useStore.setState({ view: v })
})
