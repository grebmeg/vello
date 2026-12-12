// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

import init, { Harness } from './pkg/strip_transform_harness.js';
import { benchSummary, benchTables, runBenchmark } from './bench.js';
import { COST_SCALE, Renderer, STRATEGIES } from './renderer.js';

const MIN_VIEW_SCALE = 1 / 64;
const MAX_VIEW_SCALE = 64;
const BLINK_INTERVAL = 600;
const LOUPE_PIXELS = 15;
const LOUPE_CELL = 10;
const LOUPE_GAP = 3;
// The GPU times in the status bar are medians over this many frames.
const TIMING_FRAMES = 9;

// Views of the self-test as `[dx, dy, zoom, moveX, moveY]`: zoom about the canvas center, pan by
// (`dx`, `dy`) device pixels, and move every object by a different multiple of (`moveX`, `moveY`)
// device pixels. The zoom is relative to the scale at which the objects were baked.
const SWEEP_GROUPS = [
    {
        name: 'Integer pan',
        views: [
            [0, 0, 1],
            [37, -21, 1],
            [-64, 5, 1],
            [3, 128, 1],
        ],
    },
    {
        name: 'Objects moved by whole pixels',
        views: [
            [0, 0, 1, 5, -3],
            [0, 0, 1, -17, 8],
        ],
    },
    {
        name: 'Fractional pan',
        views: [
            [0.5, 0.5, 1],
            [0.25, -0.75, 1],
            [-11.9, 6.4, 1],
            [17.33, -9.66, 1],
        ],
    },
    {
        name: 'Objects moved by fractions',
        views: [
            [0, 0, 1, 0.5, 0.25],
            [0, 0, 1, -2.375, 1.625],
        ],
    },
    {
        name: 'Zoom out, down to 1/4',
        views: [
            [0, 0, 0.8],
            [0.3, 0.6, 0.5],
            [-5.2, 3.9, 0.3],
        ],
    },
    {
        name: 'Zoom out, down to 1/50',
        views: [
            [1.7, -2.1, 0.15],
            [0.4, 0.9, 0.06],
            [-0.3, 0.2, 0.02],
        ],
    },
    {
        name: 'Zoom in, up to 4×',
        views: [
            [0, 0, 1.25],
            [0.4, 0.2, 2],
            [-7.7, 3.3, 3.7],
        ],
    },
    {
        name: 'Zoom in, up to 40×',
        views: [
            [2.6, -8.1, 8],
            [-3.4, 1.2, 19],
            [0.8, 0.3, 40],
        ],
    },
];
// What the self-test measures against a reference: a coverage strategy of the cached renderer,
// or `REGENERATED`, the reference renderer with the path as its source.
const REGENERATED = 'regenerated strips';
const CURVES = { name: 'curves, ¼ px', strategy: 'curves', tolerance: 0.25 };
const FINE_CURVES = { name: 'curves, 1⁄64 px', strategy: 'curves', tolerance: 1 / 64 };
const NEAREST = { name: 'alphas, nearest', strategy: 'nearest', tolerance: 0.25 };
const BILINEAR = { name: 'alphas, bilinear', strategy: 'bilinear', tolerance: 0.25 };
const SWEEP_PASSES = [
    {
        key: 'curves',
        title:
            'Against the same curves, flattened the same way and rasterized by Vello at the view transform. ' +
            'What remains is the error of computing coverage in the shader.',
        reference: 'curves',
        columns: [CURVES, FINE_CURVES],
    },
    {
        key: 'path',
        title:
            'Against the path, flattened and rasterized by Vello at the view transform, as Vello GPU does today. ' +
            'The alphas were made this way, at the scale and position of the first rows. The shader flattens ' +
            'curves differently, within the same tolerance, so the curves column differs along curved edges.',
        reference: 'path',
        columns: [CURVES, NEAREST, BILINEAR],
    },
    {
        key: 'fine',
        title:
            'Against the path with 8× finer flattening, which is closer to the true shape than either renderer. ' +
            'The last column is what Vello GPU draws today: strips regenerated for every view.',
        reference: 'fine',
        columns: [CURVES, FINE_CURVES, NEAREST, BILINEAR, { name: REGENERATED }],
    },
];
const SWEEP_SCENE = ['star', 'pentagram', 'circle', 'rect_frac', 'tiger', 'text_small', 'hairlines', 'stroke_curve', 'ring'];

const $ = (id) => document.getElementById(id);
const canvas = $('canvas');
const dpr = () => window.devicePixelRatio || 1;
const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

const state = {
    // Maps world coordinates to device pixels as `p * scale + (x, y)`.
    view: { x: 0, y: 0, scale: dpr() },
    strategy: 'curves',
    // How closely the curves strategy flattens curves, in device pixels.
    tolerance: 0.25,
    reference: 'curves',
    display: 'cached',
    gain: 8,
    // Position of the split divider as a fraction of the canvas width.
    split: 0.5,
    // Reference pixels per world unit of the artifacts. The baked coverage that the alpha
    // strategies sample is exact at this view scale.
    bakeScale: dpr(),
    showQuads: false,
    metrics: true,
    animate: 'off',
    selected: 0,
};

