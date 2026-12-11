// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

//! The render context that scripts draw into through `ctx`.

use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;

use skrifa::instance::{LocationRef, Size};
use skrifa::{FontRef, MetadataProvider};
use vello_cpu::filter_effects::Filter;
use vello_cpu::kurbo::{Affine, BezPath, Point, Rect, Stroke};
use vello_cpu::peniko::{BlendMode, Blob, Fill, FontData};
use vello_cpu::{Glyph, PaintType, Pixmap, RenderContext, Resources};

use crate::values::{ImagePaint, Res, error, is_finite_path};

const ROBOTO: &[u8] = include_bytes!("../../assets/roboto/Roboto-Regular.ttf");

/// The maximum number of draw calls in a frame, which keeps a runaway loop from making the
/// renderer run out of memory.
pub(crate) const MAX_DRAW_CALLS: usize = 200_000;

/// The maximum number of layers and clips that can be pushed at the same time.
const MAX_DEPTH: usize = 256;

/// Layers and clips that a script has pushed and not yet popped.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Pushed {
    Layer,
    Clip,
}

/// Drawing state shared between the playground and the script's `ctx` handle.
pub(crate) struct Canvas {
    ctx: RenderContext,
    resources: Resources,
    font: FontData,
    /// Maps the script's logical pixels to device pixels.
    root: Affine,
    /// The transform set by the script, before `root` is applied.
    transform: Affine,
    stack: Vec<Pushed>,
    pub(crate) draw_calls: usize,
    /// Size of the render target in logical pixels.
    pub(crate) width: f64,
    pub(crate) height: f64,
    pub(crate) warnings: Vec<String>,
}

impl std::fmt::Debug for Canvas {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Canvas")
            .field("width", &self.width)
            .field("height", &self.height)
            .field("draw_calls", &self.draw_calls)
            .finish_non_exhaustive()
    }
}

/// The handle to the [`Canvas`] that scripts see as `ctx`.
///
/// Cloning the handle, for example by passing `ctx` to a script function, shares the canvas.
#[derive(Clone, Debug)]
pub(crate) struct Ctx(pub(crate) Rc<RefCell<Canvas>>);

impl Canvas {
    pub(crate) fn new() -> Self {
        Self {
            ctx: RenderContext::new(1, 1),
            resources: Resources::new(),
            font: FontData::new(Blob::new(Arc::new(ROBOTO)), 0),
            root: Affine::IDENTITY,
            transform: Affine::IDENTITY,
            stack: Vec::new(),
            draw_calls: 0,
            width: 1.0,
            height: 1.0,
            warnings: Vec::new(),
        }
    }

    /// Prepares for a new frame of `width` by `height` device pixels, where each logical pixel
    /// covers `scale` device pixels.
    pub(crate) fn begin_frame(&mut self, width: u16, height: u16, scale: f64) {
        let (width, height) = (width.max(1), height.max(1));
        if (self.ctx.width(), self.ctx.height()) == (width, height) {
            self.ctx.reset();
        } else {
            self.ctx = RenderContext::new(width, height);
        }
        let scale = if scale.is_finite() && scale > 0.0 {
            scale
        } else {
            1.0
        };
        self.root = Affine::scale(scale);
        self.transform = Affine::IDENTITY;
        self.ctx.set_transform(self.root);
        self.stack.clear();
        self.draw_calls = 0;
        self.width = f64::from(width) / scale;
        self.height = f64::from(height) / scale;
        self.warnings.clear();
    }

    /// Pops the layers and clips that the script left pushed.
    pub(crate) fn end_frame(&mut self) {
        if !self.stack.is_empty() {
            self.warnings.push(format!(
                "{} layer(s) or clip(s) were never popped; they were popped at the end of the frame",
                self.stack.len()
            ));
        }
        while let Some(pushed) = self.stack.pop() {
            match pushed {
                Pushed::Layer => self.ctx.pop_layer(),
                Pushed::Clip => self.ctx.pop_clip(),
            }
        }
    }

    /// Renders the frame into `target`, resizing it to the frame size if needed.
    pub(crate) fn render(&mut self, target: &mut Pixmap) {
        if (target.width(), target.height()) != (self.ctx.width(), self.ctx.height()) {
            *target = Pixmap::new(self.ctx.width(), self.ctx.height());
        }
        self.ctx.flush();
        self.ctx.render(target, &mut self.resources);
    }

    fn count_draw(&mut self) -> Res<()> {
        self.draw_calls += 1;
        if self.draw_calls > MAX_DRAW_CALLS {
            return error(format!(
                "more than {MAX_DRAW_CALLS} draw calls in one frame; is a loop running away?"
            ));
        }
        Ok(())
    }

