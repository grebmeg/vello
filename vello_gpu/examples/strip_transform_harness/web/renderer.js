// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

// WebGL2 rendering of the cached artifacts, of the reference strips, and of their comparison.
//
// Both renderers draw into their own RGBA8 frame with row 0 at the top, so that the frames can be
// read back and compared byte for byte.

/** Coverage strategies of the cached renderer, indexed by the shader's `MODE`. */
export const STRATEGIES = ['curves', 'nearest', 'bilinear'];

/** What the reference renderer rasterizes, indexed by the `source` of `Harness.build_reference`. */
export const REFERENCES = ['path', 'fine', 'curves'];

/** Display modes of `Renderer.present`. */
export const DISPLAYS = ['cached', 'reference', 'split', 'diff', 'cost'];

/** The number of texel fetches per pixel at which the `cost` display saturates. */
export const COST_SCALE = 64;

const SHADERS = ['cached.vert', 'cached.frag', 'reference.vert', 'reference.frag', 'present.vert', 'present.frag'];

// Fields of a draw entry. See `Scene::draws` in `src/scene.rs`.
const DRAW = {
    object: 0,
    rows: 1,
    strips: 2,
    alphas: 3,
    gridRows: 4,
    firstQuad: 5,
    quads: 6,
    curves: 7,
    lists: 8,
    firstLevel: 9,
    levels: 10,
    width: 11,
    height: 12,
    scale: 13,
    originX: 14,
    originY: 15,
    x: 16,
    y: 17,
    color: 18,
    evenOdd: 22,
};

// Fields of a level entry. See `Scene::levels` in `src/scene.rs`.
const LEVEL = {
    firstQuad: 0,
    quads: 1,
    tile: 2,
    minZoom: 3,
};

// Side length of a tile of the strips, in reference pixels.
const TILE = 4;
const QUAD_BYTES = 16;
// Quads are drawn as two triangles each.
const QUAD_VERTICES = 6;
// See `curves::DEVIATION_SCALE` and `curves::SQRT_BEND_SCALE` in `src/curves.rs`.
const DEVIATION_SCALE = 16384;
const SQRT_BEND_SCALE = 200;
// The scale of the count of band fragments in the first channel of the cost frame. See `COST_BAND`
// in `shaders/cached.frag.glsl`.
const COST_BAND = 4096;

function compile(gl, type, source, defines) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, `#version 300 es\n${defines}\n#line 1\n${source}`);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        throw new Error(`Shader failed to compile:\n${gl.getShaderInfoLog(shader)}`);
    }
    return shader;
}

function link(gl, vertex, fragment, defines = '') {
    const program = gl.createProgram();
    gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, vertex, defines));
    gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, fragment, defines));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        throw new Error(`Program failed to link:\n${gl.getProgramInfoLog(program)}`);
    }
    const uniforms = {};
    const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < count; i++) {
        const { name } = gl.getActiveUniform(program, i);
        uniforms[name] = gl.getUniformLocation(program, name);
    }
    return { program, uniforms };
}

/** A data texture of `RGBA32UI` texels, `width` texels wide, that grows as needed. */
class DataTexture {
    constructor(gl, width) {
        this.gl = gl;
        this.width = width;
        this.capacity = 0;
        this.texture = this.createTexture();
    }

    createTexture() {
        const gl = this.gl;
        const texture = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        return texture;
    }

