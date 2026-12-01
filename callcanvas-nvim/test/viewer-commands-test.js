#!/usr/bin/env node
'use strict';
/**
 * Every command the viewer can send to the host, driven the way the browser drives
 * it (POST /api/message + SSE + /api/ui-reply), with assertions.
 *
 * run-test.js covers the plumbing and the fast paths; this suite covers the
 * analysis and editor-facing features that actually shell out to the analyzer, git
 * and the file system, so it is slower (a few minutes) and lives on its own.
 *
 *   node test/viewer-commands-test.js
 *
 * Requires java and the compiled extensions.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execSync, execFileSync } = require('child_process');

const { CallCanvasHost, detectProjectRoot } = require('../src/host');
const { createChangeSetFixture } = require('./changeset-fixture');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const JAVA_FILE = path.join(REPO_ROOT, 'sample-app/src/main/java/com/example/demo/service/TodoService.java');
const JS_FILE = path.join(REPO_ROOT, 'vscode-javascript-call-hierarchy/test-fixtures/vanilla-js/app.js');
const TS_FILE = path.join(REPO_ROOT, 'vscode-typescript-call-hierarchy/test-fixtures/golden/ts-nested-function/nested.ts');
const JACOCO = path.join(REPO_ROOT, 'sample-project/sample-maven-multi-module/module-app/target/site/jacoco/jacoco.xml');

let passed = 0;
let failed = 0;
const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function check(name, condition, detail) {
    if (condition) {
        passed++;
        console.log(`  PASS ${name}`);
    } else {
        failed++;
        console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
    }
}

function section(title) {
    console.log(`\n=== ${title}`);
}

function post(base, token, pathname, body) {
    return new Promise((resolve, reject) => {
        const payload = JSON.stringify(body);
        const req = http.request(`${base}${pathname}?t=${token}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
        }, (res) => {
            let data = '';
            res.on('data', c => { data += c; });
            res.on('end', () => resolve(data ? JSON.parse(data) : null));
        });
        req.on('error', reject);
        req.end(payload);
    });
}

function get(base, pathname) {
    return new Promise((resolve, reject) => {
        http.get(`${base}${pathname}`, (res) => {
            let data = '';
            res.on('data', c => { data += c; });
            res.on('end', () => resolve(data));
        }).on('error', reject);
    });
}

/** Collects SSE events, like the browser bridge does. */
class EventStream {
    constructor(base, token, canvasId) {
        this.events = [];
        this.request = http.get(`${base}/api/events?t=${token}&c=${canvasId}&follow=1`, (res) => {
            res.setEncoding('utf8');
            let buffer = '';
            res.on('data', (chunk) => {
                buffer += chunk;
                let index;
                while ((index = buffer.indexOf('\n\n')) >= 0) {
                    const frame = buffer.slice(0, index);
                    buffer = buffer.slice(index + 2);
                    const line = frame.split('\n').find(l => l.startsWith('data: '));
                    if (!line) {
                        continue;
                    }
                    const payload = JSON.parse(line.slice(6));
                    for (const item of payload.kind === 'batch' ? (payload.events || []) : [payload]) {
                        this.events.push(item);
                    }
                }
            });
        });
    }

    get mark() {
        return this.events.length;
    }

    since(mark) {
        return this.events.slice(mark);
    }

    /** Wait for an event matching `match` among those after `mark`. */
    async expect(mark, match, timeoutMs = 90000) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const found = this.since(mark).find(match);
            if (found) {
                return found;
            }
            await wait(200);
        }
        return null;
    }

    posts(mark) {
        return this.since(mark).filter(e => e.kind === 'post').map(e => e.message.command);
    }

    close() {
        this.request.destroy();
    }
}

async function answerUi(base, token, stream, mark, value, timeoutMs = 20000) {
    const ui = await stream.expect(mark, e => e.kind === 'ui', timeoutMs);
    if (!ui) {
        return null;
    }
    await post(base, token, '/api/ui-reply', { id: ui.id, value });
    return ui;
}

