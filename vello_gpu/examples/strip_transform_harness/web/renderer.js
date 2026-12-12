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
export const DISPLAYS = ['cached', 'reference', 'split', 'diff'];

const SHADERS = ['cached.vert', 'cached.frag', 'reference.vert', 'reference.frag', 'present.vert', 'present.frag'];

// Fields of a draw entry. See `Scene::draws` in `src/scene.rs`.
const DRAW = {
    object: 0,
    rows: 1,
    strips: 2,
    alphas: 3,
    gridRows: 4,
    firstQuad: 5,
    bandQuads: 6,
    fillQuads: 7,
    curves: 8,
    lists: 9,
    tiles: 10,
    firstLevel: 11,
    levels: 12,
    width: 13,
    height: 14,
    scale: 15,
    originX: 16,
    originY: 17,
    x: 18,
    y: 19,
    color: 20,
    evenOdd: 24,
};

// Side length of a tile of the strips, and of the finest level of the curve index, in reference
// pixels.
const TILE = 4;
const QUAD_BYTES = 16;

/**
 * The level of an artifact's curve index to draw at `zoom` screen pixels per reference pixel:
 * the one whose pixels are at most as large as screen pixels, or the last one, which has all
 * curves in one tile. `curves::level_for` in `src/curves.rs` has the same rule.
 */
export function levelFor(zoom, levels) {
    const level = zoom >= 1 ? 0 : Math.ceil(-Math.log2(zoom) - 1e-9);
    return Math.min(level, levels - 1);
}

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

/** A vertex buffer that grows without losing its contents. */
class GrowableBuffer {
    constructor(gl) {
        this.gl = gl;
        this.capacity = 0;
        this.buffer = gl.createBuffer();
    }

    /** Makes room for `bytes` bytes. The contents are copied on the GPU when the buffer has to grow. */
    reserve(bytes) {
        if (bytes <= this.capacity) {
            return;
        }
        const gl = this.gl;
        const capacity = Math.max(4096, 2 ** Math.ceil(Math.log2(bytes)));
        const buffer = gl.createBuffer();
        gl.bindBuffer(gl.COPY_WRITE_BUFFER, buffer);
        gl.bufferData(gl.COPY_WRITE_BUFFER, capacity, gl.STATIC_DRAW);
        if (this.capacity > 0) {
            gl.bindBuffer(gl.COPY_READ_BUFFER, this.buffer);
            gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, 0, 0, this.capacity);
            gl.bindBuffer(gl.COPY_READ_BUFFER, null);
        }
        gl.bindBuffer(gl.COPY_WRITE_BUFFER, null);
        gl.deleteBuffer(this.buffer);
        this.buffer = buffer;
        this.capacity = capacity;
    }
}

/** An RGBA8 render target. */
class Frame {
    constructor(gl) {
        this.gl = gl;
        this.texture = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, this.texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        this.framebuffer = gl.createFramebuffer();
        this.pixels = new Uint8Array(0);
    }

    resize(width, height) {
        const gl = this.gl;
        gl.bindTexture(gl.TEXTURE_2D, this.texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.texture, 0);
        this.pixels = new Uint8Array(width * height * 4);
    }

    /** Reads the frame into `this.pixels`, top row first. */
    read(width, height) {
        const gl = this.gl;
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, this.pixels);
        return this.pixels;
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
        this.referenceProgram = link(gl, sources['reference.vert'], sources['reference.frag']);
        this.presentProgram = link(gl, sources['present.vert'], sources['present.frag']);

        this.heap = new DataTexture(gl, dataWidth);
        this.referenceAlphas = new DataTexture(gl, dataWidth);
        this.cached = new Frame(gl);
        this.reference = new Frame(gl);

        this.quads = new GrowableBuffer(gl);
        this.quadArray = gl.createVertexArray();
        gl.bindVertexArray(this.quadArray);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribDivisor(0, 1);

