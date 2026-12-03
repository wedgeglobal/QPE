// DISPLAY: the volumetric workspace, composed like a 3D editor viewport but for sculpting with
// quantum processes. Header: what is shown (left), then visibility, gizmos, overlays and shading
// popovers (right). In the view: tool shelf (top-left), info, axis gizmo and navigation (top-right).
import { api, hasHistory, type ColourGrid } from '../api'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import * as THREE from 'three'
import { useShell } from '../shell'
import { useStore, MORPH_MS, type Layer, type Shading, type Tool, type View, type Stage as StageName } from '../store'
import { Engine, type LayerName, type ViewName } from '../view/engine'
import { loadBundled, makeEntangleMaterial, type ShaderTables } from '../view/entangle'
import { QProbe } from '../qs/QProbe'
import { useProbe, type ProbeHit } from '../qs/useProbe'
import { Icon, IconButton } from '../qs/Icon'
import { Check, Popover, PopSection } from '../qs/Popover'
import { Segmented } from '../qs/Segmented'
import { Slider } from '../qs/Slider'
import { Spinner } from './parts'
import { HudLayer } from '../hud/Composer'
import { BACKDROPS, COLOURINGS, DISPLAYS, LIGHTS, SHADINGS, displayOf, pickDisplay } from './look'
import { FAMILIES, SLICER_AXIS } from '../hud/registry'
import type { Axis } from '../qs/grid'
import { chosenOf, toggleVariant, variantsOf } from '../hud/compose'
import { MARK_MIME } from './MarkLibrary'
import { gradeFilter, usePresent, type SplitLayer } from '../present'
import { usePresentKeys } from './presentKeys'
import { TEMPLATES } from '../hud/templates'
import { useAnimator } from './animator'
import { DEFAULT_COMPOSITION } from '../hud/defaultComposition'
import type { HudCtx, Vec3 } from '../hud/types'
import { live, bump } from '../live'
import { ownerGreys, ownerPalette, nationName } from '../view/nations'
import { densityPaint, materialPaint, nationPaint, peakOf, voxelMaterial } from './meshPaint'
import { fit, frameOf, sizeOf } from '../frames'
import { sectionRGBA, sectionSmooth, useSection } from '../qs/sectionColor'

const MODE_LABEL: Record<string, string> = { gaussian: 'Gaussian', emulator: 'Emulation', atlas: 'Atlas', nations: 'Evolve', subdivide: 'Subdivide' }
const modeLabel = (m: string) => MODE_LABEL[m] ?? m

const TOOLS: { id: Tool; icon: string; t: string; d: string; key: string }[] = [
  { id: 'navigate', icon: 'navigate', t: 'Navigate', d: 'Drag to orbit, right-drag to pan, scroll to zoom. Nothing is read or pinned.', key: 'V' },
  { id: 'probe', icon: 'probe', t: 'Probe', d: 'Hover a cell to read its value. Dragging still orbits.', key: 'R' },
  { id: 'annotate', icon: 'annotate', t: 'Annotate', d: 'Click to pin a note on a cell; it stays on the geometry as it turns. Click a pin to remove it.', key: 'N' },
  { id: 'measure', icon: 'measure', t: 'Measure', d: 'Click points; consecutive pins are joined with their distance in mm.', key: 'M' },
  { id: 'slice', icon: 'sliceTool', t: 'Slice', d: 'Drag up or down in the view to move the cutting plane through the grid.', key: 'S' },
]
const LAYERS: { id: Layer; icon: string; t: string }[] = [
  { id: 'model', icon: 'model', t: 'Original mesh' },
  { id: 'voxels', icon: 'grid', t: 'Input voxels' },
  { id: 'processed', icon: 'quantum', t: 'Quantum result' },
  { id: 'result', icon: 'print', t: 'Surface' },
]
/** The short side of a frame in the HUD's own pixels: pieces are sized and placed in it. */
const HUD_REF = 800

