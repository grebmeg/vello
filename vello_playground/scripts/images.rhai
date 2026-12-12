// Images. Every image in the Resources panel has an ID; `Image::new(id)` turns
// it into a paint, and `ctx.draw_image(image, at)` draws it at a point or
// scaled into a Rect. Upload your own images and use their IDs here.

ctx.set_paint(Color::from_rgb8(28, 28, 32));
ctx.fill_rect(&Rect::new(0.0, 0.0, width, height));

let image = Image::new(0);
let half = width / 2.0;

// 1. The whole image, scaled to fit the left half of the canvas.
let fit = ((half - 40.0) / image.width).min((height - 40.0) / image.height);
let w = image.width * fit;
let h = image.height * fit;
ctx.draw_image(image, Rect::from_origin_size(((half - w) / 2.0, (height - h) / 2.0), (w, h)));

// 2. The image as a repeating paint inside a rotating circle. The paint
// transform scales the image relative to the shape.
let center = Point::new(half + half / 2.0, height / 2.0);
let r = (half / 2.0 - 30.0).min(height / 2.0 - 30.0);
ctx.set_transform(Affine::rotate_about(time * 0.2, center));
ctx.set_paint(image.with_extend(Extend::Reflect));
ctx.set_paint_transform(Affine::scale(0.25));
ctx.fill_path(&Circle::new(center, r));
ctx.reset_paint_transform();

ctx.set_stroke(Stroke::new(4.0));
ctx.set_paint(css::WHITE);
ctx.stroke_path(&Circle::new(center, r));
