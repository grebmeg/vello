// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

// The playground page: the editor, the frame loop, the worker that renders, uploaded images,
// the docs drawer, and sharing.

import { DOCS } from './docs.js';
import { Editor } from './editor.js';
import { codeBlock, escapeHtml } from './highlight.js';

const SOURCE_KEY = 'vello-playground:source';
const LIVE_KEY = 'vello-playground:live';
const LAYOUT_KEY = 'vello-playground:layout';
/** A frame that takes longer than this is assumed to be stuck, and the worker is replaced. */
const WATCHDOG_MS = 8000;
/** Uploaded images are scaled down to fit in this many pixels on each side. */
const MAX_IMAGE_SIDE = 4096;
const LIVE_DELAY_MS = 250;
/** Browsers accept URLs of about 2 MB; images are compressed, then left out, to stay below this. */
const MAX_LINK_LENGTH = 1 << 20;
const SCENE_VERSION = 1;
/** The largest render target side that the playground accepts, in pixels. */
const MAX_SIDE = 8192;
const BUNDLED_IMAGE = { id: 0, name: 'splash-flower.jpg', url: 'splash-flower.jpg' };

const $ = (id) => document.getElementById(id);
const canvas = $('canvas');
const canvasArea = $('canvas-area');
const context2d = canvas.getContext('2d');

const state = {
  examples: [],
  worker: null,
  workerReady: false,
  /** The source that is rendered; with Live on, it follows the editor after a short delay. */
  runSource: '',
  /** A source that crashed the worker, which is not run again until it changes. */
  crashedSource: null,
  inFlight: null,
  seq: 0,
  needsFrame: true,
  playing: true,
  clockStart: performance.now(),
  pausedAt: 0,
  frame: 0,
  pointer: { x: 0, y: 0, down: false },
  inputs: { animated: false, interactive: false },
  error: null,
  /** Frames wait for the stored images, so that scripts using them don't fail at first. */
  imagesLoaded: false,
  /** @type {Map<number, {id, name, width, height, rgba: Uint8ClampedArray, blob, url, bundled}>} */
  images: new Map(),
  nextImageId: 1,
  fps: 0,
  lastFrameAt: 0,
  consoleKey: '',
  /** The inputs of the frame on screen, which share links reproduce. */
  shown: null,
  /** The IDs of the uploaded images that frames of `usedImagesSource` have drawn. */
  usedImages: new Set(),
  usedImagesSource: '',
  /** A render size from a shared link, used instead of the preview's size until it is cleared. */
  fixedSize: null,
};

// Editor

let liveTimer = 0;
let saveTimer = 0;
const saveSource = () => {
  clearTimeout(saveTimer);
  saveTimer = 0;
  localStorage.setItem(SOURCE_KEY, editor.value);
};
const editor = new Editor($('editor'), {
  onChange() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveSource, 300);
    if (location.hash) history.replaceState(null, '', location.pathname + location.search);
    if ($('live').checked) {
      clearTimeout(liveTimer);
      liveTimer = setTimeout(() => run(), LIVE_DELAY_MS);
    }
  },
  onRun: () => run(),
});
window.addEventListener('pagehide', () => {
  if (saveTimer) saveSource();
});

function run() {
  clearTimeout(liveTimer);
  state.runSource = editor.value;
  state.crashedSource = null;
  state.needsFrame = true;
}

$('run').addEventListener('click', () => {
  run();
  editor.focus();
});

const live = $('live');
live.checked = localStorage.getItem(LIVE_KEY) !== 'off';
live.addEventListener('change', () => {
  localStorage.setItem(LIVE_KEY, live.checked ? 'on' : 'off');
  if (live.checked) run();
});

// Worker

function startWorker() {
  const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  state.worker = worker;
  state.workerReady = false;
  worker.onmessage = (event) => onWorkerMessage(worker, event.data);
  worker.onerror = (event) => {
    event.preventDefault();
    replaceWorker(`the renderer stopped: ${event.message || 'unknown error'}`);
  };
}

function replaceWorker(message) {
  state.worker?.terminate();
  if (state.inFlight) clearTimeout(state.inFlight.watchdog);
  state.inFlight = null;
  state.crashedSource = state.runSource;
  showError({ message, crash: true });
  startWorker();
}