export function Stage() {
  const host = useRef<HTMLDivElement>(null)
  // Present with a frame: the view becomes an artboard of the frame's shape, centred in the window
  const mainRef = useRef<HTMLElement>(null)
  const [room, setRoom] = useState({ w: 0, h: 0 })
  useEffect(() => {
    const el = mainRef.current
    if (!el) return
    const ro = new ResizeObserver(() => setRoom({ w: el.clientWidth, h: el.clientHeight }))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const [engine, setEngine] = useState<Engine | null>(null)
  const [over, setOver] = useState(false)
  const [markOver, setMarkOver] = useState(false)
  const [tables, setTables] = useState<ShaderTables[]>([])
  const st = useStore()
  const pr = usePresent()
  // Sculpt shows the object and nothing composed over it; the composition belongs to Present
  const sculpt = useShell((s) => s.tab) !== 'present'
  usePresentKeys()
  useAnimator()
  // a component previewed from the library is drawn on top of the composition as it is now
  const pv = pr.preview && !pr.preview.startsWith('guide:') ? pr.preview.split(':') : null
  const shown: Record<string, string> = sculpt ? {} : pv && !variantsOf(pr.compose, pv[0]).includes(pv[1]) ? { ...pr.compose, [pv[0]]: toggleVariant(pr.compose, pv[0], pv[1]) } : pr.compose
  // the view's control strips (tools left, gizmo and navigation right): the same room is kept on both sides
  const side = pr.bare ? 0 : st.hud.axes || st.hud.camera || st.hud.nav ? 88 : st.hud.tools ? 56 : 0
  // with pieces composed around the object, the view's own caption and value scale give way to them
  const composed = !sculpt && (chosenOf(pr.compose).some((m) => m.slot !== 'object' && m.slot !== 'full') || pr.texts.length > 0)
  const { model, modelMesh, grid, gridData, procData, resultMesh, view, slice, m, hud, theme, tool, shading, shade, layers } = st

  useEffect(() => {
    const e = new Engine(host.current!)
    setEngine(e)
    return () => e.dispose()
  }, [])
  useEffect(() => { loadBundled().then(setTables).catch(() => setTables([])) }, [])
  useEffect(() => { engine?.setTheme((k) => getComputedStyle(document.documentElement).getPropertyValue(k)) }, [engine, theme])
  useEffect(() => { if (engine && grid) engine.setGrid(grid.n) }, [engine, grid])
  useEffect(() => {
    if (!engine || !modelMesh) return
    engine.setMesh('model', modelMesh, grid?.transform ?? Engine.placement(modelMesh, engine.n))
  }, [engine, modelMesh, grid])
  const valued = shading === 'value' || shading === 'entangle'
  // Material shading: the model's material, and every step after it carries the same colour
  const matShown = !!model?.material?.ready && st.matOn && shading === 'solid'
  useEffect(() => { engine?.setVoxels('voxels', gridData, 0.5, valued) }, [engine, gridData, valued, matShown])
  // Evolve draws the turn on screen, each cell in its nation's colour; other modes draw the result by value
  const ev = st.evolve
  const nations = useMemo(() => (hasHistory(st.proc?.mode) && ev.owner && ev.n ? { owner: ev.owner, n: ev.n } : null), [st.proc?.mode, ev.owner, ev.n])
  useEffect(() => {
    if (!engine) return
    if (!nations) { engine.setVoxels('processed', procData, m.level, valued, procData ? peakOf(procData, m.level) : 1); return }
    // from turn to turn the territory morphs (snaps when off or when the viewer asks for less motion)
    const still = matchMedia('(prefers-reduced-motion: reduce)').matches
    // while the loop plays the turns, each morph lasts about one turn, so the territory flows
    const pl = usePresent.getState()
    const ms = pl.playing && pl.stageReel.on ? Math.min(600, 900 / Math.max(0.5, pl.stageReel.tps * pl.speed)) : MORPH_MS[useStore.getState().morph]
    // value: nation colours; solid: the form alone; entanglement: a film thickness per nation
    const pal = shading === 'solid' ? ownerGreys('solid', theme) : shading === 'entangle' ? ownerGreys('film', theme) : ownerPalette(theme)
    // under Material the cells take the material's colour straight after, so the turn snaps instead of morphing
    engine.setLabels('processed', nations.owner, nations.n, pal, still || matShown ? 0 : ms)
  }, [engine, procData, m.level, valued, nations, theme, shading, matShown])
  useEffect(() => { engine?.setMesh('result', resultMesh) }, [engine, resultMesh])
  // value and entanglement paint the meshes too: by nation in Evolve, else by the result's density
  // under the surface (only the mesh on show is painted; switching repaints)
  // Material (Beta): a colour per cell from the asset pack's maps, before and after the transform
  const matReady = matShown
  const [matIn, setMatIn] = useState<ColourGrid | null>(null)
  const [matOut, setMatOut] = useState<ColourGrid | null>(null)
  useEffect(() => {
    setMatIn(null)
    if (!matReady || !engine) return
    let on = true
    api.material('input', grid ? undefined : engine.n).then((g) => { if (on) setMatIn(g) }).catch(() => {})
    return () => { on = false }
  }, [matReady, grid, model?.model_id, engine])
  // the original model is drawn with the real colour map, not a colour per cell
  useEffect(() => {
    if (!engine) return
    engine.setModelTexture(null)
    if (!matReady) return
    let on = true
    api.texture()
      .then((blob) => createImageBitmap(blob, { imageOrientation: 'flipY' }))
      .then((image) => { if (on) engine.setModelTexture(image); else image.close() })
      .catch(() => {})
    return () => { on = false }
  }, [matReady, model?.model_id, engine])
  useEffect(() => {
    setMatOut(null)
    if (!matReady || !st.proc) return
    let on = true
    api.material('processed').then((g) => { if (on) setMatOut(g) }).catch(() => {})
    return () => { on = false }
  }, [matReady, st.proc, model?.model_id])
  useEffect(() => {
    if (!engine) return
    const mat = matReady && !!(matIn || matOut)
    engine.setPaintShown(mat)
    if (mat) {
      engine.paintMesh('model', !modelMesh?.uv && matIn && matIn.n === engine.n ? materialPaint(matIn) : null)
      engine.paintMesh('result', matOut && matOut.n === engine.n ? materialPaint(matOut) : null)
      return
    }
    const paint = shading === 'value' || shading === 'entangle'
    // the mesh on show, and either side of a split or a wipe
    const on = new Set<string>([view, ...(pr.wipe ? [pr.wipe.below, pr.wipe.above] : []), ...(pr.split.on ? [pr.split.below, pr.split.above] : [])])
    for (const name of ['model', 'result'] as const) {
      const shown = on.has(name)
      if (!paint) { engine.paintMesh(name, null); continue }
      if (!shown) continue
      if (nations) engine.paintMesh(name, nationPaint(nations.owner, nations.n, shading === 'entangle' ? ownerGreys('film', theme) : ownerPalette(theme)))
      else if (procData && procData.n === engine.n) engine.paintMesh(name, densityPaint(procData, m.level, peakOf(procData, m.level)))
      else engine.paintMesh(name, null)
    }
  }, [engine, shading, view, nations, procData, m.level, theme, modelMesh, resultMesh, grid, pr.wipe, pr.split, matReady, matIn, matOut])
  // the voxel layers in the material's colour (declared after the effects that draw them, so it runs after)
  useEffect(() => {
    if (!engine || !matShown) return
    for (const [name, g] of [['voxels', matIn], ['processed', matOut ?? matIn]] as const) {
      const cells = engine.cellsOf(name)
      if (cells && g && g.n === engine.n) engine.setVoxelColors(name, voxelMaterial(cells, g))
    }
  }, [engine, matShown, matIn, matOut, gridData, procData, m.level, valued, nations, theme])
  useEffect(() => { engine?.show(view as ViewName) }, [engine, view, gridData, procData, resultMesh, modelMesh])
  useEffect(() => { engine?.setGhosts((Object.keys(layers) as Layer[]).filter((k) => layers[k].visible)) }, [engine, layers, gridData, procData, resultMesh, modelMesh])
  // the bounding box and print grid (a guide previewed from the library shows too)
  const guides = { ...pr.guides, box: pr.guides.box || pr.preview === 'guide:box', floor: pr.guides.floor || pr.preview === 'guide:floor' }
  useEffect(() => { engine?.setFrame({ bounds: guides.box, floor: guides.floor, divisions: guides.div }) }, [engine, guides.box, guides.floor, guides.div, grid])
  // the plane shows when it is on the view (Library · Scene), or something works with it
  // the slicers on the view, by axis; the main plane is the one on the slice's own axis
  const slicerAxes = variantsOf(shown, 'plane').map((v) => SLICER_AXIS[v as keyof typeof SLICER_AXIS]).filter(Boolean) as Axis[]
  const otherUsers = ['slicecard', 'scan'].some((f) => variantsOf(shown, f).length > 0)
  const planeOn = !!model && (slicerAxes.includes(slice.axis) || otherUsers || tool === 'slice' || pr.split.on)
  const extraAxes = model ? slicerAxes.filter((a) => a !== slice.axis) : []
  useEffect(() => { engine?.setSlice(planeOn ? slice : null) }, [engine, slice, view, planeOn])
  // split view: the cutting plane divides the object, one layer under it and one over it; a wipe in the
  // loop splits the same way while one step grows up out of the last
  const wiping = pr.wipe && pr.stageReel.on && (pr.playing || pr.t0 > 0) ? pr.wipe : null
  const split = wiping ?? (pr.split.on ? pr.split : null)
  const below = split?.below, above = split?.above
  useEffect(() => {
    engine?.setSplit(below && above ? { below, above, axis: slice.axis, index: slice.index } : null)
  }, [engine, below, above, slice.axis, slice.index, grid])
  // kept centred: whenever there is something new to show, the orbit goes back round its middle
  useEffect(() => { if (engine && pr.centred) engine.centre() }, [engine, pr.centred, modelMesh, gridData])
  // one morph time for every change of step, on the loop and on a click alike (Cut: none)
  useEffect(() => { engine?.setMorphMs(pr.stageReel.blend === 'off' ? 0 : pr.stageReel.morph * 1000) }, [engine, pr.stageReel.blend, pr.stageReel.morph])
  // steps change by the geometry morphing from one layer into the next (Engine.show)
  // the cutting plane carries the section itself: what it cuts (voxels, result, mesh) and its colours
  // as the Slice panel says (nations in Evolve, the diffusion of the field, the mesh's own cut)
  const sec = useSection()
  // the other slicers: the same layer of the grid along their own axes (they move with the main one)
  const extraKey = extraAxes.join()
  useEffect(() => {
    if (!engine) return
    const g = sec.grid
    const axes = (extraKey ? extraKey.split(',') : []) as Axis[]
    if (!axes.length || !g || g.n !== engine.n) { engine.setSlicers([]); return }
    const n = g.n, index = Math.min(n - 1, slice.index)
    engine.setSlicers(axes.map((axis) => {
      if (sec.kind === 'cells') return { axis, index, rgba: sectionRGBA(g, axis, index, sec.scheme, theme, sec.owner), n }
      const img = sectionSmooth(g, axis, index, sec.kind, sec.level, theme, sec.owner)
      return { axis, index, rgba: img.rgba, n: img.size, smooth: true }
    }))
  }, [engine, extraKey, slice.index, sec.grid, sec.kind, sec.scheme, sec.owner, sec.level, theme])
  useEffect(() => {
    if (!engine) return
    const g = sec.grid
    if (!planeOn || !g || g.n !== engine.n) { engine.setSliceImage(null, 0, 'z'); return }
    if (sec.kind === 'cells') engine.setSliceImage(sectionRGBA(g, slice.axis, slice.index, sec.scheme, theme, sec.owner), g.n, slice.axis)
    else {
      const img = sectionSmooth(g, slice.axis, slice.index, sec.kind, sec.level, theme, sec.owner)
      engine.setSliceImage(img.rgba, img.size, slice.axis, true)
    }
  }, [engine, planeOn, sec.grid, sec.kind, sec.scheme, sec.owner, sec.level, slice.axis, slice.index, theme])
  useEffect(() => { if (engine && view === 'scan') engine.setScan(slice.axis === 'z' ? slice.index + 1 : 0) }, [engine, view, slice, grid])
  // entering the scan view turns the plane to z (only then: the axis is read, not watched)
  useEffect(() => { const s = useStore.getState(); if (view === 'scan' && s.slice.axis !== 'z') s.setSlice({ axis: 'z' }) }, [view])

  // Entanglement shading: one material per layer kind, rebuilt when the tables or settings change
  const table = tables.find((t) => t.id === shade.tables) ?? tables[0]
  const entMats = useMemo(() => {
    if (!table) return null
    const opts = { thickness: shade.thickness }
    const mats = {
      mesh: makeEntangleMaterial(table, { ...opts, instanced: false }),
      meshV: Object.assign(makeEntangleMaterial(table, { ...opts, instanced: false }), { vertexColors: true }),
      voxels: makeEntangleMaterial(table, { ...opts, instanced: true }),
      processed: makeEntangleMaterial(table, { ...opts, instanced: true }),
    }
    for (const mat of Object.values(mats)) if (mat.uniforms.u_mix) mat.uniforms.u_mix.value = shade.mix
    return mats
  }, [table, shade.thickness, shade.mix])
  useEffect(() => {
    if (!engine) return
    const bg = getComputedStyle(document.documentElement).getPropertyValue('--qs-bg').trim()
    if (entMats) for (const mat of Object.values(entMats)) if (mat.uniforms.u_bg) mat.uniforms.u_bg.value = new THREE.Color(bg)
    // entanglement reads a cell's colour as film thickness (Evolve hands it a grey per nation)
    engine.setShading(shading === 'entangle' && !entMats ? 'value' : shading, entMats)
  }, [engine, shading, entMats, theme])

  useEffect(() => { engine?.setLighting(shade.light) }, [engine, shade.light])
  useEffect(() => { engine?.setFacets(!!shade.facets) }, [engine, shade.facets])
  // motion: turntable, and a reel that flies through the saved shots
  // the turntable follows the clock like everything else: it stops when the animation is paused part way
  const frozen = !pr.playing && pr.t0 > 0
  useEffect(() => { engine?.setSpin(pr.spin && !frozen, pr.spinSpeed * pr.spinDir) }, [engine, pr.spin, frozen, pr.spinSpeed, pr.spinDir])
  // while it animates the view runs at the frame rate picked under Play (30 by default); still, at 60
  const animating = pr.playing || pr.spin || pr.rhythm.on
  useEffect(() => { engine?.setMaxFps(animating ? pr.fps : 60) }, [engine, animating, pr.fps])
  const rh = pr.rhythm
  useEffect(() => {
    engine?.setRhythm(rh.on && !frozen ? { angle: rh.angle * pr.spinDir, beat: rh.beat / Math.max(0.1, pr.speed), zoom: rh.zoom, tilt: rh.tilt, roll: rh.roll, random: rh.random, ease: rh.ease } : null)
  }, [engine, rh.on, rh.angle, rh.beat, rh.zoom, rh.tilt, rh.roll, rh.random, rh.ease, frozen, pr.spinDir, pr.speed])
  useEffect(() => {
    if (!engine || !pr.fly) return
    const p = usePresent.getState()   // pr.fly asks for the flight; the shot is read, not watched
    const sh = p.shots[p.shot]
    if (sh) engine.flyTo(sh.az, sh.el, sh.dist)
  }, [engine, pr.fly])
  useEffect(() => {
    if (!pr.reel || pr.shots.length < 2) return
    const t = setInterval(() => { const p = usePresent.getState(); p.setShot((p.shot + 1) % p.shots.length) }, pr.reelSec * 1000)
    return () => clearInterval(t)
  }, [pr.reel, pr.shots.length, pr.reelSec])
  useEffect(() => { if (engine) { (window as unknown as { __qsEngine?: Engine }).__qsEngine = engine; live.engine = engine } }, [engine])
  // compositions can cycle on their own (the cutting plane sweeps on the clock: animator.ts)
  useEffect(() => {
    if (!pr.cycle) return
    const t = setInterval(() => {
      const p = usePresent.getState()   // step through the saved compositions
      if (p.saved.length < 2) return
      const i = p.saved.findIndex((x) => x.id === p.current)
      p.load(p.saved[(i + 1) % p.saved.length].id)
    }, pr.cycleSec * 1000)
    return () => clearInterval(t)
  }, [pr.cycle, pr.cycleSec])

  // tools: the slice tool takes the left drag; navigate turns the probe off
  useEffect(() => { engine?.setRotate(tool !== 'slice') }, [engine, tool])
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || (e.target instanceof Element && e.target.closest('input,textarea,select,[contenteditable="true"]'))) return
      const t = TOOLS.find((x) => x.key.toLowerCase() === e.key.toLowerCase())
      if (t) useStore.getState().setTool(t.id)
      if (e.key === 'Home') engine?.home()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [engine])

  const pick = (px: number, py: number): ProbeHit | null => {
    const g = useStore.getState()
    const hit = engine?.pick(px, py, (k) => k === engine.active || (g.view === 'scan' && (k === 'voxels' || k === 'processed')) || g.layers[k as Layer]?.pickable)
    if (!hit) return null
    const [x, y, z] = hit.cell
    const p: [number, number, number] = [hit.point.x, hit.point.y, hit.point.z]
    const read = (gr: typeof gridData) => (gr ? gr.data[(x * gr.n + y) * gr.n + z] : 0)
    const cell = `x ${x} · y ${y} · z ${z}`
    const L = hit.layer as LayerName
    if (L === 'model') {
      const t = g.grid?.transform ?? (modelMesh ? Engine.placement(modelMesh, engine!.n) : null)
      if (!t) return { x, y, z, p, lines: [cell, 'mesh surface'] }
      const s = t[0][0]
      return { x, y, z, p, lines: [`${((p[0] - t[0][3]) / s).toFixed(1)} · ${((p[1] - t[1][3]) / s).toFixed(1)} · ${((p[2] - t[2][3]) / s).toFixed(1)} mm`, `mesh surface · cell ${x} ${y} ${z}`] }
    }
    if (L === 'voxels') return { x, y, z, p, lines: [cell, `input coverage ${read(gridData).toFixed(2)}`] }
    if (L === 'processed') {
      const ev = useStore.getState().evolve
      const who = hasHistory(g.proc?.mode) && ev.owner && ev.n ? ev.owner[(x * ev.n + y) * ev.n + z] - 1 : -1
      if (who >= 0) return { x, y, z, p, lines: [`${g.proc?.mode === 'subdivide' ? 'region' : 'nation'} ${nationName(who)}`, `${cell} · click to pick`] }
      return { x, y, z, p, lines: [cell, `input ${read(gridData).toFixed(2)} → ${read(procData).toFixed(2)}`] }
    }
    const val = read(procData)
    return { x, y, z, p, lines: [cell, `surface · ${val.toFixed(2)} ${val >= g.m.level ? '≥' : '<'} level ${g.m.level.toFixed(2)}`] }
  }
  const down = useRef<[number, number] | null>(null)
  const reading = tool === 'probe' || tool === 'annotate' || tool === 'measure'
  const probe = useProbe({ pick, enabled: !!model && reading, maxPins: tool === 'measure' ? 6 : 8, pinning: tool === 'annotate' || tool === 'measure' })
  const project = (h: ProbeHit) => {
    if (!engine) return null
    const [x, y] = engine.project(h.p ? new THREE.Vector3(...h.p) : new THREE.Vector3(h.x, h.y, h.z))
    return { x, y }
  }
  const clearPins = probe.clear   // stable
  useEffect(() => { clearPins() }, [model?.model_id, clearPins])
  useEffect(() => { live.probe = probe })   // for the Present panel; set before the bump below
  useEffect(() => { bump() }, [probe.pins])

  /** Auto-annotate: pins the notable cells of what was computed last (quantum result, else the voxels). */
  const autoAnnotate = () => {
    const g = useStore.getState()
    const src = g.procData ?? g.gridData
    if (!src || !engine) return 0
    const n = src.n, d = src.data, lvl = g.procData ? m.level : 0.5, mmc = grid?.voxel_size ?? 1
    const cnt = new Array<number>(n).fill(0)
    let peak = -Infinity, pk: Vec3 = [0, 0, 0], top = -1, base = n, sx = 0, sy = 0, total = 0
    for (let x = 0; x < n; x++) for (let y = 0; y < n; y++) for (let z = 0; z < n; z++) {
      const v = d[(x * n + y) * n + z]
      if (v > peak || (v === peak && (x - n / 2) ** 2 + (y - n / 2) ** 2 < (pk[0] - n / 2) ** 2 + (pk[1] - n / 2) ** 2)) { peak = v; pk = [x, y, z] }
      if (v >= lvl) { cnt[z]++; total++; sx += x; sy += y; if (z > top) top = z; if (z < base) base = z }
    }
    if (!total) return 0
    const cx = sx / total, cy = sy / total
    const wz = cnt.indexOf(Math.max(...cnt))
    const inLayer = (z: number, far: boolean): Vec3 => {
      let best: Vec3 = [Math.round(cx), Math.round(cy), z], bd = far ? -1 : Infinity
      for (let x = 0; x < n; x++) for (let y = 0; y < n; y++) {
        if (d[(x * n + y) * n + z] < lvl) continue
        const dd = (x - cx) ** 2 + (y - cy) ** 2
        if (far ? dd > bd : dd < bd) { bd = dd; best = [x, y, z] }
      }
      return best
    }
    const notes: [Vec3, string, string][] = [
      [pk, 'Peak', `value ${peak.toFixed(2)} · cell ${pk.join(' ')}`],
      [inLayer(top, false), 'Top', `layer ${top} · ${((top + 1) * mmc).toFixed(1)} mm up`],
      [inLayer(wz, true), 'Widest layer', `layer ${wz} · ${cnt[wz]} cells`],
      [inLayer(base, false), 'Base', `layer ${base} · footprint ${cnt[base]} cells`],
    ]
    if (g.procData && g.gridData && g.gridData.n === n) {
      let dm = -1, dc: Vec3 = [0, 0, 0], a = 0, b = 0
      for (let i = 0; i < d.length; i++) {
        const dv = Math.abs(d[i] - g.gridData.data[i])
        if (dv > dm) { dm = dv; a = g.gridData.data[i]; b = d[i]; dc = [Math.floor(i / (n * n)), Math.floor(i / n) % n, i % n] }
      }
      if (dm > 0.01) notes.push([dc, 'Most changed', `${a.toFixed(2)} → ${b.toFixed(2)} · cell ${dc.join(' ')}`])
    }
    const seen = new Set<string>()
    const uniq = notes.filter(([c]) => { const k = c.join(); if (seen.has(k)) return false; seen.add(k); return true })
    probe.setPins(uniq.map(([c, t, info]) => {
      const [px, py] = engine.project(new THREE.Vector3(...c))
      return { px, py, hit: { x: c[0], y: c[1], z: c[2], p: c, lines: [t, info] as [string, string] } }
    }))
    return uniq.length
  }
  useEffect(() => { live.autoAnnotate = autoAnnotate })

  // slice tool: vertical drag moves the cutting plane one layer per 6 px
  const sliceDrag = useRef<{ y: number; i: number } | null>(null)
  const sliceHandlers = tool === 'slice' && grid ? {
    onPointerDown: (e: React.PointerEvent) => { if (e.button === 0) { e.preventDefault(); sliceDrag.current = { y: e.clientY, i: useStore.getState().slice.index }; usePresent.getState().setPlaying(false) } },
    onPointerMove: (e: React.PointerEvent) => {
      const d = sliceDrag.current
      if (!d) return
      st.setSlice({ index: Math.max(0, Math.min(grid.n - 1, d.i + Math.round((d.y - e.clientY) / 6))) })
    },
    onPointerUp: () => { sliceDrag.current = null },
    onPointerLeave: () => { sliceDrag.current = null },
  } : {}

  // live size of the view, for the HUD
  const [vsize, setVsize] = useState({ w: 800, h: 600 })
  useEffect(() => {
    const el = host.current
    if (!el) return
    const ro = new ResizeObserver(() => setVsize({ w: el.clientWidth, h: el.clientHeight }))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  // when the unframed view changes size (panels, resizers, the window), lay the pieces out again for it,
  // unless some were placed by hand (those stay where they were put)
  useEffect(() => {
    if (vsize.w < 50) return
    const t = setTimeout(() => {
      const p = usePresent.getState()
      // a frame keeps its layout at any size (the HUD scales with the board): nothing to redo
      if (frameOf(p.frame).ratio != null) return
      const mine = Object.entries(p.pos).filter(([k]) => k.startsWith('present|') && !k.startsWith('present|chrome:'))
      // anchored pieces (the default layout) go back to their places and settle again instead
      if (mine.some(([, v]) => v.anchor)) {
        const d = DEFAULT_COMPOSITION.pos
        for (const [k, v] of mine) { const home = d[k.slice(8)]; if (v.anchor && home) p.setPos(k, { ...home }) }
      } else if (mine.length && mine.every(([, v]) => v.auto)) p.tidyUp()
    }, 220)
    return () => clearTimeout(t)
  }, [vsize.w, vsize.h])
  // after a layout the user asked for (a preset, a tidy, a frame), the object is framed in the room the
  // pieces leave, centred in the view so it never drifts to one side
  const aimed = useRef(pr.aim)
  const onHero = (r: { l: number; r: number; t: number; b: number }) => {
    if (!engine || aimed.current === usePresent.getState().aim) return
    aimed.current = usePresent.getState().aim
    const cx = vsize.w / 2, cy = vsize.h / 2
    // the largest box centred in the view that stays in that room
    const hw = Math.max(vsize.w * 0.12, Math.min(cx - r.l, r.r - cx)), hh = Math.max(vsize.h * 0.12, Math.min(cy - r.t, r.b - cy))
    // kept centred: orbit round the object's own middle and only set the distance (no sideways pan)
    const centred = usePresent.getState().centred
    if (centred) engine.centre()
    engine.frameInto({ l: cx - hw, r: cx + hw, t: cy - hh, b: cy + hh }, { pan: !centred })
  }
  const hudCtx = (e: Engine, tick: number): HudCtx => {
    const a = e.angles(), lens = e.lens()
    const done = [!!model, !!gridData, !!procData, !!st.report]
    const modeName = modeLabel(st.proc?.mode ?? st.q.mode)
    const bits = Math.ceil(Math.log2(Math.min(grid?.n ?? 32, 32)))
    return {
      w: vsize.w, h: vsize.h, tick,
      cam: { az: a.az, el: a.el, dist: lens.dist, fov: lens.fov },
      project: (p: Vec3) => {
        const [x, y] = e.project(new THREE.Vector3(...p))
        return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null
      },
      box: e.boxGrid(), rect: e.bounds2D(),
      n: grid?.n ?? e.n, mm: grid?.voxel_size ?? 1,
      view, tool, model, grid, proc: st.proc, job: st.job, report: st.report,
      q: { ...st.q, shots: st.q.shots ?? null },
      level: m.level, slice,
      hover: probe.hover?.hit ? { x: probe.hover.px, y: probe.hover.py, cell: [probe.hover.hit.x, probe.hover.hit.y, probe.hover.hit.z], value: null, lines: probe.hover.hit.lines } : null,
      pins: probe.pins.map((pin, i) => {
        const pos = project(pin.hit)
        return { n: i + 1, cell: [pin.hit.x, pin.hit.y, pin.hit.z] as Vec3, p: pin.hit.p, lines: pin.hit.lines, x: pos?.x ?? null, y: pos?.y ?? null }
      }),
      steps: {
        done, live: Math.max(0, done.lastIndexOf(true)),
        labels: [
          ['Model', model ? (model.builtin ? 'test_cup.stl' : model.file) : '—'],
          ['Voxelise', grid ? `${grid.n}³ · ${bits * 3} qubits` : '—'],
          [st.q.mode === 'subdivide' ? 'Subdivide' : st.q.mode === 'nations' ? 'Evolve' : 'Quantum', st.proc ? `${modeName} · ${st.job?.status === 'running' ? 'running' : 'live'}` : '—'],
          ['Mesh', st.report ? `Level ${m.level.toFixed(2)}` : '—'],
        ],
      },
      runs: st.runs,
      busy: Object.values(st.busy).some(Boolean),
      orbitTo: (az, el) => e.orbitTo(az, el),
      thumbs: (names, tw, th) => e.thumbs(names, tw, th),
      data: { grid: gridData, proc: procData },
      log: st.log,
      atlasJobs: st.atlasJobs,
      setSlice: (p) => st.setSlice(p),
      setLevel: (v) => st.setM({ level: Math.min(0.95, Math.max(0.05, v)) }),
      goStep: (i) => { const v = (['model', 'voxels', 'processed', 'result'] as View[])[i]; if (avail[v]) st.setFocus((['model', 'voxels', hasHistory(st.proc?.mode) ? 'evolve' : 'quantum', 'mesh'] as StageName[])[i], 'Picked on the view') },
    }
  }

  const avail: Record<View, boolean> = { model: !!model, voxels: !!gridData, processed: !!procData, result: !!resultMesh, scan: !!procData && !!gridData }
  const info = (() => {
    if (!model) return null
    const name = model.builtin ? 'test cup' : model.file
    const mode = SHADINGS.find((x) => x.id === shading)!.t.toLowerCase()
    if (view === 'model') return [`Original mesh · ${mode}`, `${name} · ${model.faces.toLocaleString()} faces`]
    if (view === 'voxels' && grid) return [`Input grid · ${mode}`, `${grid.n}³ · ${grid.solid.toLocaleString()} solid cells`]
    if (view === 'processed' && st.proc) return [`Quantum result · ${mode}`, st.proc.mode === 'subdivide' ? `Subdivide · generation ${ev.turn} of ${ev.turns} · one colour per region` : st.proc.mode === 'nations' ? `Evolve · turn ${ev.turn} of ${ev.turns} · one colour per nation` : `${modeLabel(st.proc.mode)} · cells ≥ ${m.level.toFixed(2)}`]
    if (view === 'result' && st.report) return [`Surface · ${mode}`, `${st.report.faces.toLocaleString()} faces · ${st.report.watertight ? 'watertight' : 'open'}`]
    if (view === 'scan') {
      const layered = st.job?.status === 'running' ? st.job.frontier != null : st.proc?.tiles?.mode === 'layers' && (st.proc.tiles.jobs ?? 1) > 1
      return [`Scan · ${mode}`, `z ${slice.index} · ${layered ? 'computed layer by layer' : 'result below, original above'}`]
    }
    return [name, 'not computed yet']
  })()
  const busy = st.busy.model ? 'Opening' : st.busy.vox ? 'Voxelising' : st.busy.proc && st.q.mode !== 'atlas' ? 'Processing' : st.busy.mesh ? 'Meshing' : null
  const shaded = view === 'processed' || view === 'scan'
  const ghostCount = LAYERS.filter((l) => layers[l.id].visible).length
  const frame = frameOf(pr.frame)
  const framed = frame.ratio != null && !sculpt
  // the artboard has a margin all round (none while capturing)
  const pad = pr.bare ? 0 : 24
  const board = framed && room.w > 0 ? fit(frame.ratio!, room.w - 2 * pad, room.h - 2 * pad - (pr.bare ? 0 : 40)) : null
  // on a frame the HUD is laid out on the frame itself (HUD_REF px on its short side) and scaled with
  // the board, so pieces keep their place and size against the object however large the board is drawn:
  // the same with the panels open, hidden for a take, or in any window. Times the size picked under
  // Animate and output · Frame
  const hudScale = (board ? Math.min(board.w, board.h) / HUD_REF : 1) * pr.hudSize
  // the frame's padding in view pixels (a share of its short side), and in the HUD layer's own
  const vw = board?.w ?? vsize.w, vh = board?.h ?? vsize.h, short = sculpt ? 6 : Math.min(vw, vh) / 100   // Sculpt keeps a fixed margin, so nothing moves as panels resize
  const padPx = { t: pr.pad.t * short, r: pr.pad.r * short, b: pr.pad.b * short, l: pr.pad.l * short }
  const padHud = { t: padPx.t / hudScale, r: padPx.r / hudScale, b: padPx.b / hudScale, l: padPx.l / hudScale }

  return (
    <main className={'stage' + (framed ? ' stage--framed' : '')} ref={mainRef}>
      <div className="stage__bar">
        <FocusStrip />
        {!sculpt && <TemplateStrip />}
        <div className="stage__tools">
          {busy && <span className="stage__busy"><Spinner /> {busy}</span>}
          <Popover icon="visibility" title="Viewport Overlays" desc="What is drawn over and beside the form: other layers, guides, readouts and the split view." on={ghostCount > 0} width={300}>
            <PopSection label="Layers">
              {LAYERS.map((l) => {
                const main = l.id === (view === 'scan' ? 'processed' : view)
                const has = { model: !!modelMesh, voxels: !!gridData, processed: !!procData, result: !!resultMesh }[l.id]
                return (
                  <div key={l.id} className={'vis-row' + (has ? '' : ' vis-row--off')}>
                    <Icon name={l.icon} />
                    <span className="vis-row__t">{l.t}{main ? <em> · shown</em> : ''}</span>
                    <IconButton size={24} name="navigate" title={layers[l.id].pickable ? 'Probe reads it' : 'Probe ignores it'} dim={!layers[l.id].pickable} disabled={!has}
                      onClick={() => st.setLayer(l.id, { pickable: !layers[l.id].pickable })} />
                    <IconButton size={24} name={main || layers[l.id].visible ? 'eye' : 'eyeOff'} title={main ? 'This is the shown view' : layers[l.id].visible ? 'Hide the ghost' : 'Show as a ghost'}
                      dim={!main && !layers[l.id].visible} disabled={!has || main} onClick={() => st.setLayer(l.id, { visible: !layers[l.id].visible })} />
                  </div>
                )
              })}
            </PopSection>
            <PopSection label="Guides">
              <div className="vp-checks">
                <Check label="Grid box" checked={hud.bounds} onChange={(v) => st.setHud({ bounds: v })} />
                <Check label="Floor grid" checked={hud.floor} onChange={(v) => st.setHud({ floor: v })} />
                <Check label="Size marks" checked={hud.dims} onChange={(v) => st.setHud({ dims: v })} />
                <Check label="Axes" checked={hud.axes} onChange={(v) => st.setHud({ axes: v })} />
                <Check label="Camera readout" checked={hud.camera} onChange={(v) => st.setHud({ camera: v })} />
                <Check label="Tool shelf" checked={hud.tools} onChange={(v) => st.setHud({ tools: v })} />
              </div>
            </PopSection>
            <PopSection label="Motion">
              <Check label="Auto rotate" note="The view turns slowly round the form." checked={pr.spin || pr.rhythm.on} onChange={(v) => { if (v) pr.setSpin(true); else { pr.setSpin(false); pr.setRhythm({ on: false }) } }} />
            </PopSection>
            <PopSection label="Split at the cutting plane">
              <Check label="Split the view" note="One layer under the plane, another over it; move the plane to move the cut." checked={pr.split.on} disabled={!gridData} onChange={(v) => pr.setSplit({ on: v })} />
              {pr.split.on && (['below', 'above'] as const).map((side) => (
                <div key={side} className="vis-split">
                  <span className="vis-split__k">{side === 'below' ? 'Under' : 'Over'}</span>
                  <Segmented<SplitLayer> size="s" value={pr.split[side]} onChange={(v) => pr.setSplit({ [side]: v })} aria-label={side === 'below' ? 'Under the plane' : 'Over the plane'}
                    options={([['model', 'Model', !!modelMesh], ['voxels', 'Voxels', !!gridData], ['processed', hasHistory(st.proc?.mode) ? 'Evolve' : 'Result', !!procData], ['result', 'Mesh', !!resultMesh]] as const)
                      .map(([value, label, has]) => ({ value, label, disabled: !has }))} />
                </div>
              ))}
            </PopSection>
          </Popover>
          <ViewportShading tables={tables} render={!sculpt} />
          {!sculpt && <IconButton name="drag" title={pr.composing ? 'Done arranging' : 'Arrange the view'} desc="Drag pieces around the view, resize them by the corner, select and remove them. Everything else is under Properties · Compose." hotkey="C" on={pr.composing} onClick={() => pr.setComposing(!pr.composing)} />}
        </div>
      </div>

      <div
        ref={host}
        className={'stage__view stage__view--' + tool + (model ? ' backdrop--' + shade.backdrop : '') + (markOver ? ' stage__view--drop' : '')}
        {...probe.handlers}
        {...sliceHandlers}
        onClick={(e) => {
          // Evolve: a click (not a drag) on a nation picks it; its properties show under Evolve
          const d = down.current
          if (!d || Math.hypot(e.clientX - d[0], e.clientY - d[1]) > 4 || tool !== 'probe') return
          const hit = probe.hover?.hit, ev = st.evolve
          if (!hit || !hasHistory(st.proc?.mode) || !ev.owner || !ev.n) { if (st.evolveSel != null && !hit) st.setEvolveSel(null); return }
          const who = ev.owner[(hit.x * ev.n + hit.y) * ev.n + hit.z] - 1
          st.setEvolveSel(who >= 0 && who !== st.evolveSel ? who : null)
        }}
        onPointerDown={(e) => {
          down.current = [e.clientX, e.clientY]
          // compose mode: a click on the view outside every piece clears the selection
          if (pr.composing && !(e.target instanceof Element && e.target.closest('.hud-piece'))) pr.setSel(null)
          if ('onPointerDown' in sliceHandlers && sliceHandlers.onPointerDown) sliceHandlers.onPointerDown(e)
          else probe.handlers.onPointerDown(e)
        }}
        onDragOver={(e) => {
          e.preventDefault()
          if (e.dataTransfer.types.includes(MARK_MIME)) { e.dataTransfer.dropEffect = 'copy'; setMarkOver(true) } else setOver(true)
        }}
        onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) { setOver(false); setMarkOver(false) } }}
        onDrop={(e) => {
          e.preventDefault()
          setOver(false)
          setMarkOver(false)
          // a component from the library: placed where it was dropped
          const mark = e.dataTransfer.getData(MARK_MIME)
          if (mark) {
            const r = e.currentTarget.getBoundingClientRect()
            const at = { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height }
            if (mark === 'text') pr.addText(at)
            else {
              const [f, id] = mark.split(':')
              const slot = FAMILIES.find((x) => x.id === f)?.modules.find((x) => x.id === id)?.slot
              pr.place(f, id, slot === 'object' || slot === 'full' ? undefined : at)   // marks on the model have no place of their own
            }
            pr.setComposing(true)
            return
          }
          const f = e.dataTransfer.files[0]
          if (f) st.upload(f)
        }}
        style={{ background: model ? undefined : 'radial-gradient(circle,var(--qs-dot) 1px,transparent 1.5px) 12px 12px/24px 24px', ...(board ? { width: board.w, height: board.h, flex: 'none' } : null),
          // the output grade, previewed on the view (and so in a recording, which captures the view)
          filter: pr.grade.preview && gradeFilter(pr.grade) !== 'none' ? gradeFilter(pr.grade) : undefined }}
      >
        {hud.frame && !sculpt && !board && !variantsOf(shown, 'frame').length && <ViewMarks />}
        {board && !pr.bare && pr.padGuide && <div className="stage__pad" data-no-export aria-hidden style={{ top: padPx.t, right: padPx.r, bottom: padPx.b, left: padPx.l }} />}
        {model && over && <div className="stage__drop">Release to open</div>}
        {engine && (
          // only this part redraws as the camera moves: the HUD and the probe follow it, the rest stays
          <LiveLayer engine={engine}>{(tick) => (
          <>
          {model && (
            <QProbeAnchored probe={probe} project={project} n={grid?.n ?? 32} mm={grid?.voxel_size ?? 1} measure={tool === 'measure'}
              hideHover={!hud.probe || (shown.selection ?? 'off') !== 'off'} hidePins={(shown.callout ?? 'off') !== 'off'} showPins />
          )}

            <HudLayer ctx={hudCtx(engine, tick)} compose={shown}
              edit={pr.composing && !sculpt && !pr.bare && !pr.recording ? { sel: pr.sel, onSelect: pr.setSel, onRemove: pr.removePiece, onResize: (k, size) => pr.setLook(k, { size }) } : undefined}
              looks={pr.looks} hl={pr.hl} ghost={pr.preview}
              texts={sculpt ? [] : pr.texts} onText={pr.setText}
              fit={board ? 1 : Math.max(0.4, Math.min(1, vsize.w / 2400, vsize.h / 1650))}
              scale={hudScale} pad={padHud}
              terse={!pr.notes}
              autoArrange onCrowded={pr.setCrowded} onLeftOut={pr.setLeftOut} tidyKey={pr.tidyKey} onHero={onHero}
              inset={{ l: (side + padPx.l) / hudScale, r: (side + padPx.r) / hudScale, t: padHud.t, b: padHud.b }}
              positions={Object.fromEntries(Object.entries(pr.pos).filter(([k]) => k.startsWith('present|')).map(([k, v]) => [k.slice(8), v]))}
              onMove={(k, p) => pr.setPos(`present|${k}`, p)}
              chrome={pr.bare ? {} : {
              left: hud.tools ? (
                <div className="toolshelf hud-chrome" role="toolbar" aria-label="Tools" onPointerDown={(e) => e.stopPropagation()} onPointerUp={(e) => e.stopPropagation()}>
                  {TOOLS.map((t, i) => (
                    <span key={t.id} style={{ display: 'contents' }}>
                      {i === 1 && <span className="toolshelf__sep" />}
                      {i === 4 && <span className="toolshelf__sep" />}
                      <IconButton name={t.icon} title={t.t} desc={t.d} hotkey={t.key} side="right" on={tool === t.id} onClick={() => st.setTool(t.id)} />
                    </span>
                  ))}
                  <span className="toolshelf__sep" />
                  <IconButton name="eyeOff" title="Hide the tool shelf" desc="Bring it back under Properties · Compose · On the view." side="right" onClick={() => st.setHud({ tools: false })} />
                  {probe.pins.length > 0 && (
                    <>
                      <span className="toolshelf__sep" />
                      <IconButton name="clear" title={`Clear ${probe.pins.length} pin${probe.pins.length === 1 ? '' : 's'}`} side="right" badge={probe.pins.length} onClick={() => probe.clear()} />
                    </>
                  )}
                </div>
              ) : undefined,
              tl: hud.caption && !sculpt && info && !composed ? (
                <div className="hud__info">
                  <span>{info[0]}</span>
                  <span>{info[1]}</span>
                  {tool === 'slice' && grid && <span>slice · drag up or down · z {slice.index}</span>}
                </div>
              ) : undefined,
              // the axis gizmo, the camera readout and navigation share one strip down the right edge
              right: hud.axes || hud.camera || hud.nav ? (
                <div className="nav-strip hud-chrome" onPointerDown={(e) => e.stopPropagation()} onPointerUp={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}>
                  {hud.axes && <Gizmo engine={engine} />}
                  {hud.camera && <CameraReadout engine={engine} />}
                  {hud.nav && (
                    <div className="nav__col">
                      <DragButton name="zoom" title="Zoom" desc="Drag up or down here, or scroll in the view." onDrag={(_, dy) => engine.nudge({ zoom: dy })} />
                      <DragButton name="pan" title="Pan" desc="Drag here, or right-drag in the view." onDrag={(dx, dy) => engine.nudge({ pan: [dx, dy] })} />
                      <DragButton name="orbit" title="Orbit" desc="Drag here, or drag in the view." onDrag={(dx, dy) => engine.nudge({ orbit: [dx, dy] })} />
                      <IconButton name="frame" title="Reset view" desc="Back to the starting angle, centred on the grid." hotkey="Home" side="left" onClick={() => (usePresent.getState().centred ? engine.homeCentred() : engine.home())} />
                    </div>
                  )}
                </div>
              ) : undefined,
              br: hud.legend && !composed && shaded && !(nations && (view === 'processed' || view === 'scan')) ? <Legend level={m.level} mode={shading} /> : undefined,
            }} />
          </>
          )}</LiveLayer>
        )}
      </div>
      {board && !pr.bare && <div className="stage__board-label" data-no-export>{frame.t} · {frame.use} · {sizeOf(frame, pr.outSize)?.join(' × ')} px</div>}
    </main>
  )
}

