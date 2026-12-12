// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

//! The objects placed on the canvas and the GPU data derived from them.

use core::fmt::Write as _;

use vello_common::kurbo::{Affine, Rect};

use crate::artifact::{Artifact, Stats, TILE};
use crate::curves::{self, IndexOptions};
use crate::raster::{Rasterizer, fill_rule};
use crate::reference::Reference;
use crate::shapes::{self, PathItem, ShapeDef, Style};

/// Width of the data texture in texels. Texel `i` is at (`i % DATA_WIDTH`, `i / DATA_WIDTH`).
pub const DATA_WIDTH: usize = 1024;
const ROW_WORDS: usize = DATA_WIDTH * 4;

/// Number of values per entry of [`Scene::draws`].
pub const DRAW_STRIDE: usize = 23;

/// Number of values per entry of [`Scene::levels`].
pub const LEVEL_STRIDE: usize = 4;

/// What the reference renderer rasterizes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReferenceSource {
    /// The path, flattened at the view transform. This is what Vello GPU does today.
    Path,
    /// The path, flattened at [`FINE_DETAIL`] times the resolution of the view.
    FinePath,
    /// The curves of the baked artifacts, flattened like the shader flattens them and mapped by
    /// the view transform. This leaves the computation of coverage as the only difference to
    /// the cached renderer.
    Curves,
}

/// How much finer [`ReferenceSource::FinePath`] flattens.
pub const FINE_DETAIL: f64 = 8.;

/// A shape instance on the canvas.
#[derive(Debug)]
struct Object {
    id: u32,
    shape: &'static ShapeDef,
    /// Position of the object-local origin in world coordinates.
    position: [f64; 2],
    /// Bounding box in object-local coordinates.
    bbox: Rect,
    items: Vec<PathItem>,
    /// One artifact per item.
    artifacts: Vec<Artifact>,
}

/// All objects, their baked artifacts, and the buffers the page uploads.
#[derive(Debug, Default)]
pub struct Scene {
    raster: Rasterizer,
    objects: Vec<Object>,
    next_id: u32,
    /// The tile grids of the curve index of every artifact.
    index_options: IndexOptions,
    /// The texels of all artifacts, four words each, in object order.
    heap: Vec<u32>,
    /// The first texel of the heap and the first quad that changed since the last upload.
    dirty: Option<(usize, usize)>,
    /// The quads of all artifacts.
    quads: Vec<i32>,
    /// One entry of [`DRAW_STRIDE`] values per artifact, in painter's order:
    /// object id; the rows, strips and alphas sections as absolute texel indices; grid rows;
    /// first quad and quad count of the strips; the curves and lists sections; first level and
    /// level count; width and height in reference pixels; bake scale; origin x and y; object x
    /// and y; premultiplied RGBA8 color; and whether the fill rule is even-odd.
    draws: Vec<f64>,
    /// One entry of [`LEVEL_STRIDE`] values per level of every artifact's curve index: first
    /// quad, quad count, tile size in reference pixels (zero for the level whose single tile is
    /// the whole artifact), and the smallest zoom factor to draw the level at.
    levels: Vec<f64>,
    reference: Reference,
}

fn premultiply(color: [u8; 4]) -> [u8; 4] {
    let alpha = u32::from(color[3]);
    let channel = |c: u8| ((u32::from(c) * alpha + 127) / 255) as u8;
    [
        channel(color[0]),
        channel(color[1]),
        channel(color[2]),
        color[3],
    ]
}

impl Scene {
    /// Create an empty scene.
    pub fn new() -> Self {
        Self {
            next_id: 1,
            ..Self::default()
        }
    }

    /// Add the palette shape `shape_id`, centered on (`x`, `y`) in world coordinates, and bake it
    /// at `bake_scale`. Returns the new object's id, or `None` for an unknown shape.
    pub fn add_object(&mut self, shape_id: &str, x: f64, y: f64, bake_scale: f64) -> Option<u32> {
        let shape = shapes::find(shape_id)?;
        let items = shape.build();
        let bbox = items
            .iter()
            .map(|item| self.raster.bounding_box(item))
            .reduce(|a, b| a.union(b))
            .unwrap_or_default();
        let center = bbox.center();
        let artifacts = items
            .iter()
            .map(|item| Artifact::bake(&mut self.raster, item, bake_scale, self.index_options))
            .collect();
        let id = self.next_id;
        self.next_id += 1;
        self.objects.push(Object {
            id,
            shape,
            // Whole pixels, so that a new object starts out aligned to the pixel grid at zoom 1.
            position: [(x - center.x).round(), (y - center.y).round()],
            bbox,
            items,
            artifacts,
        });
        self.rebuild(self.objects.len() - 1);
        Some(id)
    }

