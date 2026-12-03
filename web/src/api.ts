// Typed client for Peiyan's Flask service (app/server.py). Every route is documented there.
import type { Grid } from './qs/grid'
import { en } from './i18n'
import { IN_BROWSER, engineFetch } from './engine'
import { savedFile } from './stl'

export type UpAxis = '+z' | '-z' | '+y' | '-y' | '+x' | '-x'
export type Fill = 'holes' | 'capped' | 'none'
export type Values = 'coverage' | 'binary'
/** 'nations' is Evolve (app/nations.py): regions of the model as nations, one qubit each. */
export type Mode = 'gaussian' | 'emulator' | 'atlas' | 'nations' | 'subdivide'
/** Modes whose result is a history played step by step: Evolve's turns, Subdivide's generations. */
export const hasHistory = (mode: string | null | undefined): boolean => mode === 'nations' || mode === 'subdivide'
/** Subdivide (app/subdivide.py): what the whole run made. */
export interface SubdivSummary { k: number; generations: number; turns: number; cage_faces: number; faces: number; grown: number; carved: number; start: number; end: number }
export type SubdivAsk = 'face' | 'edge' | 'vertex'
export interface SubdivWeights { face: number; edge: number; vertex: number; w1: number; w2: number }
export type Tiling = 'cube' | 'layers'
export type Field = 'threshold' | 'difference' | 'gradient'
export type VFilter = 'none' | 'gaussian' | 'mean' | 'median' | 'curvature'

export interface ModelInfo {
  name: string
  file: string
  builtin: boolean
  up: UpAxis
  model_id: number
  faces: number
  vertices: number
  extents: [number, number, number]
  watertight: boolean
  lying: 'X' | 'Y' | null
  /** Texture maps that came with an asset pack (Material, Beta). `ready`: base colour and UVs are there. */
  material?: { ready: boolean; maps: { kind: string; label: string; used: boolean }[] } | null
}

/** A colour per cell, sRGB bytes, n³ × 3 (x, then y, then z). */
export interface ColourGrid { n: number; data: Uint8Array }

export interface TileSummary { jobs: number; shape: [number, number, number]; total: number }

export interface GridInfo {
  grid_id: number
  n: number
  solid: number
  total: number
  transform: number[][]
  voxel_size: number
  /** The box that holds every solid cell, [from, to) per axis; null when nothing is solid. */
  box: [number, number][] | null
  /** Evolve runs when its world (the box plus room to grow) has no more cells than this. */
  nations_max_cells: number
  tiles: Record<Tiling, TileSummary>
  pad: number
  fill: Fill
  values: Values
}

export interface ProcMeta {
  mode: Mode
  run: string
  params: Record<string, unknown>
  cached: boolean
  job_id: string | null
  tiles: { mode: Tiling; shape?: number[]; jobs: number; cached?: number; total?: number } | null
  seconds?: number
  proc_id: number
  grid_id: number
  min: number
  max: number
  /** Evolve only: what happened over the whole history. */
  nations?: NationsSummary
  /** Subdivide only. */
  subdiv?: SubdivSummary
  /** Evolve with random numbers from Atlas (comet-qrng-v1): where the bytes came from and how many were used. */
  qrng?: QrngSummary
}

export interface KeyStatus { set: boolean; source: 'saved' | 'env' | null; hint: string; base: string; official: boolean }

export interface JobView {
  job_id: string
  /** 'blur': the grid goes to blur-core in tiles. 'qrng': Evolve asks comet-qrng-v1 for a pool of random bytes. */
  kind?: 'blur' | 'qrng'
  /** qrng: the Atlas job whose bytes are now kept on this computer; evolving from them again asks nothing of Atlas. */
  pool?: string | null
  status: 'running' | 'done' | 'failed'
  atlas_status: string
  run: string
  params: Record<string, unknown>
  tiling: Tiling
  elapsed: number
  error: string | null
  meta: ProcMeta | null
  stale: boolean
  note: string | null
  tiles_total: number
  tiles_done: number
  tiles_cached: number
  tile_shape: number[]
  version: number
  /** Layer-tiled runs: height up to which every slab has come back. */
  frontier: number | null
}

