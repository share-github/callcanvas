#!/usr/bin/env node
'use strict';
/**
 * Integration test for the Neovim host: starts a real host in-process, drives it
 * the way the browser does (POST /api/message + SSE) and checks what comes back.
 *
 *   node test/run-test.js [--keep]
 *
 * Requires java + the compiled extensions (`npm run compile` in each extension).
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const os = require('os');
const { execFile, execFileSync } = require('child_process');

const { CallCanvasHost, detectProjectRoot, persistentToken, canvasIdFor } = require('../src/host');
const { globToRegExp, createVscodeShim } = require('../src/vscodeShim');
const { ConfigStore, stripJsonComments } = require('../src/config');
const vm = require('vm');
const { createChangeSetFixture } = require('./changeset-fixture');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const TARGET_FILE = process.env.CALLCANVAS_TEST_FILE
    || path.join(REPO_ROOT, 'sample-app/src/main/java/com/example/demo/service/TodoService.java');
const TARGET_LINE = Number(process.env.CALLCANVAS_TEST_LINE || 34);
// A second method in the same file — used to prove two canvases coexist.
const SECOND_LINE = Number(process.env.CALLCANVAS_TEST_LINE_2 || 90);

let passed = 0;
let failed = 0;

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

/** Minimal SSE client: collects events and lets a test wait for one. */
class EventStream {
    constructor(base, token, canvasId = '', follow = false) {
        this.events = [];
        this.waiters = [];
        this.canvasId = canvasId;
        const query = `t=${token}&c=${encodeURIComponent(canvasId)}&follow=${follow ? '1' : '0'}`;
        this.request = http.get(`${base}/api/events?${query}`, (res) => {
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
                    const incoming = payload.kind === 'batch' ? (payload.events || []) : [payload];
                    for (const item of incoming) {
                        this.events.push(item);
                    }
                    for (const item of incoming) {
                        this.waiters = this.waiters.filter(w => {
                            if (w.match(item)) {
                                w.resolve(item);
                                return false;
                            }
                            return true;
                        });
                    }
                }
            });
        });
    }

    wait(match, timeoutMs = 180000) {
        const existing = this.events.find(match);
        if (existing) {
            return Promise.resolve(existing);
        }
        return new Promise((resolve, reject) => {
            const timer = setTimeout(
                () => reject(new Error('timed out waiting for an SSE event')),
                timeoutMs
            );
            this.waiters.push({
                match,
                resolve: (value) => {
                    clearTimeout(timer);
                    resolve(value);
                }
            });
        });
    }

    close() {
        this.request.destroy();
    }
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
            res.on('end', () => resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null }));
        });
        req.on('error', reject);
        req.end(payload);
    });
}

function get(base, pathname, headers) {
    return new Promise((resolve, reject) => {
        http.get(`${base}${pathname}`, { headers: headers || {} }, (res) => {
            let data = '';
            res.on('data', c => { data += c; });
            res.on('end', () => resolve({
                status: res.statusCode,
                body: data,
                headers: res.headers
            }));
        }).on('error', reject);
    });
}

const CLI = path.join(__dirname, '..', 'src', 'cli.js');

/** @returns {Promise<{stdout: string, stderr: string, code: number}>} */
function runCli(args, options = {}) {
    return new Promise((resolve) => {
        execFile(process.execPath, [CLI, ...args], {
            timeout: options.timeout || 60000,
            cwd: options.cwd,
            env: options.env ? Object.assign({}, process.env, options.env) : undefined
        }, (error, stdout, stderr) => {
            resolve({ stdout: String(stdout || ''), stderr: String(stderr || ''), code: error && error.code ? error.code : 0 });
        });
    });
}

/**
 * Starting a second host for one project is refused on purpose, so make sure a
 * host left behind by an earlier test run is really gone before starting ours.
 */
async function stopExistingHost() {
    await runCli(['stop', '--file', TARGET_FILE]);
    for (let attempt = 0; attempt < 30; attempt++) {
        const status = await runCli(['status', '--file', TARGET_FILE, '--json']);
        if (status.stdout.includes('"running":false')) {
            return;
        }
        await new Promise(resolve => setTimeout(resolve, 500));
    }
    console.log('  WARN: a host is still running for this project');
}

function extractInitialData(html) {
    const match = html.match(/initialData: (\{[\s\S]*?\}),\n\s*jsonFilePath/);
    return match ? JSON.parse(match[1]) : null;
}

/**
 * `callcanvas build-index` with no host running: the CLI starts one itself. Pointed
 * at a project with no Java in it the command can only fail, which is what makes it
 * a cheap check that a failure really is reported as one (the extensions show an
 * error toast and return normally, so silence used to look like success).
 */
async function testBuildIndexCliFailure() {
    section('callcanvas build-index reports a failure');
    const jsOnly = path.join(REPO_ROOT, 'sample-project/sample-nextjs/package.json');
    if (!fs.existsSync(jsOnly)) {
        console.log('  SKIP: sample-nextjs not found');
        return;
    }
    const result = await runCli(['build-index', '--file', jsOnly]);
    check('the CLI exits non-zero', result.code === 1, `code=${result.code}`);
    check('the error is on stdout as JSON',
        /"ok":false/.test(result.stdout) && /"error":"[^"]+"/.test(result.stdout),
        result.stdout.trim().split('\n').pop());
}

/**
 * `callcanvas changeset <hash>` from a directory (Neovim's cwd, no buffer): the CLI
 * starts a long-lived host like `open` does, the viewer's `callcanvas.openChangeSet`
 * takes the hash as its argument (no prompt), and the canvas is reachable through
 * the usual multi-canvas routes (/c/<id>, /k/<key>/<id>, status). The canvas is named
 * after the commit, and the answer carries what Neovim shows (files / islands).
 * A range is written like git's (A..B, A...B from the merge-base, an empty side is HEAD).
 */
async function testChangeSetCli() {
    section('callcanvas changeset <hash> | workbench | A..B | A...B (CLI, directory anchor)');
    let fixture;
    try {
        fixture = createChangeSetFixture();
    } catch (error) {
        console.log(`  SKIP: ${error.message}`);
        return;
    }
    const opts = { cwd: fixture.repo, env: fixture.env, timeout: 600000 };
    try {
        const result = await runCli(['changeset', fixture.commit, '--json'], opts);
        check('changeset exits 0', result.code === 0, `code=${result.code} ${result.stderr.trim()}`);
        let body = {};
        try { body = JSON.parse(result.stdout.trim().split('\n').pop()); } catch { /* checked below */ }
        check('the answer names the new canvas', typeof body.canvasId === 'string' && body.canvasId.length > 0,
            result.stdout.trim().split('\n').pop());
        check('permalink is /c/<canvasId>', String(body.permalink).includes(`/c/${body.canvasId}?t=`), body.permalink);
        check('short URL points at this canvas (/k/<key>/<canvasId>)',
            new RegExp(`/k/[^/]+/${body.canvasId}$`).test(String(body.shortUrl)), body.shortUrl);
        check('project root is the repository (anchor = cwd)', body.projectRoot === fixture.repo, body.projectRoot);

        const outDir = path.join(fixture.repo, 'build/call-hierarchy-output');
        const saved = fs.existsSync(outDir)
            ? fs.readdirSync(outDir).filter(n => /^callcanvas_changeset_.*\.json$/.test(n))
            : [];
        check('the canvas JSON is written to build/call-hierarchy-output', saved.length === 1, saved.join(','));
        const canvas = saved.length ? JSON.parse(fs.readFileSync(path.join(outDir, saved[0]), 'utf8')) : {};
        const meta = (canvas.metadata && canvas.metadata.changeSet) || {};
        check('the canvas is a change set for the commit',
            meta.kind === 'commit' && String(meta.commit).startsWith(fixture.commit), JSON.stringify({ kind: meta.kind, commit: meta.commit }));
        check('the changed method is on the canvas',
            (canvas.windows || []).some(w => /changeSetProbe/.test(w.displayName || '')));

        const islands = (canvas.groups || []).filter(g => g.kind === 'island').length;
        check('the canvas is named "変更集合 <hash> <subject>" (not after its first window)',
            body.title === `変更集合 ${fixture.commit} ${fixture.subject}`, body.title);
        check('the answer carries what Neovim shows: commit, subject, files, islands',
            body.changeSet && body.changeSet.kind === 'commit' && body.changeSet.commit === fixture.commit
            && body.changeSet.subject === fixture.subject
            && body.changeSet.fileCount === (meta.files || []).length && body.changeSet.islandCount === islands
            && islands > 0,
            JSON.stringify(body.changeSet));

        if (body.permalink) {
            const page = await get(body.permalink.replace(/\/c\/.*/, ''), body.permalink.replace(/^https?:\/\/[^/]+/, ''));
            check('/c/<canvasId> serves the change set canvas', page.status === 200 && page.body.includes('changeSetProbe'),
                `status=${page.status}`);
        }
        const status = await runCli(['status', '--json'], opts);
        let listed = [];
        try { listed = JSON.parse(status.stdout).canvases || []; } catch { /* checked below */ }
        const entry = listed.find(c => String(c.url).includes(`/c/${body.canvasId}`));
        check('status lists the canvas under the change set name',
            !!entry && entry.title === `変更集合 ${fixture.commit} ${fixture.subject}`, status.stdout.trim());

        const clean = await runCli(['changeset', 'workbench'], opts);
        check('an empty workbench exits non-zero', clean.code === 1, `code=${clean.code}`);
        check('... and says so like the diff display (ワークベンチの変更: 0 ファイル)',
            /ワークベンチの変更: 0 ファイル/.test(clean.stderr), clean.stderr.trim());

        // A range, written like git's: A..B = git diff A B, A...B = from merge-base(A, B), an empty side is HEAD.
        const git = (...args) => execFileSync('git', args, { cwd: fixture.repo, encoding: 'utf8' }).trim();
        const full = (rev) => git('rev-parse', rev);
        const short = (rev) => git('rev-parse', '--short', rev);
        const openRange = async (spec) => {
            const r = await runCli(['changeset', spec, '--json'], opts);
            let answer = {};
            try { answer = JSON.parse(r.stdout.trim().split('\n').pop()); } catch { /* checked by the caller */ }
            return { r, answer };
        };
        const savedCanvas = (base, head) => {
            const file = path.join(outDir, `callcanvas_changeset_${base.slice(0, 8)}_${head.slice(0, 8)}.json`);
            return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
        };
        const twoDot = `${fixture.commit}~1..${fixture.commit}`;
        const [rangeBase, rangeHead] = [full(`${fixture.commit}~1`), full(fixture.commit)];
        const ranged = await openRange(twoDot);
        check('A..B opens a change set canvas', ranged.r.code === 0 && !!ranged.answer.canvasId,
            `code=${ranged.r.code} ${ranged.r.stderr.trim()}`);
        const rangeCanvas = savedCanvas(rangeBase, rangeHead);
        const rangeMeta = (rangeCanvas && rangeCanvas.metadata && rangeCanvas.metadata.changeSet) || {};
        check('... saved as callcanvas_changeset_<base 8>_<head 8>.json with kind "range", base = A, head = commit = B',
            rangeMeta.kind === 'range' && rangeMeta.base === rangeBase && rangeMeta.head === rangeHead
            && rangeMeta.commit === rangeHead && rangeMeta.threeDot === undefined,
            JSON.stringify({ kind: rangeMeta.kind, base: rangeMeta.base, head: rangeMeta.head, commit: rangeMeta.commit }));
        const gitFiles = git('diff', '--name-only', `${fixture.commit}~1`, fixture.commit).split('\n').filter(Boolean);
        check('... has the files of git diff --name-only A B',
            (rangeMeta.files || []).length === gitFiles.length && gitFiles.length > 0, `${(rangeMeta.files || []).length} vs ${gitFiles.length}`);
        check('... is named "変更集合 <base>..<head>" and the answer says it is a range',
            ranged.answer.title === `変更集合 ${short(rangeBase)}..${short(rangeHead)}`
            && ranged.answer.changeSet && ranged.answer.changeSet.kind === 'range'
            && ranged.answer.changeSet.fileCount === gitFiles.length,
            `${ranged.answer.title} ${JSON.stringify(ranged.answer.changeSet)}`);

        const openEnded = await openRange(`${fixture.commit}~1..`);
        const openMeta = ((savedCanvas(rangeBase, full('HEAD')) || {}).metadata || {}).changeSet || {};
        check('A.. is A..HEAD', openEnded.r.code === 0 && openMeta.kind === 'range' && openMeta.head === full('HEAD'),
            `code=${openEnded.r.code} ${openEnded.r.stderr.trim()}`);

        // A side commit next to the fixture's commit (same parent, made without touching the working tree).
        const side = git('commit-tree', '-p', `${fixture.commit}~1`, '-m', 'side', `${fixture.commit}^{tree}`);
        const mergeBase = git('merge-base', side, fixture.commit);
        const threeDot = await openRange(`${side}...${fixture.commit}`);
        const threeMeta = ((savedCanvas(mergeBase, rangeHead) || {}).metadata || {}).changeSet || {};
        check('A...B starts from merge-base(A, B) (git diff A...B)',
            threeDot.r.code === 0 && threeMeta.kind === 'range' && threeMeta.base === mergeBase && mergeBase !== side
            && threeMeta.head === rangeHead && threeMeta.threeDot === true,
            `code=${threeDot.r.code} ${threeDot.r.stderr.trim()} ${JSON.stringify({ base: threeMeta.base, mergeBase })}`);
        check('... is named "変更集合 <base>...<head>"',
            threeDot.answer.title === `変更集合 ${short(mergeBase)}...${short(rangeHead)}`, threeDot.answer.title);
        const sameTree = await runCli(['changeset', `${side}..${fixture.commit}`], opts);
        check('a range with no changes exits non-zero (範囲 … の変更: 0 ファイル)',
            sameTree.code === 1 && /の変更: 0 ファイル/.test(sameTree.stderr), `code=${sameTree.code} ${sameTree.stderr.trim()}`);

        const unknownRange = await runCli(['changeset', 'no-such-rev..HEAD'], opts);
        check('a range with an unknown revision exits non-zero with the reason',
            unknownRange.code === 1 && /no-such-rev/.test(unknownRange.stderr), `code=${unknownRange.code} ${unknownRange.stderr.trim()}`);
        const orphan = git('commit-tree', '-m', 'orphan', `${fixture.commit}^{tree}`);
        const unrelated = await runCli(['changeset', `${orphan}...HEAD`], opts);
        check('A...B without a merge-base exits non-zero and says so',
            unrelated.code === 1 && /merge-base/.test(unrelated.stderr), `code=${unrelated.code} ${unrelated.stderr.trim()}`);

        const bad = await runCli(['changeset', 'no-such-rev'], opts);
        check('an unknown revision exits non-zero with the reason', bad.code === 1 && /no-such-rev/.test(bad.stderr),
            `code=${bad.code} ${bad.stderr.trim()}`);
    } finally {
        await runCli(['stop'], opts);
        fs.rmSync(fixture.workDir, { recursive: true, force: true });
    }
}

/**
 * `callcanvas collection --batch items.json --name <name>`: one canvas of the files someone (an AI)
 * gathered — a JS file + line is that function's call hierarchy, the other files are whole-file
 * windows, the given templates are linked by their includes (th:replace with a parameter that holds
 * the other quote), nothing else is inferred. Items it cannot draw are reported (exit 1).
 */