/** Start a host for one project and open a canvas at `line`. */
async function openCanvas(file, line) {
    const projectRoot = detectProjectRoot(file);
    const host = new CallCanvasHost({
        projectRoot, nvimAddress: null, bindHost: '127.0.0.1', port: 0,
        idleTimeoutMs: 0, settings: {}, verbose: !!process.env.CALLCANVAS_TEST_VERBOSE
    });
    await host.start();
    const base = `http://127.0.0.1:${host.server.port}`;
    const token = host.server.token;
    const opened = await host.open({ file, line });
    if (!opened.ok) {
        throw new Error(`open(${path.basename(file)}) failed: ${opened.error}`);
    }
    const page = await get(base, `/?t=${token}`);
    const data = JSON.parse(page.match(/initialData: (\{[\s\S]*?\}),\n\s*jsonFilePath/)[1]);
    const jsonPath = page.match(/jsonFilePath: "([^"]*)"/)[1];
    const stream = new EventStream(base, token, opened.canvasId);
    await wait(400);
    return { host, base, token, opened, data, jsonPath, stream };
}

const codeText = (w) => (Array.isArray(w.code) ? w.code.map(l => l.content).join('\n') : String(w.code || ''));
const codeStart = (w) => ((Array.isArray(w.code) && w.code[0] && w.code[0].line) || w.startLine || 1);
const windowData = (w) => ({
    id: w.id, displayName: w.displayName, filePath: w.filePath,
    code: codeText(w), startLine: codeStart(w)
});

