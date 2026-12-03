import * as vscode from 'vscode';
import { readSourceFile } from './sourceText';
import * as path from 'path';
import * as fs from 'fs';
import { log, logError } from './logger';
import { carryCanvasFilters, carryEvidence, carryWindowNotes } from './reanalysis';
import {
    ChangeSetTarget, RangeRevSource, getRepoRoot, isDiverged, listRangeRevSource, parseChangeSetTarget, parseLiveArg, rangeRevCandidates, resolveCommit,
    showCommitHashInput, snapshotsDiffer, snapshotWorktree
} from './gitUtils';
import {
    ClientsideAnalysis, ClientsideChangeSetResult, ClientsideRequestFile, JavaChangeSetRequestFile, JavaChangeSetResult,
    GenerateChangeSetResult, clientsideSeedKey, generateChangeSetCanvas
} from './changeSet';

/** 表示用の対象名（コミットは入力どおりの hash、ワークベンチは「ワークベンチ」、範囲は入力どおりの `A..B`、ライブは「ライブ」） */
function targetLabel(target: ChangeSetTarget): string {
    if (target.kind === 'workbench') return 'ワークベンチ';
    if (target.kind === 'live') return 'ライブ';
    if (target.kind === 'range') return `${target.base}${target.threeDot ? '...' : '..'}${target.head}`;
    return target.commit;
}

type RevPickItem = vscode.QuickPickItem & { rev?: string; hash?: string; typed?: boolean };

/** 候補にない rev（タグ・リモートブランチ・古いコミット等）の入力欄。解決できない rev は入力欄で知らせる */
async function showRevInput(repoRoot: string, prompt: string): Promise<{ rev: string; hash: string } | undefined> {
    const text = await vscode.window.showInputBox({
        prompt,
        placeHolder: '例: v1.0.0 / origin/main / 7d0b453',
        validateInput: async (value) => {
            if (!value || !value.trim()) return 'ブランチ名・タグ・コミットハッシュを入力してください';
            try { await resolveCommit(repoRoot, value); return null; } catch (e) { return e instanceof Error ? e.message : String(e); }
        }
    });
    if (!text || !text.trim()) return undefined;
    return { rev: text.trim(), hash: await resolveCommit(repoRoot, text) };
}

/** 比較元 / 比較先を QuickPick で選ぶ（ローカルブランチ＋直近のコミット。末尾の「入力する…」で任意の rev） */
async function pickRangeRev(repoRoot: string, source: RangeRevSource, side: 'base' | 'head', excludeHash?: string): Promise<{ rev: string; hash: string } | undefined> {
    const title = side === 'base' ? '比較元（base）' : '比較先（head）';
    const items: RevPickItem[] = rangeRevCandidates(source, side, excludeHash).map(c => ({
        label: c.kind === 'commit' ? `${c.rev}  ${c.subject}` : `🌿 ${c.rev}`,
        description: c.kind === 'commit' ? c.date : [c.current ? (c.kind === 'head' ? '● 今のコミット' : '● 今のブランチ') : '', c.subject].filter(Boolean).join('  '),
        rev: c.rev,
        hash: c.hash,
    }));
    items.push({ label: '✏️ 入力する…', description: 'タグ・リモートブランチ・ほかのコミット', typed: true });
    const picked = await vscode.window.showQuickPick(items, { placeHolder: `範囲: ${title}を選んでください` });
    if (!picked) return undefined;
    if (picked.typed) return showRevInput(repoRoot, `範囲: ${title}（ブランチ名・タグ・コミットハッシュ）`);
    return { rev: picked.rev!, hash: picked.hash! };
}

/**
 * 範囲を選ぶ: 比較元 → 比較先（比較元と同じコミットは出さない）→ 分岐しているときだけ A...B（分岐点から）か A..B（直接比較）か。
 * 片方がもう片方の祖先なら訊かずに A..B（比較元が祖先なら 2 つは同じ差、比較先が祖先なら A...B は空）
 */
