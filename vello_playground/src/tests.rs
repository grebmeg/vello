// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

use crate::{EXAMPLES, FrameInputs, GALLERY, Playground, ScriptError, ScriptInputs};

const SIZE: u16 = 64;

fn run(script: &str) -> Result<crate::FrameInfo, ScriptError> {
    Playground::new().run(script, &FrameInputs::new(SIZE, SIZE))
}

/// Runs `script`, which must succeed, and returns the RGBA pixel at (`x`, `y`).
#[track_caller]
fn pixel(script: &str, x: u16, y: u16) -> [u8; 4] {
    let mut playground = Playground::new();
    playground
        .add_image(7, 2, 2, [255, 0, 0, 255].repeat(4))
        .unwrap();
    if let Err(e) = playground.run(script, &FrameInputs::new(SIZE, SIZE)) {
        panic!("script failed: {e}");
    }
    let rgba = playground.render_rgba();
    let i = (usize::from(y) * usize::from(SIZE) + usize::from(x)) * 4;
    rgba[i..i + 4].try_into().unwrap()
}

#[track_caller]
fn error(script: &str) -> ScriptError {
    match run(script) {
        Ok(_) => panic!("script should fail: {script}"),
        Err(e) => e,
    }
}

/// Runs `source` for a few frames at two sizes, with image 0, and checks that each frame succeeds
/// without warnings and draws something.
#[track_caller]
fn assert_runs_and_draws(name: &str, source: &str) {
    let mut playground = Playground::new();
    playground
        .add_image(0, 4, 3, [10, 200, 30, 255].repeat(12))
        .unwrap();
    for (frame, time, size) in [
        (0, 0.0, (640, 400)),
        (1, 1.7, (640, 400)),
        (2, 3.1, (320, 240)),
    ] {
        let inputs = FrameInputs {
            time,
            frame,
            mouse: (100.0, 80.0),
            mouse_down: frame == 1,
            ..FrameInputs::new(size.0, size.1)
        };
        let info = playground
            .run(source, &inputs)
            .unwrap_or_else(|e| panic!("{name} failed: {e}"));
        assert!(info.draw_calls > 0, "{name} draws nothing");
        assert!(
            info.warnings.is_empty(),
            "{name} has warnings: {:?}",
            info.warnings
        );
        let pixmap = playground.render();
        let first = pixmap.data()[0];
        assert!(
            pixmap.data().iter().any(|p| *p != first),
            "{name} renders a uniform image"
        );
    }
}

#[test]
fn examples_run_and_draw() {
    for example in EXAMPLES.iter().chain(GALLERY) {
        assert_runs_and_draws(&format!("example {:?}", example.name), example.source);
    }
}

#[test]
fn guide_examples_run_and_draw() {
    const OPEN: &str = r#"<script type="text/x-vello-scene">"#;
    let guide = include_str!("../web/learn.html");
    let mut count = 0;
    for (i, rest) in guide.split(OPEN).skip(1).enumerate() {
        let (source, _) = rest.split_once("</script>").expect("unclosed scene");
        assert_runs_and_draws(&format!("guide example {}", i + 1), source);
        count += 1;
    }
    assert!(count >= 10, "found only {count} guide examples");
}

#[test]
fn example_ids_are_unique() {
    let mut ids: Vec<_> = EXAMPLES.iter().chain(GALLERY).map(|e| e.id).collect();
    ids.sort_unstable();
    let count = ids.len();
    ids.dedup();
    assert_eq!(ids.len(), count, "duplicate example IDs");
}

#[test]
fn draws_with_the_given_paint() {
    let script = "ctx.set_paint(css::RED); ctx.fill_rect(&Rect::new(0.0, 0.0, 32.0, 32.0));";
    assert_eq!(pixel(script, 10, 10), [255, 0, 0, 255]);
    assert_eq!(pixel(script, 40, 40), [0, 0, 0, 0]);
}

