// Generative art: Truchet tiles. Each square holds two quarter circles in one
// of two orientations, chosen with `rand`, and the arcs join into long
// winding lines. The tiles near the pointer flip as it passes.

let tile = 40.0;
let columns = (width / tile).ceil() as i64;
let rows = (height / tile).ceil() as i64;

ctx.set_paint(Color::from_rgb8(14, 14, 22));
ctx.fill_rect(&Rect::new(0.0, 0.0, width, height));

ctx.set_stroke(Stroke::new(tile * 0.22).with_caps(Cap::Butt));
for row in 0..rows {
    for col in 0..columns {
        let x = col as f64 * tile;
        let y = row as f64 * tile;
        let center = Point::new(x + tile / 2.0, y + tile / 2.0);
        // A repeatable coin flip per tile, flipped again near the pointer.
        let mut flip = rand(row * 1000 + col) < 0.5;
        if center.distance(mouse) < 70.0 {
            flip = !flip;
        }

        // The color drifts across the canvas and over time.
        let hue = 200.0 + 120.0 * noise(x * 0.004 + time * 0.1, y * 0.004);
        ctx.set_paint(Color::hsl(hue, 0.75, 0.6));

        let r = tile / 2.0;
        if flip {
            ctx.stroke_path(&Arc::new((x, y), (r, r), 0.0, PI / 2.0, 0.0));
            ctx.stroke_path(&Arc::new((x + tile, y + tile), (r, r), PI, PI / 2.0, 0.0));
        } else {
            ctx.stroke_path(&Arc::new((x + tile, y), (r, r), PI / 2.0, PI / 2.0, 0.0));
            ctx.stroke_path(&Arc::new((x, y + tile), (r, r), -PI / 2.0, PI / 2.0, 0.0));
        }
    }
}

// A vignette: a radial gradient from transparent to the background color.
ctx.set_paint(Gradient::new_radial((width / 2.0, height / 2.0), width.max(height) * 0.7)
    .with_stops([[0.5, Color::from_rgb8(14, 14, 22).with_alpha(0.0)], [1.0, Color::from_rgb8(14, 14, 22)]]));
ctx.fill_rect(&Rect::new(0.0, 0.0, width, height));
