// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

//! The JavaScript-facing API. Rendering happens in `web/renderer.js`.

#![allow(
    missing_docs,
    reason = "the JavaScript-facing API is documented in the README and consumed by web/"
)]

use wasm_bindgen::prelude::*;

use crate::curves::IndexOptions;
use crate::scene::{self, DATA_WIDTH, DRAW_STRIDE, LEVEL_STRIDE, ReferenceSource, Scene};

#[wasm_bindgen(start)]
fn start() {
    console_error_panic_hook::set_once();
}

#[wasm_bindgen]
#[derive(Debug)]
pub struct Harness {
    scene: Scene,
}

#[wasm_bindgen]
impl Harness {
    #[wasm_bindgen(constructor)]
    #[expect(
        clippy::new_without_default,
        reason = "constructed from JavaScript with `new`"
    )]
    pub fn new() -> Self {
        Self {
            scene: Scene::new(),
        }
    }

    /// Width of the data texture in texels.
    pub fn data_width() -> u32 {
        DATA_WIDTH as u32
    }

    /// Number of values per draw in `draws()`.
    pub fn draw_stride() -> u32 {
        DRAW_STRIDE as u32
    }

    /// Number of values per level in `levels()`.
    pub fn level_stride() -> u32 {
        LEVEL_STRIDE as u32
    }

    pub fn palette_json() -> String {
        scene::palette_json()
    }

    /// Returns the new object's id, or 0 for an unknown shape.
    pub fn add_object(&mut self, shape_id: &str, x: f64, y: f64, bake_scale: f64) -> u32 {
        self.scene
            .add_object(shape_id, x, y, bake_scale)
            .unwrap_or(0)
    }

    /// Sets the tile grids of the curve index and bakes all objects again. See `IndexOptions`.
    /// Returns whether the options are valid; if not, nothing changes.
    pub fn set_index_options(&mut self, finest_tile: f64, ratio: f64, tile_pixels: f64) -> bool {
        let power_of_two = |v: f64| v.is_finite() && v > 0. && v.log2().fract() == 0.;
        let valid = power_of_two(finest_tile)
            && finest_tile >= 1.
            && power_of_two(ratio)
            && ratio > 1.
            && tile_pixels.is_finite()
            && tile_pixels >= 1.;
        if valid {
            self.scene.set_index_options(IndexOptions {
                finest_tile,
                ratio,
                tile_pixels,
            });
        }
        valid
    }

    /// `[finest_tile, ratio, tile_pixels]` of the curve index. See `IndexOptions`.
    pub fn index_options(&self) -> Vec<f64> {
        let options = self.scene.index_options();
        vec![options.finest_tile, options.ratio, options.tile_pixels]
    }

    pub fn remove_object(&mut self, id: u32) {
        self.scene.remove_object(id);
    }

    pub fn clear(&mut self) {
        self.scene.clear();
    }

    pub fn translate_object(&mut self, id: u32, dx: f64, dy: f64) {
        self.scene.translate_object(id, dx, dy);
    }

    pub fn objects_json(&self) -> String {
        self.scene.objects_json()
    }

    pub fn memory_json(&self) -> String {
        self.scene.memory_json()
    }

    /// First texel of the data texture that needs uploading, or -1.
    pub fn dirty_texel(&self) -> i32 {
        self.scene.dirty().map_or(-1, |(texel, _)| texel as i32)
    }

    /// First quad that needs uploading, or -1.
    pub fn dirty_quad(&self) -> i32 {
        self.scene.dirty().map_or(-1, |(_, quad)| quad as i32)
    }

    pub fn mark_uploaded(&mut self) {
        self.scene.mark_uploaded();
    }

    pub fn heap_rows(&self) -> u32 {
        self.scene.heap_rows() as u32
    }

    pub fn heap_from(&self, first_texel: u32) -> Vec<u32> {
        self.scene.heap_from(first_texel as usize).to_vec()
    }

    pub fn quads_from(&self, first_quad: u32) -> Vec<i32> {
        self.scene.quads_from(first_quad as usize).to_vec()
    }

    pub fn levels(&self) -> Vec<f64> {
        self.scene.levels().to_vec()
    }

    pub fn draws(&self) -> Vec<f64> {
        self.scene.draws().to_vec()
    }

    /// `source` is 0 for the path, 1 for the path with finer flattening, 2 for the baked curves,
    /// which are flattened to within `tolerance` pixels.
    #[expect(
        clippy::too_many_arguments,
        reason = "plain values are simplest to pass from JS"
    )]
    pub fn build_reference(
        &mut self,
        view_x: f64,
        view_y: f64,
        view_scale: f64,
        width: u16,
        height: u16,
        source: u8,
        tolerance: f64,
    ) {
        let source = match source {
            0 => ReferenceSource::Path,
            1 => ReferenceSource::FinePath,
            _ => ReferenceSource::Curves,
        };
        self.scene
            .build_reference(view_x, view_y, view_scale, width, height, source, tolerance);
    }

    pub fn reference_instances(&self) -> Vec<u32> {
        self.scene.reference_instances().to_vec()
    }

    pub fn reference_alphas(&self) -> Vec<u32> {
        self.scene.reference_alphas()
    }

    /// `[max, mean, fraction above 1, fraction above 8, PSNR]` of two RGBA8 images.
    pub fn compare(a: &[u8], b: &[u8]) -> Vec<f64> {
        scene::compare(a, b).to_vec()
    }
}