export interface MeshReport {
  /** Voxel steps left out because they would have erased the shape (walls thinner than the step). */
  skipped?: ('smooth' | 'close' | 'grow')[]
  extents: [number, number, number]
  watertight: boolean
  faces: number
  parts: number
  voxel_mm: number
  volume_cm3?: number
  total_parts: number
  level: number
  keep: 'largest' | 'all'
  smooth: number
  height: number
  method: 'threshold' | 'advect'
  refine: number
  amount: number
  field: Field
  vfilter: VFilter
  vwidth: number
  grow: number
  close: number
  proc_id: number
  fine_voxel_mm: number
}

/** `uv` is there when the model carries a material: one UV per vertex, the vertices split along the UV seams. */
export interface MeshData { vertices: Float32Array; faces: Uint32Array; uv?: Float32Array }

export interface AtlasJobRow {
  job_id: string
  engine: string
  status: string
  created_at: string
  updated_at: string
  mine: boolean | null
  progress: string | null
  local: { run: string; tile: number[]; shape: number[]; params: Record<string, unknown>; seconds: number } | null
}

export class ApiError extends Error {
  status: number
  /** Nothing to tell the user: cancelled by a newer request from this page, or superseded on the service. */
  quiet: boolean
  constructor(status: number, message: string, quiet = false) {
    super(message)
    this.status = status
    this.quiet = quiet
  }
}

/** One id per tab: the service stops a computation when the same page sends a newer request for that stage. */
const CLIENT = (() => {
  const fresh = Math.random().toString(36).slice(2, 12)
  try {
    const kept = sessionStorage.getItem('quantum-sculptor-client') ?? fresh
    sessionStorage.setItem('quantum-sculptor-client', kept)
    return kept
  } catch {
    return fresh
  }
})()

export interface NetEvent { method: string; path: string; status: number; ms: number; quiet?: boolean }
const netListeners = new Set<(e: NetEvent) => void>()
/** Every request, for the runtime terminal. */
export const onNet = (fn: (e: NetEvent) => void) => {
  netListeners.add(fn)
  return () => { netListeners.delete(fn) }
}

let boot: string | null = null
const bootListeners = new Set<() => void>()
/** Called when the service restarts (its in-memory model and grids are gone). */
export const onRestart = (fn: () => void) => {
  bootListeners.add(fn)
  return () => { bootListeners.delete(fn) }
}

async function request(path: string, init?: RequestInit): Promise<Response> {
  const t0 = performance.now()
  const method = init?.method ?? 'GET'
  let res: Response
  try {
    const req = { ...init, headers: { ...(init?.headers as Record<string, string>), 'X-Client': CLIENT } }
    res = IN_BROWSER ? await engineFetch(path, req) : await fetch(path, req)
  } catch (e) {
    const cancelled = e instanceof DOMException && e.name === 'AbortError'
    netListeners.forEach((fn) => fn({ method, path, status: 0, ms: performance.now() - t0, quiet: cancelled }))
    throw new ApiError(0, cancelled ? 'Cancelled.' : 'Cannot reach the local service. Check that it is running, then reload.', cancelled)
  }
  netListeners.forEach((fn) => fn({ method, path, status: res.status, ms: performance.now() - t0 }))
  const b = res.headers.get('X-Boot')
  if (b) {
    if (boot && b !== boot) bootListeners.forEach((fn) => fn())
    boot = b
  }
  if (!res.ok) {
    let msg = res.statusText, superseded = false
    try {
      const data = await res.json()
      msg = data.error ?? msg
      superseded = !!data.superseded
    } catch { /* not JSON */ }
    throw new ApiError(res.status, superseded ? 'Superseded by a newer request.' : en(msg), superseded)
  }
  return res
}

const post = (data?: unknown, signal?: AbortSignal): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(data ?? {}),
  signal,
})
const getJSON = async <T>(path: string, signal?: AbortSignal) => (await request(path, signal ? { signal } : undefined)).json() as Promise<T>
const postJSON = async <T>(path: string, data?: unknown, signal?: AbortSignal) => (await request(path, post(data, signal))).json() as Promise<T>