/** Viewport shading, the same in Create and Visual: four modes side by side and their options under the
 *  chevron. Rendered's colouring (the data colours or the entanglement shader) is set in Visual only. */
function ViewportShading({ tables, render }: { tables: ShaderTables[]; render: boolean }) {
  const st = useStore()
  const { shading, shade } = st
  const hasMaterial = !!st.model?.material?.ready
  const display = displayOf(shading, st.matOn, hasMaterial)
  const table = tables.find((t) => t.id === shade.tables) ?? tables[0]
  return (
    <div className="vp-shade">
      <ol className="vt" aria-label="Viewport shading">
        {DISPLAYS.map((d) => {
          const off = d.id === 'material' && !hasMaterial
          return (
            <li key={d.id}>
              <button className={'vt__b' + (display === d.id ? ' vt__b--on' : '')} aria-pressed={display === d.id} aria-label={d.t}
                disabled={off} data-tip={d.t} data-tip-desc={off ? 'This model has no material. Open an asset pack or a GLB with a colour map.' : d.d} onClick={() => pickDisplay(d.id, tables.length > 0)}>
                <Icon name={d.icon} />
              </button>
            </li>
          )
        })}
      </ol>
      <Popover title="Viewport Shading" desc="Surface, lighting and backdrop." width={340}>
        <PopSection label="Surface">
          <Segmented<string> size="s" value={shade.facets ? 'facets' : 'smooth'} onChange={(v) => st.setShading(shading, { facets: v === 'facets' })} aria-label="Surface"
            options={[{ value: 'smooth', label: 'Smooth' }, { value: 'facets', label: 'Faceted' }]} />
        </PopSection>
        <PopSection label="Lighting">
          <div className="swatches">
            {LIGHTS.map((l) => (
              <button key={l.id} className={'swatch' + (shade.light === l.id ? ' swatch--on' : '')} onClick={() => st.setShading(shading, { light: l.id })} data-tip={l.t} data-tip-desc={l.d}>
                <span className={'swatch__ball swatch__ball--' + l.id} />
                <span className="swatch__t">{l.t}</span>
              </button>
            ))}
          </div>
        </PopSection>
        <PopSection label="Backdrop">
          <div className="swatches">
            {BACKDROPS.map((b) => (
              <button key={b.id} className={'swatch' + (shade.backdrop === b.id ? ' swatch--on' : '')} onClick={() => st.setShading(shading, { backdrop: b.id })} data-tip={b.t} data-tip-desc={b.d}>
                <span className={'swatch__bd backdrop--' + b.id} />
                <span className="swatch__t">{b.t}</span>
              </button>
            ))}
          </div>
        </PopSection>
        {render && (
          <PopSection label="Rendered colouring">
            <Segmented<'value' | 'entangle'> size="s" value={shading === 'entangle' ? 'entangle' : 'value'} onChange={(v) => st.setShading(v)} aria-label="Rendered colouring"
              options={COLOURINGS.map((c) => ({ value: c.id, label: c.t, disabled: c.id === 'entangle' && !tables.length }))} />
            {shading === 'entangle' && tables.length > 0 && (
              <>
                <div className="ent-list">
                  {tables.map((t) => (
                    <button key={t.id} className={'ent-row' + (t.id === table?.id ? ' ent-row--on' : '')} onClick={() => st.setShading('entangle', { tables: t.id })}>
                      <LutThumb t={t} />
                      <span className="ent-row__t">{t.label}</span>
                      <span className="ent-row__n">{t.source === 'live' ? 'your run' : 'Moth run'} · {t.job_id.slice(0, 8)}</span>
                    </button>
                  ))}
                </div>
                <Slider label="Film thickness" value={shade.thickness} min={0.2} max={2} step={0.05} defaultValue={0.9} onChange={(v) => st.setShading('entangle', { thickness: v })} />
                <Slider label="Quantum colour" value={shade.mix} min={0} max={1} step={0.05} defaultValue={1} onChange={(v) => st.setShading('entangle', { mix: v })} />
                <p className="qs-help">Each table is the real output of a Moth entanglement-shader-v1 job: reflectance and transmission by viewing angle and film phase. Cell values thicken the film, so the quantum result shows as interference colour.</p>
              </>
            )}
          </PopSection>
        )}
      </Popover>
    </div>
  )
}