    /// Counts a draw call, and returns whether `path` can be drawn.
    fn begin_draw(&mut self, path: &BezPath) -> Res<bool> {
        self.count_draw()?;
        if is_finite_path(path) {
            Ok(true)
        } else {
            self.warn_once("skipped a shape with non-finite (NaN or infinite) coordinates");
            Ok(false)
        }
    }

    fn warn_once(&mut self, warning: &str) {
        if !self.warnings.iter().any(|w| w == warning) {
            self.warnings.push(warning.to_owned());
        }
    }

    pub(crate) fn transform(&self) -> Affine {
        self.transform
    }

    pub(crate) fn set_transform(&mut self, transform: Affine) -> Res<()> {
        if !transform.is_finite() {
            return error("the transform has non-finite (NaN or infinite) coefficients");
        }
        self.transform = transform;
        self.ctx.set_transform(self.root * transform);
        Ok(())
    }

    pub(crate) fn set_paint_transform(&mut self, transform: Affine) -> Res<()> {
        if !transform.is_finite() {
            return error("the paint transform has non-finite (NaN or infinite) coefficients");
        }
        self.ctx.set_paint_transform(transform);
        Ok(())
    }

    pub(crate) fn reset_paint_transform(&mut self) {
        self.ctx.reset_paint_transform();
    }

    pub(crate) fn set_paint(&mut self, paint: PaintType) {
        self.ctx.set_paint(paint);
    }

    pub(crate) fn set_stroke(&mut self, stroke: Stroke) -> Res<()> {
        if !stroke.width.is_finite() || stroke.width < 0.0 {
            return error(format!(
                "stroke width must be a non-negative number, found {}",
                stroke.width
            ));
        }
        self.ctx.set_stroke(stroke);
        Ok(())
    }

    pub(crate) fn set_fill_rule(&mut self, fill: Fill) {
        self.ctx.set_fill_rule(fill);
    }

    pub(crate) fn fill_path(&mut self, path: &BezPath) -> Res<()> {
        if self.begin_draw(path)? {
            self.ctx.fill_path(path);
        }
        Ok(())
    }

    pub(crate) fn stroke_path(&mut self, path: &BezPath) -> Res<()> {
        if self.begin_draw(path)? {
            self.ctx.stroke_path(path);
        }
        Ok(())
    }

    pub(crate) fn fill_rect(&mut self, rect: &Rect) -> Res<()> {
        self.count_draw()?;
        if rect.is_finite() {
            self.ctx.fill_rect(rect);
        }
        Ok(())
    }

    pub(crate) fn stroke_rect(&mut self, rect: &Rect) -> Res<()> {
        self.count_draw()?;
        if rect.is_finite() {
            self.ctx.stroke_rect(rect);
        }
        Ok(())
    }

    pub(crate) fn fill_blurred_rounded_rect(
        &mut self,
        rect: &Rect,
        radius: f32,
        std_dev: f32,
    ) -> Res<()> {
        self.count_draw()?;
        if rect.is_finite() && radius.is_finite() && std_dev.is_finite() {
            self.ctx
                .fill_blurred_rounded_rect(rect, radius.max(0.0), std_dev.max(0.0));
        }
        Ok(())
    }

    /// Draws `image` with its top-left corner at the origin of `placement`, scaled by it.
    ///
    /// The paint, transform and paint transform are restored afterwards.
    pub(crate) fn draw_image(&mut self, image: &ImagePaint, placement: Affine) -> Res<()> {
        self.count_draw()?;
        let paint = self.ctx.paint().clone();
        let paint_transform = *self.ctx.paint_transform();
        let transform = self.transform;
        self.set_transform(transform * placement)?;
        self.ctx.reset_paint_transform();
        self.ctx.set_paint(image.brush.clone());
        self.ctx.fill_rect(&Rect::new(
            0.0,
            0.0,
            f64::from(image.width),
            f64::from(image.height),
        ));
        self.ctx.set_paint(paint);
        self.ctx.set_paint_transform(paint_transform);
        self.set_transform(transform)
    }

    pub(crate) fn push_clip_layer(&mut self, path: &BezPath) -> Res<()> {
        self.before_push()?;
        self.ctx.push_clip_layer(path);
        self.stack.push(Pushed::Layer);
        Ok(())
    }

    pub(crate) fn push_opacity_layer(&mut self, opacity: f32) -> Res<()> {
        self.before_push()?;
        self.ctx.push_opacity_layer(opacity.clamp(0.0, 1.0));
        self.stack.push(Pushed::Layer);
        Ok(())
    }

