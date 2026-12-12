// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

//! The outline of a path as cubic curves, and the tile index through which a fragment finds the
//! curves near it.
//!
//! This is the part of an artifact that stays correct under any pan and zoom. The curves of a
//! filled path are stored as they are, and flattened in the fragment shader with a tolerance in
//! screen pixels, so that zooming in never shows the resolution at which the artifact was baked.
//! The tolerance is a parameter of the view, not of the artifact.
//!
//! # Coverage of a pixel
//!
//! With screen pixel coordinates relative to the pixel, so that the pixel is the unit square,
//! the winding number integrated over the pixel is
//!
//! ```text
//! sum over all curves of  E(p3) - E(p0) - sum over the pieces a -> b of the curve of  I(a, b)
//!
//! E(p) = clamp(p.y, 0, 1) - 1   if p is right of the line x = r, else 0
//! I(a, b) = the integral of clamp(x, 0, 1) over clamp(y, 0, 1) along the piece
//! ```
//!
//! for any vertical line `x = r`. The `I` terms alone already add up to the result: this is
//! Green's theorem for a closed outline, and the `E` terms of a closed outline cancel. The `E`
//! terms make the sum local. With them, a curve contributes nothing unless it comes near the
//! pixel or crosses the line `x = r` above it, and where it only crosses the line above, it
//! contributes plus or minus one whatever its shape.
//!
//! A tile therefore stores the curves near it and one number, [`Index::tiles`]' winding: the sum
//! of the crossings of the tile's left edge above the tile, by the curves that are not near it.
//! A fragment adds the contributions of the tile's curves to that number.
//!
//! "Near" means that the convex hull of the curve intersects the tile grown by [`MARGIN`] on
//! every side. The curves outside are away from the footprint of any pixel whose center is in
//! the tile, as long as the footprint is at most twice [`MARGIN`] wide. Zooming out makes the
//! footprint larger, so there is one tile grid per power of two of the zoom, each with tiles
//! twice as large as the one before. The last level has no grid: it is a single tile with all
//! curves, for when the whole path is a few pixels large.

use vello_common::flatten::{Line, Point};
use vello_common::kurbo::{self, BezPath, CubicBez, ParamCurve, PathEl, QuadBez};
use vello_common::peniko::Fill;

use crate::artifact::{QUAD_FILL, TILE, is_filled};

/// The largest bend of a curve, in reference pixels. See [`Curve::sqrt_bend`].
///
/// Curves that bend more are split when baking. This keeps the hull of a curve close to the
/// curve, and bounds the number of pieces the shader needs at a given zoom.
pub const MAX_BEND: f64 = 2.;

/// The accuracy, in reference pixels, of the outlines of strokes. This becomes visible at a zoom
/// of about 0.25 divided by this. Filled paths are stored as they are.
pub const STROKE_TOLERANCE: f64 = 1. / 1024.;

/// How far around a tile its curves are collected, in pixels of the tile's level.
///
/// A pixel's footprint is at most one such pixel wide on the level that the zoom selects, so
/// half a pixel would do. The rest absorbs rounding in the shader.
pub const MARGIN: f64 = 0.625;

/// The most pieces a curve is flattened into, here and in the shader.
pub const MAX_SUBDIVISIONS: u32 = 64;

/// The flattening tolerance of Vello's strip generation, in pixels.
pub const DEFAULT_TOLERANCE: f64 = 0.25;

/// A path is drawn as a whole, without a tile grid, once it is at most this many pixels wide
/// and high.
const WHOLE_EXTENT: f64 = 8.;

/// A cubic Bézier curve in reference space. Straight lines have `p1 == p0` and `p2 == p3`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Curve {
    /// Start point. Equal to the end point of the previous curve of the same subpath.
    pub p0: [f32; 2],
    /// First control point.
    pub p1: [f32; 2],
    /// Second control point.
    pub p2: [f32; 2],
    /// End point.
    pub p3: [f32; 2],
    /// The square root of the curve's bend, or zero for a line.
    ///
    /// The bend is three times the larger of the second differences `|p0 - 2 p1 + p2|` and
    /// `|p1 - 2 p2 + p3|`. Split into `n` equal parts, the curve stays within `bend / (4 n²)`
    /// of the chords of the parts.
    pub sqrt_bend: f32,
}

impl Curve {
    /// The number of line pieces the curve is flattened into, given [`sqrt_detail`].
    pub fn subdivisions(&self, sqrt_detail: f32) -> u32 {
        ((self.sqrt_bend * sqrt_detail).ceil() as u32).clamp(1, MAX_SUBDIVISIONS)
    }

