// The app shell: which tab is open (Lab, Research), the side panel widths and the drawer under the
// view. Lab is one workspace: it makes the geometry, composes the view over it and sends it out.
import { create } from 'zustand'

export type Tab = 'lab' | 'present' | 'research'
export type DrawerTab = 'runtime' | 'evlog' | 'atlas'
export const TABS: { id: Tab; t: string; d: string; key: string }[] = [
  { id: 'lab', t: 'Design', d: 'Make the form in five steps: model, voxels, transform, mesh, export.', key: '1' },
  { id: 'present', t: 'Render', d: 'Compose the view over the result, animate it and capture images and video.', key: '2' },
  { id: 'research', t: 'Research', d: 'The research behind the project.', key: '3' },
]

interface Shell {
  tab: Tab
  setTab: (t: Tab) => void
  left: number
  right: number
  bottom: number
  setSize: (p: Partial<Pick<Shell, 'left' | 'right' | 'bottom'>>) => void
  drawer: DrawerTab
  setDrawer: (d: DrawerTab) => void
  drawerOpen: boolean
  setDrawerOpen: (v: boolean) => void
  /** Workspace layout: inputs and outputs swap sides; each column folds; the drawer sits under the
   *  view or runs the full width of the window. */
  swap: boolean
  leftOpen: boolean
  rightOpen: boolean
  dock: 'view' | 'full'
  setLayout: (p: Partial<Pick<Shell, 'swap' | 'leftOpen' | 'rightOpen' | 'dock'>>) => void
  /** The start page is open (from the title); it closes when a model opens. */
  home: boolean
  setHome: (v: boolean) => void
}

// v2: the view comes first, so the columns start as rails and the drawer folded
const KEY = 'qs-shell-2'
const saved = (() => { try { return JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Shell> } catch { return {} } })()
const keep = (s: Shell) => {
  try { localStorage.setItem(KEY, JSON.stringify({ tab: s.tab, left: s.left, right: s.right, bottom: s.bottom, drawer: s.drawer, drawerOpen: s.drawerOpen, swap: s.swap, leftOpen: s.leftOpen, rightOpen: s.rightOpen, dock: s.dock })) } catch { /* per-viewer */ }
}

// Each tab has its own address: Research is #research, Lab the page itself, so a link opens the tab it
// names and the browser's Back goes between them.
// A Research chapter has its own address under #research/ (see carbon/ResearchDocs.tsx).
const tabOfHash = (): Tab | null => { const h = location.hash; return h === '#research' || h.startsWith('#research/') ? 'research' : h === '#render' || h === '#present' ? 'present' : h === '#lab' ? 'lab' : null }
function showTab(t: Tab) {
  if (tabOfHash() === t || (t === 'lab' && !location.hash)) return
  history.pushState(null, '', t === 'research' ? '#research' : t === 'present' ? '#render' : location.pathname + location.search)
}

export const useShell = create<Shell>()((set, get) => {
  const up = (p: Partial<Shell>) => { set(p); keep(get()) }
  // the address decides: the page itself opens on Lab
  const first: Tab = tabOfHash() ?? 'lab'
  window.addEventListener('popstate', () => { const t = tabOfHash() ?? 'lab'; if (t !== get().tab) up({ tab: t }) })
  return {
    tab: first,
    setTab: (t) => { showTab(t); up({ tab: t }) },
    left: saved.left ?? 288,
    right: saved.right ?? 312,
    bottom: saved.bottom ?? 168,
    setSize: (p) => up(p),
    drawer: saved.drawer ?? 'runtime',
    setDrawer: (d) => up({ drawer: d, drawerOpen: true }),
    drawerOpen: saved.drawerOpen ?? false,
    setDrawerOpen: (v) => up({ drawerOpen: v }),
    swap: saved.swap ?? false,
    leftOpen: saved.leftOpen ?? false,
    rightOpen: saved.rightOpen ?? false,
    dock: saved.dock ?? 'view',
    setLayout: (p) => up(p),
    home: false,
    setHome: (v) => set({ home: v }),
  }
})
