// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

//! Baking a path into an artifact that is uploaded once and drawn under any pan and zoom.
//!
//! An artifact lives in its own pixel grid (_reference space_), at the scale it was baked at.
//! Panning and zooming only change the uniforms that map reference space to the screen. An
//! artifact has two independent parts, so that the page can compare them:
//!
//! - The sparse strips of the path and their coverage, as Vello GPU has them today, with a row
//!   table through which the shader finds the strip (or gap) at any reference pixel. Sampling
//!   this coverage is exact as long as screen pixels coincide with reference pixels.
//! - The outline of the path as curves, with a tile index, from which the shader computes the
//!   exact area coverage of any screen pixel. See [`crate::curves`].
//!
//! Each part comes with quads that partition the area it affects, so that every screen pixel is
//! shaded exactly once: _band_ quads where fragments have to look at the data, and _fill_ quads
//! where they are fully covered.
//!
//! # Data layout
//!
//! [`Artifact::data`] is a sequence of texels of four `u32` words, in five sections whose offsets
//! are in [`Artifact::sections`]. All indices are relative to the start of their section.
//!
//! | Section | One texel per   | Words                                                        |
//! | ------- | --------------- | ------------------------------------------------------------ |
//! | rows    | tile row        | first strip, strip count                                     |
//! | strips  | strip           | `x0 \| tile count << 16`, alpha column, unused, winding      |
//! | alphas  | 4 pixel columns | one column per word, one byte per pixel row, as in Vello GPU |
//! | curves  | curve record    | end point, two deviations and bend; see [`curves::records`]  |
//! | lists   | 4 runs          | one run of curve records per word; see [`Index::lists`]      |
//!
//! The winding of a strip record is the winding number of the gap to its left. The winding to
//! the right of the last strip of a row is zero.
//!
//! [`Artifact::quads`] is the other part of what is uploaded: one texel per quad.

use vello_common::flatten::Line;
use vello_common::geometry::RectU16;
use vello_common::kurbo::Affine;
use vello_common::peniko::Fill;
use vello_common::strip::visit_strip_fill_segments;
use vello_common::tile::Tile;

use crate::curves::{self, Curve, Index, IndexOptions, Level, quad};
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

/// Last value of a strip quad whose fragments sample coverage.
pub const QUAD_BAND: i32 = 1;
/// Last value of a quad whose fragments are fully covered. For the quads of the curve index,
/// this is their number of runs.
pub const QUAD_FILL: i32 = 0;

/// Texel offsets of the sections of [`Artifact::data`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Sections {
    /// Start of the row table.
    pub rows: u32,
    /// Start of the strip records.
    pub strips: u32,
    /// Start of the packed alpha columns.
    pub alphas: u32,
    /// Start of the curve records.
    pub curves: u32,
    /// Start of the lists of runs.
    pub lists: u32,
    /// Total number of texels.
    pub end: u32,
}

/// Sizes of the parts of an artifact.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Stats {
    /// Number of lines the path flattens into at the bake scale.
    pub lines: u32,
    /// Number of strips.
    pub strips: u32,
    /// Number of coverage bytes.
    pub alpha_bytes: u32,
    /// Number of band quads of the strips.
    pub band_quads: u32,
    /// Number of fill quads of the strips.
    pub fill_quads: u32,
    /// Number of curves.
    pub curves: u32,
    /// Number of tiles with curves, over all levels of the curve index.
    pub tiles: u32,
    /// Number of runs in the lists of the curve index, over all levels. The runs of tiles with
    /// a single run are not in a list.
    pub runs: u32,
    /// Number of levels of the curve index.
    pub levels: u32,
    /// Number of bytes uploaded for the strips: their rows, coverage and quads.
    pub strip_bytes: u32,
    /// Number of bytes uploaded for the curve records.
    pub curve_bytes: u32,
    /// Number of bytes uploaded for the curve index: its lists and quads.
    pub index_bytes: u32,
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
    /// The quads of the strips, band quads first, followed by the quads of the curve index.
    /// Both are as [`Index::quads`] describes. A strip quad has no winding or runs: its last
    /// value is [`QUAD_BAND`] or [`QUAD_FILL`].
    pub quads: Vec<i32>,
    /// The levels of the curve index, with their quads as ranges of [`Self::quads`].
    pub levels: Vec<Level>,
    /// The path as flattened for the strips, in reference space.
    pub lines: Vec<Line>,
    /// The outline of the path, in reference space.
    pub curves: Vec<Curve>,
    /// Sizes for display.
    pub stats: Stats,
}

impl Artifact {
    /// Bake `item` at `scale` reference pixels per object-local unit.
    ///
    /// The scale is reduced if the artifact would otherwise exceed [`MAX_SIZE`].
    pub fn bake(
        raster: &mut Rasterizer,
        item: &PathItem,
        scale: f64,
        options: IndexOptions,
    ) -> Self {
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
        let mut curves = Vec::new();
        curves::collect(&raster.outline(item, transform), &mut curves);
        let rule = fill_rule(item);
        let mut artifact = Self::assemble(raster, lines, curves, rule, cols, rows, options);
        artifact.scale = scale;
        artifact.origin = origin;
        artifact
    }