    fn points(&self) -> [kurbo::Point; 4] {
        [self.p0, self.p1, self.p2, self.p3].map(point)
    }

    /// Where the chord from `p0` to `p3` crosses the vertical line at `x`: the y coordinate, and
    /// minus one for a crossing from left to right or plus one for one from right to left.
    ///
    /// A point exactly on the line counts as being left of it, as in the shader.
    fn chord_crossing(&self, x: f64) -> Option<(f64, i32)> {
        let [p0, _, _, p3] = self.points();
        let (right0, right3) = (p0.x > x, p3.x > x);
        if right0 == right3 {
            return None;
        }
        let y = p0.y + (x - p0.x) * (p3.y - p0.y) / (p3.x - p0.x);
        Some((y, i32::from(right0) - i32::from(right3)))
    }
}

/// Append the outline `path`, given in reference space, to `curves`.
///
/// Open subpaths are closed, as filling does. A path with non-finite coordinates adds nothing.
pub fn collect(path: &BezPath, curves: &mut Vec<Curve>) {
    let first = curves.len();
    let mut builder = Builder {
        curves,
        start: [0.; 2],
        last: [0.; 2],
        current: kurbo::Point::ZERO,
        finite: true,
    };
    for element in path.elements() {
        match *element {
            PathEl::MoveTo(p) => {
                builder.close();
                builder.move_to(p);
            }
            PathEl::LineTo(p) => builder.line_to(p),
            PathEl::QuadTo(p1, p2) => {
                builder.curve_to(QuadBez::new(builder.current, p1, p2).raise());
            }
            PathEl::CurveTo(p1, p2, p3) => {
                builder.curve_to(CubicBez::new(builder.current, p1, p2, p3));
            }
            PathEl::ClosePath => builder.close(),
        }
    }
    builder.close();
    if !builder.finite {
        curves.truncate(first);
    }
}

struct Builder<'a> {
    curves: &'a mut Vec<Curve>,
    /// The first point of the subpath, as stored.
    start: [f32; 2],
    /// The end point of the last curve, as stored.
    last: [f32; 2],
    /// The end point of the last element.
    current: kurbo::Point,
    finite: bool,
}

impl Builder<'_> {
    fn stored(&mut self, p: kurbo::Point) -> [f32; 2] {
        self.finite &= p.is_finite();
        [p.x as f32, p.y as f32]
    }

    fn move_to(&mut self, p: kurbo::Point) {
        self.start = self.stored(p);
        self.last = self.start;
        self.current = p;
    }

    fn line_to(&mut self, p: kurbo::Point) {
        let p3 = self.stored(p);
        self.current = p;
        self.push_line(p3);
    }

    fn curve_to(&mut self, cubic: CubicBez) {
        let bend = bend_of(cubic);
        self.current = cubic.p3;
        if !bend.is_finite() {
            self.finite = false;
            return;
        }
        let parts = (bend / MAX_BEND).sqrt().ceil().max(1.);
        for i in 0..parts as u32 {
            let part = cubic.subsegment(f64::from(i) / parts..f64::from(i + 1) / parts);
            let p0 = self.last;
            let p1 = self.stored(part.p1);
            let p2 = self.stored(part.p2);
            let p3 = self.stored(part.p3);
            self.last = p3;
            if p0 == p1 && p1 == p2 && p2 == p3 {
                continue;
            }
            // Of the curve as stored, which is the one that the shader flattens.
            let bend = bend_of(CubicBez::new(point(p0), point(p1), point(p2), point(p3)));
            self.curves.push(Curve {
                p0,
                p1,
                p2,
                p3,
                sqrt_bend: bend.sqrt() as f32,
            });
        }
    }

    fn close(&mut self) {
        self.push_line(self.start);
        self.current = point(self.start);
    }

    /// Add the line from the end of the last curve to `p3`.
    fn push_line(&mut self, p3: [f32; 2]) {
        let p0 = self.last;
        self.last = p3;
        if p0 != p3 {
            self.curves.push(Curve {
                p0,
                p1: p0,
                p2: p3,
                p3,
                sqrt_bend: 0.,
            });
        }
    }
}

fn point(p: [f32; 2]) -> kurbo::Point {
    kurbo::Point::new(f64::from(p[0]), f64::from(p[1]))
}

/// See [`Curve::sqrt_bend`].
fn bend_of(cubic: CubicBez) -> f64 {
    let [p0, p1, p2, p3] = [cubic.p0, cubic.p1, cubic.p2, cubic.p3].map(kurbo::Point::to_vec2);
    3. * (p0 - 2. * p1 + p2).hypot().max((p1 - 2. * p2 + p3).hypot())
}

