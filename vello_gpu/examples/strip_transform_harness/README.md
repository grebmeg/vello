# Strip transform harness

A browser page for experimenting with transform-independent sparse strips.

Today, Vello GPU regenerates and uploads the strips of a path again whenever its transform
changes. Here, every path is baked and uploaded once, and panning and zooming only change
uniforms. The page draws each frame both ways and compares the results:

- **Cached**: the baked artifacts, transformed in the shader.
- **Reference**: strips regenerated on the CPU for the current transform, as Vello GPU makes them.

## Running

The build needs the `wasm32-unknown-unknown` target and the `wasm-bindgen` CLI version from
`Cargo.lock`:

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.115 --locked --force
```

Then build and serve:

```sh
vello_gpu/examples/strip_transform_harness/build.sh --serve
# open http://localhost:8000/
```

Options: `--profile dev|release|wasm-size`, `--no-simd`, `--port <port>`; set `WASM_BINDGEN` to
use a CLI that is not on `PATH`. The page needs WebGL2.

## Using the page

- **Shapes**: click a shape to add it at the center of the canvas, or drag it onto the canvas.
- **Canvas**: scroll to pan, pinch or Ctrl+scroll to zoom. Drag a shape to move it, and drag the
  background to pan. Arrow keys move the selection (or the view) by 1 px, with Shift by ¼ px.
  The `x`, `y` and `scale` fields set the view exactly.
- **Coverage**: how the shader turns baked data into the coverage of a screen pixel.
  See [Coverage strategies](#coverage-strategies).
- **Bake**: artifacts are baked at a _bake scale_. _Once_ keeps them until **Bake now**,
  _Power-of-two levels_ bakes again whenever the view scale leaves the current octave, and
  _At view scale when idle_ bakes again shortly after zooming stops.
- **Reference**: what the cached frame is compared against.
  - _Path at view transform_: the path is flattened and rasterized at the view transform.
  - _Path, 8× finer flattening_: the same with an eighth of the flattening tolerance, which is
    closer to the true shape than either renderer.
  - _Baked lines at view transform_: the lines of the artifacts are transformed and rasterized.
    Both renderers then draw the same geometry, so what remains is the error of the coverage
    strategy.
- **Cached / Reference / Split / Diff / Blink**: what the canvas shows. In split view, drag the
  divider. **Gain** multiplies the difference image.
- **Quads** tints band quads (sampled per pixel) and fill quads (solid), and pauses the metrics.
- The status bar shows the largest and mean channel difference between the two frames out of
  255, what each renderer uploaded for the frame and in total, and the CPU time of regenerating
  strips. The loupe in the corner magnifies both frames and their difference around the pointer.
- **Run sweep** renders the scene under integer pans, fractional pans, moved objects and zooms
  with every strategy, and tabulates the errors against each reference.

`window.harness` drives the page from the console or from scripts, for example
`harness.add('star', 300, 200)`, `harness.setView(0.5, 0, 2)`, `harness.frame()` and
`harness.sweep()`.

## How it works

`src/artifact.rs` bakes a path at the bake scale into its own pixel grid. An artifact is the
path's sparse strips, plus what a shader needs to read them at positions other than its own
fragment:

- A row table and strip records, to find the strip or the gap at any position by binary search.
- Per tile, the line segments that cross it and the winding number at its top-left corner.
- Quads that cover every affected pixel exactly once: _band_ quads cover all tiles within one
  tile of an edge, and _fill_ quads cover the rest of the interior.

All artifacts live in one `RGBA32UI` texture. For band quads, the fragment shader
(`web/shaders/cached.frag.glsl`) maps the pixel's footprint back into the artifact's grid and
computes its coverage; `src/model.rs` is the same code on the CPU, for the tests.

### Coverage strategies

| Strategy | Reads                 | Whole-pixel pan | Fractional pan        | Zoom                     |
| -------- | --------------------- | --------------- | --------------------- | ------------------------ |
| Nearest  | baked coverage        | exact           | snaps to whole pixels | aliased                  |
| Bilinear | baked coverage        | exact           | blurs edges           | blurred, aliased below ½× |
| Area     | baked coverage        | exact           | blurs edges           | blurred                  |
| Analytic | segments and windings | exact           | exact                 | exact                    |

_Exact_ means equal to rasterizing the same lines at the new transform, up to one level of
rounding per layer. The analytic strategy computes the area coverage of the pixel's footprint
from the baked line segments, so it does not depend on the grid the artifact was baked in.

What zooming cannot fix in the shader is flattening: curves are flattened to lines at the bake
scale, with a tolerance of 0.25 px there. Zoomed in by `z`, that becomes `0.25 * z` screen
pixels, so artifacts have to be baked again once in a while. With power-of-two levels, the
artifacts are always at or above the view's resolution; in the sweep, the result is then as
close to the finely flattened path as regenerated strips are.

### Limits

- Below ⅛× of the bake scale, a pixel's footprint reaches past the one tile margin of the band
  quads, and edges alias. The status bar warns about this.
- Positions are computed in `f32`. Artifacts can be up to 16384 px in size, and sub-pixel
  precision degrades for artifacts that large when they are zoomed in far.
- An artifact with segments is several times larger than its strips. The object list shows both
  sizes.
- Only translation and uniform scale are implemented.
- GPU time is not measured.

## Tests

```sh
cargo test -p strip_transform_harness
```

checks, on the CPU, that artifacts reproduce the strips of `vello_common`, that the quads
partition the affected area, and that the analytic strategy matches strips regenerated under a
set of pans and zooms.

```sh
node vello_gpu/examples/strip_transform_harness/tools/sweep.mjs
```

runs the page's sweep in headless Chrome against a served build, prints the tables, and fails if
a result that should be exact is not.