function onWorkerMessage(worker, message) {
  if (worker !== state.worker) return;
  switch (message.type) {
    case 'ready':
      state.workerReady = true;
      $('status').hidden = true;
      if (state.examples.length === 0) setExamples(message.examples);
      for (const image of state.images.values()) sendImage(image);
      state.needsFrame = true;
      break;
    case 'image':
      if (message.error) toast(`Image ${message.id} could not be added: ${message.error}`);
      break;
    case 'frame':
      onFrame(message);
      break;
    case 'crash':
      replaceWorker(`the renderer crashed: ${message.message}`);
      break;
  }
}

function sendImage(image) {
  if (!state.workerReady) return;
  const rgba = image.rgba.slice().buffer;
  state.worker.postMessage({ type: 'image', id: image.id, width: image.width, height: image.height, rgba }, [rgba]);
}

// Frame loop

function time() {
  return state.playing ? (performance.now() - state.clockStart) / 1000 : state.pausedAt;
}

function canvasSize() {
  if (state.fixedSize) return state.fixedSize;
  const ratio = window.devicePixelRatio || 1;
  const rect = canvasArea.getBoundingClientRect();
  return {
    width: Math.max(1, Math.round(rect.width * ratio)),
    height: Math.max(1, Math.round(rect.height * ratio)),
    ratio,
  };
}

function tick() {
  requestAnimationFrame(tick);
  $('clock').textContent = `${time().toFixed(2)} s`;
  if (!state.workerReady || !state.imagesLoaded || state.inFlight) return;
  if (state.runSource === state.crashedSource) return;
  const animating = state.playing && state.inputs.animated && !state.error;
  if (!state.needsFrame && !animating) return;
  state.needsFrame = false;

  const { width, height, ratio } = canvasSize();
  const inputs = {
    source: state.runSource,
    width,
    height,
    pixelRatio: ratio,
    time: time(),
    frame: state.frame,
    mouseX: state.pointer.x,
    mouseY: state.pointer.y,
    mouseDown: state.pointer.down,
  };
  const seq = ++state.seq;
  state.inFlight = {
    seq,
    inputs,
    watchdog: setTimeout(
      () => replaceWorker(`the scene took longer than ${WATCHDOG_MS / 1000} s to draw, so it was stopped`),
      WATCHDOG_MS,
    ),
  };
  state.worker.postMessage({ type: 'frame', seq, ...inputs });
}

function onFrame({ seq, result, pixels, width, height, scriptMs, renderMs }) {
  if (!state.inFlight || seq !== state.inFlight.seq) return;
  clearTimeout(state.inFlight.watchdog);
  const { inputs } = state.inFlight;
  state.inFlight = null;
  state.inputs = { animated: result.animated, interactive: result.interactive };

  if (result.ok) {
    state.frame += 1;
    state.shown = inputs;
    if (state.usedImagesSource !== inputs.source) {
      state.usedImagesSource = inputs.source;
      state.usedImages.clear();
    }
    for (const id of result.images) state.usedImages.add(id);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    layoutCanvas();
    context2d.putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0);
    canvas.classList.remove('stale');
    clearError();

    const now = performance.now();
    if (state.lastFrameAt) {
      const fps = 1000 / (now - state.lastFrameAt);
      state.fps = state.fps ? state.fps * 0.9 + fps * 0.1 : fps;
    }
    state.lastFrameAt = state.playing && result.animated ? now : 0;
    const fps = state.lastFrameAt && state.fps ? `${state.fps.toFixed(0)} fps · ` : '';
    $('stats').textContent =
      `${fps}script ${scriptMs.toFixed(1)} ms · render ${renderMs.toFixed(1)} ms · ` +
      `${result.draw_calls} draws · ${width}×${height}`;
    showConsole(result.output, result.warnings, null);
  } else {
    state.lastFrameAt = 0;
    canvas.classList.add('stale');
    showError(result);
    showConsole(result.output, [], result);
  }
}

/**
 * Sizes the canvas in CSS pixels. A fixed size from a shared link keeps the size it had for the
 * sender, scaled down if it doesn't fit, and shows its pixels unsmoothed when they are enlarged.
 */
