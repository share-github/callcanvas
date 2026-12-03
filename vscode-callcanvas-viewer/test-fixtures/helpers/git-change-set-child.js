/**
 * git-change-set.js から起動される子プロセス。
 *
 * src/gitUtils.ts を TypeScript でその場でトランスパイルして読み込み（out/ の古さに左右されない。
 * 'vscode' は空のスタブ）、一時 git リポジトリで全シナリオを実行して結果を JSON で stdout に出す。
 * 結果には hash や一時ディレクトリのパスを入れない（ゴールデン比較のため）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '../..');

// 利用者の git 設定に左右されないようにする
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = 'test';
process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = 'test@example.com';
process.env.GIT_AUTHOR_DATE = process.env.GIT_COMMITTER_DATE = '2026-01-01T00:00:00Z';

// src/*.ts をその場でトランスパイルして読む（src の中の相対 import も同じく。1 ファイル 1 インスタンス）
const tsModules = new Map();
function loadTs(file) {
    if (tsModules.has(file)) return tsModules.get(file).exports;
    const ts = require(path.join(ROOT, 'node_modules/typescript'));
    const js = ts.transpileModule(fs.readFileSync(file, 'utf-8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
        fileName: file,
    }).outputText;
    const m = new Module(file);
    m.filename = file;
    m.paths = Module._nodeModulePaths(path.dirname(file));
    m.require = (id) => {
        if (id === 'vscode') return {};
        if (id.startsWith('./') || id.startsWith('../')) return loadTs(path.resolve(path.dirname(file), id) + '.ts');
        return require(id);
    };
    tsModules.set(file, m);
    m._compile(js, file);
    return m.exports;
}

const g = loadTs(path.join(ROOT, 'src/gitUtils.ts'));
const sourceText = loadTs(path.join(ROOT, 'src/sourceText.ts'));

// Shift_JIS（CRLF）のソースの 3 つの版（Node は Shift_JIS に書けないのでバイト列で持つ）
const SJIS_V1 = Buffer.from('636c61737320526563656970740d0a7b0d0a202020202f2f208be08a7a82cc955c8b4c0d0a20202020737472696e6720466f726d61742829207b2072657475726e2022897e223b207d0d0a7d0d0a', 'hex');
const SJIS_V2 = Buffer.from('636c61737320526563656970740d0a7b0d0a202020202f2f208be08a7a82cc955c8b4c816990c58d9e816a0d0a20202020737472696e6720466f726d61742829207b2072657475726e2022897e816990c58d9e816a223b207d0d0a7d0d0a', 'hex');
const SJIS_V3 = Buffer.from('636c61737320526563656970740d0a7b0d0a202020202f2f208be08a7a82cc955c8b4c816990c58d9e8145925b909490d882e88ecc82c4816a0d0a20202020737472696e6720466f726d61742829207b2072657475726e2022897e816990c58d9e816a223b207d0d0a7d0d0a', 'hex');

// ---- 一時リポジトリ ----
const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'callcanvas-gitcs-')));
process.on('exit', () => { try { fs.rmSync(repo, { recursive: true, force: true }); } catch { /* ignore */ } });

function git(...args) {
    return execFileSync('git', args, { cwd: repo, encoding: 'utf-8' }).trim();
}
function write(rel, content) {
    const p = path.join(repo, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
}
function lines(n, prefix) {
    return Array.from({ length: n }, (_, i) => `${prefix} line ${i + 1}`).join('\n') + '\n';
}
const PNG1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1, 2, 3]);
const PNG2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 9, 9, 9]);

git('init', '-q', '-b', 'main');

// c1: 初期状態（ルートコミット）
write('src/Foo.java', 'class Foo {\n    int a = 1;\n    int b = 2;\n}\n');
write('src/Gone.java', 'class Gone {\n    void bye() {}\n}\n');
write('src/Old.java', lines(20, '// old'));
write('web/app.js', 'function app() {\n  return 1;\n}\n');
write('assets/logo.png', PNG1);
write('db/schema.sql', 'CREATE TABLE t (id INT);\n');
write('pom.xml', '<project>\n  <version>1</version>\n</project>\n');
write('style.css', 'body { color: red; }\n');
git('add', '-A');
git('commit', '-q', '-m', 'c1');
const c1 = git('rev-parse', 'HEAD');

