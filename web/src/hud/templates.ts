// The built-in templates of the Visual view: whole layouts made of library pieces, switched from the
// strip above the view. A template only chooses pieces and where they sit; shading, motion and the
// frame stay as they are. Saving one makes it a composition of your own.
import type { Saved } from '../present'

const tpl = (id: string, name: string, compose: Record<string, string>, pos: Saved['pos'] = {}, looks: Saved['looks'] = {}): Saved =>
  ({ id: `tpl:${id}`, name, compose, pos, looks, texts: [], guides: { box: false, floor: false, div: 13 } })

const big = { size: 1.6 }

export const TEMPLATES: (Saved & { about: string })[] = [
  // one template per method of the Modify step
  {
    ...tpl('blur', 'Blur', { frame: 'v1', blur: 'v1,v2', charts: 'v6', slicecard: 'v3', cards: 'v1' },
      { 'blur:v1': { x: 0.05, y: 0.08 }, 'blur:v2': { x: 0.74, y: 0.08 }, 'slicecard:v3': { x: 0.05, y: 0.62 }, 'cards:v1': { x: 0.76, y: 0.62 }, 'charts:v6': { x: 0.5, y: 0.86, c: true } },
      { 'blur:v1': { size: 1.4 }, 'blur:v2': { size: 1.3 }, 'slicecard:v3': { size: 1.3 }, 'cards:v1': { size: 1.3 }, 'charts:v6': { size: 2.2 } }),
    about: 'A Blur run: strength, reach and style, what each qubit mixes, one real row through the circuit and the densities it leaves.',
  },
  {
    ...tpl('evolve', 'Evolve', { frame: 'v2', selection: 'v5', sheet: 'v2', evolve: 'v7,v8,v6,v1,v2' },
      { 'sheet:v2': { x: 0.5, y: 0.06, c: true }, 'evolve:v7': { x: 0.05, y: 0.08 }, 'evolve:v8': { x: 0.7, y: 0.08 }, 'evolve:v6': { x: 0.05, y: 0.66 }, 'evolve:v1': { x: 0.76, y: 0.62 }, 'evolve:v2': { x: 0.5, y: 0.88, c: true } },
      { 'sheet:v2': { size: 1.2 }, 'evolve:v7': { size: 1.4 }, 'evolve:v8': { size: 1.4 }, 'evolve:v6': { size: 1.3 }, 'evolve:v1': { size: 1.3 }, 'evolve:v2': { size: 1.5 } }),
    about: 'An Evolve run over its turns: the leading nation, alliances and attacks, the log, every nation by territory, and the territory over the whole history.',
  },
  {
    ...tpl('subdivide', 'Subdivide', { frame: 'v1', sheet: 'v2', subdivide: 'v1,v2', stages: 'v3', cards: 'v2' },
      { 'sheet:v2': { x: 0.5, y: 0.06, c: true }, 'subdivide:v1': { x: 0.05, y: 0.08 }, 'subdivide:v2': { x: 0.76, y: 0.08 }, 'cards:v2': { x: 0.76, y: 0.62 }, 'stages:v3': { x: 0.5, y: 0.84, c: true } },
      { 'sheet:v2': { size: 1.2 }, 'subdivide:v1': { size: 1.4 }, 'subdivide:v2': { size: 1.4 }, 'cards:v2': { size: 1.3 }, 'stages:v3': { size: 1.4 } }),
    about: 'A Subdivide run: generations, regions and folds as they are set, the faces it made, and the form before and after.',
  },
  { ...tpl('data', 'Data', { sheet: 'v1' }, { 'sheet:v1': { x: 0.05, y: 0.07 } }, { 'sheet:v1': { size: 1.5 } }), about: 'The run as plain figures down the left.' },
  {
    ...tpl('dashboard', 'Dashboard', { frame: 'v1', orbit: 'v1', sheet: 'v2', meta: 'v5,v2,v4', camera: 'c2', captures: 'v1' },
      { 'meta:v5': { x: 0.05, y: 0.08 }, 'sheet:v2': { x: 0.5, y: 0.1, c: true }, 'meta:v2': { x: 0.76, y: 0.08 }, 'camera:c2': { x: 0.05, y: 0.72 }, 'meta:v4': { x: 0.76, y: 0.72 }, 'captures:v1': { x: 0.5, y: 0.88, c: true } },
      { 'meta:v5': { size: 1.3 }, 'sheet:v2': { size: 1.3 }, 'meta:v2': big, 'meta:v4': big, 'camera:c2': big, 'captures:v1': { size: 1.4 } }),
    about: 'An instrument panel: reticle, camera, scene and captures.',
  },
  {
    ...tpl('shot', 'Shot', { sheet: 'v3' }),
    about: 'One framed shot with its figures.',
  },
  {
    ...tpl('history', 'History', { frame: 'v1', orbit: 'v1', meta: 'v1,v2', captures: 'v1', stages: 'v1' },
      { 'meta:v1': { x: 0.05, y: 0.08 }, 'meta:v2': { x: 0.76, y: 0.08 }, 'stages:v1': { x: 0.5, y: 0.78, c: true }, 'captures:v1': { x: 0.5, y: 0.93, c: true } }, { 'meta:v1': big, 'meta:v2': big, 'stages:v1': { size: 1.5 }, 'captures:v1': { size: 1.4 } }),
    about: 'The four stages and the runs of this session.',
  },
]
