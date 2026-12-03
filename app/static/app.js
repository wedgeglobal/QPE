// The Quantum Sculptor interface. Pipeline: model → voxelise → quantum processing → back to a model.
// The local steps (voxelising, Gaussian stand-in, local emulation, marching cubes) recompute automatically when a control changes;
// only submitting to Atlas needs a button.

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const $ = (id) => document.getElementById(id);
const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const fmt = (n) => Number(n).toLocaleString('en-US');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── Talking to the local service ────────────────────────────────────────

// The service gets a new id every time it starts. A changed id means it restarted: the model, grid and results in memory are gone,
// it no longer knows what the page shows, and the model has to be sent back (see recover)
let boot = null;

// One id per tab. The server uses it to know this page has sent a newer request, and stops the one it was still computing for it.
// Kept in sessionStorage, so it survives a reload: reloading out of impatience also pushes out what was being computed before
const CLIENT = (() => {
  const fresh = Math.random().toString(36).slice(2, 10);
  try {
    const kept = sessionStorage.getItem('quantum-sculpting-client') || fresh;
    sessionStorage.setItem('quantum-sculpting-client', kept);
    return kept;
  } catch (e) {
    return fresh;
  }
})();

async function request(path, options = {}) {
  let res;
  try {
    res = await fetch(path, { ...options, headers: { ...options.headers, 'X-Client': CLIENT } });
  } catch (e) {
    const cancelled = e.name === 'AbortError';         // cancelled by us: a control moved again and this result is no longer wanted
    const err = new Error(cancelled ? 'Cancelled.' : 'Cannot reach the local service. Check that the window that started it is still open, then reload the page.');
    err.quiet = cancelled;
    throw err;
  }
  const seen = res.headers.get('X-Boot');
  const restarted = !!(boot && seen && seen !== boot);
  if (seen) boot = seen;
  if (restarted) setTimeout(recover, 0);
  if (!res.ok) {
    let message = `Request failed (HTTP ${res.status}).`;
    let superseded = false;
    try {
      const data = await res.json();
      if (data.error) message = data.error;
      superseded = !!data.superseded;
    } catch (e) { /* not JSON, so the general message above is used */ }
    const err = new Error(message);
    err.status = res.status;
    err.restarted = restarted;
    // failures the user need not hear about: the service restarted (it recomputes after recovering), or a newer request from this page superseded it
    err.quiet = restarted || superseded;
    throw err;
  }
  return res;
}

const json = (data, method = 'POST') => ({
  method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data || {}),
});
const getJSON = async (path) => (await request(path)).json();
const postJSON = async (path, data, signal) => (await request(path, { ...json(data), signal })).json();

// The server sends only the box that holds something, one byte per number; here it is laid back into an n³ array
async function getGrid(path) {
  const { buffer, meta } = await getBinary(`${path}?compact=1`);
  const n = meta.n, n2 = n * n;
  const data = new Float32Array(n * n2);
  const bytes = new Uint8Array(buffer);
  const [[x0, x1], [y0, y1], [z0, z1]] = meta.box;
  const depth = z1 - z0;
  let i = 0;
  for (let x = x0; x < x1; x++) {
    for (let y = y0; y < y1; y++) {
      const row = x * n2 + y * n + z0;
      for (let z = 0; z < depth; z++) data[row + z] = bytes[i++] / 255;
    }
  }
  return { data, meta };
}

async function getBinary(path, options) {
  const res = await request(path, options);
  return { meta: JSON.parse(res.headers.get('X-Meta') || '{}'), buffer: await res.arrayBuffer() };
}

// ── 3D preview ──────────────────────────────────────────────────────────
// Everything is drawn in grid coordinates (the centre of voxel (i,j,k) is the point (i,j,k)),
// then scaled as a whole to the unit cube, so position and size match exactly across the four views.

class Viewer {
  constructor(host) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.localClippingEnabled = true;         // the scan view uses clipping planes to cut each of the two voxel layers in half
    host.prepend(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(32, 1, 0.05, 50);
    this.camera.up.set(0, 0, 1);                       // Z up, matching the print direction
    this.scene.add(this.camera);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.addEventListener('change', () => { this.dirty = true; });

    const hemi = new THREE.HemisphereLight(0xffffff, 0x8a8a8a, 2.0);
    hemi.position.set(0, 0, 1);
    this.scene.add(hemi);
    const key = new THREE.DirectionalLight(0xffffff, 2.2);   // follows the camera, so there is shading from every side
    key.position.set(-0.6, 0.9, 1);
    this.camera.add(key);

    this.root = new THREE.Group();
    this.frame = new THREE.Group();
    this.root.add(this.frame);
    this.scene.add(this.root);

    this.box = new THREE.BoxGeometry(0.92, 0.92, 0.92);
    this.meshMaterial = new THREE.MeshStandardMaterial({
      roughness: 0.9, metalness: 0, flatShading: true, side: THREE.DoubleSide,
    });
    // the original voxels and the processed voxels each have their own material: when scanning, one draws only above the scan plane and one only below
    this.voxelMaterials = {
      voxels: new THREE.MeshLambertMaterial({ color: 0xffffff }),
      processed: new THREE.MeshLambertMaterial({ color: 0xffffff }),
    };
    this.cut = {
      voxels: new THREE.Plane(new THREE.Vector3(0, 0, 1), 0),       // keeps what is above the plane
      processed: new THREE.Plane(new THREE.Vector3(0, 0, -1), 0),   // keeps what is below the plane
    };
    this.scanning = false;
    this.scanner = new THREE.Group();                  // the scan plane: a translucent sheet and its outline
    this.scanner.visible = false;
    this.scanFill = new THREE.MeshBasicMaterial({
      transparent: true, opacity: 0.1, side: THREE.DoubleSide, depthWrite: false,
    });
    this.scanEdge = new THREE.LineBasicMaterial();
    this.lineMaterial = new THREE.LineBasicMaterial();
    this.layers = {};
    this.active = null;
    this.n = 0;
    this.root.add(this.scanner);
    this.applyTheme();

    this.framed = false;
    new ResizeObserver(() => this.resize(host)).observe(host);
    this.renderer.setAnimationLoop(() => {
      this.controls.update();
      if (this.dirty) {
        this.renderer.render(this.scene, this.camera);
        this.dirty = false;
      }
    });
  }

  resize(host) {
    const w = host.clientWidth, h = host.clientHeight;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    if (!this.framed) { this.resetView(); this.framed = true; }
    this.dirty = true;
  }

  resetView() {
    this.lookAt(new THREE.Vector3(0, 0, 0.47), 0.95);    // so the unit cube's bounding sphere just fits
  }

  lookAt(target, radius) {
    const v = THREE.MathUtils.degToRad(this.camera.fov) / 2;
    const h = Math.atan(Math.tan(v) * this.camera.aspect);
    const distance = radius / Math.sin(Math.min(v, h));
    const direction = new THREE.Vector3(0.62, -0.72, 0.42).normalize();
    this.controls.target.copy(target);
    this.camera.position.copy(target).addScaledVector(direction, distance);
    this.controls.update();
    this.dirty = true;
  }

  // Aim the camera at the content of one layer: a tall thin model takes only a sliver of the whole grid and would look tiny when framed by the grid
  focus(name) {
    const layer = this.layers[name === 'scan' ? 'voxels' : name];
    if (!layer) { this.resetView(); return; }
    this.scene.updateMatrixWorld(true);
    const sphere = new THREE.Box3().setFromObject(layer).getBoundingSphere(new THREE.Sphere());
    if (!(sphere.radius > 0)) { this.resetView(); return; }
    this.lookAt(sphere.center, sphere.radius * 1.15);
  }

  applyTheme() {
    const color = (name) => new THREE.Color(cssVar(name));
    this.colors = { solid: color('--gray-700'), low: color('--gray-500'), high: color('--gray-1000') };
    this.meshMaterial.color.copy(this.colors.solid);
    this.lineMaterial.color.copy(color('--gray-500'));
    this.scanFill.color.copy(color('--gray-1000'));
    this.scanEdge.color.copy(color('--gray-1000'));
    this.dirty = true;
  }

  // The grid's side changed: reset the scale and draw the n³ frame and floor lines
  setGrid(n) {
    this.n = n;
    const s = 1 / n;
    this.root.scale.setScalar(s);
    this.root.position.set(-(n - 1) / 2 * s, -(n - 1) / 2 * s, 0.5 * s);

    for (const child of [...this.frame.children]) {
      this.frame.remove(child);
      child.geometry.dispose();
    }
    const c = (n - 1) / 2;
    const outline = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(n, n, n)), this.lineMaterial);
    outline.position.set(c, c, c);
    const floor = new THREE.GridHelper(n, 8);
    floor.material.dispose();
    floor.material = this.lineMaterial;
    floor.rotation.x = Math.PI / 2;
    floor.position.set(c, c, -0.5);
    this.frame.add(outline, floor);

    for (const child of [...this.scanner.children]) {
      this.scanner.remove(child);
      child.geometry.dispose();
    }
    const h = n / 2;
    const rim = [[-h, -h], [h, -h], [h, h], [-h, h]].map(([x, y]) => new THREE.Vector3(x, y, 0));
    this.scanner.add(new THREE.Mesh(new THREE.PlaneGeometry(n, n), this.scanFill),
      new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(rim), this.scanEdge));
    this.scanner.position.set(c, c, -0.5);
    this.dirty = true;
  }

  // The scan plane rests on the floor of layer z (z may be fractional): processed voxels are drawn below it and the original ones above. null means no scan.
  // Only the clipping planes move and no voxels are rebuilt, so even 256³ can step frame by frame
  setScan(z) {
    const on = z !== null;
    if (on !== this.scanning) {
      this.scanning = on;
      for (const [name, material] of Object.entries(this.voxelMaterials)) {
        material.clippingPlanes = on ? [this.cut[name]] : null;
        material.needsUpdate = true;
      }
    }
    if (on && this.n) {
      // in grid coordinates the floor of layer z is at z - 0.5, which on screen is exactly height z / n
      this.cut.processed.constant = z / this.n;
      this.cut.voxels.constant = -z / this.n;
      this.scanner.position.z = z - 0.5;
    }
    this.dirty = true;
  }

  shows(name) {
    return this.active === 'scan' ? name === 'voxels' || name === 'processed' : name === this.active;
  }

  clear(name) {
    const layer = this.layers[name];
    if (!layer) return;
    this.root.remove(layer);
    if (layer.isInstancedMesh) layer.dispose();
    else layer.geometry.dispose();
    delete this.layers[name];
    this.dirty = true;
  }

  put(name, object) {
    this.clear(name);
    object.visible = this.shows(name);
    this.layers[name] = object;
    this.root.add(object);
    this.dirty = true;
  }

  // buffer format: uint32 vertex count, uint32 face count, float32 vertices, uint32 faces
  setMesh(name, buffer) {
    const head = new DataView(buffer);
    const nv = head.getUint32(0, true), nf = head.getUint32(4, true);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(buffer, 8, nv * 3), 3));
    geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(buffer, 8 + nv * 12, nf * 3), 1));
    this.put(name, new THREE.Mesh(geometry, this.meshMaterial));
  }

  // The original model arrives in its own coordinates; the matrix from voxelising places it in grid coordinates here
  setTransform(name, rows) {
    const layer = this.layers[name];
    if (!layer) return;
    layer.matrixAutoUpdate = false;
    layer.matrix.set(...rows.flat());
    layer.matrixWorldNeedsUpdate = true;
    this.dirty = true;
  }

  // Draw only surface voxels (at least one neighbour below the level); returns the total number of cells above the level
  setVoxels(name, data, n, threshold, shaded) {
    const n2 = n * n;
    const cells = [];
    let count = 0;
    for (let x = 0; x < n; x++) {
      for (let y = 0; y < n; y++) {
        for (let z = 0; z < n; z++) {
          const i = x * n2 + y * n + z;
          if (data[i] < threshold) continue;
          count++;
          const exposed = x === 0 || x === n - 1 || y === 0 || y === n - 1 || z === 0 || z === n - 1
            || data[i - n2] < threshold || data[i + n2] < threshold
            || data[i - n] < threshold || data[i + n] < threshold
            || data[i - 1] < threshold || data[i + 1] < threshold;
          if (exposed) cells.push(x, y, z, data[i]);
        }
      }
    }
    const material = this.voxelMaterials[name] || this.voxelMaterials.voxels;
    const mesh = new THREE.InstancedMesh(this.box, material, cells.length / 4);
    const matrix = new THREE.Matrix4();
    const color = new THREE.Color();
    const span = Math.max(1 - threshold, 1e-6);
    for (let k = 0; k < cells.length / 4; k++) {
      matrix.makeTranslation(cells[k * 4], cells[k * 4 + 1], cells[k * 4 + 2]);
      mesh.setMatrixAt(k, matrix);
      if (shaded) color.copy(this.colors.low).lerp(this.colors.high, (cells[k * 4 + 3] - threshold) / span);
      else color.copy(this.colors.solid);
      mesh.setColorAt(k, color);
    }
    this.put(name, mesh);
    return count;
  }

  // One frame of Evolve: bytes says which nation each cell of box belongs to (0 is empty); only exposed cells are drawn, coloured by nation
  setOwners(name, bytes, box, n) {
    const [[x0, x1], [y0, y1], [z0, z1]] = box;
    const sy = y1 - y0, sz = z1 - z0, sx = x1 - x0;
    const at = (x, y, z) => (x < 0 || y < 0 || z < 0 || x >= sx || y >= sy || z >= sz
      ? 0 : bytes[(x * sy + y) * sz + z]);
    const cells = [];
    let count = 0;
    for (let x = 0; x < sx; x++) {
      for (let y = 0; y < sy; y++) {
        for (let z = 0; z < sz; z++) {
          const who = bytes[(x * sy + y) * sz + z];
          if (!who) continue;
          count++;
          if (!at(x - 1, y, z) || !at(x + 1, y, z) || !at(x, y - 1, z) || !at(x, y + 1, z)
              || !at(x, y, z - 1) || !at(x, y, z + 1)) cells.push(x + x0, y + y0, z + z0, who);
        }
      }
    }
    const mesh = new THREE.InstancedMesh(this.box, this.voxelMaterials[name] || this.voxelMaterials.voxels,
      cells.length / 4);
    const matrix = new THREE.Matrix4();
    for (let k = 0; k < cells.length / 4; k++) {
      matrix.makeTranslation(cells[k * 4], cells[k * 4 + 1], cells[k * 4 + 2]);
      mesh.setMatrixAt(k, matrix);
      mesh.setColorAt(k, NATION_COLORS[(cells[k * 4 + 3] - 1) % NATION_COLORS.length]);
    }
    this.put(name, mesh);
    return count;
  }

  show(name) {
    this.active = name;
    for (const [key, layer] of Object.entries(this.layers)) layer.visible = this.shows(key);
    this.scanner.visible = name === 'scan';
    this.frame.visible = this.n > 0;
    this.dirty = true;
  }
}

