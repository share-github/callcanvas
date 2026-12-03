#!/usr/bin/env node
'use strict';
/**
 * callcanvas — drive CallCanvas from Neovim (or any editor / shell).
 *
 *   callcanvas open --file <path> [--line N] [--nvim <servername>]
 *   callcanvas serve [--file <path> --line N] [--host H] [--port P]
 *   callcanvas command <commandId> [--arg <json>]...
 *   callcanvas build-index [--file <path>]
 *   callcanvas changeset [<hash>|<A>..<B>|<A>...<B>|workbench|live] [--file <path>]
 *   callcanvas notify
 *   callcanvas index-hook
 *   callcanvas install-hook [--remove] [--settings <path>]
 *   callcanvas canvases [--canvas <name|path>] [--json]
 *   callcanvas comment --file <path> --line N --text <text> | --batch <json file|->
 *   callcanvas highlight --file <path> --line N|A-B | --batch <json file|->
 *   callcanvas note --file <path> --line N --text <text> | --window <id> --text <text> | --batch <json file|->
 *   callcanvas collection --batch <json file|-> [--name <name>]
 *   callcanvas status | stop
 *
 * `open` is the command Neovim calls: it reuses a running session for the same
 * project when there is one, otherwise it starts a detached `serve` process.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, spawnSync } = require('child_process');

const {
    CallCanvasHost, detectProjectRoot, sessionFile, sessionDir, claudeUserSettingsPath
} = require('./host');
const { listCanvases, describeCanvas, resolveCanvasArg, applyComments, applyHighlights, applyWindowNotes } = require('./comments');
const { applyEvidence, buildEvidenceReport } = require('./evidence');

function parseArgs(argv) {
    const options = { _: [], set: {}, arg: [] };
    for (let i = 0; i < argv.length; i++) {
        const token = argv[i];
        if (!token.startsWith('--')) {
            options._.push(token);
            continue;
        }
        const key = token.slice(2);
        const next = () => argv[++i];
        switch (key) {
            case 'file': options.file = next(); break;
            case 'line': {
                // `highlight` takes a range "A-B" too (lineSpec); the others read a number
                const value = next();
                options.line = parseInt(value, 10);
                options.lineSpec = value;
                break;
            }
            case 'nvim': options.nvim = next(); break;
            case 'nvim-pid': options.nvimPid = Number(next()); break;
            case 'root': options.root = next(); break;
            case 'host': options.host = next(); break;
            case 'port': options.port = parseInt(next(), 10); break;
            case 'idle-timeout': options.idleTimeout = parseInt(next(), 10); break;
            case 'timeout': options.timeout = parseInt(next(), 10); break;
            case 'browser': options.browser = true; break;
            case 'no-browser': options.browser = false; break;
            case 'verbose': options.verbose = true; break;
            case 'json': options.json = true; break;
            case 'existing': options.existing = true; break;
            case 'no-token': options.auth = false; break;
            case 'arg': options.arg.push(next()); break;
            case 'canvas': options.canvas = next(); break;
            case 'text': options.text = next(); break;
            case 'diff': options.diff = next(); break;
            case 'window': options.window = next(); break;
            case 'batch': options.batch = next(); break;
            case 'name': options.name = next(); break;
            case 'remove': options.remove = true; break;
            case 'coverage': options.coverage = next(); break;
            case 'evidence': options.evidence = next(); break;
            case 'out': options.out = next(); break;
            case 'settings': options.settings = next(); break;
            case 'set': {
                const pair = next() || '';
                const eq = pair.indexOf('=');
                if (eq > 0) {
                    const name = pair.slice(0, eq);
                    const raw = pair.slice(eq + 1);
                    let value = raw;
                    if (raw === 'true') { value = true; }
                    else if (raw === 'false') { value = false; }
                    else if (raw !== '' && !isNaN(Number(raw))) { value = Number(raw); }
                    options.set[name] = value;
                }
                break;
            }
            case 'help': options.help = true; break;
            default:
                throw new Error(`unknown option --${key}`);
        }
    }
    return options;
}

const USAGE = `callcanvas — CallCanvas viewer host for Neovim

Usage:
  callcanvas open --file <path> [--line N] [--nvim <servername>] [--nvim-pid <pid>] [options]
  callcanvas serve [--file <path>] [--line N] [options]
  callcanvas command <commandId> [--arg <json>] [--file <path> --line N]
  callcanvas build-index [--file <path>] [--root <dir>] [--existing]
  callcanvas changeset [<hash>|<A>..<B>|<A>...<B>|workbench|live] [--file <path>] [--nvim <servername>] [--json] [options]
                       <hash>: that commit's changes (against its first parent);
                       <A>..<B>: git diff A B; <A>...<B>: git diff A...B (from merge-base(A, B));
                       an empty side is HEAD (<A>.. = <A>..HEAD);
                       workbench: the uncommitted changes (git diff HEAD);
                       live: follow the working tree from now on (untracked files too) —
                       rebuilt on \`callcanvas notify\`, taken in from the canvas's badge;
                       omitted = ask (in Neovim when --nvim is given)
  callcanvas collection --batch <json file|-> [--name <name>] [--root <dir>] [--json] [options]
                       batch: [{"file": "...", "line"?: N}] — one canvas of the given files: a Java / JS /
                       TS file with a line = the call hierarchy rooted at that method, any other file
                       (templates, xml, sql, …) or no line = the whole file; the given templates are
                       linked by their includes. CallCanvas infers no other links. Saved as
                       build/call-hierarchy-output/callcanvas_collection_<name>.json (reopening rebuilds it)
  callcanvas notify    tell the running hosts that the working tree may have changed (live
                       change sets rebuild). For a Claude Code hook: never blocks, prints
                       nothing, always exits 0
  callcanvas index-hook
                       update the Java call index of this project in the background, when the
                       project already has one (never builds a first index). For a Claude Code
                       hook: never blocks, prints nothing, always exits 0
  callcanvas install-hook [--remove] [--settings <path>]
                       add (remove) the Claude Code hooks: \`callcanvas notify\` after every tool
                       call and when a turn ends, \`callcanvas index-hook\` when a turn ends, to
                       ~/.claude/settings.json (or $CLAUDE_CONFIG_DIR/settings.json, or --settings)
  callcanvas status [--root <dir>] [--json]
  callcanvas stop   [--root <dir>]
  callcanvas canvases [--root <dir>] [--canvas <name|path>] [--json]
                       the canvases of the project (open in the host first, then the JSON files
                       on disk, newest first) and the file lines each window shows
  callcanvas comment --file <path> --line N --text <text> [--canvas <name|path>]
                       [--diff added|removed] [--window <id>] [--remove] [--root <dir>] [--json]
  callcanvas comment --batch <json file|-> [--canvas <name|path>] [--remove] [--json]
                       batch: [{"file": "...", "line": N, "text": "...", "diff"?: "removed", "window"?: "..."}]
                       Writes the line comment into the canvas JSON (default: the newest canvas);
                       a browser tab shows it after a reload. --diff removed = the old line number
                       of a removed line of a change set; added lines are detected from the line.
  callcanvas highlight --file <path> --line N|A-B [--canvas <name|path>] [--diff removed]
                       [--window <id>] [--remove] [--root <dir>] [--json]
  callcanvas highlight --batch <json file|-> [--canvas <name|path>] [--remove] [--json]
                       batch: [{"file": "...", "line": N | "A-B", "diff"?: "removed", "window"?: "..."}]
                       Highlights the lines in the canvas JSON (windows[].highlightLines, like the
                       viewer's line highlight); same addressing as comment. Removed lines of a diff
                       cannot be highlighted; added lines show the diff color while the diff is shown.
  callcanvas note --file <path> --line N --text <text> [--canvas <name|path>] [--diff removed]
                       [--window <id>] [--remove] [--root <dir>] [--json]
  callcanvas note --window <id> --text <text> [--canvas <name|path>] [--remove]
  callcanvas note --batch <json file|-> [--canvas <name|path>] [--remove] [--json]
                       batch: [{"file": "...", "line": N, "text": "..."} | {"window": "<id>", "text": "..."}]
                       Writes a one-line note of the window that shows the line (windows[].windowNote).
                       The viewer shows it, large, instead of the window's code when the canvas is
                       zoomed out (the 表示 menu turns it off); a window without one shows Class # method.
  callcanvas evidence --coverage <jacoco.xml> [--evidence <dir>] [--canvas <name|path>] [--root <dir>] [--json]
  callcanvas evidence --remove [--canvas <name|path>]
  callcanvas evidence-report --evidence <dir> [--out <file>] [--json]
                       The e2e's screenshots (<dir>/<scenario>/{NN.png,meta.json}) as one HTML report
                       (default <dir>/report.html; images inlined). Exit 1 when a scenario failed.
                       A canvas with the evidence opens it from its e2e menu.
                       Writes the e2e run's JaCoCo line coverage into the canvas JSON (default: the
                       newest canvas); the viewer takes the diff green off the lines the e2e ran. Run it right after the
                       e2e: a file whose shown lines differ from the file now is marked stale (its
                       green stays). --evidence = the e2e's scenario results (<scenario>/meta.json): a failed
                       scenario removes the evidence and exits 1.

Options:
  --root <dir>         project root (default: git root / build file above --file)
  --host <addr>        bind address (default 127.0.0.1; use 0.0.0.0 for containers)
  --port <n>           port (default: an unused one)
  --idle-timeout <s>   exit this long after the last browser closes (default 300, 0 = never)
  --timeout <s>        how long to wait for a command / index build (default 1800)
  --set key=value      configuration override, e.g. --set callcanvas.windowWidth=800
  --browser            open the URL with the system browser
  --no-token           disable the token check (loopback only; convenience over safety)
  --verbose            log host activity to stderr
`;

function readSession(projectRoot) {
    try {
        return JSON.parse(fs.readFileSync(sessionFile(projectRoot), 'utf8'));
    } catch {
        return null;
    }
}

function request(session, pathname, body, timeoutMs = 120000) {
    return new Promise((resolve) => {
        const payload = body ? JSON.stringify(body) : null;
        const req = http.request({
            host: session.host === '0.0.0.0' ? '127.0.0.1' : session.host,
            port: session.port,
            path: `${pathname}${pathname.includes('?') ? '&' : '?'}t=${session.token}`,
            method: payload ? 'POST' : 'GET',
            headers: payload
                ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
                : {},
            timeout: timeoutMs
        }, (res) => {
            let data = '';
            res.on('data', chunk => { data += chunk; });
            res.on('end', () => {
                try {
                    resolve({ ok: true, status: res.statusCode, body: data ? JSON.parse(data) : null });
                } catch {
                    resolve({ ok: true, status: res.statusCode, body: null });
                }
            });
        });
        req.on('timeout', () => { req.destroy(new Error('timeout')); });
        req.on('error', (error) => resolve({ ok: false, error: error.message }));
        if (payload) {
            req.write(payload);
        }
        req.end();
    });
}

async function isAlive(session) {
    if (!session) {
        return false;
    }
    try {
        process.kill(session.pid, 0);
    } catch {
        return false;
    }
    const result = await request(session, '/api/ping');
    return result.ok && result.body && result.body.ok === true;
}

function openInBrowser(url) {
    // Windows の start は cmd の内部コマンドで実行ファイルが無い（spawn すると ENOENT で落ちた）。既定のブラウザは URL のハンドラで開く
    const [opener, args] = process.env.BROWSER ? [process.env.BROWSER, [url]]
        : process.platform === 'darwin' ? ['open', [url]]
            : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
                : ['xdg-open', [url]];
    try {
        const child = spawn(opener, args, { stdio: 'ignore', detached: true, windowsHide: true });
        child.on('error', () => { /* the URL is printed anyway */ });
        child.unref();
    } catch { /* the URL is printed anyway */ }
}

