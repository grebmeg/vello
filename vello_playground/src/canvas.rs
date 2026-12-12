// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

//! The render context that scripts draw into through `ctx`.

use std::cell::RefCell;
use std::rc::Rc;
use std::sync::{Arc, LazyLock};

use skrifa::instance::{LocationRef, Size};
use skrifa::string::StringId;
use skrifa::{FontRef, MetadataProvider};
use vello_cpu::filter_effects::Filter;
use vello_cpu::kurbo::{Affine, BezPath, Point, Rect, Stroke};
use vello_cpu::peniko::{BlendMode, Blob, Fill, FontData};
use vello_cpu::{Glyph, PaintType, Pixmap, RenderContext, ResetOptions};

use crate::values::{ImagePaint, Res, error, is_finite_path};

const ROBOTO: &[u8] = include_bytes!("../../assets/roboto/Roboto-Regular.ttf");

/// The largest font file that can be uploaded, in bytes.
const MAX_FONT_BYTES: usize = 32 << 20;

/// A font that scripts draw text with: the bundled Roboto, or an uploaded font.
///
/// Clones share the font data, so that the renderer's glyph caches, which are keyed by the data,
/// stay warm across frames.
#[derive(Clone, Debug)]
pub(crate) struct Font {
    /// The ID of the uploaded font, or `None` for the bundled font.
    pub(crate) id: Option<i64>,
    pub(crate) data: FontData,
    /// The full name from the font's naming table, such as "Inconsolata Regular".
    pub(crate) name: Arc<str>,
}

impl Font {
    /// Returns the bundled Roboto.
    pub(crate) fn bundled() -> Self {
        static BUNDLED: LazyLock<Font> = LazyLock::new(|| {
            Font::parse(None, Blob::new(Arc::new(ROBOTO))).expect("the bundled font is valid")
        });
        BUNDLED.clone()
    }

    /// Reads the first font in a TrueType or OpenType font file or collection.
    pub(crate) fn from_bytes(id: i64, bytes: Vec<u8>) -> Result<Self, String> {
        if bytes.len() > MAX_FONT_BYTES {
            return Err(format!("fonts must be at most {} MB", MAX_FONT_BYTES >> 20));
        }
        if bytes.starts_with(b"wOFF") || bytes.starts_with(b"wOF2") {
            return Err("WOFF and WOFF2 fonts are not supported; upload a TTF or OTF file".into());
        }
        Self::parse(Some(id), Blob::new(Arc::new(bytes)))
    }

    fn parse(id: Option<i64>, blob: Blob<u8>) -> Result<Self, String> {
        let font = FontRef::from_index(blob.data(), 0)
            .map_err(|_| "this is not a TrueType or OpenType font".to_owned())?;
        if font.charmap().mappings().next().is_none() {
            return Err("the font maps no characters to glyphs".into());
        }
        let name = [StringId::FULL_NAME, StringId::FAMILY_NAME]
            .into_iter()
            .find_map(|id| font.localized_strings(id).english_or_first())
            .map_or_else(|| "Unnamed font".to_owned(), |name| name.to_string());
        Ok(Self {
            id,
            data: FontData::new(blob, 0),
            name: name.into(),
        })
    }

    fn font_ref(&self) -> FontRef<'_> {
        FontRef::from_index(self.data.data.data(), self.data.index)
            .expect("fonts are validated when they are created")
    }

    /// Returns the distance from the baseline to the top of the tallest glyphs at font size
    /// `size`, as a positive number.
    pub(crate) fn ascent(&self, size: f32) -> f64 {
        let metrics = self
            .font_ref()
            .metrics(Size::new(size), LocationRef::default());
        f64::from(metrics.ascent)
    }

    /// Returns the distance from the baseline to the bottom of the lowest glyphs at font size
    /// `size`, as a positive number.
    pub(crate) fn descent(&self, size: f32) -> f64 {
        let metrics = self
            .font_ref()
            .metrics(Size::new(size), LocationRef::default());
        f64::from(-metrics.descent)
    }

    /// Returns the distance between the baselines of consecutive lines at font size `size`.
    pub(crate) fn line_height(&self, size: f32) -> f64 {
        let metrics = self
            .font_ref()
            .metrics(Size::new(size), LocationRef::default());
        f64::from(metrics.ascent - metrics.descent + metrics.leading)
    }

    /// Returns the width of the widest line of `text` at font size `size`.
    pub(crate) fn measure(&self, text: &str, size: f32) -> f64 {
        measure_text(&self.font_ref(), text, size)
    }
}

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