async function testCollectionCli() {
    section('callcanvas collection (files gathered by an AI, one canvas)');
    const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'callcanvas-collection-'));
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"collection-fixture"}\n');
    fs.mkdirSync(path.join(root, 'static'), { recursive: true });
    fs.mkdirSync(path.join(root, 'templates/fragments'), { recursive: true });
    fs.writeFileSync(path.join(root, 'static/app.js'), 'function init() {\n  run();\n}\n\nfunction run() {\n  return 1;\n}\n\ninit();\n');
    fs.writeFileSync(path.join(root, 'templates/page.html'),
        '<html th:replace="~{fragments/layout :: layout (~{::body},\'page\')}">\n<body>page</body>\n</html>\n');
    fs.writeFileSync(path.join(root, 'templates/fragments/layout.html'), '<html th:fragment="layout (body, menu)"></html>\n');
    fs.writeFileSync(path.join(root, 'application.properties'), 'a=b\n');
    const items = path.join(root, 'items.json');
    fs.writeFileSync(items, JSON.stringify([
        { file: 'static/app.js', line: 1 },
        { file: 'templates/page.html' },
        { file: 'templates/fragments/layout.html' },
        { file: 'application.properties' },
        { file: 'templates/missing.html' },
    ]));
    const opts = { cwd: root, timeout: 600000 };
    try {
        const r = await runCli(['collection', '--batch', items, '--name', 'page flow', '--root', root], opts);
        const lines = r.stdout.trim().split('\n');
        check('prints the canvas URL first (/k/<key>/<canvasId>)', /^http:\/\/[^/]+\/k\/[^/]+\/[^/]+$/.test(lines[0] || ''), r.stdout + r.stderr);
        check('an item it cannot draw is reported (FAILED, exit 1) and the rest is drawn',
            r.code === 1 && lines.some(l => /FAILED templates\/missing\.html/.test(l)), r.stdout + r.stderr);
        const jsonPath = path.join(root, 'build/call-hierarchy-output/callcanvas_collection_page-flow.json');
        const canvas = fs.existsSync(jsonPath) ? JSON.parse(fs.readFileSync(jsonPath, 'utf8')) : {};
        const wins = canvas.windows || [];
        const byName = n => wins.find(w => w.displayName === n);
        check('saved as callcanvas_collection_<name>.json with metadata.collection',
            !!(canvas.metadata && canvas.metadata.collection && canvas.metadata.collection.name === 'page flow'), jsonPath);
        check('JS + line = that function\'s call hierarchy (init -> run) in an island',
            !!byName('app # init') && !!byName('app # run')
            && (canvas.connections || []).some(c => c.from === byName('app # init').id && c.to === byName('app # run').id),
            JSON.stringify(wins.map(w => w.displayName)));
        const page = byName('page.html'), layout = byName('layout.html');
        check('the given templates are linked by their include (parameter with the other quote)',
            !!page && !!layout && page.group === layout.group && page.group.startsWith('col-isl-')
            && (canvas.connections || []).some(c => c.from === page.id && c.to === layout.id), JSON.stringify(canvas.connections));
        check('any other file is a whole-file window in its block',
            !!byName('application.properties') && byName('application.properties').windowType === 'file'
            && byName('application.properties').group === 'blk-other');
        const st = await runCli(['status', '--json', '--root', root], opts);
        let listed = [];
        try { listed = JSON.parse(st.stdout).canvases || []; } catch { /* checked below */ }
        check('the canvas is named "集合 <name>"', listed.some(c => c.title === '集合 page flow'), st.stdout.trim());
        const again = await runCli(['collection', '--batch', items, '--name', 'page flow', '--root', root, '--json'], opts);
        let body = {};
        try { body = JSON.parse(again.stdout.trim().split('\n').pop()); } catch { /* checked below */ }
        check('reopening the same name rebuilds the same canvas (same id) and --json carries the errors',
            body.canvasId && lines[0].endsWith(`/${body.canvasId}`) && Array.isArray(body.errors) && body.errors.length === 1,
            again.stdout.trim());
        const noneItems = path.join(root, 'none.json');
        fs.writeFileSync(noneItems, '[{"file":"nope.html"}]');
        const none = await runCli(['collection', '--batch', noneItems, '--root', root], opts);
        check('nothing drawable: no canvas, exit non-zero', none.code !== 0 && /描けるファイルがありません/.test(none.stderr), none.stderr.trim());
    } finally {
        await runCli(['stop', '--root', root], opts);
        fs.rmSync(root, { recursive: true, force: true });
    }
}

/**
 * Live change set: `callcanvas changeset live` takes the working tree as it is now as the base
 * and opens an empty canvas; `callcanvas notify` (the Claude Code hook) makes the host rebuild
 * it into `<json>.pending` (untracked files included, CallCanvas's own outputs not), and
 * /api/live/apply takes the rebuild in. The base never moves: a commit made by the AI does not
 * drop its changes. A commit / workbench change set switches to live with its own base.
 */
async function testLiveChangeSet() {
    section('callcanvas changeset live / notify / take in / switch to live');
    let fixture;
    try {
        fixture = createChangeSetFixture();
    } catch (error) {
        console.log(`  SKIP: ${error.message}`);
        return;
    }
    const repo = fixture.repo;
    // The host looks for the Claude Code hook in $CLAUDE_CONFIG_DIR/settings.json: an empty one first.
    const claudeDir = path.join(fixture.workDir, 'claude');
    fs.mkdirSync(claudeDir, { recursive: true });
    const opts = { cwd: repo, env: Object.assign({ CLAUDE_CONFIG_DIR: claudeDir }, fixture.env), timeout: 600000 };
    const gitIn = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
    const write = (rel, text) => {
        fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
        fs.writeFileSync(path.join(repo, rel), text);
    };
    const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
    const lastJson = (out) => { try { return JSON.parse(out.trim().split('\n').pop()); } catch { return {}; } };
    try {
        // CallCanvas's own outputs (canvas JSON, analyzer input, index cache) are NOT ignored here,
        // like in a project that never heard of CallCanvas: they must still not count as changes.
        write('.gitignore', 'target/\n');
        gitIn('commit', '-q', '-am', 'stop ignoring the callcanvas outputs');

        const started = Date.now();
        const result = await runCli(['changeset', 'live', '--json'], opts);
        const body = lastJson(result.stdout);
        check('changeset live exits 0 and opens a canvas even with no change yet',
            result.code === 0 && typeof body.canvasId === 'string', `code=${result.code} ${result.stderr.trim()}`);
        check('the answer says live, 0 files', body.changeSet && body.changeSet.kind === 'live' && body.changeSet.fileCount === 0,
            JSON.stringify(body.changeSet));
        check('the canvas is named 変更集合 ライブ', body.title === '変更集合 ライブ', body.title);
        check('the answer says the Claude Code hook is not installed (Neovim warns)',
            body.changeSet && body.changeSet.hookInstalled === false, JSON.stringify(body.changeSet));
        const origin = String(body.permalink).replace(/\/c\/.*/, '');
        const token = (String(body.permalink).match(/[?&]t=([^&]+)/) || [])[1];
        const outDir = path.join(repo, 'build/call-hierarchy-output');
        const liveFiles = fs.readdirSync(outDir).filter(n => /^callcanvas_changeset_live_[0-9a-f]{8}\.json$/.test(n));
        check('saved as callcanvas_changeset_live_<base>.json', liveFiles.length === 1, fs.readdirSync(outDir).join(','));
        const jsonPath = path.join(outDir, liveFiles[0] || 'missing.json');
        const meta0 = (readJson(jsonPath).metadata || {}).changeSet || {};
        check('metadata: kind live, base = head = the working tree now (a tree, not HEAD)',
            meta0.kind === 'live' && meta0.base === meta0.head && meta0.base === gitIn('rev-parse', 'HEAD^{tree}') && meta0.commit === null,
            JSON.stringify({ kind: meta0.kind, base: meta0.base, head: meta0.head }));

        const status = async (id) => (await get(origin, `/api/live/status?t=${token}&c=${id}`)).body;
        const idle = async (id, until) => {
            for (let i = 0; i < 600; i++) {
                const st = JSON.parse(await status(id));
                if (!st.running && (!until || until(st))) { return st; }
                await new Promise(r => setTimeout(r, 500));
            }
            return JSON.parse(await status(id));
        };
        const id = body.canvasId;
        const events = new EventStream(origin, token, id);
        let st = await idle(id);
        check('status: live, nothing to take in (its own outputs are not changes)', st.live === true && st.pending === null && !st.error,
            JSON.stringify(st));
        check('status: the hook is not installed (the badge warns)', st.hookInstalled === false, JSON.stringify(st));
        await runCli(['install-hook', '--settings', path.join(claudeDir, 'settings.json')]);
        st = JSON.parse(await status(id));
        check('after install-hook the status says the hook is installed', st.hookInstalled === true, JSON.stringify(st));

        // The AI edits: a tracked file, a new (untracked) Java class, a new note
        const service = 'src/main/java/com/example/changeset/order/OrderService.java';
        const text = fs.readFileSync(path.join(repo, service), 'utf8');
        const end = text.lastIndexOf('}');
        write(service, text.slice(0, end) + '\n    public int liveProbe() {\n        return changeSetProbe() + 1;\n    }\n' + text.slice(end));
        write('src/main/java/com/example/changeset/order/LiveHelper.java',
            'package com.example.changeset.order;\n\npublic class LiveHelper {\n    public int help(OrderService s) {\n        return s.liveProbe();\n    }\n}\n');
        write('notes/live.md', '# live\n');

        const t0 = Date.now();
        const notified = await runCli(['notify'], { cwd: repo });
        const notifyMs = Date.now() - t0;
        check('notify exits 0 at once and prints nothing (it is a hook)',
            notified.code === 0 && notified.stdout === '' && notified.stderr === '' && notifyMs < 3000, `code=${notified.code} ${notifyMs}ms`);
        st = await idle(id, s => !!s.pending);
        check('the host rebuilt it: 3 files waiting (modified + 2 untracked)', st.pending && st.pending.fileCount === 3, JSON.stringify(st));
        check('the rebuild waits: the canvas JSON is unchanged until taken in',
            ((readJson(jsonPath).metadata || {}).changeSet.files || []).length === 0 && fs.existsSync(`${jsonPath}.pending`));
        check('the tab hears about it (SSE live event with the waiting rebuild)',
            events.events.some(e => e.kind === 'live' && e.state && e.state.pending && e.state.pending.fileCount === 3));

        const pendingAt = st.pending.at;
        await runCli(['notify'], { cwd: repo });
        st = await idle(id);
        check('notify with nothing changed does not rebuild', st.pending && st.pending.at === pendingAt, JSON.stringify(st));

        const nav = events.events.length;
        const applied = await post(origin, token, '/api/live/apply', { canvasId: id });
        check('take in answers ok', applied.body && applied.body.ok === true, JSON.stringify(applied.body));
        const meta1 = (readJson(jsonPath).metadata || {}).changeSet || {};
        const paths1 = (meta1.files || []).map(f => `${f.status}:${f.path}`).sort();
        check('the canvas JSON is now the rebuild (untracked files as added)',
            JSON.stringify(paths1) === JSON.stringify([
                'added:notes/live.md',
                'added:src/main/java/com/example/changeset/order/LiveHelper.java',
                `modified:${service}`
            ]), paths1.join(','));
        check('the base did not move', meta1.base === meta0.base, `${meta1.base} vs ${meta0.base}`);
        check('the pending file is gone', !fs.existsSync(`${jsonPath}.pending`));
        await new Promise(r => setTimeout(r, 300));
        check('the tabs of the canvas reload (navigate)', events.events.slice(nav).some(e => e.kind === 'navigate'));
        st = JSON.parse(await status(id));
        check('status: nothing waiting, 3 files on the canvas', st.pending === null && st.fileCount === 3, JSON.stringify(st));
        const page = await get(origin, `/c/${id}?t=${token}`);
        check('the page serves the rebuilt canvas', page.status === 200 && page.body.includes('liveProbe'), `status=${page.status}`);
        const canvas1 = readJson(jsonPath);
        check('the new method and the new class are connected in one island',
            (canvas1.groups || []).filter(g => g.kind === 'island').length >= 1
            && (canvas1.windows || []).some(w => /liveProbe/.test(w.displayName || ''))
            && (canvas1.windows || []).some(w => /LiveHelper/.test(w.displayName || '')),
            (canvas1.windows || []).map(w => w.displayName).join(' | '));

        // The AI commits its work: the base stays, so nothing drops out (and the tree did not change)
        gitIn('add', '-A');
        gitIn('commit', '-q', '-m', 'ai work');
        await runCli(['notify'], { cwd: repo });
        st = await idle(id);
        check('a commit by the AI changes nothing (same tree, base fixed)', st.pending === null && st.fileCount === 3, JSON.stringify(st));
        write('notes/live.md', '# live\nmore\n');
        await runCli(['notify'], { cwd: repo });
        st = await idle(id, s => !!s.pending);
        check('a change after the commit is still against the base (3 files)', st.pending && st.pending.fileCount === 3, JSON.stringify(st));
        events.close();

        // Switch a commit change set to live: same base (the commit's parent)
        const commitResult = lastJson((await runCli(['changeset', fixture.commit, '--json'], opts)).stdout);
        st = JSON.parse(await status(commitResult.canvasId));
        check('a commit change set can switch to live', st.live === false && st.canStart === true, JSON.stringify(st));
        const switched = await post(origin, token, '/api/live/start', { canvasId: commitResult.canvasId });
        const sw = switched.body || {};
        check('switching answers a new live canvas', sw.ok === true && sw.canvasId && sw.canvasId !== commitResult.canvasId
            && sw.changeSet && sw.changeSet.kind === 'live', JSON.stringify(sw).slice(0, 300));
        const parent = gitIn('rev-parse', `${fixture.commit}^`);
        const swPath = path.join(outDir, `callcanvas_changeset_live_${parent.slice(0, 8)}.json`);
        const swMeta = fs.existsSync(swPath) ? (readJson(swPath).metadata || {}).changeSet : {};
        check('its base is the commit change set\'s base (the commit\'s parent)', swMeta.base === parent, swMeta.base);
        const swPaths = (swMeta.files || []).map(f => f.path);
        check('it shows the commit\'s change and everything since',
            swPaths.includes(service) && swPaths.includes('notes/live.md') && swPaths.includes('.gitignore'), swPaths.join(','));
        const again = await post(origin, token, '/api/live/start', { canvasId: sw.canvasId });
        check('a live canvas does not switch again', again.body && again.body.ok === false, JSON.stringify(again.body));
    } finally {
        await runCli(['stop'], opts);
        fs.rmSync(fixture.workDir, { recursive: true, force: true });
    }
}

/**
 * `callcanvas install-hook` edits the Claude Code settings: adds the PostToolUse (any tool)
 * hook running `callcanvas notify` and the Stop hook running `notify` and `index-hook`, keeps
 * everything else, does not duplicate itself, and `--remove` gives back the file it started from.
 */
async function testInstallHook() {
    section('callcanvas install-hook');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'callcanvas-hook-'));
    const file = path.join(dir, 'settings.json');
    const original = {
        theme: 'dark',
        hooks: { Stop: [{ hooks: [{ type: 'command', command: '/usr/local/bin/other-tool' }] }] },
        permissions: { defaultMode: 'default' }
    };
    fs.writeFileSync(file, JSON.stringify(original, null, 2));
    try {
        const first = await runCli(['install-hook', '--settings', file]);
        await runCli(['install-hook', '--settings', file]);
        const s = JSON.parse(fs.readFileSync(file, 'utf8'));
        const ours = (groups) => (groups || []).filter(g => (g.hooks || []).some(h => / notify$/.test(h.command) && /cli\.js/.test(h.command)));
        check('install-hook exits 0', first.code === 0, first.stderr.trim());
        check('one PostToolUse hook for every tool (matcher *) running notify',
            ours(s.hooks.PostToolUse).length === 1 && ours(s.hooks.PostToolUse)[0].matcher === '*', JSON.stringify(s.hooks.PostToolUse));
        check('one Stop hook running notify, the other Stop hook kept',
            ours(s.hooks.Stop).length === 1 && s.hooks.Stop.some(g => g.hooks[0].command === '/usr/local/bin/other-tool'), JSON.stringify(s.hooks.Stop));
        const indexHooks = (s.hooks.Stop || []).flatMap(g => g.hooks || []).filter(h => / index-hook$/.test(h.command) && /cli\.js/.test(h.command));
        check('one Stop hook running index-hook (not after every tool call)',
            indexHooks.length === 1 && !(s.hooks.PostToolUse || []).some(g => (g.hooks || []).some(h => / index-hook$/.test(h.command))),
            JSON.stringify(s.hooks));
        check('the rest of the settings is kept', s.theme === 'dark' && s.permissions.defaultMode === 'default');
        await runCli(['install-hook', '--remove', '--settings', file]);
        check('--remove gives back the original settings',
            JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8'))) === JSON.stringify(original), fs.readFileSync(file, 'utf8'));
        fs.writeFileSync(file, '{ not json');
        const broken = await runCli(['install-hook', '--settings', file]);
        check('a settings file that is not JSON is left alone (exit 1)',
            broken.code === 1 && fs.readFileSync(file, 'utf8') === '{ not json', broken.stderr.trim());
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

/**
 * `callcanvas index-hook` (the Stop hook): returns at once and silently, never builds a first index,
 * updates an existing one in the background, and folds the turns that end during an update into one more.
 */
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function testIndexHook() {
    section('callcanvas index-hook (Claude Code Stop hook)');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'callcanvas-index-hook-'));
    const pkg = path.join(root, 'src', 'main', 'java', 'com', 'example', 'hook');
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(root, 'pom.xml'), '<project><modelVersion>4.0.0</modelVersion><groupId>x</groupId><artifactId>hook</artifactId><version>1</version></project>\n');
    fs.writeFileSync(path.join(pkg, 'A.java'), 'package com.example.hook;\n\npublic class A {\n    void a() {\n    }\n}\n');
    const meta = path.join(root, '.callcanvas-cache', 'call-index.meta');
    const index = path.join(root, '.callcanvas-cache', 'call-index.json');
    const pidFile = path.join(root, '.callcanvas-cache', 'index-hook.pid');
    const waitIdle = async () => {
        for (let i = 0; i < 600 && (fs.existsSync(pidFile) || fs.existsSync(pidFile.replace('.pid', '.pending'))); i++) {
            await sleep(200);
        }
    };
    try {
        let t0 = Date.now();
        let run = await runCli(['index-hook'], { cwd: root });
        await sleep(1500);
        check('no index yet: index-hook builds nothing (the first index is the person\'s call)',
            run.code === 0 && run.stdout === '' && !fs.existsSync(path.join(root, '.callcanvas-cache')), run);

        const built = await runCli(['build-index'], { cwd: root, timeout: 300000 });
        check('build-index from the shell builds the index (no Neovim, no running host)',
            built.code === 0 && fs.existsSync(meta), built.stdout + built.stderr);

        fs.writeFileSync(path.join(pkg, 'B.java'), 'package com.example.hook;\n\npublic class B {\n    void addedByTheAi() {\n    }\n}\n');
        t0 = Date.now();
        run = await runCli(['index-hook'], { cwd: root });
        const took = Date.now() - t0;
        const second = await runCli(['index-hook'], { cwd: root });
        check('index-hook returns at once, silently, exit 0', run.code === 0 && run.stdout === '' && run.stderr === '' && took < 3000,
            { took, run });
        check('a turn ending during the update is folded into one more update (pending)',
            second.code === 0 && fs.existsSync(pidFile.replace('.pid', '.pending')));
        await waitIdle();
        check('the existing index is updated in the background', fs.readFileSync(index, 'utf8').includes('addedByTheAi'));
        check('the worker cleans up after itself (no pid / pending left)',
            !fs.existsSync(pidFile) && !fs.existsSync(pidFile.replace('.pid', '.pending')));
    } finally {
        await waitIdle();
        fs.rmSync(root, { recursive: true, force: true });
    }
}