    /// Bake `lines` and `curves`, two forms of the same path in reference space, on a grid of
    /// `cols` by `rows` tiles.
    ///
    /// The path must stay at least one tile away from the edges of the grid.
    fn assemble(
        raster: &mut Rasterizer,
        lines: Vec<Line>,
        curves: Vec<Curve>,
        fill_rule: Fill,
        cols: u16,
        rows: u16,
        options: IndexOptions,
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
                    winding: 0,
                });
            },
            |_, _| {},
        );

        let mut crossings = row_crossings(&lines, rows);
        crossings.sort_unstable_by(|a, b| a.row.cmp(&b.row).then(a.x.total_cmp(&b.x)));

        // Walk the strips and the crossings together. Both are ordered by row, then from left to
        // right.
        let mut crossing_idx = 0;
        let mut row = u16::MAX;
        let mut winding = 0_i32;
        // One past the last tile of the previous strip in the row.
        let mut gap_start = 0;
        for strip in &mut strips {
            if strip.row != row {
                row = strip.row;
                winding = 0;
                crossing_idx = crossings.partition_point(|c| c.row < row);
                gap_start = 0;
            }
            // Tile generation and `x_at` can disagree by a rounding error about the tile in which
            // a line starts or ends. The middle of the gap is far away from any such line.
            let gap_middle = f64::from(gap_start + strip.x0) * 0.5 * f64::from(TILE);
            while let Some(crossing) = crossings.get(crossing_idx)
                && crossing.row == row
                && crossing.x < gap_middle
            {
                winding += crossing.sign;
                crossing_idx += 1;
            }
            strip.winding = winding;
            gap_start = strip.x1;
        }

        let (mut quads, band_quads) = build_quads(&strips, fill_rule, cols, rows);
        let strip_quads = (quads.len() / 4) as u32;
        let (records, record_indices) = curves::records(&curves);
        let index = Index::build(
            &curves,
            &record_indices,
            fill_rule,
            f64::from(cols * TILE),
            f64::from(rows * TILE),
            options,
        );
        quads.extend(&index.quads);
        let levels = index
            .levels
            .iter()
            .map(|level| Level {
                first_quad: level.first_quad + strip_quads,
                ..*level
            })
            .collect();

        // Assemble the sections.
        let alpha_texels = alphas.len().div_ceil(16) as u32;
        let mut sections = Sections {
            rows: 0,
            strips: u32::from(rows),
            ..Sections::default()
        };
        sections.alphas = sections.strips + strips.len() as u32;
        sections.curves = sections.alphas + alpha_texels;
        sections.lists = sections.curves + (records.len() / 4) as u32;
        sections.end = sections.lists + index.lists.len().div_ceil(4) as u32;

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
                0,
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
        data.resize(sections.curves as usize * 4, 0);
        data.extend(&records);
        data.extend(&index.lists);
        data.resize(sections.end as usize * 4, 0);
        debug_assert_eq!(
            data.len(),
            sections.end as usize * 4,
            "section sizes add up"
        );

        let stats = Stats {
            lines: lines.len() as u32,
            strips: strips.len() as u32,
            alpha_bytes: alphas.len() as u32,
            band_quads,
            fill_quads: strip_quads - band_quads,
            curves: curves.len() as u32,
            tiles: index.levels.iter().map(|level| level.band_quads).sum(),
            runs: index.lists.len() as u32,
            levels: index.levels.len() as u32,
            strip_bytes: (sections.curves + strip_quads) * 16,
            curve_bytes: (sections.lists - sections.curves) * 16,
            index_bytes: (sections.end - sections.lists) * 16 + (index.quads.len() * 4) as u32,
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
            levels,
            lines,
            curves,
            stats,
        }
    }

    /// The level of the curve index to draw at `zoom` screen pixels per reference pixel.
    pub fn level_for(&self, zoom: f64) -> usize {
        curves::level_for(&self.levels, zoom)
    }

    /// The width and height of the tiles of `level` of the curve index, in reference pixels.
    pub fn tile_size(&self, level: usize) -> [f64; 2] {
        let tile = self.levels[level].tile;
        if tile == 0. {
            [f64::from(self.cols * TILE), f64::from(self.rows * TILE)]
        } else {
            [tile, tile]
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

/// Whether a place with the given winding number is inside the path.
pub(crate) fn is_filled(winding: i32, fill_rule: Fill) -> bool {
    match fill_rule {
        Fill::NonZero => winding != 0,
        Fill::EvenOdd => winding % 2 != 0,
    }
}

/// A quad over the tiles `x0..x1` of `row` of the strips.
fn strip_quad(x0: u16, x1: u16, row: u16, kind: i32) -> [i32; 4] {
    let [x, row, _, _] = quad(i32::from(x0), i32::from(x1 - x0), i32::from(row), 0, 0, 0);
    [x, row, 0, kind]
}

/// Partition the area affected by the strips into band and fill quads.
///
/// Returns the quads and the number of band quads.
fn build_quads(strips: &[StripRecord], fill_rule: Fill, cols: u16, rows: u16) -> (Vec<i32>, u32) {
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
            band_quads.extend(strip_quad(x0, x1, row, QUAD_BAND));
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
                        fill_quads.extend(strip_quad(x, x1, row, QUAD_FILL));
                        x = x1;
                    }
                    None => {
                        fill_quads.extend(strip_quad(x, gap_end, row, QUAD_FILL));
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
