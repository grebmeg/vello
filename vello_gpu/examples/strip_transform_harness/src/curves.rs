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
//! A tile therefore has a list of the curves near it and one number, its winding: the sum of the
//! crossings of the tile's left edge above the tile, by the curves that are not near it. A
//! fragment adds the contributions of the tile's curves to that number.
//!
//! "Near" means that the convex hull of the curve intersects the tile grown by a margin on
//! every side. The curves outside are away from the footprint of any pixel whose center is in
//! the tile, as long as the footprint is at most twice the margin wide. Zooming out makes the
//! footprint larger, so there are several tile grids, each for a range of zoom factors, with
//! larger tiles and a larger margin for smaller zoom factors. See [`IndexOptions`]. The last
//! level has no grid: it is a single tile with all curves, for when the whole path is a few
//! pixels large.
//!
//! # Storage
//!
//! Consecutive curves of a subpath share a point, so a curve is stored as one record: its end
//! point, two deviations and its bend. Its start point is the point of the record before it.
//! The first record of a subpath has only a point. See [`records`].
//!
//! A tile's curves are mostly consecutive, so its list holds runs of records. Most tiles have a
//! single run, which is stored in the tile's quad. See [`Index::quads`].

use vello_common::flatten::{Line, Point};
use vello_common::kurbo::{self, BezPath, CubicBez, ParamCurve, PathEl, QuadBez};
use vello_common::peniko::Fill;

use crate::artifact::is_filled;

/// The largest bend of a curve, in reference pixels. See [`Curve::sqrt_bend`].
///
/// Curves that bend more are split when baking. This bounds how far control points are from
/// their chord, and the number of pieces the shader needs at a given zoom.
pub const MAX_BEND: f64 = 1.5;

/// The accuracy, in reference pixels, of the outlines of strokes. This becomes visible at a zoom
/// of about 0.25 divided by this. Filled paths are stored as they are.
pub const STROKE_TOLERANCE: f64 = 1. / 1024.;

/// How far around a tile its curves are collected, in screen pixels at the smallest zoom factor
/// that the tile's level is drawn at.
///
/// A pixel's footprint is one such pixel wide, so half a pixel would do. The rest absorbs
/// rounding in the shader.
pub const MARGIN: f64 = 0.625;

/// The most pieces a curve is flattened into, here and in the shader.
pub const MAX_SUBDIVISIONS: u32 = 64;

/// The flattening tolerance of Vello's strip generation, in pixels.
pub const DEFAULT_TOLERANCE: f64 = 0.25;

/// The number of units of [`Curve::d1`] and [`Curve::d2`] per reference pixel.
pub const DEVIATION_SCALE: f64 = 16384.;

/// The largest deviation that a record can hold. Deviations take 14 bits each.
const MAX_DEVIATION: f64 = 8191.;

/// The number of units of [`Curve::sqrt_bend`] per square root of a reference pixel.
pub const SQRT_BEND_SCALE: f64 = 200.;

/// The most curves in one run of a tile's list.
pub const MAX_RUN: u32 = 256;

/// The number of records that list entries can address.
const MAX_RECORDS: usize = 1 << 24;

/// A path is drawn as a whole, without a tile grid, while it is at most this many pixels wide
/// and high.
const WHOLE_EXTENT: f64 = 16.;

/// A cubic Bézier curve in reference space.
///
/// The control points are `p0 + (p3 - p0) / 3 + d1` and `p0 + (p3 - p0) * 2 / 3 + d2`, so that
/// the curve is its chord plus `3 t (1 - t) ((1 - t) d1 + t d2)`. Straight lines have no
/// deviations.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Curve {
    /// Start point. Equal to the end point of the previous curve of the same subpath.
    pub p0: [f32; 2],
    /// End point.
    pub p3: [f32; 2],
    /// How far the first control point is from the point at a third of the chord, in units of
    /// `1 / DEVIATION_SCALE` reference pixels.
    pub d1: [i16; 2],
    /// How far the second control point is from the point at two thirds of the chord.
    pub d2: [i16; 2],
}