/** Host-side QuickPick forwarded to Neovim: one line per item, `label — description`. */
function testQuickPickLines() {
    section('QuickPick forwarded to Neovim: label — description');
    const { quickPickLines } = require('../src/host');
    const lines = quickPickLines([
        { label: 'app', description: '/work/app' },
        { label: 'sample-app', description: '' },
        'plain'
    ]);
    check('an item with a description reads "label — description"', lines[0] === 'app — /work/app', lines[0]);
    check('an item without one is just the label', lines[1] === 'sample-app', lines[1]);
    check('a string item is kept', lines[2] === 'plain', lines[2]);
}

// --- unit-ish checks that need no host ------------------------------------
function testSavedCanvasData() {
    section('reload: the served initialData comes from the canvas JSON on disk');
    const { withSavedCanvasData } = require('../src/server');
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'callcanvas-reload-'));
    const jsonPath = path.join(dir, 'canvas.json');
    const html = '<script>window.CALLCANVAS_CONFIG = {\n'
        + '            initialData: {"windows":[{"id":"window-1"}],"connections":[]},\n'
        + '            jsonFilePath: "x"\n        };</script>';
    fs.writeFileSync(jsonPath, JSON.stringify({ windows: [{ id: 'window-1', code: 'a </script> b' }, { id: 'window-field-1', windowType: 'field' }] }));
    const out = withSavedCanvasData(html, jsonPath);
    const data = extractInitialData(out);
    check('initialData replaced by the file (defaults filled in)',
        !!data && data.windows.length === 2 && Array.isArray(data.connections) && data.autoLayout === true);
    check('"<" is escaped so the JSON cannot close the script tag', !out.includes('</script> b') && data.windows[0].code === 'a </script> b');
    check('the rest of the HTML is kept', out.startsWith('<script>window.CALLCANVAS_CONFIG') && out.includes('jsonFilePath: "x"'));
    fs.writeFileSync(jsonPath, '{ not json');
    check('broken JSON -> HTML unchanged', withSavedCanvasData(html, jsonPath) === html);
    fs.writeFileSync(jsonPath, '');
    check('empty file -> HTML unchanged', withSavedCanvasData(html, jsonPath) === html);
    check('missing file / no path -> HTML unchanged',
        withSavedCanvasData(html, path.join(dir, 'nope.json')) === html && withSavedCanvasData(html, '') === html);
    fs.writeFileSync(jsonPath, '{"windows":[]}');
    check('HTML without initialData -> unchanged', withSavedCanvasData('<p>x</p>', jsonPath) === '<p>x</p>');
    fs.rmSync(dir, { recursive: true, force: true });
}

/**
 * `callcanvas canvases` / `callcanvas comment`: an AI (the callcanvas-comment skill) comments on
 * a canvas by file + line, with no host running. Stored where the viewer stores its own comments.
 */
async function testCommentCli() {
    section('callcanvas canvases / comment (AI comments by file + line, no host)');
    const { withSavedCanvasData } = require('../src/server');
    const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'callcanvas-comment-'));
    const outDir = path.join(root, 'build', 'call-hierarchy-output');
    fs.mkdirSync(outDir, { recursive: true });
    const sample = path.join(REPO_ROOT, 'vscode-callcanvas-viewer/test-fixtures/changeset/sample-contract.json');
    const changeSet = path.join(outDir, 'callcanvas_changeset_e4f5a6b7.json');
    fs.copyFileSync(sample, changeSet);
    const jsCanvas = path.join(root, 'app_main_callcanvas.json');
    fs.writeFileSync(jsCanvas, JSON.stringify({ windows: [
        { id: 'window-1', displayName: 'main', filePath: 'src/app.js', startLine: 3, code: 'function main() {\n  run();\n}' },
    ], connections: [] }, null, 2));
    // the JS canvas is older: the change set comes first
    const past = new Date(Date.now() - 60000);
    fs.utimesSync(jsCanvas, past, past);
    const read = p => JSON.parse(fs.readFileSync(p, 'utf8'));
    const win = (p, id) => read(p).windows.find(w => w.id === id);
    const cli = args => runCli([...args, '--root', root], { cwd: root });

    const listed = await cli(['canvases', '--json']);
    let list = null;
    try { list = JSON.parse(listed.stdout); } catch { /* checked below */ }
    check('canvases lists the change set (build/call-hierarchy-output) and the root *_callcanvas.json, newest first',
        list && list.canvases.length === 2 && list.canvases[0].path === changeSet && list.canvases[1].path === jsCanvas,
        listed.stdout + listed.stderr);
    const create = list && list.canvases[0].windows.find(w => w.id === 'w-order-create');
    check('each window: file, line range and the added / removed lines',
        !!create && create.filePath === 'src/main/java/com/example/order/OrderController.java'
        && create.startLine === 24 && create.endLine === 28
        && JSON.stringify(create.addedLines) === '[26]' && JSON.stringify(create.removedLines) === '[26]',
        JSON.stringify(create));
    const text = await cli(['canvases']);
    check('canvases (text) prints file:start-end per window',
        text.stdout.includes('w-order-create  src/main/java/com/example/order/OrderController.java:24-28'), text.stdout);

    const original = read(changeSet);
    const ctx = await cli(['comment', '--file', 'src/main/java/com/example/order/OrderController.java', '--line', '25', '--text', 'context line']);
    check('an unchanged line -> lineComments (default canvas = newest)',
        ctx.code === 0 && win(changeSet, 'w-order-create').lineComments['25'] === 'context line', ctx.stdout + ctx.stderr);
    const added = await cli(['comment', '--file', 'OrderController.java', '--line', '26', '--text', 'added line']);
    check('an added line (by its new number, file by its tail) -> diffState.diffComments["added:N"]',
        added.code === 0 && win(changeSet, 'w-order-create').diffState.diffComments['added:26'] === 'added line'
        && !('26' in win(changeSet, 'w-order-create').lineComments), added.stdout + added.stderr);
    const removed = await cli(['comment', '--file', 'OrderController.java', '--line', '26', '--diff', 'removed', '--text', 'removed line']);
    check('--diff removed (old line number) -> diffComments["removed:N"]',
        removed.code === 0 && win(changeSet, 'w-order-create').diffState.diffComments['removed:26'] === 'removed line',
        removed.stdout + removed.stderr);
    const after = read(changeSet);
    const strip = d => JSON.stringify(d, (k, v) => (k === 'lineComments' || k === 'diffComments') ? undefined : v);
    check('nothing but the comments changes in the JSON', strip(after) === strip(original));

    const outside = await cli(['comment', '--file', 'OrderController.java', '--line', '99', '--text', 'x']);
    check('a line not on the canvas fails (exit 1) and says which lines are',
        outside.code === 1 && outside.stdout.includes('FAILED') && outside.stdout.includes('w-order-create 24-28'),
        outside.stdout);
    const unknown = await cli(['comment', '--file', 'Nope.java', '--line', '1', '--text', 'x']);
    check('a file not on the canvas fails', unknown.code === 1 && /not on this canvas/.test(unknown.stdout), unknown.stdout);
    check('a failed comment leaves the JSON as it was', JSON.stringify(read(changeSet)) === JSON.stringify(after));

    const batchFile = path.join(root, 'batch.json');
    fs.writeFileSync(batchFile, JSON.stringify([
        { file: 'src/app.js', line: 4, text: 'calls run' },
        { file: 'src/app.js', line: 9, text: 'outside' },
    ]));
    const batch = await cli(['comment', '--batch', batchFile, '--canvas', 'app_main_callcanvas.json', '--json']);
    let batchResult = null;
    try { batchResult = JSON.parse(batch.stdout); } catch { /* checked below */ }
    check('--batch + --canvas <file name>: the valid ones are written, the others reported',
        batch.code === 1 && batchResult && batchResult.applied.length === 1 && batchResult.failed.length === 1
        && win(jsCanvas, 'window-1').lineComments['4'] === 'calls run', batch.stdout + batch.stderr);

    const replaced = await cli(['comment', '--file', 'OrderController.java', '--line', '25', '--text', 'new text', '--canvas', changeSet]);
    check('an existing comment is replaced and the output says so',
        replaced.stdout.includes('replaced') && win(changeSet, 'w-order-create').lineComments['25'] === 'new text', replaced.stdout);
    await cli(['comment', '--file', 'OrderController.java', '--line', '25', '--remove', '--canvas', changeSet]);
    await cli(['comment', '--file', 'OrderController.java', '--line', '26', '--remove', '--canvas', changeSet]);
    await cli(['comment', '--file', 'OrderController.java', '--line', '26', '--diff', 'removed', '--remove', '--canvas', changeSet]);
    const cleared = win(changeSet, 'w-order-create');
    check('--remove deletes them (empty maps are dropped)',
        !('lineComments' in cleared) && !('diffComments' in cleared.diffState), JSON.stringify(cleared));

    // deleted method / deleted file windows (change.source "base") show the OLD file as plain lines:
    // reachable only with --diff removed (old line number), stored in lineComments like the viewer does
    const deleted = path.join(outDir, 'callcanvas_changeset_deleted1.json');
    fs.writeFileSync(deleted, JSON.stringify({ windows: [
        { id: 'f-file', windowType: 'file', filePath: 'src/Svc.java', startLine: 15, code: 'a\nb\nc',
            change: { status: 'modified', source: 'worktree' },
            diffState: { hunks: [{ oldStart: 16, oldCount: 2, newStart: 15, newCount: 0,
                lines: [{ type: 'remove', content: 'old16' }, { type: 'remove', content: 'old17' }] }] } },
        { id: 'd-method', windowType: 'file', filePath: 'src/Svc.java', startLine: 16, code: 'old16\nold17',
            change: { status: 'modified', source: 'base', flags: ['deletedMethod'] } },
        { id: 'd-file', windowType: 'file', filePath: 'docs/gone.txt', startLine: 1, code: 'x\ny',
            change: { status: 'deleted', source: 'base', flags: ['deleted'] } },
    ], connections: [] }, null, 2));
    const dl = await cli(['canvases', '--canvas', deleted, '--json']);
    let dWins = null;
    try { dWins = JSON.parse(dl.stdout).canvases[0].windows; } catch { /* checked below */ }
    check('canvases marks deleted content windows (all lines removed, old numbers)',
        !!dWins && dWins.find(w => w.id === 'd-method').baseContent === true
        && JSON.stringify(dWins.find(w => w.id === 'd-method').removedLines) === '[16,17]'
        && dWins.find(w => w.id === 'd-file').baseContent === true, dl.stdout + dl.stderr);
    const rm17 = await cli(['comment', '--file', 'Svc.java', '--line', '17', '--diff', 'removed', '--text', 'gone', '--canvas', deleted]);
    check('--diff removed reaches the deleted method window (lineComments) and the file window (diffComments)',
        rm17.code === 0 && win(deleted, 'd-method').lineComments['17'] === 'gone'
        && win(deleted, 'f-file').diffState.diffComments['removed:17'] === 'gone', rm17.stdout + rm17.stderr);
    const plain17 = await cli(['comment', '--file', 'Svc.java', '--line', '17', '--text', 'new 17', '--canvas', deleted]);
    check('a plain (new-file) line number does not land on the deleted content',
        plain17.code === 0 && win(deleted, 'f-file').lineComments['17'] === 'new 17'
        && win(deleted, 'd-method').lineComments['17'] === 'gone', plain17.stdout + plain17.stderr);
    const gonePlain = await cli(['comment', '--file', 'docs/gone.txt', '--line', '1', '--text', 'x', '--canvas', deleted]);
    const goneRemoved = await cli(['comment', '--file', 'docs/gone.txt', '--line', '1', '--diff', 'removed', '--text', 'was here', '--canvas', deleted]);
    check('a deleted file: without --diff removed it fails and says to use it; with it -> lineComments',
        gonePlain.code === 1 && gonePlain.stdout.includes('--diff removed')
        && goneRemoved.code === 0 && win(deleted, 'd-file').lineComments['1'] === 'was here',
        gonePlain.stdout + goneRemoved.stdout);

    await cli(['comment', '--file', 'OrderController.java', '--line', '27', '--text', 'shown after reload', '--canvas', changeSet]);
    const html = '<script>window.CALLCANVAS_CONFIG = {\n'
        + '            initialData: {"windows":[],"connections":[]},\n'
        + '            jsonFilePath: "x"\n        };</script>';
    const served = extractInitialData(withSavedCanvasData(html, changeSet));
    check('a browser reload serves the comment (the host reads the JSON on disk)',
        !!served && served.windows.find(w => w.id === 'w-order-create').lineComments['27'] === 'shown after reload');
    fs.rmSync(root, { recursive: true, force: true });
}

/**
 * `callcanvas evidence`: after an e2e run, an AI writes the run's JaCoCo line coverage into a canvas
 * (evidence) so the viewer hatches the lines the e2e ran. No host. Stale files (the canvas shows other
 * code than the file now) are not hatched; a failed e2e scenario removes the evidence.
 */
