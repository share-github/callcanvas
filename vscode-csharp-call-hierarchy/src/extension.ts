import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DotnetNotFoundError, EXIT_ROOT_NOT_FOUND, describeFailure, disposeAnalyzers, findDotnet, runAnalyzer, runAnalyzerOnce } from './analyzer';

/** 解析の深さの既定（制限なし。outgoing は呼び出し先が尽きるまで、incoming はルートまで） */
const UNLIMITED_DEPTH = -1;

/**
 * 解析器の呼び出しインデックスの版（cs-analyzer の CallIndex.Version と一緒に上げる）。
 * 版が違うインデックスは解析器が使わないので、無いときと同じく裏で作り直す
 */
export const CS_INDEX_VERSION = 2;

type AnalyzeResult = { success: boolean; data?: any; error?: string };

let outputChannel: vscode.OutputChannel;
let extensionPath = '';

function log(message: string): void {
    outputChannel?.appendLine(message);
}

export function activate(context: vscode.ExtensionContext): void {
    outputChannel = vscode.window.createOutputChannel('C# Call Hierarchy');
    extensionPath = context.extensionPath;

    const openViewerCommand = vscode.commands.registerCommand(
        'csCallHierarchy.openCallCanvasViewer',
        async () => {
            const jsonPath = await exportCallCanvas();
            if (jsonPath) {
                await vscode.commands.executeCommand('callcanvas.openViewerWithFile', vscode.Uri.file(jsonPath));
            }
        }
    );

    // 行を含むメンバーのシグネチャ（Viewer の Analyze Next Level・ルート再解析が使う）
    const resolveMethodSignatureCommand = vscode.commands.registerCommand(
        'csCallHierarchy.resolveMethodSignature',
        async (filePath: string, lineNumber: number): Promise<string | null> => {
            const signatures = await resolveSignatures(filePath, [lineNumber]);
            const signature = signatures ? signatures[0] : null;
            log(`[API] resolveMethodSignature: ${filePath}:${lineNumber} -> ${signature || 'null'}`);
            return signature;
        }
    );

    // resolveMethodSignature の複数行版（1 ファイルを 1 回読むだけ）。変更集合キャンバスが hunk をメンバーに当てるのに使う
    const resolveMethodSignaturesCommand = vscode.commands.registerCommand(
        'csCallHierarchy.resolveMethodSignatures',
        async (filePath: string, lineNumbers: number[]): Promise<(string | null)[] | null> => {
            log(`[API] resolveMethodSignatures: ${filePath} (${lineNumbers.length} lines)`);
            return resolveSignatures(filePath, lineNumbers);
        }
    );

    const analyzeMethodCommand = vscode.commands.registerCommand(
        'csCallHierarchy.analyzeMethod',
        async (params: {
            filePath: string;
            methodSignature: string;
            depth?: number;
            direction?: 'outgoing' | 'incoming';
        }): Promise<AnalyzeResult> => {
            const depth = params.depth ?? UNLIMITED_DEPTH;
            log(`[API] analyzeMethod: ${params.methodSignature} (depth=${depth}, direction=${params.direction || 'outgoing'})`);
            const absolute = resolveFilePath(params.filePath);
            if (!absolute) {
                return { success: false, error: `File not found: ${params.filePath}` };
            }
            const output = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'callcanvas-cs-')), 'callcanvas.json');
            try {
                const result = await analyze(absolute, params.methodSignature, params.direction || 'outgoing', depth, output);
                if (result.success) {
                    log(`[API] analyzeMethod success: ${result.data.windows?.length || 0} windows`);
                    ensureIndexInBackground(absolute, result.data);
                } else {
                    log(`[API] analyzeMethod failed: ${result.error}`);
                }
                return result;
            } finally {
                fs.rmSync(path.dirname(output), { recursive: true, force: true });
            }
        }
    );

    // ファイル単位の表示（Viewer の requestFileDeps）: 全文のウィンドウと型参照によるファイル間の依存（javaCallHierarchy.analyzeFileDeps と同じ形）
    const analyzeFileDepsCommand = vscode.commands.registerCommand(
        'csCallHierarchy.analyzeFileDeps',
        async (params: { files: string[] }): Promise<AnalyzeResult> => {
            const files = (params?.files || []).map(f => resolveFilePath(f));
            if (files.length === 0 || files.some(f => !f)) {
                return { success: false, error: `File not found: ${(params?.files || []).filter((_, i) => !files[i]).join(', ')}` };
            }
            const output = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'callcanvas-cs-')), 'file-deps.json');
            try {
                const dotnet = findDotnet(dotnetPathSetting());
                const workspace = workspaceRootOf(files[0]!);
                const args = ['file-deps', '--workspace', workspace, '--files', JSON.stringify(files), '--output', output];
                const project = vscode.workspace.getConfiguration('csCallHierarchy').get<string>('projectPath', '');
                if (project) { args.push('--project', path.resolve(workspace, project)); }
                const result = await runAnalyzer(extensionPath, dotnet, args, log);
                if (result.code !== 0 || !fs.existsSync(output)) {
                    return { success: false, error: describeFailure(result) };
                }
                return { success: true, data: JSON.parse(fs.readFileSync(output, 'utf-8')) };
            } catch (error) {
                return { success: false, error: error instanceof Error ? error.message : String(error) };
            } finally {
                fs.rmSync(path.dirname(output), { recursive: true, force: true });
            }
        }
    );

    // 呼び出しインデックスを作る・差分で更新する（nvim ホストの callcanvas build-index・:CallCanvasBuildIndex もこれ）。
    // 起点は filePath（.cs かディレクトリ）→ エディタのファイル → ワークスペースフォルダ
    const buildIndexCommand = vscode.commands.registerCommand(
        'csCallHierarchy.buildIndex',
        async (params?: { filePath?: string }): Promise<AnalyzeResult> => {
            const anchor = (params?.filePath && resolveFilePath(params.filePath))
                || vscode.window.activeTextEditor?.document.uri.fsPath
                || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
            if (!anchor) {
                return { success: false, error: 'C# のソリューションを探す起点がありません（ファイルを開くか filePath を渡してください）' };
            }
            const result = await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: 'C# の呼び出しインデックスを作っています',
                cancellable: false
            }, () => buildIndex(anchor));
            if (!result.success) {
                vscode.window.showErrorMessage(`インデックスを作れませんでした: ${result.error}`);
            }
            return result;
        }
    );

    context.subscriptions.push(
        buildIndexCommand,
        analyzeFileDepsCommand,
        openViewerCommand,
        resolveMethodSignatureCommand,
        resolveMethodSignaturesCommand,
        analyzeMethodCommand,
        outputChannel
    );
    log('C# Call Hierarchy extension activated');
}