impl Curve {
    /// A measure of how far the curve is from its chord, as its square root in units of
    /// `1 / SQRT_BEND_SCALE`, rounded up to at most 255. Zero for a line.
    ///
    /// The bend is three times the larger of the second differences `|p0 - 2 p1 + p2|` and
    /// `|p1 - 2 p2 + p3|` of the control points. Split into `n` equal parts, the curve stays
    /// within `bend / (4 n²)` of the chords of the parts.
    pub fn sqrt_bend(&self) -> u32 {
        let [d1, d2] = [self.d1, self.d2].map(|d| kurbo::Vec2::new(d[0].into(), d[1].into()));
        let bend = 3. * (d2 - 2. * d1).hypot().max((d1 - 2. * d2).hypot()) / DEVIATION_SCALE;
        (bend.sqrt() * SQRT_BEND_SCALE).ceil().min(255.) as u32
    }

    /// The number of line pieces the curve is flattened into, given [`sqrt_detail`].
    pub fn subdivisions(&self, sqrt_detail: f32) -> u32 {
        subdivisions(self.sqrt_bend(), sqrt_detail)
    }

    /// The control points.
    pub fn points(&self) -> [kurbo::Point; 4] {
        let (p0, p3) = (point(self.p0), point(self.p3));
        let deviation = |d: [i16; 2]| {
            kurbo::Vec2::new(
                f64::from(d[0]) / DEVIATION_SCALE,
                f64::from(d[1]) / DEVIATION_SCALE,
            )
        };
        [
            p0,
            p0.lerp(p3, 1. / 3.) + deviation(self.d1),
            p0.lerp(p3, 2. / 3.) + deviation(self.d2),
            p3,
        ]
    }

    /// The point at parameter `t`.
    fn eval(&self, t: f64) -> kurbo::Point {
        let (p0, p3) = (point(self.p0), point(self.p3));
        let d = |k: usize| (1. - t) * f64::from(self.d1[k]) + t * f64::from(self.d2[k]);
        let scale = 3. * t * (1. - t) / DEVIATION_SCALE;
        p0.lerp(p3, t) + scale * kurbo::Vec2::new(d(0), d(1))
    }

    /// Where the chord from `p0` to `p3` crosses the vertical line at `x`: the y coordinate, and
    /// minus one for a crossing from left to right or plus one for one from right to left.
    ///
    /// A point exactly on the line counts as being left of it, as in the shader.
    fn chord_crossing(&self, x: f64) -> Option<(f64, i32)> {
        let (p0, p3) = (point(self.p0), point(self.p3));
        let (right0, right3) = (p0.x > x, p3.x > x);
        if right0 == right3 {
            return None;
        }
        let y = p0.y + (x - p0.x) * (p3.y - p0.y) / (p3.x - p0.x);
        Some((y, i32::from(right0) - i32::from(right3)))
    }
}

/// The number of line pieces a curve with the given [`Curve::sqrt_bend`] is flattened into,
/// given [`sqrt_detail`].
///
/// The shader computes this with the same single multiplication, so that it flattens exactly
/// like [`flatten`].
pub fn subdivisions(sqrt_bend: u32, sqrt_detail: f32) -> u32 {
    ((sqrt_bend as f32 * sqrt_detail).ceil() as u32).clamp(1, MAX_SUBDIVISIONS)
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
        let [p0, p1, p2, p3] = [cubic.p0, cubic.p1, cubic.p2, cubic.p3].map(kurbo::Point::to_vec2);
        let bend = 3. * (p0 - 2. * p1 + p2).hypot().max((p1 - 2. * p2 + p3).hypot());
        self.current = cubic.p3;
        if !bend.is_finite() {
            self.finite = false;
            return;
        }
        // The parts of a curve split into `n` equal parts bend `n²` times less.
        let parts = (bend / MAX_BEND).sqrt().ceil().max(1.);
        for i in 0..parts as u32 {
            let part = cubic.subsegment(f64::from(i) / parts..f64::from(i + 1) / parts);
            let p0 = self.last;
            let p3 = self.stored(part.p3);
            self.last = p3;
            // Relative to the chord as stored, which is the one that the shader sees.
            let (start, end) = (point(p0), point(p3));
            let d1 = deviation(part.p1 - start.lerp(end, 1. / 3.));
            let d2 = deviation(part.p2 - start.lerp(end, 2. / 3.));
            if p0 != p3 || d1 != [0; 2] || d2 != [0; 2] {
                self.curves.push(Curve { p0, p3, d1, d2 });
            }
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
                p3,
                d1: [0; 2],
                d2: [0; 2],
            });
        }
    }
}

