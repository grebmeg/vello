// Welcome to the Vello Playground!
//
// Scenes are written in Rhai, a scripting language with Rust syntax, and are
// drawn with Vello's API. The preview updates as you type; press Ctrl+Enter
// (Cmd+Enter on macOS) to run the script manually.
//
// Every frame, the script runs from the top with these values in scope:
//   ctx            the render context: ctx.set_paint(..), ctx.fill_path(..)
//   width, height  the canvas size in logical pixels
//   time, frame    seconds and frames since the scene started
//   mouse          the pointer position, as a Point
//
// The Docs button opens a reference of everything you can draw.

let background = Gradient::new_linear((0.0, 0.0), (0.0, height))
    .with_stops([Color::from_rgb8(20, 20, 36), Color::from_rgb8(48, 28, 70)]);
ctx.set_paint(background);
ctx.fill_rect(&Rect::new(0.0, 0.0, width, height));

let center = Point::new(width / 2.0, height / 2.0);
let radius = width.min(height) * 0.32;

// A slowly turning ring of circles, each with its own hue.
let count = 12;
for i in 0..count {
    let angle = i as f64 / count as f64 * TAU + time * 0.4;
    let p = center + Vec2::from_angle(angle) * radius;
    ctx.set_paint(Color::hsl(i as f64 * 30.0, 0.75, 0.62));
    ctx.fill_path(&Circle::new(p, radius * 0.16));
}

// A translucent card with an outline.
let card = RoundedRect::new(
    center.x - 110.0,
    center.y - 36.0,
    center.x + 110.0,
    center.y + 36.0,
    18.0,
);
ctx.set_paint(css::WHITE.with_alpha(0.08));
ctx.fill_path(&card);
ctx.set_stroke(Stroke::new(1.5));
ctx.set_paint(css::WHITE.with_alpha(0.5));
ctx.stroke_path(&card);

// Text uses a bundled copy of Roboto.
let label = "Hello, Vello!";
let size = 30.0;
ctx.set_paint(css::WHITE);
ctx.fill_text(label, (center.x - measure_text(label, size) / 2.0, center.y + 10.0), size);