let harness;
let renderer;
let palette = [];
let objects = [];
let renderRequested = false;
let blinkTimer = 0;
let blinkReference = false;
let animation = null;
let lastFrames = null;
let cursor = null;
// Set while the self-test or the benchmark drives the renderer.
let busy = false;
// What both renderers uploaded since the page loaded.
const totals = { cachedBytes: 0, cachedUploads: 0, referenceBytes: 0, frames: 0 };
// The GPU times of the most recent frames, per renderer, in milliseconds.
const timings = { cached: [], strips: [] };

function showError(error) {
    console.error(error);
    const element = $('error');
    element.hidden = false;
    element.textContent = String(error?.message ?? error);
}

function formatBytes(bytes) {
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    if (bytes < 1024 * 1024) {
        return `${(bytes / 1024).toFixed(1)} KB`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatMilliseconds(milliseconds) {
    return milliseconds >= 10 ? milliseconds.toFixed(1) : milliseconds.toFixed(2);
}

function plural(count, noun) {
    return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function formatScale(scale) {
    return Number(scale.toPrecision(4)).toString();
}

// Scene

function refreshObjects() {
    objects = JSON.parse(harness.objects_json());
    if (!objects.some((object) => object.id === state.selected)) {
        state.selected = 0;
    }
    const list = $('objects');
    list.replaceChildren();
    // Topmost first, like layer lists.
    for (const object of [...objects].reverse()) {
        const item = document.createElement('li');
        item.classList.toggle('selected', object.id === state.selected);
        const name = document.createElement('span');
        name.textContent = object.name;
        const details = document.createElement('small');
        details.textContent =
            `${plural(object.curves, 'curve')} · ${plural(object.levels, 'level')} · ` +
            `${formatBytes(object.curveBytes + object.indexBytes + object.stripBytes)}`;
        details.title =
            `${plural(object.paths, 'path')}. ${formatBytes(object.curveBytes)} for ${object.curves} curves and ` +
            `${formatBytes(object.indexBytes)} for their index (${object.tiles} tiles with ${object.runs} runs of ` +
            `curves, ${object.levels} levels). ` +
            `${formatBytes(object.stripBytes)} for ${object.strips} strips with ${formatBytes(object.alphaBytes)} ` +
            `of coverage, from ${object.lines} lines at ${formatScale(object.bakeScale)}×. ${object.quads} quads.`;
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'small';
        remove.textContent = '×';
        remove.title = 'Remove';
        remove.addEventListener('click', (event) => {
            event.stopPropagation();
            removeObject(object.id);
        });
        item.append(name, remove, details);
        item.addEventListener('click', () => select(object.id));
        list.append(item);
    }
    const curveBytes = objects.reduce((sum, object) => sum + object.curveBytes + object.indexBytes, 0);
    const stripBytes = objects.reduce((sum, object) => sum + object.stripBytes, 0);
    $('totals').textContent = objects.length
        ? `On the GPU: ${formatBytes(curveBytes)} of curves and their index, and ${formatBytes(stripBytes)} of ` +
          'strips and coverage, which only the alpha strategies read.'
        : '';
    $('empty').hidden = objects.length > 0;
}

/** Adds a palette shape centered on a device pixel position. Returns its id. */
function addShape(shapeId, deviceX, deviceY) {
    const { view } = state;
    const id = harness.add_object(shapeId, (deviceX - view.x) / view.scale, (deviceY - view.y) / view.scale, state.bakeScale);
    if (id === 0) {
        throw new Error(`Unknown shape: ${shapeId}`);
    }
    state.selected = id;
    refreshObjects();
    requestRender();
    return id;
}

function removeObject(id) {
    harness.remove_object(id);
    refreshObjects();
    requestRender();
}

function clearObjects() {
    harness.clear();
    refreshObjects();
    requestRender();
}

const INDEX_INPUTS = ['index-finest', 'index-ratio', 'index-pixels'];

/** Sets the tile grids of the curve index and bakes all objects again. Returns whether the values are valid. */
function setIndexOptions(finestTile, ratio, tilePixels) {
    const valid = harness.set_index_options(finestTile, ratio, tilePixels);
    if (valid) {
        refreshObjects();
        requestRender();
    }
    // Shows what is in effect, which is the previous values if these were not valid.
    const values = harness.index_options();
    INDEX_INPUTS.forEach((id, i) => {
        const select = $(id);
        const value = String(values[i]);
        if (![...select.options].some((option) => option.value === value)) {
            select.add(new Option(`${value}${id === 'index-ratio' ? '×' : ' px'}`, value));
        }
        select.value = value;
    });
    return valid;
}

/** Replaces the scene by `saved`, a copy of `objects`. */
function restoreObjects(saved) {
    harness.clear();
    for (const { shape, x, y, bakeScale } of saved) {
        const id = harness.add_object(shape, 0, 0, bakeScale);
        const added = JSON.parse(harness.objects_json()).at(-1);
        harness.translate_object(id, x - added.x, y - added.y);
    }
    refreshObjects();
}

function select(id) {
    state.selected = id;
    refreshObjects();
    requestRender();
}

// View

function setView(x, y, scale) {
    const view = state.view;
    view.x = x;
    view.y = y;
    view.scale = clamp(scale, MIN_VIEW_SCALE, MAX_VIEW_SCALE);
    requestRender();
}

function zoomAt(deviceX, deviceY, factor) {
    const view = state.view;
    const scale = clamp(view.scale * factor, MIN_VIEW_SCALE, MAX_VIEW_SCALE);
    const ratio = scale / view.scale;
    setView(deviceX - (deviceX - view.x) * ratio, deviceY - (deviceY - view.y) * ratio, scale);
}

function sceneBounds() {
    if (objects.length === 0) {
        return null;
    }
    const bounds = [Infinity, Infinity, -Infinity, -Infinity];
    for (const { bbox } of objects) {
        bounds[0] = Math.min(bounds[0], bbox[0]);
        bounds[1] = Math.min(bounds[1], bbox[1]);
        bounds[2] = Math.max(bounds[2], bbox[2]);
        bounds[3] = Math.max(bounds[3], bbox[3]);
    }
    return bounds;
}

function fitView() {
    const bounds = sceneBounds();
    if (!bounds) {
        return;
    }
    const width = Math.max(bounds[2] - bounds[0], 1);
    const height = Math.max(bounds[3] - bounds[1], 1);
    const scale = clamp(Math.min(renderer.width / width, renderer.height / height) * 0.9, MIN_VIEW_SCALE, MAX_VIEW_SCALE);
    setView(
        (renderer.width - (bounds[0] + bounds[2]) * scale) / 2,
        (renderer.height - (bounds[1] + bounds[3]) * scale) / 2,
        scale,
    );
}

/** Shows the artifacts at the scale they were baked at, aligned to the pixel grid. */
function resetView() {
    const view = state.view;
    const centerX = renderer.width / 2;
    const centerY = renderer.height / 2;
    const ratio = state.bakeScale / view.scale;
    setView(Math.round(centerX - (centerX - view.x) * ratio), Math.round(centerY - (centerY - view.y) * ratio), state.bakeScale);
}

// Rendering

function resize() {
    const width = Math.max(1, Math.round(canvas.clientWidth * dpr()));
    const height = Math.max(1, Math.round(canvas.clientHeight * dpr()));
    renderer.resize(width, height);
}

function shownDisplay() {
    if (state.display === 'blink') {
        return blinkReference ? 'reference' : 'cached';
    }
    return state.display;
}

/** Renders both frames and presents them. Returns what the frame cost and how the frames differ. */
function renderFrame() {
    resize();
    const uploaded = renderer.syncScene(harness);
    let drawn;
    const drawCached = () => {
        drawn = renderer.renderCached(state.view, state.strategy, state.tolerance, state.showQuads);
    };
    const reference = renderer.generateStrips(harness, state.view, state.reference, state.tolerance);
    const drawStrips = () => renderer.drawStrips(reference.instances, reference.alphas);
    // Timing waits for the GPU, like the metrics do.
    let gpu = null;
    if (state.metrics) {
        gpu = {
            cached: renderer.time(renderer.cached, drawCached),
            strips: renderer.time(renderer.reference, drawStrips),
        };
    } else {
        drawCached();
        drawStrips();
    }
    const cost = shownDisplay() === 'cost' ? renderer.renderCost(state.view, state.strategy, state.tolerance) : null;
    let metrics = null;
    lastFrames = null;
    // The tint of the quads overlay is not part of the picture.
    if (state.metrics && !state.showQuads) {
        lastFrames = renderer.readFrames();
        const [max, mean, above1, above8, psnr] = Harness.compare(lastFrames.cached, lastFrames.reference);
        metrics = { max, mean, above1, above8, psnr };
    }
    present();
    return { uploaded, reference, metrics, gpu, cost, drawn, zoom: state.view.scale / state.bakeScale };
}

function present() {
    renderer.present(shownDisplay(), state.split * renderer.width, state.gain);
    const badge = $('badge');
    const shown = shownDisplay();
    const labels = {
        split: 'cached | reference',
        diff: `difference × ${state.gain}`,
        cost: `texels fetched per pixel, white from ${COST_SCALE}`,
    };
    badge.textContent = labels[state.display] ?? labels[shown] ?? shown;
}

function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = sorted.length >> 1;
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function showTimings() {
    const element = $('status-gpu');
    element.hidden = timings.cached.length === 0;
    if (!element.hidden) {
        const time = (samples) => formatMilliseconds(median(samples.map((sample) => sample.milliseconds)));
        element.innerHTML = `GPU: cached <b>${time(timings.cached)} ms</b> · strips <b>${time(timings.strips)} ms</b>`;
    }
}

/** Records the GPU times of a frame, as returned by `Renderer.time`, and shows them. */
function recordTimings(gpu) {
    for (const [name, timing] of Object.entries(gpu ?? {})) {
        const sample = { milliseconds: timing.wall };
        timings[name] = [...timings[name], sample].slice(-TIMING_FRAMES);
        // What the GPU reports replaces the time by the clock, once it arrives.
        timing.gpu.then((milliseconds) => {
            if (milliseconds !== null) {
                sample.milliseconds = milliseconds;
                showTimings();
            }
        });
    }
    if (!gpu) {
        timings.cached = [];
        timings.strips = [];
    }
    showTimings();
    pollTimer();
}

let pollScheduled = false;

/** Collects GPU timer results until none are outstanding. */
function pollTimer() {
    renderer.timer.poll();
    if (renderer.timer.pending.length > 0 && !pollScheduled) {
        pollScheduled = true;
        setTimeout(() => {
            pollScheduled = false;
            pollTimer();
        }, 30);
    }
}

function updateStatus(frame) {
    const { metrics, reference, uploaded, zoom, cost, drawn } = frame;
    recordTimings(frame.gpu);
    const costElement = $('status-cost');
    costElement.hidden = !cost;
    if (cost) {
        const each = (count) => (cost.fragments ? count / cost.fragments : 0).toFixed(1);
        costElement.innerHTML =
            `<b>${(cost.fragments / 1e6).toFixed(2)} M</b> fragments (<b>${(cost.band / 1e6).toFixed(2)} M</b> in tiles ` +
            `with curves), each: <b>${each(cost.curves)}</b> curves · <b>${each(cost.pieces)}</b> pieces · ` +
            `<b>${each(cost.fetches)}</b> texels`;
    }
    const error = $('status-error');
    if (metrics) {
        error.className = `chip ${metrics.max <= 1 ? 'good' : metrics.max <= 16 ? 'warn' : 'bad'}`;
        error.innerHTML = `max error <b>${metrics.max}</b> · mean <b>${metrics.mean.toFixed(4)}</b>`;
        const psnr = Number.isFinite(metrics.psnr) ? `${metrics.psnr.toFixed(1)} dB` : '∞';
        $('status-pixels').innerHTML =
            `&gt;1: <b>${(metrics.above1 * 100).toFixed(3)}%</b> · &gt;8: <b>${(metrics.above8 * 100).toFixed(3)}%</b> · PSNR <b>${psnr}</b>`;
    } else {
        error.className = 'chip';
        error.textContent = state.metrics ? 'metrics paused by the quads overlay' : 'metrics off';
        $('status-pixels').textContent = '';
    }
    // The size in device pixels of the tiles of the curve index that the frame was drawn with.
    let tiles = '';
    if (state.strategy === 'curves' && drawn.maxTile > 0) {
        const size = (pixels) => pixels.toFixed(pixels < 10 ? 1 : 0).replace(/\.0$/, '');
        const range = drawn.minTile === drawn.maxTile ? size(drawn.minTile) : `${size(drawn.minTile)}–${size(drawn.maxTile)}`;
        tiles = ` · tiles of <b>${range} px</b>`;
    }
    $('status-zoom').innerHTML = `zoom <b>${formatScale(zoom)}×</b>${tiles} · <b>${drawn.quads}</b> quads`;
    totals.cachedBytes += uploaded;
    totals.cachedUploads += uploaded > 0 ? 1 : 0;
    totals.referenceBytes += reference.bytes;
    totals.frames += 1;
    $('status-cached').innerHTML =
        `cached: <b>${formatBytes(uploaded)}</b> uploaded ` +
        `(${formatBytes(totals.cachedBytes)} in ${plural(totals.cachedUploads, 'upload')} so far)`;
    $('status-reference').innerHTML =
        `reference: <b>${reference.strips}</b> strips, <b>${formatBytes(reference.bytes)}</b> uploaded, ` +
        `<b>${reference.milliseconds.toFixed(1)} ms</b> on the CPU ` +
        `(${formatBytes(totals.referenceBytes)} in ${plural(totals.frames, 'frame')} so far)`;
}

function updateViewInputs() {
    const { view } = state;
    const set = (id, value) => {
        const input = $(id);
        if (document.activeElement !== input) {
            input.value = Number(value.toFixed(3));
        }
    };
    set('view-x', view.x);
    set('view-y', view.y);
    set('view-scale', view.scale);
}

function updateSelection() {
    const element = $('selection');
    const object = objects.find((candidate) => candidate.id === state.selected);
    element.hidden = !object;
    if (!object) {
        return;
    }
    const { view } = state;
    const ratio = dpr();
    const [x0, y0, x1, y1] = object.bbox;
    element.style.left = `${(x0 * view.scale + view.x) / ratio}px`;
    element.style.top = `${(y0 * view.scale + view.y) / ratio}px`;
    element.style.width = `${((x1 - x0) * view.scale) / ratio}px`;
    element.style.height = `${((y1 - y0) * view.scale) / ratio}px`;
}

function updateLoupe() {
    const figure = $('loupe');
    const visible = Boolean(cursor && lastFrames && objects.length > 0);
    figure.hidden = !visible;
    if (!visible) {
        return;
    }
    // Stay out of the pointer's way.
    figure.classList.toggle('left', cursor.x > renderer.width / 2 && cursor.y > renderer.height / 2);
    const size = LOUPE_PIXELS;
    const half = (size - 1) / 2;
    const images = [new ImageData(size, size), new ImageData(size, size), new ImageData(size, size)];
    const { cached, reference } = lastFrames;
    const { width, height } = renderer;
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const sourceX = cursor.x - half + x;
            const sourceY = cursor.y - half + y;
            const target = (y * size + x) * 4;
            const inside = sourceX >= 0 && sourceY >= 0 && sourceX < width && sourceY < height;
            const source = (sourceY * width + sourceX) * 4;
            for (let channel = 0; channel < 3; channel++) {
                const a = inside ? cached[source + channel] : 32;
                const b = inside ? reference[source + channel] : 32;
                images[0].data[target + channel] = a;
                images[1].data[target + channel] = b;
                images[2].data[target + channel] = Math.min(Math.abs(a - b) * state.gain, 255);
            }
            for (const image of images) {
                image.data[target + 3] = 255;
            }
        }
    }
    const context = $('loupe-canvas').getContext('2d');
    context.imageSmoothingEnabled = false;
    const scratch = new OffscreenCanvas(size, size);
    const scratchContext = scratch.getContext('2d');
    const side = size * LOUPE_CELL;
    context.clearRect(0, 0, context.canvas.width, context.canvas.height);
    images.forEach((image, index) => {
        const left = index * (side + LOUPE_GAP);
        scratchContext.putImageData(image, 0, 0);
        context.drawImage(scratch, left, 0, side, side);
        context.strokeStyle = '#ff4066';
        context.strokeRect(left + half * LOUPE_CELL + 0.5, half * LOUPE_CELL + 0.5, LOUPE_CELL - 1, LOUPE_CELL - 1);
    });
}

function render() {
    renderRequested = false;
    if (busy) {
        return;
    }
    try {
        const frame = renderFrame();
        updateStatus(frame);
        updateViewInputs();
        updateSelection();
        updateLoupe();
    } catch (error) {
        showError(error);
    }
}

function requestRender() {
    if (!renderRequested) {
        renderRequested = true;
        requestAnimationFrame(render);
    }
}

// Animation

function setAnimation(kind) {
    state.animate = kind;
    $('animate').value = kind;
    if (kind === 'off') {
        animation = null;
        return;
    }
    const start = performance.now();
    animation = { kind, last: start, start, base: { ...state.view } };
    const step = (now) => {
        if (!animation || animation.start !== start) {
            return;
        }
        const seconds = (now - animation.last) / 1000;
        animation.last = now;
        if (kind === 'pan') {
            // Slow enough to cross every sub-pixel phase.
            setView(state.view.x + 7.3 * seconds, state.view.y + 3.1 * seconds, state.view.scale);
        } else {
            const elapsed = (now - start) / 1000;
            const { base } = animation;
            // Two octaves in, or out where the view scale is too close to its limit for that.
            const direction = base.scale * 4 > MAX_VIEW_SCALE ? -1 : 1;
            const scale = base.scale * 2 ** (direction * (1 - Math.cos(elapsed * 0.6)));
            const ratio = scale / base.scale;
            const centerX = renderer.width / 2;
            const centerY = renderer.height / 2;
            setView(centerX - (centerX - base.x) * ratio, centerY - (centerY - base.y) * ratio, scale);
        }
        requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
}

function setDisplay(display) {
    state.display = display;
    for (const button of $('display').querySelectorAll('button')) {
        button.classList.toggle('active', button.dataset.display === display);
    }
    clearInterval(blinkTimer);
    blinkReference = false;
    if (display === 'blink') {
        blinkTimer = setInterval(() => {
            blinkReference = !blinkReference;
            present();
        }, BLINK_INTERVAL);
    }
    requestRender();
}

// Self-test

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

/** How strips regenerated for the current view differ from the current reference. */
function regeneratedMetrics() {
    renderer.renderReference(harness, state.view, 'path', state.tolerance);
    const regenerated = renderer.readReference().slice();
    renderer.renderReference(harness, state.view, state.reference, state.tolerance);
    const [max, mean, above1, above8, psnr] = Harness.compare(regenerated, renderer.readReference());
    return { max, mean, above1, above8, psnr };
}

/** Applies a view of the self-test and returns what `measure` returns for it. */
function sweepFrame([dx, dy, zoom, moveX = 0, moveY = 0], base, measure) {
    const scale = zoom * state.bakeScale;
    const moveObjects = (direction) => {
        if (moveX !== 0 || moveY !== 0) {
            objects.forEach(({ id }, index) => {
                const x = (direction * moveX * (1 + (index % 3))) / scale;
                const y = (direction * moveY * (1 + (index % 2))) / scale;
                harness.translate_object(id, x, y);
            });
        }
    };
    const centerX = renderer.width / 2;
    const centerY = renderer.height / 2;
    state.view.scale = scale;
    state.view.x = centerX - (centerX - base.x) * zoom + dx;
    state.view.y = centerY - (centerY - base.y) * zoom + dy;
    moveObjects(1);
    const metrics = measure();
    moveObjects(-1);
    return metrics;
}

/**
 * Renders the scene under the views of `SWEEP_GROUPS` with every strategy and compares each
 * frame against the reference. Returns, per pass, group and strategy, the largest of the maximum
 * errors and the mean of the mean errors.
 */
async function runSweep(onProgress = () => {}) {
    setAnimation('off');
    const saved = { ...state, view: { ...state.view } };
    busy = true;
    const results = { width: 0, height: 0, objects: 0, passes: {} };
    try {
        state.metrics = true;
        state.showQuads = false;
        resize();
        if (objects.length === 0) {
            const columns = 3;
            const rows = Math.ceil(SWEEP_SCENE.length / columns);
            SWEEP_SCENE.forEach((shape, index) => {
                const x = ((index % columns) + 0.5) * (renderer.width / columns);
                const y = (Math.floor(index / columns) + 0.5) * (renderer.height / rows);
                const { view } = state;
                harness.add_object(shape, (x - view.x) / view.scale, (y - view.y) / view.scale, state.bakeScale);
            });
        }
        refreshObjects();

        const bounds = sceneBounds();
        // The view at the bake scale that centers the scene, on whole pixels so that the integer
        // pans stay aligned to the baked coverage.
        const base = {
            x: Math.round(renderer.width / 2 - ((bounds[0] + bounds[2]) / 2) * state.bakeScale),
            y: Math.round(renderer.height / 2 - ((bounds[1] + bounds[3]) / 2) * state.bakeScale),
        };
        results.width = renderer.width;
        results.height = renderer.height;
        results.objects = objects.length;

        const total = SWEEP_PASSES.reduce((sum, pass) => sum + SWEEP_GROUPS.length * pass.columns.length, 0);
        let done = 0;
        for (const pass of SWEEP_PASSES) {
            state.reference = pass.reference;
            const groups = {};
            for (const group of SWEEP_GROUPS) {
                const cells = {};
                for (const column of pass.columns) {
                    let measure = regeneratedMetrics;
                    if (column.name !== REGENERATED) {
                        state.strategy = column.strategy;
                        state.tolerance = column.tolerance;
                        measure = () => renderFrame().metrics;
                    }
                    let max = 0;
                    let mean = 0;
                    let above8 = 0;
                    for (const view of group.views) {
                        const metrics = sweepFrame(view, base, measure);
                        max = Math.max(max, metrics.max);
                        mean += metrics.mean / group.views.length;
                        above8 = Math.max(above8, metrics.above8);
                    }
                    cells[column.name] = { max, mean, above8 };
                    done += 1;
                    onProgress(done / total);
                    await nextFrame();
                }
                groups[group.name] = cells;
            }
            results.passes[pass.key] = { title: pass.title, groups };
        }
    } finally {
        busy = false;
        Object.assign(state, saved, { view: saved.view });
        refreshObjects();
        requestRender();
    }
    return results;
}

// Benchmark

/** Times both renderers on the scenes of `bench.js`, then puts the current scene back. */
async function runBench(onProgress = () => {}) {
    setAnimation('off');
    const saved = objects;
    busy = true;
    try {
        resize();
        return await runBenchmark({ harness, renderer, palette, bakeScale: state.bakeScale, onProgress });
    } finally {
        busy = false;
        restoreObjects(saved);
        requestRender();
    }
}

function table(columns, rows) {
    const element = document.createElement('table');
    const head = element.createTHead().insertRow();
    head.append(...columns.map((text) => Object.assign(document.createElement('th'), { textContent: text })));
    const body = element.createTBody();
    for (const cells of rows) {
        const row = body.insertRow();
        for (const text of cells) {
            row.insertCell().textContent = text;
        }
    }
    return element;
}

async function showBench() {
    const dialog = $('bench-dialog');
    const progress = $('bench-progress');
    const container = $('bench-results');
    const copy = $('bench-copy');
    container.replaceChildren();
    copy.hidden = true;
    dialog.showModal();
    try {
        const results = await runBench((fraction) => {
            progress.textContent = `Measuring… ${Math.round(fraction * 100)}%`;
        });
        progress.textContent = benchSummary(results);
        for (const { title, columns, rows } of benchTables(results)) {
            const heading = document.createElement('h3');
            heading.textContent = title;
            container.append(heading, table(columns, rows));
        }
        copy.hidden = false;
        copy.onclick = async () => {
            await navigator.clipboard.writeText(JSON.stringify(results, null, 2));
            copy.textContent = 'Copied';
            setTimeout(() => (copy.textContent = 'Copy as JSON'), 1500);
        };
    } catch (error) {
        progress.textContent = '';
        showError(error);
    }
}

function sweepTable(title, groups) {
    const heading = document.createElement('h3');
    heading.textContent = title;
    const table = document.createElement('table');
    const columns = Object.keys(Object.values(groups)[0]);
    const head = table.createTHead().insertRow();
    head.append(...['View', ...columns].map((text) => Object.assign(document.createElement('th'), { textContent: text })));
    const body = table.createTBody();
    for (const [name, cells] of Object.entries(groups)) {
        const row = body.insertRow();
        row.insertCell().textContent = name;
        for (const column of columns) {
            const { max, mean } = cells[column];
            const cell = row.insertCell();
            cell.textContent = `max ${max} · mean ${mean.toFixed(3)}`;
            cell.className = max <= 1 ? 'good' : max <= 16 ? 'warn' : 'bad';
        }
    }
    return [heading, table];
}

async function showSweep() {
    const dialog = $('sweep-dialog');
    const progress = $('sweep-progress');
    const container = $('sweep-results');
    container.replaceChildren();
    dialog.showModal();
    try {
        const results = await runSweep((fraction) => {
            progress.textContent = `Rendering… ${Math.round(fraction * 100)}%`;
        });
        progress.textContent =
            `${results.objects} objects, uploaded once, ${results.width}×${results.height} px. ` +
            'Errors are channel differences out of 255: the largest over all views of a row, and the mean.';
        container.append(...Object.values(results.passes).flatMap(({ title, groups }) => sweepTable(title, groups)));
    } catch (error) {
        progress.textContent = '';
        showError(error);
    }
}

// Input

function devicePoint(event) {
    const rect = canvas.getBoundingClientRect();
    const ratio = dpr();
    return { x: (event.clientX - rect.left) * ratio, y: (event.clientY - rect.top) * ratio };
}

function objectAt(point) {
    const { view } = state;
    const x = (point.x - view.x) / view.scale;
    const y = (point.y - view.y) / view.scale;
    for (let i = objects.length - 1; i >= 0; i--) {
        const [x0, y0, x1, y1] = objects[i].bbox;
        if (x >= x0 && x <= x1 && y >= y0 && y <= y1) {
            return objects[i];
        }
    }
    return null;
}

function moveSelected(deviceDx, deviceDy) {
    harness.translate_object(state.selected, deviceDx / state.view.scale, deviceDy / state.view.scale);
    refreshObjects();
    requestRender();
}

function bindInput() {
    let drag = null;

    canvas.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) {
            return;
        }
        canvas.focus();
        const point = devicePoint(event);
        const nearSplit = state.display === 'split' && Math.abs(point.x - state.split * renderer.width) < 8 * dpr();
        const object = nearSplit ? null : objectAt(point);
        drag = { kind: nearSplit ? 'split' : object ? 'object' : 'pan', last: point };
        if (object) {
            select(object.id);
        } else if (!nearSplit && state.selected) {
            select(0);
        }
        canvas.setPointerCapture(event.pointerId);
        canvas.classList.add('dragging');
    });

    canvas.addEventListener('pointermove', (event) => {
        const point = devicePoint(event);
        cursor = { x: Math.floor(point.x), y: Math.floor(point.y) };
        if (!drag) {
            updateLoupe();
            return;
        }
        const dx = point.x - drag.last.x;
        const dy = point.y - drag.last.y;
        drag.last = point;
        if (drag.kind === 'split') {
            state.split = clamp(point.x / renderer.width, 0, 1);
            requestRender();
        } else if (drag.kind === 'object') {
            moveSelected(dx, dy);
        } else {
            setView(state.view.x + dx, state.view.y + dy, state.view.scale);
        }
    });

    const endDrag = () => {
        drag = null;
        canvas.classList.remove('dragging');
    };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
    canvas.addEventListener('pointerleave', () => {
        cursor = null;
        updateLoupe();
    });

    canvas.addEventListener(
        'wheel',
        (event) => {
            event.preventDefault();
            const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.clientHeight : 1;
            // Trackpad pinches arrive as wheel events with the control key set.
            if (event.ctrlKey || event.metaKey) {
                const point = devicePoint(event);
                zoomAt(point.x, point.y, Math.exp(-event.deltaY * unit * 0.01));
            } else {
                const ratio = dpr();
                setView(state.view.x - event.deltaX * unit * ratio, state.view.y - event.deltaY * unit * ratio, state.view.scale);
            }
        },
        { passive: false },
    );

    // Safari reports trackpad pinches as gesture events instead.
    let gestureScale = 1;
    canvas.addEventListener('gesturestart', (event) => {
        event.preventDefault();
        gestureScale = 1;
    });
    canvas.addEventListener('gesturechange', (event) => {
        event.preventDefault();
        const point = devicePoint(event);
        zoomAt(point.x, point.y, event.scale / gestureScale);
        gestureScale = event.scale;
    });
    canvas.addEventListener('gestureend', (event) => event.preventDefault());

    canvas.addEventListener('keydown', (event) => {
        const step = event.shiftKey ? 0.25 : 1;
        const directions = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
        const direction = directions[event.key];
        if (direction) {
            event.preventDefault();
            const dx = direction[0] * step;
            const dy = direction[1] * step;
            if (state.selected) {
                moveSelected(dx, dy);
            } else {
                setView(state.view.x + dx, state.view.y + dy, state.view.scale);
            }
        } else if ((event.key === 'Delete' || event.key === 'Backspace') && state.selected) {
            event.preventDefault();
            removeObject(state.selected);
        } else if (event.key === 'Escape') {
            select(0);
        } else if (event.key === '+' || event.key === '=') {
            zoomAt(renderer.width / 2, renderer.height / 2, 1.25);
        } else if (event.key === '-') {
            zoomAt(renderer.width / 2, renderer.height / 2, 0.8);
        }
    });

    canvas.addEventListener('dragover', (event) => {
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
    });
    canvas.addEventListener('drop', (event) => {
        event.preventDefault();
        const shape = event.dataTransfer.getData('text/plain');
        if (palette.some((entry) => entry.id === shape)) {
            const point = devicePoint(event);
            addShape(shape, point.x, point.y);
        }
    });
}