#[test]
fn accepts_rust_syntax() {
    let script = r#"
        fn square(ctx: &mut RenderContext, origin: (f64, f64), size: f64) {
            let rect: Rect = Rect::from_origin_size(origin, (size, size));
            ctx.fill_rect(&rect);
        }
        let mut n: usize = 0;
        for i in 0..4_usize {
            n += i;
        }
        let side = n as f64 * 2.0_f64;
        ctx.set_paint(Color::from_rgb8(0, 0, 255u8));
        square(&mut ctx, (4.0, 4.0), side);
        println!("side = {:.1}, n = {}", side, n);
    "#;
    assert_eq!(pixel(script, 10, 10), [0, 0, 255, 255]);
    assert_eq!(pixel(script, 20, 20), [0, 0, 0, 0]);
    let info = run(script).unwrap();
    assert_eq!(info.output, ["side = 12.0, n = 6"]);
}

#[test]
fn integers_are_accepted_as_floats() {
    let script = "ctx.set_paint(css::LIME); ctx.fill_path(&Circle::new((32, 32), 10));";
    assert_eq!(pixel(script, 32, 32), [0, 255, 0, 255]);
}

#[test]
fn numeric_casts_follow_rust() {
    let script = r#"
        println!("{} {} {} {}", 300 as u8, -1.5 as i32, 2.9 as usize, 7 as f64 / 2 as f64);
    "#;
    assert_eq!(run(script).unwrap().output, ["44 -1 2 3.5"]);
}

#[test]
fn rects_move_by_vectors() {
    let script = r#"
        let rect = Rect::new(0.0, 0.0, 8.0, 8.0) + Vec2::new(16.0, 16.0);
        ctx.set_paint(css::RED);
        ctx.fill_rect(&(rect.clone() - Vec2::new(4.0, 4.0)));
    "#;
    assert_eq!(pixel(script, 14, 14), [255, 0, 0, 255]);
    assert_eq!(pixel(script, 6, 6), [0, 0, 0, 0]);
}

#[test]
fn draws_uploaded_images() {
    let script = "ctx.draw_image(Image::new(7), Rect::new(0.0, 0.0, 16.0, 16.0));";
    assert_eq!(pixel(script, 8, 8), [255, 0, 0, 255]);
    assert_eq!(pixel(script, 20, 20), [0, 0, 0, 0]);
    let by_id = "ctx.draw_image(7, 10.0, 10.0);";
    assert_eq!(pixel(by_id, 11, 11), [255, 0, 0, 255]);
    assert_eq!(pixel(by_id, 13, 13), [0, 0, 0, 0]);
}

#[test]
fn reports_the_resources_each_frame_uses() {
    let mut playground = Playground::new();
    for id in [1, 2, 5] {
        playground
            .add_image(id, 1, 1, vec![255, 0, 0, 255])
            .unwrap();
    }
    let script = "for id in [5, frame + 1, 5] { ctx.draw_image(id, 0.0, 0.0); }";
    let used = |playground: &mut Playground, frame| {
        let inputs = FrameInputs {
            frame,
            ..FrameInputs::new(SIZE, SIZE)
        };
        playground.run(script, &inputs).unwrap().resources
    };
    assert_eq!(used(&mut playground, 0), [1, 5]);
    assert_eq!(used(&mut playground, 1), [2, 5]);
    assert!(
        run("ctx.fill_rect(&Rect::new(0.0, 0.0, 1.0, 1.0));")
            .unwrap()
            .resources
            .is_empty()
    );
}

#[test]
fn reports_missing_images() {
    let e = error("let image = Image::new(3);");
    assert!(e.message.contains("no image with ID 3"), "{}", e.message);
    assert_eq!(e.line, Some(1));
}

#[test]
fn unpremultiplies_rendered_pixels() {
    let script =
        "ctx.set_paint(css::RED.with_alpha(0.5)); ctx.fill_rect(&Rect::new(0.0, 0.0, 64.0, 64.0));";
    let [r, g, b, a] = pixel(script, 5, 5);
    assert_eq!((r, g, b), (255, 0, 0));
    assert!((127..=128).contains(&a), "alpha is {a}");
}

