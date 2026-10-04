#!/usr/bin/env node
// Canvas filter in a real browser: callcanvas host + headless chromium.
// A small Java project (temp dir): Svc#run calls a getter / setter of a DTO, OrderDto#toEntity (which alone calls
// Helper#only), Repo#save (also called from toEntity) and a chain a1 → … → a8 deeper than the old default depth 5.
// Checks the analysis has no depth limit, "getter/setter を隠す" and the title bar's "このクラスを隠す" hide the right
// windows (with the callees only they lead to), the hidden count stays on the toolbar, → never steps into a hidden
// window, the filter survives a reload (saved in the canvas JSON), and "すべて解除" shows everything again.
//
// usage: node test/canvas-filter-e2e.js        (needs chromium and java; about 30 s)
'use strict';
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const cli = args => execFileSync('node', [CLI, ...args], { encoding: 'utf8', timeout: 600000 });

let pass = 0;
let fail = 0;
function check(name, ok, detail) {
    if (ok) { pass++; } else { fail++; }
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail !== undefined ? '  — ' + JSON.stringify(detail) : ''}`);
}

// --- minimal CDP driver (Node 22: global WebSocket / fetch) -------------------
async function launchChromium(dir) {
    const port = 9400 + Math.floor(Math.random() * 500);
    const proc = spawn('chromium', ['--headless=new', '--no-sandbox', '--disable-gpu', `--remote-debugging-port=${port}`,
        `--user-data-dir=${dir}`, '--window-size=1600,1000', 'about:blank'], { stdio: 'ignore' });
    for (let i = 0; i < 100; i++) {
        try {
            const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
            const page = list.find(t => t.type === 'page');
            if (page) { return { proc, wsUrl: page.webSocketDebuggerUrl }; }
        } catch { /* not up yet */ }
        await sleep(100);
    }
    proc.kill('SIGKILL');
    throw new Error('chromium did not start');
}
async function connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    let id = 0;
    const pending = new Map();
    ws.onmessage = ev => {
        const m = JSON.parse(ev.data);
        if (m.id && pending.has(m.id)) {
            const { res, rej } = pending.get(m.id);
            pending.delete(m.id);
            if (m.error) { rej(new Error(JSON.stringify(m.error))); } else { res(m.result); }
        }
    };
    const send = (method, params = {}) => new Promise((res, rej) => {
        const i = ++id;
        pending.set(i, { res, rej });
        ws.send(JSON.stringify({ id: i, method, params }));
    });
    const evaluate = async expr => {
        const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
        if (r.exceptionDetails) { throw new Error('eval: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)); }
        return r.result.value;
    };
    const waitFor = async (expr, timeout) => {
        const t0 = Date.now();
        while (Date.now() - t0 < timeout) {
            try { if (await evaluate(expr)) { return; } } catch { /* page loading */ }
            await sleep(200);
        }
        throw new Error('timeout waiting for: ' + expr);
    };
    await send('Page.enable');
    await send('Runtime.enable');
    return { send, evaluate, waitFor, close: () => ws.close() };
}

// --- page helpers ---------------------------------------------------------------
const ARROW = { ArrowRight: 39, ArrowLeft: 37 };
async function press(c, k) {
    await c.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k, code: k, windowsVirtualKeyCode: ARROW[k] });
    await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code: k, windowsVirtualKeyCode: ARROW[k] });
}
async function clickRow(c, name, line) {
    const locate = () => c.evaluate(`(() => {
        const w = currentData.windows.find(x => x.displayName === ${JSON.stringify(name)});
        const row = document.getElementById(w.id).querySelector('.code-line-row[data-line-number="${line}"]');
        const r = row.querySelector('.code-line').getBoundingClientRect();
        return { x: r.left + 40, y: r.top + r.height / 2 };
    })()`);
    await c.evaluate(`(() => { const w = currentData.windows.find(x => x.displayName === ${JSON.stringify(name)});
        document.getElementById(w.id).scrollIntoView({ block: 'center', inline: 'center' }); return true; })()`);
    await sleep(300);
    let p = await locate();
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
    await sleep(500);   // the window's hover transform settles under the pointer (else the click can land on a neighbour row)
    p = await locate();
    for (const type of ['mousePressed', 'mouseReleased']) {
        await c.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', clickCount: 1 });
    }
    await sleep(300);
}


const PKG = 'com/example/filter';
const SOURCES = {
    'Svc.java': `package com.example.filter;