    pub(crate) fn push_blend_layer(&mut self, mode: BlendMode) -> Res<()> {
        self.before_push()?;
        self.ctx.push_blend_layer(mode);
        self.stack.push(Pushed::Layer);
        Ok(())
    }

    pub(crate) fn push_filter_layer(&mut self, filter: Filter) -> Res<()> {
        self.before_push()?;
        self.ctx.push_filter_layer(filter);
        self.stack.push(Pushed::Layer);
        Ok(())
    }

    pub(crate) fn push_clip_path(&mut self, path: &BezPath) -> Res<()> {
        self.before_push()?;
        self.ctx.push_clip_path(path);
        self.stack.push(Pushed::Clip);
        Ok(())
    }

    fn before_push(&mut self) -> Res<()> {
        if self.stack.len() >= MAX_DEPTH {
            return error(format!(
                "more than {MAX_DEPTH} nested layers and clips; is a `pop_layer` missing?"
            ));
        }
        Ok(())
    }

    pub(crate) fn pop_layer(&mut self) -> Res<()> {
        self.pop(Pushed::Layer)?;
        self.ctx.pop_layer();
        Ok(())
    }

    pub(crate) fn pop_clip(&mut self) -> Res<()> {
        self.pop(Pushed::Clip)?;
        self.ctx.pop_clip();
        Ok(())
    }

    fn pop(&mut self, kind: Pushed) -> Res<()> {
        match (self.stack.last(), kind) {
            (Some(top), _) if *top == kind => {
                self.stack.pop();
                Ok(())
            }
            (None, Pushed::Layer) => error("`pop_layer` was called, but no layer is pushed"),
            (None, Pushed::Clip) => error("`pop_clip` was called, but no clip path is pushed"),
            (Some(_), Pushed::Layer) => error(
                "`pop_layer` was called, but the last push was `push_clip_path`; call `pop_clip` first",
            ),
            (Some(_), Pushed::Clip) => error(
                "`pop_clip` was called, but the last push was a layer; call `pop_layer` first",
            ),
        }
    }

    /// Draws `text` with the bundled Roboto font, with its baseline starting at `origin`.
    pub(crate) fn draw_text(
        &mut self,
        text: &str,
        origin: Point,
        size: f32,
        stroke: bool,
    ) -> Res<()> {
        self.count_draw()?;
        if !(origin.is_finite() && size.is_finite() && size > 0.0) {
            return Ok(());
        }
        let glyphs = layout_text(text, origin, size);
        let run = self
            .ctx
            .glyph_run(&mut self.resources, &self.font)
            .font_size(size);
        let result = if stroke {
            run.stroke_glyphs(glyphs.into_iter())
        } else {
            run.fill_glyphs(glyphs.into_iter())
        };
        result.or_else(|e| error(format!("cannot draw text: {e:?}")))
    }
}

fn font() -> FontRef<'static> {
    FontRef::new(ROBOTO).expect("the bundled font is valid")
}

/// Lays out `text` on a line starting at `origin`, without shaping or kerning.
///
/// Each `\n` starts a new line.
fn layout_text(text: &str, origin: Point, size: f32) -> Vec<Glyph> {
    let font = font();
    let size = Size::new(size);
    let charmap = font.charmap();
    let metrics = font.metrics(size, LocationRef::default());
    let line_height = metrics.ascent - metrics.descent + metrics.leading;
    let glyph_metrics = font.glyph_metrics(size, LocationRef::default());
    #[expect(
        clippy::cast_possible_truncation,
        reason = "glyph positions are f32 in glifo"
    )]
    let (x0, y0) = (origin.x as f32, origin.y as f32);
    let (mut x, mut y) = (x0, y0);
    let mut glyphs = Vec::with_capacity(text.len());
    for ch in text.chars() {
        if ch == '\n' {
            x = x0;
            y += line_height;
            continue;
        }
        let id = charmap.map(ch).unwrap_or_default();
        glyphs.push(Glyph {
            id: id.to_u32(),
            x,
            y,
        });
        x += glyph_metrics.advance_width(id).unwrap_or_default();
    }
    glyphs
}

/// Returns the width of the widest line of `text` at font size `size`.
pub(crate) fn measure_text(text: &str, size: f32) -> f64 {
    let font = font();
    let charmap = font.charmap();
    let glyph_metrics = font.glyph_metrics(Size::new(size), LocationRef::default());
    text.split('\n')
        .map(|line| {
            line.chars()
                .map(|ch| {
                    let id = charmap.map(ch).unwrap_or_default();
                    f64::from(glyph_metrics.advance_width(id).unwrap_or_default())
                })
                .sum::<f64>()
        })
        .fold(0.0, f64::max)
}