// Nation colours. Colour carries meaning here (which nation it is) and reads clearly in both light and dark themes
const NATION_HEX = ['#d9634c', '#4b8fd9', '#6fb85e', '#e0b040', '#9a6cd6', '#45b5b5', '#e07fb0', '#8f8f8f',
  '#c7783c', '#6478c8', '#a9c450', '#d6508a', '#57a882', '#cf9f78', '#7a66a8', '#b8b864',
  '#508c64', '#c86464', '#64b4dc', '#b48cc8', '#e6965a', '#78c8a0', '#96785a', '#5a5aa0'];
const NATION_COLORS = NATION_HEX.map((hex) => new THREE.Color(hex));
const NATION_NAMES = 'ABCDEFGHIJKLMNOPQRSTUVWX';

// ── State ───────────────────────────────────────────────────────────────

const VIEWS = ['model', 'voxels', 'processed', 'result', 'scan'];
const MODE_LABEL = { gaussian: 'Gaussian stand-in', emulator: 'Local emulation', atlas: 'Atlas', nations: 'Evolve' };
const MODE_HELP = {
  gaussian: 'An ordinary Gaussian blur, only for checking that the pipeline works; it has nothing to do with the quantum effect.',
  emulator: 'Approximates Quantum Blur Core on this computer, tiled the way Atlas tiles, and updates live as you drag. The final effect is whatever Atlas returns.',
  atlas: 'Submits the voxel grid to blur-core-v1 on Atlas; a large grid is tiled automatically. Results for the same settings and experiment name are cached and not submitted again.',
  nations: 'Divides the model into blocks; each block is a nation and one qubit. Before measurement every nation is in a superposition of doing and not doing; '
    + 'each turn it is asked one thing and does whatever is measured: attack or flee, fortify or split, grow or wither. Nations ally, are annexed, '
    + 'become independent, leave the continent and die out. The quantum state is simulated on this computer; random numbers can be local or come from Atlas.',
};
const SOURCE_HELP = {
  local: 'Pseudo-random numbers from this computer, without Atlas. The same experiment name gives the same history every time; another name gives another.',
  qrng: 'Run on Atlas fetches a pool of random bytes from comet-qrng-v1 on Atlas: how the nations are founded, what each turn asks and what is measured all draw from it. '
    + 'Each run submits one job, costs 5 credits, and gives a history that never repeats. Changing settings afterwards still uses this pool and submits nothing.',
};
const DEVICE_HELP = {
  emu: 'The Atlas emulator. It gives pseudo-random numbers, which the engine itself grades as for comparison only; good for getting the pipeline working first.',
  qpu: 'A real IBM quantum chip, on Moth\'s IBM account: about 5 seconds of chip time per run and about 2 minutes from submission to result; '
    + 'the result states which chip it was. When the account lacks permission the submission is refused and costs no credits.',
};
const ATLAS_STATE = {
  submitting: 'Submitting', queued: 'Queued', pending: 'Queued', running: 'Running', processing: 'Running',
  evolving: 'Random bytes fetched, evolving',
};

const state = {
  key: null,
  model: null,          // model information returned by the server
  grid: null,           // voxel grid information
  gridData: null,       // Float32Array, n³
  proc: null,           // information about the processed result
  procData: null,       // Float32Array, n³, normalised to 0–1
  procCount: 0,
  report: null,         // print check
  meshError: null,
  view: 'model',
  slicePref: 'processed',
  adopt: false,         // the server has a new processed result waiting (an Atlas job finished, or restoring after a reload)
  partial: false,       // Processed currently shows an Atlas computation half-way
  frameNext: false,     // aim the camera at the model after the next voxelising
  frame: null,          // the Evolve turn now shown: { turn, turns, bytes, box, record }
  saga: null,           // the whole Evolve history: what each nation was asked, answered and did each turn, ties and events
  recovered: false,     // the model was just sent back after a service restart: Atlas results are read back from the cache
  pool: null,           // job id of the pool of Atlas random bytes Evolve holds: changing settings recomputes from it without submitting
  atlasJob: null,
  run: null,            // the submission now running on Atlas: tile progress, experiment name
  atlasStatus: null,    // [dot, text]
};

let viewer;

// ── Reading controls ────────────────────────────────────────────────────

const segValue = (id) => $(id).querySelector('[aria-checked="true"]').dataset.value;

function setSeg(id, value) {
  for (const b of $(id).querySelectorAll('button')) {
    b.setAttribute('aria-checked', String(b.dataset.value === String(value)));
  }
}

function bindSeg(id, onChange) {
  $(id).addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || b.disabled || b.getAttribute('aria-checked') === 'true') return;
    setSeg(id, b.dataset.value);
    onChange(b.dataset.value);
  });
}

function paintSlider(el) {
  el.style.setProperty('--p', `${(el.value - el.min) / (el.max - el.min) * 100}%`);
}

function bindSlider(id, digits, onInput) {
  const el = $(id), out = $(`${id}-out`);
  const paint = () => {
    paintSlider(el);
    if (out) out.textContent = Number(el.value).toFixed(digits);
  };
  el.addEventListener('input', () => { paint(); onInput(); });
  el.paint = paint;
  paint();
}

const level = () => Number($('level').value);

const voxelParams = () => ({
  n: Number(segValue('n-seg')),
  pad: Number($('pad-input').value),
  fill: $('fill-select').value,
  values: $('values-select').value,
});

const VALUES_HELP = {
  coverage: 'Turns the model into a distance field, then computes how much of each cell is occupied. The 0.5 isosurface is the model\'s true surface.',
  binary: 'The original method. Every cell the surface touches counts as solid, making the model over half a cell fatter; Atlas results computed this way earlier can be read from the cache.',
};

const processParams = () => ({
  mode: segValue('mode-seg'),
  tiling: segValue('tiling-seg'),
  run: $('run-input').value,
  sigma: Number($('sigma').value),
  strength: Number($('strength').value),
  reach: Number($('reach').value),
  style: $('style-select').value,
  axes: [0, 1, 2].filter((a) => $(`axis-${a}`).checked),
  shots: $('shots-input').value ? Number($('shots-input').value) : null,
  k: Number($('nations-k').value),
  turns: Number($('nations-turns').value),
  spread: Number($('nations-spread').value),
  grooves: $('nations-grooves').checked,
  source: segValue('source-seg'),
  device: segValue('device-seg'),
});

const meshParams = () => ({
  level: level(),
  smooth: Number($('smooth').value),
  keep: segValue('keep-seg'),
  height: Number($('height-input').value) || 90,
  method: segValue('method-seg'),
  refine: Number($('refine-select').value),
  amount: Number($('amount').value),
  field: $('field-select').value,
  vfilter: $('vfilter-select').value,
  vwidth: Number($('vwidth').value),
  grow: Number($('grow').value),
  close: Number($('close').value),
});

const METHOD_HELP = {
  threshold: 'Takes the isosurface directly on the quantum result. Detail is limited by the resolution of the quantum grid.',
  advect: 'Turns the original model into a fine distance field, then lets the quantum result push its surface (what VDB Advect does in Houdini). '
    + 'The quantum computation can use a very coarse grid while the detail stays in the fine grid.',
};

// The refined grid is at most 256³: the larger the quantum grid, the fewer factors to choose from
function syncRefine() {
  const select = $('refine-select');
  const n = state.grid ? state.grid.n : 32;
  for (const option of select.options) option.disabled = n * Number(option.value) > 256;
  if (select.selectedOptions[0].disabled) select.value = String(Math.max(1, 256 / n));
}

// ── Toasts ──────────────────────────────────────────────────────────────

