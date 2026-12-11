// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

// WebGL2 rendering of the cached artifacts, of the reference strips, and of their comparison.
//
// Both renderers draw into their own RGBA8 frame with row 0 at the top, so that the frames can be
// read back and compared byte for byte.

/** Coverage strategies of the cached renderer, indexed by the shader's `MODE`. */
export const STRATEGIES = ['nearest', 'bilinear', 'area', 'analytic'];

/** What the reference renderer rasterizes, indexed by the `source` of `Harness.build_reference`. */
export const REFERENCES = ['path', 'fine', 'lines'];

/** Display modes of `Renderer.present`. */
export const DISPLAYS = ['cached', 'reference', 'split', 'diff'];

const SHADERS = ['cached.vert', 'cached.frag', 'reference.vert', 'reference.frag', 'present.vert', 'present.frag'];

// Fields of a draw entry. See `Scene::draws` in `src/scene.rs`.
const DRAW = {
    object: 0,
    rows: 1,
    strips: 2,
    alphas: 3,
    tiles: 4,
    segments: 5,
    gridRows: 7,
    firstQuad: 8,
    bandQuads: 9,
    fillQuads: 10,
    scale: 11,
    originX: 12,
    originY: 13,
    x: 14,
    y: 15,
    color: 16,
    evenOdd: 20,
};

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
        this.texture = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, this.texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }

    /**
     * Makes room for `rows` rows. Returns whether the texture was reallocated, which discards its
     * contents.
     */
    reserve(rows) {
        if (rows <= this.capacity) {
            return false;
        }
        const gl = this.gl;
        const limit = gl.getParameter(gl.MAX_TEXTURE_SIZE);
        if (rows > limit) {
            throw new Error(`The data needs ${rows} texture rows, but this device supports only ${limit}.`);
        }
        this.capacity = Math.min(Math.max(64, 2 ** Math.ceil(Math.log2(rows))), limit);
        gl.bindTexture(gl.TEXTURE_2D, this.texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32UI, this.width, this.capacity, 0, gl.RGBA_INTEGER, gl.UNSIGNED_INT, null);
        return true;
    }

    /** Uploads whole rows of words, starting at `firstRow`. */
    upload(firstRow, words) {
        const gl = this.gl;
        const rows = words.length / (this.width * 4);
        if (rows === 0) {
            return;
        }
        gl.bindTexture(gl.TEXTURE_2D, this.texture);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, firstRow, this.width, rows, gl.RGBA_INTEGER, gl.UNSIGNED_INT, words);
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
    static async create(canvas, dataWidth, drawStride) {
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
        return new Renderer(canvas, sources, dataWidth, drawStride);
    }

    constructor(canvas, sources, dataWidth, drawStride) {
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

        this.quadBuffer = gl.createBuffer();
        this.quadArray = gl.createVertexArray();
        gl.bindVertexArray(this.quadArray);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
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
     * is zero unless objects were added, removed or baked again.
     */
    syncScene(harness) {
        const gl = this.gl;
        let bytes = 0;
        let firstRow = harness.dirty_row();
        if (firstRow >= 0) {
            if (this.heap.reserve(harness.heap_rows())) {
                firstRow = 0;
            }
            const words = harness.take_heap_rows(firstRow);
            this.heap.upload(firstRow, words);
            const quads = harness.quads();
            gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
            gl.bufferData(gl.ARRAY_BUFFER, quads, gl.STATIC_DRAW);
            bytes = words.byteLength + quads.byteLength;
        }
        this.draws = harness.draws();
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
     * `p * view.scale + (view.x, view.y)`.
     */
    renderCached(view, strategy, showQuads) {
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
        gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);

        const draws = this.draws;
        for (let i = 0; i < draws.length; i += this.drawStride) {
            const quads = draws[i + DRAW.bandQuads] + draws[i + DRAW.fillQuads];
            if (quads === 0) {
                continue;
            }
            // Reference space to device pixels.
            const zoom = view.scale / draws[i + DRAW.scale];
            const offsetX = view.x + view.scale * draws[i + DRAW.x] + zoom * draws[i + DRAW.originX];
            const offsetY = view.y + view.scale * draws[i + DRAW.y] + zoom * draws[i + DRAW.originY];
            gl.uniform1f(uniforms.u_zoom, zoom);
            gl.uniform2f(uniforms.u_offset, offsetX, offsetY);
            gl.uniform4i(
                uniforms.u_sections,
                draws[i + DRAW.rows],
                draws[i + DRAW.strips],
                draws[i + DRAW.alphas],
                draws[i + DRAW.tiles],
            );
            gl.uniform1i(uniforms.u_segments, draws[i + DRAW.segments]);
            gl.uniform1i(uniforms.u_rows, draws[i + DRAW.gridRows]);
            gl.uniform4f(
                uniforms.u_color,
                draws[i + DRAW.color] / 255,
                draws[i + DRAW.color + 1] / 255,
                draws[i + DRAW.color + 2] / 255,
                draws[i + DRAW.color + 3] / 255,
            );
            gl.uniform1i(uniforms.u_even_odd, draws[i + DRAW.evenOdd]);
            gl.vertexAttribIPointer(0, 4, gl.UNSIGNED_SHORT, 8, draws[i + DRAW.firstQuad] * 8);
            gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, quads);
        }
        gl.bindVertexArray(null);
    }

    /**
     * Generates strips for `view` on the CPU, uploads and draws them. Returns the time spent
     * generating them and the number of bytes uploaded.
     */
    renderReference(harness, view, source) {
        const gl = this.gl;
        const start = performance.now();
        harness.build_reference(view.x, view.y, view.scale, this.width, this.height, REFERENCES.indexOf(source));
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