async function askRange(repoRoot: string): Promise<ChangeSetTarget | undefined> {
    const source = await listRangeRevSource(repoRoot);
    const base = await pickRangeRev(repoRoot, source, 'base');
    if (!base) return undefined;
    const head = await pickRangeRev(repoRoot, source, 'head', base.hash);
    if (!head) return undefined;
    let threeDot = false;
    if (await isDiverged(repoRoot, base.hash, head.hash)) {
        const items: (vscode.QuickPickItem & { threeDot: boolean })[] = [
            { label: `分岐点から（${base.rev}...${head.rev}。PR と同じ）`, description: `merge-base から ${head.rev} の変更`, threeDot: true },
            { label: `直接比較（${base.rev}..${head.rev}）`, description: `git diff ${base.rev} ${head.rev}`, threeDot: false },
        ];
        const picked = await vscode.window.showQuickPick(items, { placeHolder: `範囲: ${base.rev} と ${head.rev} は分岐しています。どう比べますか` });
        if (!picked) return undefined;
        threeDot = picked.threeDot;
    }
    return { kind: 'range', base: base.rev, head: head.rev, threeDot };
}

/**
 * 対象を訊く。既存の差分表示（「📝 コミット変更」「📄 ワークベンチ」）と同じ 2 択に範囲を足した 3 択で、
 * コミットはその入力欄（showCommitHashInput）で hash を、範囲は比較元・比較先を QuickPick で選ぶ（askRange）
 */
async function askChangeSetTarget(repoRoot: string): Promise<ChangeSetTarget | undefined> {
    const items: (vscode.QuickPickItem & { kind2: 'commit' | 'workbench' | 'range' })[] = [
        { label: '📝 コミット', description: 'コミットハッシュを入力（そのコミットの変更）', kind2: 'commit' },
        { label: '📄 ワークベンチ', description: '未コミットの変更（git diff HEAD）', kind2: 'workbench' },
        { label: '🔀 範囲', description: '2 つのコミット / ブランチを比べる（比較元と比較先を選ぶ）', kind2: 'range' },
    ];
    const picked = await vscode.window.showQuickPick(items, { placeHolder: '変更集合キャンバス: どの変更を見ますか' });
    if (!picked) return undefined;
    if (picked.kind2 === 'workbench') return { kind: 'workbench' };
    if (picked.kind2 === 'range') return askRange(repoRoot);
    const hash = await showCommitHashInput();
    return hash ? { kind: 'commit', commit: hash } : undefined;
}

async function analyzeJavaChangeSet(
    repoRoot: string,
    anchorFile: string | undefined,
    files: JavaChangeSetRequestFile[]
): Promise<JavaChangeSetResult> {
    try {
        const result = await vscode.commands.executeCommand<JavaChangeSetResult>('javaCallHierarchy.analyzeChangeSet', {
            workspaceRoot: repoRoot,
            anchorFile,
            files,
        });
        return result || { success: false, error: 'Java Call Hierarchy 拡張から結果がありません' };
    } catch (error) {
        logError(`javaCallHierarchy.analyzeChangeSet failed: ${error}`);
        return { success: false, error: `Java Call Hierarchy 拡張がインストールされていないか、エラーが発生しました（${error}）` };
    }
}

/**
 * clientside・C# の解析。JS/TS・C# 拡張の既存 API をそのまま呼ぶ（.js 等は jsCallHierarchy、.ts/.tsx は tsCallHierarchy、.cs は csCallHierarchy。
 * Analyze Next Level と同じ使い分け）。関数の解決は resolveMethodSignatures、呼び出し関係は analyzeMethod
 * （depth は渡さず各拡張の設定に従う）、テンプレートの include 辺は jsCallHierarchy.collectIncludeEdges。
 * 拡張が無い・失敗したファイルは errors に理由を入れる（合成側でファイル単位に戻す）。
 */
