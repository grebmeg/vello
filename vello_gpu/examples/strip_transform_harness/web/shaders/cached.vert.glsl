// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

// Draws the quads of a baked artifact. The artifact never changes; only the uniforms that map
// its reference space to the screen do.

precision highp float;
precision highp int;
precision highp usampler2D;

// One texel per quad: `[x & 0xffff | width << 16, row & 0xffff | winding << 16, ..]`, in tiles of
// `u_tile` reference pixels. See `Artifact::quads`.
uniform usampler2D u_quads;
// The first quad to draw. Every quad takes six vertices.
uniform int u_first_quad;

// Reference space to screen pixels: `p * u_zoom + u_offset`.
uniform vec2 u_offset;
uniform float u_zoom;
uniform vec2 u_viewport;
uniform vec2 u_tile;
// How far, in screen pixels, the quad reaches beyond its tiles. This is zero except for the quad
// that stands for a whole artifact, which also has to cover the pixels that only touch it.
uniform float u_expand;

flat out ivec4 v_quad;

// The corners of the two triangles of a quad.
const int CORNERS[6] = int[6](0, 1, 2, 2, 1, 3);

void main() {
    int index = u_first_quad + gl_VertexID / 6;
    ivec4 quad = ivec4(texelFetch(u_quads, ivec2(index & 1023, index >> 10), 0));
    int corner = CORNERS[gl_VertexID % 6];
    bool right = (corner & 1) != 0;
    bool bottom = (corner & 2) != 0;
    int x = (quad.x << 16) >> 16;
    int row = (quad.y << 16) >> 16;
    vec2 tile = vec2(float(x + (right ? quad.x >> 16 : 0)), float(row + (bottom ? 1 : 0)));
    vec2 outward = vec2(right ? 1.0 : -1.0, bottom ? 1.0 : -1.0);
    // Quads that share an edge compute it from the same values, so they leave no gap and never
    // shade a pixel twice.
    vec2 screen = tile * u_tile * u_zoom + u_offset + outward * u_expand;
    gl_Position = vec4(screen / u_viewport * 2.0 - 1.0, 0.0, 1.0);
    v_quad = quad;
}
