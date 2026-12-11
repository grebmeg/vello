// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

//! The reference renderer: strips regenerated for the current transform, as Vello GPU does today.

use vello_common::flatten::{Line, Point};
use vello_common::geometry::RectU16;
use vello_common::kurbo::Affine;
use vello_common::peniko::Fill;
use vello_common::strip::visit_strip_fill_segments;
use vello_common::tile::Tile;

use crate::raster::{Rasterizer, fill_rule};
use crate::shapes::PathItem;

/// The strips of one frame, ready for upload.
#[derive(Debug, Default)]
pub struct Reference {
    width: u16,
    height: u16,
    lines: Vec<Line>,
    /// Strip instances in painter's order, four words each:
    /// `x | y << 16`, `width | has_alpha << 16`, first alpha column, premultiplied RGBA8 color.
    pub instances: Vec<u32>,
    /// Coverage bytes, four per pixel column.
    pub alphas: Vec<u8>,
}

impl Reference {
    /// Start a frame for a viewport of `width` by `height` pixels.
    pub fn begin(&mut self, width: u16, height: u16) {
        self.width = width;
        self.height = height;
        self.instances.clear();
        self.alphas.clear();
    }

    /// Draw `item` with `transform` mapping object-local coordinates to viewport pixels.
    ///
    /// The path is flattened at `detail` times the resolution of the viewport, which divides
    /// the flattening tolerance by as much. `detail` is reduced if the viewport is too large.
    pub fn add_item(
        &mut self,
        raster: &mut Rasterizer,
        item: &PathItem,
        transform: Affine,
        detail: f64,
        color: u32,
    ) {
        let size = f64::from(self.width.max(self.height).max(1));
        let detail = detail.min((f64::from(u16::MAX) / size).floor()).max(1.);
        let scaled = |v: u16| (f64::from(v) * detail) as u16;
        let mut lines = core::mem::take(&mut self.lines);
        raster.flatten(
            item,
            Affine::scale(detail) * transform,
            scaled(self.width),
            scaled(self.height),
            &mut lines,
        );
        if detail != 1. {
            let map = |p: Point| {
                Point::new(
                    (f64::from(p.x) / detail) as f32,
                    (f64::from(p.y) / detail) as f32,
                )
            };
            for line in &mut lines {
                *line = Line::new(map(line.p0), map(line.p1));
            }
        }
        self.add_strips(raster, &lines, fill_rule(item), color);
        self.lines = lines;
    }

    /// Draw already flattened `lines`, mapped to viewport pixels as `p * zoom + offset`.
    pub fn add_lines(
        &mut self,
        raster: &mut Rasterizer,
        lines: &[Line],
        zoom: f64,
        offset: [f64; 2],
        fill_rule: Fill,
        color: u32,
    ) {
        let map = |p: Point| {
            Point::new(
                (f64::from(p.x) * zoom + offset[0]) as f32,
                (f64::from(p.y) * zoom + offset[1]) as f32,
            )
        };
        let mut mapped = core::mem::take(&mut self.lines);
        mapped.clear();
        mapped.extend(
            lines
                .iter()
                .map(|line| Line::new(map(line.p0), map(line.p1))),
        );
        self.add_strips(raster, &mapped, fill_rule, color);
        self.lines = mapped;
    }

    fn add_strips(&mut self, raster: &mut Rasterizer, lines: &[Line], fill_rule: Fill, color: u32) {
        raster.make_strips(lines, fill_rule, self.width, self.height, &mut self.alphas);
        let bounds = RectU16::new(
            0,
            0,
            self.width.div_ceil(Tile::WIDTH),
            self.height.div_ceil(Tile::HEIGHT),
        );
        let position = |x: u16, y: u16| u32::from(x) | (u32::from(y) << 16);
        visit_strip_fill_segments(
            &raster.strips,
            bounds,
            &mut self.instances,
            |instances, segment| {
                instances.extend([
                    position(segment.x0(), segment.y()),
                    u32::from(segment.x1() - segment.x0()) | (1 << 16),
                    segment.alpha_idx / u32::from(Tile::HEIGHT),
                    color,
                ]);
            },
            |instances, segment| {
                instances.extend([
                    position(segment.x0(), segment.y()),
                    u32::from(segment.x1() - segment.x0()),
                    0,
                    color,
                ]);
            },
        );
    }

    /// The coverage bytes packed one pixel column per word, as the shaders read them.
    pub fn alpha_words(&self) -> impl Iterator<Item = u32> + '_ {
        self.alphas
            .as_chunks::<4>()
            .0
            .iter()
            .map(|column| u32::from_le_bytes(*column))
    }
}
