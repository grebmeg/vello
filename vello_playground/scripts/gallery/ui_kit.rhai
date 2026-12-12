// User interface components: a card with a shadow, buttons, a toggle, a
// slider, checkboxes and a progress bar. Point at the buttons to hover them,
// and press to toggle the switch.

let accent = Color::from_rgb8(108, 92, 255);
let ink = Color::from_rgb8(28, 30, 40);
let muted = Color::from_rgb8(120, 124, 140);

ctx.set_paint(Color::from_rgb8(232, 234, 241));
ctx.fill_rect(&Rect::new(0.0, 0.0, width, height));

// A card, with a soft shadow drawn as a blurred rounded rectangle.
let card = Rect::from_center_size((width / 2.0, height / 2.0), (420.0, 360.0));
ctx.set_paint(Color::from_rgb8(30, 34, 60).with_alpha(0.18));
ctx.fill_blurred_rounded_rect(card.inflate(0.0, 2.0) + Vec2::new(0.0, 10.0), 20.0, 18.0);
ctx.set_paint(css::WHITE);
ctx.fill_path(&card.to_rounded_rect(20.0));

let x = card.x0 + 32.0;
let mut y = card.y0 + 52.0;

// An avatar: the bundled photo, clipped to a circle.
let avatar = Circle::new((x + 24.0, y - 8.0), 24.0);
ctx.push_clip_layer(&avatar);
ctx.draw_image(Image::new(0), Rect::new(x - 16.0, y - 32.0, x + 64.0, y + 28.0));
ctx.pop_layer();
ctx.set_paint(ink);
ctx.fill_text("Ferris the Crab", (x + 64.0, y - 12.0), 18.0);
ctx.set_paint(muted);
ctx.fill_text("Rendering engineer", (x + 64.0, y + 8.0), 13.0);

// Two buttons that react to the pointer.
y += 48.0;
fn button(ctx, rect, label, primary, mouse) {
    let hovered = rect.contains(mouse);
    let shape = rect.to_rounded_rect(10.0);
    if primary {
        let top = if hovered { Color::from_rgb8(132, 118, 255) } else { Color::from_rgb8(118, 102, 255) };
        ctx.set_paint(Gradient::new_linear((0.0, rect.y0), (0.0, rect.y1))
            .with_stops([top, Color::from_rgb8(88, 70, 235)]));
        ctx.fill_path(&shape);
        ctx.set_paint(css::WHITE);
    } else {
        ctx.set_paint(if hovered { Color::from_rgb8(240, 241, 247) } else { css::WHITE });
        ctx.fill_path(&shape);
        ctx.set_stroke(1.0);
        ctx.set_paint(Color::from_rgb8(210, 212, 222));
        ctx.stroke_path(&shape);
        ctx.set_paint(Color::from_rgb8(28, 30, 40));
    }
    let w = measure_text(label, 15.0);
    ctx.fill_text(label, (rect.center().x - w / 2.0, rect.center().y + 5.0), 15.0);
}
button(ctx, Rect::new(x, y, x + 170.0, y + 44.0), "Follow", true, mouse);
button(ctx, Rect::new(x + 186.0, y, x + 356.0, y + 44.0), "Message", false, mouse);

// A toggle switch, on while a button is pressed.
y += 80.0;
let on = mouse_down;
ctx.set_paint(ink);
ctx.fill_text("Notifications", (x, y + 6.0), 15.0);
let track = RoundedRect::new(x + 304.0, y - 12.0, x + 356.0, y + 16.0, 14.0);
ctx.set_paint(if on { accent } else { Color::from_rgb8(205, 208, 220) });
ctx.fill_path(&track);
ctx.set_paint(css::WHITE);
ctx.fill_path(&Circle::new((if on { x + 342.0 } else { x + 318.0 }, y + 2.0), 11.0));

// A slider that follows the time.
y += 52.0;
ctx.set_paint(ink);
ctx.fill_text("Volume", (x, y + 6.0), 15.0);
let value = 0.5 + 0.35 * (time * 0.8).sin();
let left = x + 120.0;
let right = x + 356.0;
let knob = lerp(left, right, value);
ctx.set_stroke(Stroke::new(6.0).with_caps(Cap::Round));
ctx.set_paint(Color::from_rgb8(225, 227, 236));
ctx.stroke_path(&Line::new((left, y + 2.0), (right, y + 2.0)));
ctx.set_paint(accent);
ctx.stroke_path(&Line::new((left, y + 2.0), (knob, y + 2.0)));
ctx.push_filter_layer(Filter::drop_shadow(0.0, 2.0, 3.0, css::BLACK.with_alpha(0.25)));
ctx.set_paint(css::WHITE);
ctx.fill_path(&Circle::new((knob, y + 2.0), 11.0));
ctx.pop_layer();

// Checkboxes.
y += 48.0;
let options = ["Weekly digest", "Mentions"];
for (i, option) in options.iter().enumerate() {
    let bx = x + i as f64 * 180.0;
    let checked = i == 0;
    let box_shape = RoundedRect::new(bx, y - 10.0, bx + 20.0, y + 10.0, 5.0);
    if checked {
        ctx.set_paint(accent);
        ctx.fill_path(&box_shape);
        let mut tick = BezPath::new();
        tick.move_to((bx + 5.0, y));
        tick.line_to((bx + 9.0, y + 4.0));
        tick.line_to((bx + 15.5, y - 4.0));
        ctx.set_stroke(Stroke::new(2.5).with_caps(Cap::Round).with_join(Join::Round));
        ctx.set_paint(css::WHITE);
        ctx.stroke_path(&tick);
    } else {
        ctx.set_stroke(1.5);
        ctx.set_paint(Color::from_rgb8(190, 194, 208));
        ctx.stroke_path(&box_shape);
    }
    ctx.set_paint(ink);
    ctx.fill_text(option, (bx + 30.0, y + 5.0), 15.0);
}

// A progress bar that fills and starts over.
y += 44.0;
let progress = (time / 4.0).fract();
let bar = Rect::new(x, y, x + 356.0, y + 8.0);
ctx.set_paint(Color::from_rgb8(225, 227, 236));
ctx.fill_path(&bar.to_rounded_rect(4.0));
ctx.set_paint(Gradient::new_linear((bar.x0, 0.0), (bar.x1, 0.0))
    .with_stops([Color::from_rgb8(72, 200, 255), accent]));
ctx.fill_path(&Rect::new(bar.x0, bar.y0, lerp(bar.x0, bar.x1, progress), bar.y1).to_rounded_rect(4.0));
