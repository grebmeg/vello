// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

// Runs the harness's self-test in headless Chrome and prints the results.
//
//     node tools/sweep.mjs [--url URL] [--chrome PATH] [--size WxH] [--json FILE] [--screenshot FILE]
//
// Needs Node 22 or later, and the harness served at URL (default: http://localhost:8000).
// Exits with an error if a strategy is less accurate than it is expected to be.

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const options = { url: 'http://localhost:8000', chrome: process.env.CHROME ?? 'google-chrome', size: '1280x800' };
for (let i = 2; i < process.argv.length; i += 2) {
    options[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
}

// The largest error allowed per pass, group of views and strategy. Results that are not listed
// are informational: those strategies are approximations there. Where the result should be exact,
// a layer may still differ by one level, because the cached renderer and the reference rasterize
// the same geometry at different offsets in `f32`, and overlapping layers can add up.
const EXACT = 2;
const ALL_EXACT = { nearest: EXACT, bilinear: EXACT, area: EXACT, analytic: EXACT };
const ANALYTIC_EXACT = { analytic: EXACT };
const LIMITS = {
    lines: {
        'Integer pan': ALL_EXACT,
        'Objects moved by whole pixels': ALL_EXACT,
        'Fractional pan': ANALYTIC_EXACT,
        'Objects moved by fractions': ANALYTIC_EXACT,
        'Zoom out': ANALYTIC_EXACT,
        'Zoom in': ANALYTIC_EXACT,
    },
    path: {
        'Integer pan': ALL_EXACT,
        'Objects moved by whole pixels': ALL_EXACT,
        'Fractional pan': ANALYTIC_EXACT,
        'Objects moved by fractions': ANALYTIC_EXACT,
    },
};

const profile = mkdtempSync(join(tmpdir(), 'strip-harness-'));
const [width, height] = options.size.split('x').map(Number);
const chrome = spawn(options.chrome, [
    '--headless=new',
    '--no-sandbox',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    `--window-size=${width},${height}`,
    'about:blank',
]);

async function cleanUp() {
    const exited = new Promise((resolve) => chrome.on('exit', resolve));
    chrome.kill();
    await exited;
    try {
        // Chrome's child processes can still be writing to the profile.
        rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (error) {
        console.error(`Could not remove ${profile}: ${error.message}`);
    }
}

const browserUrl = await new Promise((resolve, reject) => {
    let output = '';
    chrome.stderr.on('data', (chunk) => {
        output += chunk;
        const match = output.match(/DevTools listening on (ws:\/\/\S+)/);
        if (match) {
            resolve(match[1]);
        }
    });
    chrome.on('exit', () => reject(new Error(`Chrome exited early:\n${output}`)));
});

/** A DevTools protocol session over one WebSocket. */
class Session {
    constructor(socket) {
        this.socket = socket;
        this.nextId = 1;
        this.pending = new Map();
        this.listeners = [];
        socket.addEventListener('message', (event) => {
            const message = JSON.parse(event.data);
            if (message.id) {
                const { resolve, reject } = this.pending.get(message.id);
                this.pending.delete(message.id);
                if (message.error) {
                    reject(new Error(message.error.message));
                } else {
                    resolve(message.result);
                }
            } else {
                this.listeners.forEach((listener) => listener(message));
            }
        });
    }

    static async open(url) {
        const socket = new WebSocket(url);
        await new Promise((resolve, reject) => {
            socket.addEventListener('open', resolve);
            socket.addEventListener('error', reject);
        });
        return new Session(socket);
    }

    send(method, params = {}) {
        const id = this.nextId++;
        this.socket.send(JSON.stringify({ id, method, params }));
        return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    }

    /** Evaluates an expression in the page, awaits it, and returns its JSON value. */
    async evaluate(expression) {
        const { result, exceptionDetails } = await this.send('Runtime.evaluate', {
            expression,
            awaitPromise: true,
            returnByValue: true,
        });
        if (exceptionDetails) {
            throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
        }
        return result.value;
    }
}

let failures = 0;
try {
    const port = new URL(browserUrl).port;
    const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    const page = await Session.open(targets.find((target) => target.type === 'page').webSocketDebuggerUrl);
    page.listeners.push((message) => {
        if (message.method === 'Runtime.exceptionThrown') {
            console.error('page error:', message.params.exceptionDetails.exception?.description);
        }
    });
    await page.send('Runtime.enable');
    await page.send('Page.enable');
    await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await page.send('Page.navigate', { url: options.url });
    await page.evaluate(
        'new Promise((resolve) => document.readyState === "complete" ? resolve() : addEventListener("load", resolve))',
    );
    await page.evaluate('window.harnessReady');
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
                const limit = LIMITS[pass]?.[group]?.[column];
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
    await cleanUp();
}

if (failures > 0) {
    console.error(`\n${failures} results (marked with !) exceed their limit.`);
    process.exit(1);
}