async function testEvidenceCli() {
    section('callcanvas evidence (e2e line coverage on a canvas, no host)');
    const { withSavedCanvasData } = require('../src/server');
    const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'callcanvas-evidence-'));
    const outDir = path.join(root, 'build', 'call-hierarchy-output');
    fs.mkdirSync(outDir, { recursive: true });
    const SRC = 'src/main/java/com/ex/OrderService.java';
    const source = ['package com.ex;', '', 'class OrderService {', '    void place(int q) {', '        if (q > 9) {',
        '            throw new IllegalArgumentException();', '        }', '        save(q);', '    }', '}'];
    fs.mkdirSync(path.join(root, path.dirname(SRC)), { recursive: true });
    fs.writeFileSync(path.join(root, SRC), source.join('\n') + '\n');
    const canvas = path.join(outDir, 'callcanvas_changeset_abcdef12.json');
    fs.writeFileSync(canvas, JSON.stringify({ windows: [
        { id: 'w-place', filePath: SRC, startLine: 4, code: source.slice(3, 9).join('\n'),
            diffState: { hunks: [{ oldStart: 0, oldCount: 0, newStart: 1, newCount: 10, lines: [] }] } },
        { id: 'w-test', filePath: 'src/test/java/com/ex/OrderServiceTest.java', startLine: 1, code: 'class OrderServiceTest {}' },
    ], connections: [], metadata: { changeSet: { kind: 'commit', commit: 'abcdef12', base: 'x', files: [] } } }, null, 2));
    const xml = path.join(root, 'build', 'e2e.xml');
    fs.writeFileSync(xml, '<?xml version="1.0"?><report name="e2e"><package name="com/ex"><sourcefile name="OrderService.java">'
        + '<line nr="4" mi="0" ci="2" mb="0" cb="0"/><line nr="5" mi="0" ci="3" mb="1" cb="1"/>'
        + '<line nr="6" mi="4" ci="0" mb="0" cb="0"/><line nr="8" mi="0" ci="3" mb="0" cb="0"/>'
        + '</sourcefile></package></report>');
    const evidenceDir = path.join(root, 'e2e', 'evidence');
    const scenario = (name, status) => {
        fs.mkdirSync(path.join(evidenceDir, name), { recursive: true });
        fs.writeFileSync(path.join(evidenceDir, name, 'meta.json'), JSON.stringify({ title: name, status, steps: [] }));
    };
    scenario('order', 'passed');
    scenario('list', 'passed');
    fs.writeFileSync(path.join(evidenceDir, 'report.html'), '<html></html>');
    const read = () => JSON.parse(fs.readFileSync(canvas, 'utf8'));
    const cli = args => runCli([...args, '--root', root], { cwd: root });

    const original = read();
    const ok = await cli(['evidence', '--coverage', 'build/e2e.xml', '--evidence', 'e2e/evidence']);
    const ev = read().evidence;
    check('the coverage of the canvas files is written (default canvas = newest), keyed by the window filePath',
        ok.code === 0 && ev && ev.kind === 'e2e' && JSON.stringify(ev.files[SRC].lines['5']) === '[0,3,1,1]'
        && Object.keys(ev.files).length === 1 && ok.stdout.includes(`ok     ${SRC}  run 3 / not run 1 lines`),
        ok.stdout + ok.stderr);
    check('the scenario results, the report and the coverage (relative to the canvas root) are recorded',
        ev && JSON.stringify(ev.scenarios) === '{"total":2,"passed":2,"skipped":0}'
        && ev.report === path.join('e2e', 'evidence', 'report.html') && ev.coverage === path.join('build', 'e2e.xml')
        && !!ev.coverageAt, JSON.stringify(ev));
    const strip = d => JSON.stringify(d, (k, v) => (k === 'evidence') ? undefined : v);
    check('nothing but evidence changes in the JSON', strip(read()) === strip(original));
    const html = '<script>window.CALLCANVAS_CONFIG = {\n'
        + '            initialData: {"windows":[],"connections":[]},\n'
        + '            jsonFilePath: "x"\n        };</script>';
    const served = extractInitialData(withSavedCanvasData(html, canvas));
    check('a browser reload serves the evidence', !!served && !!served.evidence && !!served.evidence.files[SRC]);

    fs.writeFileSync(path.join(root, SRC), source.map((l, i) => i === 7 ? '        store(q);' : l).join('\n') + '\n');
    const stale = await cli(['evidence', '--coverage', 'build/e2e.xml', '--evidence', 'e2e/evidence']);
    check('a file whose shown lines differ from the file now is stale (not hatched, exit 1)',
        stale.code === 1 && read().evidence.files[SRC].stale === true && !read().evidence.files[SRC].lines
        && stale.stdout.includes(`STALE  ${SRC} — line 8 differs from the canvas`), stale.stdout + stale.stderr);
    fs.writeFileSync(path.join(root, SRC), source.join('\n') + '\n');

    scenario('cancel', 'failed');
    const failed = await cli(['evidence', '--coverage', 'build/e2e.xml', '--evidence', 'e2e/evidence']);
    check('a failed e2e scenario removes the evidence (exit 1, names the scenario)',
        failed.code === 1 && !('evidence' in read()) && failed.stdout.includes('FAILED e2e failed (1): cancel')
        && failed.stdout.includes('(evidence removed)'), failed.stdout + failed.stderr);
    fs.rmSync(path.join(evidenceDir, 'cancel'), { recursive: true });

    await cli(['evidence', '--coverage', 'build/e2e.xml']);
    const removed = await cli(['evidence', '--remove']);
    check('--remove deletes it; without --evidence no scenario results are recorded',
        removed.code === 0 && removed.stdout.includes('evidence removed') && !('evidence' in read()), removed.stdout);
    // is it the e2e run's report only? JVM runs (sessioninfo) outside the e2e (unit tests merged in) are reported
    // for a person to check — written anyway, exit unchanged
    const now = Date.now();
    const sessionsXml = (sessions) => fs.readFileSync(xml, 'utf8').replace('<package', sessions.map(([id, a, b]) =>
        `<sessioninfo id="${id}" start="${a}" dump="${b}"/>`).join('') + '<package');
    fs.writeFileSync(path.join(root, 'build', 'merged.xml'), sessionsXml([['app', now - 60000, now + 60000], ['junit', now - 3600000, now - 3000000]]));
    fs.writeFileSync(path.join(root, 'build', 'e2e-only.xml'), sessionsXml([['app', now - 60000, now + 60000]]));
    const merged = await cli(['evidence', '--coverage', 'build/merged.xml', '--evidence', 'e2e/evidence']);
    const mergedEv = read().evidence;
    check('a JaCoCo run outside the e2e (unit tests merged in?): CHECK, written anyway, exit 0, recorded as duringE2e false',
        merged.code === 0 && merged.stdout.includes('CHECK  1 of 2 JaCoCo run(s)') && merged.stdout.includes('ask the user')
        && !!mergedEv && JSON.stringify(mergedEv.sessions.map(sn => [sn.id, sn.duringE2e])) === '[["app",true],["junit",false]]',
        merged.stdout + merged.stderr);
    const e2eOnly = await cli(['evidence', '--coverage', 'build/e2e-only.xml', '--evidence', 'e2e/evidence']);
    const noSessions = await cli(['evidence', '--coverage', 'build/e2e.xml', '--evidence', 'e2e/evidence']);
    check('the e2e run only: no CHECK; a report without sessioninfo: CHECK says it could not be checked (exit 0)',
        e2eOnly.code === 0 && !e2eOnly.stdout.includes('CHECK')
        && noSessions.code === 0 && noSessions.stdout.includes('CHECK  the report has no sessioninfo'),
        e2eOnly.stdout + noSessions.stdout);

    const missing = await cli(['evidence', '--coverage', 'build/none.xml']);
    check('a missing coverage report fails', missing.code !== 0 && /coverage report not found/.test(missing.stderr + missing.stdout),
        missing.stdout + missing.stderr);

    // the evidence report: the screenshots per scenario in one HTML file (images inlined)
    fs.writeFileSync(path.join(evidenceDir, 'order', '01.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
    fs.writeFileSync(path.join(evidenceDir, 'order', 'meta.json'), JSON.stringify({ title: '注文 › 正常', file: 'tests/order.spec.ts',
        line: 4, status: 'passed', error: null, steps: [{ png: '01.png', caption: '注文完了 <b>' }] }));
    const report = await cli(['evidence-report', '--evidence', 'e2e/evidence']);
    const reportHtml = fs.readFileSync(path.join(evidenceDir, 'report.html'), 'utf8');
    check('evidence-report writes report.html with the scenarios and the screenshots inlined (exit 0)',
        report.code === 0 && report.stdout.includes('scenarios 2, failed 0, screenshots 1')
        && reportHtml.includes('data:image/png;base64,iVBORw0KGgo') && reportHtml.includes('注文 › 正常')
        && reportHtml.includes('\\u003cb>') && !reportHtml.includes('/*__REPORT__*/'), report.stdout + report.stderr);
    scenario('cancel', 'failed');
    const failedReport = await cli(['evidence-report', '--evidence', 'e2e/evidence', '--out', 'build/r.html']);
    check('a failed scenario: the report is still written, exit 1 and says to fix it first',
        failedReport.code === 1 && fs.existsSync(path.join(root, 'build', 'r.html'))
        && failedReport.stdout.includes('FAILED 1 scenario(s)'), failedReport.stdout + failedReport.stderr);
    fs.rmSync(path.join(evidenceDir, 'cancel'), { recursive: true });

    // the host serves a canvas' report at /evidence/<canvasId> (the viewer's e2e menu opens it)
    await cli(['evidence', '--coverage', 'build/e2e.xml', '--evidence', 'e2e/evidence']);
    const { ViewerServer } = require('../src/server');
    const server = new ViewerServer({ port: 0 });
    const { port, token } = await server.listen();
    server.setCanvas('cv1', '<html></html>', { jsonPath: canvas });
    server.setCanvas('cv2', '<html></html>', { jsonPath: path.join(outDir, 'callcanvas_none.json') });
    const origin = `http://127.0.0.1:${port}`;
    const reportPage = await get(origin, `/evidence/cv1?t=${token}`);
    const none = await get(origin, `/evidence/cv2?t=${token}`);
    const denied = await get(origin, '/evidence/cv1');
    check('/evidence/<canvasId> serves the report of the canvas (token needed, 404 without a report)',
        reportPage.status === 200 && reportPage.body.includes('注文 › 正常') && /default-src 'none'/.test(reportPage.headers['content-security-policy'] || '')
        && none.status === 404 && denied.status === 403, `${reportPage.status} ${none.status} ${denied.status}`);
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
}

/**
 * `callcanvas highlight`: an AI (the callcanvas-highlight skill) highlights lines of a canvas by
 * file + line (or a range), with no host running. Stored where the viewer stores its own
 * highlights (windows[].highlightLines).
 */
async function testHighlightCli() {
    section('callcanvas highlight (AI highlights by file + line, no host)');
    const { withSavedCanvasData } = require('../src/server');
    const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'callcanvas-highlight-'));
    const outDir = path.join(root, 'build', 'call-hierarchy-output');
    fs.mkdirSync(outDir, { recursive: true });
    const sample = path.join(REPO_ROOT, 'vscode-callcanvas-viewer/test-fixtures/changeset/sample-contract.json');
    const changeSet = path.join(outDir, 'callcanvas_changeset_e4f5a6b7.json');
    fs.copyFileSync(sample, changeSet);
    const read = p => JSON.parse(fs.readFileSync(p, 'utf8'));
    const win = (p, id) => read(p).windows.find(w => w.id === id);
    const cli = args => runCli([...args, '--root', root], { cwd: root });
    const FILE = 'src/main/java/com/example/order/OrderController.java';

    const original = read(changeSet);
    const one = await cli(['highlight', '--file', FILE, '--line', '25']);
    check('a line -> highlightLines (default canvas = newest)',
        one.code === 0 && JSON.stringify(win(changeSet, 'w-order-create').highlightLines) === '[25]'
        && one.stdout.includes('highlighted'), one.stdout + one.stderr);
    const range = await cli(['highlight', '--file', 'OrderController.java', '--line', '27-28', '--canvas', changeSet]);
    check('a range A-B (file by its tail) -> every line, kept sorted',
        range.code === 0 && JSON.stringify(win(changeSet, 'w-order-create').highlightLines) === '[25,27,28]', range.stdout + range.stderr);
    const again = await cli(['highlight', '--file', 'OrderController.java', '--line', '25', '--canvas', changeSet]);
    check('highlighting again is idempotent ("already highlighted")',
        again.code === 0 && again.stdout.includes('already highlighted')
        && JSON.stringify(win(changeSet, 'w-order-create').highlightLines) === '[25,27,28]', again.stdout);
    const added = await cli(['highlight', '--file', 'OrderController.java', '--line', '26', '--canvas', changeSet]);
    check('an added line is highlighted and the output says the diff color is drawn over it',
        added.code === 0 && win(changeSet, 'w-order-create').highlightLines.includes(26)
        && added.stdout.includes('(added)') && added.stdout.includes('diff color'), added.stdout);
    const removed = await cli(['highlight', '--file', 'OrderController.java', '--line', '26', '--diff', 'removed', '--canvas', changeSet]);
    check('a removed line of a diff cannot be highlighted (exit 1, says to comment it)',
        removed.code === 1 && removed.stdout.includes('FAILED') && removed.stdout.includes('comment it instead'), removed.stdout);
    const strip = d => JSON.stringify(d, (k, v) => (k === 'highlightLines') ? undefined : v);
    check('nothing but highlightLines changes in the JSON', strip(read(changeSet)) === strip(original));

    const listed = await cli(['canvases', '--canvas', changeSet, '--json']);
    let listedWin = null;
    try { listedWin = JSON.parse(listed.stdout).canvases[0].windows.find(w => w.id === 'w-order-create'); } catch { /* checked below */ }
    const listedText = await cli(['canvases', '--canvas', changeSet]);
    check('canvases shows the highlighted lines (json and text)',
        !!listedWin && JSON.stringify(listedWin.highlights) === '[25,26,27,28]'
        && listedText.stdout.includes('highlights: 25,26,27,28'), listed.stdout + listedText.stdout);

    const outside = await cli(['highlight', '--file', 'OrderController.java', '--line', '20-24', '--canvas', changeSet]);
    check('a range partly off the canvas: the shown lines are written, the others reported (exit 1)',
        outside.code === 1 && (outside.stdout.match(/FAILED/g) || []).length === 4
        && win(changeSet, 'w-order-create').highlightLines.includes(24), outside.stdout);
    const beforeBad = fs.readFileSync(changeSet, 'utf8');
    const bad = await cli(['highlight', '--file', 'OrderController.java', '--line', '9-3', '--canvas', changeSet]);
    check('a reversed range fails without writing', bad.code === 1 && /range/.test(bad.stdout)
        && fs.readFileSync(changeSet, 'utf8') === beforeBad, bad.stdout);

    const batchFile = path.join(root, 'batch.json');
    fs.writeFileSync(batchFile, JSON.stringify([
        { file: FILE, line: '24-26' },
        { file: 'OrderController.java', line: 28 },
    ]));
    const off = await cli(['highlight', '--batch', batchFile, '--remove', '--canvas', changeSet, '--json']);
    let offResult = null;
    try { offResult = JSON.parse(off.stdout); } catch { /* checked below */ }
    check('--batch --remove un-highlights (lines and ranges)',
        off.code === 0 && offResult && offResult.applied.length === 4 && offResult.applied.every(a => a.changed)
        && JSON.stringify(win(changeSet, 'w-order-create').highlightLines) === '[27]', off.stdout + off.stderr);
    await cli(['highlight', '--file', FILE, '--line', '27', '--remove', '--canvas', changeSet]);
    check('removing the last one drops highlightLines', !('highlightLines' in win(changeSet, 'w-order-create')));
    const none = await cli(['highlight', '--file', FILE, '--line', '27', '--remove', '--canvas', changeSet]);
    check('removing a line that is not highlighted says so and does not fail',
        none.code === 0 && none.stdout.includes('not highlighted'), none.stdout);

    // deleted content (change.source "base"): old line numbers, reached with --diff removed
    const deleted = path.join(outDir, 'callcanvas_changeset_deleted1.json');
    fs.writeFileSync(deleted, JSON.stringify({ windows: [
        { id: 'd-method', windowType: 'file', filePath: 'src/Svc.java', startLine: 16, code: 'old16\nold17',
            change: { status: 'modified', source: 'base', flags: ['deletedMethod'] } },
    ], connections: [] }, null, 2));
    const plain = await cli(['highlight', '--file', 'Svc.java', '--line', '17', '--canvas', deleted]);
    const base = await cli(['highlight', '--file', 'Svc.java', '--line', '17', '--diff', 'removed', '--canvas', deleted]);
    check('deleted content: without --diff removed it fails and says to use it; with it -> highlightLines',
        plain.code === 1 && plain.stdout.includes('--diff removed')
        && base.code === 0 && JSON.stringify(win(deleted, 'd-method').highlightLines) === '[17]', plain.stdout + base.stdout);

    await cli(['highlight', '--file', FILE, '--line', '25', '--canvas', changeSet]);
    const html = '<script>window.CALLCANVAS_CONFIG = {\n'
        + '            initialData: {"windows":[],"connections":[]},\n'
        + '            jsonFilePath: "x"\n        };</script>';
    const served = extractInitialData(withSavedCanvasData(html, changeSet));
    check('a browser reload serves the highlight (the host reads the JSON on disk)',
        !!served && JSON.stringify(served.windows.find(w => w.id === 'w-order-create').highlightLines) === '[25]');
    fs.rmSync(root, { recursive: true, force: true });
}

async function testNoteCli() {
    section('callcanvas note (AI writes a window\'s one-line note, no host)');
    const { withSavedCanvasData } = require('../src/server');
    const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'callcanvas-note-'));
    const outDir = path.join(root, 'build', 'call-hierarchy-output');
    fs.mkdirSync(outDir, { recursive: true });
    const sample = path.join(REPO_ROOT, 'vscode-callcanvas-viewer/test-fixtures/changeset/sample-contract.json');
    const changeSet = path.join(outDir, 'callcanvas_changeset_e4f5a6b7.json');
    fs.copyFileSync(sample, changeSet);
    const read = p => JSON.parse(fs.readFileSync(p, 'utf8'));
    const win = (p, id) => read(p).windows.find(w => w.id === id);
    const cli = args => runCli([...args, '--root', root], { cwd: root });
    const FILE = 'src/main/java/com/example/order/OrderController.java';

    const original = read(changeSet);
    const one = await cli(['note', '--file', FILE, '--line', '25', '--text', '注文の受付']);
    check('file + a line of the window -> windows[].windowNote (default canvas = newest)',
        one.code === 0 && win(changeSet, 'w-order-create').windowNote === '注文の受付'
        && one.stdout.includes('added') && one.stdout.includes('w-order-create'), one.stdout + one.stderr);
    const added = await cli(['note', '--file', 'OrderController.java', '--line', '26', '--text', '  注文の\n受付  ', '--canvas', changeSet]);
    check('an added line picks the window too; the text is made one line (whitespace folded)',
        added.code === 0 && added.stdout.includes('replaced') && win(changeSet, 'w-order-create').windowNote === '注文の 受付',
        added.stdout + added.stderr);
    const replaced = await cli(['note', '--window', 'w-order-create', '--text', '在庫チェック', '--canvas', changeSet]);
    check('--window <id> alone picks the window and replaces the note',
        replaced.code === 0 && replaced.stdout.includes('replaced') && win(changeSet, 'w-order-create').windowNote === '在庫チェック',
        replaced.stdout + replaced.stderr);
    const same = await cli(['note', '--window', 'w-order-create', '--text', '在庫チェック', '--canvas', changeSet]);
    check('writing the same note again is idempotent ("already")', same.code === 0 && same.stdout.includes('already'), same.stdout);
    const strip = d => JSON.stringify(d, (k, v) => (k === 'windowNote') ? undefined : v);
    check('nothing but windowNote changes in the JSON', strip(read(changeSet)) === strip(original));

    const listed = await cli(['canvases', '--canvas', changeSet]);
    check('canvases shows the note', listed.stdout.includes('note: 在庫チェック'), listed.stdout);

    const empty = await cli(['note', '--window', 'w-order-create', '--canvas', changeSet]);
    const nowhere = await cli(['note', '--window', 'w-none', '--text', 'x', '--canvas', changeSet]);
    const offCanvas = await cli(['note', '--file', 'OrderController.java', '--line', '2', '--text', 'x', '--canvas', changeSet]);
    check('no text / an unknown window / a line not shown: FAILED, exit 1',
        empty.code === 1 && empty.stdout.includes('text is required')
        && nowhere.code === 1 && nowhere.stdout.includes('w-none')
        && offCanvas.code === 1 && offCanvas.stdout.includes('not shown'), empty.stdout + nowhere.stdout + offCanvas.stdout);

    const html = '<script>window.CALLCANVAS_CONFIG = {\n'
        + '            initialData: {"windows":[],"connections":[]},\n'
        + '            jsonFilePath: "x"\n        };</script>';
    const served = extractInitialData(withSavedCanvasData(html, changeSet));
    check('a browser reload serves the note (the host reads the JSON on disk)',
        !!served && served.windows.find(w => w.id === 'w-order-create').windowNote === '在庫チェック');

    const batchFile = path.join(root, 'batch.json');
    fs.writeFileSync(batchFile, JSON.stringify([{ window: 'w-order-create' }]));
    const off = await cli(['note', '--batch', batchFile, '--remove', '--canvas', changeSet]);
    const offAgain = await cli(['note', '--window', 'w-order-create', '--remove', '--canvas', changeSet]);
    check('--remove (batch) drops windowNote; removing again says "no note" and does not fail',
        off.code === 0 && off.stdout.includes('removed') && !('windowNote' in win(changeSet, 'w-order-create'))
        && offAgain.code === 0 && offAgain.stdout.includes('no note'), off.stdout + offAgain.stdout);
    check('after removing, the JSON is as it was', JSON.stringify(read(changeSet)) === JSON.stringify(original));
    fs.rmSync(root, { recursive: true, force: true });
}