async function testJavaCommands() {
    section('Java canvas: every viewer command');
    const ctx = await openCanvas(JAVA_FILE, 34);
    const { host, base, token, data, jsonPath, stream } = ctx;
    const root = data.windows[0];

    try {
        let mark = stream.mark;
        await post(base, token, '/api/message', { message: { command: 'openJsonFile' } });
        const shown = await stream.expect(mark, e => e.kind === 'show-file', 10000);
        check('openJsonFile shows the canvas JSON in the browser',
            !!shown && shown.path.endsWith('.json'), shown && shown.path);

        mark = stream.mark;
        await post(base, token, '/api/message', {
            message: { command: 'analyzeIncomingCalls', windowData: windowData(root) }
        });
        const incoming = await stream.expect(mark, e => e.kind === 'post' && e.message.command === 'mergeCallCanvasData');
        check('analyzeIncomingCalls merges callers',
            !!incoming && incoming.message.data.windows.length > 0,
            incoming ? String(incoming.message.data.windows.length) : 'no merge');

        mark = stream.mark;
        await post(base, token, '/api/message', {
            message: { command: 'analyzeToRoot', windowData: windowData(root) }
        });
        const toRoot = await stream.expect(mark, e => e.kind === 'post' && e.message.command === 'mergeCallCanvasData');
        check('analyzeToRoot merges the caller chain',
            !!toRoot && toRoot.message.data.windows.length > 0,
            toRoot ? String(toRoot.message.data.windows.length) : 'no merge');

        mark = stream.mark;
        const backup = `${jsonPath}.bak`;
        try {
            fs.unlinkSync(backup);
        } catch { /* absent */ }
        await post(base, token, '/api/message', { message: { command: 'reanalyzeRoot' } });
        const reloaded = await stream.expect(mark, e => e.kind === 'post' && e.message.command === 'reloadData');
        check('reanalyzeRoot reloads the canvas',
            !!reloaded && reloaded.message.data.windows.length > 0,
            reloaded ? String(reloaded.message.data.windows.length) : 'no reload');
        check('reanalyzeRoot leaves a .bak behind', fs.existsSync(backup), backup);

        mark = stream.mark;
        await post(base, token, '/api/message', { message: { command: 'getWorkbenchChanges' } });
        const workbench = await stream.expect(mark, e => e.kind === 'post' && e.message.command === 'commitDiffDetails', 20000);
        check('getWorkbenchChanges answers with a diff payload',
            !!workbench && Array.isArray(workbench.message.diffs),
            workbench ? `${workbench.message.diffs.length} file(s)` : 'no diffs');

        mark = stream.mark;
        const head = execSync(`git -C ${REPO_ROOT} rev-parse --short HEAD`).toString().trim();
        await post(base, token, '/api/message', { message: { command: 'showCommitInputDialog' } });
        const asked = await answerUi(base, token, stream, mark, head);
        check('showCommitInputDialog asks the browser for a hash', !!asked && asked.type === 'input');
        const commitDiff = await stream.expect(mark, e => e.kind === 'post' && e.message.command === 'commitDiffDetails', 30000);
        check('a commit hash produces its diff',
            !!commitDiff && commitDiff.message.diffs.length > 0,
            commitDiff ? `${commitDiff.message.diffs.length} file(s)` : 'no diffs');

        if (fs.existsSync(JACOCO)) {
            mark = stream.mark;
            await post(base, token, '/api/message', { message: { command: 'loadCoverageReport' } });
            await answerUi(base, token, stream, mark, JACOCO);
            const coverage = await stream.expect(mark, e => e.kind === 'post' && e.message.command === 'applyCoverage', 30000);
            check('loadCoverageReport parses a real JaCoCo report',
                !!coverage && Object.keys(coverage.message.coverage).length > 0,
                coverage ? `${Object.keys(coverage.message.coverage).length} file(s)` : 'no coverage');
        } else {
            check('a JaCoCo fixture is available', false, JACOCO);
        }

        mark = stream.mark;
        await post(base, token, '/api/message', { message: { command: 'loadCoverageReport' } });
        await answerUi(base, token, stream, mark, path.join(os.tmpdir(), 'callcanvas-missing-coverage.xml'));
        const covError = await stream.expect(mark, e => e.kind === 'toast' && e.level === 'error', 20000);
        check('a missing coverage file is reported, not swallowed',
            !!covError && /カバレッジ/.test(covError.text), covError && covError.text);

        mark = stream.mark;
        await post(base, token, '/api/message', { message: { command: 'clearCoverage' } });
        check('clearCoverage reaches the canvas',
            !!(await stream.expect(mark, e => e.kind === 'post' && e.message.command === 'clearCoverage', 10000)));

        mark = stream.mark;
        const exportPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-export-')), 'canvas.html');
        await post(base, token, '/api/message', {
            message: { command: 'exportHtml', data: JSON.parse(fs.readFileSync(jsonPath, 'utf8')) }
        });
        await answerUi(base, token, stream, mark, exportPath);
        await stream.expect(mark, e => e.kind === 'toast', 20000);
        const exported = fs.existsSync(exportPath) ? fs.readFileSync(exportPath, 'utf8') : '';
        check('exportHtml writes a file', exported.length > 0, exportPath);
        check('the export is self-contained (inlined viewer, export mode)',
            /IS_EXPORT_MODE: true/.test(exported) && !/\/asset\?t=/.test(exported),
            `${Math.round(exported.length / 1024)} KB`);
        check('the export carries the canvas data', /initialData:/.test(exported));
        fs.rmSync(path.dirname(exportPath), { recursive: true, force: true });

        // 表示 → 📁 ファイル単位で表示: the whole files of the windows and the type references between them
        mark = stream.mark;
        const filePaths = [...new Set(data.windows.map(w => w.filePath))];
        const missingPath = 'src/main/java/com/example/demo/NoSuchFile.java';
        await post(base, token, '/api/message', {
            message: { command: 'requestFileDeps', requestId: 7, filePaths: [...filePaths, missingPath] }
        });
        const fileDeps = await stream.expect(mark, e => e.kind === 'post' && e.message.command === 'fileDepsResult', 60000);
        const fd = fileDeps && fileDeps.message;
        const javaWindows = (fd && fd.java && fd.java.windows) || [];
        check('requestFileDeps answers its request without an error',
            !!fd && fd.requestId === 7 && !fd.error, fd ? (fd.error || `requestId ${fd.requestId}`) : 'no reply');
        check('one whole-file window per file, with the canvas\' filePath, in order',
            javaWindows.length === filePaths.length
            && javaWindows.every((w, i) => w.filePath === filePaths[i] && w.windowType === 'file' && w.startLine === 1)
            && javaWindows.every((w, i) => w.code === fs.readFileSync(path.join(host.projectRoot, filePaths[i]), 'utf8').replace(/\n$/, '')),
            javaWindows.map(w => w.filePath).join(', '));
        const ids = new Set(javaWindows.map(w => w.id));
        const deps = (fd && fd.java && fd.java.fileDeps) || [];
        check('the files\' type references become dependencies between them',
            deps.length > 0 && deps.every(d => ids.has(d.from) && ids.has(d.to) && d.from !== d.to && d.lines.length > 0),
            JSON.stringify(deps));
        check('a file that cannot be read is reported, not dropped',
            !!fd && JSON.stringify(fd.missing) === JSON.stringify([missingPath]), fd && JSON.stringify(fd.missing));
    } finally {
        stream.close();
        await host.server.close();
        host.clearSession();
    }
}