/** The tail of the host log — the reason a start failed is almost always there. */
function lastLogLines(logPath, count = 3) {
    try {
        const lines = fs.readFileSync(logPath, 'utf8').trimEnd().split('\n');
        return lines.slice(-count).join(' | ') + ` (full log: ${logPath})`;
    } catch {
        return `see ${logPath}`;
    }
}

/** Start a detached `serve` process and wait until it answers /api/ping. */
async function spawnServer(projectRoot, options) {
    fs.mkdirSync(sessionDir(), { recursive: true });
    const logPath = sessionFile(projectRoot).replace(/\.json$/, '.log');
    const out = fs.openSync(logPath, 'a');

    const args = [__filename, 'serve', '--root', projectRoot, '--verbose'];
    if (options.auth === false) { args.push('--no-token'); }
    if (options.host) { args.push('--host', options.host); }
    if (options.port) { args.push('--port', String(options.port)); }
    if (options.idleTimeout !== undefined) { args.push('--idle-timeout', String(options.idleTimeout)); }
    for (const [key, value] of Object.entries(options.set || {})) {
        args.push('--set', `${key}=${value}`);
    }

    const child = spawn(process.execPath, args, {
        detached: true,
        stdio: ['ignore', out, out],
        cwd: projectRoot
    });
    child.unref();

    let exited = null;
    child.on('exit', (code) => { exited = code; });

    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
        const session = readSession(projectRoot);
        if (session && session.pid !== undefined && await isAlive(session)) {
            return session;
        }
        if (exited !== null) {
            throw new Error(`host exited (code ${exited}): ${lastLogLines(logPath)}`);
        }
        await new Promise(resolve => setTimeout(resolve, 150));
    }
    throw new Error(`host did not start within 30s: ${lastLogLines(logPath)}`);
}

