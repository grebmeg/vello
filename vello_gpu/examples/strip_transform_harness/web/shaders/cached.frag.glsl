// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

// Reconstructs the coverage of a baked artifact for a screen pixel under the current view.
// `src/model.rs` mirrors this file on the CPU; keep the two in sync.
//
// The page compiles one program per `MODE`:
//   0: nearest    the baked coverage of the reference pixel under the pixel center
//   1: bilinear   baked coverage interpolated between the four nearest reference pixels
//   2: area       baked coverage averaged over the pixel's footprint
//   3: analytic   exact area coverage of the baked line segments over the pixel's footprint

precision highp float;
precision highp int;
precision highp usampler2D;

uniform usampler2D u_data;
// Texel offsets of the artifact's rows, strips, alphas and tiles sections.
uniform ivec4 u_sections;
// Texel offset of the artifact's segments section.
uniform int u_segments;
// Number of tile rows.
uniform int u_rows;
// Reference space to screen pixels: `p * u_zoom + u_offset`.
uniform vec2 u_offset;
uniform float u_zoom;
// Premultiplied color.
uniform vec4 u_color;
uniform bool u_even_odd;
// Tint band and fill quads to show how the artifact is partitioned.
uniform bool u_show_quads;

flat in uint v_kind;

out vec4 o_color;

const uint QUAD_FILL = 1u;

uvec4 texel(int index) {
    return texelFetch(u_data, ivec2(index & 1023, index >> 10), 0);
}

bool is_filled(int winding) {
    return u_even_odd ? (winding & 1) != 0 : winding != 0;
}

// Finds what is at a tile position.
// For a tile of a strip: `(1, first alpha column, tile record index)`.
// For a gap between strips: `(0, winding number, 0)`.
ivec3 locate(ivec2 tile) {
    if (tile.x < 0 || tile.y < 0 || tile.y >= u_rows) {
        return ivec3(0);
    }
    uvec4 row = texel(u_sections.x + tile.y);
    int first = u_sections.y + int(row.x);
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
            return ivec3(1, int(strip.y) + offset * 4, int(strip.z) + offset);
        }
    }
    if (lo < count) {
        return ivec3(0, int(texel(first + lo).w), 0);
    }
    return ivec3(0);
}

// The baked coverage of a reference pixel.
float coverage_at(ivec2 p) {
    ivec3 location = locate(p >> 2);
    if (location.x == 0) {
        return is_filled(location.y) ? 1.0 : 0.0;
    }
    int column = location.y + (p.x & 3);
    uint word = texel(u_sections.z + (column >> 2))[column & 3];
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

float area(vec2 r0, vec2 r1) {
    ivec2 start = ivec2(floor(r0));
    // The band quads only guarantee correct results for footprints of up to 8 reference pixels.
    ivec2 end = min(ivec2(ceil(r1)), start + 9);
    float sum = 0.0;
    for (int y = start.y; y < end.y; y++) {
        float wy = max(min(r1.y, float(y) + 1.0) - max(r0.y, float(y)), 0.0);
        for (int x = start.x; x < end.x; x++) {
            float wx = max(min(r1.x, float(x) + 1.0) - max(r0.x, float(x)), 0.0);
            sum += coverage_at(ivec2(x, y)) * wx * wy;
        }
    }
    return sum / ((r1.x - r0.x) * (r1.y - r0.y));
}

// The signed area between a segment and the right edge of the rectangle from `a` to `b`.
float segment_area(vec4 segment, vec2 a, vec2 b) {
    float ya = clamp(segment.y, a.y, b.y);
    float yb = clamp(segment.w, a.y, b.y);
    // Positive for segments moving up.
    float dy = ya - yb;
    if (dy == 0.0) {
        return 0.0;
    }
    float slope = (segment.z - segment.x) / (segment.w - segment.y);
    float xa = segment.x + (ya - segment.y) * slope;
    float xb = segment.x + (yb - segment.y) * slope;
    float x_min = min(xa, xb);
    float x_max = max(xa, xb);
    // The mean of `clamp(x, a.x, b.x)` for x between `x_min` and `x_max`.
    float width = x_max - x_min;
    float mean;
    if (width < 1e-6) {
        mean = clamp(0.5 * (x_min + x_max), a.x, b.x);
    } else {
        // The parts of the range left of, inside and right of the rectangle.
        float left = clamp(a.x, x_min, x_max) - x_min;
        float right = x_max - clamp(b.x, x_min, x_max);
        float c = clamp(x_min, a.x, b.x);
        float d = clamp(x_max, a.x, b.x);
        // Not `d * d - c * c`, which cancels badly for steep segments.
        mean = (a.x * left + 0.5 * (d - c) * (d + c) + b.x * right) / width;
    }
    return dy * (b.x - mean);
}

float analytic(vec2 r0, vec2 r1) {
    ivec2 start = ivec2(floor(r0 / 4.0));
    ivec2 end = min(ivec2(ceil(r1 / 4.0)), start + 3);
    float winding_area = 0.0;
    for (int ty = start.y; ty < end.y; ty++) {
        for (int tx = start.x; tx < end.x; tx++) {
            // The part of the footprint inside this tile, relative to the tile's origin.
            vec2 origin = vec2(float(tx), float(ty)) * 4.0;
            vec2 a = max(r0, origin) - origin;
            vec2 b = min(r1, origin + 4.0) - origin;
            if (b.x <= a.x || b.y <= a.y) {
                continue;
            }
            float rect_area = (b.x - a.x) * (b.y - a.y);
            ivec3 location = locate(ivec2(tx, ty));
            if (location.x == 0) {
                winding_area += float(location.y) * rect_area;
            } else {
                uvec4 tile = texel(u_sections.w + location.z);
                winding_area += float(int(tile.z)) * rect_area;
                int first = u_segments + int(tile.x);
                int count = int(tile.y);
                for (int i = 0; i < count; i++) {
                    winding_area += segment_area(uintBitsToFloat(texel(first + i)), a, b);
                }
            }
        }
    }
    float winding = winding_area / ((r1.x - r0.x) * (r1.y - r0.y));
    float coverage = u_even_odd
        ? abs(winding - 2.0 * floor(0.5 * winding + 0.5))
        : min(abs(winding), 1.0);
    // Round to 8 bits like baked coverage, so that the result can match the reference exactly.
    return floor(coverage * 255.0 + 0.5) * (1.0 / 255.0);
}

void main() {
    float coverage = 1.0;
    if (v_kind != QUAD_FILL) {
        // The pixel's footprint in reference space.
        vec2 r0 = (gl_FragCoord.xy - 0.5 - u_offset) / u_zoom;
        vec2 r1 = (gl_FragCoord.xy + 0.5 - u_offset) / u_zoom;
        vec2 center = (gl_FragCoord.xy - u_offset) / u_zoom;
#if MODE == 0
        coverage = coverage_at(ivec2(floor(center)));
#elif MODE == 1
        coverage = bilinear(center);
#elif MODE == 2
        coverage = area(r0, r1);
#else
        coverage = analytic(r0, r1);
#endif
    }
    o_color = u_color * coverage;
    if (u_show_quads) {
        vec4 tint = v_kind == QUAD_FILL ? vec4(0.0, 0.75, 0.9, 1.0) : vec4(1.0, 0.1, 0.6, 1.0);
        o_color = mix(o_color, tint, 0.3);
    }
}
