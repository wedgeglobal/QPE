// The component library and the layer list, as plain named rows. Library rows are grouped (frames and
// guides, camera and orbit, data, pointers and scan). Hovering a row shows it on the view with
// everything else dimmed; a click turns it on or off; in Present a row can be dragged onto the view to
// put it exactly there. The layer list is what is on the view: visibility, remove, and when opened its
// emphasis, line weight, dash spacing and size.
import { useState } from 'react'
import { useStore } from '../store'
import { usePresent, type Look } from '../present'
import { CATEGORIES, FAMILIES } from '../hud/registry'
import { chosenOf, countOn, keyOf, savePng, variantsOf } from '../hud/compose'
import type { HudModule } from '../hud/types'
import { Slider } from '../qs/Slider'
import { Segmented } from '../qs/Segmented'
import { IconButton } from '../qs/Icon'
import { animatable, toggleMotion } from '../hud/motion'

/** Sentence case for the library's short names ("polar" → "Polar"). */
const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s)
const familyOf = (id: string) => FAMILIES.find((f) => f.id === id)
const nameOf = (m: HudModule) => `${familyOf(m.family)?.title ?? m.family} · ${cap(m.label)}`

/** The MIME type a dragged library row carries: "family:variant", or "text". */
export const MARK_MIME = 'application/x-qs-mark'

/** Which library category a family belongs to. */
const catOf = (family: string) => CATEGORIES.find((c) => c.fams.includes(family as never))?.id ?? 'marks'

const TIERS: { v: 1 | 2 | 3; t: string }[] = [{ v: 1, t: 'Primary' }, { v: 2, t: 'Secondary' }, { v: 3, t: 'Tertiary' }]

/** A piece's size a step at a time (10%), with the size between. */
export function SizeStep({ k }: { k: string }) {
  const size = usePresent((p) => p.looks[k]?.size ?? 1)
  const setLook = usePresent((p) => p.setLook)
  const to = (v: number) => setLook(k, { size: Math.round(Math.min(3, Math.max(0.3, v)) * 10) / 10 })
  return (
    <span className="ly-size" data-tip="Size" data-tip-desc="This piece at a multiple of its own size." onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      <button type="button" onClick={() => to(size - 0.1)} aria-label="Smaller">−</button>
      <span>{Math.round(size * 100)}%</span>
      <button type="button" onClick={() => to(size + 0.1)} aria-label="Larger">+</button>
    </span>
  )
}

/** One library row: the name, its motion switch when it has something to animate, and a dot when it
 *  is on the view. */
export function LibRow({ on, name, drag, moves, onMoves, onToggle, onHover, onDragStart, sizeKey }: {
  on: boolean; name: string; drag?: string
  /** On the view: its size stepper (the piece's key). */
  sizeKey?: string
  /** Whether the piece moves with the clock; leave out for pieces with nothing to animate. */
  moves?: boolean; onMoves?: () => void
  onToggle: () => void; onHover?: (h: boolean) => void; onDragStart?: () => void
}) {
  return (
    <div role="switch" tabIndex={0} aria-checked={on} aria-label={name} className={'mk-row' + (on ? ' mk-row--on' : '') + (drag ? ' mk-row--drag' : '') + (moves != null ? ' mk-row--motion' : '')}
      draggable={!!drag}
      onDragStart={(e) => {
        if (!drag) return
        onHover?.(false)
        e.dataTransfer.setData(MARK_MIME, drag)
        e.dataTransfer.effectAllowed = 'copy'
        onDragStart?.()
      }}
      onClick={onToggle}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onToggle() } }}
      onPointerEnter={() => onHover?.(true)} onFocus={() => onHover?.(true)} onPointerLeave={() => onHover?.(false)} onBlur={() => onHover?.(false)}>
      <span className="mk-row__t">{name}</span>
      {on && sizeKey && <SizeStep k={sizeKey} />}
      {moves != null && (
        <button type="button" className={'mk-anim' + (moves ? ' mk-anim--on' : '')} aria-pressed={moves} aria-label={`Animate ${name}`}
          data-tip={moves ? 'Animated' : 'Holds still'} data-tip-desc={moves ? 'Moves with the clock under Animate. Click to hold it still.' : 'Keeps what it shows while the animation plays. Click to animate it.'}
          onClick={(e) => { e.stopPropagation(); onMoves?.() }} onKeyDown={(e) => e.stopPropagation()}>
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden><path d="M2 1.2v7.6L8.6 5z" /></svg>
        </button>
      )}
      <span className="mk-dot" aria-hidden />
    </div>
  )
}