/** カーソル位置のメンバーから呼び出し先を辿り（制限なし）、キャンバスの JSON を書いてそのパスを返す */
async function exportCallCanvas(): Promise<string | null> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
        vscode.window.showErrorMessage('No active editor');
        return null;
    }
    const filePath = editor.document.uri.fsPath;
    const line = editor.selection.active.line + 1;
    log(`=== Export CallCanvas JSON (C#) ===`);
    log(`File: ${filePath}, Line: ${line}`);

    const signatures = await resolveSignatures(filePath, [line]);
    const signature = signatures ? signatures[0] : null;
    if (!signature) {
        vscode.window.showWarningMessage('カーソル位置にメソッド・コンストラクタ・プロパティが見つかりませんでした');
        return null;
    }

    const tempOutput = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'callcanvas-cs-')), 'callcanvas.json');
    try {
        const result = await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: `C# の呼び出しを解析中: ${signature}`,
            cancellable: false
        }, () => analyze(filePath, signature, 'outgoing', UNLIMITED_DEPTH, tempOutput));
        if (!result.success) {
            vscode.window.showErrorMessage(`解析失敗: ${result.error}`);
            return null;
        }

        ensureIndexInBackground(filePath, result.data);
        // 保存先は読み込んだソリューション / プロジェクトのディレクトリの build/call-hierarchy-output/（Java 拡張と同じ置き場所）
        const workspace = workspaceRootOf(filePath);
        const projectFile = result.data.metadata?.projectFile as string | undefined;
        const baseDir = projectFile ? path.dirname(path.resolve(workspace, projectFile)) : workspace;
        const outDir = path.join(baseDir, 'build', 'call-hierarchy-output');
        fs.mkdirSync(outDir, { recursive: true });
        const jsonPath = path.join(outDir, `callcanvas_${fileNameFor(signature)}.json`);
        fs.writeFileSync(jsonPath, JSON.stringify(result.data, null, 2), 'utf-8');
        log(`Saved: ${jsonPath}`);
        return jsonPath;
    } finally {
        fs.rmSync(path.dirname(tempOutput), { recursive: true, force: true });
    }
}

async function resolveSignatures(filePath: string, lines: number[]): Promise<(string | null)[] | null> {
    try {
        const absolute = resolveFilePath(filePath);
        if (!absolute) {
            log(`[API] File not found: ${filePath}`);
            return null;
        }
        const dotnet = findDotnet(dotnetPathSetting());
        const result = await runAnalyzer(extensionPath, dotnet, ['resolve', '--file', absolute, '--lines', lines.join(',')], log);
        if (result.code !== 0) {
            log(`[API] resolve failed: ${describeFailure(result)}`);
            return null;
        }
        return JSON.parse(result.stdout.trim());
    } catch (error) {
        log(`[API] resolve error: ${error instanceof Error ? error.message : String(error)}`);
        if (error instanceof DotnetNotFoundError) {
            vscode.window.showErrorMessage(error.message);
        }
        return null;
    }
}

