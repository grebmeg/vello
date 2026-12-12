// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

//! The CPU side of the sparse strips pipeline, as shared by baking and by the reference renderer.

use vello_common::fearless_simd::Level;
use vello_common::flatten::{self, FlattenCtx, Line};
use vello_common::geometry::RectU16;
use vello_common::kurbo::{Affine, BezPath, Rect, Shape, StrokeCtx};
use vello_common::peniko::Fill;
use vello_common::strip::{self, Strip};
use vello_common::tile::Tiles;

use crate::curves::STROKE_TOLERANCE;
use crate::shapes::{PathItem, Style};

/// Reusable state for turning paths into lines, tiles and strips.
#[derive(Debug)]
pub struct Rasterizer {
    level: Level,
    flatten_ctx: FlattenCtx,
    stroke_ctx: StrokeCtx,
    /// The tiles of the most recent [`Self::make_strips`] call, sorted.
    pub tiles: Tiles,
    /// The strips of the most recent [`Self::make_strips`] call.
    pub strips: Vec<Strip>,
}

impl Default for Rasterizer {
    fn default() -> Self {
        Self::new()
    }
}

impl Rasterizer {
    /// Create a rasterizer using the best SIMD level available.
    pub fn new() -> Self {
        let level = Level::new();
        Self {
            level,
            flatten_ctx: FlattenCtx::default(),
            stroke_ctx: StrokeCtx::default(),
            tiles: Tiles::new(level, 0, 0),
            strips: Vec::new(),
        }
    }

    /// The bounding box of `item` in object-local coordinates, including its stroke.
    pub fn bounding_box(&mut self, item: &PathItem) -> Rect {
        let bbox = match &item.style {
            Style::Fill(_) => item.path.bounding_box(),
            Style::Stroke(stroke) => {
                flatten::expand_stroke(&item.path, stroke, 0.1, &mut self.stroke_ctx);
                self.stroke_ctx.output().bounding_box()
            }
        };
        item.transform.transform_rect_bbox(bbox)
    }

    /// Flatten `item` under `transform` into `lines`, for a viewport of `width` by `height`.
    ///
    /// `transform` maps object-local coordinates to viewport pixels.
    pub fn flatten(
        &mut self,
        item: &PathItem,
        transform: Affine,
        width: u16,
        height: u16,
        lines: &mut Vec<Line>,
    ) {
        let transform = transform * item.transform;
        let cull_bbox = RectU16::new(0, 0, width, height);
        match &item.style {
            Style::Fill(_) => flatten::fill(
                self.level,
                &item.path,
                transform,
                lines,
                &mut self.flatten_ctx,
                cull_bbox,
            ),
            Style::Stroke(stroke) => flatten::stroke(
                self.level,
                &item.path,
                stroke,
                transform,
                lines,
                &mut self.flatten_ctx,
                &mut self.stroke_ctx,
                cull_bbox,
            ),
        }
    }

    /// The path whose fill shows `item`, mapped by `transform` from object-local coordinates.
    ///
    /// Strokes are expanded with a tolerance of [`STROKE_TOLERANCE`] in the mapped coordinates.
    pub fn outline(&mut self, item: &PathItem, transform: Affine) -> BezPath {
        let transform = transform * item.transform;
        match &item.style {
            Style::Fill(_) => transform * &item.path,
            Style::Stroke(stroke) => {
                let scale = transform.determinant().abs().sqrt().max(f64::MIN_POSITIVE);
                let tolerance = STROKE_TOLERANCE / scale;
                flatten::expand_stroke(&item.path, stroke, tolerance, &mut self.stroke_ctx);
                transform * self.stroke_ctx.output()
            }
        }
    }

    /// Generate the strips of `lines` into [`Self::strips`], appending their coverage to `alphas`.
    ///
    /// Strip alpha indices are absolute indices into `alphas`.
    pub fn make_strips(
        &mut self,
        lines: &[Line],
        fill_rule: Fill,
        width: u16,
        height: u16,
        alphas: &mut Vec<u8>,
    ) {
        self.tiles
            .make_tiles_analytic_aa(self.level, lines, width, height);
        self.tiles.sort_tiles();
        self.strips.clear();
        strip::render(
            self.level,
            &self.tiles,
            &mut self.strips,
            alphas,
            fill_rule,
            None,
            lines,
        );
    }
}

/// The fill rule used to rasterize `item`. Strokes are expanded to non-zero outlines.
pub fn fill_rule(item: &PathItem) -> Fill {
    match item.style {
        Style::Fill(rule) => rule,
        Style::Stroke(_) => Fill::NonZero,
    }
}
