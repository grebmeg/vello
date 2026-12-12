// A bar chart with gridlines and labels. The bars grow in when the scene
// starts; point at a bar to highlight it and show its value.

let labels = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug"];
let values = [42.0, 58.0, 35.0, 71.0, 64.0, 88.0, 76.0, 93.0];
let max_value = 100.0;

ctx.set_paint(Color::from_rgb8(17, 20, 28));
ctx.fill_rect(&Rect::new(0.0, 0.0, width, height));

// The plot area, inside margins for the title and the axis labels.
let plot = Rect::new(64.0, 84.0, width - 32.0, height - 44.0);

ctx.set_paint(css::WHITE);
ctx.fill_text("Monthly active users", (plot.x0, 40.0), 22.0);
ctx.set_paint(css::WHITE.with_alpha(0.5));
ctx.fill_text("Thousands, 2026", (plot.x0, 62.0), 13.0);

// Horizontal gridlines, labelled on the left.
ctx.set_stroke(1.0);
for i in 0..=4 {
    let value = max_value * i as f64 / 4.0;
    let y = plot.y1 - plot.height() * i as f64 / 4.0;
    ctx.set_paint(css::WHITE.with_alpha(if i == 0 { 0.35 } else { 0.08 }));
    ctx.stroke_path(&Line::new((plot.x0, y), (plot.x1, y)));
    let label = format!("{}", value as i64);
    ctx.set_paint(css::WHITE.with_alpha(0.5));
    ctx.fill_text(label, (plot.x0 - 12.0 - measure_text(label, 12.0), y + 4.0), 12.0);
}

let slot = plot.width() / values.len() as f64;
for (i, value) in values.iter().enumerate() {
    let x = plot.x0 + slot * i as f64;
    // Each bar starts growing a little after the one before it.
    let grow = smoothstep(0.0, 1.0, (time - i as f64 * 0.08) / 0.8);
    let top = plot.y1 - plot.height() * value / max_value * grow;
    let bar = Rect::new(x + slot * 0.2, top, x + slot * 0.8, plot.y1);
    let hovered = mouse.x >= x && mouse.x < x + slot && mouse.y > plot.y0 && mouse.y < plot.y1;

    let colors = if hovered {
        [Color::from_rgb8(255, 206, 110), Color::from_rgb8(255, 140, 66)]
    } else {
        [Color::from_rgb8(124, 156, 255), Color::from_rgb8(90, 92, 230)]
    };
    ctx.set_paint(Gradient::new_linear((0.0, bar.y0), (0.0, bar.y1)).with_stops(colors));
    ctx.fill_path(&bar.to_rounded_rect((6.0, 6.0, 0.0, 0.0)));

    ctx.set_paint(css::WHITE.with_alpha(if hovered { 1.0 } else { 0.6 }));
    let label = labels[i];
    ctx.fill_text(label, (x + (slot - measure_text(label, 13.0)) / 2.0, plot.y1 + 22.0), 13.0);

    if hovered {
        let text = format!("{}k", value as i64);
        let w = measure_text(text, 14.0) + 16.0;
        let tip = Rect::new(bar.center().x - w / 2.0, top - 34.0, bar.center().x + w / 2.0, top - 8.0);
        ctx.set_paint(css::WHITE);
        ctx.fill_path(&tip.to_rounded_rect(6.0));
        ctx.set_paint(Color::from_rgb8(17, 20, 28));
        ctx.fill_text(text, (tip.x0 + 8.0, tip.y1 - 8.0), 14.0);
    }
}
