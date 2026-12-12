// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

// Drives the harness page in headless Chrome over the DevTools protocol. Needs Node 22 or later.

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Options given as `--name value`, on top of `defaults`. A name without a value is set to `true`. */
export function parseOptions(defaults = {}) {
    const options = {
        url: 'http://localhost:8000',
        chrome: process.env.CHROME ?? 'google-chrome',
        size: '1280x800',
        ...defaults,
    };
    const args = process.argv.slice(2);
    for (let i = 0; i < args.length; i++) {
        const name = args[i].replace(/^--/, '');
        const value = args[i + 1];
        if (value === undefined || value.startsWith('--')) {
            options[name] = true;
        } else {
            options[name] = value;
            i += 1;
        }
    }
    return options;
}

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

/**
 * Starts Chrome, opens the harness at `options.url` in a window of `options.size`, and waits
 * until it is ready. Returns the page's session and a function that shuts Chrome down.
 *
 * WebGL runs on SwiftShader, on the CPU, unless `options.gpu` is set.
 */
export async function openHarness(options) {
    const profile = mkdtempSync(join(tmpdir(), 'strip-harness-'));
    const [width, height] = options.size.split('x').map(Number);
    const rendering = options.gpu
        ? ['--enable-gpu', '--ignore-gpu-blocklist']
        : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'];
    const chrome = spawn(options.chrome, [
        '--headless=new',
        '--no-sandbox',
        ...rendering,
        '--remote-debugging-port=0',
        `--user-data-dir=${profile}`,
        `--window-size=${width},${height}`,
        'about:blank',
    ]);

    const close = async () => {
        const exited = new Promise((resolve) => chrome.on('exit', resolve));
        chrome.kill();
        await exited;
        try {
            // Chrome's child processes can still be writing to the profile.
            rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        } catch (error) {
            console.error(`Could not remove ${profile}: ${error.message}`);
        }
    };

    try {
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
        return { page, close };
    } catch (error) {
        await close();
        throw error;
    }
}