function element(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function toast(message, kind = 'err') {
  const host = $('toasts');
  for (const old of host.children) if (old.dataset.message === message) old.remove();
  const el = element('div', 'toast');
  el.dataset.message = message;
  el.setAttribute('role', kind === 'err' ? 'alert' : 'status');
  const close = element('button', '', '×');
  close.type = 'button';
  close.setAttribute('aria-label', 'Close');
  close.addEventListener('click', () => el.remove());
  el.append(element('span', `dot ${kind}`), element('span', '', message), close);
  host.append(el);
  setTimeout(() => el.remove(), kind === 'err' ? 10000 : 5000);
}

function renderStats(id, rows) {
  const dl = typeof id === 'string' ? $(id) : id;
  dl.hidden = rows.length === 0;
  dl.replaceChildren(...rows.flatMap(([label, value, dot]) => {
    const dd = element('dd');
    if (dot) dd.append(element('span', `dot ${dot}`));
    dd.append(value);
    return [element('dt', '', label), dd];
  }));
}

function setStatusLine(id, status) {
  const el = $(id);
  el.hidden = !status;
  if (status) el.replaceChildren(element('span', `dot ${status[0]}`), element('span', '', status[1]));
}

// ── Recompute: model → voxels → processing → model ─────────────────────────
// A control change marks its stage dirty; only one chain runs at a time, and if something changes meanwhile it restarts from the earliest changed step.
// If the step waiting on the service is no longer useful (it or something upstream changed again), it is dropped at once without waiting:
// the server also stops the old one when it receives the newer request. Dragging a slider is never held up by the previous computation.

const STAGE = { mesh: 1, process: 2, voxel: 3 };
let dirty = 0, pumping = false, timer = null;
let flight = null;        // the step waiting on the service: { stage, abort }
let quietUntil = 0;       // controls are still moving; send the request after this moment
let loading = false;      // a model is being changed: no recomputing meanwhile, and no second change accepted

function invalidate(stage, delay = 0) {
  dirty = Math.max(dirty, stage);
  quietUntil = performance.now() + delay;
  if (flight && flight.stage <= stage) flight.abort();
  clearTimeout(timer);
  timer = setTimeout(pump, delay);
}

async function pump() {
  if (pumping || loading) return;
  pumping = true;
  $('spinner').hidden = false;
  try {
    while (dirty) {
      const wait = quietUntil - performance.now();
      if (wait > 0) {
        await sleep(wait);
        continue;
      }
      const stage = dirty;
      dirty = 0;
      try {
        for (const [s, run] of [[STAGE.voxel, doVoxelize], [STAGE.process, doProcess], [STAGE.mesh, doMesh]]) {
          if (s > stage) continue;                     // this stage did not change, so no recompute
          if (dirty > s) break;                        // upstream changed again: restart from there
          dirty = 0;                                   // this stage and whatever just changed downstream are all about to be computed
          const ctl = new AbortController();
          flight = { stage: s, abort: () => ctl.abort() };
          try {
            await run(ctl.signal);
          } finally {
            flight = null;
          }
        }
      } catch (e) {
        if (!e.quiet) toast(e.message);
      }
      render();
    }
  } finally {
    pumping = false;
    $('spinner').hidden = true;
    render();
  }
}

async function idle() {
  while (pumping || dirty) await sleep(30);
}

// Before changing the model: whatever is queued or computing is void; wait for the step in hand to stop
async function halt() {
  dirty = 0;
  if (flight) flight.abort();
  while (pumping) await sleep(30);
}

async function doVoxelize(signal) {
  if (!state.model) return;
  const info = await postJSON('/api/voxelize', voxelParams(), signal);
  const { data } = await getGrid('/api/grid/input');
  state.grid = info;
  state.gridData = data;
  state.proc = state.procData = state.report = state.meshError = state.frame = null;
  state.adopt = state.partial = false;                 // the server has a new grid, so the old processed result is void
  stopScan();
  scan.z = scan.goal = 0;
  $('pad-input').value = info.pad;
  viewer.setGrid(info.n);
  viewer.setTransform('model', info.transform);
  viewer.setVoxels('voxels', state.gridData, info.n, 0.5, false);
  viewer.clear('processed');
  viewer.clear('result');
  syncSliceRange();
  syncRefine();                                        // the grid got larger, so the refine factor may have to drop
  if (state.frameNext) {                               // a new model finished its first voxelising: aim the camera at it
    state.frameNext = false;
    viewer.focus('voxels');
  }
}

async function doProcess(signal) {
  if (!state.grid) return;
  if (state.adopt) {
    state.adopt = false;
    await adoptProcessed();
    return;
  }
  const params = processParams();
  const recovered = state.recovered;
  state.recovered = false;
  if (params.mode === 'atlas') {
    // Atlas is submitted only by the button. After a service restart is the exception: computed results are all cached and are read back without submitting
    if (!recovered) return;
    let found = null;
    try { found = await postJSON('/api/process', { ...params, cached_only: true }); } catch (e) { /* if it cannot be read back, wait for the user to click */ }
    if (found && found.status === 'done') await adoptProcessed();
    return;
  }
  if (params.mode === 'nations' && params.source === 'qrng') {
    // Atlas random bytes are fetched only by Run on Atlas. With a pool already in hand, changing settings recomputes from it at no cost
    if (!state.pool) return;
    try {
      await postJSON('/api/process', { ...params, qrng_job: state.pool }, signal);
    } catch (e) {
      if (e.status === 404) state.pool = null;         // this pool is no longer on this computer and must be fetched again
      throw e;
    }
    await adoptProcessed();
    return;
  }
  if (params.axes.length === 0) throw new Error('Choose at least one blur axis (X, Y or Z).');
  await postJSON('/api/process', params, signal);
  await adoptProcessed();
}

async function adoptProcessed() {
  const { data, meta } = await getGrid('/api/grid/processed');
  state.proc = meta.proc;
  state.partial = false;
  state.procData = data;
  stopTurns();
  state.frame = null;
  state.saga = null;
  if (meta.proc.mode === 'nations') {
    state.saga = await getJSON('/api/nations/history');
    sagaBuilt = null;
    state.frame = await getTurn(meta.proc.nations.turns);     // show the last turn first
    if (meta.proc.qrng) state.pool = meta.proc.job_id;
  }
  // the server tidies the experiment name into something usable as a file name; write it back to stay consistent
  if (document.activeElement !== $('run-input')) $('run-input').value = meta.proc.run;
  paintProcessed();
}

function paintProcessed() {
  if (!state.procData) return;
  if (state.frame) {
    state.procCount = viewer.setOwners('processed', state.frame.bytes, state.frame.box, state.grid.n);
    return;
  }
  state.procCount = viewer.setVoxels('processed', state.procData, state.grid.n, level(), true);
}

// ── Evolve: watching turn by turn ───────────────────────────────────────────

const turns = { timer: null, busy: false };

async function getTurn(turn) {
  const { buffer, meta } = await getBinary(`/api/nations/frame/${turn}`);
  return { turn: meta.turn, turns: meta.turns, box: meta.box, bytes: new Uint8Array(buffer),
    record: state.saga ? state.saga.turns[meta.turn] : null };
}

async function showTurn(turn) {
  if (turns.busy || !state.frame) return;
  turns.busy = true;
  try {
    state.frame = await getTurn(Math.min(Math.max(turn, 0), state.frame.turns));
    paintProcessed();
  } catch (e) {
    stopTurns();                                       // the result has been replaced, so this history can no longer be fetched
  }
  turns.busy = false;
  renderTurns();
  renderSaga();
}

function stopTurns() {
  clearInterval(turns.timer);
  turns.timer = null;
}

function playTurns() {
  if (!state.frame) return;
  const from = state.frame.turn >= state.frame.turns ? 0 : state.frame.turn + 1;
  showTurn(from);
  turns.timer = setInterval(() => {
    if (!state.frame || state.frame.turn >= state.frame.turns) {
      stopTurns();
      renderTurns();
    } else {
      showTurn(state.frame.turn + 1);
    }
  }, Math.max(120, Math.min(350, 15000 / state.frame.turns)));     // a long history plays faster; the whole takes about 15 seconds
}

function renderTurns() {
  const view = currentView();
  const on = !!state.frame && (view === 'processed' || view === 'scan');
  $('turn-bar').hidden = !on || view === 'scan';
  if (!on) return;
  const f = state.frame;
  $('turn-t').max = f.turns;
  $('turn-t').value = f.turn;
  paintSlider($('turn-t'));
  $('turn-out').textContent = `Turn ${f.turn} / ${f.turns}`;
  $('turn-play').textContent = turns.timer ? 'Pause' : f.turn >= f.turns ? 'Replay' : 'Play';
  if (view === 'processed') $('stage-foot-text').textContent = footText('processed');
}

// ── The Evolve sidebar: ties between nations, this turn's events, the chronicle ──

const ASK_LABEL = { attack: 'attack', defend: 'defend', explore: 'explore' };
const DEATH_CAUSE = { conquered: 'all territory taken', withered: 'withered away', war: 'destroyed in war', fled: 'vanished while fleeing', gone: '' };
const MAJOR = new Set(['annex', 'death', 'split', 'exile', 'breach', 'ally', 'rift', 'war']);
const SVG = 'http://www.w3.org/2000/svg';
let sagaBuilt = null;     // which history the chronicle was built for

function nationTag(i) {
  const tag = element('span', 'nation');
  const swatch = element('i');
  swatch.style.background = NATION_HEX[i % NATION_HEX.length];
  tag.append(swatch, NATION_NAMES[i % NATION_NAMES.length]);
  return tag;
}

// Write one event as a sentence. Numbers in the array are nations and become coloured names
function eventParts(e) {
  if (e.type === 'annex') return [e.who, ' annexed ', e.whom];
  if (e.type === 'death') return [e.who, ' died out', DEATH_CAUSE[e.cause] ? ` (${DEATH_CAUSE[e.cause]})` : ''];
  if (e.type === 'split') return [e.whom, ' became independent from ', e.who];
  if (e.type === 'exile') return [e.who, ' left the continent'];
  if (e.type === 'ally') return [e.who, ' allied with ', e.whom];
  if (e.type === 'rift') return [e.who, ' broke with ', e.whom];
  if (e.type === 'war') return [e.who, ' and ', e.whom, ' went to war with each other, and the border cracked'];
  if (e.type === 'breach') return [...e.who.flatMap((a, n) => (n ? [', ', a] : [a])), ' together broke through the defence of ', e.whom];
  return [e.type];
}

function sentence(parts) {
  const line = element('span');
  line.append(...parts.map((part) => (typeof part === 'number' ? nationTag(part) : part)));
  return line;
}

// What this nation did this turn. For an attack it returns null, and the caller writes who was attacked
function actionText(r, i) {
  if (r.action[i] === 'attack') return r.attacks.some(([from]) => from === i) ? null : 'attack (no neighbour)';
  return { fortify: 'fortify', grow: 'grow', flee: 'flee', split: 'split', wither: 'wither',
    waver: 'wanted to split but could not' }[r.action[i]] || '';
}

function svgNode(tag, attrs) {
  const node = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  return node;
}

function renderSaga() {
  const f = state.frame, saga = state.saga;
  const on = !!f && !!saga && !!f.record;
  $('saga-card').hidden = !on;
  if (!on) return;
  const r = f.record;
  $('saga-turn').textContent = `Turn ${f.turn} / ${f.turns}`;

  // Tie graph: positions are where the nations sit on the model (front view); those that fled drift away
  if (!saga.frame) {
    const homes = saga.turns.flatMap((t) => t.home.filter(Boolean));
    const spread = (axis) => Math.max(...homes.map((h) => h[axis])) - Math.min(...homes.map((h) => h[axis]));
    const across = spread(0) >= spread(1) ? 0 : 1;
    const range = (axis) => [Math.min(...homes.map((h) => h[axis])), Math.max(...homes.map((h) => h[axis]))];
    saga.frame = { across, x: range(across), z: range(2) };
  }
  const { across, x: [x0, x1], z: [z0, z1] } = saga.frame;
  const place = (h) => [28 + 224 * (h[across] - x0) / Math.max(x1 - x0, 1), 252 - 224 * (h[2] - z0) / Math.max(z1 - z0, 1)];
  const biggest = Math.max(...r.size, 1);
  const radius = (i) => 5 + 11 * Math.sqrt(r.size[i] / biggest);
  const at = r.home.map((h) => (h ? place(h) : null));
  const graph = $('saga-graph');
  const parts = [];
  const tie = new Map(r.ties.map(([i, j, t]) => [`${i}-${j}`, t]));
  for (const [i, j] of r.borders) {
    if (!at[i] || !at[j]) continue;
    const t = tie.get(`${i}-${j}`) || 0;
    parts.push(svgNode('line', { x1: at[i][0], y1: at[i][1], x2: at[j][0], y2: at[j][1],
      'stroke-width': 1 + 4 * t, 'stroke-linecap': 'round',
      style: `stroke: var(${t >= 0.5 ? '--ink' : '--gray-600'}); opacity: ${0.3 + 0.7 * t}` }));
  }
  for (const [i, j] of r.attacks) {
    if (!at[i] || !at[j]) continue;
    const dx = at[j][0] - at[i][0], dy = at[j][1] - at[i][1], d = Math.hypot(dx, dy) || 1;
    const stop = Math.max(d - radius(j) - 5, 0) / d;                 // the arrow stops at the edge of the other circle
    parts.push(svgNode('line', { x1: at[i][0], y1: at[i][1], x2: at[i][0] + dx * stop, y2: at[i][1] + dy * stop,
      'stroke-width': 1.5, 'marker-end': 'url(#saga-arrow)', style: 'stroke: var(--red-700)' }));
  }
  r.size.forEach((size, i) => {
    if (!size || !at[i]) return;
    if (r.exiled.includes(i)) {
      parts.push(svgNode('circle', { cx: at[i][0], cy: at[i][1], r: radius(i) + 3.5, fill: 'none',
        'stroke-dasharray': '2 3', style: 'stroke: var(--ink-muted)' }));
    }
    parts.push(svgNode('circle', { cx: at[i][0], cy: at[i][1], r: radius(i), fill: NATION_HEX[i % NATION_HEX.length],
      'stroke-width': 1.5, style: 'stroke: var(--surface)' }));
    const label = svgNode('text', { x: at[i][0] + radius(i) + 3, y: at[i][1] + 4 });
    label.textContent = NATION_NAMES[i % NATION_NAMES.length];
    parts.push(label);
  });
  const defs = svgNode('defs', {});
  const marker = svgNode('marker', { id: 'saga-arrow', viewBox: '0 0 8 8', refX: 7, refY: 4, markerWidth: 7,
    markerHeight: 7, orient: 'auto' });
  marker.append(svgNode('path', { d: 'M0 0 8 4 0 8Z', style: 'fill: var(--red-700)' }));
  defs.append(marker);
  graph.replaceChildren(defs, ...parts);

  // this turn's events
  const happened = r.events.map((e) => sentence(eventParts(e)));
  if (f.turn === 0) happened.unshift(sentence([`Founding: ${saga.k} nations.`]));
  if (!happened.length) happened.push(sentence(['Nothing notable this turn.']));
  $('saga-now').replaceChildren(...happened.map((line) => {
    const li = element('li');
    li.append(line);
    return li;
  }));

  // each nation: territory, what it was asked, the probability before measurement, the outcome
  const rows = [];
  r.size.forEach((size, i) => {
    const name = nationTag(i);
    const bar = element('span', 'bar');
    const fill = element('span');
    fill.style.width = `${100 * size / biggest}%`;
    bar.append(fill);
    const did = element('span', 'did');
    if (!size) {
      name.classList.add('gone');
      did.classList.add('gone');
      did.textContent = 'Died out';
    } else if (!r.action[i]) {
      did.textContent = `${fmt(size)} cells`;
    } else {
      const text = actionText(r, i);
      const target = (r.attacks.find(([from]) => from === i) || [])[1];
      did.append(`asked ${ASK_LABEL[r.asked[i]]} ${Math.round(100 * r.odds[i])}% → ${r.said[i] ? 'yes' : 'no'}: `,
        ...(text === null ? ['attack ', nationTag(target)] : [text]));
    }
    rows.push(name, bar, did);
  });
  $('saga-nations').replaceChildren(...rows);

  // Chronicle: built once for the whole history; afterwards only the present position is marked
  const log = $('saga-log');
  if (sagaBuilt !== saga) {
    sagaBuilt = saga;
    const items = saga.turns.flatMap((t) => t.events.filter((e) => MAJOR.has(e.type)).map((e) => {
      const li = element('li');
      li.dataset.turn = t.turn;
      const jump = element('button', '', String(t.turn));
      jump.type = 'button';
      jump.setAttribute('aria-label', `Jump to turn ${t.turn}`);
      jump.addEventListener('click', () => {
        stopTurns();
        showTurn(t.turn);
      });
      li.append(jump, sentence(eventParts(e)));
      return li;
    }));
    if (!items.length) items.push(Object.assign(element('li'), { textContent: 'Nothing notable in this history.' }));
    log.replaceChildren(...items);
  }
  let current = null;
  for (const li of log.children) {
    const turn = Number(li.dataset.turn);
    li.classList.toggle('later', turn > f.turn);
    li.classList.toggle('now', turn === f.turn);
    if (turn <= f.turn) current = li;
  }
  if (current) log.scrollTop = Math.max(current.offsetTop - log.offsetTop - log.clientHeight / 2, 0);
}

async function doMesh(signal) {
  state.report = state.meshError = null;
  if (!state.proc) {
    viewer.clear('result');
    return;
  }
  try {
    const { buffer, meta } = await getBinary('/api/mesh', { ...json(meshParams()), signal });
    viewer.setMesh('result', buffer);
    state.report = meta;
  } catch (e) {
    if (e.status !== 400) throw e;
    viewer.clear('result');                            // for example, the level is outside the data range
    state.meshError = e.message;
  }
}

// ── Model ───────────────────────────────────────────────────────────────

async function loadModel(send) {
  if (loading) return;                                 // the previous one is still loading; no queueing
  loading = true;
  await halt();
  $('spinner').hidden = false;
  render();
  try {
    state.model = await send();
    $('up-select').value = state.model.up;
    const { buffer } = await getBinary('/api/model/mesh');
    // the model changed and the server has cleared the results of the later steps; clear them here too
    state.grid = state.gridData = state.proc = state.procData = state.report = state.meshError = null;
    state.frame = null;
    state.adopt = state.partial = false;
    for (const name of ['voxels', 'processed', 'result']) viewer.clear(name);
    viewer.setMesh('model', buffer);
    viewer.layers.model.visible = false;               // shown once voxelising gives its position
    state.view = 'voxels';
    state.frameNext = true;
    $('export-result').hidden = true;
    refreshModels();
    invalidate(STAGE.voxel);
  } catch (e) {
    $('spinner').hidden = true;
    if (!e.quiet) toast(e.message);
  }
  loading = false;
  render();
}

// The local service restarted: reopen the model in use from input/, then recompute from voxelising with the settings now on the page
let recovering = false;

async function recover() {
  if (recovering || loading || !state.model) return;
  recovering = loading = true;
  try {
    await halt();
    const up = $('up-select').value;
    const turned = up !== state.model.up;
    toast('The local service restarted. Reloading the model and recomputing.', 'info');
    $('spinner').hidden = false;
    if (state.model.builtin) {
      // the test cup is made anew: the one read back from test_cup.stl has floating-point error and the Atlas cache would not match
      state.model = await postJSON('/api/model/test-cup');
      if (up !== '+z') state.model = await postJSON('/api/model/orient', { up });
    } else {
      // the file name usually comes with the model information; without it, it is the one selected under Models already in input/
      const name = state.model.file || $('model-select').value;
      state.model = await postJSON('/api/model/open', { name, up });
    }
    if (turned) {                                      // the orientation was being changed just before the restart: the model has to be the turned one too
      viewer.setMesh('model', (await getBinary('/api/model/mesh')).buffer);
      viewer.layers.model.visible = false;
      state.frameNext = true;
    }
    state.recovered = true;
    invalidate(STAGE.voxel);
  } catch (e) {
    $('spinner').hidden = true;
    toast(`The local service restarted and the model could not be reloaded. Choose the model again. (${e.message})`);
  }
  recovering = loading = false;
}

// Models already in input/: no need to upload again after a restart or on another machine
async function refreshModels() {
  let models = [];
  try { models = await getJSON('/api/models'); } catch (e) { /* if they cannot be listed, the field is not shown */ }
  const select = $('model-select');
  const current = state.model ? state.model.name : null;
  select.replaceChildren(new Option('Choose one to open…', ''),
    ...models.map((m) => new Option(m.mb >= 0.1 ? `${m.name} (${m.mb} MB)` : m.name, m.name)));
  const match = models.find((m) => m.name.replace(/\.[^.]+$/, '') === current);
  select.value = match ? match.name : '';
  $('model-list-field').hidden = models.length === 0;
}

function uploadFile(file) {
  if (!file) return;
  const form = new FormData();
  form.append('file', file);
  form.append('up', $('up-select').value);
  loadModel(async () => (await request('/api/model/upload', { method: 'POST', body: form })).json());
}

// ── Atlas ───────────────────────────────────────────────────────────────

async function submitAtlas() {
  if (state.atlasJob) return;
  await idle();
  if (!state.key || !state.key.set) {
    openKeyModal();
    return;
  }
  state.atlasStatus = ['info', 'Submitting…'];
  render();
  try {
    const r = await postJSON('/api/process', processParams());
    if (r.status === 'done') atlasFinished(true, r.meta);
    else watchAtlas(r);
  } catch (e) {
    state.atlasStatus = ['err', e.message];
    render();
  }
}

// Evolve fetches a pool of random bytes from Atlas and evolves with it once fetched. Each click submits one job
async function startRun() {
  if (state.atlasJob) return;
  await idle();
  if (!state.key || !state.key.set) {
    openKeyModal();
    return;
  }
  state.atlasStatus = ['info', 'Submitting…'];
  render();
  try {
    watchAtlas(await postJSON('/api/process', processParams()));
  } catch (e) {
    state.atlasStatus = ['err', e.message];
    render();
  }
}

function runFinished(job) {
  if (job.status === 'failed') {
    state.atlasStatus = ['err', job.error];
    return;
  }
  state.pool = job.pool;
  if (job.stale) {
    // the bytes are already on this computer: the recompute that follows uses them without fetching again
    state.atlasStatus = ['warn', 'The random bytes have been fetched. The voxel grid changed while waiting, so this pool now evolves on the new grid.'];
  } else {
    state.atlasStatus = ['ok', `Done: fetched ${fmt(job.meta.qrng.bytes)} random bytes from Atlas `
      + `in ${formatWait(job.meta.seconds)}.${job.note ? ` ${job.note}` : ''}`];
    state.adopt = true;
  }
  if (state.view !== 'result') state.view = 'processed';
  invalidate(STAGE.process);
}

// Follow a submission until it ends. After a reload the page reconnects from here too
async function watchAtlas(job) {
  state.atlasJob = job.job_id;
  state.run = job;
  if (job.kind !== 'qrng') {
    stopScan();
    scan.z = scan.goal = 0;                            // the scan plane starts again from the bottom
  }
  revealJobs();
  render();
  let seen = -1, lastPartial = 0;
  try {
    while (state.atlasJob) {
      await sleep(1000);
      job = await getJSON(`/api/process/${state.atlasJob}`);
      state.run = job;
      if (job.status === 'running') {
        const label = ATLAS_STATE[job.atlas_status] || job.atlas_status;
        const tiles = job.tiles_total > 1 ? `Tile ${job.tiles_done} / ${job.tiles_total} · ` : `${label} · `;
        state.atlasStatus = ['info', `${tiles}waited ${formatWait(job.elapsed)}${job.note ? `. ${job.note}` : ''}`];
        const gap = state.grid && state.grid.n >= 256 ? 5000 : 2500;
        if (job.tiles_total > 1 && job.tiles_done > 0 && job.version !== seen
            && performance.now() - lastPartial > gap) {
          seen = job.version;
          lastPartial = performance.now();
          await showPartial(state.atlasJob);
        }
        render();
        continue;
      }
      state.atlasJob = null;
      if (job.kind === 'qrng') {
        runFinished(job);
        break;
      }
      if (job.status !== 'done' || job.stale) dropPartial();
      if (job.status === 'failed') state.atlasStatus = ['err', job.error];
      else if (job.stale) state.atlasStatus = ['warn', 'The result came back and is cached. The voxel grid changed while waiting, so it was not applied.'];
      else atlasFinished(false, job.meta);
    }
  } catch (e) {
    state.atlasJob = null;
    dropPartial();
    const lost = job.kind === 'qrng'
      ? 'The local service restarted and this run was interrupted. The job id is saved; Run on Atlas again keeps waiting without resubmitting.'
      : 'The local service restarted and this submission was interrupted. Submitted tiles keep their job ids; Submit to Atlas again keeps waiting without resubmitting.';
    state.atlasStatus = ['err', e.restarted || e.status === 404 ? lost : e.message];
  }
  render();
  refreshJobs();
}

const formatWait = (seconds) => (seconds < 90 ? `${Math.round(seconds)} s` : `${(seconds / 60).toFixed(1)} min`);

// Tiles finish one by one and the preview changes with them: unfinished tiles show as they were
async function showPartial(jobId) {
  try {
    const { data, meta } = await getGrid(`/api/process/${jobId}/preview`);
    if (!state.grid || meta.n !== state.grid.n) return;
    state.procData = data;
    state.proc = state.report = state.frame = null;
    state.partial = true;
    viewer.clear('result');
    // computed layer by layer upwards: use the scan view, with the scan plane at the last layer finished without a gap. Other tilings still show tile by tile
    state.view = meta.frontier == null ? 'processed' : 'scan';
    paintProcessed();
    if (meta.frontier != null) scanTo(meta.frontier, 2);
  } catch (e) { /* it just finished; failing to fetch does not matter */ }
}

function dropPartial() {
  if (!state.partial) return;
  state.partial = false;
  if (!state.proc) {
    state.procData = null;
    viewer.clear('processed');
  }
}

// Whether what is shown is the Atlas result for the current settings
function atlasCurrent() {
  const p = state.proc;
  if (!p || p.mode !== 'atlas') return false;
  const c = processParams();
  const tiled = state.grid && state.grid.tiles.cube.total > 1;
  const shown = [p.run, p.params.strength, p.params.reach, p.params.style, p.params.axes, p.params.shots,
    tiled && p.tiles ? p.tiles.mode : null];
  const wanted = [c.run.trim(), c.strength, c.reach, c.style, c.axes.length === 3 ? null : c.axes, c.shots,
    tiled ? c.tiling : null];
  return JSON.stringify(shown) === JSON.stringify(wanted);
}

function atlasFinished(cached, meta) {
  state.partial = false;
  const jobs = meta.tiles && meta.tiles.jobs > 1 ? `${meta.tiles.jobs} tiles, ` : '';
  const reused = meta.tiles && meta.tiles.cached ? `${meta.tiles.cached} of them from the cache, ` : '';
  state.atlasStatus = ['ok', cached ? 'Read the cached result; nothing was submitted.'
    : `Done: ${jobs}${reused}in ${formatWait(meta.seconds)}.`];
  state.adopt = true;
  // just watched it finish layer by layer: stay in the scan view and let the scan plane run to the top; otherwise go straight to the result
  const watched = !cached && state.view === 'scan' && state.grid;
  state.view = watched ? 'scan' : 'result';
  if (watched) scanTo(state.grid.n, 2);
  invalidate(STAGE.process);
}

// ── Scan ────────────────────────────────────────────────────────────────
// A horizontal plane moves from bottom to top, with the quantum result drawn below it and the original voxels above. When layers are submitted to Atlas, the plane follows
// the real progress (the server reports the last layer finished without a gap); once there is a result it can be replayed or dragged up and down.

const SCAN_SECONDS = 10;                               // time to play once from bottom to top
const scan = { z: 0, goal: 0, speed: 0, last: 0, frame: null, timer: null };

// Next step: normally follows the screen refresh; when the page is not being drawn (in the background, say) no refresh comes, so a timer carries on
function scanNext() {
  scan.frame = requestAnimationFrame(scanStep);
  scan.timer = setTimeout(() => scanStep(performance.now()), 300);
}

// Move the scan plane to layer goal over seconds seconds
function scanTo(goal, seconds) {
  const n = state.grid.n;
  scan.goal = Math.min(Math.max(goal, 0), n);
  scan.speed = Math.max(Math.abs(scan.goal - scan.z) / seconds, n / 120);
  if (scan.frame === null && scan.z !== scan.goal) {
    scan.last = performance.now();
    scanNext();
  }
  renderScan();
}

function scanStep(now) {
  stopScan(false);
  if (!state.grid) return;
  const step = scan.speed * Math.min((now - scan.last) / 1000, 1);   // real time is kept even when frames drop
  scan.last = now;
  const left = scan.goal - scan.z;
  scan.z = Math.abs(left) <= step ? scan.goal : scan.z + Math.sign(left) * step;
  if (scan.z !== scan.goal) scanNext();
  renderScan();
}

function stopScan(here = true) {
  if (scan.frame !== null) cancelAnimationFrame(scan.frame);
  clearTimeout(scan.timer);
  scan.frame = null;
  if (here) scan.goal = scan.z;                        // stop where it is; false only cancels the next step already scheduled
}

function playScan(fromBottom) {
  if (!state.grid) return;
  if (fromBottom) scan.z = 0;
  scanTo(state.grid.n, SCAN_SECONDS * (1 - scan.z / state.grid.n));
}

function renderScan() {
  const on = currentView() === 'scan';
  $('scan-bar').hidden = !on;
  viewer.setScan(on ? scan.z : null);
  if (!on) return;
  const n = state.grid.n;
  const live = !!state.atlasJob;                       // it cannot be dragged while it follows Atlas progress
  const slider = $('scan-z');
  slider.max = n;
  slider.value = Math.round(scan.z);
  slider.disabled = live;
  paintSlider(slider);
  $('scan-out').textContent = `Layer ${Math.round(scan.z)} / ${n}`;
  $('scan-play').textContent = scan.frame !== null && !live ? 'Pause' : scan.z >= n ? 'Replay' : 'Play';
  $('scan-play').disabled = live;
}

// ── Atlas job list ─────────────────────────────────────────────────────────
// The account's jobs, newest first; those this app submitted carry the experiment name and tile. The strip appears only in Atlas mode,
// and while tuning with the local emulation the page sends Atlas nothing. When shown and open: with jobs running it updates every 3 seconds,
// otherwise every 30, and it stops while the page is in the background.

const JOB_STATE = {
  queued: ['', 'Queued'], pending: ['', 'Queued'],
  processing: ['info', 'Running'], running: ['info', 'Running'],
  completed: ['ok', 'Completed'], succeeded: ['ok', 'Completed'], success: ['ok', 'Completed'],
  failed: ['err', 'Failed'], cancelled: ['warn', 'Cancelled'], canceled: ['warn', 'Cancelled'],
};
const FILTER_LABEL = { active: 'active', completed: 'completed', failed: 'failed or cancelled' };
const DAY = 864e5;
const JOBS_STEP = 50;
const calm = matchMedia('(prefers-reduced-motion: reduce)');

const jobs = {
  open: false,
  pref: null,           // the user opened or collapsed it themselves ('open' / 'closed')
  byId: new Map(),      // job id → the row the server gave
  rows: new Map(),      // job id → the row on the page
  cursor: null,         // where to continue fetching older jobs
  loaded: false,
  shown: JOBS_STEP,
  filter: 'all',
  expanded: new Set(),
  details: new Map(),   // reasons for failure looked up when a row is opened
  busy: false,
  error: null,
  updated: null,
  fetched: 0,           // when Atlas was last asked for data
  timer: null,
  epoch: 0,             // raised by one after the key changes, to drop old responses still on their way
};

function jobGroup(status) {
  const dot = (JOB_STATE[status] || [''])[0];
  return dot === 'ok' ? 'completed' : dot === 'err' || dot === 'warn' ? 'failed' : 'active';
}

const sortedJobs = () => [...jobs.byId.values()].sort((a, b) =>
  String(b.created_at).localeCompare(String(a.created_at)) || a.job_id.localeCompare(b.job_id));

const jobsActive = () => !!state.atlasJob
  || sortedJobs().slice(0, JOBS_STEP).some((j) => jobGroup(j.status) === 'active');

const jobPage = (limit, cursor) =>
  getJSON(`/api/atlas/jobs?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);

// The first page fetches 200; while a page lies wholly within 24 hours the next is fetched, three at most, so the Past 24 Hours count is right
async function loadJobs(epoch) {
  let cursor = null;
  for (let pages = 0; pages < 3; pages++) {
    const page = await jobPage(200, cursor);
    if (epoch !== jobs.epoch) return;
    for (const job of page.jobs) jobs.byId.set(job.job_id, job);
    cursor = page.next_cursor;
    const last = page.jobs[page.jobs.length - 1];
    if (!cursor || !last || Date.now() - Date.parse(last.created_at) > DAY) break;
  }
  jobs.cursor = cursor;
  jobs.loaded = true;
}

// On returning to the foreground or to Atlas mode: if the last update is recent, only the timer resumes, without asking again at once
function resumeJobs() {
  clearTimeout(jobs.timer);
  const wait = (jobsActive() ? 3000 : 30000) - (Date.now() - jobs.fetched);
  if (wait > 0 && jobs.loaded) jobs.timer = setTimeout(refreshJobs, wait);
  else refreshJobs();
}

async function refreshJobs() {
  clearTimeout(jobs.timer);
  if ($('jobs').hidden || !jobs.open || document.hidden || jobs.busy) return;
  if (!state.key || !state.key.set) {
    renderJobs();
    return;
  }
  const epoch = jobs.epoch;
  jobs.busy = true;
  try {
    if (!jobs.loaded) {
      renderJobs();
      await loadJobs(epoch);
    } else {
      const page = await jobPage(JOBS_STEP);
      if (epoch === jobs.epoch) {
        if (page.jobs.length && jobs.byId.size && !page.jobs.some((j) => jobs.byId.has(j.job_id))) {
          jobs.byId.clear();                           // away too long for new jobs to join up with the ones held: reload
          await loadJobs(epoch);
        } else {
          for (const job of page.jobs) jobs.byId.set(job.job_id, job);
        }
      }
    }
    if (epoch === jobs.epoch) {
      jobs.error = null;
      jobs.updated = new Date();
    }
  } catch (e) {
    if (epoch === jobs.epoch) jobs.error = e.message;
  }
  jobs.busy = false;
  jobs.fetched = Date.now();
  if (epoch !== jobs.epoch) {
    refreshJobs();
    return;
  }
  renderJobs(true);
  jobs.timer = setTimeout(refreshJobs, jobsActive() ? 3000 : 30000);
}

function resetJobs() {
  jobs.epoch++;
  jobs.byId.clear();
  jobs.details.clear();
  jobs.expanded.clear();
  Object.assign(jobs, { cursor: null, loaded: false, shown: JOBS_STEP, error: null, updated: null });
  renderJobs();
  refreshJobs();
}

async function moreJobs() {
  jobs.shown += JOBS_STEP;
  const have = jobs.filter === 'all' ? jobs.byId.size
    : sortedJobs().filter((j) => jobGroup(j.status) === jobs.filter).length;
  if (jobs.shown > have && jobs.cursor && !jobs.busy) {
    const epoch = jobs.epoch;
    jobs.busy = true;
    try {
      const page = await jobPage(200, jobs.cursor);
      if (epoch === jobs.epoch) {
        for (const job of page.jobs) jobs.byId.set(job.job_id, job);
        jobs.cursor = page.next_cursor;
      }
    } catch (e) {
      if (epoch === jobs.epoch) jobs.error = e.message;
    }
    jobs.busy = false;
  }
  renderJobs();
  refreshJobs();                                       // a timed update may have been missed while fetching older jobs
}

function setJobsOpen(open, byUser) {
  jobs.open = open;
  if (byUser) {
    jobs.pref = open ? 'open' : 'closed';
    try { localStorage.setItem('quantum-sculpting-jobs', jobs.pref); } catch (e) { /* if it cannot be saved, the default is used next time */ }
  }
  $('jobs-body').hidden = !open;
  $('jobs-toggle').setAttribute('aria-expanded', String(open));
  renderJobs();
  refreshJobs();
}

// Open the list after submitting a job or saving a key, unless the user collapsed it themselves
function revealJobs() {
  if (!jobs.open && jobs.pref !== 'closed') setJobsOpen(true, false);
  else refreshJobs();
}

async function toggleJob(id) {
  if (jobs.expanded.delete(id)) {
    renderJobs();
    return;
  }
  jobs.expanded.add(id);
  renderJobs();
  const job = jobs.byId.get(id);
  if (!job || jobGroup(job.status) === 'completed') return;   // querying a finished job again would download its whole result
  try {
    jobs.details.set(id, await getJSON(`/api/atlas/jobs/${id}`));
  } catch (e) {
    jobs.details.set(id, { note: `No more information available: ${e.message}` });
  }
  renderJobs();
}

function ago(iso, now) {
  const s = (now - Date.parse(iso)) / 1000;
  if (Number.isNaN(s)) return '';
  if (s < 60) return `${Math.max(0, Math.floor(s))} s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

function clock(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('zh-CN', { hour12: false });
}

function setText(el, value) {
  if (el.textContent !== value) el.textContent = value;
}

function makeJobRow(job) {
  const item = element('div', 'jobs-item');
  const row = element('div', 'jobs-row');
  row.setAttribute('role', 'row');
  const cell = {};
  for (const name of ['n', 'when', 'engine', 'id', 'source', 'status']) {
    cell[name] = element('span', `jobs-${name}`);
    cell[name].setAttribute('role', 'cell');
    row.append(cell[name]);
  }
  const open = element('button', 'jobs-open');
  open.type = 'button';
  open.setAttribute('aria-label', 'Job details');
  cell.no = element('span', 'mono muted');
  cell.n.append(open, cell.no);
  cell.engine.classList.add('mono');
  cell.id.classList.add('mono');
  cell.id.textContent = `${job.job_id.slice(0, 8)}…`;
  cell.id.title = job.job_id;
  const detail = element('dl', 'stats jobs-detail');
  item.append(row, detail);
  row.addEventListener('click', () => {
    if (!String(getSelection())) toggleJob(job.job_id);   // selecting text in a row is not a click
  });
  return { item, row, cell, open, detail, status: null, source: null, detailKey: null };
}

function paintJobRow(view, job, index, now) {
  const { cell } = view;
  setText(cell.no, String(index + 1));
  setText(cell.when, ago(job.created_at, now));
  cell.when.title = clock(job.created_at);
  setText(cell.engine, job.engine || '');

  const local = job.local;
  const source = JSON.stringify(local ? [local.run, local.tile] : job.mine);
  if (view.source !== source) {
    view.source = source;
    cell.source.replaceChildren(...(local
      ? [element('span', '', local.run || 'This app'),
        ...(local.tile ? [element('span', 'muted', `tile ${local.tile.join(',')}`)] : [])]
      : [element('span', 'muted', job.mine === false ? 'Another member of the organisation' : 'Personal account')]));
  }

  if (view.status !== job.status) {
    const [dot, label] = JOB_STATE[job.status] || ['', job.status || 'Unknown'];
    const parts = [element('span', `dot ${dot}`), element('span', '', label)];
    if (jobGroup(job.status) === 'active') {
      // Atlas reports no percentage; this small bar only shows which stage has been reached
      const bar = element('span', `progress${dot === 'info' ? ' busy' : ''}`);
      bar.append(element('span'));
      bar.firstChild.style.width = dot === 'info' ? '60%' : '15%';
      parts.push(bar);
    }
    cell.status.replaceChildren(...parts);
    if (view.status !== null) {                        // the state changed: flash once
      view.row.classList.remove('changed');
      void view.row.offsetWidth;
      view.row.classList.add('changed');
    }
    view.status = job.status;
  }
  cell.status.title = job.progress || '';

  const expanded = jobs.expanded.has(job.job_id);
  view.open.setAttribute('aria-expanded', String(expanded));
  view.detail.hidden = !expanded;
  if (expanded) paintJobDetail(view, job);
}

function paintJobDetail(view, job) {
  const extra = jobs.details.get(job.job_id) || {};
  const key = JSON.stringify([job, extra]);
  if (view.detailKey === key) return;                  // unchanged, so not redrawn and selected text is not lost
  view.detailKey = key;

  const id = document.createDocumentFragment();
  const copy = element('button', '', 'Copy');
  copy.type = 'button';
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(job.job_id);
      toast('Job id copied.', 'ok');
    } catch (e) {
      toast('Could not copy. Select the job id and copy it by hand.');
    }
  });
  id.append(job.job_id, copy);

  const local = job.local;
  const p = local && local.params;
  const ended = jobGroup(job.status) !== 'active';
  const took = (Date.parse(job.updated_at) - Date.parse(job.created_at)) / 1000;
  const progress = job.progress || (ended ? null : extra.progress);
  renderStats(view.detail, [
    ['Job ID', id],
    ['Submitted', clock(job.created_at)],
    [ended ? 'Ended' : 'Last update', clock(job.updated_at)],
    ...(ended && took >= 0 ? [['Time on Atlas', formatWait(took)]] : []),
    ['Source', local ? 'Submitted by this app' : job.mine === false ? 'Submitted by another member of the organisation' : 'Personal account, not submitted from this project folder'],
    ...(local && local.run ? [['Experiment name', local.run]] : []),
    ...(local && local.shape ? [['Tile', local.shape.join('×') + (local.tile ? `, position ${local.tile.join(', ')}` : '')]] : []),
    ...(p ? [['Parameters', [`strength ${p.strength}`, `reach ${p.reach}`, `style ${p.style}`,
      ...(p.axes ? [`axes ${p.axes.map((a) => 'XYZ'[a]).join('')}`] : []),
      ...(p.shots ? [`shots ${fmt(p.shots)}`] : [])].join(' · ')]] : []),
    ...(progress ? [['Progress', progress]] : []),
    ...(extra.error ? [['Reason for failure', extra.error]] : []),
    ...(extra.note ? [['Details', extra.note]] : []),
  ]);
}

