// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

// Computes the coverage of a baked artifact for a screen pixel under the current view.
// `src/model.rs` mirrors this file on the CPU; keep the two in sync.
//
// The page compiles one program per `MODE`:
//   0: curves     exact area coverage of the path's curves over the pixel
//   1: nearest    the baked coverage of the reference pixel under the pixel center
//   2: bilinear   baked coverage interpolated between the four nearest reference pixels

precision highp float;
precision highp int;
precision highp usampler2D;

uniform usampler2D u_data;
// Texel offsets of the artifact's rows, strips and alphas sections.
uniform ivec3 u_strips;
// Number of tile rows of the strips.
uniform int u_rows;
// Texel offsets of the artifact's curves, lists and tiles sections.
uniform ivec3 u_curves;
// Width of the tiles of the level being drawn, in reference pixels.
uniform vec2 u_tile;
// Reference space to screen pixels: `p * u_zoom + u_offset`.
uniform vec2 u_offset;
uniform float u_zoom;
// Curves are flattened into `ceil(sqrt_bend * u_sqrt_detail)` pieces. See `curves::sqrt_detail`.
uniform float u_sqrt_detail;
// Premultiplied color.
uniform vec4 u_color;
uniform bool u_even_odd;
// Tint band and fill quads to show how the artifact is partitioned.
uniform bool u_show_quads;

flat in ivec4 v_quad;

out vec4 o_color;

const int QUAD_FILL = -1;
const int MAX_SUBDIVISIONS = 64;

#ifdef COST
// The work done for the fragment: curves visited, line pieces integrated, texels fetched.
vec3 cost = vec3(0.0);
#define COUNT(field) cost.field += 1.0
#else
#define COUNT(field)
#endif

uvec4 texel(int index) {
    COUNT(z);
    return texelFetch(u_data, ivec2(index & 1023, index >> 10), 0);
}

bool is_filled(int winding) {
    return u_even_odd ? (winding & 1) != 0 : winding != 0;
}

