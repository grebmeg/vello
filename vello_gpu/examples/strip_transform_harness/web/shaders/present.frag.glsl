// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

// Shows the cached and the reference frame, or how they differ.

precision highp float;
precision highp int;

uniform sampler2D u_cached;
uniform sampler2D u_reference;
// What `Renderer.renderCost` counted for every pixel: fragments, curves, line pieces, texels.
uniform sampler2D u_cost;
// 0: cached, 1: reference, 2: cached left of `u_split` and reference right of it,
// 3: absolute difference times `u_gain`, 4: the texels fetched for the pixel as a heat map.
uniform int u_mode;
// The number of texel fetches at which the heat map saturates.
uniform float u_cost_scale;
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
    } else if (u_mode == 3) {
        o_color = vec4(min(abs(cached.rgb - reference.rgb) * u_gain, 1.0), 1.0);
    } else {
        vec4 cost = texelFetch(u_cost, p, 0);
        // Black where nothing is drawn, dark blue for fragments that fetch nothing, then through
        // red to yellow and white. The square root keeps cheap pixels distinguishable.
        float heat = sqrt(min(cost.a / u_cost_scale, 1.0));
        vec3 color = clamp(vec3(3.0 * heat, 3.0 * heat - 1.0, 3.0 * heat - 2.0), 0.0, 1.0);
        o_color = vec4(cost.r > 0.0 ? max(color, vec3(0.0, 0.05, 0.25)) : vec3(0.0), 1.0);
    }
}