function LutThumb({ t }: { t: ShaderTables }) {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const c = ref.current
    if (!c) return
    const { width, height, data, max } = t.R
    c.width = width
    c.height = height
    const ctx = c.getContext('2d')!
    const img = ctx.createImageData(width, height)
    for (let i = 0; i < width * height; i++) {
      const v = Math.round(Math.min(1, data[i] / (max || 1)) * 255)
      img.data.set([v, v, v, 255], i * 4)
    }
    ctx.putImageData(img, 0, 0)
  }, [t])
  return <canvas ref={ref} className="ent-row__lut" />
}

function QProbeAnchored({ probe, project, n, mm, measure, hideHover, hidePins, showPins }: { probe: ReturnType<typeof useProbe>; project: (h: ProbeHit) => { x: number; y: number } | null; n: number; mm: number; measure: boolean; hideHover: boolean; hidePins: boolean; showPins: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ w: 800, h: 600 })
  useEffect(() => {
    const el = ref.current?.parentElement
    if (!el) return
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return (
    <>
      <div ref={ref} style={{ display: 'none' }} />
      <QProbe w={size.w} h={size.h} n={n} probe={probe} project={project} mmPerCell={mm} hideClear measure={measure} hideHover={hideHover} hidePins={hidePins} showPins={showPins} />
    </>
  )
}

/** Redraws its children on every camera change (Engine.onChange) without redrawing the whole Stage:
 *  the HUD and the probe overlay project points through the camera, nothing else needs to. */
function LiveLayer({ engine, children }: { engine: Engine; children: (tick: number) => ReactNode }) {
  const [tick, setTick] = useState(0)
  // at the engine's frame rate at most: a camera turning on its own changes every frame
  useEffect(() => {
    let last = 0, pending = 0
    const off = engine.listen(() => {
      const now = performance.now(), gap = 1000 / engine.maxFps
      if (now - last >= gap - 2) { last = now; setTick((t) => t + 1); return }
      if (!pending) pending = window.setTimeout(() => { pending = 0; last = performance.now(); setTick((t) => t + 1) }, gap - (now - last))
    })
    return () => { off(); clearTimeout(pending) }
  }, [engine])
  return <>{children(tick)}</>
}

/** An icon button you drag: orbit, pan or zoom like Blender's navigation buttons. */
function DragButton({ name, title, desc, onDrag }: { name: string; title: string; desc: string; onDrag: (dx: number, dy: number) => void }) {
  const [on, setOn] = useState(false)
  return (
    <IconButton name={name} title={title} desc={desc} side="left" on={on} drag={name} onPointerDown={(e) => {
      e.preventDefault()
      e.stopPropagation()
      setOn(true)
      let x = e.clientX, y = e.clientY
      const move = (ev: PointerEvent) => { onDrag(ev.clientX - x, ev.clientY - y); x = ev.clientX; y = ev.clientY }
      const up = () => { setOn(false); window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up) }
      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', up)
    }} />
  )
}