function layoutCanvas() {
  const ratio = window.devicePixelRatio || 1;
  const sceneRatio = state.fixedSize?.ratio ?? ratio;
  const area = canvasArea.getBoundingClientRect();
  const width = canvas.width / sceneRatio;
  const height = canvas.height / sceneRatio;
  const scale = state.fixedSize ? Math.min(1, area.width / width, area.height / height) : 1;
  canvas.style.width = `${width * scale}px`;
  canvas.style.height = `${height * scale}px`;
  canvas.classList.toggle('pixelated', width * scale * ratio > canvas.width * 1.01);
}

function setFixedSize(size) {
  state.fixedSize = size;
  const chip = $('fixed-size');
  chip.hidden = !size;
  if (size) chip.textContent = `${size.width}×${size.height} @${Number(size.ratio.toFixed(2))}x`;
  state.needsFrame = true;
}
$('fixed-size').addEventListener('click', () => setFixedSize(null));

// Errors and the console

function errorText(error) {
  const where = error.line ? `Line ${error.line}${error.column ? `, column ${error.column}` : ''}: ` : '';
  return `${where}${error.message}`;
}

function showError(error) {
  state.error = error;
  editor.setError(error.line ? { line: error.line, message: error.message } : null);
  const bar = $('error-bar');
  bar.hidden = false;
  bar.innerHTML = escapeHtml(errorText(error)) +
    (error.hint ? `<span class="hint">Hint: ${escapeHtml(error.hint)}</span>` : '');
  bar.onclick = () => error.line && editor.goTo(error.line, error.column);
  if (error.crash) {
    canvas.classList.add('stale');
    showConsole([], [], { ...error, hint: 'Edit the code or press Run to try again.' });
  }
}

function clearError() {
  if (!state.error) return;
  state.error = null;
  editor.setError(null);
  $('error-bar').hidden = true;
}

function showConsole(output, warnings, error) {
  const key = JSON.stringify([output, warnings, error && errorText(error), error?.hint]);
  if (key === state.consoleKey) return;
  state.consoleKey = key;
  const lines = $('console-lines');
  lines.replaceChildren();
  for (const text of output) {
    const line = document.createElement('div');
    line.className = 'console-line';
    line.textContent = text;
    lines.append(line);
  }
  for (const text of warnings) {
    const line = document.createElement('div');
    line.className = 'console-line warning';
    line.textContent = `warning: ${text}`;
    lines.append(line);
  }
  if (error) {
    const line = document.createElement('div');
    line.className = 'console-line error';
    if (error.line) {
      const link = document.createElement('a');
      link.textContent = `line ${error.line}`;
      link.onclick = () => editor.goTo(error.line, error.column);
      line.append('error at ', link, `: ${error.message}`);
    } else {
      line.append(`error: ${error.message}`);
    }
    if (error.hint) {
      const hint = document.createElement('div');
      hint.className = 'hint';
      hint.textContent = `hint: ${error.hint}`;
      line.append(hint);
    }
    lines.append(line);
  }
  $('console-empty').hidden = lines.childElementCount > 0;
  const badge = $('console-badge');
  const count = output.length + warnings.length + (error ? 1 : 0);
  badge.hidden = count === 0;
  badge.textContent = count > 99 ? '99+' : String(count);
  badge.classList.toggle('error', Boolean(error));
}

// Playback controls

function setPlaying(playing) {
  if (playing === state.playing) return;
  if (playing) state.clockStart = performance.now() - state.pausedAt * 1000;
  else state.pausedAt = time();
  state.playing = playing;
  state.lastFrameAt = 0;
  const button = $('play');
  button.classList.toggle('paused', !playing);
  button.title = playing ? 'Pause (Space)' : 'Play (Space)';
  button.setAttribute('aria-label', playing ? 'Pause' : 'Play');
}

$('play').addEventListener('click', () => setPlaying(!state.playing));
$('restart').addEventListener('click', () => {
  state.clockStart = performance.now();
  state.pausedAt = 0;
  state.frame = 0;
  state.needsFrame = true;
});
document.addEventListener('keydown', (e) => {
  const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement ||
    e.target instanceof HTMLSelectElement;
  if (e.key === ' ' && !typing && !(e.target instanceof HTMLButtonElement)) {
    e.preventDefault();
    setPlaying(!state.playing);
  } else if (e.key === 'Escape' && !$('docs').hidden) {
    toggleDocs(false);
  }
});

