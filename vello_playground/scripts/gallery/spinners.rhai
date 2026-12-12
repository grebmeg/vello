// Loading indicators, each drawn around its own center with a transform.
// They are all driven by `time`, so pausing the preview freezes them.

ctx.set_paint(Color::from_rgb8(16, 17, 24));
ctx.fill_rect(&Rect::new(0.0, 0.0, width, height));

let accent = Color::from_rgb8(132, 112, 255);
let cell = (width / 3.0).min(height / 2.0);
let scale = cell / 200.0;

fn place(ctx, index, width, height, scale) {
    let column = index % 3;
    let row = index / 3;
    let x = width * (column as f64 + 0.5) / 3.0;
    let y = height * (row as f64 + 0.5) / 2.0;
    ctx.set_transform(Affine::translate((x, y)) * Affine::scale(scale));
}

// 1. An arc that grows and shrinks as it turns.
place(ctx, 0, width, height, scale);
let head = time * 5.0;
let length = 0.6 + 2.4 * (0.5 + 0.5 * (time * 2.5).sin());
ctx.set_stroke(Stroke::new(10.0).with_caps(Cap::Round));
ctx.set_paint(accent.with_alpha(0.15));
ctx.stroke_path(&Circle::new((0.0, 0.0), 48.0));
ctx.set_paint(accent);
ctx.stroke_path(&Arc::new((0.0, 0.0), (48.0, 48.0), head, length, 0.0));

// 2. Dots that fade in turn.
place(ctx, 1, width, height, scale);
for i in 0..8 {
    let a = i as f64 * TAU / 8.0;
    let fade = ((time * 1.5 - i as f64 / 8.0).rem_euclid(1.0) - 1.0).abs();
    ctx.set_paint(accent.with_alpha(0.15 + 0.85 * fade));
    ctx.fill_path(&Circle::new(Point::ORIGIN + Vec2::from_angle(a) * 44.0, 6.0 + 4.0 * fade));
}

// 3. Bars like an equalizer.
place(ctx, 2, width, height, scale);
for i in 0..5 {
    let h = 20.0 + 50.0 * (0.5 + 0.5 * (time * 6.0 - i as f64 * 0.7).sin());
    let x = -50.0 + i as f64 * 22.0;
    ctx.set_paint(Color::hsl(250.0 + i as f64 * 12.0, 0.9, 0.7));
    ctx.fill_path(&RoundedRect::new(x, -h / 2.0, x + 12.0, h / 2.0, 6.0));
}

// 4. Rings that pulse outwards and fade.
place(ctx, 3, width, height, scale);
ctx.set_stroke(4.0);
for i in 0..3 {
    let t = (time * 0.8 + i as f64 / 3.0).fract();
    ctx.set_paint(accent.with_alpha(1.0 - t));
    ctx.stroke_path(&Circle::new((0.0, 0.0), 10.0 + 50.0 * t));
}
ctx.set_paint(accent);
ctx.fill_path(&Circle::new((0.0, 0.0), 8.0));

// 5. A progress ring with its percentage.
place(ctx, 4, width, height, scale);
let progress = smoothstep(0.0, 1.0, (time / 3.0).fract());
ctx.set_stroke(Stroke::new(12.0).with_caps(Cap::Round));
ctx.set_paint(css::WHITE.with_alpha(0.08));
ctx.stroke_path(&Circle::new((0.0, 0.0), 48.0));
ctx.set_paint(Gradient::new_linear((-48.0, -48.0), (48.0, 48.0))
    .with_stops([Color::from_rgb8(72, 200, 255), accent]));
ctx.stroke_path(&Arc::new((0.0, 0.0), (48.0, 48.0), -PI / 2.0, TAU * progress, 0.0));
let label = format!("{}%", (progress * 100.0).round() as i64);
ctx.set_paint(css::WHITE);
ctx.fill_text(label, (-measure_text(label, 24.0) / 2.0, 8.0), 24.0);

// 6. A typing indicator: three dots that hop in turn inside a chat bubble.
place(ctx, 5, width, height, scale);
ctx.set_paint(css::WHITE.with_alpha(0.1));
ctx.fill_path(&RoundedRect::new(-60.0, -30.0, 60.0, 30.0, 30.0));
for i in 0..3 {
    let t = (time * 1.4 - i as f64 * 0.15).rem_euclid(1.0);
    let hop = if t < 0.4 { (t / 0.4 * PI).sin() } else { 0.0 };
    ctx.set_paint(accent.with_alpha(0.5 + 0.5 * hop));
    ctx.fill_path(&Circle::new(((i as f64 - 1.0) * 28.0, -14.0 * hop), 9.0));
}
ctx.reset_transform();