/** One family: a header that opens and closes it (with how many of its variants are on), then its
 *  variants as rows. Hover a row to see it on the view, click to turn it on or off. ▶ beside a row: whether
 *  it moves (the cutting plane: whether it sweeps); the same switch is under Animate and output. */
function FamilyRows({ id, compose, open, onOpen, drag, onToggle, onPreview, onDragStart }: {
  id: string; compose: Record<string, string>; open: boolean; onOpen: () => void; drag: boolean
  onToggle: (fam: string, v: string, on: boolean) => void; onPreview?: (key: string | null, on: boolean) => void; onDragStart?: () => void
}) {
  const f = familyOf(id)
  const still = usePresent((p) => p.still)
  const sweep = usePresent((p) => p.stageReel.plane !== 'off')
  if (!f || !f.modules.length) return null
  const on = variantsOf(compose, f.id)
  return (
    <div className={'mk-fam' + (open ? ' mk-fam--open' : '')}>
      <button className="mk-fam__h" aria-expanded={open} onClick={onOpen} data-tip={f.desc} data-tip-side="left">
        <span className="mk-fam__chev" aria-hidden />
        <span className="mk-fam__t">{f.title}</span>
        {on.length > 0 && <span className={'mk-count' + (on.length > 1 ? ' mk-count--many' : '')}>{on.length} on</span>}
        <span className="mk-fam__n">{f.modules.length}</span>
      </button>
      {open && f.modules.map((m) => {
        const isOn = on.includes(m.id)
        return (
          <LibRow key={m.id} on={isOn} name={cap(m.label)} drag={drag ? keyOf(m) : undefined} sizeKey={m.family === 'plane' ? undefined : keyOf(m)}
            moves={!animatable(m) ? undefined : m.family === 'plane' ? sweep : !still[keyOf(m)]} onMoves={() => toggleMotion(m)}
            onToggle={() => { onToggle(f.id, m.id, !isOn); onPreview?.(keyOf(m), !isOn) }}
            onHover={(h) => onPreview?.(h ? keyOf(m) : null, isOn)}
            onDragStart={onDragStart} />
        )
      })}
    </div>
  )
}

/** The library: for each category in `cats`, its families (opened or closed) and their variants. With one
 *  category it is that category's page; with several, each gets a heading with its count. */
export function MarkLibrary({ compose, cats = CATEGORIES.map((c) => c.id), drag = false, opened, onOpen, onToggle, onPreview, onDragStart }: {
  compose: Record<string, string>; cats?: string[]; drag?: boolean
  /** Families opened; without these the library keeps its own. */
  opened?: string[]; onOpen?: (family: string) => void
  onToggle: (fam: string, id: string, on: boolean) => void
  /** Hovering: the row's key and whether it is on already; null when the pointer leaves. */
  onPreview?: (key: string | null, on: boolean) => void
  onDragStart?: () => void
}) {
  const [own, setOwn] = useState<string[]>([])
  const open = opened ?? own
  const toggle = onOpen ?? ((f: string) => setOwn((o) => (o.includes(f) ? o.filter((x) => x !== f) : [...o, f])))
  return (
    <div className="mk" onPointerLeave={() => onPreview?.(null, false)}>
      {CATEGORIES.filter((c) => cats.includes(c.id)).map((c) => (
        <div key={c.id} className="mk-group">
          {cats.length > 1 && <span className="mk-group__t">{c.title}{countOn(compose, c.fams) > 0 && <span className="mk-count">{countOn(compose, c.fams)} on</span>}</span>}
          {c.fams.map((fid) => (
            <FamilyRows key={fid} id={fid} compose={compose} open={open.includes(fid)} onOpen={() => toggle(fid)} drag={drag}
              onToggle={onToggle} onPreview={onPreview} onDragStart={onDragStart} />
          ))}
        </div>
      ))}
    </div>
  )
}

