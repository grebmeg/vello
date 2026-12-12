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
- **Cost** shows how many texels the cached renderer fetches for each pixel, summed over
  overlapping paths. The status bar then also has the totals of the frame: fragments shaded,
  and per fragment the curves visited, the line pieces integrated and the texels fetched.
- **Quads** tints the quads of tiles with curves (computed per pixel) and fill quads (solid), and
  pauses the metrics.
- The status bar shows the largest and mean channel difference between the two frames out of
  255, the GPU time of each renderer, what each renderer uploaded for the frame and in total,
  and the CPU time of regenerating strips. The loupe in the corner magnifies both frames and
  their difference around the pointer.
- **Curve index** sets the tile grids of the index. See [Tuning the index](#tuning-the-index).
- **Run self-test** renders the scene under integer pans, fractional pans, moved objects and zooms
  from 1/50 to 40×, and tabulates the errors against each reference.
- **Run benchmark** measures what a frame costs. See [Benchmark](#benchmark).

`window.harness` drives the page from the console or from scripts, for example
`harness.add('star', 300, 200)`, `harness.setView(0.5, 0, 2)`, `harness.frame()`,
`harness.setIndex(4, 2, 4)`, `harness.sweep()` and `harness.bench()`.

## How it works

`src/artifact.rs` bakes a path into its own pixel grid, _reference space_. An artifact has two
independent parts, so that the page can compare them. All artifacts live in one `RGBA32UI`
texture.

### Curves

Sparse strips store coverage, and coverage is only right for the pixel grid it was computed for.
What stays right under any pan and zoom is the outline itself, so the artifact stores that
(`src/curves.rs`):

- The outline as cubic curves, one texel each: the end point, and how far the two control
  points are from the chord. A curve starts where the one before it ends. Lines and quadratic
  curves are stored as cubic curves, and curves that bend by more than 1.5 reference pixels are
  split, so a filled path is stored to within 1/16384 of a reference pixel. Strokes are expanded
  to outlines first.
- A tile index. Each tile has the curves near it, as runs of consecutive curves, and one winding
  number that accounts for all other curves. There is one tile grid per power of two of the
  zoom, each with tiles twice as large, so that a pixel never has to look further than its own
  tile.
- Quads that cover every affected pixel exactly once: one quad per tile that has curves, and
  _fill_ quads over the interior in between. A quad carries its tile's winding number and where
  the tile's runs are, or the run itself if there is only one, which is the common case.

The fragment shader (`web/shaders/cached.frag.glsl`) starts from the winding number of its
quad. It skips the curves of the tile that are above, below or left of the pixel, flattens the
others into a few lines, with a tolerance in _screen_ pixels, and adds up the exact area that
they cover of the pixel. Zooming in therefore shows the curves, not the resolution at which
they were baked. The view picks the grid whose tiles are at least four screen pixels large.
`src/model.rs` is the same code on the CPU, for the tests.

### Tuning the index

Three numbers describe the tile grids (`IndexOptions` in `src/curves.rs`): the tile size of the
finest grid in reference pixels, the step between grids, and the smallest size in screen pixels
at which tiles are drawn. The defaults are 4 px, 2× and 4 px, so tiles are 4 to 8 pixels large
on screen until the view zooms in past the scale of the bake.

The work of a frame grows faster than the tile size on screen: larger tiles have more curves
each, and more pixels are in a tile with curves. Memory and the number of quads grow as tiles
get smaller, about twofold per halving. In the benchmark's scenes, with the texels fetched per
frame as the measure of work:

| Finest tile, step, on screen | Memory          | Work                                           |
| ---------------------------- | --------------- | ---------------------------------------------- |
| 4 px, 2×, 4 px (default)     | 1×              | 1×                                             |
| 2 px, 2×, 4 px               | 1.6× to 2.2×    | the same; about 0.4× when zoomed in 2× or more |
| 1 px, 2×, 4 px               | 2.9× to 4.8×    | the same; about 0.2× when zoomed in 4× or more |
| 4 px, 4×, 4 px               | 0.7× to 0.9×    | up to 4× between the zoom factors of two grids |
| 8 px, 2×, 8 px               | 0.5× to 0.7×    | 2× to 3×                                       |

The default of four pixels on screen is the height of Vello's strips. Smaller tiles fetch less,
but GPUs shade pixels in blocks of two by two, so that quads this small cost more than their
pixels. How much is for a GPU to tell; see [Benchmark](#benchmark).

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

### Benchmark

**Run benchmark** times a frame of three scenes at eight zoom factors, at the size of the canvas:

- _Strips_: generating the strips on the CPU, and uploading and drawing them. This is what
  Vello GPU does today for every frame in which the transform changes.
- _Curves_: drawing the uploaded curves. Nothing is uploaded.
- _Alphas_: drawing the uploaded strips with the nearest strategy, for comparison.

GPU times come from `EXT_disjoint_timer_query_webgl2` where the browser has it, and otherwise
from the clock until a readback returns. The table also has what does not depend on the device:
the bytes uploaded per frame, the quads drawn, the pixels shaded, and per shaded pixel the
curves visited, the line pieces integrated and the texels fetched. **Copy as JSON** copies all
of it.

```sh
node vello_gpu/examples/strip_transform_harness/tools/bench.mjs [--gpu] [--index 4,2,4] [--json FILE]
```

runs the same benchmark in headless Chrome against a served build. Without `--gpu`, Chrome
renders with SwiftShader, on the CPU. Its times do not say what a GPU takes: it shades a
fragment on the same CPU that generates the strips, skipping curves with a branch saves it
little, and it takes longer to set up a small quad than to shade the quad's pixels. Use the
counts to compare index settings, and the page on the device of interest for times.

### Limits

- Stroke outlines are computed at bake time, to within 1/1024 reference pixels. That reaches a
  quarter of a screen pixel at 256× zoom. The page zooms up to 64×.
- Positions are computed in `f32`. Artifacts can be up to 16384 px in size, and sub-pixel
  precision degrades for artifacts that large when they are zoomed in far.
- Curves and their index take about twice the memory of the strips for the tiger and for large
  shapes, and six times for 14 px text. The object list shows both sizes. Most of it is the
  index: 16 bytes per tile and level.
- A fragment loops over the curves of its tile, which are few as long as tiles are a few pixels
  large and the path's features are not much smaller than a pixel.
- Each level of the index is a separate set of quads. Artifacts outside the viewport are
  skipped, but a view that zooms in far on an artifact draws all quads of its finest level,
  including those outside the viewport.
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