// animate: when data updates, rows slide to their new places and new rows fade in from above
function renderJobs(animate = false) {
  const hasKey = !!(state.key && state.key.set);
  const now = Date.now();
  const all = sortedJobs();
  const matching = jobs.filter === 'all' ? all : all.filter((j) => jobGroup(j.status) === jobs.filter);
  const shown = jobs.open && hasKey ? matching.slice(0, jobs.shown) : [];
  const list = $('jobs-list');

  const move = animate && !calm.matches && jobs.rows.size > 0;
  const before = new Map();
  if (move) for (const [id, view] of jobs.rows) before.set(id, view.item.getBoundingClientRect().top);

  const keep = new Set();
  let anchor = null;
  shown.forEach((job, index) => {
    let view = jobs.rows.get(job.job_id);
    if (!view) {
      view = makeJobRow(job);
      jobs.rows.set(job.job_id, view);
    }
    paintJobRow(view, job, index, now);
    const next = anchor ? anchor.nextSibling : list.firstChild;
    if (next !== view.item) list.insertBefore(view.item, next);
    anchor = view.item;
    keep.add(job.job_id);
  });
  for (const [id, view] of jobs.rows) {
    if (keep.has(id)) continue;
    view.item.remove();
    jobs.rows.delete(id);
  }

  if (move) {
    const frame = $('jobs-table').getBoundingClientRect();
    for (const id of keep) {
      const { item } = jobs.rows.get(id);
      const top = item.getBoundingClientRect().top;
      if (top > frame.bottom + 200) break;             // rows out of sight need not move
      if (!before.has(id)) {
        item.animate([{ opacity: 0, transform: 'translateY(-12px)' }, { opacity: 1, transform: 'none' }],
          { duration: 500, easing: 'ease-out' });
      } else if (Math.abs(before.get(id) - top) > 0.5) {
        item.animate([{ transform: `translateY(${before.get(id) - top}px)` }, { transform: 'none' }],
          { duration: 600, easing: 'cubic-bezier(0.2, 0, 0, 1)' });
      }
    }
  }

  const ready = jobs.open && hasKey && jobs.loaded;
  const day = all.filter((j) => now - Date.parse(j.created_at) < DAY);
  const active = all.filter((j) => jobGroup(j.status) === 'active').length;
  const failed = day.filter((j) => (JOB_STATE[j.status] || [])[0] === 'err').length;
  // everything loaded lies within 24 hours and more is not yet loaded: the real number can only be higher
  const atLeast = jobs.cursor && day.length === all.length ? '+' : '';
  $('jobs-summary').textContent = !ready ? '' : [
    `${fmt(day.length)}${atLeast} jobs in the past 24 hours`,
    ...(active ? [`${active} active`] : []),
    ...(failed ? [`${failed} failed`] : []),
  ].join(' · ');

  const empty = !hasKey ? 'Once an Atlas API key is set, the account\'s jobs are listed here. Use Set API Key at the top right.'
    : !jobs.loaded ? (jobs.error ? 'Cannot read the job list.' : 'Reading…')
      : all.length === 0 ? 'The account has no jobs yet. They appear here after one Atlas submission.'
        : matching.length === 0 ? `None of the latest ${fmt(all.length)} jobs is ${FILTER_LABEL[jobs.filter]}.` : '';
  $('jobs-empty').hidden = !empty;
  $('jobs-empty').textContent = empty;
  $('jobs-foot').hidden = !ready || matching.length === 0;
  $('jobs-more').hidden = !(matching.length > jobs.shown || jobs.cursor);
  $('jobs-count').textContent = `Showing ${fmt(shown.length)} / ${fmt(matching.length)}`
    + (jobs.cursor ? '; older ones are not loaded yet.' : '.');
  setStatusLine('jobs-status', !hasKey ? null : jobs.error ? ['err', jobs.error]
    : !jobs.updated ? null : jobsActive() ? ['info', 'Jobs are running; updating every 3 seconds']
      : ['', `Updated ${jobs.updated.toLocaleTimeString('en-GB', { hour12: false })}`]);
  $('jobs-refresh').disabled = !hasKey;
}

