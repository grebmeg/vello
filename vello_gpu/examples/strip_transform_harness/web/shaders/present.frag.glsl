// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

// Shows the cached and the reference frame, or how they differ.

precision highp float;
precision highp int;

uniform sampler2D u_cached;
uniform sampler2D u_reference;
// 0: cached, 1: reference, 2: cached left of `u_split` and reference right of it,
// 3: absolute difference times `u_gain`.
uniform int u_mode;
uniform float u_split;
uniform float u_gain;
uniform int u_height;

out vec4 o_color;

void main() {
    // The frames have their first row at the top.
    ivec2 p = ivec2(int(gl_FragCoord.x), u_height - 1 - int(gl_FragCoord.y));
    vec4 cached = texelFetch(u_cached, p, 0);
    vec4 reference = texelFetch(u_reference, p, 0);
    if (u_mode == 0) {
        o_color = cached;
    } else if (u_mode == 1) {
        o_color = reference;
    } else if (u_mode == 2) {
        float distance = gl_FragCoord.x - u_split;
        o_color = distance < 0.0 ? cached : reference;
        if (abs(distance) < 1.0) {
            o_color = vec4(1.0, 0.25, 0.4, 1.0);
        }
    } else {
        o_color = vec4(min(abs(cached.rgb - reference.rgb) * u_gain, 1.0), 1.0);
    }
}