function bindControls() {
    const onChange = (id, handler) => $(id).addEventListener('change', (event) => handler(event.target));
    onChange('strategy', (input) => {
        state.strategy = input.value;
        requestRender();
    });
    onChange('tolerance', (input) => {
        state.tolerance = Number(input.value);
        requestRender();
    });
    onChange('reference', (input) => {
        state.reference = input.value;
        requestRender();
    });
    onChange('gain', (input) => {
        state.gain = Number(input.value);
        requestRender();
    });
    onChange('show-quads', (input) => {
        state.showQuads = input.checked;
        requestRender();
    });
    onChange('metrics', (input) => {
        state.metrics = input.checked;
        requestRender();
    });
    onChange('animate', (input) => setAnimation(input.value));
    for (const id of INDEX_INPUTS) {
        onChange(id, () => setIndexOptions(...INDEX_INPUTS.map((input) => Number($(input).value))));
    }
    for (const id of ['view-x', 'view-y', 'view-scale']) {
        onChange(id, () => {
            const value = (name) => Number($(name).value);
            const scale = value('view-scale');
            if (Number.isFinite(scale) && scale > 0) {
                setView(value('view-x') || 0, value('view-y') || 0, scale);
            }
            // The input may hold a value that was rejected or clamped.
            $(id).blur();
            updateViewInputs();
        });
    }
    for (const button of $('display').querySelectorAll('button')) {
        button.addEventListener('click', () => setDisplay(button.dataset.display));
    }
    $('view-reset').addEventListener('click', resetView);
    $('view-fit').addEventListener('click', fitView);
    $('clear').addEventListener('click', clearObjects);
    $('sweep').addEventListener('click', showSweep);
    $('sweep-close').addEventListener('click', () => $('sweep-dialog').close());
    $('bench').addEventListener('click', showBench);
    $('bench-close').addEventListener('click', () => $('bench-dialog').close());
    new ResizeObserver(requestRender).observe(canvas);
}