/// The renderer that a frame is recorded for.
#[cfg_attr(
    target_arch = "wasm32",
    expect(
        clippy::large_enum_variant,
        reason = "a canvas holds one backend, and is only moved when it is created"
    )
)]
enum Backend {
    Cpu {
        ctx: RenderContext,
        resources: vello_cpu::Resources,
    },
    /// Vello GPU, whose scenes the web bindings render with WebGL.
    #[cfg(target_arch = "wasm32")]
    Gpu {
        ctx: vello_gpu::Scene,
        resources: vello_gpu::Resources,
    },
}

/// Evaluates `$body` with `$ctx` bound to the canvas's render context, and optionally
/// `$resources` to the resources of its renderer.
///
/// The render contexts of both renderers have methods with the same names and signatures.
macro_rules! with_ctx {
    ($canvas:expr, |$ctx:ident| $body:expr) => {
        with_ctx!($canvas, |$ctx, _resources| $body)
    };
    ($canvas:expr, |$ctx:ident, $resources:ident| $body:expr) => {
        match &mut $canvas.backend {
            Backend::Cpu {
                ctx: $ctx,
                resources: $resources,
            } => $body,
            #[cfg(target_arch = "wasm32")]
            Backend::Gpu {
                ctx: $ctx,
                resources: $resources,
            } => $body,
        }
    };
}

