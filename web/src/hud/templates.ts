// The built-in templates of the Render view: whole layouts made of library pieces, switched from the
// strip above the view. A template only chooses pieces and where they sit; shading, motion and the
// frame stay as they are. Saving one makes it a composition of your own.
import type { Saved } from '../present'

const tpl = (id: string, name: string, compose: Record<string, string>, pos: Saved['pos'] = {}, looks: Saved['looks'] = {}): Saved =>
  ({ id: `tpl:${id}`, name, compose, pos, looks, texts: [], guides: { box: false, floor: false, div: 13 } })

const big = { size: 1.6 }

export const TEMPLATES: (Saved & { about: string })[] = [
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
  {
    ...tpl('history-evolve', 'History · Evolve', { frame: 'v2', sheet: 'v2', meta: 'v1', evolve: 'v5,v2,v3' },
      { 'meta:v1': { x: 0.05, y: 0.08 }, 'sheet:v2': { x: 0.5, y: 0.1, c: true }, 'evolve:v5': { x: 0.76, y: 0.08 }, 'evolve:v3': { x: 0.05, y: 0.56 }, 'evolve:v2': { x: 0.5, y: 0.86, c: true } },
      { 'meta:v1': big, 'sheet:v2': { size: 1.3 }, 'evolve:v5': { size: 1.5 }, 'evolve:v3': { size: 1.4 }, 'evolve:v2': { size: 1.6 } }),
    about: 'An Evolve run over its turns: record, territory and chronicle.',
  },
]
