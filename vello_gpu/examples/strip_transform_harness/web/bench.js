// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

// The benchmark: what a frame costs when the uploaded curves are rasterized in the shader, and
// what it costs when strips are regenerated and uploaded for the frame, as Vello GPU does today.

/** Zoom factors relative to the scale at which the scenes are baked. */
export const BENCH_ZOOMS = [0.25, 0.5, 0.7, 1, 1.4, 2, 4, 16];

const SAMPLES = 5;
// How long one sample should take, in milliseconds. Cheap passes are repeated to get there.
const SAMPLE_BUDGET = 30;
const MAX_REPEATS = 50;
// Curve flattening tolerance of both renderers, in pixels.
const TOLERANCE = 0.25;

/**
 * The scenes. `build` adds objects that fill a viewport of `width` by `height` device pixels
 * when the view scale equals the bake scale, which it returns. Views zoom about the point
 * `anchor` of the viewport, given as fractions of its size.
 */
const SCENES = [
    {
        name: 'Tiger',
        hint: '182 overlapping paths, scaled to fill the canvas',
        anchor: [0.5, 0.5],
        build: (context) => fitGrid(context, ['tiger'], 1),
    },
    {
        name: 'Text',
        hint: 'the canvas filled with 14 px text',
        anchor: [0.5, 0.5],
        build: (context) => tile(context, 'text_small', 18, 8),
    },
    {
        name: 'Shapes',
        hint: 'twelve single-path shapes on a grid',
        // The middle of the gear.
        anchor: [0.875, 0.167],
        build: (context) =>
            fitGrid(
                context,
                // The order puts shapes of similar proportions in the same row.
                ['star', 'pentagram', 'circle', 'gear', 'heart', 'ring', 'spiral', 'hatch', 'rrect', 'stroke_curve', 'hairlines', 'text_large'],
                4,
            ),
    },
];

function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = sorted.length >> 1;
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function shapeSize({ palette }, id) {
    const [x0, y0, x1, y1] = palette.find((shape) => shape.id === id).bbox;
    return [x1 - x0, y1 - y0];
}

/** Adds `shapes` on a grid with `columns` columns, at the largest scale at which all fit their cell. */
function fitGrid(context, shapes, columns) {
    const { harness, width, height } = context;
    const rows = Math.ceil(shapes.length / columns);
    const cell = [width / columns, height / rows];
    const bake = Math.min(
        ...shapes.map((id) => {
            const size = shapeSize(context, id);
            return 0.9 * Math.min(cell[0] / size[0], cell[1] / size[1]);
        }),
    );
    shapes.forEach((id, index) => {
        const x = ((index % columns) + 0.5) * cell[0];
        const y = (Math.floor(index / columns) + 0.5) * cell[1];
        harness.add_object(id, x / bake, y / bake, bake);
    });
    return bake;
}

/** Fills the viewport with copies of the shape `id`, `gapX` and `gapY` device pixels apart. */
function tile(context, id, gapX, gapY) {
    const { harness, width, height, bakeScale } = context;
    const size = shapeSize(context, id).map((extent) => extent * bakeScale);
    const columns = Math.max(1, Math.floor(width / (size[0] + gapX)));
    const rows = Math.max(1, Math.floor(height / (size[1] + gapY)));
    for (let row = 0; row < rows; row++) {
        for (let column = 0; column < columns; column++) {
            const x = ((column + 0.5) * width) / columns;
            const y = ((row + 0.5) * height) / rows;
            harness.add_object(id, x / bakeScale, y / bakeScale, bakeScale);
        }
    }
    return bakeScale;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 2));

/** Waits for the GPU times of `samples`, as returned by `Renderer.time`. */
async function gpuTimes(renderer, samples) {
    let times = null;
    Promise.all(samples.map((sample) => sample.gpu)).then((values) => {
        times = values;
    });
    while (times === null) {
        // Query results only arrive between tasks.
        await tick();
        renderer.timer.poll();
    }
    return times.filter((milliseconds) => milliseconds !== null);
}

/**
 * Times `draw`, which renders into `frame`. Returns medians in milliseconds per run: `wall`
 * until the GPU is done, `submit` for issuing the draw calls, and `gpu` as the GPU reports it,
 * or `null` where it does not.
 */
async function timePass(renderer, frame, draw) {
    // The first run pays for whatever the driver does lazily.
    draw();
    const probe = renderer.time(frame, draw);
    await gpuTimes(renderer, [probe]);
    const repeats = Math.min(Math.max(Math.round(SAMPLE_BUDGET / Math.max(probe.wall, 0.01)), 1), MAX_REPEATS);
    const samples = [];
    for (let i = 0; i < SAMPLES; i++) {
        samples.push(renderer.time(frame, draw, repeats));
    }
    const gpu = await gpuTimes(renderer, samples);
    return {
        wall: median(samples.map((sample) => sample.wall)),
        submit: median(samples.map((sample) => sample.submit)),
        gpu: gpu.length > 0 ? median(gpu) : null,
        repeats,
    };
}

/**
 * Runs the benchmark. This replaces the objects of `harness`; the caller restores them.
 *
 * `bakeScale` is the scale for scenes that are not scaled to fit, in reference pixels per world
 * unit. Returns, per scene, what was uploaded once and one row per zoom factor with the cost of
 * a frame for each renderer.
 */
