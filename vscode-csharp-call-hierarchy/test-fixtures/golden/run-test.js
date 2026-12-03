#!/usr/bin/env node
/**
 * C# Call Hierarchy 拡張の API テスト（ゴールデン）。
 *
 *   node test-fixtures/golden/run-test.js           # 実行
 *   node test-fixtures/golden/run-test.js --update  # expected/*.json を書き直す
 *
 * vscode を最小のスタブに差し替えて out/extension.js を activate し、登録されたコマンドを
 * sample-project/sample-dotnet-app に対して呼ぶ（解析器は resources/cs-analyzer。先に npm run compile と
 * npm run build-analyzer、サンプルは dotnet restore 済みであること）。
 * 解析結果の中身は解析器のテスト（cs-analyzer の GoldenFileTest）が見るので、ここでは拡張の受け渡し
 * （シグネチャの解決・相対パス・方向と深さの引き渡し・失敗の返し方・Open Viewer の保存先）を見る。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const extensionRoot = path.resolve(__dirname, '../..');
const repoRoot = path.resolve(extensionRoot, '..');
const sampleDir = path.join(repoRoot, 'sample-project', 'sample-dotnet-app');
const expectedDir = path.join(__dirname, 'expected');
const UPDATE = process.argv.includes('--update');

for (const required of [path.join(extensionRoot, 'out', 'extension.js'), path.join(extensionRoot, 'resources', 'cs-analyzer', 'callcanvas-cs-analyzer.dll')]) {
    if (!fs.existsSync(required)) {
        console.error(`ERROR: ${required} がありません（npm run compile && npm run build-analyzer）`);
        process.exit(1);
    }
}

// ---- vscode のスタブ ----
const commands = new Map();
const executed = [];
const messages = [];
const logLines = [];
const settings = {};
let activeEditor = null;
class Uri {
    constructor(fsPath) { this.fsPath = fsPath; }
    static file(p) { return new Uri(p); }
}
const workspaceFolder = { uri: Uri.file(sampleDir), name: 'sample-dotnet-app', index: 0 };
const vscodeStub = {
    Uri,
    ProgressLocation: { Notification: 15 },
    commands: {
        registerCommand(id, cb) { commands.set(id, cb); return { dispose() {} }; },
        async executeCommand(id, ...args) { executed.push({ id, args }); },
    },
    window: {
        createOutputChannel() { return { appendLine(line) { logLines.push(line); if (process.env.DEBUG) { console.log('    | ' + line); } }, dispose() {} }; },
        showErrorMessage(m) { messages.push(['error', m]); },
        showWarningMessage(m) { messages.push(['warning', m]); },
        showInformationMessage(m) { messages.push(['info', m]); },
        withProgress(_options, task) { return task({ report() {} }); },
        get activeTextEditor() { return activeEditor; },
    },
    workspace: {
        get workspaceFolders() { return [workspaceFolder]; },
        getWorkspaceFolder(uri) { return uri.fsPath.startsWith(sampleDir + path.sep) ? workspaceFolder : undefined; },
        getConfiguration(section) {
            return { get: (key, fallback) => (settings[`${section}.${key}`] ?? fallback) };
        },
    },
};
const originalResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
    if (request === 'vscode') { return 'vscode'; }
    return originalResolve.call(this, request, ...rest);
};
require.cache.vscode = { id: 'vscode', filename: 'vscode', loaded: true, exports: vscodeStub };

const extension = require(path.join(extensionRoot, 'out', 'extension.js'));
const ext = () => extension;
extension.activate({ extensionPath: extensionRoot, subscriptions: [] });

// ---- テスト ----
let pass = 0;
let fail = 0;
function check(name, ok, detail) {
    if (ok) { pass++; console.log(`  PASS ${name}`); } else { fail++; console.log(`  FAIL ${name}${detail ? `\n       ${detail}` : ''}`); }
}

/** rootDir（実行環境の絶対パス）を伏せて expected/<name>.json と比べる */
function checkGolden(name, value) {
    const normalized = JSON.parse(JSON.stringify(value));
    if (normalized?.metadata?.rootDir) { normalized.metadata.rootDir = '<workspace>'; }
    const text = JSON.stringify(normalized, null, 2) + '\n';
    const file = path.join(expectedDir, `${name}.json`);
    if (UPDATE) {
        fs.mkdirSync(expectedDir, { recursive: true });
        fs.writeFileSync(file, text);
        check(`${name} (updated)`, true);
        return;
    }
    const expected = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : null;
    check(name, expected === text, expected === null ? `expected がありません: ${file}` : 'expected と違います（意図した変更なら --update）');
}

const controller = 'src/Sample.Api/Controllers/UsersController.cs';
const controllerAbs = path.join(sampleDir, controller);

/** 条件が成り立つまで待つ（裏で動くインデックスの構築） */
async function waitFor(predicate, timeoutMs) {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
        if (predicate()) { return true; }
        await new Promise(r => setTimeout(r, 200));
    }
    return predicate();
}

const indexDir = path.join(sampleDir, '.callcanvas-cache', 'cs');