/// The factor that turns [`Curve::sqrt_bend`] into the number of pieces that keep a curve
/// within `tolerance` screen pixels at `zoom` screen pixels per reference pixel.
///
/// A piece of a curve that is split into `n` equal parts is at most `bend / (4 n²)` away from
/// its chord. The page computes the same value for the shader.
pub fn sqrt_detail(zoom: f64, tolerance: f64) -> f32 {
    (zoom / (4. * tolerance)).sqrt() as f32
}

/// Append the lines that the shader flattens `curves` into, in reference space.
pub fn flatten(curves: &[Curve], zoom: f64, tolerance: f64, lines: &mut Vec<Line>) {
    let sqrt_detail = sqrt_detail(zoom, tolerance);
    for curve in curves {
        let [p0, p1, p2, p3] = curve.points();
        let pieces = curve.subdivisions(sqrt_detail);
        let mut previous = p0;
        for i in 1..=pieces {
            let point = if i == pieces {
                p3
            } else {
                CubicBez::new(p0, p1, p2, p3).eval(f64::from(i) / f64::from(pieces))
            };
            let stored = |p: kurbo::Point| Point::new(p.x as f32, p.y as f32);
            lines.push(Line::new(stored(previous), stored(point)));
            previous = point;
        }
    }
}

/// The quads of one level of an [`Index`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Level {
    /// Index of the level's first quad. Band quads come first.
    pub first_quad: u32,
    /// Number of quads whose fragments compute coverage from the curves of their tile.
    pub band_quads: u32,
    /// Number of quads whose fragments are fully covered.
    pub fill_quads: u32,
}

/// Which curves each tile needs, for every level.
#[derive(Clone, Debug, Default)]
pub struct Index {
    /// Curve indices. A tile's curves are consecutive.
    pub lists: Vec<u32>,
    /// One record per tile that has curves: first list entry, number of list entries, and the
    /// tile's winding as described in the module documentation.
    pub tiles: Vec<[u32; 4]>,
    /// Quads as `[x0, x1, row, tile]` in tiles of their level, where `tile` is the record of
    /// the tile at `x0`, or [`QUAD_FILL`]. The records of a quad's tiles are consecutive.
    pub quads: Vec<i32>,
    /// The quads of each level. Level `k` has tiles of `TILE << k` reference pixels and serves
    /// zoom factors down to `1 / (1 << k)`. The last level is the single tile with all curves,
    /// whose quad `[0, 1, 0, tile]` stands for the whole artifact.
    pub levels: Vec<Level>,
}

impl Index {
    /// Build the index of `curves` for an artifact of `width` by `height` reference pixels.
    pub fn build(curves: &[Curve], fill_rule: Fill, width: f64, height: f64) -> Self {
        let mut index = Self::default();
        let extent = width.max(height);
        let mut level = 0;
        loop {
            index.push_level(curves, fill_rule, level);
            level += 1;
            if extent / f64::from(1_u32 << level) <= WHOLE_EXTENT {
                break;
            }
        }

        let tile = index.tiles.len();
        index
            .tiles
            .push([index.lists.len() as u32, curves.len() as u32, 0, 0]);
        index.lists.extend(0..curves.len() as u32);
        index.levels.push(Level {
            first_quad: (index.quads.len() / 4) as u32,
            band_quads: 1,
            fill_quads: 0,
        });
        index.quads.extend([0, 1, 0, tile as i32]);
        index
    }

