// Quantum Designer: an app for sculpting with quantum processes, on IBM's Carbon Design System.
// Three places in the header. Sculpt makes the geometry in four steps down the left (model, voxels,
// transform, mesh) with the view in the middle and what the open step produced on the right. Present
// composes the view over the result, animates it and captures it. Research holds the research.
import { useEffect } from 'react'
import { useStore, type Stage as FocusStage } from './store'
import { onNet, onRestart } from './api'
import { useShell, type DrawerTab } from './shell'
import '@fontsource/ibm-plex-sans/300.css'
import '@fontsource/ibm-plex-sans/400.css'
import '@fontsource/ibm-plex-sans/600.css'
import '@fontsource/ibm-plex-mono/400.css'
import './carbon/carbon.scss'
import './styles/layout.css'
import { Stage } from './screens/Stage'
import { KeyDialog } from './screens/KeyDialog'
import { Welcome } from './screens/Welcome'
import { IN_BROWSER } from './engine'
import { Toasts } from './screens/Toasts'
import { TooltipLayer } from './qs/Tooltip'
import { usePresent } from './present'
import { BarePeek } from './screens/PresentBar'
import { Drawer } from './screens/Shell'
import { ResearchPage } from './carbon/ResearchDocs'
import { HomeDialog } from './screens/HomeDialog'
import './styles/system.css'
import './styles/bento.css'
import './styles/type.css'
import './ui/ui.css'
import './styles/app.css'
import './carbon/shell.css'
import { AppHeader } from './carbon/AppHeader'
import { Workflow } from './carbon/Workflow'
import { ComposeSide, Results } from './carbon/Results'
import { Start } from './carbon/Start'

/** The drawer tab brought forward for each stage of the focus. */
function drawerFor(stage: FocusStage, mode: string): DrawerTab {
  return stage === 'evolve' && mode === 'nations' ? 'evlog' : (stage === 'quantum' || stage === 'scan') && mode === 'atlas' ? 'atlas' : 'runtime'
}

export default function App() {
  const init = useStore((s) => s.init)
  const keyOpen = useStore((s) => s.keyOpen)
  const swapAsk = useStore((s) => !!s.swapAsk)
  const hasModel = useStore((s) => !!s.model)
  const theme = useStore((s) => s.theme)
  const bare = usePresent((p) => p.bare)
  const sh = useShell()
  const tab = sh.tab

  // the drawer follows what you are working on
  useEffect(() => useStore.subscribe((s, prev) => {
    if (s.focus.stage === prev.focus.stage && s.q.mode === prev.q.mode) return
    const d = drawerFor(s.focus.stage, s.q.mode)
    if (d !== useShell.getState().drawer) useShell.setState({ drawer: d })   // switch, but leave a folded drawer folded
  }), [])

  // Carbon's theme for the whole page: Gray 10 in the light, Gray 100 in the dark
  useEffect(() => {
    const root = document.documentElement.classList
    root.toggle('cds--g100', theme === 'dark')
    root.toggle('cds--g10', theme !== 'dark')
  }, [theme])

  useEffect(() => {
    const st = useStore.getState()
    st.setTheme(st.themePref)
    const mq = matchMedia('(prefers-color-scheme: dark)')
    const follow = () => { const s = useStore.getState(); if (s.themePref === 'system') s.setTheme('system') }
    mq.addEventListener('change', follow)
    const offNet = onNet((e) => useStore.getState().pushLog(
      `${e.method.padEnd(4)} ${e.path.replace(/\?.*$/, '')}  ${e.status || (e.quiet ? 'cancelled' : 'failed')}  ${Math.round(e.ms)} ms`, 'net'))
    init()
    const offBoot = onRestart(() => {
      useStore.getState().pushLog('The local service restarted; reloading state', 'warn')
      init()
    })
    return () => { mq.removeEventListener('change', follow); offNet(); offBoot() }
  }, [init])

  // Home (the entry page) is opened from the app's name and closes when a model opens or a tab is chosen
  const home = useShell((s) => s.home)
  const modelId = useStore((s) => s.model)
  useEffect(() => { useShell.getState().setHome(false) }, [modelId])
  const sculpt = tab === 'lab', present = tab === 'present'
  return (
    <div className={`cq ux ux--${tab}` + (bare ? ' cq--bare app--bare' : '')}>
      {!bare && <AppHeader />}
      <div className="cq-main">
        {sculpt && !bare && <Workflow />}
        {present && !bare && <ComposeSide />}
        <div className="cq-center">
          <div className="cq-view">
            <Stage />
            {sculpt && (!hasModel || home) && !bare && <Start />}
          </div>
          {!bare && <Drawer />}
        </div>
        {!bare && ((sculpt && hasModel && !home) || present) && <Results present={present} />}
        {tab === 'research' && <div className="cq-research"><ResearchPage /></div>}
      </div>
      <BarePeek />
      {IN_BROWSER && sculpt && !keyOpen && <Welcome />}
      {keyOpen && <KeyDialog />}
      {swapAsk && <HomeDialog />}
      <Toasts />
      <TooltipLayer />
    </div>
  )
}