export async function runBenchmark({ harness, renderer, palette, bakeScale, onProgress = () => {} }) {
    const { width, height } = renderer;
    const gl = renderer.gl;
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    const results = {
        width,
        height,
        tolerance: TOLERANCE,
        gpu: debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
        timerQueries: renderer.timer.available,
        // `[finest_tile, ratio, tile_pixels]` of the curve index. See `IndexOptions`.
        index: [...harness.index_options()],
        scenes: [],
    };
    const total = SCENES.length * BENCH_ZOOMS.length;
    let done = 0;
    for (const scene of SCENES) {
        harness.clear();
        const bake = scene.build({ harness, palette, width, height, bakeScale });
        const uploaded = renderer.syncScene(harness);
        const objects = JSON.parse(harness.objects_json());
        const sum = (field) => objects.reduce((total, object) => total + object[field], 0);
        const entry = {
            name: scene.name,
            hint: scene.hint,
            bakeScale: bake,
            objects: objects.length,
            paths: sum('paths'),
            curves: sum('curves'),
            uploadedBytes: uploaded,
            memory: JSON.parse(harness.memory_json()),
            views: [],
        };
        for (const zoom of BENCH_ZOOMS) {
            // Off the pixel grid, like most views are.
            const view = {
                scale: bake * zoom,
                x: scene.anchor[0] * width * (1 - zoom) + 0.37,
                y: scene.anchor[1] * height * (1 - zoom) + 0.21,
            };
            const row = { zoom };
            for (const strategy of ['curves', 'nearest']) {
                let drawn;
                const draw = () => {
                    drawn = renderer.renderCached(view, strategy, TOLERANCE, false);
                };
                row[strategy] = {
                    ...(await timePass(renderer, renderer.cached, draw)),
                    ...renderer.renderCost(view, strategy, TOLERANCE),
                    quads: drawn.quads,
                };
            }

            const cpu = [];
            let reference;
            for (let i = 0; i < SAMPLES; i++) {
                reference = renderer.renderReference(harness, view, 'path', TOLERANCE);
                cpu.push(reference.milliseconds);
            }
            const { instances, alphas, milliseconds: _, ...counts } = reference;
            row.strips = {
                cpu: median(cpu),
                ...(await timePass(renderer, renderer.reference, () => renderer.drawStrips(instances, alphas))),
                ...counts,
            };
            entry.views.push(row);
            done += 1;
            onProgress(done / total);
            await tick();
        }
        results.scenes.push(entry);
    }
    harness.clear();
    return results;
}

/** The GPU time of a pass in milliseconds: as the GPU reports it, or else by the clock. */
export function gpuTime(pass) {
    return pass.gpu ?? pass.wall;
}

const format = (milliseconds) => (milliseconds >= 100 ? milliseconds.toFixed(0) : milliseconds >= 10 ? milliseconds.toFixed(1) : milliseconds.toFixed(2));
const kilobytes = (bytes) => `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
const megabytes = (bytes) => `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
const perFragment = (pass, field) => (pass.fragments ? pass[field] / pass.fragments : 0).toFixed(1);

/**
 * The results as rows of cells for a table, per scene: the names of the columns, and the rows
 * as strings. `tools/bench.mjs` prints the same table.
 */
export function benchTables(results) {
    const columns = [
        'Zoom',
        'Strips: CPU ms',
        'upload',
        'GPU ms',
        'total ms',
        'Curves: GPU ms',
        'submit ms',
        'quads',
        'Mpx shaded',
        'Mpx in tiles',
        'curves/px',
        'pieces/px',
        'texels/px',
        'Alphas: GPU ms',
        'texels/px',
    ];
    return results.scenes.map((scene) => {
        const { memory } = scene;
        return {
            title:
                `${scene.name}: ${scene.hint}. ${scene.paths} paths, ${scene.curves} curves. Uploaded once: ` +
                `${megabytes(memory.curves + memory.index)} for the curves strategy ` +
                `(${kilobytes(memory.curves)} of curves, ${kilobytes(memory.index)} of index), ` +
                `${megabytes(memory.strips)} of strips and coverage for the alpha strategies.`,
            columns,
            rows: scene.views.map(({ zoom, strips, curves, nearest }) => [
                `${zoom}×`,
                format(strips.cpu),
                kilobytes(strips.bytes),
                format(gpuTime(strips)),
                format(strips.cpu + gpuTime(strips)),
                format(gpuTime(curves)),
                format(curves.submit),
                String(curves.quads),
                (curves.fragments / 1e6).toFixed(2),
                (curves.band / 1e6).toFixed(2),
                perFragment(curves, 'curves'),
                perFragment(curves, 'pieces'),
                perFragment(curves, 'fetches'),
                format(gpuTime(nearest)),
                perFragment(nearest, 'fetches'),
            ]),
        };
    });
}

/** One sentence on what was measured, and how. */
export function benchSummary(results) {
    const method = results.timerQueries
        ? 'GPU times are timer queries'
        : 'This browser has no timer queries, so GPU times are measured by the clock until a readback returns';
    return (
        `${results.gpu}, ${results.width}×${results.height} px, flattening tolerance ${results.tolerance} px. ${method}; ` +
        'they are medians, like the CPU times. Strips are regenerated and uploaded for every frame; their GPU time ' +
        'includes the upload. The curves and the alphas are uploaded once. "Mpx in tiles" are the shaded pixels in ' +
        'tiles with curves; the columns after it are averages over all shaded pixels.'
    );
}