async function main() {
    console.log('C# Call Hierarchy extension API');
    // インデックスが無い状態から始める（最初の解析で裏で作られる）
    fs.rmSync(indexDir, { recursive: true, force: true });

    check('API コマンドが登録される',
        ['csCallHierarchy.openCallCanvasViewer', 'csCallHierarchy.resolveMethodSignature', 'csCallHierarchy.resolveMethodSignatures', 'csCallHierarchy.analyzeMethod',
            'csCallHierarchy.analyzeFileDeps', 'csCallHierarchy.buildIndex']
            .every(id => commands.has(id)));

    // シグネチャの解決（相対パスはワークスペースから）
    const sig = await commands.get('csCallHierarchy.resolveMethodSignature')(controller, 25);
    check('resolveMethodSignature（相対パス）', sig === 'Sample.Api.Controllers.UsersController#Get(int)', sig);
    const sigs = await commands.get('csCallHierarchy.resolveMethodSignatures')(controllerAbs, [1, 14, 19, 36, 49]);
    checkGolden('resolve-lines', sigs);
    const missing = await commands.get('csCallHierarchy.resolveMethodSignature')('src/Nope.cs', 1);
    check('resolveMethodSignature（無いファイルは null）', missing === null);

    // 解析（outgoing の 1 段 = Analyze Next Level と同じ呼び方）
    const next = await commands.get('csCallHierarchy.analyzeMethod')({ filePath: controller, methodSignature: sig, depth: 1 });
    check('analyzeMethod outgoing depth 1 が成功', next.success === true, next.error);
    checkGolden('analyze-next-level', next.data);

    // 最初の解析のあと、インデックスが無いので裏で作る（作り終わるまでの解析は読み込んだソリューション）
    check('インデックスが無ければ裏で作る',
        await waitFor(() => logLines.some(l => l.includes('[Auto-Index] done')), 120000) && ext().indexVersion(path.join(sampleDir, 'SampleDotnetApp.sln')) === ext().CS_INDEX_VERSION,
        logLines.filter(l => /Auto-Index|call index/.test(l)).join(' / '));

    // incoming（ルートまで）
    const incoming = await commands.get('csCallHierarchy.analyzeMethod')({
        filePath: path.join(sampleDir, 'src/Sample.Domain/Repositories/InMemoryUserRepository.cs'),
        methodSignature: 'Sample.Domain.Repositories.InMemoryUserRepository#FindById(int)',
        direction: 'incoming',
    });
    check('analyzeMethod incoming が成功', incoming.success === true, incoming.error);
    check('incoming の記録は direction=incoming・depth=-1',
        incoming.data?.metadata?.analysis?.direction === 'incoming' && incoming.data?.metadata?.analysis?.depth === -1);
    check('解析器は常駐し（起動は 1 回）、インデックスができた後の解析はインデックスから辿る',
        logLines.filter(l => l.includes(' serve')).length === 1 && logLines.some(l => l.includes('using the call index')),
        logLines.filter(l => /serve|loaded in|reused|call index/.test(l)).join(' / '));

    // 起点が無い: 失敗を返す（キャンバスを空で置き換えさせない）
    const notFound = await commands.get('csCallHierarchy.analyzeMethod')({ filePath: controller, methodSignature: 'Nope#Missing()', depth: 1 });
    check('analyzeMethod 起点なしは success=false', notFound.success === false && /Root not resolved/.test(notFound.error || ''), notFound.error);

    // dotnet の指定が誤っている: 失敗を返し、理由を出す
    settings['csCallHierarchy.dotnetPath'] = '/nonexistent/dotnet';
    const noDotnet = await commands.get('csCallHierarchy.analyzeMethod')({ filePath: controller, methodSignature: sig, depth: 1 });
    check('dotnetPath が無ければ success=false と理由', noDotnet.success === false && /dotnetPath/.test(noDotnet.error || ''), noDotnet.error);
    delete settings['csCallHierarchy.dotnetPath'];

    // Open Viewer: カーソル位置から制限なしで解析し、ソリューションの build/call-hierarchy-output/ に保存して Viewer を開く
    activeEditor = { document: { uri: Uri.file(controllerAbs) }, selection: { active: { line: 34 } } };
    const outDir = path.join(sampleDir, 'build', 'call-hierarchy-output');
    const expectedJson = path.join(outDir, 'callcanvas_UsersController_Create.json');
    fs.rmSync(expectedJson, { force: true });
    executed.length = 0;
    await commands.get('csCallHierarchy.openCallCanvasViewer')();
    const opened = executed.find(e => e.id === 'callcanvas.openViewerWithFile');
    check('openCallCanvasViewer が保存して Viewer を開く', fs.existsSync(expectedJson) && opened && opened.args[0].fsPath === expectedJson,
        JSON.stringify({ exists: fs.existsSync(expectedJson), executed, messages }));
    if (fs.existsSync(expectedJson)) {
        const saved = JSON.parse(fs.readFileSync(expectedJson, 'utf-8'));
        check('保存したキャンバスは depth -1 の outgoing', saved.metadata.analysis.depth === -1 && saved.metadata.analysis.root === 'Sample.Api.Controllers.UsersController#Create(string,string)');
    }

    // メンバーの無い行: 警告を出して何もしない
    activeEditor = { document: { uri: Uri.file(controllerAbs) }, selection: { active: { line: 0 } } };
    messages.length = 0;
    executed.length = 0;
    await commands.get('csCallHierarchy.openCallCanvasViewer')();
    check('メンバーの無い行は警告だけ', messages.some(m => m[0] === 'warning') && executed.length === 0, JSON.stringify(messages));

    // buildIndex コマンド（nvim の callcanvas build-index）: あれば差分で更新する（ディスクと同じなら何もしない）
    const built = await commands.get('csCallHierarchy.buildIndex')({ filePath: controller });
    check('buildIndex が成功し、変わっていなければ更新しない', built.success === true && logLines.some(l => l.includes('the call index is up to date')),
        JSON.stringify(built));

    extension.deactivate();
    fs.rmSync(indexDir, { recursive: true, force: true });
    console.log(`\nPASS ${pass}, FAIL ${fail}`);
    process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => { console.error(e); process.exit(1); });
