// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

// Runs the harness's benchmark in headless Chrome and prints the results.
//
//     node tools/bench.mjs [--gpu] [--url URL] [--chrome PATH] [--size WxH] [--json FILE]
//                          [--index FINEST_TILE,RATIO,TILE_PIXELS]
//
// Needs Node 22 or later, and the harness served at URL (default: http://localhost:8000).
// `--index` sets the tile grids of the curve index; see `IndexOptions` in `src/curves.rs`.
//
// Without `--gpu`, WebGL runs on SwiftShader, which executes the shaders on the CPU. Its times
// say how the renderers and the zoom factors compare, not what a GPU takes. With `--gpu`, Chrome
// uses the machine's GPU if it has one; the first line of the output names what it used.

import { writeFileSync } from 'node:fs';

import { openHarness, parseOptions } from './chrome.mjs';

const options = parseOptions({ size: '1600x1000' });
const { page, close } = await openHarness(options);
try {
    if (options.index && !(await page.evaluate(`window.harness.setIndex(${options.index})`))) {
        throw new Error(`Not valid values for --index: ${options.index}`);
    }
    const results = await page.evaluate('window.harness.bench()');
    console.log(await page.evaluate(`window.harness.benchSummary(${JSON.stringify(results)})`));
    const tables = await page.evaluate(`window.harness.benchTables(${JSON.stringify(results)})`);
    for (const { title, columns, rows } of tables) {
        console.log(`\n${title}`);
        const widths = columns.map((name, i) => Math.max(name.length, ...rows.map((row) => row[i].length)));
        for (const row of [columns, ...rows]) {
            console.log(row.map((cell, i) => cell.padStart(widths[i])).join('  '));
        }
    }
    if (options.json) {
        writeFileSync(options.json, JSON.stringify(results, null, 2));
    }
} finally {
    await close();
}
