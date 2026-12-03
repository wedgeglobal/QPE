// Research, laid out as documentation: chapters down the left, the page in the middle, and the
// page's own headings on the right. The essay is one chapter (src/screens/Research.tsx, unchanged in
// its words); the engine chapters explain how each part works and quote the code that runs, read
// straight from app/*.py so the page cannot fall behind the program.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ClickableTile, CodeSnippet, Tag } from '@carbon/react'
import { CarryFig, Facts, Fig, Flow, PushFig, QubitFig, SplitFig } from './DocFigures'
import { ArrowRight } from '@carbon/react/icons'
import { BACK, Essay, SECTIONS } from '../screens/Research'

// ── the code that runs ───────────────────────────────────────────────────────────────────────────
const APP = import.meta.glob('../../../app/*.py', { query: '?raw', import: 'default', eager: true }) as Record<string, string>
const source = (file: string) => APP[`../../../app/${file}`] ?? ''

/** One function out of a Python file, as it is in the repository, without its docstring and notes
 *  (those are written for the people maintaining the service). */
function fn(file: string, name: string): string {
  const lines = source(file).split('\n')
  const start = lines.findIndex((l) => l.startsWith(`def ${name}(`))
  if (start < 0) return `# ${name} is not in ${file}`
  let end = start + 1
  while (end < lines.length && (lines[end] === '' || /^\s/.test(lines[end]))) end++
  const out: string[] = []
  let doc = false
  for (const raw of lines.slice(start, end)) {
    const t = raw.trim()
    if (doc) { if (t.endsWith('"""')) doc = false; continue }
    if (t.startsWith('"""')) { if (!(t.length > 3 && t.endsWith('"""'))) doc = true; continue }
    if (t.startsWith('#')) continue
    out.push(raw.replace(/\s+#\s.*$/, ''))
  }
  while (out.length && out[out.length - 1].trim() === '') out.pop()
  return out.join('\n')
}

function Code({ file, name, rows = 16 }: { file: string; name: string; rows?: number }) {
  const text = useMemo(() => fn(file, name), [file, name])
  return (
    <figure className="cq-code">
      <figcaption><code>app/{file}</code><span>{name}()</span></figcaption>
      <CodeSnippet type="multi" feedback="Copied" maxCollapsedNumberOfRows={rows} showMoreText="Show More" showLessText="Show Less" aria-label={`${name} in app/${file}`}>{text}</CodeSnippet>
    </figure>
  )
}

function Shot({ src, alt, children }: { src: string; alt: string; children: ReactNode }) {
  return (
    <figure className="cq-shot">
      <img src={`${import.meta.env.BASE_URL}research/${src}`} alt={alt} loading="lazy" />
      <figcaption>{children}</figcaption>
    </figure>
  )
}

/** A heading the outline on the right can find. */
function H({ id, children }: { id: string; children: string }) {
  return <h2 className="cq-doc__h" id={id} data-anchor={children}>{children}</h2>
}
const P = ({ children }: { children: ReactNode }) => <p className="cq-doc__p">{children}</p>

// ── chapters ─────────────────────────────────────────────────────────────────────────────────────
type PageId = 'home' | 'essay' | 'territory' | 'blur' | 'subdivide' | 'material' | 'render' | 'import' | 'agent'
interface Page { id: PageId; slug: string; group: string; t: string; lead: string; date: string; tag?: string; anchors?: { id: string; t: string }[]; body: (go: (p: PageId) => void) => ReactNode }

const LOG: { date: string; t: string; d: string; to: PageId }[] = [
  { date: '3 December 2026', t: 'QPE, Quantum Procedural Engine', d: 'A new name: a 3D design workspace where each transform is an engine. Quantum Territory gets its own chapter.', to: 'territory' },
  { date: '2 December 2026', t: 'Quantum Material, in Beta', d: 'An asset pack’s base colour and ambient occlusion are baked into the cells and carried through the transform.', to: 'material' },
  { date: '2 December 2026', t: 'Asset packs and more formats', d: 'FBX, GLB, glTF and USDZ open directly. A .zip from Fab or Quixel is unpacked into its mesh and maps.', to: 'import' },
  { date: '2 December 2026', t: 'Quantum Agent, planned', d: 'A place on the roadmap: the whole pipeline as tools an AI agent can run, one piece or a batch.', to: 'agent' },
  { date: '1 December 2026', t: 'Quantum Subdivision, in Beta', d: 'A third transform: faces split generation by generation, and a measurement sets how each region folds.', to: 'subdivide' },
  { date: 'October 2026', t: 'Quantum Authorship', d: 'The essay: who is the author of a sculpture carved by quantum measurement?', to: 'essay' },
]

// every chapter has its own address, #research/<slug>, so a link opens it and Back and Forward move between chapters
const hrefOf = (id: PageId) => { const g = PAGES.find((p) => p.id === id)?.slug; return g ? `#research/${g}` : '#research' }
const pageOfHash = (): PageId => PAGES.find((p) => p.slug && location.hash === `#research/${p.slug}`)?.id ?? 'home'

const PAGES: Page[] = [
  {
    id: 'home', slug: '', group: '', t: 'Research', date: '3 December 2026',
    lead: 'A 3D design workspace where quantum measurement takes part in making form. Each chapter is one engine: what it does to a form, which measurement drives it, and what has changed.',
    body: (go) => (
      <>
        <P>The engines here are built on two engines of Moth’s Atlas: <code>comet-qrng-v1</code>, which returns random bytes measured on quantum hardware, and <code>blur-core-v1</code>, which blurs a grid of any dimension. Atlas has no 3D engines of its own.</P>
        <H id="chapters">Chapters</H>
        <div className="cq-doc__tiles">
          {PAGES.filter((p) => p.id !== 'home').map((p) => (
            <ClickableTile key={p.id} className="cq-doc__tile" href={hrefOf(p.id)} onClick={(e) => { e.preventDefault(); go(p.id) }}>
              <span className="cq-doc__tilek">{p.group}</span>
              <span className="cq-doc__tilet">{p.t}{p.tag && <Tag size="sm" type={p.tag === 'Planned' ? 'gray' : 'purple'}>{p.tag}</Tag>}</span>
              <span className="cq-doc__tiled">{p.lead}</span>
              <ArrowRight size={20} className="cq-doc__tilego" />
            </ClickableTile>
          ))}
        </div>
        <H id="latest">Latest</H>
        <ol className="cq-doc__log">
          {LOG.map((l) => (
            <li key={l.t}>
              <time>{l.date}</time>
              <a href={hrefOf(l.to)} onClick={(e) => { e.preventDefault(); go(l.to) }}>{l.t}</a>
              <span>{l.d}</span>
            </li>
          ))}
        </ol>
      </>
    ),
  },
  {
    id: 'essay', slug: 'quantum-authorship', group: 'Essay', t: 'Quantum Authorship', date: 'October 2026',
    lead: 'Co-creating with uncertainty: designers co-author 3D form with quantum measurement, instead of handcrafting or fully controlling it.',
    anchors: [...SECTIONS, ...BACK].map((s) => ({ id: s.id, t: s.t })),
    body: () => <div className="rs cq-doc__essay"><Essay /></div>,
  },
  {
    id: 'territory', slug: 'quantum-territory', group: 'Engines', t: 'Quantum Territory', date: '3 December 2026',
    lead: 'The form is divided into nations, one qubit each. Every turn each nation is asked one question, the qubits are measured, and the answers add and remove cells.',
    body: () => (
      <>
        <H id="ter-what">What it does</H>
        <P>Quantum Territory treats the solid cells of the grid as land. The land is divided into neighbouring regions called nations, twelve by default, and each nation gets one qubit. The nations then act turn by turn: they take cells from each other, build walls, grow, split, drift away or erode. In Design this engine is the Evolve transform.</P>
        <P>You get a form with cracks, walls, islands and outgrowths, and the whole history that made it: every turn can be played back, and each mark on the form belongs to one nation’s answer on one turn.</P>

        <H id="ter-flow">The workflow</H>
        <Fig label="Five boxes in a row joined by arrows: Voxel grid, Nations, Prepare, Measure, Act. A dashed arrow loops from Act back to Prepare, marked once per turn."
          caption="The whole transform. Prepare, Measure and Act repeat once per turn; founding the nations happens once.">
          <Flow loop={{ from: 2, to: 4, note: 'Once per turn' }} steps={[
            { t: 'Voxel grid', d: 'From step 2' },
            { t: 'Nations', d: 'One qubit each' },
            { t: 'Prepare', d: 'Wants and ties' },
            { t: 'Measure', d: 'One question each' },
            { t: 'Act', d: 'Cells change' },
          ]} />
        </Fig>
        <ol className="cq-doc__steps">
          <li><b>Nations.</b> The solid cells are grouped by position into regions. Each region is a nation with one qubit.</li>
          <li><b>Prepare.</b> Each qubit is turned towards what its nation wants: attack, defend or explore. Neighbouring nations are entangled, more strongly the closer their tie.</li>
          <li><b>Measure.</b> Each nation is asked one of the three questions, and all the qubits are measured together. Only one question can be asked of a qubit at a time. Two closely tied nations are asked the same question, so they tend to act together.</li>
          <li><b>Act.</b> The question and the yes or no decide what the nation does to its cells this turn.</li>
          <li><b>Update.</b> Losing land raises the wish to attack, gaining it the wish to defend, and fighting weakens a tie. Then the next turn begins.</li>
        </ol>

        <H id="ter-actions">The six actions</H>
        <Facts head={['Asked, answer', 'What happens to the form']} rows={[
          ['Attack, yes', 'Attack: the nation takes the layer of a neighbour that touches it. Two nations attacking each other wipe out both fronts and open a crack.'],
          ['Attack, no', 'Flee: the nation breaks contact with its least friendly neighbour and moves one cell outwards. Enough of this makes an island.'],
          ['Defend, yes', 'Fortify: a layer is built on the outer surface near the border.'],
          ['Defend, no', 'Split: the far half becomes a new nation.'],
          ['Explore, yes', 'Grow: gaps inside the borders fill and the nation grows outwards.'],
          ['Explore, no', 'Wither: the cells that reach furthest fall off.'],
        ]} />
        <P>The more a nation is entangled with others, the closer its chance of a no is to a half. Ties buy acting together, at the cost of fleeing, splitting and withering more easily.</P>
        <Code file="nations.py" name="measure" rows={12} />

        <H id="ter-random">Where the randomness comes from</H>
        <P>Founding the nations, choosing each turn’s questions and settling each measurement all draw on one stream of random numbers. With This computer, the stream is a seeded generator: the same run name gives the same history. With Atlas, one job to <code>comet-qrng-v1</code> returns a pool of random bytes measured on a simulator or a real chip, and the history is computed from that pool. The pool is saved with the result, so the run can be traced back to its measurements.</P>

        <H id="ter-settings">Settings</H>
        <Facts head={['Setting', 'What it changes']} rows={[
          ['Nations', 'How many regions the form is split into at the start. At most 16 are alive at once.'],
          ['Turns', 'How long the history runs. A shorter run is the beginning of a longer one.'],
          ['Growth reach', 'How far walls and growth may go beyond the original surface, as a share of the grid. At 0 the form only loses cells.'],
          ['Grooves', 'Carves a groove one cell wide along the borders, so they show in a single-colour print.'],
        ]} />

        <H id="ter-try">Try it</H>
        <P>In Design, voxelise a model, open Transform and choose Evolve. Run it with This computer, then play the turns in the Result panel. Use New Variation for another history from the same settings.</P>

        <H id="ter-limits">Limits</H>
        <P>Every turn works over a box round the model with room to grow, so the cost follows the size of that box and not the grid: a small model can run at 256³, and a model that fills a fine grid is refused above 6 million cells. With a pseudo-random stream under the same rules the forms look much the same; what the quantum run adds is the record of where each decision came from.</P>
      </>
    ),
  },
  {
    id: 'blur', slug: 'quantum-blur', group: 'Engines', t: 'Quantum Blur', date: '2 December 2026',
    lead: 'The grid is written onto qubits, each qubit is turned a little, and the grid is read back. Cells spread into their neighbours.',
    body: () => (
      <>
        <H id="blur-idea">The idea</H>
        <P>A voxel grid holds one number per cell: how much of that cell the model fills. Quantum Blur treats the whole grid as the state of a register of qubits. Each cell’s value becomes an amplitude, and the position of a cell along each axis is written in a Gray code, so that neighbouring cells differ by one qubit.</P>
        <P>Turning one qubit then mixes every cell with the neighbour that differs in that bit. A small turn of the lowest qubit moves a little of each cell into the cell beside it. The same turn on a high qubit moves it across half the grid. Reading the probabilities back gives a new grid of the same size and the same total.</P>
        <Shot src="blur.png" alt="Four dot matrices of one slice through a sphere. The first is a clean disc. In the next three the edge breaks into a halo of smaller dots and the inside thins.">One slice through a sphere at 32³: the input, then strength 0.2, 0.4 and 0.6. Dot size is the cell’s value. Unlike a Gaussian blur, the spread is uneven: it follows the bit pattern of the positions.</Shot>
        <H id="blur-code">The circuit</H>
        <P>Strength sets the angle. Reach sets how the angle is shared between qubits: at 0 only the low qubits turn, so the blur stays local; at 1 every qubit turns alike and material jumps across the grid. Style is the gate sequence, X or Y rotations.</P>
        <Code file="emulator.py" name="quantum_blur" rows={22} />
        <P>This is the local emulation. On Atlas the same parameters run as <code>blur-core-v1</code>, and a grid larger than the register is cut into tiles first, so the preview and the real run agree.</P>
        <Code file="emulator.py" name="quantum_blur_tiled" rows={10} />
        <H id="blur-limits">Limits</H>
        <P>The emulation was compared with two Atlas results at 32³ and matched closely, but the result that counts is the one Atlas returns. With shots set, the grid is sampled rather than read exactly, and the form picks up grain.</P>
      </>
    ),
  },
  {
    id: 'subdivide', slug: 'quantum-subdivision', group: 'Engines', t: 'Quantum Subdivision', tag: 'Beta', date: '2 December 2026',
    lead: 'A coarse cage round the model is split again and again. Before each split every part of the surface is measured, and the answer decides whether it bulges or sinks.',
    body: () => (
      <>
        <H id="sub-what">What it does</H>
        <P>Quantum Subdivision turns a simple form into an ornamented one. It starts from a blocky version of your model and refines it a few times. Each time, the surface is split into smaller faces, and a quantum measurement decides how each part of the surface folds: out or in, sharp or soft.</P>
        <P>You get a form with large folds and fine detail that follow the shape of your model, and that differ from one part of the surface to another. The same settings and run name give the same form again.</P>
        <Shot src="subdivide.png" alt="Four dot-matrix silhouettes in greys. The first is blocky. Each one after is rounder, with bulges and hollows that differ between the grey regions.">A sphere’s cage and three generations, seen from the front. Each grey is a region with its own qubit. Regions that answered differently fold differently.</Shot>

        <H id="sub-flow">The workflow</H>
        <Fig label="Six boxes in a row joined by arrows: Voxel grid, Cage, Regions, Measure, Split, Back to voxels. A dashed arrow loops from Split back to Measure, marked once per generation."
          caption="The whole transform. Measure and Split repeat once per generation; everything else happens once.">
          <Flow loop={{ from: 3, to: 4, note: 'Once per generation' }} steps={[
            { t: 'Voxel grid', d: 'From step 2' },
            { t: 'Cage', d: 'A blocky shell' },
            { t: 'Regions', d: 'One qubit each' },
            { t: 'Measure', d: 'One question each' },
            { t: 'Split', d: 'Faces × 4' },
            { t: 'Back to voxels', d: 'Ready for Mesh' },
          ]} />
        </Fig>
        <ol className="cq-doc__steps">
          <li><b>Cage.</b> The voxel grid is reduced to a coarse shell of square faces, a few blocks across. This is the control mesh.</li>
          <li><b>Regions.</b> The faces of the cage are grouped into patches. Each patch is a region and gets one qubit. Neighbouring regions are entangled.</li>
          <li><b>Measure.</b> Every region is asked one question out of three, and all the qubits are measured together.</li>
          <li><b>Split.</b> Every face becomes four. The measured answers set how far the new points move, region by region.</li>
          <li><b>Repeat.</b> Steps 3 and 4 run once per generation. Child faces stay in their parent’s region, so a region builds up its own history.</li>
          <li><b>Back to voxels.</b> The final mesh is filled back into the grid, so Mesh and Export work as for the other transforms.</li>
        </ol>

        <H id="sub-split">One split</H>
        <P>This part is classical. It is Catmull-Clark subdivision, the standard way to refine a mesh: put a new point in the middle of every face and every edge, connect them, and nudge the old vertices. Done plainly, it only smooths.</P>
        <Fig label="A square, an arrow, and the same square divided into four with a large dot in the centre, open dots at the middle of each edge and small squares at the corners. A legend names them face point, edge point and old vertex."
          caption="One face before and after a split. Three kinds of point, each with its own weight.">
          <SplitFig />
        </Fig>
        <P>Michael Hansmeyer added weights to this procedure. A weight moves a point along the surface normal instead of leaving it flat. There is one weight for face points, one for edge points and one for old vertices. Different weights in different places turn smoothing into ornament. In his work the weights are chosen by hand. Here they are measured.</P>
        <Fig label="Three side views of a face. In the first the middle point is lifted above the dashed flat line. In the second it stays on the line. In the third it sits below the line."
          caption="A face from the side. The sign of the weight sets the direction, its size sets the distance.">
          <PushFig />
        </Fig>
        <Code file="subdivide.py" name="subdivide_once" rows={20} />

        <H id="sub-quantum">The quantum part</H>
        <P>Each region has one qubit. A qubit’s state is an arrow inside a sphere, and the arrow has three components. They are matched to the three weights: one for faces, one for edges, one for vertices.</P>
        <P>A qubit can only be measured along one axis at a time. So each generation, every region is asked one question: about its faces, its edges or its vertices. The axis the arrow leans towards most is the likeliest question.</P>
        <Fig label="Two spheres with three axes labelled face, edge and vertex. In the first a short arrow points between the axes. An arrow marked asked: face leads to the second sphere, where the arrow reaches the end of one axis."
          caption="One region’s qubit before and after it is asked about its faces.">
          <QubitFig />
        </Fig>
        <Facts head={['For the question', 'What the region gets']} rows={[
          ['That was asked', 'A definite answer, 1 or 0. The weight goes to its full value: pushed out for 1, pressed in for 0.'],
          ['Not asked', 'The odds it had before the measurement. These weights are smaller and smooth.'],
        ]} />
        <P>Entanglement links neighbouring regions. Entangled neighbours tend to answer the same way, so a whole area swells or sinks together. The more a region is entangled, the weaker its unasked weights are.</P>
        <P>After each generation a region remembers its answer and leans away from the question it was just asked, so it is usually asked something else next time. The distance points move shrinks every generation. Early answers make the big folds and late answers the fine detail.</P>
        <Code file="subdivide.py" name="run" rows={24} />

        <H id="sub-settings">Settings</H>
        <Facts head={['Setting', 'What it changes']} rows={[
          ['Generations', 'How many times the surface is split and measured. Each one multiplies the faces by four.'],
          ['Extrusion', 'How far points move along the normal. At 0 the result is plain smoothing.'],
          ['Regions', 'How many patches the surface is divided into, and so how many qubits.'],
          ['Cage', 'How coarse the starting shell is. Fewer blocks give bolder folds.'],
          ['Interpolation', 'How much an answer also sharpens or flattens edges and corners.'],
          ['Decay', 'How much smaller each generation’s movement is than the one before.'],
          ['Entanglement', 'How strongly neighbouring regions are linked.'],
          ['Blend', 'How soft the borders between regions are. 0 keeps a hard line.'],
          ['Random numbers from', 'This computer (seeded by the run name) or measured on Atlas.'],
        ]} />

        <H id="sub-try">Try it</H>
        <P>In Design, voxelise a model, open Transform and choose Subdivide. Start with 3 generations and 6 regions. Use New Variation for another outcome from the same settings. The Result panel plays the generations one by one.</P>

        <H id="sub-limits">Limits</H>
        <P>The result returns to the voxel grid, so detail finer than a cell is lost there. Subdivide works up to 128³, at most 6 generations and 12 regions, and stops splitting at 400,000 faces.</P>
      </>
    ),
  },
  {
    id: 'material', slug: 'quantum-material', group: 'Engines', t: 'Quantum Material', tag: 'Beta', date: '2 December 2026',
    lead: 'The colour of an asset pack is put into the cells and goes through the same transform as the form.',
    body: () => (
      <>
        <H id="mat-what">What it does</H>
        <P>Quantum Material carries the colour of a textured model through a transform. Without it, a transform keeps the shape and loses the texture: the result comes out plain. With it, the result is coloured, and the colour has been changed by the same quantum process as the form.</P>
        <P>It works with an asset pack: a .zip with a mesh and its texture maps, as downloaded from Fab or Quixel.</P>

        <H id="mat-flow">The workflow</H>
        <Fig label="Six boxes in a row joined by arrows: Asset pack, Bake, Transform, Divide, Fill, Paint."
          caption="From the pictures on the surface to colour on the new surface.">
          <Flow steps={[
            { t: 'Asset pack', d: 'Mesh and maps' },
            { t: 'Bake', d: 'Colour into cells' },
            { t: 'Transform', d: 'Same as the form' },
            { t: 'Divide', d: 'Colour ÷ weight' },
            { t: 'Fill', d: 'Empty cells' },
            { t: 'Paint', d: 'On the new mesh' },
          ]} />
        </Fig>
        <ol className="cq-doc__steps">
          <li><b>Asset pack.</b> The .zip is opened. The mesh is loaded and each picture is recognised as a kind of map.</li>
          <li><b>Bake.</b> The colour is moved from the pictures into the voxel grid, one colour per cell.</li>
          <li><b>Transform.</b> The colour grid goes through the same operation as the form.</li>
          <li><b>Divide.</b> The transformed colour is divided by the transformed weight, which gives the true colour of each cell.</li>
          <li><b>Fill.</b> Cells with no colour take the colour of the nearest cell that has one.</li>
          <li><b>Paint.</b> Each vertex of the new mesh takes the colour of the cell it sits in.</li>
        </ol>

        <H id="mat-bake">Bake</H>
        <P>A texture is a flat picture wrapped onto a surface. The transforms work on cells and know nothing about pictures, and the surface cut from the result is a new one with no link to the old pictures. So the colour has to be in the cells before the transform starts.</P>
        <P>Points are scattered evenly over the model’s surface, about 24 per surface cell. Each point reads the base colour at its place in the picture, darkens it by the ambient occlusion map if there is one, and adds it to the cell it falls in. Two grids come out: colour times weight, and weight. The weight is how many points fell in a cell.</P>
        <Code file="material.py" name="bake" rows={18} />

        <H id="mat-carry">Through the transform</H>
        <P>Why two grids? Most cells are empty. If the colour were blurred on its own, it would mix with the empty cells around it and fade towards black at every edge. Blurring colour times weight and weight by the same operation, then dividing one by the other, removes that effect. Colour then spreads exactly the way matter spreads.</P>
        <Fig label="Three rows of ten cells. In the first, four cells in the middle are evenly dark. In the second the dark band is wider and fades at both ends. In the third it is wider and evenly dark."
          caption="One row of cells through a blur. Dashed cells are empty. Blurred alone, the colour fades into them. Divided by the blurred weight, it keeps its strength.">
          <CarryFig />
        </Fig>
        <Facts head={['Transform', 'What happens to the colour']} rows={[
          ['Blur on this computer', 'Blurred by the same quantum blur as the form.'],
          ['Blur on Atlas', 'Blurred by the local emulation with the same settings, so colour costs no credits.'],
          ['Evolve', 'Stays where it is. The new surface picks it up from the cells.'],
          ['Subdivide', 'Stays where it is. The new surface picks it up from the cells.'],
        ]} />
        <Code file="material.py" name="carry" rows={12} />
        <Shot src="material.png" alt="Two dot matrices of a weathered wooden plank seen from above, in browns and greys. In the second the outline is ragged and the grain has smeared.">A weathered plank at 96³, from above: the baked colour, then the colour after a quantum blur at strength 0.45.</Shot>

        <H id="mat-fill">Fill and paint</H>
        <P>A transform can grow the form into cells that never had colour. Those cells take the colour of the nearest cell that has one, so every part of the new surface is coloured. The mesh then takes one colour per vertex from the cell under it.</P>
        <Code file="material.py" name="fill" rows={10} />

        <H id="mat-maps">Which maps are used</H>
        <Facts head={['Map', 'Status']} rows={[
          ['Base colour', 'Used. This is the colour that is baked.'],
          ['Ambient occlusion', 'Used. It darkens the base colour in creases.'],
          ['Normal, bump', 'Recognised and listed. Not used yet.'],
          ['Roughness, gloss, specular, cavity', 'Recognised and listed. Not used yet.'],
        ]} />

        <H id="mat-try">Try it</H>
        <P>In Design, open Model, choose Open File and pick an asset pack .zip. A Material panel appears under Model with the maps it found and a switch to show the colour. Run any transform, build the mesh, and in Export tick Material colour with OBJ, GLB or PLY.</P>

        <H id="mat-limits">Limits</H>
        <P>The colour is one value per cell, so it is as coarse as the grid. A finer grid gives finer colour. It is saved as vertex colours, not as a new texture, and STL holds no colour at all. A pack needs a base colour map and a mesh with UVs; without them the form stays plain.</P>
      </>
    ),
  },
  {
    id: 'render', slug: 'quantum-render', group: 'Engines', t: 'Quantum Render', tag: 'Planned', date: '3 December 2026',
    lead: 'Lighting and rendering of the designed form, driven by measurement like the other engines.',
    body: () => (
      <>
        <H id="render-idea">The idea</H>
        <P>The Render tab composes images of a form with ordinary lighting. Quantum Render would make lighting and rendering an engine of their own, so that the picture of a form also carries a measurement.</P>
        <H id="render-status">Status</H>
        <P>Not started. This page holds the place among the engines.</P>
      </>
    ),
  },
  {
    id: 'import', slug: 'models-and-asset-packs', group: 'Technical Docs', t: 'Models and Asset Packs', date: '2 December 2026',
    lead: 'Which files open, and how a pack from Fab or Quixel is taken apart.',
    body: () => (
      <>
        <H id="imp-formats">Formats</H>
        <P>A mesh opens from <code>.fbx</code>, <code>.glb</code>, <code>.gltf</code>, <code>.usdz</code>, <code>.obj</code>, <code>.stl</code>, <code>.ply</code> or <code>.off</code>, up to 1 GB. Several objects in one file are joined. FBX, glTF and USD say which way is up, and that is used unless the up axis was already changed by hand.</P>
        <P>FBX is read by a small reader written for this program, which takes the geometry and UVs and leaves out bones, animation and materials. Only binary FBX is read. USDZ needs the <code>usd-core</code> package beside the service. A <code>.gltf</code> that points at a separate <code>.bin</code> opens from a .zip of its folder.</P>
        <Code file="assets.py" name="load_fbx" rows={16} />
        <H id="imp-packs">Asset packs</H>
        <P>A .zip is unpacked beside the input files. If it holds several meshes, the format that carries UVs is preferred, then the largest file. Each picture is matched to a kind of map by the last word of its name that is known.</P>
        <Code file="assets.py" name="map_kind" rows={10} />
        <Code file="assets.py" name="scan" rows={14} />
        <P>The maps that were found are listed under Model, with the ones in use marked. See Material for what happens to them.</P>
      </>
    ),
  },
  {
    id: 'agent', slug: 'quantum-agent', group: 'Roadmap', t: 'Quantum Agent', tag: 'Planned', date: '2 December 2026',
    lead: 'The whole pipeline, open to an AI agent: it loads a model, sets the grid and the transform, runs them and exports, one piece or a batch.',
    body: () => (
      <>
        <H id="agent-idea">The idea</H>
        <P>Everything the program does by hand should also be reachable by an agent. An agent opens a model, voxelises it, picks a transform and its settings, runs it, builds the mesh and exports the files, and can do so for many models or many variations in a row.</P>
        <H id="agent-plan">What it would take</H>
        <P>The service already answers each step over HTTP. The plan is to describe those steps as tools, most likely as an MCP server beside the service: open a model, voxelise, transform, mesh, export, and read back the report of each. A batch is then a list of runs the agent works through, with the settings of every piece saved beside it.</P>
        <H id="agent-status">Status</H>
        <P>Not started. This page holds the place on the roadmap.</P>
      </>
    ),
  },
]

const GROUPS = ['Essay', 'Engines', 'Technical Docs', 'Roadmap']

export function ResearchPage() {
  const scroller = useRef<HTMLDivElement>(null)
  const [id, setId] = useState<PageId>(pageOfHash)
  const [anchors, setAnchors] = useState<{ id: string; t: string }[]>([])
  const [here, setHere] = useState('')
  const page = PAGES.find((p) => p.id === id) ?? PAGES[0]
  const go = (p: PageId) => {
    if (location.hash !== hrefOf(p)) history.pushState(null, '', hrefOf(p))
    setId(p); scroller.current?.scrollTo({ top: 0 })
  }
  useEffect(() => {
    const onPop = () => { if (location.hash.startsWith('#research')) { setId(pageOfHash()); scroller.current?.scrollTo({ top: 0 }) } }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])
  const jump = (a: string) => document.getElementById(a)?.scrollIntoView({ behavior: 'smooth', block: 'start' })

  // the outline: the page's own headings, and the one nearest the top of the reading area
  useEffect(() => {
    const root = scroller.current
    if (!root) return
    const list = page.anchors ?? [...root.querySelectorAll<HTMLElement>('[data-anchor]')].map((el) => ({ id: el.id, t: el.dataset.anchor ?? '' }))
    setAnchors(list)
    const pick = () => {
      const top = root.getBoundingClientRect().top + 140
      let cur = list[0]?.id ?? ''
      for (const a of list) {
        const el = document.getElementById(a.id)
        if (el && el.getBoundingClientRect().top <= top) cur = a.id
      }
      setHere(cur)
    }
    pick()
    root.addEventListener('scroll', pick, { passive: true })
    return () => root.removeEventListener('scroll', pick)
  }, [page])

  return (
    <div className="cq-docs">
      <nav className="cq-docs__nav" aria-label="Research chapters">
        <a href="#research" className={'cq-docs__link' + (id === 'home' ? ' is-on' : '')} onClick={(e) => { e.preventDefault(); go('home') }}>Overview</a>
        {GROUPS.map((g) => (
          <div key={g} className="cq-docs__group">
            <span className="cq-docs__groupt">{g}</span>
            {PAGES.filter((p) => p.group === g).map((p) => (
              <a key={p.id} href={hrefOf(p.id)} className={'cq-docs__link' + (id === p.id ? ' is-on' : '')} onClick={(e) => { e.preventDefault(); go(p.id) }}>
                {p.t}{p.tag && <Tag size="sm" type={p.tag === 'Planned' ? 'gray' : 'purple'}>{p.tag}</Tag>}
              </a>
            ))}
          </div>
        ))}
      </nav>
      <div className="cq-docs__scroll" ref={scroller}>
        <header className="cq-docs__head">
          <span className="cq-docs__crumb">Research{page.group && ` / ${page.group}`}</span>
          <h1 className="cq-docs__t">{page.t}{page.tag && <Tag type={page.tag === 'Planned' ? 'gray' : 'purple'}>{page.tag}</Tag>}</h1>
          <p className="cq-docs__lead">{page.lead}</p>
          <span className="cq-docs__date">Updated {page.date}</span>
        </header>
        <div className="cq-docs__body">
          <article className="cq-doc" key={page.id}>{page.body(go)}</article>
          {anchors.length > 1 && (
            <aside className="cq-docs__toc" aria-label="On this page">
              <span className="cq-docs__groupt">On this page</span>
              {anchors.map((a) => <a key={a.id} href={`#${a.id}`} className={here === a.id ? 'is-on' : ''} onClick={(e) => { e.preventDefault(); jump(a.id) }}>{a.t}</a>)}
            </aside>
          )}
        </div>
      </div>
    </div>
  )
}
