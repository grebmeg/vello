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
// Texel offsets of the artifact's curves and lists sections.
uniform ivec2 u_curves;
// Width of the tiles of the level being drawn, in reference pixels.
uniform vec2 u_tile;
// Reference space to screen pixels: `p * u_zoom + u_offset`.
uniform vec2 u_offset;
uniform float u_zoom;
// The number of pieces a curve is flattened into, per unit of the square root of its bend. See
// `curves::sqrt_detail`.
uniform float u_sqrt_detail;
// Screen pixels per unit of a curve's deviations: `u_zoom / curves::DEVIATION_SCALE`.
uniform float u_deviation;
// Premultiplied color.
uniform vec4 u_color;
uniform bool u_even_odd;
// Tint band and fill quads to show how the artifact is partitioned.
uniform bool u_show_quads;

flat in ivec4 v_quad;

out vec4 o_color;

// Last value of a quad whose fragments are fully covered: a quad of the curve index without
// runs, or a fill quad of the strips.
const int QUAD_FILL = 0;
const int MAX_SUBDIVISIONS = 64;

#ifdef COST
// The work done for the fragment: curves visited, line pieces integrated, texels fetched.
const float COST_BAND = 4096.0;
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

// The deviation in the low 28 bits of the third or fourth word of a curve record. See
// `curves::records`.
vec2 deviation(uint word) {
    return vec2(ivec2(int(word << 18u) >> 18, int(word << 4u) >> 18));
}

// The area coverage of the pixel, computed from the curves of its tile. See `src/curves.rs`.
float curves(vec2 center) {
    float left = float((v_quad.x << 16) >> 16) * u_tile.x;
    // The winding number integrated over the pixel.
    float area = float(v_quad.y >> 16);
    // A single run is in the quad itself.
    uvec4 runs = uvec4(v_quad.z);
    int fetched = v_quad.w == 1 ? 0 : -1;
    int entry = v_quad.w == 1 ? 0 : v_quad.z;
    for (int end = entry + v_quad.w; entry < end; entry++) {
        if ((entry >> 2) != fetched) {
            fetched = entry >> 2;
            runs = texel(u_curves.y + fetched);
        }
        uint run = runs[entry & 3];
        int record = u_curves.x + int(run & 0xffffffu);
        int last = record + int(run >> 24u);
        vec2 reference = uintBitsToFloat(texel(record - 1).xy);
        // Screen pixels relative to the pixel, which is the unit square.
        vec2 p0 = (reference - center) * u_zoom + 0.5;
        float y0 = clamp(p0.y, 0.0, 1.0);
        // Compared in reference space, where both sides are exact. The curves of a run share
        // their end points, so only the first and the last point of the run count.
        if (reference.x > left) {
            area -= y0 - 1.0;
        }
        for (; record <= last; record++) {
            COUNT(x);
            uvec4 curve = texel(record);
            reference = uintBitsToFloat(curve.xy);
            vec2 p3 = (reference - center) * u_zoom + 0.5;
            float y3 = clamp(p3.y, 0.0, 1.0);
            vec2 e1 = deviation(curve.z) * u_deviation;
            vec2 e2 = deviation(curve.w) * u_deviation;
            // The curve is within `pad` of its chord. Lines have no deviations.
            vec2 pad = 0.75 * max(abs(e1), abs(e2));
            vec2 lo = min(p0, p3) - pad;
            vec2 hi = max(p0, p3) + pad;
            // The same multiplication as in `curves::subdivisions`, so that the reference can
            // flatten the curves into exactly the same pieces.
            float sqrt_bend = float((curve.z >> 28u) | ((curve.w >> 28u) << 4u));
            int pieces = clamp(int(ceil(sqrt_bend * u_sqrt_detail)), 1, MAX_SUBDIVISIONS);
            // What is above, below or left of the pixel adds nothing. This sets the number of
            // pieces rather than skipping the loop: renderers that shade several pixels at once
            // run the loop for as long as any of them needs.
            if (hi.y <= 0.0 || lo.y >= 1.0 || hi.x <= 0.0) {
                pieces = 0;
            } else if (lo.x >= 1.0) {
                // Right of the pixel, only the height counts.
                area -= y3 - y0;
                pieces = 0;
            }
            vec2 chord = p3 - p0;
            vec2 previous = p0;
            for (int j = 1; j <= pieces; j++) {
                float t = float(j) / float(pieces);
                vec2 bulge = (3.0 * t * (1.0 - t)) * (e1 * (1.0 - t) + e2 * t);
                vec2 point = j == pieces ? p3 : p0 + t * chord + bulge;
                COUNT(y);
                area -= edge_area(previous, point);
                previous = point;
            }
            p0 = p3;
            y0 = y3;
        }
        if (reference.x > left) {
            area += y0 - 1.0;
        }
    }
    float coverage = u_even_odd
        ? abs(area - 2.0 * floor(0.5 * area + 0.5))
        : min(abs(area), 1.0);
    // Rounded to 8 bits like baked coverage, so that the result can match strips exactly.
    return floor(coverage * 255.0 + 0.5) * (1.0 / 255.0);
}

void main() {
    // The pixel center in reference space.
    vec2 center = (gl_FragCoord.xy - u_offset) / u_zoom;
#if MODE == 0
    // Without runs, this is the winding of the quad.
    float coverage = curves(center);
#else
    float coverage = 1.0;
    if (v_quad.w != QUAD_FILL) {
#if MODE == 1
        coverage = coverage_at(ivec2(floor(center)));
#else
        coverage = bilinear(center);
#endif
    }
#endif
    o_color = u_color * coverage;
    if (u_show_quads) {
        vec4 tint = v_quad.w == QUAD_FILL ? vec4(0.0, 0.75, 0.9, 1.0) : vec4(1.0, 0.1, 0.6, 1.0);
        o_color = mix(o_color, tint, 0.3);
    }
#ifdef COST
    // One per fragment, plus `COST_BAND` per fragment that is not fully covered by its quad.
    o_color = vec4(v_quad.w == QUAD_FILL ? 1.0 : 1.0 + COST_BAND, cost);
#endif
}