async function binary<M>(path: string, init?: RequestInit) {
  const res = await request(path, init)
  return { meta: JSON.parse(res.headers.get('X-Meta') || '{}') as M, buffer: await res.arrayBuffer() }
}

function decodeMesh(buffer: ArrayBuffer, uv = false): MeshData {
  const head = new DataView(buffer)
  const nv = head.getUint32(0, true), nf = head.getUint32(4, true)
  const faces = 8 + nv * (uv ? 20 : 12)
  return {
    vertices: new Float32Array(buffer, 8, nv * 3),
    faces: new Uint32Array(buffer, faces, nf * 3),
    ...(uv ? { uv: new Float32Array(buffer, 8 + nv * 12, nv * 2) } : {}),
  }
}

/** The service sends only the occupied box, one byte per cell; expand back to n³. */
async function compactGrid<M extends { n: number; box: [number, number][] }>(path: string, signal?: AbortSignal) {
  const { meta, buffer } = await binary<M>(`${path}?compact=1`, { signal })
  const n = meta.n, n2 = n * n
  const data = new Float32Array(n * n2)
  const bytes = new Uint8Array(buffer)
  const [[x0, x1], [y0, y1], [z0, z1]] = meta.box
  let i = 0
  for (let x = x0; x < x1; x++)
    for (let y = y0; y < y1; y++) {
      const row = x * n2 + y * n
      for (let z = z0; z < z1; z++) data[row + z] = bytes[i++] / 255
    }
  return { grid: { n, data } as Grid, meta }
}

export interface VoxelizeParams { n: number; pad: number; fill: Fill; values: Values }
export interface ProcessParams {
  mode: Mode
  run: string
  tiling: Tiling
  sigma?: number
  strength: number
  style: string
  reach: number
  axes: number[]
  shots: number | null
  cached_only?: boolean
  /** Evolve: nations at the start (2–16), turns (1–300), growth reach in % of the grid edge (0–10), grooves on the final borders. */
  k?: number
  turns?: number
  spread?: number
  grooves?: boolean
  /** Evolve's random numbers: this machine's seeded generator, or a pool of bytes from Atlas (comet-qrng-v1). */
  source?: 'local' | 'qrng'
  /** qrng: measured on Atlas's simulator or on a real IBM processor. */
  device?: 'emu' | 'qpu'
  /** qrng: evolve from the pool this Atlas job returned (kept on this computer) instead of asking for a new one. */
  qrng_job?: string
  /** Subdivide: regions (qubits), generations, cage cells across, extrusion amount, interpolation, decay per generation, entanglement, blend between regions. */
  sub_k?: number
  generations?: number
  cells?: number
  amount?: number
  interp?: number
  decay?: number
  entangle?: number
  blend?: number
}
export type ExportFormat = 'stl' | 'obj' | 'ply' | 'glb'
/** What Export writes: the file formats, the colour of a material where the format holds it, and the settings file. */
export interface ExportOptions { formats: ExportFormat[]; material: boolean; sidecar: boolean }
export interface MeshParams {
  method: 'threshold' | 'advect'
  level: number
  keep: 'largest' | 'all'
  smooth: number
  height: number
  refine: number
  amount: number
  field: Field
  vfilter: VFilter
  vwidth: number
  grow: number
  close: number
}

