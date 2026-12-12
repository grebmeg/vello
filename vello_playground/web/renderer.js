// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

// Runs scenes in a worker (see worker.js), one frame at a time, and decodes images for it. The
// worker is replaced when it crashes or a frame takes too long, and the replacement gets the
// same resources.

/** A frame that takes longer than this is assumed to be stuck, and the worker is replaced. */
export const WATCHDOG_MS = 8000;
/** Uploaded images are scaled down to fit in this many pixels on each side. */
export const MAX_IMAGE_SIDE = 4096;
export const BUNDLED_IMAGE = { id: 0, name: 'splash-flower.jpg', url: 'splash-flower.jpg' };

/** Why a frame was not rendered: the worker crashed or was stopped while drawing it. */
export class RendererCrash extends Error {}

export class Renderer {
  /**
   * @param {object} callbacks - `onReady(examples)` each time a worker has loaded,
   *   `onCrash(message)` when a worker is replaced, and `onResourceError(id, message)` when a
   *   resource can't be added.
   */
  constructor({ onReady = () => {}, onCrash = () => {}, onResourceError = () => {} } = {}) {
    this.callbacks = { onReady, onCrash, onResourceError };
    /** @type {Map<number, {id, width, height, rgba: Uint8ClampedArray}>} */
    this.resources = new Map();
    this.queue = [];
    this.inFlight = null;
    this.seq = 0;
    this.examples = [];
    this.start();
  }

  /** Whether the worker has loaded and can render. */
  get ready() {
    return this.workerReady;
  }

  /**
   * Renders one frame of `inputs` (`{source, width, height, pixelRatio, time, frame, mouseX,
   * mouseY, mouseDown}`). Frames are rendered in the order they are requested.
   *
   * @returns {Promise<{result, pixels: ArrayBuffer | null, width, height, scriptMs, renderMs}>}
   *   which rejects with a {@link RendererCrash} if the worker is replaced while drawing it.
   */
  render(inputs) {
    return new Promise((resolve, reject) => {
      this.queue.push({ inputs, resolve, reject });
      this.pump();
    });
  }

  /** Adds or replaces an image; `rgba` holds unpremultiplied RGBA8 pixels. */
  setImage(image) {
    this.resources.set(image.id, image);
    this.sendImage(image);
  }

  removeResource(id) {
    this.resources.delete(id);
    if (this.workerReady) this.worker.postMessage({ type: 'removeResource', id });
  }

  start() {
    const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    this.worker = worker;
    this.workerReady = false;
    worker.onmessage = (event) => this.onMessage(worker, event.data);
    worker.onerror = (event) => {
      event.preventDefault();
      this.replace(`the renderer stopped: ${event.message || 'unknown error'}`);
    };
  }

  replace(message) {
    this.worker.terminate();
    const crashed = this.inFlight;
    this.inFlight = null;
    if (crashed) {
      clearTimeout(crashed.watchdog);
      crashed.reject(new RendererCrash(message));
    }
    this.callbacks.onCrash(message);
    this.start();
  }

  onMessage(worker, message) {
    if (worker !== this.worker) return;
    switch (message.type) {
      case 'ready':
        this.workerReady = true;
        this.examples = message.examples;
        for (const image of this.resources.values()) this.sendImage(image);
        this.callbacks.onReady(message.examples);
        this.pump();
        break;
      case 'image':
        if (message.error) this.callbacks.onResourceError(message.id, message.error);
        break;
      case 'frame':
        this.onFrame(message);
        break;
      case 'crash':
        this.replace(`the renderer crashed: ${message.message}`);
        break;
    }
  }

  sendImage(image) {
    if (!this.workerReady) return;
    const rgba = image.rgba.slice().buffer;
    this.worker.postMessage({ type: 'image', id: image.id, width: image.width, height: image.height, rgba }, [rgba]);
  }

  pump() {
    if (!this.workerReady || this.inFlight || this.queue.length === 0) return;
    const request = this.queue.shift();
    request.seq = ++this.seq;
    request.watchdog = setTimeout(
      () => this.replace(`the scene took longer than ${WATCHDOG_MS / 1000} s to draw, so it was stopped`),
      WATCHDOG_MS,
    );
    this.inFlight = request;
    this.worker.postMessage({ type: 'frame', seq: request.seq, ...request.inputs });
  }

  onFrame({ seq, result, pixels, width, height, scriptMs, renderMs }) {
    const request = this.inFlight;
    if (!request || seq !== request.seq) return;
    clearTimeout(request.watchdog);
    this.inFlight = null;
    request.resolve({ result, pixels: pixels ?? null, width, height, scriptMs, renderMs });
    this.pump();
  }
}

export /** Decodes `blob` into straight-alpha RGBA, scaled down to fit in `MAX_IMAGE_SIDE`. */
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
