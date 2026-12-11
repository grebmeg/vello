// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

import init, { Harness } from './pkg/strip_transform_harness.js';
import { Renderer, STRATEGIES } from './renderer.js';

const MIN_VIEW_SCALE = 1 / 32;
const MAX_VIEW_SCALE = 32;
const MIN_BAKE_SCALE = 1 / 16;
// Baking at the largest view scale keeps `zoom of bake` at or below 1 for every bake policy.
const MAX_BAKE_SCALE = MAX_VIEW_SCALE;
// Below this many screen pixels per reference pixel, a pixel's footprint reaches past the one
// tile margin of the band quads.
const MIN_ZOOM = 1 / 8;
const IDLE_BAKE_DELAY = 250;
const BLINK_INTERVAL = 600;
const LOUPE_PIXELS = 15;
const LOUPE_CELL = 10;
const LOUPE_GAP = 3;

// Views of the self-test as `[dx, dy, zoom, moveX, moveY]`: zoom about the canvas center, pan by
// (`dx`, `dy`) device pixels, and move every object by a different multiple of (`moveX`, `moveY`)
// world units. Artifacts are baked at scale 1.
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
        name: 'Zoom out',
        zoom: true,
        views: [
            [0, 0, 0.8],
            [0.3, 0.6, 0.5],
            [-5.2, 3.9, 0.3],
            [1.7, -2.1, 0.15],
        ],
    },
    {
        name: 'Zoom in',
        zoom: true,
        views: [
            [0, 0, 1.25],
            [0.4, 0.2, 2],
            [-7.7, 3.3, 3.7],
            [2.6, -8.1, 8],
        ],
    },
];
// `rebake` bakes the artifacts again for every view, at the next power of two above its zoom.
// `regenerated` also measures the reference renderer with the path as its source.
const REGENERATED = 'regenerated strips';
const SWEEP_PASSES = [
    {
        key: 'lines',
        title: 'Against the baked lines, rasterized at the view transform (resampling error only)',
        reference: 'lines',
        rebake: false,
        groups: SWEEP_GROUPS,
    },
    {
        key: 'path',
        title: 'Against the path, flattened and rasterized at the view transform',
        reference: 'path',
        rebake: false,
        groups: SWEEP_GROUPS,
    },
    {
        key: 'fine',
        title:
            'Against the path with 8× finer flattening, with artifacts baked at the next power-of-two scale above ' +
            'the view scale. The last column is what Vello GPU draws today: strips regenerated for every view.',
        reference: 'fine',
        rebake: true,
        regenerated: true,
        groups: SWEEP_GROUPS.filter((group) => group.zoom),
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
    strategy: 'analytic',
    reference: 'path',
    display: 'cached',
    gain: 8,
    // Position of the split divider as a fraction of the canvas width.
    split: 0.5,
    bakePolicy: 'manual',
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
let idleBakeTimer = 0;
let blinkTimer = 0;
let blinkReference = false;
let animation = null;
let lastFrames = null;
let cursor = null;
let sweeping = false;
// What both renderers uploaded since the page loaded.
const totals = { cachedBytes: 0, cachedUploads: 0, referenceBytes: 0, frames: 0 };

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
            `${object.strips} strips · ${object.bandQuads}+${object.fillQuads} quads · ${formatBytes(object.dataBytes)}`;
        details.title =
            `${object.paths} paths, ${object.lines} lines, ${object.tiles} tiles, ${object.segments} tile segments, ` +
            `${formatBytes(object.alphaBytes)} of coverage, baked at ${formatScale(object.bakeScale)}×`;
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
    const bytes = objects.reduce((sum, object) => sum + object.dataBytes, 0);
    const coverage = objects.reduce((sum, object) => sum + object.alphaBytes, 0);
    $('totals').textContent = objects.length
        ? `${formatBytes(bytes)} on the GPU, of which ${formatBytes(coverage)} is coverage that strips have today.`
        : '';
    $('empty').hidden = objects.length > 0;
    $('bake-scale').textContent = formatScale(state.bakeScale);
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

function select(id) {
    state.selected = id;
    refreshObjects();
    requestRender();
}

function rebake(scale) {
    scale = clamp(scale, MIN_BAKE_SCALE, MAX_BAKE_SCALE);
    if (scale === state.bakeScale) {
        return;
    }
    harness.rebake(scale);
    state.bakeScale = scale;
    refreshObjects();
    requestRender();
}

/** The smallest power of two that keeps artifacts at or above the resolution of `viewScale`. */
function levelScale(viewScale) {
    return 2 ** Math.ceil(Math.log2(viewScale) - 1e-9);
}

function applyBakePolicy() {
    clearTimeout(idleBakeTimer);
    if (state.bakePolicy === 'levels') {
        rebake(levelScale(state.view.scale));
    } else if (state.bakePolicy === 'idle' && state.view.scale !== state.bakeScale) {
        idleBakeTimer = setTimeout(() => rebake(state.view.scale), IDLE_BAKE_DELAY);
    }
}

// View

function setView(x, y, scale) {
    const view = state.view;
    const scaleChanged = scale !== view.scale;
    view.x = x;
    view.y = y;
    view.scale = clamp(scale, MIN_VIEW_SCALE, MAX_VIEW_SCALE);
    if (scaleChanged) {
        applyBakePolicy();
    }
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

/** Shows the artifacts at their baked resolution, aligned to the pixel grid. */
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
    renderer.renderCached(state.view, state.strategy, state.showQuads);
    const reference = renderer.renderReference(harness, state.view, state.reference);
    let metrics = null;
    lastFrames = null;
    // The tint of the quads overlay is not part of the picture.
    if (state.metrics && !state.showQuads) {
        lastFrames = renderer.readFrames();
        const [max, mean, above1, above8, psnr] = Harness.compare(lastFrames.cached, lastFrames.reference);
        metrics = { max, mean, above1, above8, psnr };
    }
    present();
    return { uploaded, reference, metrics, zoom: state.view.scale / state.bakeScale };
}

function present() {
    renderer.present(shownDisplay(), state.split * renderer.width, state.gain);
    const badge = $('badge');
    const shown = shownDisplay();
    badge.textContent =
        state.display === 'split' ? 'cached | reference' : shown === 'diff' ? `difference × ${state.gain}` : shown;
}

function updateStatus(frame) {
    const { metrics, reference, uploaded, zoom } = frame;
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
    const zoomStatus = $('status-zoom');
    zoomStatus.innerHTML = `zoom <b>${formatScale(zoom)}×</b> of bake`;
    zoomStatus.classList.toggle('warning', zoom < MIN_ZOOM);
    if (zoom < MIN_ZOOM) {
        zoomStatus.innerHTML += ' (below ⅛×: bake again)';
    }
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
    if (sweeping) {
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
    renderer.renderReference(harness, state.view, 'path');
    const regenerated = renderer.readReference().slice();
    renderer.renderReference(harness, state.view, state.reference);
    const [max, mean, above1, above8, psnr] = Harness.compare(regenerated, renderer.readReference());
    return { max, mean, above1, above8, psnr };
}

/** Applies a view of the self-test and returns what `measure` returns for it. */
function sweepFrame([dx, dy, zoom, moveX = 0, moveY = 0], base, bakeForView, measure) {
    const bakeScale = bakeForView ? levelScale(zoom) : 1;
    if (bakeScale !== state.bakeScale) {
        harness.rebake(bakeScale);
        state.bakeScale = bakeScale;
    }
    const moveObjects = (direction) => {
        if (moveX !== 0 || moveY !== 0) {
            objects.forEach(({ id }, index) => {
                harness.translate_object(id, direction * moveX * (1 + (index % 3)), direction * moveY * (1 + (index % 2)));
            });
        }
    };
    const centerX = renderer.width / 2;
    const centerY = renderer.height / 2;
    state.view.scale = zoom;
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
    sweeping = true;
    const results = { width: 0, height: 0, objects: 0, passes: {} };
    try {
        clearTimeout(idleBakeTimer);
        state.bakePolicy = 'manual';
        state.metrics = true;
        state.showQuads = false;
        resize();
        if (objects.length === 0) {
            const columns = 3;
            const rows = Math.ceil(SWEEP_SCENE.length / columns);
            SWEEP_SCENE.forEach((shape, index) => {
                const x = ((index % columns) + 0.5) * (renderer.width / columns);
                const y = (Math.floor(index / columns) + 0.5) * (renderer.height / rows);
                harness.add_object(shape, (x - state.view.x) / state.view.scale, (y - state.view.y) / state.view.scale, 1);
            });
        }
        harness.rebake(1);
        state.bakeScale = 1;
        refreshObjects();

        const bounds = sceneBounds();
        // Whole pixels, so that the integer pans stay aligned to the baked grid.
        const base = {
            x: Math.round(renderer.width / 2 - (bounds[0] + bounds[2]) / 2),
            y: Math.round(renderer.height / 2 - (bounds[1] + bounds[3]) / 2),
        };
        results.width = renderer.width;
        results.height = renderer.height;
        results.objects = objects.length;

        const columns = (pass) => [...STRATEGIES, ...(pass.regenerated ? [REGENERATED] : [])];
        const total = SWEEP_PASSES.reduce((sum, pass) => sum + pass.groups.length * columns(pass).length, 0);
        let done = 0;
        for (const pass of SWEEP_PASSES) {
            state.reference = pass.reference;
            const groups = {};
            for (const group of pass.groups) {
                const cells = {};
                for (const column of columns(pass)) {
                    let measure = regeneratedMetrics;
                    if (column !== REGENERATED) {
                        state.strategy = column;
                        measure = () => renderFrame().metrics;
                    }
                    let max = 0;
                    let mean = 0;
                    let above8 = 0;
                    for (const view of group.views) {
                        const metrics = sweepFrame(view, base, pass.rebake, measure);
                        max = Math.max(max, metrics.max);
                        mean += metrics.mean / group.views.length;
                        above8 = Math.max(above8, metrics.above8);
                    }
                    cells[column] = { max, mean, above8 };
                    done += 1;
                    onProgress(done / total);
                    await nextFrame();
                }
                groups[group.name] = cells;
            }
            results.passes[pass.key] = { title: pass.title, groups };
        }
    } finally {
        sweeping = false;
        Object.assign(state, saved, { view: saved.view });
        harness.rebake(saved.bakeScale);
        refreshObjects();
        requestRender();
    }
    return results;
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
            `${results.objects} objects baked once at 1×, ${results.width}×${results.height} px. ` +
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
    onChange('reference', (input) => {
        state.reference = input.value;
        requestRender();
    });
    onChange('bake-policy', (input) => {
        state.bakePolicy = input.value;
        applyBakePolicy();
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
    $('rebake').addEventListener('click', () => rebake(state.view.scale));
    $('view-reset').addEventListener('click', resetView);
    $('view-fit').addEventListener('click', fitView);
    $('clear').addEventListener('click', clearObjects);
    $('sweep').addEventListener('click', showSweep);
    $('sweep-close').addEventListener('click', () => $('sweep-dialog').close());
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
        rebake,
        /**
         * Sets any of `strategy`, `reference`, `bakePolicy`, `display`, `gain`, `showQuads` and
         * `metrics`.
         */
        set(options) {
            const { display, ...rest } = options;
            Object.assign(state, rest);
            $('strategy').value = state.strategy;
            $('reference').value = state.reference;
            $('bake-policy').value = state.bakePolicy;
            $('gain').value = String(state.gain);
            $('show-quads').checked = state.showQuads;
            $('metrics').checked = state.metrics;
            applyBakePolicy();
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
    };
}

async function main() {
    await init();
    harness = new Harness();
    renderer = await Renderer.create(canvas, Harness.data_width(), Harness.draw_stride());
    palette = JSON.parse(Harness.palette_json());
    buildPalette();
    bindControls();
    bindInput();
    refreshObjects();
    render();
    window.harness = automation();
}

window.harnessReady = main().catch((error) => {
    showError(error);
    throw error;
});
