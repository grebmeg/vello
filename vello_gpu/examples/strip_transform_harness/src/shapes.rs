// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

//! The shapes offered by the harness palette.
//!
//! Shapes are defined in object-local coordinates, where one unit is one device pixel at a view
//! scale of 1.

use core::f64::consts::{PI, TAU};

use skrifa::instance::{LocationRef, Size};
use skrifa::outline::{DrawSettings, OutlinePen};
use skrifa::{FontRef, MetadataProvider};
use vello_common::kurbo::{
    Affine, BezPath, Cap, Circle, Ellipse, Join, Point, Rect, RoundedRect, Shape, Stroke,
};
use vello_common::peniko::Fill;
use vello_common::pico_svg::{Item, PicoSvg};

const ROBOTO: &[u8] = include_bytes!("../../../../assets/roboto/Roboto-Regular.ttf");
const TIGER: &str = include_str!("../../../../assets/Ghostscript_Tiger.svg");

/// How a path is turned into coverage.
#[derive(Clone, Debug)]
pub enum Style {
    /// Fill the path with the given rule.
    Fill(Fill),
    /// Stroke the path. The stroke is applied before [`PathItem::transform`].
    Stroke(Stroke),
}

/// One painted path of a shape.
#[derive(Clone, Debug)]
pub struct PathItem {
    /// The path, in its own coordinate system.
    pub path: BezPath,
    /// Maps the path's coordinate system to object-local coordinates.
    pub transform: Affine,
    /// Fill or stroke.
    pub style: Style,
    /// Straight (non-premultiplied) RGBA8 color.
    pub color: [u8; 4],
}

impl PathItem {
    fn fill(shape: impl Shape, color: [u8; 4]) -> Self {
        Self::fill_rule(shape, Fill::NonZero, color)
    }

    fn fill_rule(shape: impl Shape, rule: Fill, color: [u8; 4]) -> Self {
        Self {
            path: shape.to_path(0.01),
            transform: Affine::IDENTITY,
            style: Style::Fill(rule),
            color,
        }
    }

    fn stroke(shape: impl Shape, stroke: Stroke, color: [u8; 4]) -> Self {
        Self {
            path: shape.to_path(0.01),
            transform: Affine::IDENTITY,
            style: Style::Stroke(stroke),
            color,
        }
    }
}

/// A palette entry.
#[derive(Clone, Copy, Debug)]
pub struct ShapeDef {
    /// Stable identifier, used by the web page and by automation.
    pub id: &'static str,
    /// Display name.
    pub name: &'static str,
    /// What the shape is meant to stress.
    pub hint: &'static str,
    build: fn() -> Vec<PathItem>,
}

impl ShapeDef {
    /// Build the painted paths of this shape.
    pub fn build(&self) -> Vec<PathItem> {
        (self.build)()
    }
}

const BLUE: [u8; 4] = [38, 110, 235, 215];
const RED: [u8; 4] = [225, 62, 62, 215];
const GREEN: [u8; 4] = [34, 160, 92, 215];
const ORANGE: [u8; 4] = [240, 140, 20, 215];
const PURPLE: [u8; 4] = [136, 76, 214, 215];
const TEAL: [u8; 4] = [16, 150, 160, 215];
const INK: [u8; 4] = [24, 28, 38, 255];

