'use strict';
/**
 * e2e evidence on a canvas (`callcanvas evidence`): after an e2e run, the JaCoCo line coverage of the run is
 * written into the canvas JSON (`evidence`), and the viewer hatches the lines the e2e ran — the person who
 * checked the e2e's screenshots reads the rest (handling no e2e reached). Like `comment`, the JSON is written
 * directly (no host); a browser tab shows it after a reload.
 *
 *   evidence = {
 *     kind: "e2e", coverage, coverageAt, report?, scenarios?: {total, passed, skipped},
 *     files: { <window filePath>: {lines: {"<n>": [mi, ci, mb, cb]}} | {stale: true, reason} }
 *   }
 *
 * Only the files on the canvas are written, keyed by the windows' filePath (JaCoCo's key is
 * "<package>/<File>.java", matched as a path suffix). A file is `stale` when the lines the canvas shows are
 * not the file's lines now — the e2e ran on other code, its line numbers would mark the wrong lines (run this
 * right after the e2e). With the e2e's scenario results (--evidence: the <scenario>/meta.json the e2e fixture
 * writes), a failed scenario means no evidence: it is removed from the canvas and the command fails — a failed
 * e2e is fixed and run again before the code is reviewed.
 */
const fs = require('fs');
const path = require('path');
const { resolveExtensionDirs } = require('./extensionHost');
const { canvasBaseDir, readCanvas, writeCanvas, isBaseContent } = require('./comments');

const VIEWER_ID = 'share-github.callcanvas-viewer';
const FAILED_STATUSES = new Set(['failed', 'timedOut', 'interrupted']);

/** The viewer's JaCoCo parser (out/coverageParser.js) — the same one its "カバレッジ読込" uses. */
function parseJacoco(xmlPath) {
    const dir = resolveExtensionDirs()[VIEWER_ID];
    if (!dir) {
        throw new Error('CallCanvas Viewer extension not found (out/coverageParser.js)');
    }
    return require(path.join(dir, 'out', 'coverageParser.js')).parseJacocoCoverage(xmlPath);
}

/** Scenario results of the e2e: <dir>/<scenario>/meta.json ({title, status, ...}) */
function readScenarios(evidenceDir) {
    if (!fs.existsSync(evidenceDir) || !fs.statSync(evidenceDir).isDirectory()) {
        throw new Error(`evidence directory not found: ${evidenceDir}`);
    }
    const scenarios = [];
    for (const entry of fs.readdirSync(evidenceDir, { withFileTypes: true })) {
        const metaPath = path.join(evidenceDir, entry.name, 'meta.json');
        if (entry.isDirectory() && fs.existsSync(metaPath)) {
            const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
            scenarios.push({ title: meta.title || entry.name, status: meta.status, writtenAt: fs.statSync(metaPath).mtimeMs });
        }
    }
    if (!scenarios.length) {
        throw new Error(`no scenario results (<scenario>/meta.json) in ${evidenceDir}`);
    }
    return scenarios;
}

function windowCodeLines(win) {
    const start = win.startLine || 1;
    if (Array.isArray(win.code)) {
        return win.code.filter(l => !l.diffType).map(l => ({ line: l.line, content: l.content }));
    }
    return String(win.code || '').split('\n').map((content, i) => ({ line: start + i, content }));
}

/** Why the canvas' lines of this file are not the file's lines now (null = the same) */
function staleReason(absPath, windows) {
    if (!fs.existsSync(absPath)) {
        return 'file not found';
    }
    const lines = fs.readFileSync(absPath, 'utf8').split(/\r?\n/);
    for (const win of windows) {
        for (const { line, content } of windowCodeLines(win)) {
            if (lines[line - 1] !== content) {
                return `line ${line} differs from the canvas`;
            }
        }
    }
    return null;
}

const normalize = p => String(p).replace(/\\/g, '/').replace(/^\.\//, '');

/** The JVM runs a JaCoCo XML report was made from: <sessioninfo id start dump/> (ms) */
function readSessions(xmlPath) {
    const xml = fs.readFileSync(xmlPath, 'utf8');
    const sessions = [];
    const re = /<sessioninfo\s+id="([^"]*)"\s+start="(\d+)"\s+dump="(\d+)"\s*\/?>/g;
    let m;
    while ((m = re.exec(xml)) !== null) {
        sessions.push({ id: m[1], start: Number(m[2]), dump: Number(m[3]) });
    }
    return sessions;
}

