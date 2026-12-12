// A poster: text sized and aligned with `measure_text`, filled with gradients,
// outlined with strokes, and clipped. Text uses the bundled Roboto.

ctx.set_paint(Color::from_rgb8(248, 244, 236));
ctx.fill_rect(&Rect::new(0.0, 0.0, width, height));

let ink = Color::from_rgb8(24, 22, 30);
let margin = 40.0;

// Small caps-style label, letter by letter for extra spacing.
let label = "VELLO  PLAYGROUND";
let mut x = margin;
ctx.set_paint(css::TOMATO);
for ch in label.chars() {
    let s = ch.to_string();
    ctx.fill_text(s, (x, 56.0), 13.0);
    x += measure_text(s, 13.0) + 3.0;
}

// The headline is sized to fill the width, leaving room below for the rest.
let headline = "Vectors";
let size = ((width - 2.0 * margin) / measure_text(headline, 100.0) * 100.0).min((height - 230.0) / 1.75);
let baseline = 56.0 + size * 0.9;
ctx.set_paint(Gradient::new_linear((margin, 0.0), (margin + measure_text(headline, size), 0.0))
    .with_stops([Color::from_rgb8(255, 122, 89), Color::from_rgb8(198, 92, 255), Color::from_rgb8(79, 140, 255)]));
ctx.fill_text(headline, (margin, baseline), size);

// The same word, outlined and offset, behind a band that reveals it.
let band = Rect::new(0.0, baseline + 16.0, width, baseline + 16.0 + size * 0.82);
ctx.set_paint(ink);
ctx.fill_rect(&band);
ctx.push_clip_layer(&band);
ctx.set_stroke(1.5);
ctx.set_paint(Color::from_rgb8(248, 244, 236));
let drift = (time * 0.5).sin() * 40.0;
ctx.stroke_text(headline, (margin + drift, band.y1 - size * 0.12), size);
ctx.pop_layer();

// Body text, right-aligned line by line.
let lines = ["Paths, gradients, images and text,", "rendered by Vello on the CPU,", "in your browser."];
let size = 16.0;
let mut y = band.y1 + 40.0;
ctx.set_paint(ink);
for line in lines {
    ctx.fill_text(line, (width - margin - measure_text(line, size), y), size);
    y += size * 1.5;
}

// A rotated stamp in the corner.
ctx.set_transform(Affine::translate((margin + 60.0, band.y1 + 58.0)) * Affine::rotate(-0.25));
ctx.set_stroke(2.0);
ctx.set_paint(css::TOMATO);
ctx.stroke_path(&Circle::new((0.0, 0.0), 44.0));
let stamp = "2D";
ctx.fill_text(stamp, (-measure_text(stamp, 30.0) / 2.0, 11.0), 30.0);
ctx.reset_transform();