function ViewMarks() {
  const b = '1px solid var(--qs-ink)'
  const c = { position: 'absolute', width: 18, height: 18, pointerEvents: 'none' } as const
  return (
    <>
      <div style={{ ...c, left: 24, top: 24, borderLeft: b, borderTop: b }} />
      <div style={{ ...c, right: 24, top: 24, borderRight: b, borderTop: b }} />
      <div style={{ ...c, left: 24, bottom: 24, borderLeft: b, borderBottom: b }} />
      <div style={{ ...c, right: 24, bottom: 24, borderRight: b, borderBottom: b }} />
      <span style={{
        position: 'absolute', left: '50%', top: '50%', width: 22, height: 22, marginLeft: -11, marginTop: -11, pointerEvents: 'none',
        background: 'linear-gradient(var(--qs-ink3),var(--qs-ink3)) center/1px 100% no-repeat,linear-gradient(var(--qs-ink3),var(--qs-ink3)) center/100% 1px no-repeat',
      }} />
    </>
  )
}

/** Flat axis gizmo; click an axis end to look along it. */
function Gizmo({ engine }: { engine: Engine }) {
  const ax = engine.axes2D()
  const R = 26, c = 36
  const ends = ax.flatMap(([x, y], i) => [
    { i, pos: true, x: c + x * R, y: c + y * R },
    { i, pos: false, x: c - x * R, y: c - y * R },
  ])
  const look = (i: number, pos: boolean) => {
    if (i === 2) return engine.orbitTo(0, pos ? 89 : -89)
    engine.orbitTo(i === 0 ? (pos ? 90 : 270) : (pos ? 180 : 0), 0)
  }
  return (
    <svg className="gizmo" width="72" height="72" viewBox="0 0 72 72">
      <circle cx={c} cy={c} r={R + 9} fill="var(--qs-faint)" />
      {ax.map(([x, y], i) => <line key={i} x1={c} y1={c} x2={c + x * R} y2={c + y * R} stroke="var(--qs-ink)" strokeWidth="1" />)}
      {ends.map((e) => (
        <g key={`${e.i}${e.pos}`} className="gizmo__end" onClick={() => look(e.i, e.pos)} data-tip={`View along ${e.pos ? '+' : '−'}${'XYZ'[e.i]}`} data-tip-side="left">
          <circle cx={e.x} cy={e.y} r={9} fill="transparent" />
          <circle cx={e.x} cy={e.y} r={e.pos ? 7 : 4} fill={e.pos ? 'var(--qs-ink)' : 'var(--qs-bg)'} stroke="var(--qs-ink)" strokeWidth="1" />
          {e.pos && <text x={e.x} y={e.y + 3} textAnchor="middle" fontFamily="TWK Everett Mono, ui-monospace, monospace" fontSize="8.5" fill="var(--qs-bg)">{'XYZ'[e.i]}</text>}
        </g>
      ))}
    </svg>
  )
}