/**
 * Is the report the e2e run's only? A unit / integration test run merged into it marks nearly every line as run,
 * and the lines the e2e did not reach no longer show. Each JVM run in the report (sessioninfo) should overlap the
 * e2e run: the time the scenarios wrote their meta.json. Runs that do not are reported for a person to check —
 * not an error: the report may be right (a clock skew, an app started long before), only a person can tell.
 * @returns {{checked: boolean, sessions: object[], outside: object[], note?: string}}
 */
function checkSessions(sessions, metaTimes) {
    if (!sessions.length) {
        return { checked: false, sessions, outside: [], note: 'the report has no sessioninfo: could not check that it is the e2e run\'s only' };
    }
    if (!metaTimes.length) {
        return { checked: false, sessions, outside: [], note: 'no scenario results (--evidence): could not check that the report is the e2e run\'s only' };
    }
    const first = Math.min(...metaTimes);
    const last = Math.max(...metaTimes);
    const marked = sessions.map(sn => Object.assign({}, sn, { duringE2e: sn.start <= last && sn.dump >= first }));
    return { checked: true, sessions: marked, outside: marked.filter(sn => !sn.duringE2e) };
}

/**
 * Write (or with remove: true, remove) the e2e evidence of one canvas JSON.
 *
 * @param {string} jsonPath
 * @param {{coverage?: string, evidenceDir?: string, remove?: boolean, cwd?: string}} options
 * @returns {{path: string, ok: boolean, error?: string, removed?: boolean, files: object[], scenarios?: object}}
 */
function applyEvidence(jsonPath, options = {}) {
    const cwd = options.cwd || process.cwd();
    const data = readCanvas(jsonPath);
    const baseDir = canvasBaseDir(jsonPath);

    if (options.remove) {
        const removed = !!data.evidence;
        delete data.evidence;
        if (removed) writeCanvas(jsonPath, data);
        return { path: jsonPath, ok: true, removed, files: [] };
    }
    if (!options.coverage) {
        throw new Error('--coverage <jacoco.xml> is required');
    }
    const coveragePath = path.resolve(cwd, options.coverage);
    if (!fs.existsSync(coveragePath)) {
        throw new Error(`coverage report not found: ${coveragePath}`);
    }

    let scenarios = null;
    let reportPath = null;
    let metaTimes = [];
    if (options.evidenceDir) {
        const evidenceDir = path.resolve(cwd, options.evidenceDir);
        const results = readScenarios(evidenceDir);
        const failed = results.filter(r => FAILED_STATUSES.has(r.status));
        metaTimes = results.map(r => r.writtenAt);
        scenarios = {
            total: results.length,
            passed: results.filter(r => r.status === 'passed').length,
            skipped: results.filter(r => r.status === 'skipped').length,
        };
        if (failed.length) {
            const removed = !!data.evidence;
            delete data.evidence;
            if (removed) writeCanvas(jsonPath, data);
            return {
                path: jsonPath, ok: false, removed, files: [], scenarios,
                error: `e2e failed (${failed.length}): ${failed.map(f => f.title).join(', ')} — no evidence until it passes`,
            };
        }
        const report = path.join(evidenceDir, 'report.html');
        reportPath = fs.existsSync(report) ? report : null;
    }

    const coverage = parseJacoco(coveragePath);
    const check = checkSessions(readSessions(coveragePath), metaTimes);
    const keys = [...coverage.keys()];
    const byFile = new Map();
    for (const win of data.windows) {
        if (!win.filePath || isBaseContent(win)) continue;
        if (!byFile.has(win.filePath)) byFile.set(win.filePath, []);
        byFile.get(win.filePath).push(win);
    }

    const files = {};
    const summary = [];
    for (const [filePath, windows] of byFile) {
        const fp = normalize(filePath);
        const key = keys.filter(k => fp === k || fp.endsWith('/' + k)).sort((a, b) => b.length - a.length)[0];
        if (!key) continue; // not in the report: not main code (templates, scripts, tests)
        const reason = staleReason(path.resolve(baseDir, filePath), windows);
        if (reason) {
            files[filePath] = { stale: true, reason };
            summary.push({ file: filePath, stale: true, reason });
            continue;
        }
        const lines = {};
        let run = 0;
        let notRun = 0;
        for (const [nr, c] of coverage.get(key)) {
            lines[String(nr)] = [c.mi, c.ci, c.mb, c.cb];
            if (c.ci > 0) run++; else if (c.mi > 0) notRun++;
        }
        files[filePath] = { lines };
        summary.push({ file: filePath, stale: false, run, notRun });
    }

    data.evidence = {
        kind: 'e2e',
        coverage: path.relative(baseDir, coveragePath),
        coverageAt: fs.statSync(coveragePath).mtime.toISOString(),
        ...(reportPath ? { report: path.relative(baseDir, reportPath) } : {}),
        ...(scenarios ? { scenarios } : {}),
        // the JVM runs in the report; duringE2e: false = maybe not the e2e's (unit tests merged in?) — for a person to check
        sessions: check.sessions.map(sn => Object.assign({ id: sn.id, start: new Date(sn.start).toISOString(), dump: new Date(sn.dump).toISOString() },
            check.checked ? { duringE2e: sn.duringE2e } : {})),
        files,
    };
    writeCanvas(jsonPath, data);
    return { path: jsonPath, ok: true, files: summary, check, ...(scenarios ? { scenarios } : {}) };
}