    /// Set the tile grids of the curve index, and bake all objects again with them.
    pub fn set_index_options(&mut self, options: IndexOptions) {
        self.index_options = options;
        for object in &mut self.objects {
            for (item, artifact) in object.items.iter().zip(&mut object.artifacts) {
                *artifact = Artifact::bake(&mut self.raster, item, artifact.scale, options);
            }
        }
        self.rebuild(0);
    }

    /// The tile grids of the curve index.
    pub fn index_options(&self) -> IndexOptions {
        self.index_options
    }

    /// Remove an object.
    pub fn remove_object(&mut self, id: u32) {
        if let Some(index) = self.objects.iter().position(|object| object.id == id) {
            self.objects.remove(index);
            // The artifacts of the objects above move down in the heap.
            self.rebuild(index);
        }
    }

    /// Remove all objects.
    pub fn clear(&mut self) {
        self.objects.clear();
        self.rebuild(0);
    }

    /// Move an object by (`dx`, `dy`) in world coordinates.
    pub fn translate_object(&mut self, id: u32, dx: f64, dy: f64) {
        if let Some(object) = self.objects.iter_mut().find(|object| object.id == id) {
            object.position[0] += dx;
            object.position[1] += dy;
            self.rebuild_draws();
        }
    }

    /// Lay out the artifacts of the objects from `first_object` on in the heap.
    fn rebuild(&mut self, first_object: usize) {
        let kept: usize = self.objects[..first_object]
            .iter()
            .flat_map(|object| &object.artifacts)
            .map(|artifact| artifact.data.len())
            .sum();
        self.heap.truncate(kept);
        for artifact in self.objects[first_object..]
            .iter()
            .flat_map(|object| &object.artifacts)
        {
            self.heap.extend(&artifact.data);
        }
        let kept_quads: usize = self.objects[..first_object]
            .iter()
            .flat_map(|object| &object.artifacts)
            .map(|artifact| artifact.quads.len())
            .sum();
        self.quads.truncate(kept_quads);
        for artifact in self.objects[first_object..]
            .iter()
            .flat_map(|object| &object.artifacts)
        {
            self.quads.extend(&artifact.quads);
        }
        let (texel, quad) = (kept / 4, kept_quads / 4);
        self.dirty = Some(
            self.dirty
                .map_or((texel, quad), |(dirty_texel, dirty_quad)| {
                    (dirty_texel.min(texel), dirty_quad.min(quad))
                }),
        );
        self.rebuild_draws();
    }

    fn rebuild_draws(&mut self) {
        self.draws.clear();
        self.levels.clear();
        let mut base = 0;
        let mut first_quad = 0;
        for object in &self.objects {
            for (item, artifact) in object.items.iter().zip(&object.artifacts) {
                let sections = artifact.sections;
                let color = premultiply(item.color);
                let stats = artifact.stats;
                self.draws.extend([
                    f64::from(object.id),
                    f64::from(base + sections.rows),
                    f64::from(base + sections.strips),
                    f64::from(base + sections.alphas),
                    f64::from(artifact.rows),
                    f64::from(first_quad),
                    f64::from(stats.band_quads + stats.fill_quads),
                    f64::from(base + sections.curves),
                    f64::from(base + sections.lists),
                    (self.levels.len() / LEVEL_STRIDE) as f64,
                    artifact.levels.len() as f64,
                    f64::from(artifact.cols * TILE),
                    f64::from(artifact.rows * TILE),
                    artifact.scale,
                    artifact.origin[0],
                    artifact.origin[1],
                    object.position[0],
                    object.position[1],
                    f64::from(color[0]),
                    f64::from(color[1]),
                    f64::from(color[2]),
                    f64::from(color[3]),
                    f64::from(u8::from(artifact.even_odd)),
                ]);
                for level in &artifact.levels {
                    self.levels.extend([
                        f64::from(first_quad + level.first_quad),
                        f64::from(level.band_quads + level.fill_quads),
                        level.tile,
                        level.min_zoom,
                    ]);
                }
                base += sections.end;
                first_quad += (artifact.quads.len() / 4) as u32;
            }
        }
        debug_assert_eq!(base as usize * 4, self.heap.len(), "draws cover the heap");
    }

    /// The first texel of the heap and the first quad that changed since the last call to
    /// [`Self::mark_uploaded`]. Everything before them is as it was uploaded.
    pub fn dirty(&self) -> Option<(usize, usize)> {
        self.dirty
    }