function testGlob() {
    section('glob translation (workspace.findFiles)');
    check('**/pom.xml matches a nested file', globToRegExp('**/pom.xml').test('a/b/pom.xml'));
    check('**/pom.xml matches a top-level file', globToRegExp('**/pom.xml').test('pom.xml'));
    check('**/pom.xml rejects a different name', !globToRegExp('**/pom.xml').test('a/pom.xml.bak'));
    check('**/node_modules/** matches inside', globToRegExp('**/node_modules/**').test('x/node_modules/y/z.js'));
    check('**/*.java matches by extension', globToRegExp('**/*.java').test('src/main/java/A.java'));
}

async function testFindFilesDepth() {
    section('workspace.findFiles walks every level (no depth limit)');
    const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'cc-findfiles-'));
    const deep = path.join(root, ...Array.from({ length: 20 }, (_, i) => 'd' + i));
    fs.mkdirSync(deep, { recursive: true });
    fs.writeFileSync(path.join(deep, 'Deep.java'), 'class Deep {}\n');
    const { vscode } = createVscodeShim({ projectRoot: root });
    const found = await vscode.workspace.findFiles('**/Deep.java', null, 10);
    check('a file 20 directories down is found', found.length === 1 && found[0].fsPath === path.join(deep, 'Deep.java'),
        found.map(u => u.fsPath));

    section('workspace.findFiles excludes as VS Code (no directory skipped on its own)');
    for (const dir of ['out', 'dist', 'node_modules', '.vscode', 'coverage', '.git']) {
        fs.mkdirSync(path.join(root, dir, 'x'), { recursive: true });
        fs.writeFileSync(path.join(root, dir, 'x', 'Hit.java'), '');
    }
    const rels = list => list.map(u => path.relative(root, u.fsPath).split(path.sep).join('/')).sort();
    const none = rels(await vscode.workspace.findFiles('**/Hit.java', null));
    check('exclude null: every directory is searched (out, dist, node_modules, .vscode, coverage, .git)',
        JSON.stringify(none) === JSON.stringify(['.git/x/Hit.java', '.vscode/x/Hit.java', 'coverage/x/Hit.java', 'dist/x/Hit.java', 'node_modules/x/Hit.java', 'out/x/Hit.java']), none);
    const dflt = rels(await vscode.workspace.findFiles('**/Hit.java'));
    check('exclude undefined: only files.exclude (.git) is left out',
        JSON.stringify(dflt) === JSON.stringify(['.vscode/x/Hit.java', 'coverage/x/Hit.java', 'dist/x/Hit.java', 'node_modules/x/Hit.java', 'out/x/Hit.java']), dflt);
    const glob = rels(await vscode.workspace.findFiles('**/Hit.java', '**/node_modules/**'));
    check('exclude glob: only that glob is left out',
        JSON.stringify(glob) === JSON.stringify(['.git/x/Hit.java', '.vscode/x/Hit.java', 'coverage/x/Hit.java', 'dist/x/Hit.java', 'out/x/Hit.java']), glob);
    const many = path.join(root, 'many');
    fs.mkdirSync(many);
    for (let i = 0; i < 1100; i++) { fs.writeFileSync(path.join(many, `M${i}.java`), ''); }
    check('maxResults omitted: no limit (1100 files)', (await vscode.workspace.findFiles('many/*.java')).length === 1100);
    check('maxResults given: that many', (await vscode.workspace.findFiles('many/*.java', null, 10)).length === 10);
    fs.rmSync(root, { recursive: true, force: true });
}

// --- configuration layering (.vscode/settings.json compatibility) ----------
function testConfig() {
    section('configuration: .vscode/settings.json is honoured');

    const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'cc-config-'));
    const repo = path.join(tmp, 'repo');
    const module_ = path.join(repo, 'moduleA');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.vscode'), { recursive: true });
    fs.mkdirSync(path.join(module_, '.vscode'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.vscode', 'settings.json'), JSON.stringify({
        'callcanvas.jumpToCallTargetKey': 'shift+b',
        'callcanvas.windowWidth': 600,
        'javaCallHierarchy.languageLevel': 'JAVA_17'
    }));
    // JSONC: comments and a trailing comma, plus a URL that must survive
    fs.writeFileSync(path.join(module_, '.vscode', 'settings.json'), `{
    // nearest file wins
    "callcanvas.windowWidth": 900, /* inline */
    "javaCallHierarchy.javaPath": "http://example.com//jdk",
}`);

    const store = new ConfigStore([], module_, {});
    const callcanvas = store.section('callcanvas');
    const java = store.section('javaCallHierarchy');
    check('ancestor .vscode/settings.json is read (repo root)',
        callcanvas.get('jumpToCallTargetKey', 'f12') === 'shift+b',
        callcanvas.get('jumpToCallTargetKey', 'f12'));
    check('the nearest .vscode/settings.json wins',
        callcanvas.get('windowWidth', 0) === 900, String(callcanvas.get('windowWidth', 0)));
    check('JSONC comments and trailing commas are tolerated',
        java.get('javaPath', '') === 'http://example.com//jdk', java.get('javaPath', ''));
    check('ancestor values still apply where the nearest file is silent',
        java.get('languageLevel', '') === 'JAVA_17', String(java.get('languageLevel', '')));

    const overridden = new ConfigStore([], module_, { 'callcanvas.windowWidth': 123 });
    check('--set overrides .vscode/settings.json',
        overridden.section('callcanvas').get('windowWidth', 0) === 123);

    check('a URL in a value is not mistaken for a comment',
        stripJsonComments('{"u": "http://a//b"}').includes('http://a//b'));

    fs.rmSync(tmp, { recursive: true, force: true });
}

/**
 * The project root handed to the extensions is also their workspace boundary: they
 * only walk up that far, so a submodule as root hides every other module and
 * cross-module calls resolve to nothing.
 */
function testMultiModuleRoot() {
    section('multi-module: the project root is the root of the build');
    const cases = [
        // Explicit aggregators.
        ['sample-project/sample-maven-multi-module/module-app', 'sample-project/sample-maven-multi-module'],
        ['sample-project/sample-multi-module-app/module-service', 'sample-project/sample-multi-module-app'],
        // No aggregator file: the modules name each other in their poms.
        ['sample-project/sample-cross-module-app/module-front', 'sample-project/sample-cross-module-app'],
        ['sample-project/sample-cross-module-app/module-core', 'sample-project/sample-cross-module-app'],
        // Unrelated projects that merely share a parent directory stay separate —
        // grouping them would analyse and index everything beside them.
        ['sample-project/spring-petclinic', 'sample-project/spring-petclinic'],
        ['sample-project/sample-app', 'sample-project/sample-app'],
        ['sample-project/large-ecommerce-app', 'sample-project/large-ecommerce-app'],
        // A package.json project has no modules to widen to.
        ['sample-project/sample-nextjs', 'sample-project/sample-nextjs'],
        // A project directly under the repository root keeps its own root.
        ['sample-app', 'sample-app']
    ];
    for (const [from, expected] of cases) {
        const start = path.join(REPO_ROOT, from);
        if (!fs.existsSync(start)) {
            console.log(`  SKIP ${from} (not in this checkout)`);
            continue;
        }
        const got = detectProjectRoot(start);
        check(`${from} -> ${expected}`, got === path.join(REPO_ROOT, expected), got);
    }
}

// --- the browser-side bridge, run on a minimal DOM stub --------------------
// A block comment that spans two lines: highlighting line by line would break it.
const FILE_TEXT = '/* a\nb */ int x;';
const HIGHLIGHTED = '<span class="hljs-comment">/* a\nb */</span> <span class="hljs-keyword">int</span> x;';

function loadBridge(settings, options = {}) {
    const handlers = [];
    let lastBadge = null;
    const appended = [];
    const calls = { jumpBack: 0, toasts: [], fetched: [], dispatched: [] };
    const element = () => {
        const node = {
            style: {},
            children: [],
            textContent: '',
            listeners: {},
            className: '',
            innerHTML: null,
            scrollIntoView() {},
            setAttribute(name, value) {
                // Mirror the browser enough that reading node.style.* back works.
                if (name === 'style') {
                    String(value).split(';').forEach(decl => {
                        const [prop, val] = decl.split(':');
                        if (prop && val) { node.style[prop.trim()] = val.trim(); }
                    });
                }
            },
            appendChild(child) {
                node.children.push(child);
                if (child && typeof child === 'object') { child.parentNode = node; }
                return child;
            },
            removeChild() {},
            addEventListener(type, fn) { node.listeners[type] = fn; },
            click() {
                if (node.listeners.click) {
                    node.listeners.click({ preventDefault() {} });
                }
            },
            parentNode: null
        };
        return node;
    };

    const sandbox = {
        console,
        setTimeout,
        clearTimeout,
        setInterval: () => 0,
        clearInterval: () => {},
        fetch: (u, init) => {
            calls.fetched.push(u);
            if (String(u).includes('/api/file')) {
                // Echo the requested path back, like the host does.
                const asked = decodeURIComponent((String(u).match(/[?&]p=([^&]*)/) || [])[1] || 'src/A.java');
                return Promise.resolve({
                    json: () => Promise.resolve({
                        ok: true,
                        path: '/abs/' + asked,
                        relPath: asked,
                        line: 2,
                        text: options.fileText !== undefined ? options.fileText : FILE_TEXT
                    })
                });
            }
            return Promise.resolve({ json: () => Promise.resolve({ canvases: [] }) });
        },
        EventSource: function () {
            this.close = () => {};
            this.readyState = 1;
        },
        sessionStorage: { getItem: () => null, setItem: () => {} },
        location: { reload: () => {} },
        innerWidth: 1400,
        KeyboardEvent: function (type, init) {
            Object.assign(this, { type: type }, init || {});
        },
        document: {
            readyState: 'complete',
            addEventListener: (type, fn, capture) => handlers.push({ type, fn, capture }),
            // Selection state the close key looks at.
            querySelector: (sel) => (options.selected && options.selected.includes(sel)
                ? { sel }
                : null),
            createElement: element,
            createTextNode: (text) => ({ text }),
            documentElement: {
                appendChild(node) { lastBadge = node; appended.push(node); return node; },
                dispatchEvent(event) { calls.dispatched.push(event); return true; }
            },
            body: {
                tagName: 'BODY',
                appendChild(node) { lastBadge = node; appended.push(node); return node; },
                dispatchEvent(event) { calls.dispatched.push(event); return true; }
            },
            getElementById: () => null
        }
    };
    sandbox.window = sandbox;
    sandbox.__CALLCANVAS_BRIDGE__ = {
        token: 't', canvasId: 'c1', follow: true, permalink: 'p', listUrl: 'l', settings
    };
    // Mirrors the viewer's custom highlight.js bundle: java/javascript/typescript/xml
    // plus plaintext, and a value whose spans straddle a newline.
    sandbox.hljs = {
        getLanguage: (lang) => ['java', 'javascript', 'typescript', 'xml', 'plaintext'].includes(lang),
        highlight: (text, options) => {
            calls.highlighted = { length: String(text).length, language: options && options.language };
            return { value: HIGHLIGHTED };
        }
    };
    sandbox.jumpBack = () => { calls.jumpBack++; };
    if (options.realHljs) {
        // Load the viewer's own highlight.js bundle instead of the stub.
        delete sandbox.hljs;
        vm.createContext(sandbox);
        vm.runInContext(fs.readFileSync(options.realHljs, 'utf8'), sandbox);
    }
    sandbox.showToast = (text) => { calls.toasts.push(text); };
    sandbox.addEventListener = () => {};

    if (!vm.isContext(sandbox)) {
        vm.createContext(sandbox);
    }
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'bridge.client.js'), 'utf8'), sandbox);

    const keydown = handlers.find(h => h.type === 'keydown');
    /** Click every element that has a click handler (the switcher toggle). */
    const clickAll = (node, depth = 0) => {
        if (!node || depth > 4) { return; }
        if (node.listeners && node.listeners.click) { node.click(); }
        (node.children || []).forEach(child => clickAll(child, depth + 1));
    };
    const press = (event) => {
        let prevented = false;
        keydown.fn(Object.assign({
            target: { tagName: 'BODY' },
            preventDefault: () => { prevented = true; },
            stopPropagation: () => {}
        }, event));
        return prevented;
    };
    const dblclickHandler = handlers.find(h => h.type === 'dblclick');
    const dblclick = (target) => {
        dblclickHandler.fn(Object.assign({ target }, { target }));
    };
    /** Every node with a non-null innerHTML, i.e. the highlighted code cells. */
    const highlightedCells = () => {
        const out = [];
        const walk = (node, depth = 0) => {
            if (!node || depth > 8) { return; }
            if (typeof node.innerHTML === 'string') { out.push(node); }
            (node.children || []).forEach(child => walk(child, depth + 1));
        };
        appended.forEach(node => walk(node));
        return out;
    };
    const panelBody = () => {
        for (const node of appended) {
            const found = (node.children || []).find(c => c.className === 'code-area');
            if (found) { return found; }
        }
        return null;
    };
    return {
        sandbox, calls, keydown, press, clickAll, dblclick,
        badge: () => lastBadge, highlightedCells, panelBody
    };
}

