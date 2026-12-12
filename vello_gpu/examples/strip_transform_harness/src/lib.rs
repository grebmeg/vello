// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

//! Browser harness for experimenting with transform-independent sparse strips.
//!
//! Today, Vello GPU regenerates and re-uploads the strips of every path whenever its transform
//! changes. This harness explores the alternative: a path is baked and uploaded once (see
//! [`artifact`]), and the view transform is applied in the shader. The page under `web/` renders
//! the same scene both ways and compares them:
//!
//! - _Reference_: strips are regenerated on the CPU for the current transform every frame
//!   (see [`mod@reference`]). This is how the scene should look.
//! - _Cached_: the baked artifacts are drawn with the transform as a uniform. The shader either
//!   rasterizes the path's curves (see [`curves`]) or samples the baked coverage of its strips;
//!   [`model`] mirrors both on the CPU.
//!
//! [`scene`] holds the objects on the canvas and lays out what the page uploads.

#![allow(
    clippy::cast_possible_truncation,
    reason = "grid sizes, texel indices and pixel coordinates fit comfortably in the target types"
)]

pub mod artifact;
pub mod curves;
pub mod model;
pub mod raster;
pub mod reference;
pub mod scene;
pub mod shapes;

#[cfg(target_arch = "wasm32")]
pub mod wasm;