fn point(p: [f32; 2]) -> kurbo::Point {
    kurbo::Point::new(f64::from(p[0]), f64::from(p[1]))
}

/// A deviation in the units of [`Curve::d1`].
///
/// Deviations are at most a third of [`MAX_BEND`] long, which is the most that fits.
fn deviation(d: kurbo::Vec2) -> [i16; 2] {
    [d.x, d.y].map(|v| {
        (v * DEVIATION_SCALE)
            .round()
            .clamp(-MAX_DEVIATION, MAX_DEVIATION) as i16
    })
}

/// The factor that turns [`Curve::sqrt_bend`] into the number of pieces that keep a curve within
/// `tolerance` screen pixels at `zoom` screen pixels per reference pixel.
///
/// A piece of a curve that is split into `n` equal parts is at most `bend / (4 n²)` away from
/// its chord. The page computes the same value for the shader.
pub fn sqrt_detail(zoom: f64, tolerance: f64) -> f32 {
    ((zoom / (4. * tolerance)).sqrt() / SQRT_BEND_SCALE) as f32
}

/// Append the lines that the shader flattens `curves` into, in reference space.
pub fn flatten(curves: &[Curve], zoom: f64, tolerance: f64, lines: &mut Vec<Line>) {
    let sqrt_detail = sqrt_detail(zoom, tolerance);
    let stored = |p: kurbo::Point| Point::new(p.x as f32, p.y as f32);
    for curve in curves {
        let pieces = curve.subdivisions(sqrt_detail);
        let mut previous = Point::new(curve.p0[0], curve.p0[1]);
        for i in 1..=pieces {
            let point = if i == pieces {
                Point::new(curve.p3[0], curve.p3[1])
            } else {
                stored(curve.eval(f64::from(i) / f64::from(pieces)))
            };
            lines.push(Line::new(previous, point));
            previous = point;
        }
    }
}

/// The records that store `curves`: four words each, and the index of the record of every curve.
///
/// A record is `[x, y, first, second]`: the bits of the end point of a curve, and two words
/// with a deviation each as `x & 0x3fff | (y & 0x3fff) << 14`. The top four bits of `first` and
/// of `second` are the low and the high half of [`Curve::sqrt_bend`]. See [`unpack_record`].
///
/// The curve starts at the point of the record before it. Where a curve does not start at the
/// end of the curve before it, a record with only its start point comes first.
pub fn records(curves: &[Curve]) -> (Vec<u32>, Vec<u32>) {
    let mut words = Vec::with_capacity(curves.len() * 4 + 4);
    let mut indices = Vec::with_capacity(curves.len());
    let mut last = None;
    let pack = |d: [i16; 2], bits: u32| {
        (d[0] as u32 & 0x3fff) | ((d[1] as u32 & 0x3fff) << 14) | ((bits & 0xf) << 28)
    };
    for curve in curves {
        if last != Some(curve.p0) {
            words.extend([curve.p0[0].to_bits(), curve.p0[1].to_bits(), 0, 0]);
        }
        indices.push((words.len() / 4) as u32);
        let sqrt_bend = curve.sqrt_bend();
        words.extend([
            curve.p3[0].to_bits(),
            curve.p3[1].to_bits(),
            pack(curve.d1, sqrt_bend),
            pack(curve.d2, sqrt_bend >> 4),
        ]);
        last = Some(curve.p3);
    }
    assert!(
        words.len() / 4 <= MAX_RECORDS,
        "a path has too many curves for its index"
    );
    (words, indices)
}

/// The deviations and [`Curve::sqrt_bend`] of a curve, from the last two words of its record.
pub fn unpack_record(first: u32, second: u32) -> ([i16; 2], [i16; 2], u32) {
    // Sign-extends the 14 bits above `shift`.
    let field = |word: u32, shift: u32| ((word << (18 - shift)) as i32 >> 18) as i16;
    (
        [field(first, 0), field(first, 14)],
        [field(second, 0), field(second, 14)],
        (first >> 28) | ((second >> 28) << 4),
    )
}

