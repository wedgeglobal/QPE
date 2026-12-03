// The look of the view: shading modes, lights and backdrops, shared by the view's Shading and render
// menu and Compose · View.
import { useStore, type Shading } from '../store'

export const LIGHTS = [
  { id: 'studio', t: 'Key', d: 'A key light from the upper left of the camera, with sky fill.' },
  { id: 'soft', t: 'Soft', d: 'Mostly sky light; gentle shading, good for dense voxels.' },
  { id: 'flat', t: 'Flat', d: 'No shading at all: tone shows only the value.' },
  { id: 'rim', t: 'Rim', d: 'A backlight outlines the silhouette.' },
] as const
export const BACKDROPS = [
  { id: 'plain', t: 'Plain', d: 'The page background.' },
  { id: 'dots', t: 'Dots', d: 'A 24 px dot grid behind the model.' },
  { id: 'lines', t: 'Grid', d: 'A fine square grid, like graph paper.' },
  { id: 'gradient', t: 'Vignette', d: 'Lighter at the centre, darker at the edges.' },
  { id: 'studio', t: 'Studio', d: 'A soft horizon, like a photo cyclorama.' },
] as const

/** Viewport shading, as the view bar offers it. Each maps onto the store's shading and its material switch:
 *  Solid is the form in one grey, Material is the model's own colour, Rendered is the quantum colouring
 *  (the data colours or the entanglement shader, chosen in Visual). */
export type Display = 'wire' | 'solid' | 'material' | 'rendered'
export const DISPLAYS: { id: Display; icon: string; t: string; d: string }[] = [
  { id: 'wire', icon: 'wire', t: 'Wireframe', d: 'Edges only: voxels as a lattice, meshes as triangles.' },
  { id: 'solid', icon: 'solid', t: 'Solid', d: 'The form alone, in one grey.' },
  { id: 'material', icon: 'material', t: 'Material', d: 'The colour of the model’s own material, carried onto the voxels, the result and the mesh.' },
  { id: 'rendered', icon: 'rendered', t: 'Rendered', d: 'Coloured by the quantum data: cell values, Evolve’s nations, or the entanglement shader. The colouring is chosen in Visual.' },
]
export const displayOf = (shading: Shading, matOn: boolean, hasMaterial: boolean): Display =>
  shading === 'wire' ? 'wire' : shading === 'solid' ? (matOn && hasMaterial ? 'material' : 'solid') : 'rendered'
/** Switch the viewport to a shading mode. Rendered comes back in the colouring it was last in. */
let lastColouring: 'value' | 'entangle' = 'value'
export function pickDisplay(d: Display, entangle = true) {
  const st = useStore.getState()
  if (st.shading === 'value' || st.shading === 'entangle') lastColouring = st.shading
  if (d === 'wire') st.setShading('wire')
  else if (d === 'solid') { st.setMatOn(false); st.setShading('solid') }
  else if (d === 'material') { st.setMatOn(true); st.setShading('solid') }
  else st.setShading(lastColouring === 'entangle' && entangle ? 'entangle' : 'value')
}
/** The two colourings of Rendered. */
export const COLOURINGS: { id: 'value' | 'entangle'; t: string; d: string }[] = [
  { id: 'value', t: 'Data', d: 'Cells darker where denser, meshes by the density under their surface, Evolve by nation.' },
  { id: 'entangle', t: 'Entanglement', d: "Thin-film interference from tables computed by Moth's entanglement-shader-v1; the value (or, in Evolve, the nation) sets the film's thickness." },
]

export const SHADINGS: { id: Shading; icon: string; t: string; d: string }[] = [
  { id: 'wire', icon: 'wire', t: 'Wireframe', d: 'Edges only: voxels as a lattice, meshes as triangles.' },
  { id: 'solid', icon: 'solid', t: 'Solid', d: 'The form alone, in one grey: no values, no nations.' },
  { id: 'value', icon: 'value', t: 'Value', d: 'Coloured by the data: cells darker where denser, meshes by the density under their surface, Evolve by nation.' },
  { id: 'entangle', icon: 'entangle', t: 'Entangle', d: "Entanglement: thin-film interference from tables computed by Moth's entanglement-shader-v1; the value (or, in Evolve, the nation) sets the film's thickness." },
]
