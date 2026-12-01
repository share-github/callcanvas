#!/usr/bin/env node
// File mode in a real browser (the toolbar switch 📄 メソッド | 📁 ファイル): callcanvas host + headless chromium.
// A small Spring-like Java project (temp dir): Controller has the Service interface injected (field + constructor),
// ServiceImpl implements Service and calls Repo, and an unused import of Unused. Checks the file mode shows one
// whole-file window per file of the canvas, draws the written type references as arrows (Controller → Service,
// ServiceImpl → Service, ServiceImpl → Repo; none to Unused), carries a line comment of a method window, is read-only
// (an edit is refused, the canvas JSON is not written, → does not step) and switching back restores the method canvas.
//
// usage: node test/file-mode-e2e.js        (needs chromium and java; about 30 s)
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

const PKG = 'com/example/files';
const SOURCES = {
    'web/Controller.java': `package com.example.files.web;

import com.example.files.service.Service;
import com.example.files.service.Unused;

public class Controller {
    private final Service service;

    public Controller(Service service) {
        this.service = service;
    }

    public String run(String id) {
        return service.exec(id);
    }
}
`,
    'service/Service.java': `package com.example.files.service;

public interface Service {
    String exec(String id);
}
`,
    'service/ServiceImpl.java': `package com.example.files.service;

public class ServiceImpl implements Service {
    private final Repo repo = new Repo();

    @Override
    public String exec(String id) {
        return repo.find(id);
    }
}
`,
    'service/Repo.java': `package com.example.files.service;

public class Repo {
    public String find(String id) {
        return id;
    }
}
`,
    'service/Unused.java': `package com.example.files.service;

public class Unused {
}
`,
};

const ARROW_RIGHT = { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 };
const canvasState = c => c.evaluate(`(() => {
    const name = id => { const w = currentData.windows.find(x => x.id === id); return w ? w.displayName : id; };
    const arrows = [...document.querySelectorAll('.arrow')].map(a => name(a.getAttribute('data-from')) + ' -> ' + name(a.getAttribute('data-to'))).sort();
    return {
        names: currentData.windows.map(w => w.displayName).sort(),
        types: [...new Set(currentData.windows.map(w => w.windowType || 'method'))],
        arrows: [...new Set(arrows)],
        fileMode: document.body.classList.contains('file-mode'),
        indicator: (document.getElementById('file-mode-indicator') || {}).textContent || '',
        // the toolbar's method / file switch: which button is pressed, and that it is on the toolbar itself (one click)
        switchState: ['view-mode-method', 'view-mode-file'].map(id => document.getElementById(id))
            .map(b => b ? b.textContent + (b.classList.contains('active') ? ' [on]' : '') : '-').join(' | ')
            + (document.querySelector('.toolbar > #view-mode-switch') ? '' : ' (not on the toolbar)')
    };
})()`);
const toasts = c => c.evaluate(`[...document.querySelectorAll('#toast-container .toast')].map(t => t.textContent)`);

