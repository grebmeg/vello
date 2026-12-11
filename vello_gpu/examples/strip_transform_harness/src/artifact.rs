// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

//! Baking a path into a transform-independent strip artifact.
//!
//! An artifact is generated once, at a _bake scale_, in its own pixel grid (_reference space_).
//! It is uploaded once; panning and zooming only change the uniforms that map reference space
//! to the screen. Because a screen pixel then no longer coincides with one reference pixel, a
//! fragment has to read coverage around its own position, including from neighboring strips. An
//! artifact therefore carries, in addition to what sparse strips already have:
//!
//! - A row table and per-strip records, so that the shader can find the strip (or gap) that
//!   contains any reference pixel.
//! - Optionally, per-tile line segments and backdrop windings, from which the shader can compute
//!   exact area coverage for any pixel footprint instead of resampling baked coverage.
//! - Quads that partition the affected area, so that every screen pixel is shaded exactly once:
//!   _band_ quads cover every tile within one tile of an edge, and _fill_ quads cover what
//!   remains of the filled gaps.
//!
//! # Data layout
//!
//! [`Artifact::data`] is a sequence of texels of four `u32` words, in five sections whose offsets
//! are in [`Artifact::sections`]. All indices are relative to the start of their section.
//!
//! | Section  | One texel per   | Words                                                         |
//! | -------- | --------------- | ------------------------------------------------------------- |
//! | rows     | tile row        | first strip, strip count                                      |
//! | strips   | strip           | `x0 \| tile count << 16`, alpha column, first tile, winding   |
//! | alphas   | 4 pixel columns | one column per word, one byte per pixel row, as in Vello GPU  |
//! | tiles    | tile in a strip | first segment, segment count, backdrop winding                |
//! | segments | line segment    | `x0, y0, x1, y1` as `f32` bits, relative to the tile's origin |
//!
//! The winding of a strip record is the winding number of the gap to its left. The winding to
//! the right of the last strip of a row is zero.
//!
//! # Tile segments
//!
//! The winding number integrated over a rectangle inside a tile is the tile's backdrop times the
//! rectangle's area, plus, for each segment of the tile, the signed area between the segment and
//! the rectangle's right edge. The backdrop is the winding number just left of the tile's
//! top-left corner. Where a line enters or leaves the tile through its left edge, the winding
//! left of the tile changes from there down to the bottom of the tile; this is stored as an
//! additional vertical segment along the left edge.

use vello_common::flatten::Line;
use vello_common::geometry::RectU16;
use vello_common::kurbo::Affine;
use vello_common::peniko::Fill;
use vello_common::strip::visit_strip_fill_segments;
use vello_common::tile::Tile;

use crate::raster::{Rasterizer, fill_rule};
use crate::shapes::PathItem;

/// The side length of a tile in reference pixels.
pub const TILE: u16 = Tile::WIDTH;
const _: () = assert!(
    Tile::WIDTH == 4 && Tile::HEIGHT == 4,
    "the artifact layout and the shaders assume 4x4 tiles"
);

/// The largest width or height of an artifact, in reference pixels.
pub const MAX_SIZE: u16 = 16384;

/// Quad kind: sample coverage for every fragment.
pub const QUAD_BAND: u16 = 0;
/// Quad kind: every fragment is fully covered.
pub const QUAD_FILL: u16 = 1;

/// Texel offsets of the sections of [`Artifact::data`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Sections {
    /// Start of the row table.
    pub rows: u32,
    /// Start of the strip records.
    pub strips: u32,
    /// Start of the packed alpha columns.
    pub alphas: u32,
    /// Start of the tile records.
    pub tiles: u32,
    /// Start of the line segments.
    pub segments: u32,
    /// Total number of texels.
    pub end: u32,
}

/// Sizes of the parts of an artifact.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Stats {
    /// Number of flattened lines.
    pub lines: u32,
    /// Number of strips.
    pub strips: u32,
    /// Number of coverage bytes.
    pub alpha_bytes: u32,
    /// Number of tiles covered by strips.
    pub tiles: u32,
    /// Number of tile segments.
    pub segments: u32,
    /// Number of band quads.
    pub band_quads: u32,
    /// Number of fill quads.
    pub fill_quads: u32,
}