    fn push_level(&mut self, curves: &[Curve], fill_rule: Fill, level: u32) {
        let size = f64::from(u32::from(TILE) << level);
        let margin = MARGIN * f64::from(1_u32 << level);
        let tile_of = |v: f64| (v / size).floor() as i32;

        // (row, column, curve) for every tile whose surroundings a curve's hull intersects.
        let mut entries: Vec<(i32, i32, u32)> = Vec::new();
        // Where chords cross the left edges of tile columns.
        let mut crossings: Vec<Crossing> = Vec::new();
        for (i, curve) in curves.iter().enumerate() {
            let hull = curve.points();
            let (y_min, y_max) = min_max(hull.map(|p| p.y));
            for row in tile_of(y_min - margin)..=tile_of(y_max + margin) {
                let top = f64::from(row) * size - margin;
                let Some((x_min, x_max)) = hull_x_range(hull, top, top + size + 2. * margin) else {
                    continue;
                };
                for col in tile_of(x_min - margin)..=tile_of(x_max + margin) {
                    entries.push((row, col, i as u32));
                }
            }
            let (x_min, x_max) = min_max([hull[0].x, hull[3].x]);
            // Columns whose left edge `x` satisfies `x_min <= x < x_max`.
            for col in (x_min / size).ceil() as i32..(x_max / size).ceil() as i32 {
                if let Some((y, sign)) = curve.chord_crossing(f64::from(col) * size) {
                    crossings.push(Crossing { col, y, sign });
                }
            }
        }
        entries.sort_unstable();
        crossings.sort_unstable_by(|a, b| a.col.cmp(&b.col).then(a.y.total_cmp(&b.y)));
        // The sum of the crossings of the left edge of `col` above `y`.
        let winding_above = |col: i32, y: f64| -> i32 {
            let start = crossings.partition_point(|c| c.col < col);
            crossings[start..]
                .iter()
                .take_while(|c| c.col == col && c.y < y)
                .map(|c| c.sign)
                .sum()
        };

        let first_quad = self.quads.len() / 4;
        let mut fill_quads = Vec::new();
        let mut i = 0;
        while i < entries.len() {
            let row = entries[i].0;
            let middle = (f64::from(row) + 0.5) * size;
            let mut previous: Option<i32> = None;
            while i < entries.len() && entries[i].0 == row {
                let col = entries[i].1;
                let left = f64::from(col) * size;
                let first_entry = self.lists.len();
                let mut winding = winding_above(col, middle);
                while i < entries.len() && (entries[i].0, entries[i].1) == (row, col) {
                    let curve = entries[i].2;
                    self.lists.push(curve);
                    if let Some((y, sign)) = curves[curve as usize].chord_crossing(left)
                        && y < middle
                    {
                        winding -= sign;
                    }
                    i += 1;
                }
                let tile = self.tiles.len();
                self.tiles.push([
                    first_entry as u32,
                    (self.lists.len() - first_entry) as u32,
                    winding as u32,
                    0,
                ]);
                if previous == Some(col - 1) {
                    let quad = self.quads.len() - 4;
                    self.quads[quad + 1] = col + 1;
                } else {
                    // No curve comes near the tiles in between, so they are all inside the path
                    // or all outside.
                    if let Some(previous) = previous
                        && is_filled(winding_above(previous + 1, middle), fill_rule)
                    {
                        fill_quads.extend([previous + 1, col, row, QUAD_FILL]);
                    }
                    self.quads.extend([col, col + 1, row, tile as i32]);
                }
                previous = Some(col);
            }
        }
        let band_quads = self.quads.len() / 4 - first_quad;
        self.levels.push(Level {
            first_quad: first_quad as u32,
            band_quads: band_quads as u32,
            fill_quads: (fill_quads.len() / 4) as u32,
        });
        self.quads.extend(fill_quads);
    }
}

/// The level to draw at `zoom` screen pixels per reference pixel, out of `levels` levels.
///
/// `web/renderer.js` has the same rule.
pub fn level_for(zoom: f64, levels: usize) -> usize {
    let level = if zoom >= 1. {
        0.
    } else {
        (-zoom.log2() - 1e-9).ceil()
    };
    (level as usize).min(levels - 1)
}

/// A chord crossing the left edge of a tile column.
struct Crossing {
    col: i32,
    y: f64,
    sign: i32,
}

fn min_max<const N: usize>(values: [f64; N]) -> (f64, f64) {
    values
        .iter()
        .fold((f64::INFINITY, f64::NEG_INFINITY), |(min, max), &v| {
            (min.min(v), max.max(v))
        })
}

/// The range of x coordinates of the convex hull of `points` between the horizontal lines at
/// `top` and `bottom`, if it reaches between them.
fn hull_x_range(points: [kurbo::Point; 4], top: f64, bottom: f64) -> Option<(f64, f64)> {
    let mut range: Option<(f64, f64)> = None;
    // The edges of the hull are among the segments between any two of the points, and the rest
    // of those segments are inside it.
    for (i, &a) in points.iter().enumerate() {
        for &b in &points[i + 1..] {
            if (a.y < top && b.y < top) || (a.y > bottom && b.y > bottom) {
                continue;
            }
            // The x coordinate of the end `p` of the segment, moved along it into the range.
            let clipped = |p: kurbo::Point| {
                let y = p.y.clamp(top, bottom);
                if y == p.y {
                    p.x
                } else {
                    a.x + (y - a.y) * (b.x - a.x) / (b.y - a.y)
                }
            };
            let (min, max) = min_max([clipped(a), clipped(b)]);
            range = Some(range.map_or((min, max), |(lo, hi)| (lo.min(min), hi.max(max))));
        }
    }
    range
}