function CameraReadout({ engine }: { engine: Engine }) {
  const a = engine.angles()
  return (
    <div className="qs-small nav__cam">
      <span>az {String(Math.round(a.az)).padStart(3, '0')}°</span>
      <span>el {Math.round(a.el)}°</span>
    </div>
  )
}

function Legend({ level, mode }: { level: number; mode: Shading }) {
  if (mode !== 'value' && mode !== 'entangle') return null
  return (
    <div className="hud__legend">
      <span className="qs-small" style={{ color: 'var(--qs-ink2)' }}>0</span>
      <div style={{ position: 'relative', width: 140, height: 6, background: mode === 'entangle' ? 'linear-gradient(90deg,#8a7f9e,#c9b07a,#7fa6a0,#b58aa0)' : 'linear-gradient(90deg, var(--qs-ink4), var(--qs-ink))' }}>
        <div style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: `${level * 100}%`, background: 'var(--qs-bg)', opacity: 0.85 }} />
        <div style={{ position: 'absolute', left: `${level * 100}%`, top: -3, bottom: -3, width: 1, background: 'var(--qs-ink)' }} />
      </div>
      <span className="qs-small" style={{ color: 'var(--qs-ink2)' }}>1 · {mode === 'entangle' ? 'film phase' : 'value'} · shown ≥ {level.toFixed(2)}</span>
    </div>
  )
}