/** The element a piece is drawn in on the view (for PNGs). */
const pieceEl = (k: string) =>
  document.querySelector<HTMLElement>(`.stage__view .hud-layer > [data-hud="${k}"], .stage__view [data-hud="${k}"] > .hud-piece__body`)

/** The print grid's cell size, in mm when the grid is known. */
export function FloorSize() {
  const p = usePresent()
  const grid = useStore((s) => s.grid)
  const side = grid ? grid.n * grid.voxel_size : null
  return (
    <Slider label="Cell size" value={p.guides.div} min={1} max={32} step={1} ticks={8}
      format={(v) => (side ? `${(side / v).toFixed(side / v < 10 ? 1 : 0)} mm` : `${v} a side`)}
      onChange={(v) => p.setGuides({ div: v })} />
  )
}

/** What is on the view, grouped like the library (scene, marks, navigation, glyphs, data, controls) with
 *  a count per group. Click a row to open its settings (a piece selected on the view opens its row too):
 *  emphasis, line weight, dash spacing, size, back to its place, PNG. */
export function LayerList() {
  const p = usePresent()
  const mods = chosenOf(p.compose)
  type Item = { k: string; name: string; m?: HudModule; text?: string; guide?: 'box' | 'floor' }
  const groups: { id: string; title: string; items: Item[] }[] = [
    { id: 'guides', title: 'Guides and text', items: [
      ...(p.guides.box ? [{ k: 'guide:box', name: 'Bounding box', guide: 'box' as const }] : []),
      ...(p.guides.floor ? [{ k: 'guide:floor', name: 'Print grid', guide: 'floor' as const }] : []),
      ...p.texts.map((t) => ({ k: `text:${t.id}`, name: `Text · ${t.text}`, text: t.text })),
    ] },
    ...CATEGORIES.map((c) => ({ id: c.id, title: c.title, items: mods.filter((m) => catOf(m.family) === c.id).map((m) => ({ k: keyOf(m), name: nameOf(m), m })) })),
  ].filter((g) => g.items.length)
  if (!groups.length) return <span className="pd-empty">Nothing on the view yet.</span>
  // take a whole group off the view (guides off, notes gone, pieces removed)
  const clearGroup = (items: Item[]) => {
    for (const it of items) {
      if (it.guide) p.setGuides({ [it.guide]: false })
      else p.removePiece(it.k)
    }
    p.setHl(null)
  }
  return (
    <div className="ly" onPointerLeave={() => p.setHl(null)}>
      <div className="ly-all">
        <span className="ly-all__n">{groups.reduce((n, g) => n + g.items.length, 0)} on the view</span>
        <button className="pd-chip pd-chip--s" onClick={() => clearGroup(groups.flatMap((g) => g.items))} data-tip="Clear All" data-tip-desc="Takes every piece, guide and note off the view. Motion settings stay.">Clear All</button>
      </div>
      {groups.map((g) => (
        <div key={g.id} className="ly-group">
          <span className="ly-group__t">{g.title}<span className={'mk-count' + (g.items.length > 1 ? ' mk-count--many' : '')}>{g.items.length}</span>
            <button className="ly-group__x" onClick={() => clearGroup(g.items)} data-tip={`Clear ${g.title.toLowerCase()}`} data-tip-desc="Takes this group off the view.">Clear</button>
          </span>
          {g.items.map((it) => <LayerRow key={it.k} {...it} />)}
        </div>
      ))}
    </div>
  )
}