$('download').addEventListener('click', () => {
  canvas.toBlob((blob) => {
    if (!blob) return;
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = 'vello-playground.png';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }, 'image/png');
});

function updatePointer(event) {
  const rect = canvas.getBoundingClientRect();
  // Scripts see the pointer in scene units, which differ from CSS pixels when a fixed size from
  // a shared link is scaled to fit or uses another pixel ratio.
  const shown = state.shown;
  const units = shown && rect.width > 0 ? shown.width / shown.pixelRatio / rect.width : 1;
  state.pointer.x = (event.clientX - rect.left) * units;
  state.pointer.y = (event.clientY - rect.top) * units;
  state.pointer.down = (event.buttons & 1) === 1;
  if (state.inputs.interactive) state.needsFrame = true;
}
canvas.addEventListener('pointermove', updatePointer);
canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId);
  updatePointer(e);
});
canvas.addEventListener('pointerup', updatePointer);

new ResizeObserver(() => {
  if (state.fixedSize) layoutCanvas();
  else state.needsFrame = true;
}).observe(canvasArea);
matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener('change', () => {
  state.needsFrame = true;
});

// Examples

function setExamples(examples) {
  state.examples = examples;
  const select = $('examples');
  for (const [i, example] of examples.entries()) {
    select.add(new Option(example.name, String(i)));
  }
  if (!editor.value) {
    editor.value = examples[0].source;
    run();
  }
}

/** Replaces the editor's text as one undoable edit, and runs it. */
function replaceSource(source) {
  editor.input.focus();
  editor.input.select();
  editor.insert(source);
  editor.goTo(1);
  run();
  restartClock();
}

function restartClock() {
  state.clockStart = performance.now();
  state.pausedAt = 0;
  state.frame = 0;
}

$('examples').addEventListener('change', (e) => {
  const example = state.examples[Number(e.target.value)];
  e.target.selectedIndex = 0;
  if (!example || example.source === editor.value) return;
  replaceSource(example.source);
  toast(`Loaded “${example.name}”. Press Ctrl+Z to get your code back.`);
});

// Sharing

// A share link ends in `#scene=` and the scene, compressed with raw deflate and encoded as
// base64url. The scene is a little-endian u32 with the length of a JSON header, the header, and
// then the bytes of each image that the header lists, in order.

function toBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text) {
  return Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
}

async function pipe(blob, stream) {
  return new Uint8Array(await new Response(blob.stream().pipeThrough(stream)).arrayBuffer());
}

/** Encodes `scene` and the image `files` (`{ id, name, blob }`) that it draws. */
async function encodeScene(scene, files) {
  const header = new TextEncoder().encode(JSON.stringify({
    ...scene,
    images: files.map(({ id, name, blob }) => ({ id, name, type: blob.type, size: blob.size })),
  }));
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, header.length, true);
  const blob = new Blob([length, header, ...files.map((file) => file.blob)]);
  return toBase64Url(await pipe(blob, new CompressionStream('deflate-raw')));
}

async function decodeScene(encoded) {
  const bytes = await pipe(new Blob([fromBase64Url(encoded)]), new DecompressionStream('deflate-raw'));
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true);
  const scene = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + length)));
  if (scene.v !== SCENE_VERSION || typeof scene.code !== 'string') throw new Error('unsupported scene');
  let offset = 4 + length;
  const images = [];
  for (const { id, name, type, size } of Array.isArray(scene.images) ? scene.images : []) {
    const valid = Number.isSafeInteger(id) && id > 0 && Number.isSafeInteger(size) && size >= 0;
    if (!valid || offset + size > bytes.length) throw new Error('damaged image');
    const blob = new Blob([bytes.subarray(offset, offset + size)], { type: String(type) });
    images.push({ id, name: String(name), blob });
    offset += size;
  }
  return { ...scene, images };
}

/** Re-encodes an image as lossy WebP at the same size, or returns null if the browser can't. */
async function compressImage(image, quality) {
  const surface = new OffscreenCanvas(image.width, image.height);
  surface.getContext('2d').putImageData(new ImageData(image.rgba, image.width, image.height), 0, 0);
  const blob = await surface.convertToBlob({ type: 'image/webp', quality });
  return blob.type === 'image/webp' ? blob : null;
}

const listIds = (noun, ids) => `${noun}${ids.length > 1 ? 's' : ''} ${ids.join(', ')}`;