async function analyzeClientsideChangeSet(repoRoot: string, files: ClientsideRequestFile[]): Promise<ClientsideChangeSetResult> {
    const result: ClientsideChangeSetResult = { lineSignatures: {}, analyses: {}, includeEdges: [], templateContents: {}, templatesAnalyzed: [], errors: {} };
    const errors = result.errors!;
    const rel = (abs: string) => path.relative(repoRoot, abs).split(path.sep).join('/');
    for (const f of files) {
        const abs = path.join(repoRoot, f.path);
        if (f.kind === 'template') {
            try {
                const r = await vscode.commands.executeCommand<{ success: boolean; nodes?: string[]; edges?: Array<{ fromFile: string; toFile: string; directiveLine: number }>; error?: string }>(
                    'jsCallHierarchy.collectIncludeEdges', abs);
                if (r && r.success) {
                    result.templatesAnalyzed!.push(f.path);
                    for (const e of r.edges || []) result.includeEdges.push({ from: rel(e.fromFile), to: rel(e.toFile), line: e.directiveLine });
                    // 未変更テンプレートを中継（via）に描くための全文（Export HTML Include Map と同じく作業ツリーの内容）
                    for (const n of r.nodes || []) {
                        const key = rel(n);
                        if (key in result.templateContents!) continue;
                        try { result.templateContents![key] = readSourceFile(n); } catch { /* 読めない節点は空 */ }
                    }
                } else {
                    // テンプレート以外の拡張子（include 解析の対象外のファイル）は include を持たないので理由を残さない
                    log(`collectIncludeEdges skipped ${f.path}: ${r ? r.error : 'no result'}`);
                }
            } catch (error) {
                log(`jsCallHierarchy.collectIncludeEdges not available: ${error}`);
            }
            continue;
        }
        const api = f.kind === 'typescript' ? 'tsCallHierarchy' : f.kind === 'csharp' ? 'csCallHierarchy' : 'jsCallHierarchy';
        const extName = f.kind === 'typescript' ? 'TypeScript Call Hierarchy' : f.kind === 'csharp' ? 'C# Call Hierarchy' : 'JavaScript Call Hierarchy';
        let sigs: (string | null)[] | null = null;
        try {
            sigs = f.lines.length === 0 ? [] : (await vscode.commands.executeCommand<(string | null)[] | null>(`${api}.resolveMethodSignatures`, abs, f.lines)) ?? null;
        } catch (error) {
            logError(`${api}.resolveMethodSignatures failed: ${error}`);
            errors[f.path] = `${extName} 拡張がインストールされていないか、エラーが発生しました`;
            continue;
        }
        if (!Array.isArray(sigs)) {
            errors[f.path] = '関数を解決できませんでした';
            continue;
        }
        const byLine: Record<string, string | null> = {};
        f.lines.forEach((l, i) => { byLine[String(l)] = sigs![i] ?? null; });
        result.lineSignatures[f.path] = byLine;
        for (const sig of new Set(Object.values(byLine).filter((x): x is string => !!x))) {
            let a: ClientsideAnalysis;
            try {
                a = (await vscode.commands.executeCommand<ClientsideAnalysis>(`${api}.analyzeMethod`, { filePath: abs, methodSignature: sig }))
                    || { success: false, error: `${extName} 拡張から結果がありません` };
            } catch (error) {
                a = { success: false, error: `${extName} 拡張がインストールされていないか、エラーが発生しました（${error}）` };
            }
            result.analyses[clientsideSeedKey(f.path, sig)] = a;
        }
    }
    return result;
}

/** 変更集合を作る（Java・clientside の解析を含む。保存はしない） */
function generateFor(repoRoot: string, target: ChangeSetTarget, anchorFile: string | undefined): Promise<GenerateChangeSetResult> {
    return generateChangeSetCanvas({
        repoRoot,
        target,
        analyzeJava: (files) => analyzeJavaChangeSet(repoRoot, anchorFile, files),
        analyzeClientside: (files) => analyzeClientsideChangeSet(repoRoot, files),
        // C# も同じ既存 API の組（csCallHierarchy.resolveMethodSignatures → analyzeMethod（下向き・深さ制限なし））
        analyzeCsharp: (files) => analyzeClientsideChangeSet(repoRoot, files),
    });
}

/** 保存先: <リポジトリ>/build/call-hierarchy-output/callcanvas_changeset_<名前>.json */
function changeSetJsonPath(repoRoot: string, shortName: string): string {
    return path.join(repoRoot, 'build', 'call-hierarchy-output', `callcanvas_changeset_${shortName}.json`);
}

/** 生成結果の数（ホストの通知・バッジ用） */
function changeSetCounts(generated: GenerateChangeSetResult) {
    return {
        fileCount: generated.fileCount,
        islandCount: (generated.canvas.groups || []).filter((g: any) => g && g.kind === 'island').length,
        windowCount: (generated.canvas.windows || []).length,
    };
}

