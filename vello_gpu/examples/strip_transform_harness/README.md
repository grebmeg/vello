# Strip transform harness

A browser page for experimenting with geometry that is uploaded once and transformed in the
shader.

Today, Vello GPU regenerates and uploads the strips of a path again whenever its transform
changes. Here, every path is baked and uploaded once, when it is added. Panning and zooming only
change uniforms; the fragment shader rasterizes the uploaded geometry for the current view. The
page draws each frame both ways and compares the results:

- **Cached**: the baked artifacts, rasterized in the shader.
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
- **Coverage**: how the shader turns the uploaded data into the coverage of a screen pixel.
  See [Coverage strategies](#coverage-strategies).
- **Tolerance**: how closely the curves strategy flattens curves, in screen pixels. This is a
  uniform too.
- **Reference**: what the cached frame is compared against.
  - _Same curves_: the curves of the artifacts are flattened like the shader flattens them,
    transformed and rasterized. Both renderers then draw the same geometry, so what remains is
    the error of computing coverage in the shader.
  - _Path_: the path is flattened and rasterized at the view transform. The two renderers then
    flatten differently, each within its tolerance, so they differ along curved edges.
  - _Path, 8× finer_: the same with an eighth of the flattening tolerance, which is
    closer to the true shape than either renderer.
- **Cached / Reference / Split / Diff / Blink**: what the canvas shows. In split view, drag the
  divider. **Gain** multiplies the difference image.
- **Quads** tints band quads (computed per pixel) and fill quads (solid), and pauses the metrics.
- The status bar shows the largest and mean channel difference between the two frames out of
  255, what each renderer uploaded for the frame and in total, and the CPU time of regenerating
  strips. The loupe in the corner magnifies both frames and their difference around the pointer.
- **Run self-test** renders the scene under integer pans, fractional pans, moved objects and zooms
  from 1/50 to 40×, and tabulates the errors against each reference.

`window.harness` drives the page from the console or from scripts, for example
`harness.add('star', 300, 200)`, `harness.setView(0.5, 0, 2)`, `harness.frame()` and
`harness.sweep()`.

## How it works

`src/artifact.rs` bakes a path into its own pixel grid, _reference space_. An artifact has two
independent parts, so that the page can compare them. All artifacts live in one `RGBA32UI`
texture.

### Curves

Sparse strips store coverage, and coverage is only right for the pixel grid it was computed for.
What stays right under any pan and zoom is the outline itself, so the artifact stores that
(`src/curves.rs`):

- The outline as cubic curves. Lines and quadratic curves are stored as cubic curves, so a
  filled path is stored exactly. Strokes are expanded to outlines first.
- A tile index. Each tile lists the curves near it and stores one winding number that accounts
  for all other curves. There is one tile grid per power of two of the zoom, each with tiles
  twice as large, so that a pixel never has to look further than its own tile.
- Quads that cover every affected pixel exactly once: _band_ quads over the tiles that have
  curves, and _fill_ quads over the interior in between.

For a band quad, the fragment shader (`web/shaders/cached.frag.glsl`) reads the tile under the
pixel, flattens each of the tile's curves into a few lines, with a tolerance in _screen_ pixels,
and adds up the exact area that they cover of the pixel. Zooming in therefore shows the curves,
not the resolution at which they were baked. The view picks the grid whose tiles are
at least four screen pixels large. `src/model.rs` is the same code on the CPU, for the tests.

### Strips and alphas

The artifact also holds the path's sparse strips and their coverage as Vello GPU has them today,
with a row table through which a shader finds the strip or the gap at any position by binary
search. The alpha strategies sample this coverage.

### Coverage strategies

| Strategy         | Reads          | Whole-pixel pan | Fractional pan        | Zoom            |
| ---------------- | -------------- | --------------- | --------------------- | --------------- |
| Curves           | curves, index  | exact           | exact                 | exact           |
| Alphas, nearest  | baked coverage | exact           | snaps to whole pixels | blocky, aliased |
| Alphas, bilinear | baked coverage | exact           | blurs edges           | blurry, aliased |

_Exact_ means equal to rasterizing the same geometry at the new transform, up to one level of
rounding per layer. The alpha strategies are only exact while screen pixels coincide with the
pixels the coverage was baked for; they are here to show what resampling coverage looks like.

### Limits

- Stroke outlines are computed at bake time, to within 1/1024 reference pixels. That reaches a
  quarter of a screen pixel at 256× zoom. The page zooms up to 64×.
- Positions are computed in `f32`. Artifacts can be up to 16384 px in size, and sub-pixel
  precision degrades for artifacts that large when they are zoomed in far.
- Curves and their index take several times the memory of the strips. The object list shows
  both sizes. Most of it is the index, which has not been tuned.
- A fragment loops over the curves of its tile. GPU time is not measured.
- Only translation and uniform scale are implemented.
- Removing an object compacts the data, which uploads the objects after it again.

## Tests

```sh
cargo test -p strip_transform_harness
```

checks, on the CPU, that the shader's coverage of the curves matches strips made from the same
curves at every level of the index and when zoomed far in, that the curves stay within the
tolerance of the path, that the strip part reproduces the strips of `vello_common`, and that the
quads partition the affected area.

```sh
node vello_gpu/examples/strip_transform_harness/tools/sweep.mjs
```

runs the page's self-test in headless Chrome against a served build, prints the tables, and
fails if a result that should be exact is not.