// c2: 変更・削除・リネーム（内容も少し変更）・追加・バイナリ変更・バイナリ追加
// パス順で Foo.java（変更）の直後に Gone.java（削除）が来る → 旧パーサでは削除の hunk が Foo.java に混入した
write('src/Foo.java', 'class Foo {\n    int a = 10;\n    int b = 2;\n}\n');
fs.rmSync(path.join(repo, 'src/Gone.java'));
fs.rmSync(path.join(repo, 'src/Old.java'));
write('src/New.java', lines(20, '// old').replace('// old line 5\n', '// new line 5\n'));
write('web/new.ts', 'export const x: number = 1;\n');
write('assets/logo.png', PNG2);
write('assets/data.bin', Buffer.from([0, 1, 2, 3]));
write('pom.xml', '<project>\n  <version>2</version>\n</project>\n');
git('add', '-A');
git('commit', '-q', '-m', 'c2');
const c2 = git('rev-parse', 'HEAD');

// c3: JS と SQL を変更
write('web/app.js', 'function app() {\n  return 2;\n}\n');
write('db/schema.sql', 'CREATE TABLE t (id INT);\nCREATE INDEX i ON t (id);\n');
git('add', '-A');
git('commit', '-q', '-m', 'c3');
const c3 = git('rev-parse', 'HEAD');

// 作業ツリー（ワークベンチ）: Foo.java を未コミットで変更（staged と unstaged の両方）、未登録ファイル（ワークベンチに含めない）、無視ファイル
write('src/Foo.java', 'class Foo {\n    int a = 10;\n    int b = 3;\n}\n');
git('add', 'src/Foo.java');
write('src/Foo.java', 'class Foo {\n    int a = 10;\n    int b = 3;\n    int c = 4;\n}\n');
write('web/untracked.html', '<p>hi</p>\n');
write('.gitignore', 'ignored.log\n');
write('ignored.log', 'x\n');
git('add', '.gitignore');

const hashName = { [c1]: 'c1', [c2]: 'c2', [c3]: 'c3', '4b825dc642cb6eb9a060e54bf8d69288fbee4904': 'emptyTree' };
const nameOf = (h) => (h === null ? null : (hashName[h] || `unknown:${h}`));

/** ChangedFile[] を比較用に（そのまま。キー順を固定） */
function files(list) {
    return list.map(f => {
        const o = { filePath: f.filePath, status: f.status };
        if (f.oldPath !== undefined) o.oldPath = f.oldPath;
        o.binary = f.binary;
        o.hunks = f.hunks;
        return o;
    });
}

async function errorOf(fn) {
    try { await fn(); return null; } catch (e) { return String(e.message).replace(/: .*failed.*$/, ''); }
}