function LayerRow({ k, name, m, text, guide }: { k: string; name: string; m?: HudModule; text?: string; guide?: 'box' | 'floor' }) {
  const p = usePresent()
  const look = p.looks[k] ?? {}
  const open = p.sel === k
  const at = p.pos[`present|${k}`]
  const moved = !!at && !at.auto
  // every piece has a size: corner pieces zoom, marks on the object scale their own measures (markScale)
  const sized = !guide && m?.family !== 'plane'
  const changed = ['tier', 'weight', 'dash', 'size'].some((x) => look[x as keyof Look] != null)
  const remove = () => (guide ? p.setGuides({ [guide]: false }) : p.removePiece(k))
  const hasProps = !guide || guide === 'floor'
  const toggle = () => hasProps && p.setSel(open ? null : k)
  return (
    <div className={'ly-row' + (open ? ' ly-row--open' : '') + (look.hidden ? ' ly-row--hidden' : '')} onPointerEnter={() => p.setHl(k)}>
      <div className="ly-row__main" role="button" tabIndex={0} aria-expanded={hasProps ? open : undefined}
        onClick={toggle} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle() } }}>
        <span className="ly-row__t">{name}{at?.z ? <em> · fitted at {Math.round(at.z * 100)}%</em> : null}</span>
        <span className="ly-row__tools" onClick={(e) => e.stopPropagation()}>
          {sized && <SizeStep k={k} />}
          {m && animatable(m) && (
            <button type="button" className={'mk-anim' + ((m.family === 'plane' ? p.stageReel.plane !== 'off' : !p.still[k]) ? ' mk-anim--on' : '')} aria-label={`Animate ${name}`}
              data-tip={m.family === 'plane' ? 'Sweep' : 'Animate'} onClick={() => toggleMotion(m)}>
              <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden><path d="M2 1.2v7.6L8.6 5z" /></svg>
            </button>
          )}
          {!guide && <IconButton name={look.hidden ? 'eyeOff' : 'eye'} size={22} dim={look.hidden} title={look.hidden ? 'Show' : 'Hide'} onClick={() => p.setLook(k, { hidden: !look.hidden })} />}
          <IconButton name="clear" size={22} title="Remove" onClick={remove} />
        </span>
      </div>
      {open && guide === 'floor' && <div className="ly-props"><FloorSize /></div>}
      {open && !guide && (
        <div className="ly-props">
          {text != null && <input className="pd-in" value={text} aria-label="Text" onChange={(e) => p.setText(k.slice(5), e.target.value)} />}
          <Segmented<string> size="s" value={String(look.tier ?? 1)} onChange={(v) => p.setLook(k, { tier: +v as 1 | 2 | 3 })}
            options={TIERS.map((t) => ({ value: String(t.v), label: t.t }))} />
          {m && <Slider label="Line weight" value={look.weight ?? 1} min={0.25} max={3} step={0.05} ticks={11} format={(v) => `${v.toFixed(2)}×`} onChange={(v) => p.setLook(k, { weight: v })} />}
          {m && <Slider label="Dash spacing" value={look.dash ?? 1} min={0} max={3} step={0.05} ticks={12} format={(v) => (v === 0 ? 'solid' : `${v.toFixed(2)}×`)} onChange={(v) => p.setLook(k, { dash: v })} />}
          {sized && <Slider label="Size" value={look.size ?? 1} min={0.6} max={2.4} step={0.05} ticks={10} format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => p.setLook(k, { size: v })} />}
          <div className="pd-row">
            {moved && m && <button className="pd-chip pd-chip--s" onClick={() => p.setPos(`present|${k}`, null)}>Reset Position</button>}
            <button className="pd-chip pd-chip--s" onClick={() => { const el = pieceEl(k); if (el) savePng(el, m ? nameOf(m) : 'text').catch(() => {}) }}>Save PNG</button>
            <span className="pd-grow" />
            {changed && <button className="pd-chip pd-chip--s" onClick={() => p.setLook(k, { tier: undefined, weight: undefined, dash: undefined, size: undefined })}>Reset</button>}
          </div>
        </div>
      )}
    </div>
  )
}