/**
 * Builds a link that reproduces the frame on screen, with the uploaded images it draws. Images
 * that would make the link too long are compressed, and then left out, which `notes` explains.
 */
async function shareLink() {
  const scene = { v: SCENE_VERSION, code: editor.value };
  const shown = state.shown;
  if (shown) {
    Object.assign(scene, {
      width: shown.width,
      height: shown.height,
      pixelRatio: shown.pixelRatio,
      time: shown.time,
      frame: shown.frame,
      mouse: [shown.mouseX, shown.mouseY, shown.mouseDown],
      paused: !state.playing,
    });
  }
  // Until the code in the editor has drawn a frame, the images it uses are unknown.
  const ids = state.usedImagesSource === editor.value ? state.usedImages : state.images.keys();
  let files = [...ids]
    .sort((a, b) => a - b)
    .map((id) => state.images.get(id))
    .filter((image) => image && !image.bundled)
    .map((image) => ({ id: image.id, name: image.name, blob: image.blob, image }));

  const base = `${location.origin}${location.pathname}#scene=`;
  let encoded = await encodeScene(scene, files);
  const fits = () => base.length + encoded.length <= MAX_LINK_LENGTH;
  const notes = [];
  if (!fits()) {
    for (const quality of [0.9, 0.75, 0.5]) {
      files = await Promise.all(files.map(async (file) => {
        const smaller = await compressImage(file.image, quality);
        return smaller && smaller.size < file.blob.size ? { ...file, blob: smaller } : file;
      }));
      encoded = await encodeScene(scene, files);
      if (fits()) break;
    }
    const dropped = [];
    while (!fits() && files.length > 0) {
      const largest = files.reduce((a, b) => (b.blob.size > a.blob.size ? b : a));
      files = files.filter((file) => file !== largest);
      dropped.push(largest.id);
      encoded = await encodeScene(scene, files);
    }
    const compressed = files.filter((file) => file.blob !== file.image.blob).map((file) => file.id);
    if (compressed.length) {
      notes.push(`${listIds('Image', compressed)} ${compressed.length > 1 ? 'were' : 'was'} compressed to fit, so pixels may differ slightly.`);
    }
    if (dropped.length) {
      notes.push(`${listIds('Image', dropped.sort((a, b) => a - b))} ${dropped.length > 1 ? 'are' : 'is'} too large to include.`);
    }
  }
  return { url: base + encoded, imageIds: files.map((file) => file.id), notes };
}

$('share').addEventListener('click', async () => {
  const { url, imageIds, notes } = await shareLink();
  history.replaceState(null, '', url);
  const size = url.length < 1024 ? `${url.length} characters` : `${Math.round(url.length / 1024)} KB`;
  const details = imageIds.length ? `${size}, with ${listIds('image', imageIds)}` : size;
  const note = notes.length ? ` ${notes.join(' ')}` : '';
  try {
    await navigator.clipboard.writeText(url);
    toast(`Link copied to the clipboard (${details}).${note}`);
  } catch {
    toast(`Copy the link from the address bar (${details}).${note}`);
  }
});

/** Reads the scene from the link that opened the page, if there is one. */
async function sharedScene() {
  const encoded = new URLSearchParams(location.hash.slice(1)).get('scene');
  if (!encoded) return null;
  try {
    return await decodeScene(encoded);
  } catch {
    toast('The shared link is damaged, so it could not be opened.');
    return null;
  }
}

/** Renders the next frames with the size, time, frame number and mouse of a shared scene. */
function applySharedInputs(scene) {
  const number = (value, fallback) => (Number.isFinite(value) ? value : fallback);
  const side = (value) => Number.isInteger(value) && value >= 1 && value <= MAX_SIDE;
  const ratio = Math.min(8, Math.max(0.1, number(scene.pixelRatio, 1)));
  const sized = side(scene.width) && side(scene.height);
  setFixedSize(sized ? { width: scene.width, height: scene.height, ratio } : null);
  const t = Math.max(0, number(scene.time, 0));
  setPlaying(scene.paused !== true);
  state.clockStart = performance.now() - t * 1000;
  state.pausedAt = t;
  state.frame = Math.min(2 ** 32 - 1, Math.max(0, Math.floor(number(scene.frame, 0))));
  if (Array.isArray(scene.mouse)) {
    const [x, y, down] = scene.mouse;
    state.pointer = { x: number(x, 0), y: number(y, 0), down: down === true };
  }
}