/// Drawing state shared between the playground and the script's `ctx` handle.
pub(crate) struct Canvas {
    backend: Backend,
    /// The font that text is drawn with, which is reset to the bundled font each frame.
    font: Font,
    /// Maps the script's logical pixels to device pixels.
    root: Affine,
    /// The transform set by the script, before `root` is applied.
    transform: Affine,
    /// The paint transform set by the script, which Vello GPU has no getter for.
    paint_transform: Affine,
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
            backend: Backend::Cpu {
                ctx: RenderContext::new(1, 1),
                resources: vello_cpu::Resources::new(),
            },
            font: Font::bundled(),
            root: Affine::IDENTITY,
            transform: Affine::IDENTITY,
            paint_transform: Affine::IDENTITY,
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
        with_ctx!(self, |ctx| ctx.reset_with(ResetOptions {
            size: Some((width, height)),
            shrink: false,
        }));
        let scale = if scale.is_finite() && scale > 0.0 {
            scale
        } else {
            1.0
        };
        self.root = Affine::scale(scale);
        self.transform = Affine::IDENTITY;
        self.paint_transform = Affine::IDENTITY;
        with_ctx!(self, |ctx| ctx.set_transform(self.root));
        self.stack.clear();
        self.font = Font::bundled();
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
                Pushed::Layer => with_ctx!(self, |ctx| ctx.pop_layer()),
                Pushed::Clip => with_ctx!(self, |ctx| ctx.pop_clip()),
            }
        }
    }

    /// Renders the frame into `target` with Vello CPU, resizing it to the frame size if needed.
    ///
    /// # Panics
    ///
    /// If the frame was recorded for Vello GPU.
    pub(crate) fn render(&mut self, target: &mut Pixmap) {
        let (ctx, resources) = match &mut self.backend {
            Backend::Cpu { ctx, resources } => (ctx, resources),
            #[cfg(target_arch = "wasm32")]
            Backend::Gpu { .. } => {
                panic!("a frame recorded for Vello GPU can't be rendered into a pixmap")
            }
        };
        if (target.width(), target.height()) != (ctx.width(), ctx.height()) {
            *target = Pixmap::new(ctx.width(), ctx.height());
        }
        ctx.flush();
        ctx.render(target, resources);
    }

    /// Records frames for Vello GPU from now on, with `resources` from its renderer.
    ///
    /// The frame recorded so far is discarded.
    #[cfg(target_arch = "wasm32")]
    pub(crate) fn use_gpu(&mut self, resources: vello_gpu::Resources) {
        self.backend = Backend::Gpu {
            ctx: vello_gpu::Scene::new(1, 1),
            resources,
        };
    }

    /// Records frames for Vello CPU from now on, and returns the Vello GPU resources, if they
    /// were in use.
    ///
    /// The frame recorded so far is discarded.
    #[cfg(target_arch = "wasm32")]
    pub(crate) fn use_cpu(&mut self) -> Option<vello_gpu::Resources> {
        let cpu = Backend::Cpu {
            ctx: RenderContext::new(1, 1),
            resources: vello_cpu::Resources::new(),
        };
        match std::mem::replace(&mut self.backend, cpu) {
            Backend::Gpu { resources, .. } => Some(resources),
            previous => {
                self.backend = previous;
                None
            }
        }
    }

    /// Returns the frame recorded for Vello GPU and the resources to render it with, or `None`
    /// if frames are recorded for Vello CPU.
    #[cfg(target_arch = "wasm32")]
    pub(crate) fn gpu_frame(&mut self) -> Option<(&vello_gpu::Scene, &mut vello_gpu::Resources)> {
        match &mut self.backend {
            Backend::Gpu { ctx, resources } => Some((ctx, resources)),
            Backend::Cpu { .. } => None,
        }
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
        with_ctx!(self, |ctx| ctx.set_transform(self.root * transform));
        Ok(())
    }

    pub(crate) fn set_paint_transform(&mut self, transform: Affine) -> Res<()> {
        if !transform.is_finite() {
            return error("the paint transform has non-finite (NaN or infinite) coefficients");
        }
        self.paint_transform = transform;
        with_ctx!(self, |ctx| ctx.set_paint_transform(transform));
        Ok(())
    }

    pub(crate) fn reset_paint_transform(&mut self) {
        self.paint_transform = Affine::IDENTITY;
        with_ctx!(self, |ctx| ctx.reset_paint_transform());
    }

    pub(crate) fn set_paint(&mut self, paint: PaintType) {
        with_ctx!(self, |ctx| ctx.set_paint(paint));
    }

    pub(crate) fn set_stroke(&mut self, stroke: Stroke) -> Res<()> {
        if !stroke.width.is_finite() || stroke.width < 0.0 {
            return error(format!(
                "stroke width must be a non-negative number, found {}",
                stroke.width
            ));
        }
        with_ctx!(self, |ctx| ctx.set_stroke(stroke));
        Ok(())
    }

    pub(crate) fn set_fill_rule(&mut self, fill: Fill) {
        with_ctx!(self, |ctx| ctx.set_fill_rule(fill));
    }

    pub(crate) fn fill_path(&mut self, path: &BezPath) -> Res<()> {
        if self.begin_draw(path)? {
            with_ctx!(self, |ctx| ctx.fill_path(path));
        }
        Ok(())
    }

    pub(crate) fn stroke_path(&mut self, path: &BezPath) -> Res<()> {
        if self.begin_draw(path)? {
            with_ctx!(self, |ctx| ctx.stroke_path(path));
        }
        Ok(())
    }

    pub(crate) fn fill_rect(&mut self, rect: &Rect) -> Res<()> {
        self.count_draw()?;
        if rect.is_finite() {
            with_ctx!(self, |ctx| ctx.fill_rect(rect));
        }
        Ok(())
    }

    pub(crate) fn stroke_rect(&mut self, rect: &Rect) -> Res<()> {
        self.count_draw()?;
        if rect.is_finite() {
            with_ctx!(self, |ctx| ctx.stroke_rect(rect));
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
            with_ctx!(self, |ctx| ctx.fill_blurred_rounded_rect(
                rect,
                radius.max(0.0),
                std_dev.max(0.0)
            ));
        }
        Ok(())
    }

    /// Draws `image` with its top-left corner at the origin of `placement`, scaled by it.
    ///
    /// The paint, transform and paint transform are restored afterwards.
    pub(crate) fn draw_image(&mut self, image: &ImagePaint, placement: Affine) -> Res<()> {
        self.count_draw()?;
        let paint = with_ctx!(self, |ctx| ctx.paint().clone());
        let paint_transform = self.paint_transform;
        let transform = self.transform;
        self.set_transform(transform * placement)?;
        let bounds = Rect::new(0.0, 0.0, f64::from(image.width), f64::from(image.height));
        with_ctx!(self, |ctx| {
            ctx.reset_paint_transform();
            ctx.set_paint(image.brush.clone());
            ctx.fill_rect(&bounds);
            ctx.set_paint(paint);
            ctx.set_paint_transform(paint_transform);
        });
        self.set_transform(transform)
    }

    pub(crate) fn push_clip_layer(&mut self, path: &BezPath) -> Res<()> {
        self.before_push()?;
        with_ctx!(self, |ctx| ctx.push_clip_layer(path));
        self.stack.push(Pushed::Layer);
        Ok(())
    }

    pub(crate) fn push_opacity_layer(&mut self, opacity: f32) -> Res<()> {
        self.before_push()?;
        with_ctx!(self, |ctx| ctx.push_opacity_layer(opacity.clamp(0.0, 1.0)));
        self.stack.push(Pushed::Layer);
        Ok(())
    }

    pub(crate) fn push_blend_layer(&mut self, mode: BlendMode) -> Res<()> {
        self.before_push()?;
        with_ctx!(self, |ctx| ctx.push_blend_layer(mode));
        self.stack.push(Pushed::Layer);
        Ok(())
    }

    pub(crate) fn push_filter_layer(&mut self, filter: Filter) -> Res<()> {
        self.before_push()?;
        with_ctx!(self, |ctx| ctx.push_filter_layer(filter));
        self.stack.push(Pushed::Layer);
        Ok(())
    }

    pub(crate) fn push_clip_path(&mut self, path: &BezPath) -> Res<()> {
        self.before_push()?;
        with_ctx!(self, |ctx| ctx.push_clip_path(path));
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
        with_ctx!(self, |ctx| ctx.pop_layer());
        Ok(())
    }

    pub(crate) fn pop_clip(&mut self) -> Res<()> {
        self.pop(Pushed::Clip)?;
        with_ctx!(self, |ctx| ctx.pop_clip());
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

    pub(crate) fn font(&self) -> &Font {
        &self.font
    }

    pub(crate) fn set_font(&mut self, font: Font) {
        self.font = font;
    }

    /// Draws `text` with the current font, with its baseline starting at `origin`.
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
        let glyphs = layout_text(&self.font.font_ref(), text, origin, size);
        let font = &self.font.data;
        let result = with_ctx!(self, |ctx, resources| {
            let run = ctx.glyph_run(resources, font).font_size(size);
            if stroke {
                run.stroke_glyphs(glyphs.into_iter())
            } else {
                run.fill_glyphs(glyphs.into_iter())
            }
        });
        result.or_else(|e| error(format!("cannot draw text: {e:?}")))
    }
}

/// Lays out `text` on a line starting at `origin`, without shaping or kerning.
///
/// Each `\n` starts a new line.
fn layout_text(font: &FontRef<'_>, text: &str, origin: Point, size: f32) -> Vec<Glyph> {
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
fn measure_text(font: &FontRef<'_>, text: &str, size: f32) -> f64 {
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
