#!/usr/bin/env node
// File mode (the toolbar switch 📁 ファイル) on a real change set canvas: sample-project/sample-changeset-demo (commit 93b7cd56,
// copied to a temp dir) → callcanvas changeset → headless chromium. The working tree is the later commit a078015, so
// NotificationService.java differs from the commit (the canvas shows its head content, "⚠ 今のファイルと違う（後のコミットで変更）"), docs/legacy-notes.txt
// is deleted (base content) and OrderService has a deleted method (a 'file' window with base content of that method only).
// Checks: the arrows are the written type references between the files of the canvas; the head / deleted files keep the canvas's
// content and label (not the working tree, not dropped as unreadable); the deleted method does not replace OrderService.java;
// the file windows show the diff of the canvas (the hunks of the method windows and of the window of the hunks outside methods,
// with the comments on the added / removed rows); the JSON is not written; switching back restores the blocks, the diff and the arrows.
//
// usage: node test/file-mode-changeset-e2e.js     (needs chromium, java and git; about 1 min)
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

const DEMO = path.join(__dirname, '..', '..', 'sample-project', 'sample-changeset-demo', 'repo');
const COMMIT = '93b7cd56';
const OS = 'src/main/java/com/example/demo/order/OrderService.java';
const NS = 'src/main/java/com/example/demo/notify/NotificationService.java';
const DELETED = 'docs/legacy-notes.txt';
// the written type references between the files of the canvas (grep of the simple names, imports excluded)
const EXPECTED_ARROWS = [
    'CarrierClient.java -> ShippingLabelPrinter.java',
    'CheckoutController.java -> InventoryService.java',
    'CheckoutController.java -> PaymentService.java',
    'DiscountApplier.java -> InvoiceRenderer.java',
    'InvoiceDraft.java -> TaxResolver.java',
    'InvoiceRenderer.java -> InvoiceMailer.java',
    'InvoiceService.java -> InvoiceDraft.java',
    'OrderService.java -> PriceCalculator.java',
    'PaymentServiceTest.java -> PaymentService.java',
    'ReportBuilder.java -> ReportFormatter.java',
    'ReportFormatter.java -> ReportExporter.java',
    'ReportService.java -> ReportBuilder.java',
    'ShippingService.java -> CarrierClient.java',
    'TaxResolver.java -> DiscountApplier.java',
];

const canvasState = c => c.evaluate(`(() => {
    const name = id => { const w = currentData.windows.find(x => x.id === id); return w ? w.displayName : id; };
    const arrows = [...document.querySelectorAll('.arrow')].map(a => name(a.getAttribute('data-from')) + ' -> ' + name(a.getAttribute('data-to')));
    return {
        windows: currentData.windows.map(w => w.filePath + '|' + w.displayName + '|' + (w.windowType || 'method')),
        types: [...new Set(currentData.windows.map(w => w.windowType || 'method'))],
        arrows: [...new Set(arrows)].sort(),
        groups: document.querySelectorAll('.group-frame').length,
        diffRows: document.querySelectorAll('.diff-added, .diff-removed').length,
        fileMode: document.body.classList.contains('file-mode'),
        indicator: (document.getElementById('file-mode-indicator') || {}).textContent || ''
    };
})()`);
const toasts = c => c.evaluate(`[...document.querySelectorAll('#toast-container .toast')].map(t => t.textContent)`);
const fileWindow = (c, filePath) => c.evaluate(`(() => {
    const w = currentData.windows.find(x => x.filePath === ${JSON.stringify(filePath)});
    if (!w) return null;
    const el = document.getElementById(w.id);
    return {
        code: w.code.filter(l => l.diffType !== 'removed').map(l => l.content).join('\\n'),  // the file's lines (removed rows are the diff's)
        comments: w.code.filter(l => l.comment).map(l => l.line + ':' + l.comment),
        labels: el ? [...el.querySelectorAll('.change-label, .change-badge')].map(b => b.textContent) : [],
        added: w.code.filter(l => l.diffType === 'added').map(l => l.line),
        removed: w.code.filter(l => l.diffType === 'removed').map(l => l.content.trim()),
        diffComments: w.code.filter(l => l.diffType && l.comment).map(l => l.diffType + ':' + l.line + ':' + l.comment),
        diffRowsShown: el ? el.querySelectorAll('.diff-added, .diff-removed').length : 0
    };
})()`);