/** The four steps the view can show. It follows what you do (the step whose parameters you touch, a
 *  model being opened, Evolve's turns); a click on a step shows that step until you work on another.
 *  What is running, and what the workspace waits for, is on the drawer's status line. */
/** The Visual view's templates: one click puts a whole layout on the view. */
function TemplateStrip() {
  const current = usePresent((s) => s.current)
  const load = usePresent((s) => s.loadTemplate)
  return (
    <div className="focus-strip focus-strip--tpl">
      <span className="focus-strip__label">Template</span>
      <ol className="focus-strip__steps" aria-label="Template">
        {TEMPLATES.map((t) => (
          <li key={t.id}>
            <button className={'focus-strip__s focus-strip__s--done' + (current === t.id ? ' focus-strip__s--on' : '')} aria-pressed={current === t.id}
              data-tip={t.name} data-tip-desc={t.about} onClick={() => load(t.id)}>{t.name}</button>
          </li>
        ))}
      </ol>
    </div>
  )
}

function FocusStrip() {
  const focus = useStore((s) => s.focus)
  const st = {
    grid: useStore((s) => !!s.gridData), proc: useStore((s) => !!s.procData), mesh: useStore((s) => !!s.resultMesh),
    model: useStore((s) => !!s.model), mode: useStore((s) => s.q.mode),
  }
  const setFocus = useStore((s) => s.setFocus)
  const evolve = hasHistory(st.mode)
  const steps: { id: StageName; t: string; icon: string; d: string; done: boolean }[] = [
    { id: 'model', t: 'Model', icon: 'model', d: 'The model as it was opened.', done: st.model },
    { id: 'voxels', t: 'Voxels', icon: 'grid', d: 'The model as a grid of cells.', done: st.grid },
    { id: evolve ? 'evolve' : 'quantum', t: st.mode === 'subdivide' ? 'Subdivide' : evolve ? 'Evolve' : 'Result', icon: 'quantum', d: 'The grid after the transform.', done: st.proc },
    { id: 'mesh', t: 'Mesh', icon: 'print', d: 'The printable surface.', done: st.mesh },
  ]
  // the scan sweep belongs to the quantum step (and is a piece in the library)
  const at = focus.stage === 'scan' ? (evolve ? 'evolve' : 'quantum') : focus.stage
  return (
    <ol className="vt" aria-label="Show">
      {steps.map((x) => {
        const on = st.model && x.id === at
        return (
          <li key={x.id}>
            <button className={'vt__b' + (on ? ' vt__b--on' : '')} disabled={!x.done} aria-pressed={on} aria-label={x.t}
              data-tip={x.t} data-tip-desc={x.done ? x.d : 'Not made yet.'} onClick={() => setFocus(x.id, `Showing ${x.t.toLowerCase()}`)}>
              <Icon name={x.icon} />
            </button>
          </li>
        )
      })}
    </ol>
  )
}
