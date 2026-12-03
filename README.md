# QPE: Quantum Procedural Engine

**Design with uncertainty.** QPE is an open tool for procedural 3D design in which every step is
decided by a quantum measurement. Start from a primitive (a column, a wall, a vase), choose an
engine, and let the form grow from the answers. No two runs repeat.

**[Open the app →](https://wedgeglobal.github.io/QPE/)** It runs entirely in your browser. Nothing
to install.

![The QPE interface: a column after ninety turns of Evolve, with the five steps on the left and its properties on the right](docs/images/interface.jpg)

## What it does

Procedural design builds form from rules instead of drawing it by hand. In QPE the rules are
yours and the decisions inside them are measured: the designer sets the primitive, the engine and
the stopping point, a quantum process makes the calls in between, and the designer curates what
comes out. Each result is one outcome drawn from a very large field of possible forms, and its
history is kept with it.

![A column as a model, as voxels, after Evolve, and as a printable mesh](docs/images/steps.jpg)

## The five steps

| Step | What happens |
| --- | --- |
| **1 Model** | Pick a built-in shape or open your own file: `.fbx` `.glb` `.gltf` `.obj` `.stl` `.ply` `.off`, or a `.zip` asset pack with its texture maps. Sizes are read in millimetres. |
| **2 Voxelise** | The model becomes a grid of 16³ to 256³ cells. |
| **3 Transform** | An engine reshapes the grid: Blur, Evolve or Subdivide (see below). |
| **4 Mesh** | A watertight, printable surface is cut from the result, with a print check. |
| **5 Export** | The mesh is saved together with a record of every setting that produced it. |

Steps run one after another in the panel on the left. The viewport shows any stage (Model, Voxels,
Result, Mesh) in four shading modes (Wireframe, Solid, Material, Rendered), and the Properties
panel on the right keeps the model's size, faces and grid in view.

![The same workflow recorded: load a column, voxelise, evolve, build the mesh](docs/images/demo.gif)

## Engines

Each transform is an engine: a procedure whose decisions come from measurement.

| Engine | What it does | Quantum source |
| --- | --- | --- |
| **Quantum Blur** | A quantum circuit spreads every cell into its neighbours. The form softens, fuses and erodes. | `blur-core-v1` on Atlas, or a local emulation that updates as you drag |
| **Quantum Territory** (Evolve) | The form splits into nations, one qubit each. Turn by turn they grow, fortify, attack and split. | `comet-qrng-v1` on Atlas (random numbers measured on IBM quantum processors), or a seeded local generator |
| **Quantum Subdivision** (Beta) | Faces split generation by generation, after Michael Hansmeyer's parametric subdivision. A measurement sets how each region folds and extrudes. | Same random numbers as Evolve |
| **Quantum Material** (Beta) | The colour of a model's texture maps travels with the form through voxels, transforms and the mesh. | Follows the transform |
| **Quantum Render** | Shading driven by entanglement. | `entanglement-shader-v1`. Planned as an engine of its own |

Evolve is limited by how much it has to compute (6 million cells), not by grid size, so a small
model can evolve in a 256³ grid.

![A wall after Evolve, coloured by nation](docs/images/wall.jpg)

## Run on Atlas

Every engine works on your computer without an account. To run on quantum hardware, QPE uses
Atlas, Moth's platform for quantum jobs. [Get a key from Moth](https://platform.mothquantum.com/signin)
and paste it into the app. The key stays in your browser tab. Atlas jobs always wait for their
button, and results are cached so the same job is never submitted twice.

## Run it locally

You need Python 3.10 or newer, Node and [pnpm](https://pnpm.io).

```bash
git clone https://github.com/wedgeglobal/QPE.git
cd QPE
./dev.sh
```

The first run creates `.venv`, installs the dependencies and opens the interface with the service
behind it on <http://localhost:5109>. On Windows, double-click `run.bat`.

To check a change:

```bash
cd web && npx tsc -b && npx vite build
```

```bash
.venv/bin/python -m unittest discover -s tests
```

The tests use a fake Atlas server. They never call the real one.

## How it is built

```
app/     the service: voxels, engines, Atlas client, meshes, materials (Python, Flask)
web/     the interface (React, three.js, IBM Carbon Design System)
relay/   a small relay that lets the website reach Atlas
docs/    guide, research notes, design
tests/   unit tests for the service
```

The website is the same app with no server behind it: `web/` runs `app/*.py` unchanged in the
browser with [Pyodide](https://pyodide.org). Every merge to `main` republishes it.

## Documentation

- [Guide](docs/guide.md): every step, the engines, Atlas, tiling large grids and level sets.
- [Interface notes](web/README.md): how `web/` is organised.
- [Contributing](CONTRIBUTING.md): branches, pull requests and checks.
- The **Research** tab in the app: the essay *Quantum Authorship* and a chapter for each engine.

## Status

QPE is under active development. Blur and Evolve are stable. Subdivision and Material are in
beta. Reading `.usdz` files needs `usd-core` installed and is not available on the website.
Planned next: Quantum Render as an engine, and a way for AI agents to drive the workflow directly.

## Credits

Made by [Wedge](https://wedge.global): Peiyan Zou and Ray Zhang. Quantum computing by Moth. Quantum Subdivision follows Michael Hansmeyer's work on
subdivision (2010).

![A form carved by quantum measurement, standing among the racks of a quantum computer](docs/images/hero.jpg)

No license yet. All rights reserved.