function testBridgeKeys() {
    section('browser bridge: jump-back key (alt+left conflicts with the browser)');

    const bridge = loadBridge({ jumpBackKey: 'shift+o', interceptBrowserBack: true });
    check('the bridge registers a keydown handler in capture phase',
        !!bridge.keydown && bridge.keydown.capture === true);
    check('viewer.js keeps owning the vscode API surface',
        typeof bridge.sandbox.acquireVsCodeApi === 'function');
    bridge.clickAll(bridge.badge());
    check('opening the canvas switcher asks the host for the canvas list',
        bridge.calls.fetched.some(u => String(u).startsWith('/api/canvases')),
        bridge.calls.fetched.join(' '));

    let prevented = bridge.press({ key: 'O', shiftKey: true });
    check('shift+o calls jumpBack()', bridge.calls.jumpBack === 1);
    check('shift+o is prevented from reaching the page', prevented === true);

    prevented = bridge.press({ key: 'ArrowLeft', altKey: true });
    check('alt+left still works (VS Code parity)', bridge.calls.jumpBack === 2);
    check('alt+left no longer navigates the browser back', prevented === true);

    bridge.press({ key: 'ArrowLeft', metaKey: true });
    check('cmd+left (macOS Back) is intercepted too', bridge.calls.jumpBack === 3);

    bridge.press({ key: 'x' });
    check('an unrelated key is ignored', bridge.calls.jumpBack === 3);

    bridge.press({ key: 'O', shiftKey: true, target: { tagName: 'TEXTAREA' } });
    check('typing in a textarea is not hijacked', bridge.calls.jumpBack === 3);
    bridge.press({ key: 'O', shiftKey: true, target: { tagName: 'DIV', isContentEditable: true } });
    check('contenteditable is not hijacked', bridge.calls.jumpBack === 3);

    section('browser bridge: file panel (default = the browser leaves Neovim alone)');
    const fileBridge = loadBridge({});
    const api = fileBridge.sandbox.acquireVsCodeApi();
    api.postMessage({ command: 'openFile', filePath: 'src/A.java', line: 12 });
    check('openFile asks the host for the file text',
        fileBridge.calls.fetched.some(u => String(u).includes('/api/file') && u.includes('src%2FA.java')),
        fileBridge.calls.fetched.join(' '));
    check('openFile does NOT touch Neovim by default',
        !fileBridge.calls.fetched.some(u => String(u).startsWith('/api/message')),
        fileBridge.calls.fetched.join(' '));

    const withJump = loadBridge({ nvimJump: true });
    withJump.sandbox.acquireVsCodeApi().postMessage({ command: 'openFile', filePath: 'src/A.java', line: 3 });
    check('nvimJump=true also forwards the jump to the host',
        withJump.calls.fetched.some(u => String(u).startsWith('/api/message'))
        && withJump.calls.fetched.some(u => String(u).includes('/api/file')),
        withJump.calls.fetched.join(' '));

    // The whole title bar must respond, not just the .file-path text.
    const barBridge = loadBridge({});
    const pathEl = {
        getAttribute: (name) => ({ 'data-filepath': 'src/B.java', 'data-line': '42' }[name])
    };
    const titleBar = { querySelector: () => pathEl };
    barBridge.dblclick({
        closest: (sel) => (sel === '.title-bar' ? titleBar : null),
        target: null
    });
    check('a double-click anywhere on the title bar opens the file',
        barBridge.calls.fetched.some(u => String(u).includes('/api/file') && u.includes('src%2FB.java')),
        barBridge.calls.fetched.join(' '));
    const onPathText = loadBridge({});
    onPathText.dblclick({
        closest: (sel) => (sel === '.file-path' ? pathEl : (sel === '.title-bar' ? titleBar : null))
    });
    // (the badge asks for the live change set state on load — not a double-click)
    const fileFetches = onPathText.calls.fetched.filter(u => !String(u).startsWith('/api/live/status'));
    check('viewer.js keeps owning the .file-path double-click (no double fire)',
        fileFetches.length === 0, fileFetches.join(' '));

    const custom = loadBridge({ jumpBackKey: 'shift+u', interceptBrowserBack: false });
    custom.press({ key: 'U', shiftKey: true });
    check('a configured key is honoured', custom.calls.jumpBack === 1);
    const notPrevented = custom.press({ key: 'ArrowLeft', altKey: true });
    check('interceptBrowserBack=false leaves the browser Back alone',
        custom.calls.jumpBack === 1 && notPrevented === false);
}

async function testFilePanelRendering() {
    section('browser bridge: file panel syntax highlighting');
    const bridge = loadBridge({});
    bridge.sandbox.acquireVsCodeApi().postMessage({ command: 'openFile', filePath: 'src/A.java', line: 2 });
    await new Promise(resolve => setTimeout(resolve, 10));

    check('the panel body reuses the viewer .code-area class (so viewer.css colours apply)',
        !!bridge.panelBody(), 'no .code-area element');
    check('the whole file is highlighted in one pass (not line by line)',
        bridge.calls.highlighted && bridge.calls.highlighted.length === FILE_TEXT.length,
        JSON.stringify(bridge.calls.highlighted));
    check('the language is resolved from the extension',
        bridge.calls.highlighted && bridge.calls.highlighted.language === 'java',
        String(bridge.calls.highlighted && bridge.calls.highlighted.language));

    const cells = bridge.highlightedCells().filter(c => c.innerHTML);
    check('every source line got highlighted HTML', cells.length === 2, String(cells.length));
    check('a span straddling a newline is closed on line 1',
        cells[0] && cells[0].innerHTML === '<span class="hljs-comment">/* a</span>',
        cells[0] && cells[0].innerHTML);
    check('…and reopened on line 2',
        cells[1] && cells[1].innerHTML.startsWith('<span class="hljs-comment">b */</span>')
        && cells[1].innerHTML.includes('hljs-keyword'),
        cells[1] && cells[1].innerHTML);

    // End-to-end with the viewer's real highlight.js bundle and a real source file.
    const hljsBundle = path.join(REPO_ROOT, 'vscode-callcanvas-viewer', 'media', 'highlight.min.js');
    const realSource = path.join(REPO_ROOT, 'sample-app/src/main/java/com/example/demo/service/TodoService.java');
    if (fs.existsSync(hljsBundle) && fs.existsSync(realSource)) {
        const sourceText = fs.readFileSync(realSource, 'utf8');
        const real = loadBridge({}, { realHljs: hljsBundle, fileText: sourceText });
        check('the real highlight.js bundle loads in the page context',
            typeof real.sandbox.hljs === 'object' && !!real.sandbox.hljs.highlight);
        real.sandbox.acquireVsCodeApi().postMessage({
            command: 'openFile', filePath: 'src/main/java/com/example/demo/service/TodoService.java', line: 34
        });
        await new Promise(resolve => setTimeout(resolve, 50));
        const realCells = real.highlightedCells().filter(c => typeof c.innerHTML === 'string');
        const expectedLines = sourceText.split(/\r?\n/).length;
        check('a real Java file highlights every line',
            realCells.length === expectedLines, `${realCells.length} vs ${expectedLines}`);
        const joined = realCells.map(c => c.innerHTML).join('\n');
        check('real output carries hljs token classes',
            /hljs-keyword/.test(joined) && /hljs-comment/.test(joined),
            joined.slice(0, 120));
        // The sample file has no Javadoc block, so exercise a multi-line comment
        // explicitly against the real grammar.
        const javadoc = [
            '/**',
            ' * first line',
            ' * second line',
            ' */',
            'public class A {}'
        ].join('\n');
        const blockBridge = loadBridge({}, { realHljs: hljsBundle, fileText: javadoc });
        blockBridge.sandbox.acquireVsCodeApi().postMessage({
            command: 'openFile', filePath: 'A.java', line: 1
        });
        await new Promise(resolve => setTimeout(resolve, 20));
        const blockCells = blockBridge.highlightedCells().filter(c => typeof c.innerHTML === 'string');
        const commentLines = blockCells.filter(c => /hljs-comment/.test(c.innerHTML)).length;
        check('a multi-line comment keeps its colour on every one of its lines',
            commentLines === 4, `${commentLines}/4 lines`);
        check('code after the comment is highlighted as code, not comment',
            blockCells[4] && /hljs-keyword/.test(blockCells[4].innerHTML)
            && !/hljs-comment/.test(blockCells[4].innerHTML),
            blockCells[4] && blockCells[4].innerHTML);
    } else {
        check('real highlight.js fixture available', false, 'bundle or sample source missing');
    }

    // Unknown extension -> plaintext, never a thrown-away render.
    const plain = loadBridge({});
    plain.sandbox.acquireVsCodeApi().postMessage({ command: 'openFile', filePath: 'notes.rb', line: 1 });
    await new Promise(resolve => setTimeout(resolve, 10));
    check('an unregistered language falls back to plaintext',
        plain.calls.highlighted && plain.calls.highlighted.language === 'plaintext',
        String(plain.calls.highlighted && plain.calls.highlighted.language));
}

async function testCloseKey() {
    section('browser bridge: close key (ctrl+w is reserved by the browser)');

    // 1) the file panel is in front -> close that
    const withPanel = loadBridge({});
    withPanel.sandbox.acquireVsCodeApi().postMessage({ command: 'openFile', filePath: 'src/A.java', line: 1 });
    await new Promise(resolve => setTimeout(resolve, 10));
    const panel = withPanel.panelBody() && withPanel.panelBody().parentNode;
    check('the file panel is open before the key press',
        !!panel && panel.style.display === 'flex', panel && panel.style.display);

    const prevented = withPanel.press({ key: 'W', shiftKey: true });
    check('shift+w is captured (and kept from reaching the page)', prevented === true);
    check('shift+w closes the file panel',
        panel.style.display === 'none', panel.style.display);
    check('no Delete was sent while the panel was open',
        withPanel.calls.dispatched.length === 0,
        JSON.stringify(withPanel.calls.dispatched.map(e => e.key)));

    // Pressing it again with the panel closed and nothing selected falls through to
    // the canvas, which has nothing to close either -> a hint.
    withPanel.press({ key: 'W', shiftKey: true });
    check('a second shift+w falls through to the canvas',
        withPanel.calls.toasts.some(t => /閉じるもの/.test(t)),
        withPanel.calls.toasts.join(' | '));

    // 2) no panel, a window is selected -> viewer.js's own Delete path
    const selected = loadBridge({}, { selected: ['.code-window.selected'] });
    selected.press({ key: 'W', shiftKey: true });
    check('shift+w deletes the selected window through viewer.js',
        selected.calls.dispatched.some(e => e.key === 'Delete' && e.bubbles === true),
        JSON.stringify(selected.calls.dispatched.map(e => e.key)));

    // 3) nothing to close -> a hint, not a silent no-op
    const empty = loadBridge({});
    empty.press({ key: 'W', shiftKey: true });
    check('with nothing to close the user gets a hint',
        empty.calls.toasts.some(t => /閉じるもの/.test(t)), empty.calls.toasts.join(' | '));
    check('and nothing is deleted', empty.calls.dispatched.length === 0);

    // 4) configurable
    const custom = loadBridge({ closeKey: 'shift+q' }, { selected: ['.code-window.selected'] });
    custom.press({ key: 'Q', shiftKey: true });
    check('the close key is configurable',
        custom.calls.dispatched.some(e => e.key === 'Delete'));
    custom.press({ key: 'W', shiftKey: true });
    check('the default key is not also bound when overridden',
        custom.calls.dispatched.length === 1, String(custom.calls.dispatched.length));

    // 5) typing is never hijacked
    const typing = loadBridge({}, { selected: ['.code-window.selected'] });
    typing.press({ key: 'W', shiftKey: true, target: { tagName: 'INPUT' } });
    check('typing shift+w in a field does not close anything',
        typing.calls.dispatched.length === 0 && typing.calls.toasts.length === 0);
}

