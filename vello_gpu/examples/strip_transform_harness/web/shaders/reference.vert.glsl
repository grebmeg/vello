// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

// Draws strips that were generated for the current transform, like Vello GPU does today.

precision highp float;
precision highp int;

// `x | y << 16`, `width | has_alpha << 16`, first alpha column, premultiplied RGBA8 color.
layout(location = 0) in uvec4 a_strip;

uniform vec2 u_viewport;

flat out ivec2 v_origin;
// The first alpha column, or -1 for a fully covered strip.
flat out int v_column;
flat out vec4 v_color;

void main() {
    uvec2 origin = uvec2(a_strip.x & 0xffffu, a_strip.x >> 16u);
    uint width = a_strip.y & 0xffffu;
    bool right = (gl_VertexID & 1) != 0;
    bool bottom = (gl_VertexID & 2) != 0;
    vec2 screen = vec2(origin + uvec2(right ? width : 0u, bottom ? 4u : 0u));
    gl_Position = vec4(screen / u_viewport * 2.0 - 1.0, 0.0, 1.0);
    v_origin = ivec2(origin);
    v_column = (a_strip.y >> 16u) != 0u ? int(a_strip.z) : -1;
    v_color = vec4(
        float(a_strip.w & 0xffu),
        float((a_strip.w >> 8u) & 0xffu),
        float((a_strip.w >> 16u) & 0xffu),
        float(a_strip.w >> 24u)
    ) * (1.0 / 255.0);
}
