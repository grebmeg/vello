// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

// Draws the quads of a baked artifact. The artifact never changes; only the uniforms that map
// its reference space to the screen do.

precision highp float;
precision highp int;

// `[x0, x1, row, kind]` in tiles.
layout(location = 0) in uvec4 a_quad;

// Reference space to screen pixels: `p * u_zoom + u_offset`.
uniform vec2 u_offset;
uniform float u_zoom;
uniform vec2 u_viewport;

flat out uint v_kind;

void main() {
    bool right = (gl_VertexID & 1) != 0;
    bool bottom = (gl_VertexID & 2) != 0;
    vec2 tile = vec2(float(right ? a_quad.y : a_quad.x), float(a_quad.z + (bottom ? 1u : 0u)));
    // Quads that share an edge compute it from the same values, so they leave no gap and never
    // shade a pixel twice.
    vec2 screen = tile * 4.0 * u_zoom + u_offset;
    gl_Position = vec4(screen / u_viewport * 2.0 - 1.0, 0.0, 1.0);
    v_kind = a_quad.w;
}
