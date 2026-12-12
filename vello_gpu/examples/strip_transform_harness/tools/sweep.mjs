// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

// Runs the harness's self-test in headless Chrome and prints the results.
//
//     node tools/sweep.mjs [--url URL] [--chrome PATH] [--size WxH] [--json FILE] [--screenshot FILE]
//
// Needs Node 22 or later, and the harness served at URL (default: http://localhost:8000).
// Exits with an error if a strategy is less accurate than it is expected to be.

import { writeFileSync } from 'node:fs';

import { openHarness, parseOptions } from './chrome.mjs';

const options = parseOptions();

// The largest error allowed per pass, group of views and column. Results that are not listed are
// informational. Where the result should be exact, a layer may still differ by one level, because
// the cached renderer and the reference compute the same coverage along different paths in `f32`,
// and overlapping layers can add up.
const EXACT = 2;
// Against a reference that is itself only close to the true shape.
const CLOSE = 48;
const GROUPS = [
    'Integer pan',
    'Objects moved by whole pixels',
    'Fractional pan',
    'Objects moved by fractions',
    'Zoom out, down to 1/4',
    'Zoom out, down to 1/50',
    'Zoom in, up to 4×',
    'Zoom in, up to 40×',
];
const everywhere = (limits) => Object.fromEntries(GROUPS.map((group) => [group, limits]));
const ALPHAS_EXACT = { 'alphas, nearest': EXACT, 'alphas, bilinear': EXACT };
const LIMITS = {
    curves: everywhere({ 'curves, ¼ px': EXACT, 'curves, 1⁄64 px': EXACT }),
    path: {
        'Integer pan': ALPHAS_EXACT,
        'Objects moved by whole pixels': ALPHAS_EXACT,
    },
    fine: everywhere({ 'curves, 1⁄64 px': CLOSE }),
};

let failures = 0;
const { page, close } = await openHarness(options);
try {
    const results = await page.evaluate('window.harness.sweep()');

    console.log(`${results.objects} objects, ${results.width}x${results.height} px, errors out of 255 as max (mean)`);
    for (const [pass, { title, groups }] of Object.entries(results.passes)) {
        console.log(`\n${title}`);
        const columns = Object.keys(Object.values(groups)[0]);
        const nameWidth = Math.max(...Object.keys(groups).map((name) => name.length)) + 2;
        console.log(['view'.padEnd(nameWidth), ...columns.map((name) => name.padStart(20))].join(''));
        for (const [group, cells] of Object.entries(groups)) {
            const row = [group.padEnd(nameWidth)];
            for (const column of columns) {
                const { max, mean } = cells[column];
                const limit = LIMITS[pass][group]?.[column];
                const failed = limit !== undefined && max > limit;
                failures += failed ? 1 : 0;
                row.push(`${max} (${mean.toFixed(3)})${failed ? '!' : ''}`.padStart(20));
            }
            console.log(row.join(''));
        }
    }

    if (options.json) {
        writeFileSync(options.json, JSON.stringify(results, null, 2));
    }
    if (options.screenshot) {
        await page.evaluate('window.harness.set({ display: "split" }), window.harness.frame(), 0');
        const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
        writeFileSync(options.screenshot, Buffer.from(data, 'base64'));
    }
} finally {
    await close();
}

if (failures > 0) {
    console.error(`\n${failures} results (marked with !) exceed their limit.`);
    process.exit(1);
}