async function sameBytes(a, b) {
  if (!a || a.size !== b.size) return false;
  const [x, y] = await Promise.all([a.arrayBuffer(), b.arrayBuffer()]).then((buffers) =>
    buffers.map((buffer) => new Uint8Array(buffer)));
  return x.every((byte, i) => byte === y[i]);
}

/**
 * Adds the images of a shared scene with the IDs that its code uses. Stored images with those IDs
 * move to new IDs, so that nothing is lost.
 */
async function addSharedImages(images) {
  const moved = [];
  const failed = [];
  for (const image of images) state.nextImageId = Math.max(state.nextImageId, image.id + 1);
  for (const { id, name, blob } of images) {
    const existing = state.images.get(id);
    if (existing && (await sameBytes(existing.blob, blob))) continue;
    let decoded;
    try {
      decoded = await decodeImage(blob);
    } catch {
      failed.push(id);
      continue;
    }
    if (existing) {
      const newId = state.nextImageId++;
      state.images.delete(id);
      addImage({ ...existing, id: newId });
      imageDb.put({ id: newId, name: existing.name, blob: existing.blob });
      moved.push([id, newId]);
    }
    addImage({ id, name, ...decoded, blob, url: URL.createObjectURL(blob), bundled: false });
    imageDb.put({ id, name, blob });
  }
  return { moved, failed };
}

/** Opens a share link pasted into a page that is already open. */
window.addEventListener('hashchange', async () => {
  const scene = await sharedScene();
  if (!scene) return;
  const link = location.href;
  state.imagesLoaded = false;
  replaceSource(scene.code);
  history.replaceState(null, '', link);
  applySharedInputs(scene);
  try {
    toast(describeSharedScene(scene, await addSharedImages(scene.images)));
  } finally {
    state.imagesLoaded = true;
  }
});

function describeSharedScene(scene, { moved, failed }) {
  const details = [];
  if (state.fixedSize) details.push(`at ${state.fixedSize.width}×${state.fixedSize.height}`);
  if (!state.playing) details.push(`paused at ${state.pausedAt.toFixed(2)} s`);
  const ids = scene.images.map((image) => image.id).filter((id) => !failed.includes(id));
  if (ids.length) details.push(`with ${listIds('image', ids)}`);
  let message = `Opened a shared scene${details.length ? ` ${details.join(', ')}` : ''}.`;
  for (const [from, to] of moved) message += ` Your image ${from} moved to ID ${to}.`;
  if (failed.length) message += ` ${listIds('Image', failed)} could not be read.`;
  return message;
}

// Images