async function main() {
    testGlob();
    await testFindFilesDepth();
    testConfig();
    testMultiModuleRoot();
    testBridgeKeys();
    testSavedCanvasData();
    await testFilePanelRendering();
    await testCloseKey();
    await testBuildIndexCliFailure();
    testQuickPickLines();
    await testChangeSetCli();
    await testCollectionCli();
    await testLiveChangeSet();
    await testInstallHook();
    await testIndexHook();
    await testCommentCli();
    await testHighlightCli();
    await testNoteCli();
    await testEvidenceCli();
    await testCsharpHost();

    if (!fs.existsSync(TARGET_FILE)) {
        console.log(`\nSKIP host tests: ${TARGET_FILE} not found`);
        return;
    }

    section('start the host');
    await stopExistingHost();
    const projectRoot = detectProjectRoot(TARGET_FILE);
    console.log(`  project root: ${projectRoot}`);
    const host = new CallCanvasHost({
        projectRoot,
        nvimAddress: null,
        bindHost: '127.0.0.1',
        port: 0,
        idleTimeoutMs: 0,
        settings: {},
        verbose: !!process.env.CALLCANVAS_TEST_VERBOSE
    });
    const listening = await host.start();
    const base = `http://127.0.0.1:${listening.port}`;
    const token = listening.token;
    check('extensions activated', host.activation.activated.length === 5,
        `activated=${host.activation.activated.length} missing=${host.activation.missing.join(',')}`);

    // Before any browser attaches: a QuickPick ("which project?" when the call index
    // is built with no Java file open) must be put to Neovim. Answering it silently
    // means minutes spent indexing whichever project happened to be first.
    section('a QuickPick is put to Neovim');
    const realNvim = host.nvim;
    let asked = null;
    host.nvim = {
        available: true,
        select: async (prompt, items) => { asked = { prompt, items }; return 1; }
    };
    const chosen = await host.requestUi('pick', { items: ['app', 'sample-app'], placeHolder: 'which?' }, () => 0);
    check('the choice comes from Neovim, not from the fallback', chosen === 1, String(chosen));
    check('Neovim is given the items and the prompt',
        asked && asked.items.length === 2 && asked.prompt === 'which?', JSON.stringify(asked));
    host.nvim = { available: true, select: async () => -2 };
    check('cancelling in Neovim answers with nothing',
        (await host.requestUi('pick', { items: ['a'], placeHolder: 'p' }, () => 0)) === null);
    host.nvim = { available: true, select: async () => -1 };
    check('with nobody to ask (headless) the fallback decides',
        (await host.requestUi('pick', { items: ['a'], placeHolder: 'p' }, () => 0)) === 0);

    // The background index build (started by an analysis that finds no index) outlives
    // the analysis and reports only to an output channel, so Neovim has to be told
    // about it or the user sees one notification and then silence.
    section('long-running work is pushed to Neovim as progress');
    const pushed = [];
    host.nvim = { available: true, progress: async (text, active) => { pushed.push({ text, active }); } };
    host.lastProgressText = null;
    host.lastProgressAt = 0;

    await host.shim.vscode.window.withProgress({ title: 'Analyzing...' }, async (progress) => {
        progress.report({ message: 'Resolving method...' });
    });
    check('withProgress reaches Neovim, not only the browser',
        pushed.some(p => p.text === 'Analyzing...' && p.active === true)
            && pushed.some(p => p.text === 'Resolving method...'),
        JSON.stringify(pushed));
    check('the line goes away when the work ends',
        pushed[pushed.length - 1].active === false && pushed[pushed.length - 1].text === '',
        JSON.stringify(pushed[pushed.length - 1]));
    check('nothing is left running', host.workDepth === 0, String(host.workDepth));

    // The line is shown while something actually runs, and several things overlap: the
    // index build is started by an analysis and outlives it, so only the last one may
    // take the line down.
    pushed.length = 0;
    host.lastProgressText = null;
    host.beginWork('analyzing Foo.java:31');
    host.onOutput('Java Call Hierarchy', '[Auto-Index] Building index for: /tmp/x');
    await host.shim.vscode.window.withProgress({ title: 'Analyzing Foo#bar...' }, async () => {});
    check('a nested activity ending does not take the line down',
        !pushed.some(p => p.active === false), JSON.stringify(pushed));
    host.endWork();                                    // the analysis returns
    check('the line stays up for the index build that outlived it',
        !pushed.some(p => p.active === false) && host.workDepth === 1, String(host.workDepth));
    host.onOutput('Java Call Hierarchy', '[Auto-Index] Index built successfully in 900ms');
    check('the last activity clears it, with its outcome',
        pushed[pushed.length - 1].active === false
            && pushed[pushed.length - 1].text === 'call index built',
        JSON.stringify(pushed[pushed.length - 1]));
    check('no work left', host.workDepth === 0, String(host.workDepth));

    pushed.length = 0;
    host.lastProgressText = null;
    host.onOutput('Java Call Hierarchy', '[Auto-Index] Building index for: /tmp/x');
    host.onOutput('Java Call Hierarchy', '[Auto-Index] Command: java -jar ...');
    host.onOutput('Java Call Hierarchy', '[Auto-Index] [INFO] Found 22 Java files');
    host.onOutput('Java Call Hierarchy', 'Analyzing com.example.Foo#bar');
    check('the index build start is shown',
        pushed[0] && pushed[0].text === 'building the call index' && pushed[0].active === true,
        JSON.stringify(pushed[0]));
    check('the analyzer\'s own progress is shown',
        pushed.some(p => /Found 22 Java files/.test(p.text) && p.active === true),
        JSON.stringify(pushed));
    check('noisy and unrelated output lines are not',
        !pushed.some(p => /Command:|Analyzing com\.example/.test(p.text)), JSON.stringify(pushed));

    pushed.length = 0;
    host.onOutput('Java Call Hierarchy', '[Auto-Index] Error: spawn java ENOENT');
    host.onOutput('Java Call Hierarchy', '[Auto-Index] Failed after 12ms');
    check('a failed build says so and clears the line once',
        pushed.length === 1 && pushed[0].active === false && /failed/.test(pushed[0].text),
        JSON.stringify(pushed));
    check('no work left after a failure', host.workDepth === 0, String(host.workDepth));

    // Output lines that arrive with no build running (a stale log line) must not put a
    // line on screen that nothing will ever take down.
    pushed.length = 0;
    host.onOutput('Java Call Hierarchy', '[Auto-Index] [INFO] Found 22 Java files');
    check('progress without a running build is ignored', pushed.length === 0,
        JSON.stringify(pushed));

    // One `nvim --remote-expr` process per call, so repeats of the same line are dropped.
    pushed.length = 0;
    host.lastProgressText = null;
    host.nvimProgress('same text', true);
    host.nvimProgress('same text', true);
    check('the same line is not re-sent', pushed.length === 1, String(pushed.length));

    host.nvim = realNvim;

    let stream;
    try {
        section(`analyze ${path.basename(TARGET_FILE)}:${TARGET_LINE} from the caret`);
        const opened = await host.open({ file: TARGET_FILE, line: TARGET_LINE });
        check('open() succeeded', opened.ok === true, opened.error);

        const page = await get(base, `/?t=${token}`);
        check('page served', page.status === 200);
        const data = extractInitialData(page.body);
        check('canvas has windows', !!data && data.windows.length > 1,
            data ? `windows=${data.windows.length}` : 'no initialData');
        check('bridge injected before viewer.js',
            page.body.indexOf('bridge.js') < page.body.indexOf('viewer.js'));
        check('webview CSP replaced with a server-mode CSP',
            page.body.includes("connect-src 'self'"));
        check('assets are routed through the host',
            page.body.includes('/asset?t='));
        // The repo's .vscode/settings.json sets this; the viewer page must carry it.
        const configuredKey = new ConfigStore([], projectRoot, {})
            .section('callcanvas').get('jumpToCallTargetKey', 'f12');
        check('the page carries the configured jump key',
            page.body.includes(`jumpToCallTargetKey: ${JSON.stringify(configuredKey)}`),
            configuredKey);
        check('the page tells the browser that Neovim driving is off by default',
            /"nvimJump":false/.test(page.body), (page.body.match(/"nvimJump":[a-z]+/) || [''])[0]);
        check('the page carries a browser-safe jump-back key',
            /"jumpBackKey":"[^"]+"/.test(page.body) && !/"jumpBackKey":"alt\+left"/.test(page.body),
            (page.body.match(/"jumpBackKey":"[^"]+"/) || [''])[0]);

        const rootWindow = data.windows[0];
        check('root window is the analyzed method',
            rootWindow.displayName.replace(/\s+/g, '').includes('TodoService#search'),
            rootWindow.displayName);

        section('a caret with no method is reported as an error');
        const noMethod = await host.open({ file: TARGET_FILE, line: 1 });
        check('open() on the package declaration fails',
            noMethod.ok === false && /cursor position/i.test(noMethod.error || ''),
            JSON.stringify(noMethod));
        const stillServed = await get(base, `/?t=${token}`);
        check('the previous canvas is still served', stillServed.status === 200);

        section('token / path guards');
        check('bad token rejected', (await get(base, '/?t=nope')).status === 403);
        check('asset outside the extension dirs rejected',
            (await get(base, `/asset?t=${token}&p=${encodeURIComponent('/etc/passwd')}`)).status === 403);

        section('browser -> host: postMessage bridge');
        const firstCanvasId = opened.canvasId;
        check('open() reports a canvas id', !!firstCanvasId, JSON.stringify(opened));
        stream = new EventStream(base, token, firstCanvasId, true);
        await new Promise(resolve => setTimeout(resolve, 300));

        // Width dialog: host asks the browser, browser answers, host applies.
        const widthUi = stream.wait(e => e.kind === 'ui' && e.type === 'input');
        await post(base, token, '/api/message', {
            message: { command: 'showWidthInputDialog', currentWidth: 600 },
            canvasId: firstCanvasId
        });
        const uiEvent = await widthUi;
        check('host asked the browser for a width', uiEvent.type === 'input');
        const applied = stream.wait(e => e.kind === 'post' && e.message.command === 'applyWidth');
        await post(base, token, '/api/ui-reply', { id: uiEvent.id, value: '820' });
        const appliedEvent = await applied;
        check('width came back to the canvas', appliedEvent.message.width === 820,
            JSON.stringify(appliedEvent.message));

        // Next-level analysis: browser asks, the JAR runs, the result is merged back.
        // `code` is a plain string in CLI output and an array of {line, content}
        // once the viewer has normalised it — accept both.
        const codeText = (w) => (Array.isArray(w.code)
            ? w.code.map(l => l.content).join('\n')
            : String(w.code || ''));
        const codeStart = (w) => (Array.isArray(w.code) && w.code.length > 0
            ? w.code[0].line
            : (w.startLine || 1));
        const callee = data.windows.find(w => w.id !== rootWindow.id
            && w.filePath && w.filePath.endsWith('.java')
            && codeText(w).length > 0);
        if (callee) {
            const merged = stream.wait(e => e.kind === 'post' && e.message.command === 'mergeCallCanvasData');
            await post(base, token, '/api/message', {
                canvasId: firstCanvasId,
                message: {
                    command: 'analyzeNextLevel',
                    windowData: {
                        id: callee.id,
                        displayName: callee.displayName,
                        filePath: callee.filePath,
                        code: codeText(callee),
                        startLine: codeStart(callee)
                    }
                }
            });
            const mergedEvent = await merged;
            check('analyzeNextLevel merged new windows',
                !!mergedEvent.message.data && mergedEvent.message.data.windows.length > 0,
                `target=${callee.displayName}`);
        } else {
            check('analyzeNextLevel target found', false, 'no callee window with code');
        }

        // saveData writes the canvas JSON the viewer was opened from.
        section('/api/file: the in-page file viewer');
        const fileApi = await get(base,
            `/api/file?t=${token}&p=${encodeURIComponent('src/main/java/com/example/demo/service/TodoService.java')}&line=34`);
        const filePayload = JSON.parse(fileApi.body);
        check('a relative path (what the viewer sends) resolves',
            fileApi.status === 200 && filePayload.ok === true, fileApi.body.slice(0, 120));
        check('the whole file comes back',
            filePayload.text.split('\n').length > 100,
            String(filePayload.text.split('\n').length));
        check('the requested line is reported', filePayload.line === 34);
        for (const bad of ['/etc/passwd', '../../../etc/passwd', 'src/../../../etc/passwd']) {
            const denied = await get(base, `/api/file?t=${token}&p=${encodeURIComponent(bad)}`);
            check(`a path outside the project is refused (${bad})`, denied.status === 404,
                String(denied.status));
        }
        check('/api/file needs the token',
            (await get(base, '/api/file?p=src/x.java')).status === 403);

        section('an editor open request goes to the browser, not to Neovim');
        // callcanvas.nvimJump is off by default, so "open this file" must come back as
        // a show-file event instead of poking an editor nobody is looking at.
        const shown = stream.wait(e => e.kind === 'show-file');
        await post(base, token, '/api/message', {
            canvasId: firstCanvasId,
            message: {
                command: 'openFile',
                filePath: 'src/main/java/com/example/demo/service/TodoService.java',
                line: 34
            }
        });
        const shownEvent = await shown;
        check('the host asks the browser to show the file',
            /TodoService\.java$/.test(shownEvent.path) && shownEvent.line === 34,
            JSON.stringify(shownEvent));
        check('no Neovim error toast is produced',
            !stream.events.some(e => e.kind === 'toast' && /ジャンプ/.test(e.text || '')),
            JSON.stringify(stream.events.filter(e => e.kind === 'toast').map(e => e.text)));

        section('the first visit uses a short, typable URL');
        const shortUrl = opened.shortUrl;
        check('open() returns a short unlock URL', !!shortUrl, String(shortUrl));
        check('it is short enough to type', shortUrl.length <= 50, `${shortUrl} (${shortUrl.length})`);
        check('it is much shorter than the tokened permalink',
            shortUrl.length < opened.permalink.length - 20,
            `${shortUrl.length} vs ${opened.permalink.length}`);
        const unlockPath = new (require('url').URL)(shortUrl).pathname;
        const unlocked = await get(base, unlockPath);
        check('it redirects to its canvas',
            unlocked.status === 302 && unlocked.headers.location === `/c/${opened.canvasId}`,
            `${unlocked.status} -> ${unlocked.headers.location}`);
        const setCookie = String(unlocked.headers['set-cookie'] || '');
        check('it sets the auth cookie', /cc_token=/.test(setCookie) && /HttpOnly/.test(setCookie));
        // Reusable on purpose: browsers prefetch address-bar URLs, and people paste
        // a link they copied earlier.
        check('the same link still works on a second visit',
            (await get(base, unlockPath)).status === 302);
        check('the short link identifies this canvas (so a new tab is a 2nd canvas)',
            unlockPath.endsWith('/' + opened.canvasId), unlockPath);
        const reMinted = (await post(base, token, '/api/open', { file: TARGET_FILE, line: TARGET_LINE })).body;
        check('re-analysing the same canvas keeps the same link',
            reMinted.shortUrl === shortUrl, `${shortUrl} vs ${reMinted.shortUrl}`);
        check('a wrong key is rejected', (await get(base, '/k/deadbeef')).status === 403);
        check('an already-authorised browser is let through a stale link',
            (await get(base, '/k/deadbeef', { Cookie: `cc_token=${token}` })).status === 302);

        section('the URL stays bookmarkable (no copying on later runs)');
        check('token is persisted per project', persistentToken(projectRoot) === token);
        const pageAgain = await get(base, `/?t=${token}`);
        check('page sets the auth cookie',
            /cc_token=/.test(String(pageAgain.headers['set-cookie'] || '')),
            String(pageAgain.headers['set-cookie']));
        const viaCookie = await get(base, '/', { Cookie: `cc_token=${token}` });
        check('bare / works with the cookie', viaCookie.status === 200, `status=${viaCookie.status}`);
        const noAuth = await get(base, '/');
        check('bare / without the cookie is rejected', noAuth.status === 403, `status=${noAuth.status}`);
        const wrongCookie = await get(base, '/', { Cookie: 'cc_token=nope' });
        check('bare / with a wrong cookie is rejected', wrongCookie.status === 403);
        const assetCookieOnly = await get(base,
            `/asset?p=${encodeURIComponent(path.join(REPO_ROOT, 'vscode-callcanvas-viewer/media/viewer.css'))}`,
            { Cookie: `cc_token=${token}` });
        check('the cookie does not unlock non-page routes', assetCookieOnly.status === 403);

        section('re-analysing the same canvas refreshes it in place');
        const pinned = new EventStream(base, token, firstCanvasId, false);
        await new Promise(resolve => setTimeout(resolve, 200));
        const reloadedPinned = pinned.wait(e => e.kind === 'navigate');
        const reopened = await host.open({ file: TARGET_FILE, line: TARGET_LINE });
        check('same canvas id is reused', reopened.canvasId === firstCanvasId,
            `${firstCanvasId} -> ${reopened.canvasId}`);
        check('still a single canvas', reopened.canvasCount === 1, `count=${reopened.canvasCount}`);
        check('open() reports the attached tabs', reopened.clients >= 1, `clients=${reopened.clients}`);
        await reloadedPinned;
        check('the pinned tab was told to reload', true);

        section('a different method opens a SECOND canvas (both stay open)');
        const followNavigate = stream.wait(e => e.kind === 'navigate');
        const second = await host.open({ file: TARGET_FILE, line: SECOND_LINE });
        check('second open() succeeded', second.ok === true, second.error);
        check('a new canvas id was created', !!second.canvasId && second.canvasId !== firstCanvasId,
            `${firstCanvasId} vs ${second.canvasId}`);
        check('two canvases are open', second.canvasCount === 2, `count=${second.canvasCount}`);
        await followNavigate;
        check('the following tab (/) was told to reload', true);

        check('the second canvas has its own short link',
            !!second.shortUrl && second.shortUrl !== opened.shortUrl,
            `${opened.shortUrl} vs ${second.shortUrl}`);
        const secondUnlock = new (require('url').URL)(second.shortUrl).pathname;
        const landed = await get(base, secondUnlock);
        check('its short link redirects straight to that canvas',
            landed.status === 302 && landed.headers.location === `/c/${second.canvasId}`,
            `${landed.status} -> ${landed.headers.location}`);
        check('a pinned tab was told a new canvas appeared',
            pinned.events.some(e => e.kind === 'canvas-added' && e.id === second.canvasId),
            pinned.events.map(e => e.kind).join(','));

        const listing = await get(base, `/api/canvases?t=${token}`);
        const summaries = JSON.parse(listing.body).canvases;
        check('both canvases are listed', summaries.length === 2,
            summaries.map(c => c.title).join(' , '));
        check('the newest canvas is flagged',
            summaries.filter(c => c.latest).length === 1 && summaries.find(c => c.latest).id === second.canvasId);

        const firstPage = await get(base, `/c/${firstCanvasId}?t=${token}`);
        const secondPage = await get(base, `/c/${second.canvasId}?t=${token}`);
        check('the first canvas is still served at its permalink', firstPage.status === 200);
        check('the second canvas is served at its own permalink', secondPage.status === 200);
        const firstData = extractInitialData(firstPage.body);
        const secondData = extractInitialData(secondPage.body);
        check('the two permalinks show different canvases',
            !!firstData && !!secondData
            && firstData.windows[0].displayName !== secondData.windows[0].displayName,
            `${firstData && firstData.windows[0].displayName} / ${secondData && secondData.windows[0].displayName}`);
        check('/ shows the newest canvas',
            extractInitialData((await get(base, `/?t=${token}`)).body).windows[0].displayName
                === secondData.windows[0].displayName);
        check('canvas ids are derived from the JSON path (stable permalinks)',
            summaries.every(c => c.id === canvasIdFor(c.jsonPath)));
        check('the canvas list page renders',
            (await get(base, `/canvases?t=${token}`)).status === 200);
        check('every listed canvas carries a short link',
            summaries.every(c => /\/k\/[0-9a-f]+\//.test(c.shortUrl)),
            summaries.map(c => c.shortUrl).join(' '));
        check('an unknown canvas id 404s',
            (await get(base, `/c/deadbeef?t=${token}`)).status === 404);

        // callcanvas-comment skill: the canvas the browser is showing is the default target
        const latestJson = summaries.find(c => c.latest).jsonPath;
        const forAi = await runCli(['canvases', '--file', TARGET_FILE, '--json']);
        let aiList = null;
        try { aiList = JSON.parse(forAi.stdout).canvases; } catch { /* checked below */ }
        check('canvases (CLI) lists the open canvases first, the one the browser follows as latest',
            !!aiList && aiList[0].path === latestJson && aiList[0].open === true && aiList[0].latest === true
            && aiList.filter(c => c.open).length === 2, forAi.stdout.slice(0, 300) + forAi.stderr);

        section('messages are routed to the right canvas');
        const secondStream = new EventStream(base, token, second.canvasId, false);
        await new Promise(resolve => setTimeout(resolve, 200));
        const secondWidth = secondStream.wait(e => e.kind === 'ui');
        await post(base, token, '/api/message', {
            canvasId: second.canvasId,
            message: { command: 'showWidthInputDialog', currentWidth: 300 }
        });
        const secondUi = await secondWidth;
        const appliedToSecond = secondStream.wait(e => e.kind === 'post' && e.message.command === 'applyWidth');
        await post(base, token, '/api/ui-reply', { id: secondUi.id, value: '640' });
        const secondApplied = await appliedToSecond;
        check('the second canvas got its own applyWidth', secondApplied.message.width === 640);
        check('the first canvas did not receive it',
            !pinned.events.some(e => e.kind === 'post' && e.message.command === 'applyWidth' && e.message.width === 640));
        secondStream.close();
        pinned.close();

        section('saveData writes back to disk');
        const jsonPath = firstPage.body.match(/jsonFilePath: "([^"]*)"/)[1];
        check('json path resolved', !!jsonPath && fs.existsSync(jsonPath), jsonPath);
        const before = fs.readFileSync(jsonPath, 'utf8');
        const marked = JSON.parse(before);
        marked.windows[0].comment = 'callcanvas-nvim test marker';
        await post(base, token, '/api/message', {
            canvasId: firstCanvasId,
            message: { command: 'saveData', data: marked }
        });
        await new Promise(resolve => setTimeout(resolve, 400));
        const after = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
        check('canvas JSON updated', after.windows[0].comment === 'callcanvas-nvim test marker');

        section('a browser reload shows the saved canvas (not the HTML from open time)');
        const reloadedFirst = extractInitialData((await get(base, `/c/${firstCanvasId}?t=${token}`)).body);
        check('a reload of the canvas serves the saved edit',
            !!reloadedFirst && reloadedFirst.windows[0].comment === 'callcanvas-nvim test marker');
        // A second tab of the same canvas: its reload shows what the first tab saved
        const otherTab = extractInitialData((await get(base, `/c/${firstCanvasId}?t=${token}`, { Cookie: '' })).body);
        check('another tab of that canvas sees the edit on its reload',
            !!otherTab && otherTab.windows[0].comment === 'callcanvas-nvim test marker');
        const untouchedSecond = extractInitialData((await get(base, `/c/${second.canvasId}?t=${token}`)).body);
        check('the other canvas is not affected',
            !!untouchedSecond && untouchedSecond.windows[0].comment !== 'callcanvas-nvim test marker');
        fs.writeFileSync(jsonPath, '{ broken', 'utf8');
        const brokenPage = await get(base, `/c/${firstCanvasId}?t=${token}`);
        const kept = extractInitialData(brokenPage.body);
        check('a broken canvas JSON falls back to the HTML the host holds',
            brokenPage.status === 200 && !!kept && kept.windows.length === extractInitialData(firstPage.body).windows.length
            && kept.windows[0].comment !== 'callcanvas-nvim test marker');
        fs.writeFileSync(jsonPath, before, 'utf8');

        // Anchored at the project directory, which is what `callcanvas build-index`
        // sends when Neovim has no file open (it falls back to its cwd). A directory
        // has no caret, so the project is resolved from the workspace instead.
        section('build the Java call index with no file open (directory anchor)');
        const indexPath = path.join(projectRoot, '.callcanvas-cache', 'call-index.json');
        const indexBefore = fs.existsSync(indexPath) ? fs.statSync(indexPath).mtimeMs : 0;
        const built = await post(base, token, '/api/open', {
            file: projectRoot,
            command: 'javaCallHierarchy.buildIndex'
        });
        check('buildIndex reported success', built.body && built.body.ok === true,
            JSON.stringify(built.body));
        check('the call index was (re)written',
            fs.existsSync(indexPath) && fs.statSync(indexPath).mtimeMs > indexBefore,
            `${indexPath} before=${indexBefore}`);

        // Analysis, unlike a command, does need a caret — but it must say so rather
        // than fail while building an editor out of the directory.
        const asAnalysis = await post(base, token, '/api/open', { file: projectRoot });
        check('analysing a directory is refused with a readable message',
            asAnalysis.body && asAnalysis.body.ok === false
                && /is a directory/.test(asAnalysis.body.error || ''),
            JSON.stringify(asAnalysis.body));

        // A command that only shows an error toast still returns normally, so the
        // caller would otherwise be told it succeeded.
        section('a command that fails is reported as a failure');
        const failed = await post(base, token, '/api/open', {
            file: TARGET_FILE,
            line: 1,
            command: 'javaCallHierarchy.openCallCanvasViewer'
        });
        check('an error toast turns into ok:false',
            failed.body && failed.body.ok === false && /cursor position/i.test(failed.body.error || ''),
            JSON.stringify(failed.body));

        // Building the index takes minutes with nobody watching a tab: the idle
        // shutdown must not fire in the middle of it.
        section('a running command holds off the idle shutdown');
        const savedTimeout = host.idleTimeoutMs;
        host.idleTimeoutMs = 60000;
        host.hadClient = true;
        host.runningCommands = 1;
        host.scheduleIdleShutdown();
        check('no idle timer while a command runs', host.idleTimer === null);
        host.runningCommands = 0;
        host.scheduleIdleShutdown();
        check('the idle timer is armed once it finishes', host.idleTimer !== null);
        clearTimeout(host.idleTimer);
        host.idleTimer = null;
        host.idleTimeoutMs = savedTimeout;
        host.hadClient = false;
    } finally {
        if (stream) {
            stream.close();
        }
        await host.server.close();
        host.clearSession();
    }
}

/**
 * C#: :CallCanvas on a .cs file runs the C# extension (Roslyn) and the viewer's Analyze Next Level /
 * callers go back to it. Needs the .NET SDK (dotnet) and a restored sample-project/sample-dotnet-app.
 */
async function testCsharpHost() {
    section('C#: open a .cs file, next level and callers through the bridge');
    const sampleDir = path.join(REPO_ROOT, 'sample-project', 'sample-dotnet-app');
    const controller = path.join(sampleDir, 'src', 'Sample.Api', 'Controllers', 'UsersController.cs');
    if (!fs.existsSync(path.join(sampleDir, 'src', 'Sample.Api', 'obj', 'project.assets.json'))) {
        check('sample-dotnet-app is restored (dotnet restore)', false, sampleDir);
        return;
    }
    check('the project root of a .cs file is the solution directory',
        detectProjectRoot(controller) === sampleDir, detectProjectRoot(controller));
    check('the project root of a directory in a solution is the solution directory (build-index / index-hook from a cwd)',
        detectProjectRoot(path.join(sampleDir, 'src')) === sampleDir && detectProjectRoot(sampleDir) === sampleDir, detectProjectRoot(path.join(sampleDir, 'src')));
    check('a directory outside any solution keeps the Java / git rule',
        detectProjectRoot(REPO_ROOT) === REPO_ROOT, detectProjectRoot(REPO_ROOT));
    // インデックスが無い状態から（解析のあと C# 拡張が裏で作る。結果はインデックスの有無で同じ）
    fs.rmSync(path.join(sampleDir, '.callcanvas-cache', 'cs'), { recursive: true, force: true });

    const host = new CallCanvasHost({
        projectRoot: sampleDir, nvimAddress: null, bindHost: '127.0.0.1', port: 0, idleTimeoutMs: 0, settings: {},
        verbose: !!process.env.CALLCANVAS_TEST_VERBOSE
    });
    const listening = await host.start();
    const base = `http://127.0.0.1:${listening.port}`;
    let stream;
    try {
        check('the C# extension is activated',
            host.activation.activated.includes('share-github.csharp-call-hierarchy'), host.activation.missing.join(','));
        const opened = await host.open({ file: controller, line: 35 });
        check('open() on a C# method succeeded', opened.ok === true, opened.error);
        const data = extractInitialData((await get(base, `/?t=${listening.token}`)).body);
        check('the root window is the method at the caret',
            !!data && data.windows[0].displayName === 'UsersController # Create', data && data.windows[0].displayName);
        check('windows are C# (language csharp, .cs paths)',
            !!data && data.windows.every(w => w.language === 'csharp' && w.filePath.endsWith('.cs')));
        check('interface calls reach the implementation',
            !!data && data.windows.some(w => w.displayName === 'UserService # RegisterAsync'));
        const jsonPath = path.join(sampleDir, 'build', 'call-hierarchy-output', 'callcanvas_UsersController_Create.json');
        check('the canvas is saved under the solution\'s build/call-hierarchy-output', fs.existsSync(jsonPath));

        stream = new EventStream(base, listening.token, opened.canvasId, true);
        await new Promise(resolve => setTimeout(resolve, 300));
        const target = data.windows.find(w => w.displayName === 'StringExtensions # NormalizeName');
        const windowData = (w) => ({ id: w.id, displayName: w.displayName, filePath: w.filePath, code: w.code, startLine: w.startLine });

        const merged = stream.wait(e => e.kind === 'post' && e.message.command === 'mergeCallCanvasData');
        await post(base, listening.token, '/api/message', {
            canvasId: opened.canvasId, message: { command: 'analyzeNextLevel', windowData: windowData(target) }
        });
        const next = await merged;
        check('analyzeNextLevel (C#) merges the callees of the window',
            next.message.data.windows.map(w => w.displayName).join(',') === 'StringExtensions # NormalizeName,StringExtensions # Truncate',
            next.message.data.windows.map(w => w.displayName).join(','));

        const callers = stream.wait(e => e.kind === 'post' && e.message.command === 'mergeCallCanvasData'
            && e.message.data.metadata && e.message.data.metadata.analysis.direction === 'incoming');
        await post(base, listening.token, '/api/message', {
            canvasId: opened.canvasId, message: { command: 'analyzeIncomingCalls', windowData: windowData(target) }
        });
        const incoming = await callers;
        check('analyzeIncomingCalls (C#) merges the callers of the window',
            incoming.message.data.windows.some(w => w.displayName === 'UsersController # Create'),
            incoming.message.data.windows.map(w => w.displayName).join(','));

        // ルートまで: 実装 ← interface の宣言 ← 呼び出し元を上まで
        const impl = { id: 'w-impl', displayName: 'InMemoryUserRepository # Save',
            filePath: 'src/Sample.Domain/Repositories/InMemoryUserRepository.cs', code: '', startLine: 14 };
        const toRoot = stream.wait(e => e.kind === 'post' && e.message.command === 'mergeCallCanvasData'
            && e.message.data.metadata && e.message.data.metadata.analysis.depth === -1);
        await post(base, listening.token, '/api/message', {
            canvasId: opened.canvasId, message: { command: 'analyzeToRoot', windowData: impl }
        });
        const rootChain = (await toRoot).message.data.windows.map(w => w.displayName);
        check('analyzeToRoot (C#) reaches the controller through the interface',
            rootChain.join(',') === 'InMemoryUserRepository # Save,IUserRepository # Save,UserService # RegisterAsync,IUserService # RegisterAsync,UsersController # Create',
            rootChain.join(','));

        // ルート再解析: 記録（metadata.analysis）をそのままやり直し、.bak を残す
        const backup = `${jsonPath}.bak`;
        fs.rmSync(backup, { force: true });
        const reloaded = stream.wait(e => e.kind === 'post' && e.message.command === 'reloadData');
        await post(base, listening.token, '/api/message', { canvasId: opened.canvasId, message: { command: 'reanalyzeRoot' } });
        const reloadedData = (await reloaded).message.data;
        check('reanalyzeRoot (C#) replays the recorded analysis',
            reloadedData.windows.length === data.windows.length
                && reloadedData.metadata.analysis.language === 'csharp'
                && reloadedData.metadata.analysis.root === 'Sample.Api.Controllers.UsersController#Create(string,string)',
            JSON.stringify(reloadedData.metadata.analysis));
        check('reanalyzeRoot (C#) leaves a .bak behind', fs.existsSync(backup), backup);

        // ファイル単位の表示: .cs は C# 拡張がファイル間の型参照の線を返す（Java の結果と同じ `java` に入る）
        const filePaths = [...new Set(data.windows.map(w => w.filePath))];
        const depsReply = stream.wait(e => e.kind === 'post' && e.message.command === 'fileDepsResult' && e.message.requestId === 77);
        await post(base, listening.token, '/api/message', {
            canvasId: opened.canvasId, message: { command: 'requestFileDeps', requestId: 77, filePaths }
        });
        const deps = (await depsReply).message;
        const csWindows = (deps.java && deps.java.windows) || [];
        const byId = Object.fromEntries(csWindows.map(w => [w.id, w.filePath]));
        const edges = ((deps.java && deps.java.fileDeps) || []).map(d => `${byId[d.from]} -> ${byId[d.to]}`);
        check('requestFileDeps (C#): one whole-file window per file, in the order asked, with the canvas filePath',
            !deps.error && csWindows.map(w => w.filePath).join(',') === filePaths.join(',') && csWindows.every(w => w.windowType === 'file'),
            JSON.stringify(deps.error || csWindows.map(w => w.filePath)));
        check('requestFileDeps (C#): the controller depends on the service interface, the implementation on it too',
            edges.includes('src/Sample.Api/Controllers/UsersController.cs -> src/Sample.Domain/Services/IUserService.cs')
                && edges.includes('src/Sample.Domain/Services/UserService.cs -> src/Sample.Domain/Services/IUserService.cs'),
            JSON.stringify(edges));
    } finally {
        if (stream) {
            stream.close();
        }
        await host.server.close();
        host.clearSession();
    }

    // 集合キャンバス: C# ＋行はその行のメソッドの呼び出し階層（Java と同じ経路）
    const items = path.join(sampleDir, 'build', 'collection-items.json');
    fs.mkdirSync(path.dirname(items), { recursive: true });
    fs.writeFileSync(items, JSON.stringify([
        { file: 'src/Sample.Api/Controllers/UsersController.cs', line: 25 },
        { file: 'src/Sample.Api/Program.cs' },
    ]));
    const opts = { cwd: sampleDir, timeout: 600000 };
    try {
        const r = await runCli(['collection', '--batch', items, '--name', 'cs', '--root', sampleDir], opts);
        const jsonPath = path.join(sampleDir, 'build/call-hierarchy-output/callcanvas_collection_cs.json');
        const canvas = fs.existsSync(jsonPath) ? JSON.parse(fs.readFileSync(jsonPath, 'utf8')) : {};
        const names = (canvas.windows || []).map(w => w.displayName);
        check('collection: C# + line = that method\'s call hierarchy',
            r.code === 0 && ['UsersController # Get', 'IUserService # FindUser', 'UserService # FindUser'].every(n => names.includes(n)),
            r.stdout + r.stderr + JSON.stringify(names));
        check('collection: a C# file without a line is a whole-file window',
            (canvas.windows || []).some(w => w.displayName === 'Program.cs' && w.windowType === 'file'), JSON.stringify(names));
    } finally {
        await runCli(['stop', '--root', sampleDir], opts);
        fs.rmSync(items, { force: true });
    }

    // 変更集合: 変更した C# のメソッドを C# 拡張の呼び出し関係で島にする（interface の宣言は経由）
    const repo = fs.mkdtempSync(path.join(require('os').tmpdir(), 'callcanvas-cs-changeset-'));
    const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
    try {
        for (const f of execFileSync('git', ['ls-files'], { cwd: sampleDir, encoding: 'utf8' }).split('\n').filter(Boolean)) {
            fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
            fs.copyFileSync(path.join(sampleDir, f), path.join(repo, f));
        }
        fs.writeFileSync(path.join(repo, '.gitignore'), 'bin/\nobj/\nbuild/\n');
        git('init', '-q');
        git('add', '-A');
        git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'init');
        execFileSync('dotnet', ['restore', 'SampleDotnetApp.sln'], { cwd: repo, stdio: 'ignore' });
        const edit = (rel, from, to) => {
            const p = path.join(repo, rel);
            fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace(from, to));
        };
        edit('src/Sample.Api/Controllers/UsersController.cs', 'if (user == null)', 'if (user is null)');
        edit('src/Sample.Domain/Services/UserService.cs', 'return _repository.FindById(id);', 'var found = _repository.FindById(id);\n        return found;');
        const r = await runCli(['changeset', 'workbench', '--root', repo, '--json'], { cwd: repo, timeout: 600000 });
        const outDir = path.join(repo, 'build/call-hierarchy-output');
        const saved = fs.existsSync(outDir) ? fs.readdirSync(outDir).filter(n => /^callcanvas_changeset_.*\.json$/.test(n)) : [];
        const canvas = saved.length ? JSON.parse(fs.readFileSync(path.join(outDir, saved[0]), 'utf8')) : {};
        const groups = canvas.groups || [];
        const byId = new Map((canvas.windows || []).map(w => [w.id, w]));
        const edges = (canvas.connections || []).map(c => `${byId.get(c.from).displayName} -> ${byId.get(c.to).displayName}`);
        check('changeset (C#): a C# block with one island', r.code === 0 && groups.some(g => g.id === 'blk-csharp' && g.kind === 'csharp')
            && groups.filter(g => g.kind === 'island' && g.parent === 'blk-csharp').length === 1, r.stdout + r.stderr + JSON.stringify(groups));
        check('changeset (C#): the changed methods are joined through the interface declaration (via)',
            edges.includes('UsersController # Get -> IUserService # FindUser') && edges.includes('IUserService # FindUser -> UserService # FindUser')
                && (canvas.windows || []).some(w => w.displayName === 'IUserService # FindUser' && w.windowType === 'via'),
            JSON.stringify(edges));
        check('changeset (C#): the canvas carries the C# symbols (go to declaration)',
            !!(canvas.symbols && canvas.symbols['Sample.Domain.Models.User']), Object.keys(canvas.symbols || {}).join(','));
    } finally {
        await runCli(['stop', '--root', repo], { cwd: repo });
        fs.rmSync(repo, { recursive: true, force: true });
    }

    // 呼び出しインデックス: callcanvas build-index（ソリューションのディレクトリなら C#）と index-hook（あるインデックスだけ差分で更新）
    section('C#: build-index and the index hook');
    const copy = fs.mkdtempSync(path.join(require('os').tmpdir(), 'callcanvas-cs-index-'));
    const indexDir = path.join(copy, '.callcanvas-cache', 'cs', 'SampleDotnetApp.sln');
    const generation = () => { try { return fs.readFileSync(path.join(indexDir, 'current'), 'utf8').trim(); } catch { return null; } };
    try {
        for (const f of execFileSync('git', ['ls-files'], { cwd: sampleDir, encoding: 'utf8' }).split('\n').filter(Boolean)) {
            fs.mkdirSync(path.dirname(path.join(copy, f)), { recursive: true });
            fs.copyFileSync(path.join(sampleDir, f), path.join(copy, f));
        }
        execFileSync('dotnet', ['restore', 'SampleDotnetApp.sln'], { cwd: copy, stdio: 'ignore' });
        const opts = { cwd: copy, timeout: 600000 };
        const built = await runCli(['build-index', '--root', copy], opts);
        const first = generation();
        check('build-index on a solution directory builds the C# call index', built.code === 0 && !!first, built.stdout + built.stderr);

        const service = path.join(copy, 'src/Sample.Domain/Services/UserService.cs');
        fs.writeFileSync(service, fs.readFileSync(service, 'utf8').replace('return _repository.FindById(id);', 'var found = _repository.FindById(id);\n        return found;'));
        const hook = await runCli(['index-hook', '--root', copy], opts);
        let updated = false;
        for (let i = 0; i < 300 && !updated; i++) {
            await new Promise(r => setTimeout(r, 200));
            updated = generation() !== first && !fs.existsSync(path.join(copy, '.callcanvas-cache', 'index-hook.pid'));
        }
        check('index-hook updates the existing C# index in the background (and returns at once)', hook.code === 0 && hook.stdout === '' && updated,
            `${hook.code} ${hook.stdout} ${first} -> ${generation()}`);
        const meta = JSON.parse(fs.readFileSync(path.join(indexDir, generation(), 'meta.json'), 'utf8'));
        const stat = fs.statSync(service);
        check('the updated index is up to date with the edited file',
            meta.stamps['src/Sample.Domain/Services/UserService.cs'][1] === stat.size, JSON.stringify(meta.stamps['src/Sample.Domain/Services/UserService.cs']));
    } finally {
        await runCli(['stop', '--root', copy], { cwd: copy });
        fs.rmSync(copy, { recursive: true, force: true });
    }
}

main().then(() => {
    console.log('\n----------------------------------------');
    console.log(`PASS: ${passed}  FAIL: ${failed}`);
    process.exit(failed === 0 ? 0 : 1);
}).catch((error) => {
    console.error('\nFATAL', error && error.stack ? error.stack : error);
    process.exit(1);
});