// The progress bar at the right of the job strip: how many tiles of this submission are done
function renderRun() {
  const run = state.atlasJob ? state.run : null;
  $('jobs-run').hidden = !run;
  if (!run) return;
  const bar = $('jobs-run-bar');
  const tiled = run.tiles_total > 1;
  $('jobs-run-text').textContent = tiled ? `${run.run} · tile ${run.tiles_done} / ${run.tiles_total}`
    : `${run.run} · ${ATLAS_STATE[run.atlas_status] || run.atlas_status}`;
  bar.classList.toggle('indeterminate', !tiled);
  bar.firstElementChild.style.width = tiled ? `${run.tiles_done / run.tiles_total * 100}%` : '';
  bar.setAttribute('aria-valuemax', run.tiles_total);
  if (tiled) bar.setAttribute('aria-valuenow', run.tiles_done);
  else bar.removeAttribute('aria-valuenow');
}

// ── API key ─────────────────────────────────────────────────────────────

let keyMessage = null;

function renderKey() {
  const k = state.key;
  if (!k) return;
  $('key-dot').className = k.set ? 'dot ok' : 'dot';
  $('key-label').textContent = k.set ? 'Atlas Key Set' : 'Set API Key';
  const saved = k.source === 'env' ? 'Using the environment variable MOTH_API_KEY.'
    : `Saved${k.hint ? `, ending in ${k.hint}` : ''}.`;
  setStatusLine('key-status', keyMessage || (k.set ? ['ok', saved] : ['', 'Not set yet.']));
  $('key-base-note').hidden = k.official;
  $('key-base-note').textContent = `Connected to the test address ${k.base}, not the real Atlas service.`;
  $('key-clear').disabled = k.source !== 'saved';
  $('key-test').disabled = !k.set;
}

