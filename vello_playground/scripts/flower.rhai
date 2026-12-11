// An animated flower. Each petal is a path of two cubic Béziers, drawn many
// times with different transforms. `time` advances every frame.

fn petal(length: f64, width: f64) -> BezPath {
    let mut path = BezPath::new();
    path.move_to((0.0, 0.0));
    path.curve_to((width, -length * 0.3), (width * 0.6, -length), (0.0, -length));
    path.curve_to((-width * 0.6, -length), (-width, -length * 0.3), (0.0, 0.0));
    path.close_path();
    path
}

ctx.set_paint(Color::from_rgb8(12, 20, 28));
ctx.fill_rect(&Rect::new(0.0, 0.0, width, height));

let center = Point::new(width / 2.0, height / 2.0);
let base = Affine::translate(center.to_vec2()) * Affine::scale(width.min(height) / 480.0);

for layer in 0..3 {
    let petals = 8 + layer * 4;
    let length = 200.0 - layer as f64 * 55.0;
    let shape = petal(length, length * 0.35);
    for i in 0..petals {
        let spin = time * (0.15 + layer as f64 * 0.1);
        let angle = i as f64 / petals as f64 * TAU + spin;
        let wobble = 1.0 + 0.06 * (time * 2.0 + i as f64).sin();
        ctx.set_transform(base * Affine::rotate(angle) * Affine::scale(wobble));
        let hue = 320.0 + layer as f64 * 25.0 + i as f64 * 2.0;
        ctx.set_paint(Color::hsla(hue, 0.7, 0.5 + layer as f64 * 0.1, 0.85));
        ctx.fill_path(&shape);
    }
}

ctx.set_transform(base);
ctx.set_paint(Gradient::new_radial((0.0, 0.0), 44.0).with_stops([css::GOLD, css::DARK_ORANGE]));
ctx.fill_path(&Circle::new((0.0, 0.0), 38.0 + 4.0 * (time * 3.0).sin()));