async function cmdOpen(options) {
    if (!options.file) {
        throw new Error('--file is required');
    }
    const file = path.resolve(options.file);
    if (!fs.existsSync(file)) {
        throw new Error(`file not found: ${file}`);
    }
    const projectRoot = options.root ? path.resolve(options.root) : detectProjectRoot(file);

    let session = readSession(projectRoot);
    if (!(await isAlive(session))) {
        session = await spawnServer(projectRoot, options);
    }

    const result = await request(session, '/api/open', {
        file,
        line: options.line || 1,
        nvim: options.nvim || process.env.NVIM || null,
        nvimPid: options.nvimPid || null
    });
    if (!result.ok) {
        throw new Error(`host request failed: ${result.error}`);
    }
    if (!result.body || result.body.ok !== true) {
        throw new Error((result.body && result.body.error) || 'open failed');
    }

    printOpened(session, result.body, projectRoot, options);
}

/** What `open` and `changeset` print: the host's answer (`--json`) or the canvas's short URL. */
function printOpened(session, body, projectRoot, options) {
    if (options.browser) {
        openInBrowser(session.url);
    }
    if (options.json) {
        // Pass the host's answer through as-is (shortUrl, permalink, canvas info …)
        // so the editor side can present whichever URL is most usable.
        process.stdout.write(JSON.stringify(Object.assign({
            url: session.url,
            bookmarkUrl: session.bookmarkUrl,
            clients: 0
        }, body, { projectRoot })) + '\n');
    } else {
        process.stdout.write((body.shortUrl || body.url || session.url) + '\n');
    }
}

async function cmdServe(options) {
    const anchor = options.file ? path.resolve(options.file) : process.cwd();
    const projectRoot = options.root ? path.resolve(options.root) : detectProjectRoot(anchor);

    const host = new CallCanvasHost({
        projectRoot,
        nvimAddress: options.nvim || process.env.NVIM || null,
        bindHost: options.host || '127.0.0.1',
        port: options.port || 0,
        idleTimeoutMs: options.idleTimeout === undefined ? undefined : options.idleTimeout * 1000,
        settings: options.set,
        auth: options.auth,
        verbose: options.verbose !== false
    });

    await host.start();
    process.stdout.write(host.url + '\n');

    const bye = () => { host.shutdown(); };
    process.on('SIGINT', bye);
    process.on('SIGTERM', bye);
    process.on('SIGHUP', () => {});

    if (options.file) {
        const result = await host.open({ file: path.resolve(options.file), line: options.line || 1 });
        if (!result.ok) {
            process.stderr.write(`open failed: ${result.error}\n`);
        }
        if (options.browser) {
            openInBrowser(host.url);
        }
    }
}

/**
 * The commands behind `build-index`: `javaCallHierarchy.buildIndex` and `csCallHierarchy.buildIndex`.
 * An index is what makes analysis fast without a resident process, and the extensions build it in the
 * background on demand; this is the explicit "build it now" route.
 */
const BUILD_INDEX_COMMANDS = { java: 'javaCallHierarchy.buildIndex', csharp: 'csCallHierarchy.buildIndex' };

/** Where each kind of index lives under a project root (the C# one per solution: .callcanvas-cache/cs/<solution>/current). */
function existingIndexKinds(root) {
    const kinds = [];
    if (fs.existsSync(path.join(root, '.callcanvas-cache', 'call-index.meta'))) {
        kinds.push('java');
    }
    let solutions = [];
    try {
        solutions = fs.readdirSync(path.join(root, '.callcanvas-cache', 'cs'));
    } catch { /* none */ }
    if (solutions.some(name => fs.existsSync(path.join(root, '.callcanvas-cache', 'cs', name, 'current')))) {
        kinds.push('csharp');
    }
    return kinds;
}