/// All palette entries, in display order.
pub const PALETTE: &[ShapeDef] = &[
    ShapeDef {
        id: "rect",
        name: "Rectangle",
        hint: "pixel-aligned edges",
        build: || vec![PathItem::fill(Rect::new(0., 0., 200., 120.), BLUE)],
    },
    ShapeDef {
        id: "rect_frac",
        name: "Rectangle (fractional)",
        hint: "edges at fractional positions",
        build: || vec![PathItem::fill(Rect::new(0.3, 0.6, 180.55, 100.25), TEAL)],
    },
    ShapeDef {
        id: "rect_rot",
        name: "Rotated rectangle",
        hint: "shallow slanted edges",
        build: || {
            let mut item = PathItem::fill(Rect::new(0., 0., 200., 110.), GREEN);
            item.transform = Affine::translate((24., 0.)) * Affine::rotate(7_f64.to_radians());
            vec![item]
        },
    },
    ShapeDef {
        id: "rrect",
        name: "Rounded rectangle",
        hint: "straight edges and arcs",
        build: || {
            vec![PathItem::fill(
                RoundedRect::new(0., 0., 220., 130., 28.),
                PURPLE,
            )]
        },
    },
    ShapeDef {
        id: "circle",
        name: "Circle",
        hint: "curve flattening",
        build: || vec![PathItem::fill(Circle::new((100., 100.), 100.), RED)],
    },
    ShapeDef {
        id: "ellipse",
        name: "Ellipse",
        hint: "curve flattening",
        build: || {
            vec![PathItem::fill(
                Ellipse::new((120., 70.), (120., 70.), 0.3),
                ORANGE,
            )]
        },
    },
    ShapeDef {
        id: "triangle",
        name: "Triangle",
        hint: "sharp corners",
        build: || {
            let mut path = BezPath::new();
            path.move_to((100., 0.));
            path.line_to((200., 173.2));
            path.line_to((0., 173.2));
            path.close_path();
            vec![PathItem::fill(path, GREEN)]
        },
    },
    ShapeDef {
        id: "star",
        name: "Star",
        hint: "acute corners",
        build: || vec![PathItem::fill(star(5, 110., 44.), ORANGE)],
    },
    ShapeDef {
        id: "pentagram",
        name: "Pentagram (even-odd)",
        hint: "self-intersection, even-odd rule",
        build: || vec![PathItem::fill_rule(pentagram(110.), Fill::EvenOdd, PURPLE)],
    },
    ShapeDef {
        id: "pentagram_nz",
        name: "Pentagram (non-zero)",
        hint: "winding number 2 in the center",
        build: || vec![PathItem::fill_rule(pentagram(110.), Fill::NonZero, TEAL)],
    },
    ShapeDef {
        id: "ring",
        name: "Ring",
        hint: "two subpaths, even-odd rule",
        build: || {
            let mut path = Circle::new((100., 100.), 100.).to_path(0.01);
            path.extend(Circle::new((100., 100.), 62.).to_path(0.01));
            vec![PathItem::fill_rule(path, Fill::EvenOdd, BLUE)]
        },
    },
    ShapeDef {
        id: "heart",
        name: "Heart",
        hint: "cubic curves and a cusp",
        build: || vec![PathItem::fill(heart(), RED)],
    },
    ShapeDef {
        id: "gear",
        name: "Gear",
        hint: "many short edges, a hole",
        build: || vec![PathItem::fill_rule(gear(), Fill::EvenOdd, INK)],
    },
    ShapeDef {
        id: "hairlines",
        name: "Hairlines",
        hint: "strokes from 0.25 to 2 px at many angles",
        build: hairlines,
    },
    ShapeDef {
        id: "stroke_curve",
        name: "Stroked curve",
        hint: "thick stroke with round caps",
        build: || {
            let mut path = BezPath::new();
            path.move_to((10., 120.));
            path.curve_to((60., -40.), (150., 220.), (230., 30.));
            let stroke = Stroke::new(14.)
                .with_caps(Cap::Round)
                .with_join(Join::Round);
            vec![PathItem::stroke(path, stroke, PURPLE)]
        },
    },
    ShapeDef {
        id: "spiral",
        name: "Spiral",
        hint: "thin curved stroke",
        build: || vec![PathItem::stroke(spiral(), Stroke::new(2.5), INK)],
    },
    ShapeDef {
        id: "hatch",
        name: "Hatch (1 px)",
        hint: "1 px stripes with 1 px gaps: worst case for resampling",
        build: || {
            let mut path = BezPath::new();
            for i in 0..60 {
                let x = f64::from(i) * 2.;
                path.extend(Rect::new(x, 0., x + 1., 100.).to_path(0.01));
            }
            vec![PathItem::fill(path, INK)]
        },
    },
    ShapeDef {
        id: "text_small",
        name: "Text 14 px",
        hint: "small glyphs",
        build: || {
            vec![
                text("Sparse strips, uploaded once.", 14., (0., 14.), INK),
                text("Pan and zoom happen in the shader.", 14., (0., 32.), INK),
            ]
        },
    },
    ShapeDef {
        id: "text_large",
        name: "Text 72 px",
        hint: "large glyphs",
        build: || vec![text("Vello", 72., (0., 60.), BLUE)],
    },
    ShapeDef {
        id: "tiger",
        name: "Ghostscript tiger",
        hint: "240 overlapping fills and strokes",
        build: tiger,
    },
];

/// Look up a palette entry by its identifier.
pub fn find(id: &str) -> Option<&'static ShapeDef> {
    PALETTE.iter().find(|shape| shape.id == id)
}

fn polar(center: Point, radius: f64, angle: f64) -> Point {
    center + (radius * angle.cos(), radius * angle.sin())
}

fn star(points: u32, outer: f64, inner: f64) -> BezPath {
    let center = Point::new(outer, outer);
    let mut path = BezPath::new();
    for i in 0..points * 2 {
        let radius = if i % 2 == 0 { outer } else { inner };
        let p = polar(
            center,
            radius,
            -PI / 2. + f64::from(i) * PI / f64::from(points),
        );
        if i == 0 {
            path.move_to(p);
        } else {
            path.line_to(p);
        }
    }
    path.close_path();
    path
}

fn pentagram(radius: f64) -> BezPath {
    let center = Point::new(radius, radius);
    let mut path = BezPath::new();
    for i in 0..5 {
        let p = polar(center, radius, -PI / 2. + f64::from(i * 2) * TAU / 5.);
        if i == 0 {
            path.move_to(p);
        } else {
            path.line_to(p);
        }
    }
    path.close_path();
    path
}

fn heart() -> BezPath {
    let mut path = BezPath::new();
    path.move_to((100., 180.));
    path.curve_to((20., 120.), (-10., 70.), (10., 36.));
    path.curve_to((30., 0.), (80., 0.), (100., 44.));
    path.curve_to((120., 0.), (170., 0.), (190., 36.));
    path.curve_to((210., 70.), (180., 120.), (100., 180.));
    path.close_path();
    path
}