const REPORT_TEMPLATE = path.join(__dirname, 'evidence-report.template.html');

function git(args, cwd) {
    try {
        return require('child_process').execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
        return null;
    }
}

/**
 * The evidence report (`callcanvas evidence-report`): the e2e's screenshots as tiles per scenario, a click zooms
 * in (← → through all of them). One HTML file with the images inlined, so it can be passed around. The person
 * reads it before the code review; a failed scenario, screenshots taken with uncommitted changes and a passing
 * scenario without screenshots are called out.
 *
 * @param {string} evidenceDir  <scenario>/{NN.png, meta.json} (meta = {title, file, line, status, error, steps: [{png, caption}]})
 * @param {string} [outFile]    default <evidenceDir>/report.html
 * @returns {{path: string, scenarios: number, failed: number, captures: number}}
 */
function buildEvidenceReport(evidenceDir, outFile) {
    const dir = path.resolve(evidenceDir);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
        throw new Error(`evidence directory not found: ${dir}`);
    }
    const out = path.resolve(outFile || path.join(dir, 'report.html'));
    const stripAnsi = s => String(s).replace(/\u001b\[[0-9;]*m/g, '');
    const scenarios = fs.readdirSync(dir, { withFileTypes: true })
        .filter(d => d.isDirectory() && fs.existsSync(path.join(dir, d.name, 'meta.json')))
        .map(d => {
            const meta = JSON.parse(fs.readFileSync(path.join(dir, d.name, 'meta.json'), 'utf8'));
            return {
                title: meta.title || d.name,
                file: meta.file || '',
                line: meta.line || 0,
                status: meta.status,
                error: meta.error ? stripAnsi(meta.error) : null,
                steps: (meta.steps || []).map(st => ({
                    caption: st.caption,
                    src: 'data:image/png;base64,' + fs.readFileSync(path.join(dir, d.name, st.png)).toString('base64'),
                })),
            };
        })
        .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
    const report = {
        generatedAt: new Date().toISOString(),
        commit: git(['rev-parse', '--short', 'HEAD'], dir),
        subject: git(['log', '-1', '--format=%s'], dir),
        // uncommitted changes when the report was made: which code the screenshots are of is not in a commit
        dirty: (git(['status', '--porcelain'], dir) || '') !== '',
        scenarios,
    };
    const json = JSON.stringify(report).replace(/</g, '\\u003c');
    const html = fs.readFileSync(REPORT_TEMPLATE, 'utf8').replace('/*__REPORT__*/null', () => json);
    fs.writeFileSync(out, html);
    return {
        path: out,
        scenarios: scenarios.length,
        failed: scenarios.filter(sc => FAILED_STATUSES.has(sc.status)).length,
        captures: scenarios.reduce((n, sc) => n + sc.steps.length, 0),
    };
}

module.exports = { applyEvidence, buildEvidenceReport };
