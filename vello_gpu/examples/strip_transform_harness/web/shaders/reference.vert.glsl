// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

// Draws strips that were generated for the current transform, like Vello GPU does today.

precision highp float;
precision highp int;
precision highp usampler2D;

// One texel per strip: `x | y << 16`, `width | has_alpha << 16`, first alpha column,
// premultiplied RGBA8 color. Every strip takes six vertices.
uniform usampler2D u_strips;
uniform vec2 u_viewport;

flat out ivec2 v_origin;
// The first alpha column, or -1 for a fully covered strip.
flat out int v_column;
flat out vec4 v_color;

// The corners of the two triangles of a strip.
const int CORNERS[6] = int[6](0, 1, 2, 2, 1, 3);

void main() {
    int index = gl_VertexID / 6;
    uvec4 strip = texelFetch(u_strips, ivec2(index & 1023, index >> 10), 0);
    uvec2 origin = uvec2(strip.x & 0xffffu, strip.x >> 16u);
    uint width = strip.y & 0xffffu;
    int corner = CORNERS[gl_VertexID % 6];
    bool right = (corner & 1) != 0;
    bool bottom = (corner & 2) != 0;
    vec2 screen = vec2(origin + uvec2(right ? width : 0u, bottom ? 4u : 0u));
    gl_Position = vec4(screen / u_viewport * 2.0 - 1.0, 0.0, 1.0);
    v_origin = ivec2(origin);
    v_column = (strip.y >> 16u) != 0u ? int(strip.z) : -1;
    v_color = vec4(
        float(strip.w & 0xffu),
        float((strip.w >> 8u) & 0xffu),
        float((strip.w >> 16u) & 0xffu),
        float(strip.w >> 24u)
    ) * (1.0 / 255.0);
}