/// The tile grids of an [`Index`].
///
/// Level `k` has tiles of `finest_tile * ratio^k` reference pixels. It is drawn at the zoom
/// factors at which its tiles are at least `tile_pixels` screen pixels large and those of
/// level `k - 1` are not. The first level is also drawn at all larger zoom factors.
///
/// Smaller tiles on screen have fewer curves each, which is less work per fragment. They take
/// more memory: more tiles, and for the same range of zoom factors, more levels.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct IndexOptions {
    /// The size of the tiles of the first level, in reference pixels. A power of two, and at
    /// least one: the tile coordinates of a quad take 16 bits.
    pub finest_tile: f64,
    /// How much larger the tiles of a level are than those of the level before. A power of two
    /// larger than one.
    pub ratio: f64,
    /// The smallest size at which tiles are drawn, in screen pixels. At least one.
    pub tile_pixels: f64,
}

impl Default for IndexOptions {
    fn default() -> Self {
        Self {
            finest_tile: 4.,
            ratio: 2.,
            tile_pixels: 4.,
        }
    }
}

/// One level of an [`Index`].
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Level {
    /// Index of the level's first quad.
    pub first_quad: u32,
    /// Number of quads with curves, one per tile. They come first.
    pub band_quads: u32,
    /// Number of quads without curves. Their fragments are fully covered.
    pub fill_quads: u32,
    /// The size of the level's tiles in reference pixels, or zero for the level that has the
    /// whole artifact as its single tile.
    pub tile: f64,
    /// The smallest zoom factor, in screen pixels per reference pixel, to draw the level at.
    pub min_zoom: f64,
}

/// Which curves each tile needs, for every level.
#[derive(Clone, Debug, Default)]
pub struct Index {
    /// Runs of curves as `first record | (count - 1) << 24`. A tile's runs are consecutive.
    pub lists: Vec<u32>,
    /// Quads as `[x & 0xffff | width << 16, row & 0xffff | winding << 16, runs, number of
    /// runs]`, with `x`, `width` and `row` in tiles of their level. See [`quad`]. `runs` is the
    /// index of the first run in [`Self::lists`], or for a single run, the run itself. A
    /// fragment starts from the winding and adds the contributions of the curves of the runs.
    pub quads: Vec<i32>,
    /// The levels, from the one for the largest zoom factors to the one for the smallest.
    pub levels: Vec<Level>,
}

/// A quad that covers the tiles `x..x + width` of `row`, for [`Index::quads`].
///
/// Tiles left of and above the artifact have negative coordinates.
pub fn quad(x: i32, width: i32, row: i32, winding: i32, runs: u32, run_count: usize) -> [i32; 4] {
    let signed = i32::from(i16::MIN)..=i32::from(i16::MAX);
    debug_assert!(
        signed.contains(&x) && signed.contains(&row) && (0..=i32::from(i16::MAX)).contains(&width),
        "tile coordinates fit in 16 bits"
    );
    let winding = winding.clamp(*signed.start(), *signed.end());
    [
        (x & 0xffff) | (width << 16),
        (row & 0xffff) | (winding << 16),
        runs as i32,
        run_count as i32,
    ]
}

/// `[x, width, row, winding]` of a quad made by [`quad`].
pub fn unpack_quad(quad: [i32; 4]) -> [i32; 4] {
    [
        (quad[0] << 16) >> 16,
        quad[0] >> 16,
        (quad[1] << 16) >> 16,
        quad[1] >> 16,
    ]
}

impl Index {
    /// Build the index of `curves`, whose records have the indices `records`, for an artifact
    /// of `width` by `height` reference pixels.
    pub fn build(
        curves: &[Curve],
        records: &[u32],
        fill_rule: Fill,
        width: f64,
        height: f64,
        options: IndexOptions,
    ) -> Self {
        let mut index = Self::default();
        let extent = width.max(height);
        let mut tile = options.finest_tile;
        loop {
            let min_zoom = options.tile_pixels / tile;
            index.push_level(curves, records, fill_rule, tile, min_zoom);
            if extent * min_zoom <= WHOLE_EXTENT {
                break;
            }
            tile *= options.ratio;
        }

        let all: Vec<u32> = (0..curves.len() as u32).collect();
        let (runs, run_count) = index.push_runs(&all, records);
        index.levels.push(Level {
            first_quad: (index.quads.len() / 4) as u32,
            band_quads: 1,
            fill_quads: 0,
            tile: 0.,
            min_zoom: 0.,
        });
        index.quads.extend(quad(0, 1, 0, 0, runs, run_count));
        index
    }