function openKeyModal() {
  keyMessage = null;
  $('key-input').value = '';
  renderKey();
  $('key-modal').showModal();
}

async function keyAction(run, done) {
  try {
    const result = await run();
    if (result && 'set' in result) {
      state.key = result;
      resetJobs();                                     // a new key means a new account
      if (result.set) revealJobs();
    }
    keyMessage = done ? ['ok', done] : null;
  } catch (e) {
    keyMessage = ['err', e.message];
  }
  renderKey();
  render();
}

// ── Slice ───────────────────────────────────────────────────────────────

function sliceSource() {
  if (state.slicePref === 'processed' && state.procData) return { data: state.procData, processed: true };
  if (state.gridData) return { data: state.gridData, processed: false };
  return null;
}

function syncSliceRange() {
  const slider = $('slice-index');
  const n = state.grid.n;
  const old = Number(slider.max) + 1;
  slider.max = n - 1;
  slider.value = Math.min(n - 1, Math.round(Number(slider.value) * n / old));
  paintSlider(slider);
}

const hexToRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

function drawSlice() {
  const canvas = $('slice-canvas');
  const ctx = canvas.getContext('2d');
  const size = Math.round((canvas.clientWidth || 280) * Math.min(window.devicePixelRatio || 1, 2));
  if (canvas.width !== size) canvas.width = canvas.height = size;
  const bg = hexToRgb(cssVar('--background-100')), fg = hexToRgb(cssVar('--gray-1000'));
  ctx.fillStyle = `rgb(${bg})`;
  ctx.fillRect(0, 0, size, size);

  const source = sliceSource();
  const axis = Number(segValue('slice-axis-seg'));
  const index = Number($('slice-index').value);
  $('slice-out').textContent = source ? `${'XYZ'[axis]} = ${index}` : '';
  setSeg('slice-source-seg', source && source.processed ? 'processed' : 'input');
  $('slice-source-seg').querySelector('[data-value="processed"]').disabled = !state.procData;
  if (!source) return;

  const n = state.grid.n, n2 = n * n, data = source.data;
  // (u, v) are the horizontal and vertical cells on screen, v pointing up
  const at = axis === 2 ? (u, v) => data[u * n2 + v * n + index]
    : axis === 1 ? (u, v) => data[u * n2 + index * n + v]
    : (u, v) => data[index * n2 + u * n + v];

  const image = new ImageData(n, n);
  for (let v = 0; v < n; v++) {
    for (let u = 0; u < n; u++) {
      const t = Math.min(Math.max(at(u, v), 0), 1);
      const o = ((n - 1 - v) * n + u) * 4;
      for (let c = 0; c < 3; c++) image.data[o + c] = bg[c] + (fg[c] - bg[c]) * t;
      image.data[o + 3] = 255;
    }
  }
  const small = new OffscreenCanvas(n, n);
  small.getContext('2d').putImageData(image, 0, 0);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(small, 0, 0, size, size);

  if (!source.processed) return;
  // Level boundary: where one of two neighbouring cells is above the level and one below, draw a segment between them
  const cell = size / n, lv = level();
  const solid = (u, v) => u >= 0 && v >= 0 && u < n && v < n && at(u, v) >= lv;
  ctx.strokeStyle = cssVar('--blue-700');
  ctx.lineWidth = Math.max(1.5, size / 200);
  ctx.beginPath();
  for (let v = 0; v < n; v++) {
    for (let u = 0; u < n; u++) {
      if (!solid(u, v)) continue;
      const x = u * cell, y = (n - 1 - v) * cell;
      if (!solid(u - 1, v)) { ctx.moveTo(x, y); ctx.lineTo(x, y + cell); }
      if (!solid(u + 1, v)) { ctx.moveTo(x + cell, y); ctx.lineTo(x + cell, y + cell); }
      if (!solid(u, v + 1)) { ctx.moveTo(x, y); ctx.lineTo(x + cell, y); }
      if (!solid(u, v - 1)) { ctx.moveTo(x, y + cell); ctx.lineTo(x + cell, y + cell); }
    }
  }
  ctx.stroke();
}