(async () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'callcanvas-filemode-'));
    const root = path.join(work, 'files');
    let browser = null;
    let page = null;
    try {
        const srcDir = path.join(root, 'src/main/java', PKG);
        for (const [rel, text] of Object.entries(SOURCES)) {
            fs.mkdirSync(path.dirname(path.join(srcDir, rel)), { recursive: true });
            fs.writeFileSync(path.join(srcDir, rel), text);
        }
        fs.writeFileSync(path.join(root, 'pom.xml'), '<project><modelVersion>4.0.0</modelVersion><groupId>x</groupId><artifactId>files</artifactId><version>1</version></project>\n');
        execFileSync('javac', ['-d', path.join(root, 'target', 'classes'), ...Object.keys(SOURCES).map(rel => path.join(srcDir, rel))]);
        cli(['open', '--root', root, '--file', path.join(srcDir, 'web/Controller.java'), '--line', '14', '--idle-timeout', '0']);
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
        await page.waitFor(`typeof currentData !== 'undefined' && currentData && currentData.windows.length >= 3 && document.getElementById('view-mode-file')`, 60000);
        await sleep(1500);
        const method = await canvasState(page);
        check('method canvas: Controller#run → Service / ServiceImpl#exec → Repo#find', method.names.length >= 3 && method.types.join() === 'method', method);
        check('the toolbar has the method / file switch with the method pressed', method.switchState === '📄 メソッド [on] | 📁 ファイル', method.switchState);
        check('the 表示 menu no longer has the file mode item', !(await page.evaluate(`[...document.querySelectorAll('.toolbar-dropdown-item')].some(i => i.textContent.includes('ファイル単位'))`)));

        // a line comment on a method window (saved to the canvas JSON while in the method mode)
        await page.evaluate(`(() => { const w = currentData.windows.find(x => x.displayName.includes('Controller') && x.displayName.includes('run'));
            setLineComment(w.id, 15, '入口のコメント'); return true; })()`);
        await sleep(800);
        const jsonPath = await page.evaluate('window.CALLCANVAS_CONFIG.jsonFilePath');
        const savedBefore = fs.readFileSync(jsonPath, 'utf8');
        check('the comment is saved in the method mode', savedBefore.includes('入口のコメント'));

        await page.evaluate(`document.getElementById('view-mode-file').click()`);
        await page.waitFor(`document.body.classList.contains('file-mode')`, 60000);
        await sleep(1500);
        const files = await canvasState(page);
        check('one window per file, whole files', JSON.stringify(files.types) === JSON.stringify(['file'])
            && JSON.stringify(files.names) === JSON.stringify(['Controller.java', 'Repo.java', 'Service.java', 'ServiceImpl.java']), files);
        check('arrows are the written type references (implements, injection, field type); none to the unused import',
            JSON.stringify(files.arrows) === JSON.stringify(['Controller.java -> Service.java', 'ServiceImpl.java -> Repo.java', 'ServiceImpl.java -> Service.java']), files.arrows);
        check('the toolbar says file mode, the count and not saved', /📁 ファイル単位（4 ファイル・依存 3 本）保存しません/.test(files.indicator), files.indicator);
        check('the switch shows the file pressed', files.switchState === '📄 メソッド | 📁 ファイル [on]', files.switchState);
        await page.evaluate(`document.getElementById('view-mode-file').click()`);
        await sleep(500);
        check('clicking the pressed 📁 ファイル again keeps the file mode', await page.evaluate(`document.body.classList.contains('file-mode')`));
        const carried = await page.evaluate(`(() => { const w = currentData.windows.find(x => x.displayName === 'Controller.java');
            const l = w.code.find(x => x.line === 15); return { comment: l && l.comment, total: w.code.length }; })()`);
        check('the method window\'s comment is on the file window (same line)', carried.comment === '入口のコメント', carried);
        check('the file window holds the whole file', carried.total === SOURCES['web/Controller.java'].replace(/\n$/, '').split('\n').length, carried);

        // read-only: an edit is refused, the layout reset does not save, → does not step
        await page.evaluate(`(() => { toggleLineHighlight(currentData.windows[0].id, 3); resetLayout(); return true; })()`);
        await sleep(800);
        check('an edit is refused with the reason', (await toasts(page)).some(t => t.includes('ファイル単位の表示中は「行ハイライト」を使えません')), await toasts(page));
        await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...ARROW_RIGHT });
        await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...ARROW_RIGHT });
        await sleep(500);
        check('→ does not step in the file mode', (await toasts(page)).some(t => t.includes('ステップ実行')), await toasts(page));
        check('the canvas JSON is not written in the file mode', fs.readFileSync(jsonPath, 'utf8') === savedBefore);
        check('disabled items look disabled with the reason', await page.evaluate(`(() => {
            const el = document.getElementById('analyze-next-level-button');
            return getComputedStyle(el).opacity < 1 && el.title.includes('ファイル単位の表示中は使えません');
        })()`));

        await page.evaluate(`document.getElementById('view-mode-method').click()`);
        await page.waitFor(`!document.body.classList.contains('file-mode')`, 10000);
        await sleep(1200);
        const back = await canvasState(page);
        check('switching back restores the method canvas', JSON.stringify(back.names) === JSON.stringify(method.names)
            && back.types.join() === 'method' && JSON.stringify(back.arrows) === JSON.stringify(method.arrows), back);
        check('the method window keeps its comment', await page.evaluate(`currentData.windows.some(w => w.code.some(l => l.comment === '入口のコメント'))`));
        check('the switch shows the method pressed again', back.switchState === '📄 メソッド [on] | 📁 ファイル', back.switchState);
        check('the indicator is gone', back.indicator === '' || !(await page.evaluate(`(() => { const b = document.getElementById('file-mode-indicator'); return b && b.style.display !== 'none'; })()`)));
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