    /// Declare everything uploaded.
    pub fn mark_uploaded(&mut self) {
        self.dirty = None;
    }

    /// The number of data texture rows in use.
    pub fn heap_rows(&self) -> usize {
        self.heap.len().div_ceil(ROW_WORDS)
    }

    /// The words of the texels of all artifacts, from `first_texel` on.
    pub fn heap_from(&self, first_texel: usize) -> &[u32] {
        &self.heap[(first_texel * 4).min(self.heap.len())..]
    }

    /// The quads of all artifacts, from `first_quad` on. See [`Artifact::quads`].
    pub fn quads_from(&self, first_quad: usize) -> &[i32] {
        &self.quads[(first_quad * 4).min(self.quads.len())..]
    }

    /// The levels of all artifacts. See [`LEVEL_STRIDE`].
    pub fn levels(&self) -> &[f64] {
        &self.levels
    }

    /// The draw list. See [`DRAW_STRIDE`].
    pub fn draws(&self) -> &[f64] {
        &self.draws
    }

    /// Generate the reference strips for a viewport of `width` by `height` pixels.
    ///
    /// The view maps world coordinates to pixels as `p * view_scale + (view_x, view_y)`.
    /// `tolerance` is the flattening tolerance of [`ReferenceSource::Curves`] in pixels.
    #[expect(clippy::too_many_arguments, reason = "mirrors the wasm interface")]
    pub fn build_reference(
        &mut self,
        view_x: f64,
        view_y: f64,
        view_scale: f64,
        width: u16,
        height: u16,
        source: ReferenceSource,
        tolerance: f64,
    ) {
        self.reference.begin(width, height);
        let mut lines = Vec::new();
        for object in &self.objects {
            for (item, artifact) in object.items.iter().zip(&object.artifacts) {
                let color = u32::from_le_bytes(premultiply(item.color));
                if source == ReferenceSource::Curves {
                    let zoom = view_scale / artifact.scale;
                    let offset = [
                        view_x + view_scale * object.position[0] + zoom * artifact.origin[0],
                        view_y + view_scale * object.position[1] + zoom * artifact.origin[1],
                    ];
                    lines.clear();
                    curves::flatten(&artifact.curves, zoom, tolerance, &mut lines);
                    self.reference.add_lines(
                        &mut self.raster,
                        &lines,
                        zoom,
                        offset,
                        fill_rule(item),
                        color,
                    );
                } else {
                    let transform = Affine::translate((view_x, view_y))
                        * Affine::scale(view_scale)
                        * Affine::translate((object.position[0], object.position[1]));
                    let detail = if source == ReferenceSource::FinePath {
                        FINE_DETAIL
                    } else {
                        1.
                    };
                    self.reference
                        .add_item(&mut self.raster, item, transform, detail, color);
                }
            }
        }
    }

    /// The strip instances of the last reference frame.
    pub fn reference_instances(&self) -> &[u32] {
        &self.reference.instances
    }

    /// The coverage of the last reference frame, padded to whole data texture rows.
    pub fn reference_alphas(&self) -> Vec<u32> {
        let mut words: Vec<u32> = self.reference.alpha_words().collect();
        words.resize(words.len().max(1).next_multiple_of(ROW_WORDS), 0);
        words
    }