async function analyze(
    absoluteFile: string,
    signature: string,
    direction: 'outgoing' | 'incoming',
    depth: number,
    output: string
): Promise<AnalyzeResult> {
    try {
        const dotnet = findDotnet(dotnetPathSetting());
        const args = [
            'analyze',
            '--workspace', workspaceRootOf(absoluteFile),
            '--file', absoluteFile,
            '--root', signature,
            '--direction', direction,
            '--depth', String(depth),
            '--output', output,
        ];
        const project = vscode.workspace.getConfiguration('csCallHierarchy').get<string>('projectPath', '');
        if (project) {
            args.push('--project', path.resolve(workspaceRootOf(absoluteFile), project));
        }
        const result = await runAnalyzer(extensionPath, dotnet, args, log);
        if (result.code === EXIT_ROOT_NOT_FOUND) {
            return { success: false, error: `Root not resolved in the analyzed sources: ${signature}` };
        }
        if (result.code !== 0 || !fs.existsSync(output)) {
            return { success: false, error: describeFailure(result) };
        }
        return { success: true, data: JSON.parse(fs.readFileSync(output, 'utf-8')) };
    } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
}

/** 起点（.cs かディレクトリ）のソリューションのインデックスを作る・差分で更新する（常駐を使わない別プロセス） */
async function buildIndex(anchor: string): Promise<AnalyzeResult> {
    try {
        const dotnet = findDotnet(dotnetPathSetting());
        const workspace = workspaceRootOf(anchor);
        const args = ['build-index', '--workspace', workspace, '--file', anchor];
        const project = vscode.workspace.getConfiguration('csCallHierarchy').get<string>('projectPath', '');
        if (project) { args.push('--project', path.resolve(workspace, project)); }
        const result = await runAnalyzerOnce(extensionPath, dotnet, args, log);
        return result.code === 0 ? { success: true } : { success: false, error: describeFailure(result) };
    } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
}

const indexBuildsInFlight = new Set<string>();

/**
 * 解析したソリューションにインデックスが無い（か版が違う）とき、裏で作る（Java 拡張と同じ。作り終わるまでの解析は読み込んだソリューションを使う）。
 * あるインデックスの更新は解析器が解析の前に行うので、ここでは作らない
 */
function ensureIndexInBackground(analyzedFile: string, canvas: any): void {
    const projectFileRel = canvas?.metadata?.projectFile as string | undefined;
    if (!projectFileRel) { return; }
    const projectFile = path.resolve(workspaceRootOf(analyzedFile), projectFileRel);
    if (indexVersion(projectFile) === CS_INDEX_VERSION || indexBuildsInFlight.has(projectFile)) { return; }
    indexBuildsInFlight.add(projectFile);
    log(`[Auto-Index] building the call index in the background: ${projectFile}`);
    buildIndex(analyzedFile).then(result => {
        log(result.success ? `[Auto-Index] done: ${projectFile}` : `[Auto-Index] failed: ${result.error}`);
    }).finally(() => indexBuildsInFlight.delete(projectFile));
}

/** ソリューションのインデックスの版（無ければ null）。置き場所は cs-analyzer の CallIndex と同じ */
export function indexVersion(projectFile: string): number | null {
    try {
        const dir = path.join(path.dirname(projectFile), '.callcanvas-cache', 'cs', path.basename(projectFile));
        const generation = fs.readFileSync(path.join(dir, 'current'), 'utf-8').trim();
        return JSON.parse(fs.readFileSync(path.join(dir, generation, 'meta.json'), 'utf-8')).version ?? null;
    } catch {
        return null;
    }
}

function dotnetPathSetting(): string {
    return vscode.workspace.getConfiguration('csCallHierarchy').get<string>('dotnetPath', '');
}

/** ファイルを含むワークスペースフォルダ（解析器はここより上にソリューションを探しに行かない）。無ければファイルのディレクトリ */
function workspaceRootOf(absoluteFile: string): string {
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(absoluteFile));
    if (folder) { return folder.uri.fsPath; }
    const first = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (first && absoluteFile.startsWith(first + path.sep)) { return first; }
    return path.dirname(absoluteFile);
}

function resolveFilePath(filePath: string): string | null {
    if (path.isAbsolute(filePath)) {
        return fs.existsSync(filePath) ? filePath : null;
    }
    for (const folder of vscode.workspace.workspaceFolders || []) {
        const candidate = path.join(folder.uri.fsPath, filePath);
        if (fs.existsSync(candidate)) { return candidate; }
    }
    return null;
}

/** "Ns.Type#Member(int)" → "Type_Member"（保存するファイル名） */
function fileNameFor(signature: string): string {
    const [type, member] = signature.split('#');
    const typeName = type.split('.').pop() || type;
    const memberName = member.replace(/\(.*$/, '').replace(/\[.*$/, '').replace(/^\./, '');
    return `${typeName}_${memberName}`.replace(/[^A-Za-z0-9_\-]/g, '_');
}

export function deactivate(): void {
    disposeAnalyzers();
}