// Finds what is at a tile position.
// For a tile of a strip: `(1, first alpha column)`.
// For a gap between strips: `(0, winding number)`.
ivec2 locate(ivec2 tile) {
    if (tile.x < 0 || tile.y < 0 || tile.y >= u_rows) {
        return ivec2(0);
    }
    uvec4 row = texel(u_strips.x + tile.y);
    int first = u_strips.y + int(row.x);
    int count = int(row.y);
    // Binary search for the first strip that starts right of the tile.
    int lo = 0;
    int hi = count;
    while (lo < hi) {
        int mid = (lo + hi) >> 1;
        if (int(texel(first + mid).x & 0xffffu) <= tile.x) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    if (lo > 0) {
        uvec4 strip = texel(first + lo - 1);
        int offset = tile.x - int(strip.x & 0xffffu);
        if (offset < int(strip.x >> 16u)) {
            return ivec2(1, int(strip.y) + offset * 4);
        }
    }
    if (lo < count) {
        return ivec2(0, int(texel(first + lo).w));
    }
    return ivec2(0);
}

// The baked coverage of a reference pixel.
float coverage_at(ivec2 p) {
    ivec2 location = locate(p >> 2);
    if (location.x == 0) {
        return is_filled(location.y) ? 1.0 : 0.0;
    }
    int column = location.y + (p.x & 3);
    uint word = texel(u_strips.z + (column >> 2))[column & 3];
    return float((word >> uint((p.y & 3) * 8)) & 0xffu) * (1.0 / 255.0);
}

float bilinear(vec2 center) {
    vec2 p = center - 0.5;
    ivec2 i = ivec2(floor(p));
    vec2 f = p - floor(p);
    float top = coverage_at(i) * (1.0 - f.x) + coverage_at(i + ivec2(1, 0)) * f.x;
    float bottom = coverage_at(i + ivec2(0, 1)) * (1.0 - f.x) + coverage_at(i + ivec2(1, 1)) * f.x;
    return top * (1.0 - f.y) + bottom * f.y;
}

// The integral of `clamp(x, 0, 1)` over `clamp(y, 0, 1)` along the line from `a` to `b`.
float edge_area(vec2 a, vec2 b) {
    float ya = clamp(a.y, 0.0, 1.0);
    float yb = clamp(b.y, 0.0, 1.0);
    float dy = yb - ya;
    if (dy == 0.0) {
        return 0.0;
    }
    float slope = (b.x - a.x) / (b.y - a.y);
    float xa = a.x + (ya - a.y) * slope;
    float xb = a.x + (yb - a.y) * slope;
    float x_min = min(xa, xb);
    float x_max = max(xa, xb);
    // The mean of `clamp(x, 0, 1)` for x between `x_min` and `x_max`.
    float width = x_max - x_min;
    float mean;
    if (width < 1e-6) {
        mean = clamp(0.5 * (x_min + x_max), 0.0, 1.0);
    } else {
        // The part of the range right of the pixel, and the ends of the part inside it.
        float right = x_max - clamp(1.0, x_min, x_max);
        float c = clamp(x_min, 0.0, 1.0);
        float d = clamp(x_max, 0.0, 1.0);
        // Not `d * d - c * c`, which cancels badly for steep lines.
        mean = (0.5 * (d - c) * (d + c) + right) / width;
    }
    return dy * mean;
}

// The area coverage of the pixel, computed from the curves of its tile. See `src/curves.rs`.
float curves(vec2 center) {
    int col = clamp(int(floor(center.x / u_tile.x)), v_quad.x, v_quad.y - 1);
    uvec4 tile = texel(u_curves.z + v_quad.w + col - v_quad.x);
    int first = int(tile.x);
    int count = int(tile.y);
    float left = float(col) * u_tile.x;
    // The winding number integrated over the pixel.
    float area = float(int(tile.z));
    for (int i = 0; i < count; i++) {
        COUNT(x);
        int entry = first + i;
        int curve = int(texel(u_curves.y + (entry >> 2))[entry & 3]);
        vec4 a = uintBitsToFloat(texel(u_curves.x + 3 * curve));
        vec4 b = uintBitsToFloat(texel(u_curves.x + 3 * curve + 1));
        float sqrt_bend = uintBitsToFloat(texel(u_curves.x + 3 * curve + 2).x);
        // Screen pixels relative to the pixel, which is the unit square.
        vec2 p0 = (a.xy - center) * u_zoom + 0.5;
        vec2 p1 = (a.zw - center) * u_zoom + 0.5;
        vec2 p2 = (b.xy - center) * u_zoom + 0.5;
        vec2 p3 = (b.zw - center) * u_zoom + 0.5;
        // Compared in reference space, where both sides are exact.
        if (b.z > left) {
            area += clamp(p3.y, 0.0, 1.0) - 1.0;
        }
        if (a.x > left) {
            area -= clamp(p0.y, 0.0, 1.0) - 1.0;
        }
        int pieces = clamp(int(ceil(sqrt_bend * u_sqrt_detail)), 1, MAX_SUBDIVISIONS);
        // The curve as a polynomial: `p0 + t * (d1 + t * (d2 + t * d3))`.
        vec2 d1 = 3.0 * (p1 - p0);
        vec2 d2 = 3.0 * (p0 - 2.0 * p1 + p2);
        vec2 d3 = p3 - p0 + 3.0 * (p1 - p2);
        vec2 previous = p0;
        for (int j = 1; j <= pieces; j++) {
            vec2 point = p3;
            if (j < pieces) {
                float t = float(j) / float(pieces);
                point = p0 + t * (d1 + t * (d2 + t * d3));
            }
            COUNT(y);
            area -= edge_area(previous, point);
            previous = point;
        }
    }
    float coverage = u_even_odd
        ? abs(area - 2.0 * floor(0.5 * area + 0.5))
        : min(abs(area), 1.0);
    // Rounded to 8 bits like baked coverage, so that the result can match strips exactly.
    return floor(coverage * 255.0 + 0.5) * (1.0 / 255.0);
}

void main() {
    float coverage = 1.0;
    if (v_quad.w != QUAD_FILL) {
        // The pixel center in reference space.
        vec2 center = (gl_FragCoord.xy - u_offset) / u_zoom;
#if MODE == 0
        coverage = curves(center);
#elif MODE == 1
        coverage = coverage_at(ivec2(floor(center)));
#else
        coverage = bilinear(center);
#endif
    }
    o_color = u_color * coverage;
    if (u_show_quads) {
        vec4 tint = v_quad.w == QUAD_FILL ? vec4(0.0, 0.75, 0.9, 1.0) : vec4(1.0, 0.1, 0.6, 1.0);
        o_color = mix(o_color, tint, 0.3);
    }
#ifdef COST
    o_color = vec4(1.0, cost);
#endif
}