/// A path baked for rendering under any translation and scale.
#[derive(Clone, Debug)]
pub struct Artifact {
    /// Reference pixels per object-local unit.
    pub scale: f64,
    /// The position of the reference space origin, in object-local units times [`Self::scale`].
    pub origin: [f64; 2],
    /// Width of the tile grid.
    pub cols: u16,
    /// Height of the tile grid.
    pub rows: u16,
    /// Whether the path is filled with the even-odd rule.
    pub even_odd: bool,
    /// The texels to upload. See the module documentation.
    pub data: Vec<u32>,
    /// Section offsets into [`Self::data`], in texels.
    pub sections: Sections,
    /// Quads as `[x0, x1, row, kind]` in tiles; all band quads come first.
    pub quads: Vec<u16>,
    /// The flattened path, in reference space.
    pub lines: Vec<Line>,
    /// Sizes for display.
    pub stats: Stats,
}

impl Artifact {
    /// Bake `item` at `scale` reference pixels per object-local unit.
    ///
    /// The scale is reduced if the artifact would otherwise exceed [`MAX_SIZE`].
    pub fn bake(raster: &mut Rasterizer, item: &PathItem, scale: f64) -> Self {
        let bbox = raster.bounding_box(item);
        let tile = f64::from(TILE);
        // Leave one tile on each side for the band quads, and one more for rounding.
        let limit = f64::from(MAX_SIZE) - 4. * tile;
        let extent = bbox.width().max(bbox.height());
        let scale = if extent * scale > limit {
            limit / extent
        } else {
            scale
        };
        let origin = [
            ((bbox.x0 * scale / tile).floor() - 1.) * tile,
            ((bbox.y0 * scale / tile).floor() - 1.) * tile,
        ];
        let grid_size = |max: f64, origin: f64| {
            let tiles = ((max * scale - origin) / tile).ceil() + 1.;
            (tiles.max(2.) as u16).min(MAX_SIZE / TILE)
        };
        let cols = grid_size(bbox.x1, origin[0]);
        let rows = grid_size(bbox.y1, origin[1]);

        let transform = Affine::translate((-origin[0], -origin[1])) * Affine::scale(scale);
        let mut lines = Vec::new();
        raster.flatten(item, transform, cols * TILE, rows * TILE, &mut lines);
        let mut artifact = Self::from_lines(raster, lines, fill_rule(item), cols, rows);
        artifact.scale = scale;
        artifact.origin = origin;
        artifact
    }