    /// Append the runs of `curves`, which are indices of curves in ascending order. Returns the
    /// last two values of the quad of a tile with these curves.
    fn push_runs(&mut self, curves: &[u32], records: &[u32]) -> (u32, usize) {
        let first_run = self.lists.len();
        let mut i = 0;
        while i < curves.len() {
            let first = records[curves[i] as usize];
            let mut count = 1;
            while count < MAX_RUN
                && curves
                    .get(i + count as usize)
                    .is_some_and(|&curve| records[curve as usize] == first + count)
            {
                count += 1;
            }
            self.lists.push(first | ((count - 1) << 24));
            i += count as usize;
        }
        match self.lists.len() - first_run {
            1 => (self.lists.pop().unwrap(), 1),
            run_count => (first_run as u32, run_count),
        }
    }

    fn push_level(
        &mut self,
        curves: &[Curve],
        records: &[u32],
        fill_rule: Fill,
        size: f64,
        min_zoom: f64,
    ) {
        let margin = MARGIN / min_zoom;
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
        let mut tile_curves = Vec::new();
        let mut i = 0;
        while i < entries.len() {
            let row = entries[i].0;
            let middle = (f64::from(row) + 0.5) * size;
            let mut previous: Option<i32> = None;
            while i < entries.len() && entries[i].0 == row {
                let col = entries[i].1;
                let left = f64::from(col) * size;
                let mut winding = winding_above(col, middle);
                tile_curves.clear();
                while i < entries.len() && (entries[i].0, entries[i].1) == (row, col) {
                    let curve = entries[i].2;
                    tile_curves.push(curve);
                    if let Some((y, sign)) = curves[curve as usize].chord_crossing(left)
                        && y < middle
                    {
                        winding -= sign;
                    }
                    i += 1;
                }
                // No curve comes near the tiles in between, so they are all inside the path or
                // all outside.
                if let Some(previous) = previous
                    && previous + 1 < col
                {
                    let between = winding_above(previous + 1, middle);
                    if is_filled(between, fill_rule) {
                        let width = col - previous - 1;
                        fill_quads.extend(quad(previous + 1, width, row, between, 0, 0));
                    }
                }
                let (runs, run_count) = self.push_runs(&tile_curves, records);
                self.quads
                    .extend(quad(col, 1, row, winding, runs, run_count));
                previous = Some(col);
            }
        }
        let band_quads = self.quads.len() / 4 - first_quad;
        self.levels.push(Level {
            first_quad: first_quad as u32,
            band_quads: band_quads as u32,
            fill_quads: (fill_quads.len() / 4) as u32,
            tile: size,
            min_zoom,
        });
        self.quads.extend(fill_quads);
    }
}