// ── Drawing state onto the page ───────────────────────────────────────────

const yesNo = (ok) => (ok ? 'Yes' : 'No');

// State plainly where this history's random numbers came from: the emulator gives pseudo-random numbers
function qrngRows(p) {
  const q = p.qrng;
  const chip = (q.device || p.params.device) === 'qpu';
  const where = chip ? `IBM quantum chip${q.backend ? ` ${q.backend}` : ''}` : 'the Atlas emulator, pseudo-random';
  const spent = chip && q.qpu_seconds != null ? `, ${q.qpu_seconds} s of chip time` : '';
  return [
    ['Random numbers', `${where}${spent}`, chip ? (q.accounted === false ? 'warn' : 'ok') : 'warn'],
    ...(q.grade ? [['Engine grade', q.grade + (q.h_bit != null ? `, entropy per bit ${q.h_bit.toFixed(2)}` : '')]] : []),
    ['Random bytes', (q.stretched
      ? `${fmt(q.bytes)} fetched, used up at turn ${q.dry_turn}, then expanded from them`
      : `${fmt(q.bytes)} fetched, ${fmt(q.used)} used`) + (q.reused ? ' (recomputed from the same pool)' : '')],
    ...(q.bell ? [['Bell test', `S = ${q.bell.s.toFixed(2)}${q.bell.sigma != null ? ` ± ${q.bell.sigma.toFixed(2)}` : ''}, `
      + `${q.bell.violates ? 'above' : 'not above'} the classical bound of 2`]] : []),
  ];
}
const dims = (extents) => extents.join(' × ');

function available(view) {
  return { model: !!state.model && !!state.grid, voxels: !!state.gridData,
    processed: !!state.procData, result: !!state.report,
    scan: !!state.gridData && !!state.procData }[view];
}

function currentView() {
  // when the wanted view has no data yet, fall back to the nearest earlier view that has
  for (let i = VIEWS.indexOf(state.view); i >= 0; i--) if (available(VIEWS[i])) return VIEWS[i];
  return VIEWS.find(available) || null;
}

function footText(view) {
  const { model: m, grid: g, report: r } = state;
  if (view === 'model') return `${m.name} · ${fmt(m.faces)} faces · ${dims(m.extents)}`;
  if (view === 'voxels') return `${g.n}³ grid · ${fmt(g.solid)} solid cells`;
  if (view === 'processed' && state.frame) {
    const r = state.frame.record;
    const alive = r ? r.size.filter((s) => s > 0).length : state.proc.nations.k;
    if (!r || !state.frame.turn) return `Founding: ${alive} nations · ${fmt(state.procCount)} voxels`;
    const did = (what) => r.action.filter((a) => a === what).length;
    return `${alive} nations left · ${fmt(state.procCount)} voxels · attack ${did('attack')} · fortify ${did('fortify')}`
      + ` · grow ${did('grow')} · flee ${did('flee')} · wither ${did('wither')}`;
  }
  if (view === 'processed') return `Level ${level().toFixed(2)} · ${fmt(state.procCount)} cells above the level`;
  if (view === 'result') return `${fmt(r.faces)} faces · ${r.parts} pieces · ${dims(r.extents)} mm`;
  if (view === 'scan') {
    if (state.atlasJob && state.run.kind !== 'qrng') return 'Atlas is computing layer by layer upwards; below the scan plane is done';
    const t = state.proc && state.proc.tiles;
    return 'Below the scan plane is the quantum result, above it the original voxels'
      + (t && t.mode === 'layers' && t.jobs > 1 ? ' · this result was computed just like this, layer by layer from the bottom' : '');
  }
  return '';
}

function render() {
  const { model: m, grid: g, proc: p, report: r } = state;
  const mode = segValue('mode-seg');

  renderStats('model-stats', m ? [
    ['Name', m.name],
    ['Faces', fmt(m.faces)],
    ['Size', dims(m.extents)],
    ['Watertight', yesNo(m.watertight), m.watertight ? 'ok' : 'warn'],
  ] : []);
  $('values-help').textContent = VALUES_HELP[$('values-select').value];
  $('lying-hint').hidden = !(m && m.lying);
  if (m && m.lying) {
    $('lying-hint').textContent = `This model's longest direction is ${m.lying}, so it is lying on its side. If it should stand, change the axis above to +${m.lying} or −${m.lying}.`;
  }

  const tiles = g ? g.tiles[segValue('tiling-seg')] : null;
  const tileText = tiles ? tiles.shape.join('×') : '';
  renderStats('grid-stats', g ? [
    ['Solid cells', `${fmt(g.solid)} / ${fmt(g.total)}`],
    ['Cell size', `${g.voxel_size} model units`],
    ['Atlas jobs', tiles.total > 1 ? `${tiles.jobs} (tiles of ${tileText})` : '1 (no tiling)'],
  ] : []);
  $('tiling-field').hidden = mode === 'gaussian' || mode === 'nations' || !tiles || tiles.total === 1;
  if (tiles) {
    $('tiling-help').textContent = segValue('tiling-seg') === 'cube'
      ? `Cut into tiles of ${tileText}; all three directions take part in the blur, closest to computing the whole grid. ${tiles.jobs} tiles hold something, each one Atlas job.`
      : `One tile per ${tiles.shape[2]} layers (${tileText}), computed tile by tile from the bottom, ${tiles.jobs} Atlas jobs in all. Horizontal directions are whole; the vertical blur only happens within those layers.`;
  }

  $('gaussian-params').hidden = mode !== 'gaussian';
  $('nations-params').hidden = mode !== 'nations';
  $('quantum-params').hidden = mode === 'gaussian' || mode === 'nations';
  $('atlas-actions').hidden = mode !== 'atlas';
  $('mode-help').textContent = MODE_HELP[mode];
  const source = segValue('source-seg');
  const viaAtlas = mode === 'nations' && source === 'qrng';     // Evolve's random numbers come from Atlas
  $('source-help').textContent = SOURCE_HELP[source];
  $('device-field').hidden = source !== 'qrng';
  $('device-help').textContent = DEVICE_HELP[segValue('device-seg')];
  $('qrng-actions').hidden = !viaAtlas;
  setStatusLine('qrng-status', viaAtlas ? state.atlasStatus : null);
  $('atlas-jobs-note').hidden = !(tiles && tiles.total > 1);
  if (tiles && tiles.total > 1) {
    $('atlas-jobs-note').textContent = `${tiles.jobs} jobs will be submitted, taking about ${formatWait(tiles.jobs * 4 + 10)}. `
      + 'Tiles already computed come from the cache; after a failure, clicking again only computes the rest.';
  }
  setStatusLine('atlas-status', state.atlasStatus);
  renderStats('process-stats', state.partial ? [['Current result', 'Atlas is computing, updating tile by tile']] : p ? [
    ['Current result', MODE_LABEL[p.mode] + (p.cached ? ' (cached)' : '')],
    ...(p.tiles && p.tiles.jobs > 1 ? [['Tiles', `${p.tiles.jobs} of ${p.tiles.shape.join('×')}`]] : []),
    ...(p.nations ? [
      ['Nations', `${p.nations.k} at the start, ${p.nations.total} in all, ${p.nations.alive} left after ${p.nations.turns} turns`],
      ['Independent / annexed / died out', `${p.nations.split} / ${p.nations.annexed} / ${p.nations.died}`],
      ['Left the continent / mutual wars', `${p.nations.exiled} / ${p.nations.wars}`],
      ['Voxels', `${fmt(p.nations.start)} → ${fmt(p.nations.end)}`],
      ...(p.qrng ? qrngRows(p) : []),
    ] : [['Raw value range', `${p.min} – ${p.max}`]]),
    ...(p.seconds != null ? [['Time', `${p.seconds} s`]] : []),
    ...(p.job_id ? [['Job ID', p.job_id]] : []),
  ] : []);
  const needAtlas = mode === 'atlas' && !!g && !atlasCurrent();
  $('atlas-stale-note').hidden = !(needAtlas && p && !state.atlasJob);
  const needRun = viaAtlas && !!g && !(p && p.qrng);
  $('qrng-stale-note').hidden = !(needRun && p && !state.atlasJob);

  $('report-empty').hidden = !!r || !!state.meshError;
  renderStats('report-stats', r ? [
    ['Size (mm)', dims(r.extents)],
    ['Watertight', yesNo(r.watertight), r.watertight ? 'ok' : 'warn'],
    ...(r.watertight ? [['Volume', `${r.volume_cm3} cm³`]] : []),
    ['Pieces', r.total_parts > r.parts ? `${r.parts} kept of ${fmt(r.total_parts)}` : String(r.parts),
      r.parts === 1 ? 'ok' : 'warn'],
    ['Faces', fmt(r.faces)],
    ['Quantum-grid cell', `${r.voxel_mm} mm`],
    ...(r.refine > 1 ? [['Fine-grid cell', `${r.fine_voxel_mm} mm`]] : []),
  ] : []);
  const method = segValue('method-seg');
  $('method-help').textContent = METHOD_HELP[method];
  $('advect-params').hidden = method !== 'advect';
  syncRefine();
  const fine = g ? g.n * Number($('refine-select').value) : 0;
  $('refine-help').textContent = g
    ? `The surface is taken on a ${fine}³ grid.${fine >= 256 ? ' At this size each adjustment takes several seconds to over ten.' : ''}` : '';
  const notes = [];
  if (state.meshError) notes.push(state.meshError.replace(/\.$/, '') + '.');
  if (r && !r.watertight) notes.push('The model is not watertight. Repair it with Inspector in Meshmixer or the 3D Print Toolbox in Blender before slicing.');
  if (r && r.parts > 1) notes.push('There are several unconnected pieces; small floating ones will fall off in printing.');
  $('report-note').hidden = notes.length === 0;
  $('report-note').textContent = notes.join(' ');

  // One primary button per screen: it points at the step to do now
  const primary = !m ? 'pick-file' : needAtlas ? 'submit-atlas' : needRun ? 'start-run' : r ? 'export' : null;
  for (const id of ['pick-file', 'submit-atlas', 'start-run', 'export']) {
    $(id).classList.toggle('btn-primary', id === primary);
    $(id).classList.toggle('btn-secondary', id !== primary);
  }
  $('export').disabled = !r;
  $('submit-atlas').disabled = !g || !!state.atlasJob;
  $('start-run').disabled = !g || !!state.atlasJob;

  const view = currentView();
  for (const b of $('view-seg').querySelectorAll('button')) {
    b.disabled = !available(b.dataset.value);
    b.setAttribute('aria-checked', String(b.dataset.value === view));
  }
  viewer.show(view);
  $('empty').hidden = !!m || loading;
  $('stage-foot-text').textContent = loading ? 'Loading the model…' : view ? footText(view) : '';
  for (const id of ['pick-file', 'use-test-cup', 'model-select', 'up-select']) $(id).disabled = loading;

  // The job strip appears only when something would be submitted to Atlas: Atlas mode, Evolve taking random numbers from Atlas, or a submission still running
  const showJobs = mode === 'atlas' || viaAtlas || !!state.atlasJob;
  if ($('jobs').hidden === showJobs) {
    $('jobs').hidden = !showJobs;
    if (showJobs) resumeJobs();
    else clearTimeout(jobs.timer);
  }
  renderScan();
  renderTurns();
  renderSaga();
  renderRun();
  renderKey();
  drawSlice();
}