const scenarios = {
    async 'resolve-target'() {
        const commit = await g.resolveChangeSetTarget(repo, { kind: 'commit', commit: c2.substring(0, 8) });
        const root = await g.resolveChangeSetTarget(repo, { kind: 'commit', commit: c1 });
        const workbench = await g.resolveChangeSetTarget(repo, { kind: 'workbench' });
        const r = (x) => ({ base: nameOf(x.base), head: nameOf(x.head) });
        return {
            commit: r(commit), rootCommit: r(root), workbench: r(workbench),
            repoRootIsRepo: (await g.getRepoRoot(path.join(repo, 'src'))) === repo,
            invalidDash: await errorOf(() => g.resolveCommit(repo, '--output=x')),
            unknown: await errorOf(() => g.resolveCommit(repo, 'no-such-rev')),
        };
    },
    'parse-target'() {
        const p = (t) => { try { return g.parseChangeSetTarget(t); } catch (e) { return { error: e.message }; } };
        return {
            single: p(' abc123 '),
            workbench: p('workbench'),
            workbenchUpper: p(' WORKBENCH '),
            empty: p(''),
            range: p('v1..v2'),
            baseDots: p('v1..'),
            headDots: p('..v2'),
            symmetric: p('a...b'),
            symmetricBaseOnly: p(' a... '),
            dotsOnly: p('..'),
            threeDotsOnly: p('...'),
            nested: p('a..b..c'),
        };
    },
    async 'resolve-range'() {
        // A..B = git diff A B、A...B = git diff A...B（base = merge-base）。片側が空なら HEAD（作業ツリーの HEAD = c3）
        const r = async (t) => {
            try {
                const x = await g.resolveChangeSetTarget(repo, g.parseChangeSetTarget(t));
                return { base: nameOf(x.base), head: nameOf(x.head) };
            } catch (e) { return { error: e.message }; }
        };
        // 親を持たない別のコミット（共通の祖先が無い）
        const orphan = execFileSync('git', ['commit-tree', '-m', 'orphan', git('rev-parse', `${c1}^{tree}`)], { cwd: repo, encoding: 'utf-8' }).trim();
        hashName[orphan] = 'orphan';
        git('update-ref', 'refs/tags/orphan', orphan);
        const twoDot = await g.resolveChangeSetTarget(repo, g.parseChangeSetTarget(`${c1}..${c3}`));
        const gitNames = execFileSync('git', ['diff', '--name-only', c1, c3], { cwd: repo, encoding: 'utf-8' }).trim().split('\n').filter(Boolean);
        return {
            twoDot: await r(`${c1.substring(0, 8)}..${c3}`),
            threeDot: await r(`${c3}...${c2}`),
            threeDotForward: await r(`${c1}...${c3}`),
            baseOnly: await r(`${c1}..`),
            headOnly: await r(`..${c2}`),
            sameFilesAsGitDiff: JSON.stringify(files(await g.getChangeSetFiles(repo, twoDot)).map(f => f.filePath).sort()) === JSON.stringify(gitNames.sort()),
            unknownBase: await r('no-such-rev..HEAD'),
            unknownHead: await r(`${c1}...no-such-rev`),
            noMergeBase: await r('orphan...HEAD'),
            noMergeBaseTwoDot: await r('orphan..HEAD'),
        };
    },
    async 'range-candidates'() {
        // 範囲の候補（ローカルブランチ → 直近のコミット。比較先は今のブランチが先頭・比較元と同じコミットは出さない）と分岐の判定。
        // ブランチを足すだけ（作業ツリーは変えない）。feature は c2 から分岐した c4、stale は c1（main の祖先）
        const tree = git('rev-parse', `${c2}^{tree}`);
        const c4 = execFileSync('git', ['commit-tree', '-p', c2, '-m', 'c4 on feature', tree], { cwd: repo, encoding: 'utf-8' }).trim();
        hashName[c4] = 'c4';
        git('branch', 'feature', c4);
        git('branch', 'stale', c1);
        const src = await g.listRangeRevSource(repo);
        const show = (list) => list.map(c => `${c.kind}:${c.kind === 'commit' ? nameOf(c.hash) : c.rev}${c.current ? '*' : ''}:${c.subject}`);
        const detached = { ...src, branches: src.branches.map(b => ({ ...b, current: false })) };
        const out = {
            base: show(g.rangeRevCandidates(src, 'base')),
            head: show(g.rangeRevCandidates(src, 'head')),
            headExcludingMain: show(g.rangeRevCandidates(src, 'head', c3)),
            headDetached: show(g.rangeRevCandidates(detached, 'head')),
            commitRevsAreShort: src.commits.every(c => c.hash.startsWith(c.rev) && c.rev.length < c.hash.length),
            limit: (await g.listRangeRevSource(repo, 2)).commits.length,
            mainFeatureDiverged: await g.isDiverged(repo, c3, c4),
            staleMainDiverged: await g.isDiverged(repo, c1, c3),
            mainStaleDiverged: await g.isDiverged(repo, c3, c1),
            staleIsAncestorOfMain: await g.isAncestor(repo, c1, c3),
            mainIsAncestorOfStale: await g.isAncestor(repo, c3, c1),
        };
        git('branch', '-D', 'feature', 'stale');
        return out;
    },
    async 'single-commit'() {
        const range = await g.resolveChangeSetTarget(repo, { kind: 'commit', commit: c2 });
        return files(await g.getChangeSetFiles(repo, range));
    },
    async 'root-commit'() {
        const range = await g.resolveChangeSetTarget(repo, { kind: 'commit', commit: c1 });
        return files(await g.getChangeSetFiles(repo, range)).map(f => ({ filePath: f.filePath, status: f.status, binary: f.binary, hunkCount: f.hunks.length }));
    },
    async 'workbench'() {
        // git diff HEAD と同じ: ステージ済み＋未ステージの追跡ファイルだけ（未登録の web/untracked.html・無視ファイルは含めない）
        const range = await g.resolveChangeSetTarget(repo, { kind: 'workbench' });
        const list = files(await g.getChangeSetFiles(repo, range));
        const gitDiffHead = execFileSync('git', ['diff', 'HEAD', '--name-only'], { cwd: repo, encoding: 'utf-8' }).trim().split('\n').filter(Boolean);
        return { files: list, sameAsGitDiffHead: JSON.stringify(list.map(f => f.filePath)) === JSON.stringify(gitDiffHead.sort()) };
    },
    async 'deleted-hunk-not-mixed'() {
        // 既存の「コミット差分表示」と同じコマンドの出力をパースする
        const out = execFileSync('git', ['show', '-m', c2, '--unified=0', '--no-color'], { cwd: repo, encoding: 'utf-8' });
        return g.parseGitDiffDetailed(out).map(d => ({
            filePath: d.filePath, oldPath: d.oldPath, binary: d.binary,
            removed: d.hunks.reduce((n, h) => n + h.lines.filter(l => l.type === 'remove').length, 0),
            added: d.hunks.reduce((n, h) => n + h.lines.filter(l => l.type === 'add').length, 0),
        }));
    },
    async 'file-content'() {
        const r2 = await g.resolveChangeSetTarget(repo, { kind: 'commit', commit: c2 });
        const rWt = await g.resolveChangeSetTarget(repo, { kind: 'workbench' });
        return {
            baseOfDeleted: await g.getBaseContent(repo, r2, 'src/Gone.java'),
            headOfDeleted: await g.getHeadContent(repo, r2, 'src/Gone.java'),
            headOfFooAtC2: await g.getHeadContent(repo, r2, 'src/Foo.java'),
            headOfFooWorktree: await g.getHeadContent(repo, rWt, 'src/Foo.java'),
            baseOfRenamedOld: (await g.getBaseContent(repo, r2, 'src/Old.java')).split('\n').length,
            missingInWorktree: await g.getHeadContent(repo, rWt, 'src/Gone.java'),
            binaryLength: (await g.getFileAtRevision(repo, c2, 'assets/data.bin')).length,
        };
    },
    async 'worktree-match'() {
        const paths = ['src/Foo.java', 'web/app.js', 'src/New.java', 'src/Gone.java', 'web/untracked.html', 'assets/logo.png'];
        const atC3 = await g.getWorktreeMatchMap(repo, c3, paths);
        const atC2 = await g.getWorktreeMatchMap(repo, c2, paths);
        const atNull = await g.getWorktreeMatchMap(repo, null, paths);
        return {
            headC3: Object.fromEntries(atC3),
            headC2: Object.fromEntries(atC2),
            headNull: Object.fromEntries(atNull),
            singleMismatch: await g.isHeadContentSameAsWorktree(repo, c3, 'src/Foo.java'),
            singleMatch: await g.isHeadContentSameAsWorktree(repo, c3, 'db/schema.sql'),
            singleNull: await g.isHeadContentSameAsWorktree(repo, null, 'src/Foo.java'),
        };
    },
    'parse-special-paths'() {
        // 空白・クォートの要るパス・バイナリ・モードだけの変更（hunk も ---/+++ も無い）
        const out = [
            'diff --git a/docs/my file.bin b/docs/my file.bin',
            'index 1111111..2222222 100644',
            'Binary files a/docs/my file.bin and b/docs/my file.bin differ',
            'diff --git "a/q\\"uote \\303\\274.txt" "b/q\\"uote \\303\\274.txt"',
            'index 1111111..2222222 100644',
            '--- "a/q\\"uote \\303\\274.txt"',
            '+++ "b/q\\"uote \\303\\274.txt"',
            '@@ -1 +1 @@',
            '-a',
            '+b',
            'diff --git a/run.sh b/run.sh',
            'old mode 100644',
            'new mode 100755',
            'diff --git a/x y.txt b/z w.txt',
            'similarity index 100%',
            'rename from x y.txt',
            'rename to z w.txt',
            '',
        ].join('\n');
        return g.parseGitDiffDetailed(out);
    },
    'classify-block'() {
        const paths = [
            'src/main/java/a/Foo.java', 'A.JAVA',
            'src/Api/UsersController.cs', 'B.CS', 'tools/build.csx',
            'web/index.html', 'web/x.htm', 'web/f.xhtml', 'WEB-INF/a.jsp', 'WEB-INF/b.jspf', 'WEB-INF/c.jspx', 'WEB-INF/t.tag',
            'tpl/a.ftl', 'tpl/b.ftlh', 'view/page.mayaa', 'tpl/c.vm', 'templates/order.th.html', 'x.thymeleaf',
            'a.js', 'b.jsx', 'c.mjs', 'd.cjs', 'e.ts', 'f.tsx', 'g.d.ts', 'h.mts', 'i.vue',
            'pom.xml', 'mapper/OrderMapper.XML',
            'db/V1__init.sql', 'q.SQL',
            'style.css', 'a.scss', 'README.md', 'Makefile', '.gitignore', 'logo.png', 'app.properties', 'b.yml', 'data.json', 'x.xsd', 'noext', 'dir.java/file', '',
        ];
        const each = Object.fromEntries(paths.map(p => [p, g.classifyBlock(p)]));
        const grouped = g.classifyFiles(paths.map(filePath => ({ filePath })));
        const counts = Object.fromEntries(Object.entries(grouped).map(([k, v]) => [k, v.length]));
        const total = Object.values(counts).reduce((a, b) => a + b, 0);
        return { each, counts, inputCount: paths.length, total, order: g.BLOCK_ORDER };
    },
    async 'classify-change-set'() {
        // 実際の変更集合（コミット c2）で漏れが無いこと
        const range = await g.resolveChangeSetTarget(repo, { kind: 'commit', commit: c2 });
        const list = await g.getChangeSetFiles(repo, range);
        const grouped = g.classifyFiles(list);
        const byBlock = Object.fromEntries(Object.entries(grouped).map(([k, v]) => [k, v.map(f => f.filePath)]));
        const total = Object.values(grouped).reduce((a, v) => a + v.length, 0);
        return { inputCount: list.length, total, byBlock };
    },
    async 'non-utf8'() {
        // .NET Framework 時代の Shift_JIS のソース: 差分の行・git show の内容・作業ツリーの内容が化けない。
        // UTF-8 のファイルと同じ差分に混ざっても行ごとに読む。ANSI コードページは環境で違うので shift_jis に固定する
        sourceText.setFallbackEncodingForTest('shift_jis');
        const r = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'callcanvas-sjis-')));
        try {
            const rg = (...args) => execFileSync('git', args, { cwd: r, encoding: 'utf-8' }).trim();
            const w = (rel, buf) => { const p = path.join(r, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, buf); };
            rg('init', '-q', '-b', 'main');
            w('Receipt.cs', SJIS_V1);
            w('Notes.cs', Buffer.from('// メモ\nclass Notes {}\n', 'utf-8'));
            rg('add', '.');
            rg('commit', '-q', '-m', 'v1');
            w('Receipt.cs', SJIS_V2);
            w('Notes.cs', Buffer.from('// メモ（更新）\nclass Notes {}\n', 'utf-8'));
            rg('commit', '-q', '-am', 'v2');
            const head = rg('rev-parse', 'HEAD');
            const range = await g.resolveChangeSetTarget(r, { kind: 'commit', commit: head });
            const files = await g.getChangeSetFiles(r, range);
            // 作業ツリー（ワークベンチ）の Shift_JIS
            w('Receipt.cs', SJIS_V3);
            const wb = await g.resolveChangeSetTarget(r, { kind: 'workbench' });
            const wbFiles = await g.getChangeSetFiles(r, wb);
            return {
                commitFiles: files.map(f => ({ filePath: f.filePath, hunks: f.hunks })),
                base: await g.getBaseContent(r, range, 'Receipt.cs'),
                head: await g.getHeadContent(r, range, 'Receipt.cs'),
                workbenchHunks: wbFiles.map(f => ({ filePath: f.filePath, hunks: f.hunks })),
                worktree: await g.getHeadContent(r, wb, 'Receipt.cs'),
                bom: sourceText.decodeSource(Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from('円', 'utf-8')])),
            };
        } finally {
            sourceText.setFallbackEncodingForTest(null);
            fs.rmSync(r, { recursive: true, force: true });
        }
    },
    async 'live'() {
        // ライブ: 専用の一時リポジトリ（ほかのシナリオの作業ツリーを変えない）
        const r = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'callcanvas-live-')));
        try {
            const rg = (...args) => execFileSync('git', args, { cwd: r, encoding: 'utf-8' }).trim();
            const w = (rel, content) => { const p = path.join(r, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content); };
            rg('init', '-q', '-b', 'main');
            w('.gitignore', '*.log\n');
            w('src/A.java', 'class A {}\n');
            w('kept.log', 'tracked but ignored\n');
            rg('add', '.gitignore', 'src/A.java');
            rg('add', '-f', 'kept.log');
            rg('commit', '-q', '-m', 'base');
            const base = rg('rev-parse', 'HEAD');
            const start = await g.snapshotWorktree(r);
            // AI の作業: 追跡ファイルの変更・未追跡ファイルの追加・無視ファイル・CallCanvas 自身の出力
            w('src/A.java', 'class A { void f() {} }\n');
            w('src/B.java', 'class B {}\n');
            w('debug.log', 'ignored\n');
            w('build/call-hierarchy-output/callcanvas_changeset_live_x.json', '{}\n');
            w('build/call-hierarchy-output/callcanvas_changeset_live_x.json.pending', '{}\n');
            w('sub/.callcanvas-cache/call-index.meta', 'x\n');
            w('.callcanvas-temp-123/out.json', '{}\n');
            w('web/page_callcanvas.json', '{}\n');
            const indexBefore = rg('write-tree');
            const statusBefore = rg('status', '--porcelain');
            const head = await g.snapshotWorktree(r);
            const paths = rg('ls-tree', '-r', '--name-only', head).split('\n');
            const rangeFromStart = await g.resolveChangeSetTarget(r, { kind: 'live', base: start, head });
            const rangeFromCommit = await g.resolveChangeSetTarget(r, { kind: 'live', base, head });
            const filesOf = async (range) => (await g.getChangeSetFiles(r, range)).map(f => ({ filePath: f.filePath, status: f.status }));
            const filesFromStartBeforeCommit = await filesOf(rangeFromStart);
            // AI が出力ごと `git add -A` でコミットしても（このリポジトリは出力を ignore していない）差分に出力は出ない
            rg('add', '-A');
            rg('commit', '-q', '-m', 'ai commits everything');
            w('build/call-hierarchy-output/callcanvas_changeset_live_x.json.pending', '{"rewritten": true}\n');
            const afterCommit = await g.snapshotWorktree(r);
            const filesAfterAiCommit = await filesOf(await g.resolveChangeSetTarget(r, { kind: 'live', base: start, head: afterCommit }));
            const p = (t) => { try { return g.parseLiveArg(t); } catch (e) { return { error: e.message }; } };
            return {
                startEqualsBaseTree: start === rg('rev-parse', `${base}^{tree}`),
                sameTreeTwice: head === await g.snapshotWorktree(r),
                treePaths: paths,
                indexUntouched: indexBefore === rg('write-tree'),
                statusUntouched: statusBefore === rg('status', '--porcelain'),
                headUntouched: rg('rev-parse', 'HEAD') === base,
                resolvedKeepsHashes: rangeFromStart.base === start && rangeFromStart.head === head && rangeFromCommit.base === base,
                filesFromStart: filesFromStartBeforeCommit,
                filesAfterAiCommit,
                rewrittenOutputKeepsTree: afterCommit === rg('rev-parse', 'HEAD^{tree}'),
                // 出力が追跡済みになって tree は変わっても、出力以外の差は無い（作り直さない）
                differsAfterAiCommit: await g.snapshotsDiffer(r, head, afterCommit),
                differsWithRealChange: await g.snapshotsDiffer(r, start, head),
                filesFromCommit: await filesOf(rangeFromCommit),
                worktreeMatches: Object.fromEntries(await g.getWorktreeMatchMap(r, head, ['src/A.java', 'src/B.java'])),
                parse: {
                    live: p(' live '), upper: p('LIVE'), withBase: p('live:abc123'), commit: p('abc123'),
                    workbench: p('workbench'), empty: p('live:'), range: p('live:a..b'), dash: p('live:--x'),
                },
                unknownBase: await errorOf(() => g.resolveLiveBase(r, 'no-such-rev')),
            };
        } finally {
            fs.rmSync(r, { recursive: true, force: true });
        }
    },
};

(async () => {
    const out = {};
    for (const [name, fn] of Object.entries(scenarios)) {
        try { out[name] = await fn(); } catch (e) { out[name] = { __error: e.stack || String(e) }; }
    }
    process.stdout.write(JSON.stringify(out));
})();