export const api = {
  state: () =>
    getJSON<{ model: ModelInfo | null; grid: GridInfo | null; processed: ProcMeta | null; key: KeyStatus; job: JobView | null }>('/api/state'),

  key: () => getJSON<KeyStatus>('/api/key'),
  setKey: (key: string) => postJSON<KeyStatus>('/api/key', { key }),
  clearKey: async () => (await request('/api/key', { method: 'DELETE' })).json() as Promise<KeyStatus>,
  testKey: () => postJSON<{ ok: true }>('/api/key/test'),
  /** Write a composition into the repo as the Default (web/src/hud/defaultComposition.json); returns its new rev. */
  // publishing writes into the repository, which only the service on this computer can do: developing
  // with the in-browser engine, it still goes to that service (the dev server runs it and proxies /api)
  publishDefault: async (c: unknown) => {
    if (!IN_BROWSER || !import.meta.env.DEV) return postJSON<{ rev: number; file: string }>('/api/default-composition', c)
    const res = await fetch('/api/default-composition', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Client': CLIENT }, body: JSON.stringify(c) })
    if (!res.ok) throw new ApiError(res.status, (await res.json().catch(() => ({ error: res.statusText }))).error ?? 'Not published')
    return res.json() as Promise<{ rev: number; file: string }>
  },

  models: () => getJSON<{ name: string; mb: number }[]>('/api/models'),
  testCup: () => postJSON<ModelInfo>('/api/model/test-cup'),
  openModel: (name: string, up: UpAxis) => postJSON<ModelInfo>('/api/model/open', { name, up }),
  orient: (up: UpAxis) => postJSON<ModelInfo>('/api/model/orient', { up }),
  upload: async (file: File, up: UpAxis) => {
    const form = new FormData()
    form.append('file', file)
    form.append('up', up)
    return (await request('/api/model/upload', { method: 'POST', body: form })).json() as Promise<ModelInfo>
  },
  modelMesh: async () => {
    const { meta, buffer } = await binary<{ model_id: number; uv?: boolean }>('/api/model/mesh?uv=1')
    return { meta, mesh: decodeMesh(buffer, !!meta.uv) }
  },
  /** The base colour map of the model's material, as an image. */
  texture: async (): Promise<Blob> => (await request('/api/material/texture')).blob(),

  material: async (which: 'input' | 'processed', n?: number): Promise<ColourGrid> => {
    const { meta, buffer } = await binary<{ n: number }>(`/api/material/${which}${n ? `?n=${n}` : ''}`)
    return { n: meta.n, data: new Uint8Array(buffer) }
  },

  voxelize: (p: VoxelizeParams, signal?: AbortSignal) => postJSON<GridInfo>('/api/voxelize', p, signal),
  grid: (which: 'input' | 'processed', signal?: AbortSignal) =>
    compactGrid<{ n: number; box: [number, number][]; grid_id: number; proc?: ProcMeta }>(`/api/grid/${which}`, signal),

  process: (p: ProcessParams, signal?: AbortSignal) =>
    postJSON<{ status: 'done'; meta: ProcMeta } | { status: 'missing' } | JobView>('/api/process', p, signal),
  job: async (id: string) => {
    const j = await getJSON<JobView>(`/api/process/${id}`)
    return { ...j, error: j.error && en(j.error), note: j.note && en(j.note) }
  },
  jobPreview: (id: string) => compactGrid<{ n: number; box: [number, number][]; version: number; frontier: number | null }>(`/api/process/${id}/preview`),

  atlasJobs: (limit = 50, cursor?: string) =>
    getJSON<{ jobs: AtlasJobRow[]; next_cursor: string | null }>(
      `/api/atlas/jobs?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`),

  mesh: async (p: MeshParams, signal?: AbortSignal) => {
    const { meta, buffer } = await binary<MeshReport>('/api/mesh', post(p, signal))
    return { report: meta, mesh: decodeMesh(buffer) }
  },
  export: (p: MeshParams & Partial<ExportOptions>) => postJSON<{ file: string; files?: string[]; folder: string; report: MeshReport; painted?: string | null }>('/api/export', p),
  downloadUrl: (file: string) => (IN_BROWSER && savedFile(file)) || `/api/download/${encodeURIComponent(file)}`,

  /** Evolve: the territory at the end of `turn` (0 = founding), expanded to n³ bytes of owner + 1 (0 = empty). */
  nationsFrame: async (turn: number, signal?: AbortSignal) => {
    const { meta, buffer } = await binary<NationsFrameMeta>(`/api/nations/frame/${turn}`, { signal })
    return { meta, owner: expandOwners(meta, new Uint8Array(buffer)) }
  },
  /** Evolve: the whole history, one record per turn (record 0 is the founding). */
  nationsHistory: (signal?: AbortSignal) => getJSON<NationsHistory>('/api/nations/history', signal),
}

// ── Evolve (app/nations.py, /api/nations/*) ──────────────────────────────────────────────────────

export type NationAsk = 'attack' | 'defend' | 'explore'
/** What a nation did: yes → attack / fortify / grow, no → flee / split / wither; waver = could not split. */
export type NationAction = 'attack' | 'fortify' | 'grow' | 'flee' | 'split' | 'wither' | 'waver'
export type DeathCause = 'conquered' | 'withered' | 'war' | 'fled' | 'gone'

/** Events in a turn. Numbers are nation ids (0-based). */
export type NationEvent =
  | { type: 'war'; who: number; whom: number }                  // attacked each other: both fronts gone, a crack
  | { type: 'breach'; who: number[]; whom: number }             // two or more broke a defending nation
  | { type: 'annex'; who: number; whom: number }                // whom had too little left and was taken whole
  | { type: 'split'; who: number; whom: number }                // whom (new) broke away from who
  | { type: 'death'; who: number; cause: DeathCause; by: number[] | null }
  | { type: 'exile'; who: number }                              // fled out of contact: left the continent
  | { type: 'ally'; who: number; whom: number }                 // tie rose to 0.5 or more
  | { type: 'rift'; who: number; whom: number }                 // tie fell below 0.5

/** One turn. Per-nation arrays are indexed by nation id and are as long as the nations that exist by
 *  then (it grows when nations split); null where the nation was not alive this turn. */
export interface NationTurn {
  turn: number
  /** Voxels held at the end of the turn (0 = gone). */
  size: number[]
  /** Not on the founding record (turn 0). */
  asked?: (NationAsk | SubdivAsk | null)[]
  /** Subdivide: the weights each region's measurement gave this generation. */
  weights?: SubdivWeights[]
  /** Chance of answering yes before the measurement. */
  odds?: (number | null)[]
  said?: (boolean | null)[]
  action: (NationAction | null)[]
  /** Length of the nation's own Bloch vector: below 1 it is entangled with others. */
  certainty?: (number | null)[]
  /** [attacker, target] this turn. */
  attacks: [number, number][]
  /** [i, j, strength 0..1] between living nations; 0.5 and above is an alliance. */
  ties: [number, number, number][]
  /** [i, j] pairs that share a border at the end of the turn. */
  borders: [number, number][]
  /** Centre of each nation in box coordinates, null once gone. */
  home: ([number, number, number] | null)[]
  /** Nations that have left the continent (so far). */
  exiled: number[]
  events: NationEvent[]
  wars?: [number, number][]
  broken?: number[]
}

export interface NationsHistory {
  proc_id: number
  /** Nations at the founding. */
  k: number
  /** Nations over the whole history. */
  total: number
  /** Which nation each one broke away from; null for the founders. */
  parent: (number | null)[]
  /** Shape of the world box the frames cover. */
  shape: [number, number, number]
  turns: NationTurn[]
}

export interface NationsFrameMeta { n: number; k: number; box: [number, number][]; turn: number; turns: number; proc_id: number }

/** Where a history's random bytes came from (app/qrng.py). The grade is the engine's own word for them. */
export interface QrngSummary {
  bytes: number
  used: number
  /** Bytes drawn after the pool ran out (derived from it with SHAKE-256), and the turn it ran out in. */
  stretched: number
  dry_turn: number | null
  /** This result evolved again from a pool that was already on this computer. */
  reused: boolean
  /** 'simulator-baseline' or 'hardware-accounted'. */
  grade: string | null
  accounted: boolean | null
  h_bit: number | null
  device: 'emu' | 'qpu' | null
  backend: string | null
  qpu_seconds: number | null
  bell: { s: number; sigma: number | null; violates: boolean } | null
}

export interface NationsSummary {
  k: number
  turns: number
  total: number
  alive: number
  wars: number
  annexed: number
  died: number
  split: number
  exiled: number
  grown: number
  carved: number
  start: number
  end: number
}

/** Frames cover only the world box; expand back to n³. */
function expandOwners(meta: NationsFrameMeta, bytes: Uint8Array) {
  const n = meta.n, n2 = n * n
  const owner = new Uint8Array(n * n2)
  const [[x0, x1], [y0, y1], [z0, z1]] = meta.box
  const sz = z1 - z0
  let i = 0
  for (let x = x0; x < x1; x++)
    for (let y = y0; y < y1; y++, i += sz) owner.set(bytes.subarray(i, i + sz), x * n2 + y * n + z0)
  return owner
}