    /// The number of bytes the page uploads once for the objects, as a JSON object: `curves`
    /// and `index` for the curves strategy, and `strips` for the alpha strategies. See
    /// [`Stats`].
    pub fn memory_json(&self) -> String {
        let (mut curves, mut index, mut strips) = (0, 0, 0);
        for artifact in self.objects.iter().flat_map(|object| &object.artifacts) {
            curves += artifact.stats.curve_bytes;
            index += artifact.stats.index_bytes;
            strips += artifact.stats.strip_bytes;
        }
        format!(r#"{{"curves":{curves},"index":{index},"strips":{strips}}}"#)
    }

    /// The objects as a JSON array, bottom-most first.
    pub fn objects_json(&self) -> String {
        let mut json = String::from("[");
        for (i, object) in self.objects.iter().enumerate() {
            let mut stats = Stats::default();
            let mut quads = 0;
            let mut scale = 0_f64;
            for artifact in &object.artifacts {
                let s = artifact.stats;
                stats.lines += s.lines;
                stats.strips += s.strips;
                stats.alpha_bytes += s.alpha_bytes;
                stats.curves += s.curves;
                stats.tiles += s.tiles;
                stats.runs += s.runs;
                stats.levels = stats.levels.max(s.levels);
                stats.strip_bytes += s.strip_bytes;
                stats.curve_bytes += s.curve_bytes;
                stats.index_bytes += s.index_bytes;
                quads += artifact.quads.len() / 4;
                scale = scale.max(artifact.scale);
            }
            let [x, y] = object.position;
            let bbox = object.bbox;
            if i > 0 {
                json.push(',');
            }
            write!(
                json,
                r#"{{"id":{},"shape":"{}","name":"{}","x":{x},"y":{y},"bbox":[{},{},{},{}],"paths":{},"bakeScale":{scale},"lines":{},"strips":{},"alphaBytes":{},"stripBytes":{},"curves":{},"tiles":{},"runs":{},"levels":{},"curveBytes":{},"indexBytes":{},"quads":{quads}}}"#,
                object.id,
                object.shape.id,
                object.shape.name,
                bbox.x0 + x,
                bbox.y0 + y,
                bbox.x1 + x,
                bbox.y1 + y,
                object.items.len(),
                stats.lines,
                stats.strips,
                stats.alpha_bytes,
                stats.strip_bytes,
                stats.curves,
                stats.tiles,
                stats.runs,
                stats.levels,
                stats.curve_bytes,
                stats.index_bytes,
            )
            .expect("writing to a string cannot fail");
        }
        json.push(']');
        json
    }
}

/// The palette as a JSON array, with SVG path data for drawing previews.
pub fn palette_json() -> String {
    let mut raster = Rasterizer::new();
    let mut json = String::from("[");
    for (i, shape) in shapes::PALETTE.iter().enumerate() {
        let items = shape.build();
        let bbox = items
            .iter()
            .map(|item| raster.bounding_box(item))
            .reduce(|a, b| a.union(b))
            .unwrap_or_default();
        if i > 0 {
            json.push(',');
        }
        write!(
            json,
            r#"{{"id":"{}","name":"{}","hint":"{}","bbox":[{},{},{},{}],"paths":["#,
            shape.id, shape.name, shape.hint, bbox.x0, bbox.y0, bbox.x1, bbox.y1,
        )
        .expect("writing to a string cannot fail");
        for (j, item) in items.iter().enumerate() {
            let [r, g, b, a] = item.color;
            let (rule, stroke) = match &item.style {
                Style::Fill(rule) => (fill_rule_name(*rule), 0.),
                Style::Stroke(stroke) => ("nonzero", stroke.width),
            };
            if j > 0 {
                json.push(',');
            }
            write!(
                json,
                r#"{{"d":"{}","color":"rgba({r},{g},{b},{})","rule":"{rule}","stroke":{stroke}}}"#,
                (item.transform * &item.path).to_svg(),
                f64::from(a) / 255.,
            )
            .expect("writing to a string cannot fail");
        }
        json.push_str("]}");
    }
    json.push(']');
    json
}

fn fill_rule_name(rule: vello_common::peniko::Fill) -> &'static str {
    match rule {
        vello_common::peniko::Fill::NonZero => "nonzero",
        vello_common::peniko::Fill::EvenOdd => "evenodd",
    }
}

/// Difference statistics of two RGBA8 images of equal size.
///
/// Returns the largest channel difference, the mean channel difference, the fractions of pixels
/// whose largest channel difference exceeds 1 and 8, and the PSNR in dB (infinite for identical
/// images).
pub fn compare(a: &[u8], b: &[u8]) -> [f64; 5] {
    let mut max = 0_u32;
    let mut sum = 0_u64;
    let mut sum_squares = 0_u64;
    let (mut above_1, mut above_8) = (0_u64, 0_u64);
    for (pa, pb) in a.as_chunks::<4>().0.iter().zip(b.as_chunks::<4>().0) {
        let mut pixel_max = 0;
        for (&ca, &cb) in pa.iter().zip(pb) {
            let diff = u32::from(ca.abs_diff(cb));
            pixel_max = pixel_max.max(diff);
            sum += u64::from(diff);
            sum_squares += u64::from(diff * diff);
        }
        max = max.max(pixel_max);
        above_1 += u64::from(pixel_max > 1);
        above_8 += u64::from(pixel_max > 8);
    }
    let pixels = (a.len() / 4).max(1) as f64;
    let mse = sum_squares as f64 / (pixels * 4.);
    let psnr = if mse == 0. {
        f64::INFINITY
    } else {
        10. * (255. * 255. / mse).log10()
    };
    [
        f64::from(max),
        sum as f64 / (pixels * 4.),
        above_1 as f64 / pixels,
        above_8 as f64 / pixels,
        psnr,
    ]
}