/// The level to draw at `zoom` screen pixels per reference pixel.
///
/// `web/renderer.js` has the same rule.
pub fn level_for(levels: &[Level], zoom: f64) -> usize {
    levels
        .iter()
        .position(|level| zoom >= level.min_zoom)
        .unwrap_or(levels.len() - 1)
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

#[cfg(test)]
mod tests {
    use super::*;

    /// A closed curved shape and a triangle, as two subpaths.
    fn sample() -> Vec<Curve> {
        let mut path = BezPath::new();
        path.move_to((10., 12.));
        path.curve_to((70., -90.), (-40., 160.), (90., 14.));
        path.quad_to((60., 80.), (20., 70.));
        path.close_path();
        path.move_to((120., 20.));
        path.line_to((180., 90.));
        path.line_to((110., 70.));
        path.close_path();
        let mut curves = Vec::new();
        collect(&path, &mut curves);
        curves
    }

    #[test]
    fn curves_are_split_until_their_deviations_fit() {
        let curves = sample();
        // The first cubic alone bends far more than `MAX_BEND`.
        assert!(curves.len() > 20, "{} curves", curves.len());
        let limit = (MAX_BEND.sqrt() * SQRT_BEND_SCALE).ceil() as u32 + 1;
        for curve in &curves {
            assert!(curve.sqrt_bend() <= limit, "{curve:?}");
            for d in [curve.d1, curve.d2].as_flattened() {
                assert!(f64::from(d.abs()) < MAX_DEVIATION, "{curve:?}");
            }
            let line = curve.d1 == [0; 2] && curve.d2 == [0; 2];
            assert_eq!(curve.sqrt_bend() == 0, line, "{curve:?}");
        }
    }

    #[test]
    fn records_hold_the_curves() {
        let curves = sample();
        let (words, indices) = records(&curves);
        let records = words.as_chunks::<4>().0;
        // One more record per subpath, for its first point.
        assert_eq!(records.len(), curves.len() + 2);
        let point = |record: [u32; 4]| [f32::from_bits(record[0]), f32::from_bits(record[1])];
        for (curve, &index) in curves.iter().zip(&indices) {
            let record = records[index as usize];
            assert_eq!(point(records[index as usize - 1]), curve.p0);
            assert_eq!(point(record), curve.p3);
            assert_eq!(
                unpack_record(record[2], record[3]),
                (curve.d1, curve.d2, curve.sqrt_bend())
            );
        }
    }

    #[test]
    fn quads_hold_negative_tiles_and_windings() {
        let packed = quad(-1, 3, -2, -5, 77, 2);
        assert_eq!(unpack_quad(packed), [-1, 3, -2, -5]);
        assert_eq!(packed[2..], [77, 2]);
        assert_eq!(unpack_quad(quad(40, 1, 7, 2, 0, 0)), [40, 1, 7, 2]);
    }

    #[test]
    fn a_single_run_is_stored_in_its_quad() {
        let curves = sample();
        let (words, indices) = records(&curves);
        let options = IndexOptions::default();
        let index = Index::build(&curves, &indices, Fill::NonZero, 200., 120., options);
        let mut listed = 0;
        let mut single = 0;
        for level in &index.levels {
            let first = level.first_quad as usize;
            let quads = &index.quads.as_chunks::<4>().0[first..][..level.band_quads as usize];
            for quad in quads {
                let runs = match quad[3] {
                    1 => {
                        single += 1;
                        vec![quad[2] as u32]
                    }
                    count => {
                        // The lists are in the order of the quads.
                        assert_eq!(quad[2], listed);
                        listed += count;
                        index.lists[quad[2] as usize..][..count as usize].to_vec()
                    }
                };
                assert!(!runs.is_empty());
                for run in runs {
                    let (first, count) = (run & 0xff_ffff, (run >> 24) + 1);
                    // The record before a run has the point at which the run starts.
                    assert!(first >= 1 && ((first + count) as usize) <= words.len() / 4);
                    assert!(indices.contains(&first));
                }
            }
        }
        assert_eq!(listed as usize, index.lists.len());
        assert!(single > 0 && listed > 0);
        // The last level has the whole path in one tile: both subpaths, each as one run.
        let whole =
            index.quads.as_chunks::<4>().0[index.levels.last().unwrap().first_quad as usize];
        assert_eq!(whole[3], 2);
    }

    #[test]
    fn levels_follow_the_zoom() {
        let curves = sample();
        let (_, indices) = records(&curves);
        let options = IndexOptions {
            finest_tile: 2.,
            ratio: 4.,
            tile_pixels: 4.,
        };
        let index = Index::build(&curves, &indices, Fill::NonZero, 200., 120., options);
        let tiles: Vec<f64> = index.levels.iter().map(|level| level.tile).collect();
        assert_eq!(tiles, [2., 8., 32., 128., 0.]);
        // Tiles are at least `tile_pixels` large on screen, except those of the first level.
        for (zoom, level) in [(64., 0), (2., 0), (1.9, 1), (0.5, 1), (0.49, 2), (0.04, 3)] {
            assert_eq!(level_for(&index.levels, zoom), level, "zoom {zoom}");
        }
        // The whole path is a single tile once it is at most `WHOLE_EXTENT` pixels large.
        assert_eq!(level_for(&index.levels, 0.03), 4);
    }
}