function buildPalette() {
    const namespace = 'http://www.w3.org/2000/svg';
    const container = $('palette');
    for (const shape of palette) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'shape';
        button.title = shape.hint;
        button.draggable = true;
        button.dataset.shape = shape.id;

        const [x0, y0, x1, y1] = shape.bbox;
        const size = Math.max(x1 - x0, y1 - y0) * 1.15;
        const svg = document.createElementNS(namespace, 'svg');
        svg.setAttribute('viewBox', `${(x0 + x1 - size) / 2} ${(y0 + y1 - size) / 2} ${size} ${size}`);
        for (const item of shape.paths) {
            const path = document.createElementNS(namespace, 'path');
            path.setAttribute('d', item.d);
            if (item.stroke > 0) {
                path.setAttribute('fill', 'none');
                path.setAttribute('stroke', item.color);
                path.setAttribute('stroke-width', item.stroke);
            } else {
                path.setAttribute('fill', item.color);
                path.setAttribute('fill-rule', item.rule);
            }
            svg.append(path);
        }
        const label = document.createElement('span');
        label.textContent = shape.name;
        button.append(svg, label);

        let added = 0;
        button.addEventListener('click', () => {
            // Offset repeated additions so that they do not hide each other.
            const offset = (added++ % 6) * 24 * dpr();
            addShape(shape.id, renderer.width / 2 + offset, renderer.height / 2 + offset);
        });
        button.addEventListener('dragstart', (event) => {
            event.dataTransfer.setData('text/plain', shape.id);
            event.dataTransfer.effectAllowed = 'copy';
        });
        container.append(button);
    }
}