async function testNextLevel(label, file, line) {
    section(`${label}: analyzeNextLevel from the browser`);
    const ctx = await openCanvas(file, line);
    const { host, base, token, data, stream } = ctx;
    try {
        const target = data.windows.find(w => w.id !== data.windows[0].id) || data.windows[0];
        const mark = stream.mark;
        await post(base, token, '/api/message', {
            message: { command: 'analyzeNextLevel', windowData: windowData(target) }
        });
        const merged = await stream.expect(mark, e => e.kind === 'post' && e.message.command === 'mergeCallCanvasData', 60000);
        check(`${label} analyzeNextLevel merges more windows`,
            !!merged && merged.message.data.windows.length > 0,
            merged ? `${merged.message.data.windows.length} window(s) for ${target.displayName}` : 'no merge');
    } finally {
        stream.close();
        await host.server.close();
        host.clearSession();
    }
}

/**
 * `callcanvas.openChangeSet` (what `callcanvas changeset` / :CallCanvasChangeSet run)
 * with a canvas already open in the browser: without an argument the browser is asked
 * the same two things as the diff display (commit / workbench) plus a range, then the
 * hash in the same input box; with a hash nothing is asked. A range is picked: the base,
 * the head, then `...` / `..` only when they have diverged.
 * The anchor is the repository directory, as from Neovim with no buffer.
 */
