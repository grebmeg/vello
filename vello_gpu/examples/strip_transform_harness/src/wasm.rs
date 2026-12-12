// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

//! The JavaScript-facing API. Rendering happens in `web/renderer.js`.

#![allow(
    missing_docs,
    reason = "the JavaScript-facing API is documented in the README and consumed by web/"
)]

use wasm_bindgen::prelude::*;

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

    /// First data texture row that needs uploading, or -1.
    pub fn dirty_row(&self) -> i32 {
        self.scene.dirty_row().map_or(-1, |row| row as i32)
    }

    pub fn heap_rows(&self) -> u32 {
        self.scene.heap_rows() as u32
    }

    pub fn take_heap_rows(&mut self, first_row: u32) -> Vec<u32> {
        self.scene.take_heap_rows(first_row as usize)
    }

    pub fn quads(&self) -> Vec<i32> {
        self.scene.quads().to_vec()
    }

    pub fn levels(&self) -> Vec<u32> {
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