const imageDb = {
  db: null,
  async open() {
    if (!('indexedDB' in window)) return;
    this.db = await new Promise((resolve) => {
      const request = indexedDB.open('vello-playground', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('images', { keyPath: 'id' });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    });
  },
  async request(mode, use) {
    if (!this.db) return undefined;
    return new Promise((resolve) => {
      const request = use(this.db.transaction('images', mode).objectStore('images'));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(undefined);
    });
  },
  all() {
    return this.request('readonly', (store) => store.getAll());
  },
  put(record) {
    return this.request('readwrite', (store) => store.put(record));
  },
  delete(id) {
    return this.request('readwrite', (store) => store.delete(id));
  },
};

/** Decodes `blob` into straight-alpha RGBA, scaled down to fit in `MAX_IMAGE_SIDE`. */
async function decodeImage(blob) {
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const surface = new OffscreenCanvas(width, height);
  const ctx = surface.getContext('2d');
  ctx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  return { width, height, rgba: ctx.getImageData(0, 0, width, height).data, scaled: scale < 1 };
}

function addImage(image) {
  state.images.set(image.id, image);
  state.nextImageId = Math.max(state.nextImageId, image.id + 1);
  sendImage(image);
  renderImages();
  state.needsFrame = true;
}

async function uploadImages(files) {
  const added = [];
  for (const file of files) {
    if (!file.type.startsWith('image/')) continue;
    try {
      const decoded = await decodeImage(file);
      const id = state.nextImageId++;
      const name = file.name || `pasted-image-${id}.png`;
      addImage({ id, name, ...decoded, blob: file, url: URL.createObjectURL(file), bundled: false });
      imageDb.put({ id, name, blob: file });
      added.push(decoded.scaled ? `${id} (scaled to ${decoded.width}×${decoded.height})` : String(id));
    } catch (error) {
      toast(`${file.name || 'The image'} could not be read: ${error.message ?? error}`);
    }
  }
  if (added.length) {
    selectTab('images');
    toast(`Added image${added.length > 1 ? 's' : ''} with ID ${added.join(', ')}. Use it with Image::new(${added[0].split(' ')[0]}).`);
  }
}

function removeImage(id) {
  const image = state.images.get(id);
  if (!image || image.bundled) return;
  state.images.delete(id);
  URL.revokeObjectURL(image.url);
  imageDb.delete(id);
  if (state.workerReady) state.worker.postMessage({ type: 'removeImage', id });
  renderImages();
  state.needsFrame = true;
}

function imageSnippet(image) {
  return `ctx.draw_image(Image::new(${image.id}), (0.0, 0.0));`;
}

function renderImages() {
  const list = $('image-list');
  list.replaceChildren();
  for (const image of [...state.images.values()].sort((a, b) => a.id - b.id)) {
    const card = document.createElement('div');
    card.className = 'image-card';
    const thumb = document.createElement('img');
    thumb.src = image.url;
    thumb.alt = image.name;
    const title = document.createElement('div');
    title.className = 'image-title';
    title.innerHTML = `<span class="image-id" title="Image ID">ID ${image.id}</span>
      <span class="image-name"></span>
      <span class="image-size">${image.width}×${image.height}</span>`;
    title.querySelector('.image-name').textContent = image.bundled ? `${image.name} (bundled)` : image.name;
    const actions = document.createElement('div');
    actions.className = 'image-actions';
    const button = (label, onClick, help) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.title = help;
      b.onclick = onClick;
      actions.append(b);
    };
    button('Insert', () => editor.insert(imageSnippet(image)), 'Insert this snippet at the cursor');
    button('Copy ID', () => copy(`Image::new(${image.id})`), `Copy Image::new(${image.id})`);
    if (!image.bundled) button('Remove', () => removeImage(image.id), 'Remove this image');
    card.append(thumb, title, codeBlock(imageSnippet(image)), actions);
    list.append(card);
  }
  const badge = $('images-badge');
  badge.hidden = state.images.size === 0;
  badge.textContent = String(state.images.size);
}

async function loadImages() {
  try {
    const response = await fetch(BUNDLED_IMAGE.url);
    const blob = await response.blob();
    addImage({ ...BUNDLED_IMAGE, ...(await decodeImage(blob)), url: URL.createObjectURL(blob), bundled: true });
  } catch (error) {
    console.warn('the bundled image could not be loaded', error);
  }
  await imageDb.open();
  for (const record of (await imageDb.all()) ?? []) {
    try {
      addImage({
        id: record.id,
        name: record.name,
        ...(await decodeImage(record.blob)),
        blob: record.blob,
        url: URL.createObjectURL(record.blob),
        bundled: false,
      });
    } catch {
      imageDb.delete(record.id);
    }
  }
}

$('upload').addEventListener('change', (e) => {
  uploadImages([...e.target.files]);
  e.target.value = '';
});

let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes('Files');
window.addEventListener('dragenter', (e) => {
  if (!hasFiles(e)) return;
  dragDepth += 1;
  $('drop-hint').hidden = false;
});
window.addEventListener('dragleave', (e) => {
  if (!hasFiles(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) $('drop-hint').hidden = true;
});
window.addEventListener('dragover', (e) => {
  if (hasFiles(e)) e.preventDefault();
});
window.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  $('drop-hint').hidden = true;
  uploadImages([...e.dataTransfer.files]);
});
window.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/'));
  if (files.length === 0) return;
  e.preventDefault();
  uploadImages(files);
});

// Tabs

function selectTab(name) {
  for (const tab of ['console', 'images']) {
    $(`tab-${tab}`).setAttribute('aria-selected', String(tab === name));
    $(tab).hidden = tab !== name;
  }
}
$('tab-console').addEventListener('click', () => selectTab('console'));
$('tab-images').addEventListener('click', () => selectTab('images'));

// Docs