async function testChangeSet() {
    section('change set: callcanvas.openChangeSet');
    let fixture;
    try {
        fixture = createChangeSetFixture();
    } catch (error) {
        check('a change set fixture can be built', false, error.message);
        return;
    }
    const savedEnv = {};
    for (const [key, value] of Object.entries(fixture.env)) {
        savedEnv[key] = process.env[key];
        process.env[key] = value;
    }
    const file = path.join(fixture.repo, 'src/main/java/com/example/changeset/order/OrderService.java');
    const probeLine = fs.readFileSync(file, 'utf8').split('\n').findIndex(l => l.includes('changeSetProbe')) + 1;
    let ctx;
    try {
        ctx = await openCanvas(file, probeLine);
        const { host, base, token, stream } = ctx;
        const run = (args) => host.open({ file: fixture.repo, command: 'callcanvas.openChangeSet', args });
        const canvasOf = (result) => {
            const entry = result.canvasId ? host.server.canvases.get(result.canvasId) : null;
            const jsonPath = entry && entry.jsonPath;
            return jsonPath && fs.existsSync(jsonPath) ? JSON.parse(fs.readFileSync(jsonPath, 'utf8')) : {};
        };

        let mark = stream.mark;
        const picking = run([]);
        const ui = await stream.expect(mark, e => e.kind === 'ui' && e.type === 'pick', 20000);
        const items = ui ? ui.payload.items : [];
        const index = items.findIndex(item => /コミット/.test(item.label));
        check('without an argument the browser is asked: commit, workbench or range',
            !!ui && items.length === 3 && index >= 0 && items.some(item => /ワークベンチ/.test(item.label))
            && items.some(item => /範囲/.test(item.label)),
            ui ? items.map(i => i.label).join(',') : 'no pick');
        let input = null;
        if (ui) {
            mark = stream.mark;
            await post(base, token, '/api/ui-reply', { id: ui.id, value: Math.max(index, 0) });
            input = await stream.expect(mark, e => e.kind === 'ui' && e.type === 'input', 20000);
            check('... then the commit hash input of the diff display',
                !!input && input.payload.prompt === 'コミットハッシュを入力してください',
                input ? JSON.stringify(input.payload) : 'no input');
            if (input) {
                await post(base, token, '/api/ui-reply', { id: input.id, value: fixture.commit });
            }
        }
        const picked = await picking;
        check('picking a commit opens a change set canvas',
            picked.ok && !!picked.canvasId && String(picked.permalink).includes(`/c/${picked.canvasId}`),
            JSON.stringify(picked).slice(0, 200));
        const canvas = canvasOf(picked);
        check('the canvas holds the changed method',
            !!canvas.metadata && !!canvas.metadata.changeSet
            && (canvas.windows || []).some(w => /changeSetProbe/.test(w.displayName || '')),
            canvas.metadata ? JSON.stringify(canvas.metadata.changeSet).slice(0, 200) : 'no canvas JSON');

        mark = stream.mark;
        const direct = await run([fixture.commit]);
        check('with a hash nothing is asked', !stream.since(mark).some(e => e.kind === 'ui'));
        check('the same commit is the same canvas (/c/<id> stays valid)',
            direct.ok && direct.canvasId === picked.canvasId, `${direct.canvasId} vs ${picked.canvasId}`);

        const page = await get(base, `/c/${direct.canvasId}?t=${token}`);
        check('/c/<id> serves the change set canvas', page.includes('changeSetProbe'));

        // 🔀 範囲: the base and the head are picked (local branches + the recent commits; the head
        // leaves out the base's commit), then — only when they have diverged — `...` or `..`.
        // A `feature` branch forks from the first commit (a temporary index: the working tree stays).
        const git = (args, env) => execFileSync('git', args, { cwd: fixture.repo, encoding: 'utf8', env: { ...process.env, ...(env || {}) } }).trim();
        const branch = git(['branch', '--show-current']);
        const root = git(['rev-parse', '--short', 'HEAD^']);
        const tmpIndex = path.join(fixture.workDir, 'feature.index');
        git(['read-tree', 'HEAD^'], { GIT_INDEX_FILE: tmpIndex });
        const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: fixture.repo, input: 'feature notes\n', encoding: 'utf8' }).trim();
        git(['update-index', '--add', '--cacheinfo', `100644,${blob},docs/feature-notes.txt`], { GIT_INDEX_FILE: tmpIndex });
        const tree = git(['write-tree'], { GIT_INDEX_FILE: tmpIndex });
        git(['branch', 'feature', git(['commit-tree', '-p', 'HEAD^', '-m', 'feature notes', tree])]);
        // The browser shows the canvas opened last: its tab is the one asked.
        const pickRange = async (canvasId, answers) => {
            const tab = new EventStream(base, token, canvasId);
            await wait(400);
            const asked = [];
            let at = tab.mark;
            const running = run([]);
            try {
                for (const answer of ['範囲', ...answers]) {
                    const ui = await tab.expect(at, e => e.kind === 'ui' && e.type === 'pick', 20000);
                    if (!ui) break;
                    asked.push(ui.payload);
                    at = tab.mark;
                    const value = ui.payload.items.findIndex(item => item.label.includes(answer));
                    await post(base, token, '/api/ui-reply', { id: ui.id, value: value >= 0 ? value : undefined });
                }
                return { asked, result: await running };
            } finally {
                tab.close();
            }
        };
        const labels = (payload) => (payload ? payload.items.map(item => item.label) : []);

        const forked = await pickRange(direct.canvasId, [`🌿 ${branch}`, '🌿 feature', '分岐点から']);
        const [, baseAsk, headAsk, howAsk] = forked.asked;
        check('range: the base offers the local branches (current one marked), the recent commits and typing a rev',
            !!baseAsk && labels(baseAsk).includes('🌿 feature') && baseAsk.items.some(i => i.label === `🌿 ${branch}` && /今のブランチ/.test(i.description))
            && labels(baseAsk).some(l => l.startsWith(`${root}  base`)) && labels(baseAsk).slice(-1)[0] === '✏️ 入力する…',
            JSON.stringify(baseAsk ? baseAsk.items : forked).slice(0, 300));
        check('range: the head leaves out the base\'s commit',
            !!headAsk && labels(headAsk)[0] === '🌿 feature' && !labels(headAsk).includes(`🌿 ${branch}`) && !labels(headAsk).some(l => l.startsWith(fixture.commit)),
            labels(headAsk).join(','));
        check('range: diverged, so asked from the fork point (first) or directly',
            !!howAsk && /^分岐点から（.*\.\.\.feature。PR と同じ）$/.test(labels(howAsk)[0]) && /^直接比較（.*\.\.feature）$/.test(labels(howAsk)[1]),
            labels(howAsk).join(','));
        const forkedCs = canvasOf(forked.result).metadata?.changeSet || {};
        check('range: A...B opens a range canvas from merge-base',
            forked.result.ok && forkedCs.kind === 'range' && forkedCs.threeDot === true && forkedCs.base === git(['rev-parse', 'HEAD^'])
            && forkedCs.head === git(['rev-parse', 'feature']),
            JSON.stringify(forkedCs).slice(0, 300));

        const linear = await pickRange(forked.result.canvasId, [`${root}  base`, `🌿 ${branch}`, '分岐点から']);
        check('range: an ancestor as the base is not asked ... or ..',
            linear.asked.length === 3 && labels(linear.asked[2])[0] === `🌿 ${branch}`,
            linear.asked.map(a => a.placeHolder).join(' / '));
        const linearCs = canvasOf(linear.result).metadata?.changeSet || {};
        check('range: A..B opens the range canvas',
            linear.result.ok && linearCs.kind === 'range' && !linearCs.threeDot && linearCs.head === git(['rev-parse', 'HEAD']),
            JSON.stringify(linearCs).slice(0, 300));
    } finally {
        if (ctx) {
            ctx.stream.close();
            await ctx.host.server.close();
            ctx.host.clearSession();
        }
        for (const [key, value] of Object.entries(savedEnv)) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
        fs.rmSync(fixture.workDir, { recursive: true, force: true });
    }
}

async function main() {
    if (!fs.existsSync(JAVA_FILE)) {
        console.log(`SKIP: ${JAVA_FILE} not found`);
        return;
    }
    await testJavaCommands();
    if (fs.existsSync(JS_FILE)) {
        await testNextLevel('JavaScript', JS_FILE, 1);
    }
    if (fs.existsSync(TS_FILE)) {
        await testNextLevel('TypeScript', TS_FILE, 4);
    }
    await testChangeSet();
}

main().then(() => {
    console.log('\n----------------------------------------');
    console.log(`PASS: ${passed}  FAIL: ${failed}`);
    process.exit(failed === 0 ? 0 : 1);
}).catch((error) => {
    console.error('\nFATAL', error && error.stack ? error.stack : error);
    process.exit(1);
});