        this.stripBuffer = gl.createBuffer();
        this.stripArray = gl.createVertexArray();
        gl.bindVertexArray(this.stripArray);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.stripBuffer);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribIPointer(0, 4, gl.UNSIGNED_INT, 16, 0);
        gl.vertexAttribDivisor(0, 1);

        this.emptyArray = gl.createVertexArray();
        gl.bindVertexArray(null);

        this.draws = new Float64Array(0);
        this.levels = new Uint32Array(0);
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
    }

    /**
     * Uploads what changed in the scene's artifacts. Returns the number of bytes uploaded, which
     * is zero unless objects were added or removed. An added object uploads its own data only.
     */
    syncScene(harness) {
        const gl = this.gl;
        let bytes = 0;
        const firstTexel = harness.dirty_texel();
        if (firstTexel >= 0) {
            const firstQuad = harness.dirty_quad();
            const words = harness.heap_from(firstTexel);
            const quads = harness.quads_from(firstQuad);
            harness.mark_uploaded();
            this.heap.reserve(harness.heap_rows(), true);
            this.heap.upload(firstTexel, words);
            this.quads.reserve(firstQuad * QUAD_BYTES + quads.byteLength);
            gl.bindBuffer(gl.ARRAY_BUFFER, this.quads.buffer);
            gl.bufferSubData(gl.ARRAY_BUFFER, firstQuad * QUAD_BYTES, quads);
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
     * strategy flattens curves, in device pixels.
     */
    renderCached(view, strategy, tolerance, showQuads) {
        const gl = this.gl;
        const { program, uniforms } = this.cachedPrograms[STRATEGIES.indexOf(strategy)];
        this.beginFrame(this.cached);
        gl.useProgram(program);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.heap.texture);
        gl.uniform1i(uniforms.u_data, 0);
        gl.uniform2f(uniforms.u_viewport, this.width, this.height);
        gl.uniform1i(uniforms.u_show_quads, showQuads ? 1 : 0);
        gl.bindVertexArray(this.quadArray);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.quads.buffer);

        const draws = this.draws;
        for (let i = 0; i < draws.length; i += this.drawStride) {
            // Reference space to device pixels.
            const zoom = view.scale / draws[i + DRAW.scale];
            let firstQuad = draws[i + DRAW.firstQuad];
            let quads = draws[i + DRAW.bandQuads] + draws[i + DRAW.fillQuads];
            let tile = [TILE, TILE];
            let expand = 0;
            if (strategy === 'curves') {
                const levels = draws[i + DRAW.levels];
                const level = levelFor(zoom, levels);
                const entry = (draws[i + DRAW.firstLevel] + level) * this.levelStride;
                firstQuad = this.levels[entry];
                quads = this.levels[entry + 1] + this.levels[entry + 2];
                if (level === levels - 1) {
                    // The single quad that stands for the whole artifact.
                    tile = [draws[i + DRAW.width], draws[i + DRAW.height]];
                    expand = 1;
                } else {
                    tile = [TILE * 2 ** level, TILE * 2 ** level];
                }
            }
            if (quads === 0) {
                continue;
            }
            const offsetX = view.x + view.scale * draws[i + DRAW.x] + zoom * draws[i + DRAW.originX];
            const offsetY = view.y + view.scale * draws[i + DRAW.y] + zoom * draws[i + DRAW.originY];
            gl.uniform1f(uniforms.u_zoom, zoom);
            // The same value as `curves::sqrt_detail` in `src/curves.rs`.
            gl.uniform1f(uniforms.u_sqrt_detail, Math.sqrt(zoom / (4 * tolerance)));
            gl.uniform2f(uniforms.u_offset, offsetX, offsetY);
            gl.uniform2f(uniforms.u_tile, tile[0], tile[1]);
            gl.uniform1f(uniforms.u_expand, expand);
            gl.uniform3i(uniforms.u_strips, draws[i + DRAW.rows], draws[i + DRAW.strips], draws[i + DRAW.alphas]);
            gl.uniform1i(uniforms.u_rows, draws[i + DRAW.gridRows]);
            gl.uniform3i(uniforms.u_curves, draws[i + DRAW.curves], draws[i + DRAW.lists], draws[i + DRAW.tiles]);
            gl.uniform4f(
                uniforms.u_color,
                draws[i + DRAW.color] / 255,
                draws[i + DRAW.color + 1] / 255,
                draws[i + DRAW.color + 2] / 255,
                draws[i + DRAW.color + 3] / 255,
            );
            gl.uniform1i(uniforms.u_even_odd, draws[i + DRAW.evenOdd]);
            gl.vertexAttribIPointer(0, 4, gl.INT, QUAD_BYTES, firstQuad * QUAD_BYTES);
            gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, quads);
        }
        gl.bindVertexArray(null);
    }

    /**
     * Generates strips for `view` on the CPU, uploads and draws them. Returns the time spent
     * generating them and the number of bytes uploaded.
     */
    renderReference(harness, view, source, tolerance) {
        const gl = this.gl;
        const start = performance.now();
        const sourceIndex = REFERENCES.indexOf(source);
        harness.build_reference(view.x, view.y, view.scale, this.width, this.height, sourceIndex, tolerance);
        const instances = harness.reference_instances();
        const alphas = harness.reference_alphas();
        const milliseconds = performance.now() - start;

        this.referenceAlphas.reserve(alphas.length / (this.referenceAlphas.width * 4));
        this.referenceAlphas.upload(0, alphas);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.stripBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, instances, gl.STREAM_DRAW);

        const { program, uniforms } = this.referenceProgram;
        this.beginFrame(this.reference);
        gl.useProgram(program);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.referenceAlphas.texture);
        gl.uniform1i(uniforms.u_alphas, 0);
        gl.uniform2f(uniforms.u_viewport, this.width, this.height);
        gl.bindVertexArray(this.stripArray);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, instances.length / 4);
        gl.bindVertexArray(null);
        // The coverage is padded to at least one texture row, even when there is nothing to draw.
        const bytes = instances.length > 0 ? instances.byteLength + alphas.byteLength : 0;
        return { milliseconds, bytes, strips: instances.length / 4 };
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
        gl.uniform1i(uniforms.u_cached, 0);
        gl.uniform1i(uniforms.u_reference, 1);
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
