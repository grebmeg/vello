// Clips, layers and blending. Every `push_*` call needs a matching
// `pop_layer()`; drawing in between happens inside the layer.

ctx.set_paint(Color::from_rgb8(250, 248, 244));
ctx.fill_rect(&Rect::new(0.0, 0.0, width, height));

let r = (width / 8.0).min(height / 3.5);
let y = height / 2.0;
let left = Point::new(width / 6.0, y);
let middle = Point::new(width / 2.0, y);
let right = Point::new(width * 5.0 / 6.0, y);

// 1. A clip layer: rotating stripes, clipped to a circle.
ctx.push_clip_layer(&Circle::new(left, r));
ctx.set_transform(Affine::rotate_about(time * 0.5, left));
for i in -10..10 {
    ctx.set_paint(if i % 2 == 0 { css::TEAL } else { css::GOLD });
    let x = left.x + i as f64 * r * 0.2;
    ctx.fill_rect(&Rect::new(x, y - 2.0 * r, x + r * 0.2, y + 2.0 * r));
}
ctx.reset_transform();
ctx.pop_layer();

// 2. An opacity layer: the circles are composited together first, so
// where they overlap is no darker than elsewhere.
ctx.push_opacity_layer(0.5 + 0.4 * time.sin());
for i in 0..3 {
    let offset = Vec2::from_angle(i as f64 * TAU / 3.0 - PI / 2.0) * r * 0.45;
    ctx.set_paint(css::INDIGO);
    ctx.fill_path(&Circle::new(middle + offset, r * 0.6));
}
ctx.pop_layer();

// 3. Blend layers: with Mix::Multiply, overlapping cyan, magenta and yellow
// circles mix like ink.
let inks = [css::CYAN, css::MAGENTA, css::YELLOW];
for i in 0..3 {
    let offset = Vec2::from_angle(i as f64 * TAU / 3.0 - PI / 2.0 + time * 0.3) * r * 0.45;
    ctx.push_blend_layer(Mix::Multiply);
    ctx.set_paint(inks[i]);
    ctx.fill_path(&Circle::new(right + offset, r * 0.6));
    ctx.pop_layer();
}

ctx.set_paint(css::DIM_GRAY);
ctx.fill_text("push_clip_layer", (left.x - 52.0, y + r + 30.0), 14.0);
ctx.fill_text("push_opacity_layer", (middle.x - 62.0, y + r + 30.0), 14.0);
ctx.fill_text("push_blend_layer", (right.x - 56.0, y + r + 30.0), 14.0);