import com.example.filter.dto.OrderDto;
import com.example.filter.dto.UserDto;

public class Svc {
    public void run(UserDto user, OrderDto order) {
        String n = user.getName();
        user.setName(n);
        order.toEntity();
        Repo.save();
        a1();
    }

${[1, 2, 3, 4, 5, 6, 7].map(i => `    void a${i}() {\n        a${i + 1}();\n    }\n`).join('\n')}
    void a8() {
    }
}
`,
    'Helper.java': `package com.example.filter;

public class Helper {
    public static void only() {
    }
}
`,
    'Repo.java': `package com.example.filter;

public class Repo {
    public static void save() {
    }
}
`,
    'dto/UserDto.java': `package com.example.filter.dto;

public class UserDto {
    private String name;

    public String getName() {
        return name;
    }

    public void setName(String name) {
        this.name = name;
    }
}
`,
    'dto/OrderDto.java': `package com.example.filter.dto;

import com.example.filter.Helper;
import com.example.filter.Repo;

public class OrderDto {
    public void toEntity() {
        Helper.only();
        Repo.save();
    }
}
`,
};

const RUN = 'Svc # run';
const state = c => c.evaluate(`(() => {
    const shown = currentData.windows.filter(w => document.getElementById(w.id) && document.getElementById(w.id).style.display !== 'none').map(w => w.displayName).sort();
    const hidden = currentData.windows.filter(w => w.filtered === true).map(w => w.displayName).sort();
    return { shown, hidden, button: document.querySelector('#canvas-filter-menu .toolbar-dropdown-button').textContent };
})()`);
const clickMenuItem = (c, prefix) => c.evaluate(`(() => {
    const item = [...document.querySelectorAll('#canvas-filter-menu .toolbar-dropdown-item')].find(b => b.textContent.startsWith(${JSON.stringify(prefix)}));
    if (!item) return false;
    item.click();
    return true;
})()`);

(async () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'callcanvas-filter-'));
    const root = path.join(work, 'filter');
    let browser = null;
    let page = null;
    try {
        const srcDir = path.join(root, 'src/main/java', PKG);
        for (const [rel, text] of Object.entries(SOURCES)) {
            fs.mkdirSync(path.dirname(path.join(srcDir, rel)), { recursive: true });
            fs.writeFileSync(path.join(srcDir, rel), text);
        }
        fs.writeFileSync(path.join(root, 'pom.xml'), '<project><modelVersion>4.0.0</modelVersion><groupId>x</groupId><artifactId>filter</artifactId><version>1</version></project>\n');
        execFileSync('javac', ['-d', path.join(root, 'target', 'classes'), ...Object.keys(SOURCES).map(rel => path.join(srcDir, rel))]);
        cli(['open', '--root', root, '--file', path.join(srcDir, 'Svc.java'), '--line', '7', '--idle-timeout', '0']);
        let url = null;
        for (let i = 0; i < 60 && !url; i++) {
            const m = cli(['status', '--root', root]).match(/newest\s+(\S+)/);
            url = m && m[1];
            if (!url) { await sleep(500); }
        }
        check('host is serving the canvas', !!url);

        browser = await launchChromium(path.join(work, 'chromium'));
        page = await connect(browser.wsUrl);
        await page.send('Page.navigate', { url });
        await page.waitFor(`typeof currentData !== 'undefined' && currentData && currentData.windows.length >= 14`, 60000);
        await sleep(1500);

        const all = await state(page);
        check('no depth limit: the chain a1 → … → a8 is on the canvas (deeper than the old default 5)',
            [1, 2, 3, 4, 5, 6, 7, 8].every(i => all.shown.includes(`Svc # a${i}`)), all.shown);
        check('initially nothing is hidden and the button says so', all.hidden.length === 0 && all.button === 'フィルタ', all);

        // getter / setter
        check('menu has the getter/setter toggle', await clickMenuItem(page, '☐ getter/setter を隠す'));
        await sleep(1200);
        const acc = await state(page);
        check('getter/setter hidden', JSON.stringify(acc.hidden) === JSON.stringify(['UserDto # getName', 'UserDto # setName']), acc.hidden);
        check('hidden count on the toolbar', acc.button === 'フィルタ（非表示 2）', acc.button);

        // title bar → このクラスを隠す (OrderDto): toEntity and Helper#only (only reached through it) hide, Repo#save stays
        const pos = await page.evaluate(`(() => {
            const w = currentData.windows.find(x => x.displayName === 'OrderDto # toEntity');
            const el = document.getElementById(w.id);
            el.scrollIntoView({ block: 'center', inline: 'center' });
            const r = el.querySelector('.title-bar').getBoundingClientRect();
            return { x: r.left + 30, y: r.top + r.height / 2 };
        })()`);
        await sleep(300);
        for (const type of ['mousePressed', 'mouseReleased']) {
            await page.send('Input.dispatchMouseEvent', { type, x: pos.x, y: pos.y, button: 'right', clickCount: 1 });
        }
        await sleep(300);
        const label = await page.evaluate(`(() => {
            const item = [...document.querySelectorAll('#title-context-menu .jump-popup-item')].find(i => i.textContent.startsWith('このクラスを隠す'));
            if (!item) return null;
            const text = item.textContent;
            item.click();
            return text;
        })()`);
        check('title bar menu: このクラスを隠す (FQN)', label === 'このクラスを隠す（com.example.filter.dto.OrderDto）', label);
        await sleep(1200);
        const cls = await state(page);
        check('class hidden with the callee only it leads to; a shared callee stays',
            JSON.stringify(cls.hidden) === JSON.stringify(['Helper # only', 'OrderDto # toEntity', 'UserDto # getName', 'UserDto # setName'])
            && cls.shown.includes('Repo # save'), cls);
        check('hidden count includes the callees', cls.button === 'フィルタ（非表示 4）', cls.button);
        check('arrows to hidden windows are not drawn', await page.evaluate(`(() => {
            const hidden = new Set(currentData.windows.filter(w => w.filtered).map(w => w.id));
            return [...document.querySelectorAll('.arrow')].every(a => !hidden.has(a.getAttribute('data-from')) && !hidden.has(a.getAttribute('data-to')));
        })()`));

        // → never lands on a hidden window
        await clickRow(page, RUN, 7);
        const seen = [];
        for (let i = 0; i < 40; i++) {
            await press(page, 'ArrowRight');
            await sleep(300);
            seen.push(await page.evaluate(`(() => { const r = document.activeElement;
                if (!r || !r.classList.contains('code-line-row')) return null;
                return currentData.windows.find(x => x.id === r.getAttribute('data-window-id')).displayName; })()`));
        }
        check('→ skips the hidden windows', !seen.some(n => cls.hidden.includes(n)), seen);
        check('→ still walks the shown ones (Repo # save, Svc # a8)', seen.includes('Repo # save') && seen.includes('Svc # a8'), seen);

        // the filter is saved in the canvas JSON: a reload keeps it
        await page.send('Page.reload');
        await page.waitFor(`typeof currentData !== 'undefined' && currentData && currentData.windows.length >= 14 && document.querySelector('#canvas-filter-menu')`, 60000);
        await sleep(1500);
        const reloaded = await state(page);
        check('reload keeps the filter', JSON.stringify(reloaded.hidden) === JSON.stringify(cls.hidden) && reloaded.button === 'フィルタ（非表示 4）', reloaded);
        check('menu lists the class filter with its count', await page.evaluate(`[...document.querySelectorAll('#canvas-filter-menu .toolbar-dropdown-item')].some(b => b.textContent === '✕ クラス com.example.filter.dto.OrderDto（1 件）')`));

        // すべて解除
        check('menu has すべて解除', await clickMenuItem(page, 'すべて解除'));
        await sleep(1200);
        const cleared = await state(page);
        check('すべて解除 shows every window again', cleared.hidden.length === 0 && cleared.shown.length === all.shown.length && cleared.button === 'フィルタ', cleared);
    } catch (e) {
        check('no exception', false, e.stack || String(e));
    } finally {
        if (page) { page.close(); }
        if (browser) { browser.proc.kill('SIGKILL'); }
        try { cli(['stop', '--root', root]); } catch { /* not running */ }
        await sleep(300);
        fs.rmSync(work, { recursive: true, force: true });
    }
    console.log(`\nPASS ${pass}, FAIL ${fail}`);
    process.exitCode = fail ? 1 : 0;
})();
