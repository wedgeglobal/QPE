// The header, Carbon's UI shell: the name, the three places (Sculpt, Present, Research), then Atlas,
// theme and help.
import { Header, HeaderGlobalAction, HeaderGlobalBar, HeaderMenuItem, HeaderName, HeaderNavigation } from '@carbon/react'
import { Add, Asleep, BrightnessContrast, Help, Light } from '@carbon/react/icons'
import { TABS, useShell } from '../shell'
import { useStore } from '../store'

const NEXT = { system: 'light', light: 'dark', dark: 'system' } as const

function Atlas() {
  const key = useStore((s) => s.key)
  const job = useStore((s) => s.job)
  const error = useStore((s) => s.error)
  const rejected = !!error && /401|unauthor/i.test(error)
  const state = rejected ? 'bad' : job?.status === 'running' ? 'busy' : key?.set ? 'ok' : 'off'
  const label = rejected ? 'Atlas key rejected' : job?.status === 'running' ? 'Atlas running' : key?.set ? 'Atlas connected' : 'Add Atlas key'
  return (
    <button type="button" className="cq-atlas" data-tip="Atlas" data-tip-desc={key?.set ? 'The quantum computing service is ready. Click to change the API key.' : 'Add an API key to run steps on the quantum computing service.'} data-tip-side="bottom" onClick={() => useStore.setState({ keyOpen: true })}>
      <span className={`cq-atlas__dot cq-atlas__dot--${state}`} />{label}
    </button>
  )
}

export function AppHeader() {
  const tab = useShell((s) => s.tab)
  const setTab = useShell((s) => s.setTab)
  const themePref = useStore((s) => s.themePref)
  const setTheme = useStore((s) => s.setTheme)
  const hasModel = useStore((s) => !!s.model)
  const newWorkspace = useStore((s) => s.newWorkspace)
  // the name opens Home (the entry page); the model and everything made from it stay as they are
  const home = () => { setTab('lab'); useShell.getState().setHome(true) }
  return (
    <Header aria-label="Quantum Procedural Engine">
      <HeaderName href="#" prefix="" onClick={(e: { preventDefault: () => void }) => { e.preventDefault(); home() }}>Quantum Procedural Engine</HeaderName>
      <HeaderNavigation aria-label="QPE">
        {TABS.map((t) => (
          <HeaderMenuItem key={t.id} href={t.id === 'lab' ? '#' : `#${t.id}`} isActive={tab === t.id} data-tip={t.t} data-tip-desc={t.d} data-tip-side="bottom" onClick={(e: { preventDefault: () => void }) => { e.preventDefault(); setTab(t.id); useShell.getState().setHome(false) }}>{t.t}</HeaderMenuItem>
        ))}
      </HeaderNavigation>
      <HeaderGlobalBar>
        <button type="button" className="cq-atlas cq-new" disabled={!hasModel} onClick={() => { setTab('lab'); useShell.getState().setHome(false); newWorkspace() }}
          data-tip="New Workspace" data-tip-desc="Close the model and clear its grid, result and mesh. Settings are kept." data-tip-side="bottom">
          <Add size={16} /> New
        </button>
        <Atlas />
        <HeaderGlobalAction aria-label={`Theme: ${themePref === 'system' ? 'Auto' : themePref === 'light' ? 'Light' : 'Dark'}`} tooltipAlignment="end" onClick={() => setTheme(NEXT[themePref])}>
          {themePref === 'system' ? <BrightnessContrast size={20} /> : themePref === 'light' ? <Light size={20} /> : <Asleep size={20} />}
        </HeaderGlobalAction>
        <HeaderGlobalAction aria-label="Help" tooltipAlignment="end" onClick={() => window.open('https://github.com/wedgeglobal/QPE#readme', '_blank')}>
          <Help size={20} />
        </HeaderGlobalAction>
      </HeaderGlobalBar>
    </Header>
  )
}