    /**
     * Makes room for `rows` rows. With `keep`, the contents are copied on the GPU when the
     * texture has to grow; otherwise they are discarded.
     */
    reserve(rows, keep = false) {
        if (rows <= this.capacity) {
            return;
        }
        const gl = this.gl;
        const limit = gl.getParameter(gl.MAX_TEXTURE_SIZE);
        if (rows > limit) {
            throw new Error(`The data needs ${rows} texture rows, but this device supports only ${limit}.`);
        }
        const capacity = Math.min(Math.max(64, 2 ** Math.ceil(Math.log2(rows))), limit);
        const texture = this.createTexture();
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32UI, this.width, capacity, 0, gl.RGBA_INTEGER, gl.UNSIGNED_INT, null);
        if (keep && this.capacity > 0) {
            const framebuffer = gl.createFramebuffer();
            gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.texture, 0);
            gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, this.width, this.capacity);
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            gl.deleteFramebuffer(framebuffer);
        }
        gl.deleteTexture(this.texture);
        this.texture = texture;
        this.capacity = capacity;
    }

    /** Uploads the words of consecutive texels, starting at texel `first`. */
    upload(first, words) {
        const gl = this.gl;
        const total = words.length / 4;
        gl.bindTexture(gl.TEXTURE_2D, this.texture);
        for (let done = 0; done < total; ) {
            const x = (first + done) % this.width;
            const y = Math.floor((first + done) / this.width);
            const remaining = total - done;
            // As many whole rows as there are, or else the part of one row.
            const whole = x === 0 && remaining >= this.width;
            const columns = whole ? this.width : Math.min(this.width - x, remaining);
            const rows = whole ? Math.floor(remaining / this.width) : 1;
            const part = words.subarray(done * 4, (done + columns * rows) * 4);
            gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, columns, rows, gl.RGBA_INTEGER, gl.UNSIGNED_INT, part);
            done += columns * rows;
        }
    }
}

/** A render target: RGBA8, or RGBA32F with `float`. */
class Frame {
    constructor(gl, float = false) {
        this.gl = gl;
        this.float = float;
        this.texture = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, this.texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        this.framebuffer = gl.createFramebuffer();
        this.pixels = float ? new Float32Array(0) : new Uint8Array(0);
        this.pixel = float ? new Float32Array(4) : new Uint8Array(4);
    }

    resize(width, height) {
        const gl = this.gl;
        gl.bindTexture(gl.TEXTURE_2D, this.texture);
        if (this.float) {
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, width, height, 0, gl.RGBA, gl.FLOAT, null);
        } else {
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.texture, 0);
        this.pixels = new this.pixels.constructor(width * height * 4);
    }

    /** Reads the frame into `this.pixels`, top row first. */
    read(width, height) {
        const gl = this.gl;
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
        gl.readPixels(0, 0, width, height, gl.RGBA, this.float ? gl.FLOAT : gl.UNSIGNED_BYTE, this.pixels);
        return this.pixels;
    }

    /** Returns once the GPU has drawn everything that was submitted for the frame. */
    finish() {
        const gl = this.gl;
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
        // Unlike `gl.finish()`, a readback cannot return before the frame is complete.
        gl.readPixels(0, 0, 1, 1, gl.RGBA, this.float ? gl.FLOAT : gl.UNSIGNED_BYTE, this.pixel);
    }
}

/**
 * Measures the time the GPU spends on draw calls with `EXT_disjoint_timer_query_webgl2`, where
 * the browser has it. Results arrive a few frames later.
 */
class GpuTimer {
    constructor(gl) {
        this.gl = gl;
        this.extension = gl.getExtension('EXT_disjoint_timer_query_webgl2');
        this.pending = [];
    }

    get available() {
        return this.extension !== null;
    }

    /**
     * Runs `draw` and returns a promise of the GPU time it took in milliseconds, or of `null`
     * when that cannot be measured. The promise settles during a later `poll`.
     */
    measure(draw) {
        if (!this.extension) {
            draw();
            return Promise.resolve(null);
        }
        const gl = this.gl;
        const query = gl.createQuery();
        gl.beginQuery(this.extension.TIME_ELAPSED_EXT, query);
        draw();
        gl.endQuery(this.extension.TIME_ELAPSED_EXT);
        return new Promise((resolve) => this.pending.push({ query, resolve, polls: 0 }));
    }

