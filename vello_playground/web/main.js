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
  /** @type {Map<number, {id, name, width, height, rgba: Uint8ClampedArray, url, bundled}>} */
  images: new Map(),
  nextImageId: 1,
  fps: 0,
  lastFrameAt: 0,
  consoleKey: '',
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
  const seq = ++state.seq;
  state.inFlight = {
    seq,
    watchdog: setTimeout(
      () => replaceWorker(`the scene took longer than ${WATCHDOG_MS / 1000} s to draw, so it was stopped`),
      WATCHDOG_MS,
    ),
  };
  state.worker.postMessage({
    type: 'frame',
    seq,
    source: state.runSource,
    width,
    height,
    pixelRatio: ratio,
    time: time(),
    frame: state.frame,
    mouseX: state.pointer.x,
    mouseY: state.pointer.y,
    mouseDown: state.pointer.down,
  });
}

function onFrame({ seq, result, pixels, width, height, scriptMs, renderMs }) {
  if (!state.inFlight || seq !== state.inFlight.seq) return;
  clearTimeout(state.inFlight.watchdog);
  state.inFlight = null;
  state.inputs = { animated: result.animated, interactive: result.interactive };

  if (result.ok) {
    state.frame += 1;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const ratio = window.devicePixelRatio || 1;
    canvas.style.width = `${width / ratio}px`;
    canvas.style.height = `${height / ratio}px`;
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
  state.pointer.x = event.clientX - rect.left;
  state.pointer.y = event.clientY - rect.top;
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
  state.needsFrame = true;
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

async function encodeSource(source) {
  const bytes = new TextEncoder().encode(source);
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
  let binary = '';
  for (const byte of compressed) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function decodeSource(encoded) {
  const binary = atob(encoded.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Response(stream).text();
}

$('share').addEventListener('click', async () => {
  const url = `${location.origin}${location.pathname}#code=${await encodeSource(editor.value)}`;
  history.replaceState(null, '', url);
  const usesUploads = [...state.images.values()].some((image) => !image.bundled);
  const note = usesUploads ? ' Uploaded images are not included.' : '';
  try {
    await navigator.clipboard.writeText(url);
    toast(`Link copied to the clipboard.${note}`);
  } catch {
    toast(`Copy the link from the address bar.${note}`);
  }
});

async function initialSource() {
  const code = new URLSearchParams(location.hash.slice(1)).get('code');
  if (code) {
    try {
      return await decodeSource(code);
    } catch {
      toast('The shared link is damaged, so your last code was opened instead.');
    }
  }
  return localStorage.getItem(SOURCE_KEY) ?? '';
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
      addImage({ id, name, ...decoded, url: URL.createObjectURL(file), bundled: false });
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
      addImage({ id: record.id, name: record.name, ...(await decodeImage(record.blob)), url: URL.createObjectURL(record.blob), bundled: false });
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
const initial = await initialSource();
if (initial) {
  editor.value = initial;
  run();
}
startWorker();
requestAnimationFrame(tick);
loadImages().finally(() => {
  state.imagesLoaded = true;
});

// Exposed for automated tests of the page.
window.velloPlayground = { editor, state, run, replaceSource, uploadImages, selectTab };