/**
 * callcanvas.openChangeSet: コミット・ワークベンチ・範囲・ライブの変更を 1 枚のキャンバスにして Viewer で開く。
 * 保存先は <リポジトリ>/build/call-hierarchy-output/callcanvas_changeset_<hash 先頭 8 文字 | workbench | <base 先頭 8 文字>_<head 先頭 8 文字> | live_<base 先頭 8 文字>>.json。
 * targetArg（executeCommand の引数。hash か `workbench` か `A..B` / `A...B` か `live` / `live:<base>`）があれば訊かずにそれを使う
 * （nvim ホストの `callcanvas changeset <hash>`）。ライブは引数でだけ始める（作り直しと取り込みは nvim ホストが持つ）。
 * ライブは変更が 0 ファイルでもキャンバスを開く（これから AI が変更していくのを追う起点のため）。
 */
export async function openChangeSet(openViewer: (jsonPath: vscode.Uri) => Promise<void>, targetArg?: string): Promise<void> {
    const editorFile = vscode.window.activeTextEditor?.document?.uri?.fsPath;
    const startDir = (editorFile && fs.existsSync(editorFile))
        ? path.dirname(editorFile)
        : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!startDir) {
        vscode.window.showErrorMessage('No workspace folder open');
        return;
    }
    const repoRoot = await getRepoRoot(startDir);
    if (!repoRoot) {
        vscode.window.showErrorMessage(`git リポジトリが見つかりません: ${startDir}`);
        return;
    }

    let target: ChangeSetTarget | undefined;
    try {
        const arg = typeof targetArg === 'string' ? targetArg.trim() : '';
        const live = arg ? parseLiveArg(arg) : null;
        if (live) {
            // 起点（base）は始めたときに決めて動かさない。`live` は今の作業ツリーそのものを base にする（最初は 0 ファイル）
            const head = await snapshotWorktree(repoRoot);
            target = { kind: 'live', base: live.base || head, head };
        } else {
            target = arg ? parseChangeSetTarget(arg) : await askChangeSetTarget(repoRoot);
        }
    } catch (e) {
        vscode.window.showErrorMessage(`変更集合の対象が不正です: ${e instanceof Error ? e.message : e}`);
        return;
    }
    if (!target) return;
    const text = targetLabel(target);

    const anchorFile = (editorFile && editorFile.endsWith('.java') && editorFile.startsWith(repoRoot + path.sep)) ? editorFile : undefined;

    let generated: GenerateChangeSetResult;
    try {
        generated = await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: `変更集合を作成中: ${text}`,
            cancellable: false
        }, () => generateFor(repoRoot, target!, anchorFile));
    } catch (e) {
        logError(`openChangeSet failed: ${e}`);
        vscode.window.showErrorMessage(`変更集合の作成に失敗しました: ${e instanceof Error ? e.message : e}`);
        return;
    }

    if (generated.fileCount === 0 && target.kind !== 'live') {
        // 既存の差分表示と同じ言い方（ワークベンチは getWorkbenchChanges の「ワークベンチの変更: N ファイル」）
        vscode.window.showInformationMessage(target.kind === 'workbench'
            ? 'ワークベンチの変更: 0 ファイル'
            : target.kind === 'range' ? `範囲 ${text} の変更: 0 ファイル` : `コミット ${text} の変更: 0 ファイル`);
        return;
    }
    if (generated.javaError) {
        vscode.window.showErrorMessage(generated.javaError);
    }
    if (generated.csharpError) {
        vscode.window.showErrorMessage(generated.csharpError);
    }
    if (generated.clientsideError) {
        vscode.window.showErrorMessage(generated.clientsideError);
    }
    if (generated.errors.length > 0) {
        // 契約の不変条件の違反（生成側の不具合）。開けるものは開く
        logError(`Change set invariant violations:\n  ${generated.errors.join('\n  ')}`);
        vscode.window.showErrorMessage(`変更集合キャンバスに不整合があります（${generated.errors.length} 件。出力チャンネル参照）`);
    }

    const jsonPath = changeSetJsonPath(repoRoot, generated.shortName);
    try {
        fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
        // 開き直し: AI が書いた e2e のエビデンス（callcanvas evidence）は、同じコードのファイルだけ残す。
        // ウィンドウの一言（callcanvas note）は同じメソッドのウィンドウに残す
        let previous: any = null;
        try {
            previous = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
        } catch { /* first time / unreadable */ }
        fs.writeFileSync(jsonPath, JSON.stringify(carryEvidence(previous, carryWindowNotes(previous, generated.canvas)), null, 2), 'utf8');
        // 前のライブの取り込まれていない作り直しは、新しく始めたライブには関係ない
        if (target.kind === 'live') fs.rmSync(livePendingPath(jsonPath), { force: true });
    } catch (e) {
        vscode.window.showErrorMessage(`変更集合キャンバスの保存に失敗しました: ${e}`);
        return;
    }
    log(`Change set canvas saved: ${jsonPath} (${generated.fileCount} files, ${generated.canvas.windows.length} windows)`);
    await openViewer(vscode.Uri.file(jsonPath));
}