    /** Settles the measurements whose results have arrived. Call from a later task than `measure`. */
    poll() {
        if (this.pending.length === 0) {
            return;
        }
        const gl = this.gl;
        const disjoint = gl.getParameter(this.extension.GPU_DISJOINT_EXT);
        this.pending = this.pending.filter((entry) => {
            const available = gl.getQueryParameter(entry.query, gl.QUERY_RESULT_AVAILABLE);
            // A result that never arrives must not hold up whoever waits for it.
            if (!available && !disjoint && ++entry.polls < 600) {
                return true;
            }
            entry.resolve(available && !disjoint ? gl.getQueryParameter(entry.query, gl.QUERY_RESULT) / 1e6 : null);
            gl.deleteQuery(entry.query);
            return false;
        });
    }
}

export class Renderer {
    /** Fetches the shaders and creates a renderer for `canvas`. */
    static async create(canvas, dataWidth, drawStride, levelStride) {
        const sources = {};
        await Promise.all(
            SHADERS.map(async (name) => {
                const response = await fetch(`shaders/${name}.glsl`);
                if (!response.ok) {
                    throw new Error(`Could not load shaders/${name}.glsl`);
                }
                sources[name] = await response.text();
            }),
        );
        return new Renderer(canvas, sources, dataWidth, drawStride, levelStride);
    }

    constructor(canvas, sources, dataWidth, drawStride, levelStride) {
        const gl = canvas.getContext('webgl2', {
            alpha: false,
            antialias: false,
            depth: false,
            stencil: false,
            preserveDrawingBuffer: true,
        });
        if (!gl) {
            throw new Error('WebGL2 is not available.');
        }
        this.gl = gl;
        this.canvas = canvas;
        this.drawStride = drawStride;
        this.levelStride = levelStride;
        this.width = 0;
        this.height = 0;
        this.background = [1, 1, 1, 1];

        this.cachedPrograms = STRATEGIES.map((_, mode) =>
            link(gl, sources['cached.vert'], sources['cached.frag'], `#define MODE ${mode}`),
        );
        // The same shaders, writing how much work each fragment did instead of its color.
        this.costPrograms = STRATEGIES.map((_, mode) =>
            link(gl, sources['cached.vert'], sources['cached.frag'], `#define MODE ${mode}\n#define COST 1`),
        );
        this.referenceProgram = link(gl, sources['reference.vert'], sources['reference.frag']);
        this.presentProgram = link(gl, sources['present.vert'], sources['present.frag']);

        this.heap = new DataTexture(gl, dataWidth);
        // One texel per quad. The vertex shaders read their quad from a texture by vertex index,
        // rather than as an instance attribute: software renderers such as SwiftShader take
        // longer per instance than for all of its fragments, which would hide what the fragment
        // shaders cost.
        this.quads = new DataTexture(gl, dataWidth);
        this.referenceStrips = new DataTexture(gl, dataWidth);
        this.referenceAlphas = new DataTexture(gl, dataWidth);
        this.cached = new Frame(gl);
        this.reference = new Frame(gl);
        // Counting work needs a render target that can hold more than 255 per pixel.
        this.cost = gl.getExtension('EXT_color_buffer_float') ? new Frame(gl, true) : null;
        this.timer = new GpuTimer(gl);

        // No shader takes vertex attributes.
        this.emptyArray = gl.createVertexArray();

        this.draws = new Float64Array(0);
        this.levels = new Float64Array(0);
        gl.disable(gl.DEPTH_TEST);
        // Premultiplied source-over.
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    }

    /** Sets the size of the frames, in device pixels. */
    resize(width, height) {
        if (width === this.width && height === this.height) {
            return;
        }
        this.width = width;
        this.height = height;
        this.canvas.width = width;
        this.canvas.height = height;
        this.cached.resize(width, height);
        this.reference.resize(width, height);
        this.cost?.resize(width, height);
    }

    /**
     * Uploads what changed in the scene's artifacts. Returns the number of bytes uploaded, which
     * is zero unless objects were added or removed. An added object uploads its own data only.
     */
    syncScene(harness) {
        let bytes = 0;
        const firstTexel = harness.dirty_texel();
        if (firstTexel >= 0) {
            const firstQuad = harness.dirty_quad();
            const words = harness.heap_from(firstTexel);
            const quads = new Uint32Array(harness.quads_from(firstQuad).buffer);
            harness.mark_uploaded();
            this.heap.reserve(harness.heap_rows(), true);
            this.heap.upload(firstTexel, words);
            this.quads.reserve(Math.ceil((firstQuad * QUAD_BYTES + quads.byteLength) / (this.quads.width * QUAD_BYTES)), true);
            this.quads.upload(firstQuad, quads);
            bytes = words.byteLength + quads.byteLength;
        }
        this.draws = harness.draws();
        this.levels = harness.levels();
        return bytes;
    }

