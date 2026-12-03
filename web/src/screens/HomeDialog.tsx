// Replacing the model: asked when another model is opened while the current one has a result that has
// not been exported. One short question, one line on what is lost, and buttons that each say what
// they do: Cancel and Export Mesh side by side, and Replace Model on its own row in red.
import { useState } from 'react'
import { useStore } from '../store'

export function HomeDialog() {
  const st = useStore()
  const [busy, setBusy] = useState(false)
  const close = () => useStore.setState({ swapAsk: null, swapNew: false })
  const fresh = st.swapNew
  const go = () => { const load = st.swapAsk; close(); load?.() }
  // exports and stays, so the mesh is safe before anything is cleared
  const exportMesh = async () => {
    setBusy(true)
    try {
      await st.exportStl()
      const f = useStore.getState().exported?.file
      if (f) window.open(`/api/download/${encodeURIComponent(f)}`)
    } finally { setBusy(false) }
  }
  const name = st.model ? (st.model.builtin ? 'The test cup' : st.model.file) : 'This model'
  const unsaved = !!st.report && !st.exported   // a mesh exists to export
  return (
    <div className="modal-scrim" onMouseDown={(e) => e.target === e.currentTarget && close()} onKeyDown={(e) => e.key === 'Escape' && close()}>
      <div className="kd kd--sm" role="alertdialog" aria-modal="true" aria-labelledby="home-title">
        <header className="kd__head">
          <span id="home-title" className="kd__title">{fresh ? 'Start a new workspace?' : 'Replace the current model?'}</span>
          <button className="kd__close" onClick={close} aria-label="Cancel" data-tip="Cancel" data-tip-key="Esc">×</button>
        </header>
        <div className="kd__body">
          <p className="kd__p">{name} closes, and its grid, result and mesh are cleared. Settings are kept.</p>
          {unsaved && <p className="kd__p kd__p--strong">The mesh has not been exported.</p>}
          {st.exported && st.report && <p className="kd__p kd__p--ok">Mesh exported as {st.exported.file}.</p>}
        </div>
        {unsaved ? (
          <>
            <footer className="kd__foot">
              <button autoFocus className="kd__btn" onClick={close}>Cancel</button>
              <button className="kd__btn kd__btn--primary" disabled={busy} onClick={() => { exportMesh().catch(() => {}) }}>{busy ? 'Exporting…' : 'Export Mesh'}</button>
            </footer>
            <footer className="kd__foot kd__foot--1">
              <button className="kd__btn kd__btn--danger" disabled={busy} onClick={go}>{fresh ? 'Clear Workspace' : 'Replace Model'}</button>
            </footer>
          </>
        ) : (
          <footer className="kd__foot">
            <button autoFocus className="kd__btn" onClick={close}>Cancel</button>
            <button className="kd__btn kd__btn--danger" onClick={go}>{fresh ? 'Clear Workspace' : 'Replace Model'}</button>
          </footer>
        )}
      </div>
    </div>
  )
}