fn gear() -> BezPath {
    const TEETH: u32 = 14;
    let center = Point::new(100., 100.);
    let mut path = BezPath::new();
    for i in 0..TEETH {
        let step = TAU / f64::from(TEETH);
        let a = f64::from(i) * step;
        let corners = [
            polar(center, 80., a),
            polar(center, 100., a + step * 0.12),
            polar(center, 100., a + step * 0.38),
            polar(center, 80., a + step * 0.5),
        ];
        for (j, p) in corners.into_iter().enumerate() {
            if i == 0 && j == 0 {
                path.move_to(p);
            } else {
                path.line_to(p);
            }
        }
    }
    path.close_path();
    path.extend(Circle::new(center, 34.).to_path(0.01));
    path
}

fn hairlines() -> Vec<PathItem> {
    let center = Point::new(110., 110.);
    let widths = [0.25, 0.5, 1., 1.5, 2.];
    let mut items = Vec::new();
    for i in 0..30_u32 {
        let angle = f64::from(i) * TAU / 30.;
        let mut path = BezPath::new();
        path.move_to(polar(center, 18., angle));
        path.line_to(polar(center, 110., angle));
        items.push(PathItem::stroke(
            path,
            Stroke::new(widths[i as usize % 5]),
            INK,
        ));
    }
    items
}

fn spiral() -> BezPath {
    let center = Point::new(100., 100.);
    let mut path = BezPath::new();
    let steps = 240;
    for i in 0..=steps {
        let t = f64::from(i) / f64::from(steps);
        let p = polar(center, 4. + 96. * t, t * TAU * 6.);
        if i == 0 {
            path.move_to(p);
        } else {
            path.line_to(p);
        }
    }
    path
}

struct PathPen<'a> {
    path: &'a mut BezPath,
    origin: Point,
}

impl PathPen<'_> {
    // Font outlines are y-up; object-local coordinates are y-down.
    fn point(&self, x: f32, y: f32) -> Point {
        Point::new(self.origin.x + f64::from(x), self.origin.y - f64::from(y))
    }
}

impl OutlinePen for PathPen<'_> {
    fn move_to(&mut self, x: f32, y: f32) {
        self.path.move_to(self.point(x, y));
    }

    fn line_to(&mut self, x: f32, y: f32) {
        self.path.line_to(self.point(x, y));
    }

    fn quad_to(&mut self, cx0: f32, cy0: f32, x: f32, y: f32) {
        self.path.quad_to(self.point(cx0, cy0), self.point(x, y));
    }

    fn curve_to(&mut self, cx0: f32, cy0: f32, cx1: f32, cy1: f32, x: f32, y: f32) {
        self.path
            .curve_to(self.point(cx0, cy0), self.point(cx1, cy1), self.point(x, y));
    }

    fn close(&mut self) {
        self.path.close_path();
    }
}

/// Lay out `text` on one line with unhinted Roboto outlines, without shaping or kerning.
fn text(text: &str, size: f32, baseline: (f64, f64), color: [u8; 4]) -> PathItem {
    let font = FontRef::new(ROBOTO).expect("the bundled font is valid");
    let outlines = font.outline_glyphs();
    let charmap = font.charmap();
    let metrics = font.glyph_metrics(Size::new(size), LocationRef::default());
    let mut path = BezPath::new();
    let mut origin = Point::new(baseline.0, baseline.1);
    for ch in text.chars() {
        let Some(glyph_id) = charmap.map(ch) else {
            continue;
        };
        if let Some(glyph) = outlines.get(glyph_id) {
            let settings = DrawSettings::unhinted(Size::new(size), LocationRef::default());
            let mut pen = PathPen {
                path: &mut path,
                origin,
            };
            // A glyph that fails to draw only leaves a gap in the sample text.
            let _ = glyph.draw(settings, &mut pen);
        }
        origin.x += f64::from(metrics.advance_width(glyph_id).unwrap_or_default());
    }
    PathItem {
        path,
        transform: Affine::IDENTITY,
        style: Style::Fill(Fill::NonZero),
        color,
    }
}

fn tiger() -> Vec<PathItem> {
    let svg = PicoSvg::load(TIGER, 1.).expect("the bundled SVG is valid");
    let mut items = Vec::new();
    collect_svg(&svg.items, Affine::scale(2.), &mut items);
    items
}

fn collect_svg(svg_items: &[Item], transform: Affine, items: &mut Vec<PathItem>) {
    for item in svg_items {
        match item {
            Item::Fill(fill) => items.push(PathItem {
                path: fill.path.clone(),
                transform,
                style: Style::Fill(Fill::NonZero),
                color: fill.color.to_rgba8().to_u8_array(),
            }),
            Item::Stroke(stroke) => items.push(PathItem {
                path: stroke.path.clone(),
                transform,
                style: Style::Stroke(Stroke::new(stroke.width)),
                color: stroke.color.to_rgba8().to_u8_array(),
            }),
            Item::Group(group) => collect_svg(&group.children, transform * group.affine, items),
        }
    }
}