function buildDocs() {
  const content = $('docs-content');
  for (const section of DOCS) {
    const element = document.createElement('section');
    element.className = 'docs-section';
    element.dataset.search = `${section.title} ${section.text} ${section.code}`.toLowerCase();
    const heading = document.createElement('h2');
    heading.textContent = section.title;
    const text = document.createElement('p');
    text.innerHTML = section.text;
    const actions = document.createElement('div');
    actions.className = 'docs-actions';
    const button = (label, onClick, help) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.title = help;
      b.onclick = onClick;
      actions.append(b);
    };
    button('Try it', () => {
      replaceSource(section.code);
      toast('Press Ctrl+Z to get your code back.');
    }, 'Replace the code with this example');
    button('Insert', () => editor.insert(section.code), 'Insert at the cursor');
    button('Copy', () => copy(section.code), 'Copy to the clipboard');
    element.append(heading, text, codeBlock(section.code), actions);
    content.append(element);
  }
  $('docs-search').addEventListener('input', (e) => {
    const query = e.target.value.trim().toLowerCase();
    for (const element of content.children) {
      element.hidden = query !== '' && !element.dataset.search.includes(query);
    }
  });
}

function toggleDocs(open) {
  const docs = $('docs');
  docs.hidden = !open;
  $('docs-toggle').setAttribute('aria-expanded', String(open));
  if (open) $('docs-search').focus();
}
$('docs-toggle').addEventListener('click', () => toggleDocs($('docs').hidden));
$('docs-close').addEventListener('click', () => toggleDocs(false));

// Layout

function setupSplitter(splitter, property, measure, min, max) {
  const root = document.documentElement;
  const saved = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? '{}');
  if (saved[property]) root.style.setProperty(property, saved[property]);
  const save = () => {
    const layout = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? '{}');
    layout[property] = root.style.getPropertyValue(property);
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout));
  };
  const set = (fraction) => {
    root.style.setProperty(property, `${(Math.min(max, Math.max(min, fraction)) * 100).toFixed(2)}%`);
  };
  splitter.addEventListener('pointerdown', (e) => {
    splitter.setPointerCapture(e.pointerId);
    splitter.classList.add('dragging');
    const move = (event) => set(measure(event));
    const up = () => {
      splitter.classList.remove('dragging');
      splitter.removeEventListener('pointermove', move);
      splitter.removeEventListener('pointerup', up);
      save();
    };
    splitter.addEventListener('pointermove', move);
    splitter.addEventListener('pointerup', up);
  });
  splitter.addEventListener('keydown', (e) => {
    const step = { ArrowLeft: -0.02, ArrowUp: -0.02, ArrowRight: 0.02, ArrowDown: 0.02 }[e.key];
    if (!step) return;
    e.preventDefault();
    const current = parseFloat(getComputedStyle(root).getPropertyValue(property)) / 100;
    set(current + (property === '--panel-height' ? -step : step));
    save();
  });
}

setupSplitter($('splitter-x'), '--editor-width', (e) => {
  const rect = $('workspace').getBoundingClientRect();
  return (e.clientX - rect.left) / rect.width;
}, 0.2, 0.8);
setupSplitter($('splitter-y'), '--panel-height', (e) => {
  const rect = $('preview-pane').getBoundingClientRect();
  return (rect.bottom - e.clientY) / rect.height;
}, 0.1, 0.7);

// Misc

let toastTimer = 0;
function toast(message) {
  const element = $('toast');
  element.textContent = message;
  element.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    element.hidden = true;
  }, 4000);
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast(`Copied ${text.length > 40 ? 'to the clipboard' : text}`);
  } catch {
    toast('The clipboard is not available.');
  }
}

// Start

buildDocs();
renderImages();
const shared = await sharedScene();
const initial = shared?.code ?? localStorage.getItem(SOURCE_KEY) ?? '';
if (initial) {
  editor.value = initial;
  run();
}
if (shared) applySharedInputs(shared);
startWorker();
requestAnimationFrame(tick);
loadImages()
  .then(async () => {
    if (shared) toast(describeSharedScene(shared, await addSharedImages(shared.images)));
  })
  .finally(() => {
    state.imagesLoaded = true;
  });

// Exposed for automated tests of the page.
window.velloPlayground = { editor, state, run, replaceSource, uploadImages, selectTab };