    /// Bake `lines`, given in reference space, on a grid of `cols` by `rows` tiles.
    ///
    /// The lines must stay at least one tile away from the edges of the grid.
    pub fn from_lines(
        raster: &mut Rasterizer,
        lines: Vec<Line>,
        fill_rule: Fill,
        cols: u16,
        rows: u16,
    ) -> Self {
        let mut alphas = Vec::new();
        raster.make_strips(&lines, fill_rule, cols * TILE, rows * TILE, &mut alphas);

        let mut strips: Vec<StripRecord> = Vec::new();
        visit_strip_fill_segments(
            &raster.strips,
            RectU16::new(0, 0, cols, rows),
            &mut strips,
            |strips, segment| {
                strips.push(StripRecord {
                    row: segment.tile_y,
                    x0: segment.tile_x0,
                    x1: segment.tile_x1,
                    alpha_col: segment.alpha_idx / u32::from(TILE),
                    first_tile: 0,
                    winding: 0,
                });
            },
            |_, _| {},
        );

        let mut crossings = row_crossings(&lines, rows);
        crossings.sort_unstable_by(|a, b| a.row.cmp(&b.row).then(a.x.total_cmp(&b.x)));
        let tile_lines = tile_lines(&lines, cols, rows);

        // Walk the strips' tiles, the crossings and the tile lines together. All three are
        // ordered by row, then from left to right.
        let mut tiles: Vec<[u32; 4]> = Vec::new();
        let mut segments: Vec<[f32; 4]> = Vec::new();
        let mut entries = tile_lines.iter().peekable();
        let mut crossing_idx = 0;
        let mut row = u16::MAX;
        let mut backdrop = 0_i32;
        // One past the last tile of the previous strip in the row.
        let mut gap_start = 0;
        for strip in &mut strips {
            strip.first_tile = tiles.len() as u32;
            if strip.row != row {
                row = strip.row;
                backdrop = 0;
                crossing_idx = crossings.partition_point(|c| c.row < row);
                gap_start = 0;
            }
            let mut advance_backdrop = |x: f64| {
                while let Some(crossing) = crossings.get(crossing_idx)
                    && crossing.row == row
                    && crossing.x < x
                {
                    backdrop += crossing.sign;
                    crossing_idx += 1;
                }
                backdrop
            };
            // Tile generation and `x_at` can disagree by a rounding error about the tile in which
            // a line starts or ends. The middle of the gap is far away from any such line.
            let gap_middle = f64::from(gap_start + strip.x0) * 0.5 * f64::from(TILE);
            strip.winding = advance_backdrop(gap_middle);
            gap_start = strip.x1;

            for x in strip.x0..strip.x1 {
                let left = f64::from(x * TILE);
                let top = f64::from(row * TILE);
                let backdrop = advance_backdrop(left);
                let first_segment = segments.len();
                while let Some(&&(entry_row, entry_col, line_idx)) = entries.peek() {
                    if (entry_row, entry_col) > (row, x) {
                        break;
                    }
                    if (entry_row, entry_col) == (row, x) {
                        push_tile_segments(&lines[line_idx as usize], left, top, &mut segments);
                    }
                    entries.next();
                }
                tiles.push([
                    first_segment as u32,
                    (segments.len() - first_segment) as u32,
                    backdrop as u32,
                    0,
                ]);
            }
        }

        let (quads, band_quads) = build_quads(&strips, fill_rule, cols, rows);

        // Assemble the sections.
        let alpha_texels = alphas.len().div_ceil(16);
        let sections = Sections {
            rows: 0,
            strips: u32::from(rows),
            alphas: u32::from(rows) + strips.len() as u32,
            tiles: u32::from(rows) + (strips.len() + alpha_texels) as u32,
            segments: u32::from(rows) + (strips.len() + alpha_texels + tiles.len()) as u32,
            end: u32::from(rows)
                + (strips.len() + alpha_texels + tiles.len() + segments.len()) as u32,
        };
        let mut data = Vec::with_capacity(sections.end as usize * 4);
        let mut strip_idx = 0;
        for row in 0..rows {
            let first = strip_idx;
            while strips.get(strip_idx).is_some_and(|s| s.row == row) {
                strip_idx += 1;
            }
            data.extend([first as u32, (strip_idx - first) as u32, 0, 0]);
        }
        for strip in &strips {
            data.extend([
                u32::from(strip.x0) | (u32::from(strip.x1 - strip.x0) << 16),
                strip.alpha_col,
                strip.first_tile,
                strip.winding as u32,
            ]);
        }
        data.extend(
            alphas
                .as_chunks::<4>()
                .0
                .iter()
                .map(|column| u32::from_le_bytes(*column)),
        );
        data.resize(sections.tiles as usize * 4, 0);
        data.extend(tiles.iter().flatten());
        data.extend(segments.iter().flatten().map(|v| v.to_bits()));
        debug_assert_eq!(
            data.len(),
            sections.end as usize * 4,
            "section sizes add up"
        );

        let stats = Stats {
            lines: lines.len() as u32,
            strips: strips.len() as u32,
            alpha_bytes: alphas.len() as u32,
            tiles: tiles.len() as u32,
            segments: segments.len() as u32,
            band_quads,
            fill_quads: (quads.len() / 4) as u32 - band_quads,
        };
        Self {
            scale: 1.,
            origin: [0., 0.],
            cols,
            rows,
            even_odd: fill_rule == Fill::EvenOdd,
            data,
            sections,
            quads,
            lines,
            stats,
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct StripRecord {
    row: u16,
    /// First tile column.
    x0: u16,
    /// One past the last tile column.
    x1: u16,
    alpha_col: u32,
    first_tile: u32,
    /// Winding number of the gap to the left of the strip.
    winding: i32,
}

/// A line crossing the top edge of a tile row.
struct Crossing {
    row: u16,
    x: f64,
    sign: i32,
}

/// The winding sign of a line: positive when it moves up, as in `vello_common::strip`.
fn sign(line: &Line) -> i32 {
    if line.p0.y > line.p1.y { 1 } else { -1 }
}

/// The x coordinate of `line` at `y`, exact at the line's end points.
///
/// Backdrops and clipped segments are consistent because both get their coordinates from here.
fn x_at(line: &Line, y: f64) -> f64 {
    let (p0x, p0y) = (f64::from(line.p0.x), f64::from(line.p0.y));
    let (p1x, p1y) = (f64::from(line.p1.x), f64::from(line.p1.y));
    if y == p0y {
        p0x
    } else if y == p1y {
        p1x
    } else {
        p0x + (y - p0y) * (p1x - p0x) / (p1y - p0y)
    }
}

/// For every tile row, the lines that are present just below the row's top edge.
fn row_crossings(lines: &[Line], rows: u16) -> Vec<Crossing> {
    let tile = f64::from(TILE);
    let mut crossings = Vec::new();
    for line in lines {
        let (y_min, y_max) = (
            f64::from(line.p0.y.min(line.p1.y)),
            f64::from(line.p0.y.max(line.p1.y)),
        );
        // Rows whose top edge `y` satisfies `y_min <= y < y_max`.
        let first = (y_min / tile).ceil().max(0.);
        let end = (y_max / tile).ceil().min(f64::from(rows));
        let mut row = first;
        while row < end {
            crossings.push(Crossing {
                row: row as u16,
                x: x_at(line, row * tile),
                sign: sign(line),
            });
            row += 1.;
        }
    }
    crossings
}

/// The tiles that each line passes through, as (row, column, line index), sorted.
///
/// This uses [`x_at`] like the backdrops and the clipped segments do, so that all three agree
/// about which lines cross which tile edges. The tiles of `vello_common` are computed in `f32`
/// and can differ from this by a rounding error.
fn tile_lines(lines: &[Line], cols: u16, rows: u16) -> Vec<(u16, u16, u32)> {
    let tile = f64::from(TILE);
    let column = |x: f64| (x / tile).floor().clamp(0., f64::from(cols - 1)) as u16;
    let mut entries = Vec::new();
    for (idx, line) in lines.iter().enumerate() {
        let (y_min, y_max) = (
            f64::from(line.p0.y.min(line.p1.y)),
            f64::from(line.p0.y.max(line.p1.y)),
        );
        let last_row = (y_max / tile).floor().min(f64::from(rows - 1));
        let mut row = (y_min / tile).floor().max(0.);
        while row <= last_row {
            let top = row * tile;
            let (xa, xb) = if y_min == y_max {
                (f64::from(line.p0.x), f64::from(line.p1.x))
            } else {
                (
                    x_at(line, y_min.max(top)),
                    x_at(line, y_max.min(top + tile)),
                )
            };
            for col in column(xa.min(xb))..=column(xa.max(xb)) {
                entries.push((row as u16, col, idx as u32));
            }
            row += 1.;
        }
    }
    entries.sort_unstable();
    entries
}

/// Append the segments that `line` contributes to the tile whose top-left corner is
/// (`left`, `top`).
fn push_tile_segments(line: &Line, left: f64, top: f64, segments: &mut Vec<[f32; 4]>) {
    let tile = f64::from(TILE);
    let (right, bottom) = (left + tile, top + tile);
    let (p0y, p1y) = (f64::from(line.p0.y), f64::from(line.p1.y));
    let up = p0y > p1y;

    let mut push = |upper: (f64, f64), lower: (f64, f64), up: bool| {
        let local = |p: (f64, f64)| {
            [
                (p.0 - left).clamp(0., tile) as f32,
                (p.1 - top).clamp(0., tile) as f32,
            ]
        };
        let (p0, p1) = if up {
            (local(lower), local(upper))
        } else {
            (local(upper), local(lower))
        };
        segments.push([p0[0], p0[1], p1[0], p1[1]]);
    };

    // Where a line crosses the tile's left edge, the winding left of the tile changes from
    // there on down: it increases if the line moves to the right, and decreases otherwise.
    let moves_right = line.p1.x > line.p0.x;

    if p0y == p1y {
        // A horizontal line has no area of its own, but it still crosses the left edge. A line
        // along the top edge of the row is already part of the backdrop.
        let (x_min, x_max) = (
            f64::from(line.p0.x.min(line.p1.x)),
            f64::from(line.p0.x.max(line.p1.x)),
        );
        if x_min < left && x_max >= left && p0y > top && p0y < bottom {
            push((left, p0y), (left, bottom), moves_right);
        }
        return;
    }

    // `a` is the upper end of the part of the line inside the tile row, `b` the lower end.
    let ya = p0y.min(p1y).max(top);
    let yb = p0y.max(p1y).min(bottom);
    if ya >= yb {
        return;
    }
    let mut a = (x_at(line, ya), ya);
    let mut b = (x_at(line, yb), yb);

    let (a_is_left, b_is_left) = (a.0 < left, b.0 < left);
    if a_is_left && b_is_left {
        return;
    }
    if a_is_left != b_is_left {
        let y = (a.1 + (left - a.0) * (b.1 - a.1) / (b.0 - a.0)).clamp(a.1, b.1);
        if y < bottom {
            push((left, y), (left, bottom), moves_right);
        }
        if a_is_left {
            a = (left, y);
        } else {
            b = (left, y);
        }
    }

    // What lies right of the tile does not affect coverage inside it.
    let (a_is_right, b_is_right) = (a.0 > right, b.0 > right);
    if a_is_right && b_is_right {
        return;
    }
    if a_is_right != b_is_right {
        let y = (a.1 + (right - a.0) * (b.1 - a.1) / (b.0 - a.0)).clamp(a.1, b.1);
        if a_is_right {
            a = (right, y);
        } else {
            b = (right, y);
        }
    }
    if a.1 < b.1 {
        push(a, b, up);
    }
}

fn is_filled(winding: i32, fill_rule: Fill) -> bool {
    match fill_rule {
        Fill::NonZero => winding != 0,
        Fill::EvenOdd => winding % 2 != 0,
    }
}

/// Partition the area affected by the strips into band and fill quads.
///
/// Returns the quads and the number of band quads.
fn build_quads(strips: &[StripRecord], fill_rule: Fill, cols: u16, rows: u16) -> (Vec<u16>, u32) {
    let mut row_ranges = vec![0..0; usize::from(rows)];
    let mut start = 0;
    for row in 0..rows {
        let end = start + strips[start..].partition_point(|s| s.row == row);
        row_ranges[usize::from(row)] = start..end;
        start = end;
    }
    let row_strips = |row: u16| &strips[row_ranges[usize::from(row)].clone()];
    // The filled gaps of a row, as sorted interval end points.
    let filled_gaps = |row: u16, ends: &mut Vec<u16>| {
        for pair in row_strips(row).windows(2) {
            if is_filled(pair[1].winding, fill_rule) && pair[0].x1 < pair[1].x0 {
                ends.extend([pair[0].x1, pair[1].x0]);
            }
        }
    };

    let mut band_quads = Vec::new();
    let mut fill_quads = Vec::new();
    let mut band: Vec<(u16, u16)> = Vec::new();
    let mut ends: Vec<u16> = Vec::new();
    for row in 0..rows {
        band.clear();
        let mut widen = |x0: u16, x1: u16| band.push((x0.saturating_sub(1), (x1 + 1).min(cols)));
        for neighbor in row.saturating_sub(1)..=(row + 1).min(rows - 1) {
            // Edges pass through the strips of this row and of its neighbors.
            for strip in row_strips(neighbor) {
                widen(strip.x0, strip.x1);
            }
            // An edge along a row boundary has no strip: tile generation drops horizontal lines
            // on the tile grid. It shows as a filled gap above or below a gap that is not filled.
            if neighbor != row {
                ends.clear();
                filled_gaps(row, &mut ends);
                filled_gaps(neighbor, &mut ends);
                // Membership in exactly one of the two interval sets flips at every end point.
                ends.sort_unstable();
                for pair in ends.as_chunks::<2>().0 {
                    if pair[0] < pair[1] {
                        widen(pair[0], pair[1]);
                    }
                }
            }
        }
        band.sort_unstable();
        let mut merged = 0;
        for i in 0..band.len() {
            if merged > 0 && band[i].0 <= band[merged - 1].1 {
                band[merged - 1].1 = band[merged - 1].1.max(band[i].1);
            } else {
                band[merged] = band[i];
                merged += 1;
            }
        }
        band.truncate(merged);
        for &(x0, x1) in &band {
            band_quads.extend([x0, x1, row, QUAD_BAND]);
        }

        // Fill quads are the filled gaps of this row minus the band.
        ends.clear();
        filled_gaps(row, &mut ends);
        let mut band_idx = 0;
        for gap in ends.as_chunks::<2>().0 {
            let (mut x, gap_end) = (gap[0], gap[1]);
            while x < gap_end {
                while band_idx < band.len() && band[band_idx].1 <= x {
                    band_idx += 1;
                }
                match band.get(band_idx) {
                    Some(&(band_x0, band_x1)) if band_x0 <= x => x = band_x1,
                    Some(&(band_x0, _)) => {
                        let x1 = band_x0.min(gap_end);
                        fill_quads.extend([x, x1, row, QUAD_FILL]);
                        x = x1;
                    }
                    None => {
                        fill_quads.extend([x, gap_end, row, QUAD_FILL]);
                        x = gap_end;
                    }
                }
            }
        }
    }
    let band_count = (band_quads.len() / 4) as u32;
    band_quads.extend(fill_quads);
    (band_quads, band_count)
}
