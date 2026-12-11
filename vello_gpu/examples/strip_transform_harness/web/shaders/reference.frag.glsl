// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

precision highp float;
precision highp int;
precision highp usampler2D;

// Four pixel columns per texel, one byte per pixel row.
uniform usampler2D u_alphas;

flat in ivec2 v_origin;
flat in int v_column;
flat in vec4 v_color;

out vec4 o_color;

void main() {
    float coverage = 1.0;
    if (v_column >= 0) {
        ivec2 p = ivec2(gl_FragCoord.xy) - v_origin;
        int column = v_column + p.x;
        int index = column >> 2;
        uint word = texelFetch(u_alphas, ivec2(index & 1023, index >> 10), 0)[column & 3];
        coverage = float((word >> uint(p.y * 8)) & 0xffu) * (1.0 / 255.0);
    }
    o_color = v_color * coverage;
}
