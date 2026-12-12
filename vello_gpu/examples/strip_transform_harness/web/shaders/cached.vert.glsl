// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

// Draws the quads of a baked artifact. The artifact never changes; only the uniforms that map
// its reference space to the screen do.

precision highp float;
precision highp int;

// `[x0, x1, row, tile]`, in tiles of `u_tile` reference pixels. See `Artifact::quads`.
layout(location = 0) in ivec4 a_quad;

// Reference space to screen pixels: `p * u_zoom + u_offset`.
uniform vec2 u_offset;
uniform float u_zoom;
uniform vec2 u_viewport;
uniform vec2 u_tile;
// How far, in screen pixels, the quad reaches beyond its tiles. This is zero except for the quad
// that stands for a whole artifact, which also has to cover the pixels that only touch it.
uniform float u_expand;

flat out ivec4 v_quad;

void main() {
    bool right = (gl_VertexID & 1) != 0;
    bool bottom = (gl_VertexID & 2) != 0;
    vec2 tile = vec2(float(right ? a_quad.y : a_quad.x), float(a_quad.z + (bottom ? 1 : 0)));
    vec2 outward = vec2(right ? 1.0 : -1.0, bottom ? 1.0 : -1.0);
    // Quads that share an edge compute it from the same values, so they leave no gap and never
    // shade a pixel twice.
    vec2 screen = tile * u_tile * u_zoom + u_offset + outward * u_expand;
    gl_Position = vec4(screen / u_viewport * 2.0 - 1.0, 0.0, 1.0);
    v_quad = a_quad;
}