/** For driving the page from scripts and from the browser console. */
function automation() {
    return {
        state,
        strategies: STRATEGIES,
        shapes: () => palette.map((shape) => shape.id),
        objects: () => objects,
        /** Adds a shape centered on a device pixel position. */
        add: addShape,
        remove: removeObject,
        clear: clearObjects,
        setView,
        /**
         * Sets any of `strategy`, `tolerance`, `reference`, `display`, `gain`, `showQuads` and
         * `metrics`.
         */
        set(options) {
            const { display, ...rest } = options;
            Object.assign(state, rest);
            $('strategy').value = state.strategy;
            $('tolerance').value = String(state.tolerance);
            $('reference').value = state.reference;
            $('gain').value = String(state.gain);
            $('show-quads').checked = state.showQuads;
            $('metrics').checked = state.metrics;
            if (display) {
                setDisplay(display);
            }
            requestRender();
        },
        /** Renders now and returns the frame's statistics. */
        frame() {
            const frame = renderFrame();
            updateStatus(frame);
            updateViewInputs();
            updateSelection();
            return frame;
        },
        sweep: runSweep,
        /**
         * Sets the tile grids of the curve index and bakes all objects again. See `IndexOptions`
         * in `src/curves.rs`. Returns whether the values are valid.
         */
        setIndex: setIndexOptions,
        /** Runs the benchmark and returns its results. `benchTables` formats them. */
        bench: runBench,
        benchTables,
        benchSummary,
    };
}

async function main() {
    await init();
    harness = new Harness();
    renderer = await Renderer.create(canvas, Harness.data_width(), Harness.draw_stride(), Harness.level_stride());
    palette = JSON.parse(Harness.palette_json());
    buildPalette();
    bindControls();
    bindInput();
    setIndexOptions(...harness.index_options());
    refreshObjects();
    render();
    window.harness = automation();
}

window.harnessReady = main().catch((error) => {
    showError(error);
    throw error;
});