/**
 * The kinds of index a project root takes: C# when the root holds a solution or project
 * (that is how detectProjectRoot picks a C# root), Java otherwise (the Java extension finds its
 * modules from there, as before).
 */
function projectIndexKinds(root) {
    let entries = [];
    try {
        entries = fs.readdirSync(root);
    } catch { /* none */ }
    return entries.some(e => /\.(sln|slnx|csproj)$/i.test(e)) ? ['csharp'] : ['java'];
}

/** Commands may run for minutes (a full index build), so they get their own budget. */
function commandTimeoutMs(options) {
    return (options.timeout ? options.timeout : 1800) * 1000;
}

async function cmdCommand(options, commandId = options._[1], commandArgs = options.arg.map(a => JSON.parse(a))) {
    if (!commandId) {
        throw new Error('a command id is required');
    }
    const anchor = options.file ? path.resolve(options.file) : process.cwd();
    const projectRoot = options.root ? path.resolve(options.root) : detectProjectRoot(anchor);

    const session = readSession(projectRoot);
    if (await isAlive(session)) {
        const result = await request(session, '/api/open', {
            file: anchor,
            line: options.line || 1,
            nvim: options.nvim || process.env.NVIM || null,
            command: commandId,
            args: commandArgs
        }, commandTimeoutMs(options));
        if (!result.ok) {
            throw new Error(result.error || 'the running host did not answer');
        }
        process.stdout.write(JSON.stringify(result.body) + '\n');
        if (result.body && result.body.ok === false) {
            process.exitCode = 1;
        }
        return;
    }

    const host = new CallCanvasHost({
        projectRoot,
        nvimAddress: options.nvim || process.env.NVIM || null,
        bindHost: options.host || '127.0.0.1',
        port: options.port || 0,
        idleTimeoutMs: 0,
        settings: options.set,
        verbose: !!options.verbose
    });
    await host.start();
    const value = await host.runCommand(commandId, commandArgs, {
        file: options.file,
        line: options.line
    });
    // Same rule as the live-session branch: a command that only showed an error
    // toast still "returns" normally, so the toast decides the exit status.
    const failure = host.lastError;
    if (failure) {
        process.stdout.write(JSON.stringify({ ok: false, error: failure }) + '\n');
    } else {
        process.stdout.write(JSON.stringify(value === undefined ? { ok: true } : value) + '\n');
    }
    // shutdown() ends the process, so the status has to be passed in — setting
    // process.exitCode here would be overwritten by its process.exit().
    await host.shutdown(failure ? 1 : 0);
}

/**
 * `callcanvas.openChangeSet` — the viewer command behind `changeset`. It takes a
 * commit hash, a range (`A..B` / `A...B`) or `workbench` as its argument; without one it asks (commit or
 * workbench, then the hash), which the host forwards to Neovim.
 */
const CHANGE_SET_COMMAND = 'callcanvas.openChangeSet';

/**
 * `callcanvas changeset [<hash>|<A>..<B>|<A>...<B>|workbench]` — one canvas for the changes of a commit,
 * of a range (like git diff) or of the workbench, i.e. the uncommitted changes.
 * Unlike `command`, the canvas must stay viewable afterwards, so this goes through
 * a long-lived host (started like `open` when none is running), never a throwaway one.
 * The anchor may be a directory (cwd when Neovim has no buffer): the repository is
 * then found from the project root.
 */
async function cmdChangeSet(options) {
    const target = options._[1];
    const anchor = options.file ? path.resolve(options.file) : process.cwd();
    if (!fs.existsSync(anchor)) {
        throw new Error(`file not found: ${anchor}`);
    }
    const projectRoot = options.root ? path.resolve(options.root) : detectProjectRoot(anchor);

    let session = readSession(projectRoot);
    if (!(await isAlive(session))) {
        session = await spawnServer(projectRoot, options);
    }
    const result = await request(session, '/api/open', {
        file: anchor,
        line: options.line || 1,
        nvim: options.nvim || process.env.NVIM || null,
        nvimPid: options.nvimPid || null,
        command: CHANGE_SET_COMMAND,
        args: target ? [target] : []
    }, commandTimeoutMs(options));
    if (!result.ok) {
        throw new Error(`host request failed: ${result.error}`);
    }
    const body = result.body;
    if (!body || body.ok !== true) {
        throw new Error((body && body.error) || 'change set failed');
    }
    if (!body.canvasId) {
        // No changes ("…: 0 ファイル") or a cancelled prompt: nothing to open.
        throw new Error(body.message || 'no change set canvas was produced (cancelled?)');
    }
    printOpened(session, body, projectRoot, options);
}

/**
 * `callcanvas notify` — the Claude Code hook (after every tool call, and when a turn ends):
 * tell the running hosts of this project that the working tree may have changed, so their
 * live change set canvases rebuild. It must never get in the AI's way: it does not wait for
 * the rebuild (the host answers at once), prints nothing and always exits 0 — no host
 * running is the normal case.
 * A host is "of this project" when its project root contains the cwd (Claude Code runs the
 * hook in its project directory) or lies inside it (Neovim may have opened a sub-module).
 */
async function cmdNotify(options) {
    const cwd = path.resolve(options.root || process.cwd());
    let names = [];
    try {
        names = fs.readdirSync(sessionDir()).filter(name => name.endsWith('.json'));
    } catch {
        return;
    }
    const within = (child, parent) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
    await Promise.all(names.map(async (name) => {
        let session;
        try {
            session = JSON.parse(fs.readFileSync(path.join(sessionDir(), name), 'utf8'));
            process.kill(session.pid, 0);
        } catch {
            return;
        }
        const root = path.resolve(session.projectRoot || '');
        if (!within(cwd, root) && !within(root, cwd)) {
            return;
        }
        await request(session, '/api/live/notify', { cwd }, 2000);
    }));
}