// ── Wiring ──────────────────────────────────────────────────────────────

function bind() {
  $('pick-file').addEventListener('click', () => $('file-input').click());
  $('file-input').addEventListener('change', (e) => {
    uploadFile(e.target.files[0]);
    e.target.value = '';
  });
  $('use-test-cup').addEventListener('click', () => loadModel(() => postJSON('/api/model/test-cup')));
  $('up-select').addEventListener('change', (e) => {
    if (state.model) loadModel(() => postJSON('/api/model/orient', { up: e.target.value }));
  });

  const viewport = $('viewport');
  const dragging = (on) => {
    viewport.classList.toggle('dragging', on);
    $('drop-hint').hidden = !on;
  };
  viewport.addEventListener('dragover', (e) => { e.preventDefault(); dragging(true); });
  viewport.addEventListener('dragleave', (e) => { if (!viewport.contains(e.relatedTarget)) dragging(false); });
  viewport.addEventListener('drop', (e) => {
    e.preventDefault();
    dragging(false);
    if (loading) toast('The previous model is still loading. Change it once that is done.', 'info');
    else uploadFile(e.dataTransfer.files[0]);
  });

  const voxelChanged = () => { state.view = 'voxels'; invalidate(STAGE.voxel, 120); };
  bindSeg('n-seg', voxelChanged);
  $('pad-input').addEventListener('change', voxelChanged);
  $('fill-select').addEventListener('change', voxelChanged);
  $('values-select').addEventListener('change', voxelChanged);
  $('model-select').addEventListener('change', (e) => {
    const name = e.target.value;
    if (name) loadModel(() => postJSON('/api/model/open', { name, up: $('up-select').value }));
  });

  // Evolve computes a whole history, so it waits a little longer after the slider stops
  const invalidateNations = () => {
    if (state.view !== 'result') state.view = 'processed';
    invalidate(STAGE.process, 400);
  };
  const processChanged = () => {
    if (segValue('mode-seg') === 'atlas') {
      if (!state.atlasJob) state.atlasStatus = null;   // settings changed, so the status of the last submission no longer applies
      render();
      return;
    }
    if (state.view !== 'result') state.view = 'processed';
    render();                                          // the mode's controls and the job strip change at once, without waiting for the computation
    invalidate(STAGE.process, 120);
  };
  bindSeg('mode-seg', () => {
    if (!state.atlasJob) state.atlasStatus = null;     // the status of the last submission belonged to another mode
    processChanged();
  });
  bindSeg('tiling-seg', processChanged);
  for (const id of ['sigma', 'strength', 'reach']) bindSlider(id, 2, processChanged);
  for (const id of ['nations-k', 'nations-turns']) bindSlider(id, 0, () => invalidateNations());
  bindSlider('nations-spread', 1, () => invalidateNations());
  $('nations-grooves').addEventListener('change', processChanged);
  bindSeg('source-seg', () => {
    if (!state.atlasJob) state.atlasStatus = null;
    render();
    invalidateNations();      // local: recompute at once. Atlas: recompute from the pool in hand, or wait for Run on Atlas when there is none
  });
  bindSeg('device-seg', render);
  $('start-run').addEventListener('click', startRun);
  $('turn-play').addEventListener('click', () => {
    if (turns.timer) stopTurns();
    else playTurns();
    renderTurns();
  });
  $('turn-t').addEventListener('input', (e) => {      // dragging to look: stop playback and jump straight to that turn
    stopTurns();
    showTurn(Number(e.target.value));
  });
  for (const id of ['style-select', 'shots-input', 'run-input', 'axis-0', 'axis-1', 'axis-2']) {
    $(id).addEventListener('change', processChanged);
  }
  $('submit-atlas').addEventListener('click', submitAtlas);

  bindSlider('level', 2, () => {
    if (state.view !== 'processed') state.view = 'result';
    paintProcessed();                                  // voxels and slice update directly in the browser
    render();
    invalidate(STAGE.mesh, 120);
  });
  const meshChanged = () => { state.view = 'result'; render(); invalidate(STAGE.mesh, 150); };
  bindSlider('smooth', 0, meshChanged);
  bindSeg('keep-seg', meshChanged);
  $('height-input').addEventListener('change', meshChanged);
  bindSeg('method-seg', (value) => {
    // the point of Push Surface is the fine grid: on first switching to it a finer factor is chosen automatically
    const n = state.grid ? state.grid.n : 32;
    if (value === 'advect' && $('refine-select').value === '1') {
      $('refine-select').value = String([4, 2, 1].find((k) => n * k <= 256));
    }
    meshChanged();
  });
  for (const id of ['amount', 'vwidth', 'grow', 'close']) bindSlider(id, 2, meshChanged);
  for (const id of ['field-select', 'refine-select', 'vfilter-select']) {
    $(id).addEventListener('change', meshChanged);
  }

  $('export').addEventListener('click', async () => {
    await idle();
    try {
      const r = await postJSON('/api/export', meshParams());
      const link = element('a', '', 'Download');
      link.href = `/api/download/${encodeURIComponent(r.file)}`;
      $('export-result').replaceChildren(`Saved to ${r.folder}/${r.file}; a .json of the same name records every setting used. `, link);
      $('export-result').hidden = false;
    } catch (e) {
      if (!e.quiet) toast(e.message);
    }
  });

  bindSeg('view-seg', (value) => {
    state.view = value;
    render();
    if (value === 'scan' && !state.atlasJob) playScan(true);   // on switching to it, play once from the bottom
  });
  $('scan-play').addEventListener('click', () => {
    if (scan.frame !== null) {
      stopScan();
      renderScan();
    } else {
      playScan(scan.z >= state.grid.n);
    }
  });
  $('scan-z').addEventListener('input', (e) => {      // dragging to look: stop playback and the plane follows the hand
    stopScan();
    scan.z = scan.goal = Number(e.target.value);
    renderScan();
  });
  $('reset-view').addEventListener('click', () => viewer.focus(currentView()));

  bindSeg('slice-source-seg', (value) => { state.slicePref = value; drawSlice(); });
  bindSeg('slice-axis-seg', drawSlice);
  bindSlider('slice-index', 0, drawSlice);
  new ResizeObserver(drawSlice).observe($('slice-canvas'));

  $('theme-button').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('quantum-sculpting-theme', next); } catch (e) { /* cannot be saved in private mode; use is unaffected */ }
    viewer.applyTheme();
    if (state.gridData) viewer.setVoxels('voxels', state.gridData, state.grid.n, 0.5, false);
    paintProcessed();
    render();
  });

  $('jobs-toggle').addEventListener('click', () => setJobsOpen(!jobs.open, true));
  bindSeg('jobs-filter-seg', (value) => {
    jobs.filter = value;
    jobs.shown = JOBS_STEP;
    $('jobs-table').scrollTop = 0;
    renderJobs();
  });
  $('jobs-refresh').addEventListener('click', refreshJobs);
  $('jobs-more').addEventListener('click', moreJobs);
  document.addEventListener('visibilitychange', resumeJobs);
  setInterval(() => {                                  // the "ago" times move on by themselves, without waiting for the next request to Atlas
    if (!$('jobs').hidden && jobs.open && !document.hidden && jobs.rows.size) renderJobs();
  }, 5000);

  $('key-button').addEventListener('click', openKeyModal);
  $('key-input').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();                                // Enter saves; it does not close the dialog
    $('key-save').click();
  });
  $('key-save').addEventListener('click', () => keyAction(async () => {
    const saved = await postJSON('/api/key', { key: $('key-input').value });
    $('key-input').value = '';
    return saved;
  }, 'Saved.'));
  $('key-test').addEventListener('click', () => {
    keyMessage = ['info', 'Connecting…'];
    renderKey();
    keyAction(() => postJSON('/api/key/test'), 'Connected. The key is valid.');
  });
  $('key-clear').addEventListener('click', () => keyAction(
    async () => (await request('/api/key', { method: 'DELETE' })).json(), null));
}

// Set the step 3 controls to the parameters of one processing run
function showProcessParams(mode, run, params, tiling) {
  setSeg('mode-seg', mode);
  if (tiling) setSeg('tiling-seg', tiling);
  $('run-input').value = run;
  if (mode === 'gaussian') {
    $('sigma').value = params.sigma;
  } else if (mode === 'nations') {
    $('nations-k').value = params.k;
    $('nations-turns').value = params.turns;
    $('nations-spread').value = params.reach;
    $('nations-grooves').checked = !!params.grooves;
    setSeg('source-seg', params.source === 'qrng' ? 'qrng' : 'local');
    if (params.device) setSeg('device-seg', params.device);
    for (const id of ['nations-k', 'nations-turns', 'nations-spread']) $(id).paint();
  } else {
    $('strength').value = params.strength;
    $('reach').value = params.reach;
    $('style-select').value = params.style;
    $('shots-input').value = params.shots || '';
    for (const a of [0, 1, 2]) $(`axis-${a}`).checked = !params.axes || params.axes.includes(a);
  }
  for (const id of ['sigma', 'strength', 'reach']) $(id).paint();
}

// After a reload, reconnect the model and results the server still holds
async function restore(saved) {
  state.model = saved.model;
  $('up-select').value = saved.model.up;
  viewer.setMesh('model', (await getBinary('/api/model/mesh')).buffer);
  if (!saved.grid) {
    state.view = 'voxels';
    invalidate(STAGE.voxel);
    return;
  }
  setSeg('n-seg', saved.grid.n);
  $('pad-input').value = saved.grid.pad;
  $('fill-select').value = saved.grid.fill;
  $('values-select').value = saved.grid.values;
  state.grid = saved.grid;
  state.gridData = (await getGrid('/api/grid/input')).data;
  viewer.setGrid(saved.grid.n);
  viewer.setTransform('model', saved.grid.transform);
  viewer.setVoxels('voxels', state.gridData, saved.grid.n, 0.5, false);
  viewer.focus('voxels');
  syncSliceRange();

  const p = saved.processed;
  if (p) {
    showProcessParams(p.mode, p.run, p.params, p.tiles && p.tiles.mode);
    state.adopt = true;
    state.view = 'result';
  } else {
    state.view = 'voxels';
  }
  invalidate(STAGE.process);
}

async function init() {
  viewer = new Viewer($('viewport'));
  bind();
  render();
  refreshModels();
  try {
    const saved = await getJSON('/api/state');
    state.key = saved.key;
    try { jobs.pref = localStorage.getItem('quantum-sculpting-jobs'); } catch (e) { /* use the default */ }
    // with a key the job list is open by default; at phone width it would push the controls far down, so it starts collapsed
    setJobsOpen(jobs.pref ? jobs.pref === 'open' : saved.key.set && matchMedia('(min-width: 761px)').matches, false);
    if (saved.model && !loading && !state.model) {
      loading = true;                                  // nothing else may cut in while reconnecting
      try {
        await restore(saved);
      } finally {
        loading = false;
      }
    }
    if (saved.job) {                                   // a submission is still running on Atlas: reconnect and watch it
      showProcessParams(saved.job.kind === 'qrng' ? 'nations' : 'atlas', saved.job.run, saved.job.params,
        saved.job.tiling);
      watchAtlas(saved.job);
    }
  } catch (e) {
    toast(e.message);
  }
  render();
}

init();