#[test]
fn scales_to_the_pixel_ratio() {
    let mut playground = Playground::new();
    let inputs = FrameInputs {
        pixel_ratio: 2.0,
        ..FrameInputs::new(SIZE, SIZE)
    };
    let script = r#"
        assert(width == 32.0, "width is in logical pixels");
        ctx.set_paint(css::WHITE);
        ctx.fill_rect(&Rect::new(0.0, 0.0, 16.0, 16.0));
    "#;
    playground.run(script, &inputs).unwrap();
    let pixmap = playground.render();
    assert_eq!(pixmap.sample(30, 30).a, 255);
    assert_eq!(pixmap.sample(34, 34).a, 0);
}

#[test]
fn parse_errors_have_positions() {
    let e = error("let a = 1;\nlet b = ;");
    assert_eq!((e.line, e.column), (Some(2), Some(9)));
}

#[test]
fn runtime_errors_point_into_functions() {
    let e = error("fn f(ctx) {\n    ctx.fill_path(42);\n}\nf(ctx);");
    assert_eq!(e.line, Some(2));
    assert!(e.message.contains("expected a shape"), "{}", e.message);
}

#[test]
fn hints_at_variables_that_functions_cannot_see() {
    let e = error("fn draw() { ctx.fill_rect(&Rect::new(0, 0, 1, 1)); }\ndraw();");
    assert!(
        e.hint.as_deref().is_some_and(|h| h.contains("pass `ctx`")),
        "{e:?}"
    );
}

#[test]
fn hints_at_unsupported_rust() {
    let e = error("match 1 { _ => 2 }");
    assert!(
        e.hint.as_deref().is_some_and(|h| h.contains("switch")),
        "{e:?}"
    );
    let e = error("ctx.fill_circle(1, 2, 3);");
    assert!(
        e.hint.as_deref().is_some_and(|h| h.contains("Circle::new")),
        "{e:?}"
    );
}

#[test]
fn stops_endless_loops() {
    let mut playground = Playground::new();
    playground.engine.set_max_operations(10_000);
    let e = playground
        .run("loop {}", &FrameInputs::new(SIZE, SIZE))
        .unwrap_err();
    assert!(
        e.hint
            .as_deref()
            .is_some_and(|h| h.contains("endless loop")),
        "{e:?}"
    );
}

#[test]
fn pops_unbalanced_layers() {
    let info =
        run("ctx.push_opacity_layer(0.5); ctx.push_clip_path(&Rect::new(0, 0, 9, 9));").unwrap();
    assert_eq!(info.warnings.len(), 1, "{:?}", info.warnings);
    let e = error("ctx.pop_layer();");
    assert!(e.message.contains("no layer is pushed"), "{}", e.message);
    let e = error("ctx.push_clip_path(&Rect::new(0, 0, 9, 9)); ctx.pop_layer();");
    assert!(e.message.contains("call `pop_clip` first"), "{}", e.message);
}

#[test]
fn skips_non_finite_shapes() {
    let info = run("ctx.fill_path(&Circle::new((0.0, 0.0), 0.0 / 0.0));").unwrap();
    assert_eq!(info.warnings.len(), 1, "{:?}", info.warnings);
}

#[test]
fn detects_inputs() {
    let inputs = ScriptInputs::of("let t = time; // mouse\nlet s = \"mouse\";");
    assert!(inputs.animated);
    assert!(!inputs.interactive);
    assert!(ScriptInputs::of("ctx.fill_path(&Circle::new(mouse, 4.0));").interactive);
}

#[test]
fn reuses_the_compiled_script() {
    let mut playground = Playground::new();
    let script = "ctx.set_paint(css::RED); ctx.fill_rect(&Rect::new(0.0, 0.0, time, 1.0));";
    for frame in 0..3 {
        let inputs = FrameInputs {
            time: f64::from(frame) * 10.0,
            ..FrameInputs::new(SIZE, SIZE)
        };
        playground.run(script, &inputs).unwrap();
        let pixmap = playground.render();
        assert_eq!(pixmap.sample(5, 0).a == 255, frame > 0, "frame {frame}");
    }
}