    beginFrame(frame) {
        const gl = this.gl;
        gl.bindFramebuffer(gl.FRAMEBUFFER, frame.framebuffer);
        gl.viewport(0, 0, this.width, this.height);
        gl.clearColor(...this.background);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.enable(gl.BLEND);
    }

    /**
     * Draws the artifacts under `view`, which maps world coordinates to device pixels as
     * `p * view.scale + (view.x, view.y)`. Nothing is uploaded: the view only sets uniforms and
     * selects which of an artifact's quads are drawn. `tolerance` is how closely the `curves`
     * strategy flattens curves, in device pixels. Returns what `drawArtifacts` returns.
     */
    renderCached(view, strategy, tolerance, showQuads) {
        this.beginFrame(this.cached);
        const program = this.cachedPrograms[STRATEGIES.indexOf(strategy)];
        return this.drawArtifacts(program, view, strategy, tolerance, showQuads);
    }

    /**
     * Draws the artifacts like `renderCached`, but counts the work of every fragment instead of
     * computing its color. Returns the totals over the frame: fragments shaded, those of them
     * that are not fully covered by their quad (`band`), curves visited, line pieces integrated
     * and texels fetched. Returns `null` where float render targets are not supported.
     */
    renderCost(view, strategy, tolerance) {
        if (!this.cost) {
            return null;
        }
        const gl = this.gl;
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.cost.framebuffer);
        gl.viewport(0, 0, this.width, this.height);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.enable(gl.BLEND);
        // Overlapping layers add up.
        gl.blendFunc(gl.ONE, gl.ONE);
        this.drawArtifacts(this.costPrograms[STRATEGIES.indexOf(strategy)], view, strategy, tolerance, false);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        const pixels = this.cost.read(this.width, this.height);
        const totals = { fragments: 0, band: 0, curves: 0, pieces: 0, fetches: 0 };
        for (let i = 0; i < pixels.length; i += 4) {
            const band = Math.floor(pixels[i] / COST_BAND);
            totals.band += band;
            totals.fragments += pixels[i] - band * COST_BAND;
            totals.curves += pixels[i + 1];
            totals.pieces += pixels[i + 2];
            totals.fetches += pixels[i + 3];
        }
        return totals;
    }

    /**
     * Draws the artifacts with a program of the cached renderer. Returns the number of quads
     * drawn, and the smallest and largest size, in device pixels, of the tiles of the levels of
     * the curve index that were drawn. Both are zero if no level with a tile grid was drawn.
     */
    drawArtifacts({ program, uniforms }, view, strategy, tolerance, showQuads) {
        const gl = this.gl;
        gl.useProgram(program);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, this.quads.texture);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.heap.texture);
        gl.uniform1i(uniforms.u_data, 0);
        gl.uniform1i(uniforms.u_quads, 1);
        gl.uniform2f(uniforms.u_viewport, this.width, this.height);
        gl.uniform1i(uniforms.u_show_quads, showQuads ? 1 : 0);
        gl.bindVertexArray(this.emptyArray);

        const drawn = { quads: 0, minTile: 0, maxTile: 0 };
        const draws = this.draws;
        for (let i = 0; i < draws.length; i += this.drawStride) {
            // Reference space to device pixels.
            const zoom = view.scale / draws[i + DRAW.scale];
            const offsetX = view.x + view.scale * draws[i + DRAW.x] + zoom * draws[i + DRAW.originX];
            const offsetY = view.y + view.scale * draws[i + DRAW.y] + zoom * draws[i + DRAW.originY];
            // The path is inside the artifact, so it covers no pixel further than one pixel away
            // from it, whatever the quads of its tiles reach.
            const right = offsetX + zoom * draws[i + DRAW.width];
            const bottom = offsetY + zoom * draws[i + DRAW.height];
            if (right < -1 || bottom < -1 || offsetX > this.width + 1 || offsetY > this.height + 1) {
                continue;
            }
            let firstQuad = draws[i + DRAW.firstQuad];
            let quads = draws[i + DRAW.quads];
            let tile = [TILE, TILE];
            let expand = 0;
            if (strategy === 'curves') {
                // The first level that may be drawn at this zoom, or the last one, which has all
                // curves in one tile. `curves::level_for` in `src/curves.rs` has the same rule.
                const first = draws[i + DRAW.firstLevel] * this.levelStride;
                const last = first + (draws[i + DRAW.levels] - 1) * this.levelStride;
                let level = first;
                while (level < last && zoom < this.levels[level + LEVEL.minZoom]) {
                    level += this.levelStride;
                }
                firstQuad = this.levels[level + LEVEL.firstQuad];
                quads = this.levels[level + LEVEL.quads];
                const size = this.levels[level + LEVEL.tile];
                if (size === 0) {
                    // The single quad that stands for the whole artifact.
                    tile = [draws[i + DRAW.width], draws[i + DRAW.height]];
                    expand = 1;
                } else {
                    tile = [size, size];
                    drawn.minTile = Math.min(drawn.minTile || Infinity, size * zoom);
                    drawn.maxTile = Math.max(drawn.maxTile, size * zoom);
                }
            }
            if (quads === 0) {
                continue;
            }
            drawn.quads += quads;
            gl.uniform1f(uniforms.u_zoom, zoom);
            // The same value as `curves::sqrt_detail` in `src/curves.rs`.
            gl.uniform1f(uniforms.u_sqrt_detail, Math.sqrt(zoom / (4 * tolerance)) / SQRT_BEND_SCALE);
            gl.uniform1f(uniforms.u_deviation, zoom / DEVIATION_SCALE);
            gl.uniform2f(uniforms.u_offset, offsetX, offsetY);
            gl.uniform2f(uniforms.u_tile, tile[0], tile[1]);
            gl.uniform1f(uniforms.u_expand, expand);
            gl.uniform3i(uniforms.u_strips, draws[i + DRAW.rows], draws[i + DRAW.strips], draws[i + DRAW.alphas]);
            gl.uniform1i(uniforms.u_rows, draws[i + DRAW.gridRows]);
            gl.uniform2i(uniforms.u_curves, draws[i + DRAW.curves], draws[i + DRAW.lists]);
            gl.uniform4f(
                uniforms.u_color,
                draws[i + DRAW.color] / 255,
                draws[i + DRAW.color + 1] / 255,
                draws[i + DRAW.color + 2] / 255,
                draws[i + DRAW.color + 3] / 255,
            );
            gl.uniform1i(uniforms.u_even_odd, draws[i + DRAW.evenOdd]);
            gl.uniform1i(uniforms.u_first_quad, firstQuad);
            gl.drawArrays(gl.TRIANGLES, 0, quads * QUAD_VERTICES);
        }
        gl.bindVertexArray(null);
        return drawn;
    }

    /**
     * Generates strips for `view` on the CPU, uploads and draws them. Returns what
     * `generateStrips` returns.
     */
    renderReference(harness, view, source, tolerance) {
        const strips = this.generateStrips(harness, view, source, tolerance);
        this.drawStrips(strips.instances, strips.alphas);
        return strips;
    }

    /**
     * Generates strips for `view` on the CPU. Returns the time that took, what `drawStrips`
     * needs to upload and draw them, the number of bytes that uploads, and how many fragments
     * and texel fetches drawing them takes.
     */
    generateStrips(harness, view, source, tolerance) {
        const start = performance.now();
        const sourceIndex = REFERENCES.indexOf(source);
        harness.build_reference(view.x, view.y, view.scale, this.width, this.height, sourceIndex, tolerance);
        const instances = harness.reference_instances();
        const alphas = harness.reference_alphas();
        const milliseconds = performance.now() - start;
        // The coverage is padded to at least one texture row, even when there is nothing to draw.
        const bytes = instances.length > 0 ? instances.byteLength + alphas.byteLength : 0;
        // Strips are four pixels high. Only those with coverage fetch a texel per fragment.
        let fragments = 0;
        let fetches = 0;
        for (let i = 0; i < instances.length; i += 4) {
            const pixels = (instances[i + 1] & 0xffff) * TILE;
            fragments += pixels;
            fetches += instances[i + 1] >> 16 ? pixels : 0;
        }
        return { milliseconds, bytes, strips: instances.length / 4, fragments, fetches, instances, alphas };
    }

    /** Uploads the strips of a frame and draws them, as Vello GPU does every frame. */
    drawStrips(instances, alphas) {
        const gl = this.gl;
        this.referenceAlphas.reserve(alphas.length / (this.referenceAlphas.width * 4));
        this.referenceAlphas.upload(0, alphas);
        this.referenceStrips.reserve(Math.ceil(instances.length / (this.referenceStrips.width * 4)));
        this.referenceStrips.upload(0, instances);

        const { program, uniforms } = this.referenceProgram;
        this.beginFrame(this.reference);
        gl.useProgram(program);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, this.referenceStrips.texture);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.referenceAlphas.texture);
        gl.uniform1i(uniforms.u_alphas, 0);
        gl.uniform1i(uniforms.u_strips, 1);
        gl.uniform2f(uniforms.u_viewport, this.width, this.height);
        gl.bindVertexArray(this.emptyArray);
        gl.drawArrays(gl.TRIANGLES, 0, (instances.length / 4) * QUAD_VERTICES);
        gl.bindVertexArray(null);
    }

    /**
     * Times `draw`, which renders into `frame`, by the clock: the mean over `repeats` runs of
     * the time until the GPU is done (`wall`), and of the part of it that the page spent
     * submitting the draw calls (`submit`), in milliseconds. `gpu` is a promise of the time the
     * GPU itself reports, or of `null`; it settles during a later `timer.poll()`.
     */
    time(frame, draw, repeats = 1) {
        frame.finish();
        let submitted;
        const start = performance.now();
        const gpu = this.timer.measure(() => {
            for (let i = 0; i < repeats; i++) {
                draw();
            }
            submitted = performance.now();
        });
        frame.finish();
        const end = performance.now();
        return {
            wall: (end - start) / repeats,
            submit: (submitted - start) / repeats,
            gpu: gpu.then((milliseconds) => (milliseconds === null ? null : milliseconds / repeats)),
        };
    }

    /** Shows the frames on the canvas. `split` is in device pixels from the left. */
    present(display, split, gain) {
        const gl = this.gl;
        const { program, uniforms } = this.presentProgram;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, this.width, this.height);
        gl.disable(gl.BLEND);
        gl.useProgram(program);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.cached.texture);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, this.reference.texture);
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, this.cost ? this.cost.texture : null);
        gl.uniform1i(uniforms.u_cached, 0);
        gl.uniform1i(uniforms.u_reference, 1);
        gl.uniform1i(uniforms.u_cost, 2);
        gl.uniform1f(uniforms.u_cost_scale, COST_SCALE);
        gl.uniform1i(uniforms.u_mode, DISPLAYS.indexOf(display));
        gl.uniform1f(uniforms.u_split, split);
        gl.uniform1f(uniforms.u_gain, gain);
        gl.uniform1i(uniforms.u_height, this.height);
        gl.bindVertexArray(this.emptyArray);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.bindVertexArray(null);
        gl.activeTexture(gl.TEXTURE0);
    }

    /** Reads back the reference frame as RGBA8, top row first. The buffer is reused. */
    readReference() {
        return this.reference.read(this.width, this.height);
    }

    /** Reads back both frames as RGBA8, top row first. The buffers are reused. */
    readFrames() {
        return {
            cached: this.cached.read(this.width, this.height),
            reference: this.reference.read(this.width, this.height),
        };
    }
}
