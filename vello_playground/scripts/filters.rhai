// Filters. `push_filter_layer` applies a filter to everything drawn until
// the matching `pop_layer()`. `fill_blurred_rounded_rect` is a fast special
// case for soft shadows.

ctx.set_paint(Color::from_rgb8(236, 239, 244));
ctx.fill_rect(&Rect::new(0.0, 0.0, width, height));

let w = (width / 4.0).min(220.0);
let h = w * 0.7;
let y = height / 2.0 - h / 2.0;

// 1. A card with a soft shadow.
let x = width / 6.0 - w / 2.0;
let card = Rect::new(x, y, x + w, y + h);
ctx.set_paint(css::BLACK.with_alpha(0.35));
ctx.fill_blurred_rounded_rect(&Rect::new(x, y + 8.0, x + w, y + h + 8.0), 16.0, 12.0);
ctx.set_paint(css::WHITE);
ctx.fill_path(&card.to_rounded_rect(16.0));

// 2. A drop shadow that follows any shape.
let center = Point::new(width / 2.0, height / 2.0);
ctx.push_filter_layer(Filter::drop_shadow(6.0, 10.0, 6.0, css::BLACK.with_alpha(0.5)));
ctx.set_transform(Affine::rotate_about(time * 0.4, center));
ctx.set_paint(css::CORAL);
ctx.fill_path(&RoundedRect::from_rect(Rect::from_center_size(center, (h, h)), 20.0));
ctx.reset_transform();
ctx.pop_layer();

// 3. A Gaussian blur whose strength pulses with time.
let c = Point::new(width * 5.0 / 6.0, height / 2.0);
ctx.push_filter_layer(Filter::blur(6.0 + 6.0 * time.sin()));
ctx.set_paint(css::ROYAL_BLUE);
ctx.fill_path(&Circle::new(c, h * 0.45));
ctx.set_paint(css::WHITE);
ctx.fill_text("blur", (c.x - 22.0, c.y + 8.0), 24.0);
ctx.pop_layer();
