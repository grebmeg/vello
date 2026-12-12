// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

// The API reference shown in the docs drawer. Every snippet is a complete script that runs on
// its own, so that inserting it into an empty editor draws something.

export const DOCS = [
  {
    title: 'The basics',
    text: `The script runs from the top for every frame, and draws with <code>ctx</code>, Vello's
      render context. These variables are always defined: <code>width</code> and
      <code>height</code> (the canvas size in logical pixels), <code>time</code> (seconds since the
      start), <code>frame</code> (the frame number), <code>mouse</code> (the pointer position, a
      <code>Point</code>) and <code>mouse_down</code>.`,
    code: `ctx.set_paint(css::MIDNIGHT_BLUE);
ctx.fill_rect(&Rect::new(0.0, 0.0, width, height));

let r = 40.0 + 10.0 * (time * 3.0).sin();
ctx.set_paint(css::GOLD);
ctx.fill_path(&Circle::new(mouse, r));`,
  },
  {
    title: 'Shapes',
    text: `<code>fill_path</code> and <code>stroke_path</code> take any shape. Angles are in
      radians; <code>PI</code> and <code>TAU</code> are defined.`,
    code: `ctx.set_paint(css::TOMATO);
ctx.fill_path(&Circle::new((80.0, 80.0), 50.0));
ctx.fill_path(&RoundedRect::new(150.0, 30.0, 300.0, 130.0, 16.0));
ctx.fill_path(&Ellipse::new((390.0, 80.0), (60.0, 35.0), PI / 6.0));
ctx.fill_path(&CircleSegment::new((80.0, 220.0), 50.0, 25.0, 0.0, PI * 1.5));
ctx.fill_rect(&Rect::from_origin_size((150.0, 180.0), (150.0, 80.0)));
ctx.set_stroke(Stroke::new(4.0));
ctx.stroke_path(&Line::new((330.0, 180.0), (450.0, 260.0)));
ctx.stroke_path(&Arc::new((390.0, 220.0), 40.0, 0.0, PI));`,
  },
  {
    title: 'Paths',
    text: `Build a <code>BezPath</code> point by point, or parse SVG path data.`,
    code: `let mut path = BezPath::new();
path.move_to((40.0, 200.0));
path.line_to((100.0, 60.0));
path.quad_to((160.0, 0.0), (220.0, 60.0));
path.curve_to((260.0, 120.0), (300.0, 20.0), (340.0, 200.0));
path.close_path();
ctx.set_paint(css::MEDIUM_SEA_GREEN);
ctx.fill_path(&path);

let triangle = BezPath::from_svg("M 380 200 L 440 80 L 500 200 Z");
ctx.set_paint(css::ORANGE);
ctx.fill_path(&triangle);
ctx.set_fill_rule(Fill::EvenOdd); // or Fill::NonZero, the default`,
  },
  {
    title: 'Colors',
    text: `Every <a href="https://developer.mozilla.org/docs/Web/CSS/named-color" target="_blank"
      rel="noopener">CSS color</a> is a constant such as <code>css::REBECCA_PURPLE</code>.
      <code>set_paint</code> also accepts CSS color strings.`,
    code: `let colors = [
    css::REBECCA_PURPLE,
    Color::from_rgb8(255, 128, 0),
    Color::from_rgba8(255, 128, 0, 128),
    Color::new([0.2, 0.4, 1.0, 1.0]),
    Color::parse("#2ec4b6"),
    Color::hsl(330.0, 0.8, 0.6), // hue in degrees; saturation and lightness in 0..1
    Color::oklch(0.7, 0.15, 140.0),
    css::GOLD.with_alpha(0.5).lerp(css::RED, 0.3),
];
for (i, color) in colors.iter().enumerate() {
    ctx.set_paint(color);
    ctx.fill_path(&Circle::new((50.0 + i as f64 * 60.0, 60.0), 25.0));
}
ctx.set_paint("steelblue");
ctx.fill_rect(&Rect::new(25.0, 110.0, 505.0, 140.0));`,
  },
  {
    title: 'Gradients',
    text: `Stops are a list of colors spaced evenly, or of <code>[offset, color]</code> pairs.
      <code>with_extend</code> picks what happens outside the gradient:
      <code>Extend::Pad</code>, <code>Repeat</code> or <code>Reflect</code>.`,
    code: `let linear = Gradient::new_linear((0.0, 0.0), (200.0, 0.0))
    .with_stops([css::RED, css::GOLD, css::DODGER_BLUE]);
ctx.set_paint(linear);
ctx.fill_rect(&Rect::new(0.0, 0.0, 200.0, 120.0));

let radial = Gradient::new_radial((320.0, 60.0), 30.0)
    .with_stops([[0.0, css::WHITE], [1.0, css::DARK_SLATE_BLUE]])
    .with_extend(Extend::Reflect);
ctx.set_paint(radial);
ctx.fill_rect(&Rect::new(220.0, 0.0, 420.0, 120.0));

let sweep = Gradient::new_sweep((540.0, 60.0), 0.0, TAU)
    .with_stops([css::MAGENTA, css::CYAN, css::MAGENTA]);
ctx.set_paint(sweep);
ctx.fill_path(&Circle::new((540.0, 60.0), 60.0));`,
  },
  {
    title: 'Strokes',
    text: `<code>set_stroke</code> takes a <code>Stroke</code>, or just a width.`,
    code: `ctx.set_stroke(
    Stroke::new(12.0)
        .with_caps(Cap::Round) // Cap::Butt, Square or Round
        .with_join(Join::Bevel) // Join::Miter, Bevel or Round
        .with_dashes(time * 30.0, [30.0, 20.0]),
);
ctx.set_paint(css::DEEP_PINK);
ctx.stroke_path(&Circle::new((120.0, 120.0), 80.0));

ctx.set_stroke(3.0);
ctx.stroke_rect(&Rect::new(240.0, 40.0, 400.0, 200.0));`,
  },
  {
    title: 'Transforms',
    text: `<code>set_transform</code> applies an <code>Affine</code> to everything drawn after
      it. <code>a * b</code> applies <code>b</code> first, then <code>a</code>.`,
    code: `let center = Affine::translate((width / 2.0, height / 2.0));
for i in 0..6 {
    let angle = time + i as f64 * TAU / 6.0;
    ctx.set_transform(center * Affine::rotate(angle) * Affine::translate((100.0, 0.0)));
    ctx.set_paint(Color::hsl(i as f64 * 60.0, 0.7, 0.6));
    ctx.fill_rect(&Rect::new(-20.0, -20.0, 20.0, 20.0));
}
ctx.reset_transform();

// Also: Affine::scale(2.0), Affine::scale(2.0, 0.5), Affine::skew(0.3, 0.0),
// Affine::rotate_about(angle, (x, y)), Affine::scale_about(s, (x, y)), a.inverse().
let ring = Affine::translate((60.0, 60.0)) * Circle::new((0.0, 0.0), 30.0); // a BezPath
ctx.fill_path(&ring);`,
  },
  {
    title: 'Clips and layers',
    text: `Layers composite everything drawn inside them as a group; end each one with
      <code>pop_layer</code>. <code>push_clip_path</code> clips without a layer, and ends with
      <code>pop_clip</code>.`,
    code: `ctx.push_clip_layer(&Circle::new((120.0, 120.0), 90.0));
for i in 0..10 {
    ctx.set_paint(if i % 2 == 0 { css::TEAL } else { css::GOLD });
    ctx.fill_rect(&Rect::new(i as f64 * 24.0, 0.0, i as f64 * 24.0 + 24.0, 240.0));
}
ctx.pop_layer();

ctx.push_opacity_layer(0.5);
ctx.set_paint(css::CRIMSON);
ctx.fill_path(&Circle::new((280.0, 120.0), 60.0));
ctx.pop_layer();

// Blend with a Mix, a Compose, or BlendMode::new(Mix::Screen, Compose::SrcOver).
ctx.push_blend_layer(Mix::Multiply);
ctx.set_paint(css::CYAN);
ctx.fill_path(&Circle::new((420.0, 100.0), 50.0));
ctx.set_paint(css::YELLOW);
ctx.fill_path(&Circle::new((450.0, 140.0), 50.0));
ctx.pop_layer();`,
  },
  {
    title: 'Images',
    text: `Every image has the ID shown in the Resources panel. Image 0 is a bundled photo; upload,
      drop or paste images to add more. <code>draw_image</code> takes an <code>Image</code> or
      just its ID, and a position or a <code>Rect</code> to stretch it into.`,
    code: `let image = Image::new(0);
let scale = 200.0 / image.width;
ctx.draw_image(image, Rect::new(20.0, 20.0, 220.0, 20.0 + image.height * scale));
ctx.draw_image(0, (240.0, 20.0)); // natural size

// Images are paints too.
ctx.set_paint(Image::new(0).with_extend(Extend::Repeat));
ctx.set_paint_transform(Affine::scale(0.2));
ctx.fill_path(&Circle::new((120.0, 300.0), 80.0));
ctx.reset_paint_transform();`,
  },
  {
    title: 'Text',
    text: `Text uses Roboto until <code>ctx.set_font</code> picks another font. The origin is the
      start of the first line's baseline; <code>measure_text</code> returns the width of the
      widest line, and <code>ctx.measure_text</code> measures in the current font.`,
    code: `let label = "Hello, Vello!";
let size = 40.0;
let w = measure_text(label, size);
ctx.set_paint(css::WHITE);
ctx.fill_text(label, ((width - w) / 2.0, height / 2.0), size);
ctx.set_stroke(1.5);
ctx.stroke_text("Outlined\\nand on two lines", 40.0, 60.0, 28.0);`,
  },
  {
    title: 'Fonts',
    text: `Upload a TTF or OTF font in the Resources panel to give it an ID, like an image, and
      pick it with <code>ctx.set_font(Font::new(id))</code> or just <code>ctx.set_font(id)</code>.
      The font applies to the text drawn after it, until the end of the frame;
      <code>Font::default()</code> is Roboto. A font knows its <code>name</code>, and its
      <code>ascent</code>, <code>descent</code> and <code>line_height</code> at a size, and
      <code>measure_text(text, size, font)</code> measures in any font.`,
    code: `let font = Font::default(); // or Font::new(id) with the ID of an uploaded font
ctx.set_font(font);
let size = 40.0;
let text = font.name;
let x = 40.0;
let baseline = 90.0;
let bounds = Rect::new(x, baseline - font.ascent(size),
    x + ctx.measure_text(text, size), baseline + font.descent(size));
ctx.set_paint(css::ORCHID.with_alpha(0.3));
ctx.fill_rect(&bounds);
ctx.set_paint(css::WHITE);
ctx.fill_text(text, (x, baseline), size);
println!("{}: line height {}", font, font.line_height(size));`,
  },
  {
    title: 'Filters and shadows',
    text: `<code>fill_blurred_rounded_rect</code> is a fast shadow. Filter layers apply a filter
      to everything drawn inside them.`,
    code: `let card = Rect::new(40.0, 40.0, 240.0, 160.0);
ctx.set_paint(css::BLACK.with_alpha(0.4));
ctx.fill_blurred_rounded_rect(card.inflate(0.0, 4.0), 16.0, 12.0); // radius, std deviation
ctx.set_paint(css::WHITE);
ctx.fill_path(&card.to_rounded_rect(16.0));

ctx.push_filter_layer(Filter::drop_shadow(6.0, 8.0, 6.0, css::BLACK.with_alpha(0.5)));
ctx.set_paint(css::CORAL);
ctx.fill_path(&Circle::new((360.0, 100.0), 50.0));
ctx.pop_layer();

ctx.push_filter_layer(Filter::blur(2.0 + 2.0 * time.sin()));
ctx.set_paint(css::ROYAL_BLUE);
ctx.fill_path(&Circle::new((500.0, 100.0), 50.0));
ctx.pop_layer();`,
  },
  {
    title: 'Math',
    text: `Numbers have Rust's methods (<code>sin</code>, <code>sqrt</code>, <code>powf</code>,
      <code>atan2</code>, <code>clamp</code>, ...), plus <code>lerp</code>,
      <code>smoothstep</code>, <code>rand(seed)</code> (the same seed always gives the same number
      in 0..1) and <code>noise(x, y)</code> (smooth noise in 0..1). <code>5 / 2</code> is integer
      division; write <code>5.0 / 2.0</code> for 2.5.`,
    code: `for i in (0..200).step_by(4) {
    let x = i as f64 / 200.0 * width;
    let y = height * noise(i as f64 * 0.05, time);
    let r = lerp(2.0, 8.0, rand(i));
    ctx.set_paint(Color::hsl(x / width * 360.0, 0.7, 0.6));
    ctx.fill_path(&Circle::new((x, y), r));
}
let t = smoothstep(0.0, 1.0, (time % 2.0) / 2.0);
let d = Point::new(0.0, 0.0).distance(mouse).clamp(0.0, 100.0);
println!("t = {:.2}, d = {:.1}, PI = {}", t, d, f64::consts::PI);`,
  },
  {
    title: 'Printing and debugging',
    text: `Printed lines appear in the console under the canvas. <code>{}</code>,
      <code>{:?}</code> and <code>{:.2}</code> work as in Rust, but arguments must be passed
      after the format string rather than inlined as <code>{x}</code>.`,
    code: `let p = Point::new(3.0, 4.0);
println!("p = {:?}, |p| = {:.3}", p, p.to_vec2().length());
let n = dbg!(6 * 7);
assert!(n == 42, "math still works");
let label = format!("frame {}", frame);
ctx.set_paint(css::WHITE);
ctx.fill_text(label, (20.0, 40.0), 24.0);`,
  },
  {
    title: 'Functions',
    text: `Functions cannot see variables from outside them, including <code>ctx</code> and
      <code>time</code>, so pass what they need as parameters.`,
    code: `fn petal(ctx: &mut RenderContext, center: Point, angle: f64, color: Color) {
    ctx.set_transform(Affine::translate(center.to_vec2()) * Affine::rotate(angle));
    ctx.set_paint(color);
    ctx.fill_path(&Ellipse::new((50.0, 0.0), (50.0, 18.0), 0.0));
}

let center = Point::new(width / 2.0, height / 2.0);
for i in 0..8 {
    let angle = i as f64 * TAU / 8.0 + time * 0.5;
    petal(&mut ctx, center, angle, Color::hsl(i as f64 * 45.0, 0.8, 0.6));
}
ctx.reset_transform();`,
  },
  {
    title: 'Rust syntax',
    text: `Scripts are <a href="https://rhai.rs/book/" target="_blank" rel="noopener">Rhai</a>,
      with common Rust syntax added: <code>let mut</code>, <code>&amp;</code> and
      <code>&amp;mut</code>, type annotations, tuples, <code>as</code> casts between number
      types, numeric suffixes such as <code>1.0_f64</code>, and the <code>println!</code>,
      <code>format!</code>, <code>vec!</code>, <code>dbg!</code>, <code>assert!</code> and
      <code>panic!</code> macros, and <code>for (i, x) in v.iter().enumerate()</code>. Values are
      copied when assigned, so <code>.clone()</code> is accepted but never needed. Tuples are
      arrays, so write <code>t[0]</code> rather than
      <code>t.0</code>. There are no structs, enums, traits or <code>match</code>; use object maps
      (<code>#{ x: 1.0 }</code>) and <code>switch</code> instead.`,
    code: `let mut points: Vec<(f64, f64)> = vec![];
for i in 0..5_usize {
    let x = 60.0 + i as f64 * 80.0;
    points.push((x, 100.0 + 40.0 * (time + x * 0.02).sin()));
}
let style = #{ radius: 12.0, color: css::LIME };
for p in points {
    ctx.set_paint(style.color);
    ctx.fill_path(&Circle::new((p[0], p[1]), style.radius));
}
let n = points.len();
let label = switch n {
    0 => "none",
    1 => "one",
    _ => "many",
};
ctx.fill_text(label, (20.0, 30.0), 20.0);`,
  },
];