(async () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'callcanvas-filemode-cs-'));
    const root = path.join(work, 'repo');
    let browser = null;
    let page = null;
    try {
        execFileSync('cp', ['-a', DEMO, root]);
        fs.rmSync(path.join(root, 'build', 'call-hierarchy-output'), { recursive: true, force: true });
        const git = args => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
        const headNs = git(['show', `${COMMIT}:${NS}`]).replace(/\n$/, '');
        check('precondition: the working tree differs from the commit for NotificationService.java and has no legacy-notes.txt',
            headNs !== fs.readFileSync(path.join(root, NS), 'utf8').replace(/\n$/, '') && !fs.existsSync(path.join(root, DELETED)));
        const addedLine = Number(git(['diff', '-U0', `${COMMIT}^`, COMMIT, '--', OS]).match(/^@@ -\S+ \+(\d+)/m)[1]);

        const out = cli(['changeset', COMMIT, '--root', root, '--file', path.join(root, OS), '--idle-timeout', '0', '--json']);
        check('change set canvas opened', JSON.parse(out).ok === true, out.trim().slice(0, 200));
        // only on the method window, where an added line's comment is diffComments["added:N"] (the file window of the
        // hunks outside methods shows the same line as a plain line)
        const csJson = JSON.parse(out).jsonPath || path.join(root, 'build', 'call-hierarchy-output', `callcanvas_changeset_${COMMIT}.json`);
        const methodWin = JSON.parse(fs.readFileSync(csJson, 'utf8')).windows.find(w => w.filePath === OS && (w.windowType || 'method') === 'method');
        const commented = JSON.parse(cli(['comment', '--root', root, '--file', path.join(root, OS), '--line', String(addedLine),
            '--window', methodWin.id, '--text', '追加行のコメント', '--json']));
        // and a comment on a removed line (legacyDiscount, removed outside methods) of the window of the hunks outside methods
        const outsideWin = JSON.parse(fs.readFileSync(csJson, 'utf8')).windows.find(w => w.filePath === OS && w.windowType === 'file'
            && !(w.change && w.change.source === 'base'));
        const removedLine = Number(git(['diff', '-U0', `${COMMIT}^`, COMMIT, '--', OS]).match(/^@@ -(\d+),\d+ \+\d+,0 @@/m)[1]) + 1;
        const commentedRemoved = JSON.parse(cli(['comment', '--root', root, '--file', path.join(root, OS), '--line', String(removedLine),
            '--diff', 'removed', '--window', outsideWin.id, '--text', '削除行のコメント', '--json']));
        check('a comment on a removed line of OrderService.java (diffComments removed:N)', (commentedRemoved.applied || []).length === 1, commentedRemoved);
        const saved = JSON.parse(fs.readFileSync(csJson, 'utf8')).windows;
        check('a comment on an added line of the OrderService method window (diffComments added:N only)',
            (commented.applied || []).length === 1 && commented.applied[0].diff === 'added'
            && saved.filter(w => JSON.stringify(w.lineComments || {}).includes('追加行のコメント')).length === 0, commented);
        let url = null;
        for (let i = 0; i < 60 && !url; i++) {
            const m = cli(['status', '--root', root]).match(/newest\s+(\S+)/);
            url = m && m[1];
            if (!url) { await sleep(500); }
        }
        browser = await launchChromium(path.join(work, 'chromium'));
        page = await connect(browser.wsUrl);
        await page.send('Page.navigate', { url });
        await page.waitFor(`typeof currentData !== 'undefined' && currentData && currentData.windows.length > 20 && document.getElementById('view-mode-file')`, 60000);
        await sleep(2000);
        const method = await canvasState(page);
        check('the change set canvas has blocks, diff rows and a deleted method window', method.groups > 0 && method.diffRows > 0
            && method.windows.some(w => w.startsWith(OS + '|') && w.includes('（削除）')), method);
        const jsonPath = await page.evaluate('window.CALLCANVAS_CONFIG.jsonFilePath');
        const savedBefore = fs.readFileSync(jsonPath, 'utf8');

        await page.evaluate(`document.getElementById('view-mode-file').click()`);
        await page.waitFor(`document.body.classList.contains('file-mode')`, 120000);
        await sleep(2000);
        const files = await canvasState(page);
        const paths = files.windows.map(w => w.split('|')[0]);
        // the diff (removed rows) grows the windows after the layout: they are laid out again, as ウィンドウ整列 does
        const overlaps = await page.evaluate(`(() => {
            const rs = currentData.windows.map(w => document.getElementById(w.id)).filter(e => e && e.offsetParent)
                .map(e => ({ id: e.id, x: e.offsetLeft, y: e.offsetTop, w: e.offsetWidth, h: e.offsetHeight }));
            const out = [];
            for (let i = 0; i < rs.length; i++) for (let j = i + 1; j < rs.length; j++) {
                const a = rs[i], b = rs[j];
                if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) out.push(a.id + ' / ' + b.id);
            }
            return out;
        })()`);
        check('the file windows do not overlap (laid out after the diff grew them)', overlaps.length === 0, overlaps);
        check('one whole-file window per file of the canvas', files.types.join() === 'file' && new Set(paths).size === paths.length
            && paths.length === new Set(method.windows.map(w => w.split('|')[0])).size, files.windows);
        check('arrows are the written type references between the files', JSON.stringify(files.arrows) === JSON.stringify(EXPECTED_ARROWS), files.arrows);
        const ns = await fileWindow(page, NS);
        check('a file the working tree differs from keeps the head content and its label', ns && ns.code === headNs
            && ns.labels.some(l => l === '⚠ 今のファイルと違う（後のコミットで変更）'), ns && ns.labels);
        check('its label\'s tooltip says why (the file changed since, so no dependency lines)', await page.evaluate(`(() => {
            const w = currentData.windows.find(x => x.filePath === ${JSON.stringify(NS)});
            const b = w && document.getElementById(w.id).querySelector('.change-label');
            const tip = b && b.dataset.quickTip || '';
            return tip.includes('ファイルはその後に変更されていて') && tip.includes('依存の線は引きません'); })()`));
        const hover = await page.evaluate(`(async () => {
            const w = currentData.windows.find(x => x.filePath === ${JSON.stringify(NS)});
            const b = document.getElementById(w.id).querySelector('.change-label');
            const tip = document.querySelector('.quick-tooltip');
            b.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
            await new Promise(r => setTimeout(r, 250));
            const early = tip.style.display;
            await new Promise(r => setTimeout(r, 450));
            const shown = tip.style.display === 'block' ? tip.textContent : '';
            b.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
            return { early, shown, hidden: tip.style.display, nativeTitle: b.hasAttribute('title') }; })()`);
        check('the label\'s tooltip shows 0.5 s after hovering (not the browser\'s slow title) and hides on leaving', hover.early !== 'block'
            && hover.shown.includes('依存の線は引きません') && hover.hidden === 'none' && !hover.nativeTitle, hover);
        const del = await fileWindow(page, DELETED);
        check('a deleted file keeps the base content and its label (not dropped as unreadable)', del && del.code.includes('legacyDiscount')
            && del.labels.some(l => l.includes('削除')), del);
        check('nothing is reported unreadable', !(await toasts(page)).some(t => t.includes('読めない')) && !files.indicator.includes('読めない'), files.indicator);
        const order = await fileWindow(page, OS);
        check('the deleted method does not replace OrderService.java (the whole working-tree file)',
            order && order.code === fs.readFileSync(path.join(root, OS), 'utf8').replace(/\n$/, ''), order && order.code.slice(0, 80));
        check('the file window shows the diff: the added lines of the method and the removed legacyDiscount outside methods',
            order && [addedLine, addedLine + 1, addedLine + 2].every(l => order.added.includes(l))
            && order.removed.includes('public int legacyDiscount(int total) {') && order.diffRowsShown > 0, order && { added: order.added, removed: order.removed });
        check('the comments on the added and the removed rows are on the file window\'s diff rows', order
            && order.diffComments.includes(`added:${addedLine}:追加行のコメント`) && order.diffComments.includes(`removed:${removedLine}:削除行のコメント`),
            order && order.diffComments);
        check('a file shown with the head content shows its diff too', ns && ns.added.length > 0, ns && ns.added);
        const carrier = await fileWindow(page, 'src/main/java/com/example/demo/shipping/CarrierClient.java');
        check('a file the commit does not change (a via window) has no diff', carrier && carrier.added.length === 0
            && carrier.removed.length === 0, carrier && { added: carrier.added, removed: carrier.removed });
        check('the indicator counts the files and the arrows', files.indicator.includes(`${paths.length} ファイル・依存 ${EXPECTED_ARROWS.length} 本`), files.indicator);
        check('the canvas JSON is not written in the file mode', fs.readFileSync(jsonPath, 'utf8') === savedBefore);

        await page.evaluate(`document.getElementById('view-mode-method').click()`);
        await page.waitFor(`!document.body.classList.contains('file-mode')`, 10000);
        await sleep(2000);
        const back = await canvasState(page);
        check('switching back restores the change set canvas (windows, blocks, diff, arrows)',
            JSON.stringify(back.windows) === JSON.stringify(method.windows) && back.groups === method.groups
            && back.diffRows === method.diffRows && JSON.stringify(back.arrows) === JSON.stringify(method.arrows), back);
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