/** ライブの作り直しの保存先（取り込むまでキャンバスの JSON は変えない） */
function livePendingPath(jsonPath: string): string {
    return `${jsonPath}.pending`;
}

/** callcanvas.refreshLiveChangeSet の結果 */
export type LiveRefreshResult = {
    success: boolean;
    error?: string;
    /** 撮った作業ツリーのスナップショット（tree の hash） */
    head?: string;
    /** since（無ければキャンバスの head）から作業ツリーが変わったか。変わっていなければ作り直していない */
    changed?: boolean;
    /** 作り直したキャンバスの保存先（<jsonPath>.pending） */
    pendingPath?: string;
    fileCount?: number;
    islandCount?: number;
    windowCount?: number;
    javaError?: string;
    clientsideError?: string;
    csharpError?: string;
};

/**
 * callcanvas.refreshLiveChangeSet: ライブのキャンバス（jsonPath）を今の作業ツリーで作り直し、<jsonPath>.pending に書く
 * （キャンバスの JSON は変えない。人が取り込むときにホストが置き換える）。UI は出さない（結果で返す）。
 * since（前に作り直したときの head）と今のスナップショットが同じなら作り直さない（changed: false）。
 */
export async function refreshLiveChangeSet(jsonPath: string, since?: string): Promise<LiveRefreshResult> {
    try {
        if (typeof jsonPath !== 'string' || !jsonPath) return { success: false, error: 'jsonPath is required' };
        const canvas = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
        const cs = canvas && canvas.metadata && canvas.metadata.changeSet;
        if (!cs || cs.kind !== 'live' || typeof cs.base !== 'string') return { success: false, error: `ライブの変更集合キャンバスではありません: ${jsonPath}` };
        const repoRoot = await getRepoRoot(path.dirname(jsonPath));
        if (!repoRoot) return { success: false, error: `git リポジトリが見つかりません: ${jsonPath}` };
        const head = await snapshotWorktree(repoRoot);
        if (!await snapshotsDiffer(repoRoot, since || cs.head, head)) return { success: true, head, changed: false };
        const generated = await generateFor(repoRoot, { kind: 'live', base: cs.base, head }, undefined);
        if (generated.errors.length > 0) {
            logError(`Change set invariant violations:\n  ${generated.errors.join('\n  ')}`);
        }
        const pendingPath = livePendingPath(jsonPath);
        fs.writeFileSync(pendingPath, JSON.stringify(carryCanvasFilters(canvas, generated.canvas), null, 2), 'utf8');
        log(`Live change set rebuilt: ${pendingPath} (${generated.fileCount} files, ${generated.canvas.windows.length} windows)`);
        const res: LiveRefreshResult = { success: true, head, changed: true, pendingPath, ...changeSetCounts(generated) };
        if (generated.javaError) res.javaError = generated.javaError;
        if (generated.clientsideError) res.clientsideError = generated.clientsideError;
        if (generated.csharpError) res.csharpError = generated.csharpError;
        return res;
    } catch (e) {
        logError(`refreshLiveChangeSet failed: ${e}`);
        return { success: false, error: e instanceof Error ? e.message : String(e) };
    }
}
