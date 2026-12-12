// A line chart: a smooth curve through the data, a gradient under it, and a
// crosshair that follows the pointer to read off the nearest value.

let values = [12.0, 18.0, 15.0, 26.0, 22.0, 31.0, 28.0, 39.0, 35.0, 44.0, 41.0, 52.0];
let max_value = 60.0;

ctx.set_paint(Color::from_rgb8(14, 18, 24));
ctx.fill_rect(&Rect::new(0.0, 0.0, width, height));

let plot = Rect::new(48.0, 80.0, width - 32.0, height - 40.0);
ctx.set_paint(css::WHITE);
ctx.fill_text("Revenue", (plot.x0, 40.0), 22.0);
ctx.set_paint(Color::from_rgb8(72, 220, 170));
ctx.fill_text("+333% this year", (plot.x0, 62.0), 13.0);

ctx.set_stroke(1.0);
ctx.set_paint(css::WHITE.with_alpha(0.07));
for i in 0..=3 {
    let y = plot.y1 - plot.height() * i as f64 / 3.0;
    ctx.stroke_path(&Line::new((plot.x0, y), (plot.x1, y)));
}

// The data points, with the last one rising and falling a little over time.
let mut points = [];
for (i, value) in values.iter().enumerate() {
    let v = if i == values.len() - 1 { value + 4.0 * (time * 2.0).sin() } else { value };
    let x = plot.x0 + plot.width() * i as f64 / (values.len() - 1) as f64;
    points.push(Point::new(x, plot.y1 - plot.height() * v / max_value));
}

// A Catmull-Rom spline through the points, as cubic Béziers.
let mut line = BezPath::new();
line.move_to(points[0]);
for i in 0..points.len() - 1 {
    let p0 = points[(i - 1).max(0)];
    let p1 = points[i];
    let p2 = points[i + 1];
    let p3 = points[(i + 2).min(points.len() - 1)];
    line.curve_to(p1 + (p2 - p0) / 6.0, p2 - (p3 - p1) / 6.0, p2);
}

// The area under the curve: the same path, closed along the bottom.
let mut area = line.clone();
area.line_to((plot.x1, plot.y1));
area.line_to((plot.x0, plot.y1));
area.close_path();
let green = Color::from_rgb8(72, 220, 170);
ctx.set_paint(Gradient::new_linear((0.0, plot.y0), (0.0, plot.y1))
    .with_stops([green.with_alpha(0.35), green.with_alpha(0.0)]));
ctx.fill_path(&area);

ctx.set_stroke(Stroke::new(3.0).with_join(Join::Round));
ctx.set_paint(green);
ctx.stroke_path(&line);

// The crosshair snaps to the point nearest the pointer.
if plot.contains(mouse) {
    let step = plot.width() / (points.len() - 1) as f64;
    let i = ((mouse.x - plot.x0) / step).round() as i64;
    let p = points[i];
    ctx.set_stroke(Stroke::new(1.0).with_dashes(0.0, [4.0, 4.0]));
    ctx.set_paint(css::WHITE.with_alpha(0.4));
    ctx.stroke_path(&Line::new((p.x, plot.y0), (p.x, plot.y1)));
    ctx.set_paint(green);
    ctx.fill_path(&Circle::new(p, 7.0));
    ctx.set_paint(Color::from_rgb8(14, 18, 24));
    ctx.fill_path(&Circle::new(p, 3.5));

    let text = format!("${}k", values[i] as i64);
    let x = (p.x + 12.0).min(plot.x1 - 70.0);
    ctx.set_paint(css::WHITE);
    ctx.fill_text(text, (x, p.y - 14.0), 15.0);
}