/** Every hook command install-hook writes (`notify`, `index-hook`), for replacing / removing them */
const INSTALLED_HOOK_PATTERN = /callcanvas[^\s"]*[\\/]src[\\/]cli\.js"?\s+(notify|index-hook)\b/;

/** The Claude Code settings file install-hook edits (the user settings unless --settings). */
function claudeSettingsPath(options) {
    return options.settings ? path.resolve(options.settings) : claudeUserSettingsPath();
}

/**
 * Remove (in place) every hook entry install-hook wrote; drop the groups and events left empty.
 * Other hooks are kept as they are.
 */
function removeNotifyHooks(settings) {
    const hooks = settings.hooks;
    if (!hooks || typeof hooks !== 'object') {
        return 0;
    }
    let removed = 0;
    for (const event of Object.keys(hooks)) {
        if (!Array.isArray(hooks[event])) {
            continue;
        }
        hooks[event] = hooks[event].filter(group => {
            if (!group || !Array.isArray(group.hooks)) {
                return true;
            }
            const before = group.hooks.length;
            group.hooks = group.hooks.filter(h => !(h && typeof h.command === 'string' && INSTALLED_HOOK_PATTERN.test(h.command)));
            removed += before - group.hooks.length;
            return group.hooks.length > 0;
        });
        if (hooks[event].length === 0) {
            delete hooks[event];
        }
    }
    if (Object.keys(hooks).length === 0) {
        delete settings.hooks;
    }
    return removed;
}

/**
 * `callcanvas install-hook` — add the Claude Code hooks that keep CallCanvas following the AI:
 * `callcanvas notify` after every tool call (PostToolUse, any tool: edits go through Bash as well
 * as Edit / Write) and when a turn ends (Stop), for the live change set canvases; and
 * `callcanvas index-hook` when a turn ends (Stop), for the Java call index. Idempotent: an earlier
 * install (also from another checkout) is replaced. `--remove` takes them out again. The rest
 * of the settings file is kept.
 */
async function cmdInstallHook(options) {
    const file = claudeSettingsPath(options);
    let settings = {};
    if (fs.existsSync(file)) {
        const text = fs.readFileSync(file, 'utf8');
        try {
            settings = text.trim() ? JSON.parse(text) : {};
        } catch (error) {
            throw new Error(`${file} is not valid JSON (${error.message}) — not touching it`);
        }
    }
    const removed = removeNotifyHooks(settings);
    if (options.remove) {
        if (removed === 0) {
            process.stdout.write(`no callcanvas hook in ${file}\n`);
            return;
        }
    } else {
        const slash = (p) => p.split(path.sep).join('/');
        const cli = `"${slash(process.execPath)}" "${slash(path.resolve(__filename))}"`;
        const hook = { type: 'command', command: `${cli} notify`, timeout: 5 };
        const indexHook = { type: 'command', command: `${cli} index-hook`, timeout: 5 };
        settings.hooks = settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {};
        settings.hooks.PostToolUse = (settings.hooks.PostToolUse || []).concat([{ matcher: '*', hooks: [hook] }]);
        settings.hooks.Stop = (settings.hooks.Stop || []).concat([{ hooks: [Object.assign({}, hook), indexHook] }]);
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
    process.stdout.write(options.remove
        ? `removed the callcanvas hooks from ${file}\n`
        : `installed the callcanvas hooks (PostToolUse → notify, Stop → notify + index-hook) in ${file}\n`);
}

/**
 * Projects whose index the hook keeps up to date: the project of the cwd (Claude Code runs the hook in its
 * project directory) and the project roots of the running hosts that contain the cwd or lie inside it
 * (Neovim may have opened a sub-project) — only those that already have an index.
 */
function indexHookProjects(cwd) {
    const roots = new Set([detectProjectRoot(cwd)]);
    const within = (child, parent) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
    let names = [];
    try {
        names = fs.readdirSync(sessionDir()).filter(name => name.endsWith('.json'));
    } catch { /* no host */ }
    for (const name of names) {
        try {
            const session = JSON.parse(fs.readFileSync(path.join(sessionDir(), name), 'utf8'));
            process.kill(session.pid, 0);
            const root = path.resolve(session.projectRoot || '');
            if (within(cwd, root) || within(root, cwd)) {
                roots.add(root);
            }
        } catch { /* stale */ }
    }
    return [...roots].filter(root => existingIndexKinds(root).length > 0);
}

function pidAlive(file) {
    try {
        process.kill(parseInt(fs.readFileSync(file, 'utf8'), 10), 0);
        return true;
    } catch {
        return false;
    }
}

/**
 * `callcanvas index-hook` — the Claude Code Stop hook: update the call indexes (Java / C#) in the background.
 * Like notify it never gets in the AI's way (returns at once, prints nothing, always exits 0). A first
 * index is never built here (that is the person's call: the index lives in the project); only an
 * existing one is updated, incrementally. Turns ending during an update are folded into one more update
 * after it (index-hook.pending); the analyzer's own lock orders it against builds from elsewhere.
 */
function cmdIndexHook(options) {
    const cwd = path.resolve(options.root || process.cwd());
    for (const root of indexHookProjects(cwd)) {
        const cache = path.join(root, '.callcanvas-cache');
        if (pidAlive(path.join(cache, 'index-hook.pid'))) {
            fs.writeFileSync(path.join(cache, 'index-hook.pending'), '');
            continue;
        }
        spawn(process.execPath, [__filename, 'index-hook-run', '--root', root], {
            cwd: root, stdio: 'ignore', detached: true
        }).unref();
    }
}

/** The background worker of index-hook: `build-index` until no turn ended meanwhile. */
function cmdIndexHookRun(options) {
    const root = path.resolve(options.root);
    const cache = path.join(root, '.callcanvas-cache');
    const pidFile = path.join(cache, 'index-hook.pid');
    const pending = path.join(cache, 'index-hook.pending');
    fs.writeFileSync(pidFile, String(process.pid));
    try {
        do {
            fs.rmSync(pending, { force: true });
            spawnSync(process.execPath, [__filename, 'build-index', '--root', root, '--existing'], { cwd: root, stdio: 'ignore' });
        } while (fs.existsSync(pending));
    } finally {
        try {
            if (fs.readFileSync(pidFile, 'utf8') === String(process.pid)) {
                fs.rmSync(pidFile, { force: true });
            }
        } catch { /* gone */ }
    }
}

/**
 * `callcanvas build-index` — build (or update) the call index of this project: Java, or C# when the project
 * root is a solution's directory. `--existing` updates only the indexes already there (the index hook).
 */
async function cmdBuildIndex(options) {
    const anchor = options.file ? path.resolve(options.file) : process.cwd();
    const root = options.root ? path.resolve(options.root) : detectProjectRoot(anchor);
    const kinds = options.existing ? existingIndexKinds(root) : projectIndexKinds(root);
    for (const kind of kinds) {
        await cmdCommand(options, BUILD_INDEX_COMMANDS[kind], kind === 'csharp' ? [{ filePath: options.file ? anchor : root }] : []);
    }
}

async function cmdStatus(options) {
    const projectRoot = options.root
        ? path.resolve(options.root)
        : detectProjectRoot(options.file ? path.resolve(options.file) : process.cwd());
    const session = readSession(projectRoot);
    const alive = await isAlive(session);
    let canvases = [];
    if (alive) {
        const result = await request(session, '/api/canvases');
        canvases = (result.body && result.body.canvases) || [];
    }
    if (options.json) {
        process.stdout.write(JSON.stringify({
            projectRoot,
            running: alive,
            session: alive ? session : null,
            canvases
        }) + '\n');
        return;
    }
    if (!alive) {
        process.stdout.write(`not running (${projectRoot})\n`);
        return;
    }
    process.stdout.write(`running  pid=${session.pid}\n`);
    process.stdout.write(`  newest   ${session.url}\n`);
    if (session.bookmarkUrl && session.bookmarkUrl !== session.url) {
        process.stdout.write(`  bookmark ${session.bookmarkUrl}   (works after the first visit)\n`);
    }
    process.stdout.write(`  canvases ${canvases.length}\n`);
    for (const canvas of canvases) {
        process.stdout.write(
            `    ${canvas.latest ? '*' : ' '} ${canvas.title}\n`
            + `        ${canvas.url}\n`
        );
    }
}

function projectRootOf(options) {
    return options.root
        ? path.resolve(options.root)
        : detectProjectRoot(options.file ? path.resolve(options.file) : process.cwd());
}

/** Canvases of the project: the host's open ones (when it runs) first, then the JSON files on disk. */
async function projectCanvases(projectRoot) {
    const session = readSession(projectRoot);
    let open = [];
    if (await isAlive(session)) {
        const result = await request(session, '/api/canvases');
        open = (result.body && result.body.canvases) || [];
    }
    return listCanvases(projectRoot, open);
}

async function cmdCanvases(options) {
    const projectRoot = projectRootOf(options);
    let canvases = await projectCanvases(projectRoot);
    if (options.canvas) {
        const target = resolveCanvasArg(options.canvas, canvases);
        canvases = canvases.filter(c => c.path === target);
        if (!canvases.length) {
            canvases = [describeCanvas(target)];
        }
    }
    if (options.json) {
        process.stdout.write(JSON.stringify({ projectRoot, canvases }, null, 2) + '\n');
        return;
    }
    if (!canvases.length) {
        process.stdout.write(`no canvas (${projectRoot})\n`);
        return;
    }
    for (const canvas of canvases) {
        const flags = [canvas.open ? 'open' : '', canvas.latest ? 'latest' : ''].filter(Boolean).join(',');
        process.stdout.write(`${canvas.path}  [${canvas.kind}${flags ? ' ' + flags : ''}]  ${canvas.title}\n`);
        for (const win of canvas.windows) {
            const diff = win.baseContent
                ? 'deleted content: old line numbers, comment with --diff removed'
                : [
                    win.addedLines ? `added ${win.addedLines.join(',')}` : '',
                    win.removedLines ? `removed ${win.removedLines.join(',')}` : '',
                ].filter(Boolean).join('; ');
            process.stdout.write(`    ${win.id}  ${win.filePath}:${win.startLine}-${win.endLine}  ${win.displayName || ''}`
                + `${diff ? `  (${diff})` : ''}${Object.keys(win.comments).length ? `  comments: ${Object.keys(win.comments).length}` : ''}`
                + `${win.highlights.length ? `  highlights: ${win.highlights.join(',')}` : ''}`
                + `${win.note ? `  note: ${win.note}` : ''}\n`);
        }
    }
}

function readBatch(source) {
    const raw = source === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(path.resolve(source), 'utf8');
    const items = JSON.parse(raw);
    if (!Array.isArray(items)) {
        throw new Error('--batch must be a JSON array of {file, line, ...}');
    }
    return items;
}

async function cmdComment(options) {
    const items = options.batch
        ? readBatch(options.batch)
        : [{ file: options.file, line: options.line, text: options.text, diff: options.diff, window: options.window }];
    // --file is the commented file, not the anchor: find the project from the cwd unless --root is given
    const projectRoot = options.root ? path.resolve(options.root) : detectProjectRoot(process.cwd());
    const canvases = await projectCanvases(projectRoot);
    const target = resolveCanvasArg(options.canvas, canvases);
    const result = applyComments(target, items, { remove: options.remove === true });
    if (options.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    } else {
        process.stdout.write(`canvas ${result.path}\n`);
        for (const a of result.applied) {
            const what = options.remove ? (a.removed ? 'removed' : 'no comment') : (a.previous !== undefined ? 'replaced' : 'added');
            process.stdout.write(`  ${what}  ${a.file}:${a.line}${a.diff ? ` (${a.diff})` : ''} -> ${a.window} ${a.displayName || ''}\n`);
        }
        for (const f of result.failed) {
            process.stdout.write(`  FAILED ${f.file}:${f.line} — ${f.error}\n`);
        }
        if (result.applied.length) {
            process.stdout.write('  (reload the browser tab to see it)\n');
        }
    }
    if (result.failed.length) {
        process.exitCode = 1;
    }
}

/** `callcanvas.openCollection` — the viewer command behind `collection` (args: [{name, items, root}]). */
const COLLECTION_COMMAND = 'callcanvas.openCollection';

/**
 * `callcanvas collection --batch items.json [--name <name>]`: open one canvas of the files someone
 * (an AI) gathered. Item paths are taken relative to the cwd (or absolute) and sent absolute.
 * Prints the canvas URL (like open), then `FAILED <file:line> — <reason>` for the items it could not
 * draw (exit 1; the canvas still opens with the rest).
 */
async function cmdCollection(options) {
    if (!options.batch) {
        throw new Error('--batch <json file|-> is required ([{"file": "...", "line"?: N}])');
    }
    const items = readBatch(options.batch).map(item => {
        if (!item || typeof item.file !== 'string' || !item.file.trim()) {
            throw new Error(`each item needs a "file": ${JSON.stringify(item)}`);
        }
        const out = { file: path.resolve(item.file) };
        if (item.line !== undefined && item.line !== null) {
            out.line = Number(item.line);
        }
        return out;
    });
    const projectRoot = options.root ? path.resolve(options.root) : detectProjectRoot(process.cwd());
    let session = readSession(projectRoot);
    if (!(await isAlive(session))) {
        session = await spawnServer(projectRoot, options);
    }
    const result = await request(session, '/api/open', {
        file: projectRoot,
        line: 1,
        nvim: options.nvim || process.env.NVIM || null,
        nvimPid: options.nvimPid || null,
        command: COLLECTION_COMMAND,
        args: [{ name: options.name || 'collection', items, root: projectRoot }]
    }, commandTimeoutMs(options));
    if (!result.ok) {
        throw new Error(`host request failed: ${result.error}`);
    }
    const body = result.body;
    if (!body || body.ok !== true || !body.canvasId) {
        throw new Error((body && body.error) || 'no collection canvas was produced');
    }
    const errors = (body.value && Array.isArray(body.value.errors)) ? body.value.errors : [];
    if (options.json) {
        printOpened(session, Object.assign({}, body, { errors }), projectRoot, options);
    } else {
        printOpened(session, body, projectRoot, options);
        for (const e of errors) {
            process.stdout.write(`  FAILED ${e}\n`);
        }
    }
    if (errors.length) {
        process.exitCode = 1;
    }
}

async function cmdHighlight(options) {
    const items = options.batch
        ? readBatch(options.batch)
        : [{ file: options.file, line: options.lineSpec, diff: options.diff, window: options.window }];
    // --file is the highlighted file, not the anchor: find the project from the cwd unless --root is given
    const projectRoot = options.root ? path.resolve(options.root) : detectProjectRoot(process.cwd());
    const canvases = await projectCanvases(projectRoot);
    const target = resolveCanvasArg(options.canvas, canvases);
    const result = applyHighlights(target, items, { remove: options.remove === true });
    if (options.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    } else {
        process.stdout.write(`canvas ${result.path}\n`);
        for (const a of result.applied) {
            const what = options.remove
                ? (a.changed ? 'unhighlighted' : 'not highlighted')
                : (a.changed ? 'highlighted' : 'already highlighted');
            process.stdout.write(`  ${what}  ${a.file}:${a.line}${a.diff ? ` (${a.diff})` : ''} -> ${a.window} ${a.displayName || ''}`
                + `${a.diffShown && !options.remove ? '  [added line: shown in the diff color while the diff is displayed]' : ''}\n`);
        }
        for (const f of result.failed) {
            process.stdout.write(`  FAILED ${f.file}:${f.line} — ${f.error}\n`);
        }
        if (result.applied.some(a => a.changed)) {
            process.stdout.write('  (reload the browser tab to see it)\n');
        }
    }
    if (result.failed.length) {
        process.exitCode = 1;
    }
}

async function cmdNote(options) {
    const items = options.batch
        ? readBatch(options.batch)
        : [{
            ...(options.file ? { file: options.file } : {}),
            ...(options.lineSpec !== undefined ? { line: options.line } : {}),
            text: options.text, diff: options.diff, window: options.window,
        }];
    // --file is the window's file, not the anchor: find the project from the cwd unless --root is given
    const projectRoot = options.root ? path.resolve(options.root) : detectProjectRoot(process.cwd());
    const canvases = await projectCanvases(projectRoot);
    const target = resolveCanvasArg(options.canvas, canvases);
    const result = applyWindowNotes(target, items, { remove: options.remove === true });
    if (options.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    } else {
        process.stdout.write(`canvas ${result.path}\n`);
        for (const a of result.applied) {
            const what = options.remove
                ? (a.changed ? 'removed' : 'no note')
                : (!a.changed ? 'already' : a.previous !== undefined ? 'replaced' : 'added');
            const at = a.file ? `${a.file}:${a.line}` : a.window;
            process.stdout.write(`  ${what}  ${at} -> ${a.window} ${a.displayName || ''}\n`);
        }
        for (const f of result.failed) {
            process.stdout.write(`  FAILED ${f.file ? `${f.file}:${f.line}` : f.window} — ${f.error}\n`);
        }
        if (result.applied.some(a => a.changed)) {
            process.stdout.write('  (reload the browser tab to see it)\n');
        }
    }
    if (result.failed.length) {
        process.exitCode = 1;
    }
}

async function cmdEvidence(options) {
    const projectRoot = options.root ? path.resolve(options.root) : detectProjectRoot(process.cwd());
    const canvases = await projectCanvases(projectRoot);
    const target = resolveCanvasArg(options.canvas, canvases);
    const result = applyEvidence(target, { coverage: options.coverage, evidenceDir: options.evidence, remove: options.remove === true });
    if (options.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    } else {
        process.stdout.write(`canvas ${result.path}\n`);
        if (options.remove) {
            process.stdout.write(result.removed ? '  evidence removed\n' : '  no evidence\n');
        }
        if (result.scenarios) {
            const sc = result.scenarios;
            process.stdout.write(`  scenarios ${sc.total} (passed ${sc.passed}${sc.skipped ? `, skipped ${sc.skipped}` : ''})\n`);
        }
        const check = result.check;
        if (check && check.outside.length) {
            process.stdout.write(`  CHECK  ${check.outside.length} of ${check.sessions.length} JaCoCo run(s) in the report did not run during the e2e`
                + ` (${check.outside.map(sn => `${sn.id} ${new Date(sn.start).toISOString()}–${new Date(sn.dump).toISOString()}`).join(', ')}):`
                + ' unit / integration test coverage may be merged in, which marks lines the e2e never ran as run.'
                + ' Written anyway — ask the user whether this is the e2e run\'s report.\n');
        } else if (check && !check.checked) {
            process.stdout.write(`  CHECK  ${check.note} — ask the user when unsure.\n`);
        }
        for (const f of result.files) {
            process.stdout.write(f.stale
                ? `  STALE  ${f.file} — ${f.reason} (not hatched)\n`
                : `  ok     ${f.file}  run ${f.run} / not run ${f.notRun} lines\n`);
        }
        if (!result.ok) {
            process.stdout.write(`  FAILED ${result.error}${result.removed ? ' (evidence removed)' : ''}\n`);
        } else if (!options.remove) {
            process.stdout.write(`  ${result.files.length ? '' : 'no file of the canvas is in the coverage report; '}(reload the browser tab to see it)\n`);
        }
    }
    if (!result.ok || result.files.some(f => f.stale)) {
        process.exitCode = 1;
    }
}

function cmdEvidenceReport(options) {
    if (!options.evidence) {
        throw new Error('--evidence <dir> is required');
    }
    const result = buildEvidenceReport(options.evidence, options.out);
    if (options.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    } else {
        process.stdout.write(`report ${result.path}  (scenarios ${result.scenarios}, failed ${result.failed}, screenshots ${result.captures})\n`);
        if (result.failed) {
            process.stdout.write(`  FAILED ${result.failed} scenario(s): fix and run the e2e again before the review\n`);
        }
    }
    if (result.failed) {
        process.exitCode = 1;
    }
}

async function cmdStop(options) {
    const projectRoot = options.root
        ? path.resolve(options.root)
        : detectProjectRoot(options.file ? path.resolve(options.file) : process.cwd());
    const session = readSession(projectRoot);
    if (!(await isAlive(session))) {
        process.stdout.write('not running\n');
        return;
    }
    await request(session, '/api/shutdown', {});
    process.stdout.write('stopped\n');
}

async function main() {
    // `callcanvas canvases | head` closes stdout early: not an error
    process.stdout.on('error', (error) => {
        if (error.code === 'EPIPE') {
            process.exit(process.exitCode || 0);
        }
        throw error;
    });
    let options;
    try {
        options = parseArgs(process.argv.slice(2));
    } catch (error) {
        process.stderr.write(`${error.message}\n\n${USAGE}`);
        process.exit(2);
    }
    const command = options._[0];
    if (options.help || !command) {
        process.stdout.write(USAGE);
        return;
    }
    switch (command) {
        case 'open': await cmdOpen(options); return;
        case 'serve': await cmdServe(options); return;
        case 'command': await cmdCommand(options); return;
        case 'build-index': await cmdBuildIndex(options); return;
        case 'changeset': await cmdChangeSet(options); return;
        case 'notify':
            // A hook must not fail the tool call it follows, whatever happens here.
            try { await cmdNotify(options); } catch { /* ignore */ }
            return;
        case 'index-hook':
            // A hook must not fail the turn it follows, whatever happens here.
            try { cmdIndexHook(options); } catch { /* ignore */ }
            return;
        case 'index-hook-run':
            try { cmdIndexHookRun(options); } catch { /* ignore */ }
            return;
        case 'install-hook': await cmdInstallHook(options); return;
        case 'status': await cmdStatus(options); return;
        case 'stop': await cmdStop(options); return;
        case 'canvases': await cmdCanvases(options); return;
        case 'comment': await cmdComment(options); return;
        case 'highlight': await cmdHighlight(options); return;
        case 'note': await cmdNote(options); return;
        case 'evidence': await cmdEvidence(options); return;
        case 'evidence-report': cmdEvidenceReport(options); return;
        case 'collection': await cmdCollection(options); return;
        default:
            process.stderr.write(`unknown command: ${command}\n\n${USAGE}`);
            process.exit(2);
    }
}

main().catch((error) => {
    process.stderr.write(`callcanvas: ${error && error.message ? error.message : error}\n`);
    process.exit(1);
});
