import * as vscode from 'vscode';
import { readSourceFile } from './sourceText';
import * as path from 'path';
import * as fs from 'fs';
import { log, logError } from './logger';
import { getRepoRoot } from './gitUtils';
import { detectAnalysisLanguage } from './methodExtractor';
import { makeFilePathNormalizer } from './changeSet';
import {
    CollectionAnalysis, CollectionItem, collectionAnalysisKey, collectionShortName, composeCollectionCanvas, isAnalysisItem
} from './collection';

/** callcanvas.openCollection の引数（items[].file は絶対パスか root 相対） */
export type OpenCollectionArg = {
    name?: string;
    items: Array<{ file: string; line?: number }>;
    /** プロジェクトルート（省略時はエディタのファイルかワークスペースの git ルート） */
    root?: string;
};

/** callcanvas.openCollection の戻り値（nvim ホストの `callcanvas collection` がそのまま出す） */
export type OpenCollectionResult = {
    jsonPath: string;
    itemCount: number;
    windowCount: number;
    /** 描けなかった項目（`file:line — 理由`） */
    errors: string[];
};

/**
 * Java / C# / JS / TS ＋行の呼び出し階層。既存の API をそのまま呼ぶ（ルート再解析・変更集合と同じ）:
 * Java / C# は resolveMethodSignature → analyzeMethod（下向き・深さ -1）、JS/TS は各拡張の resolveMethodSignatures → analyzeMethod。
 */
async function analyzeItem(abs: string, line: number): Promise<CollectionAnalysis> {
    const lang = detectAnalysisLanguage(abs);
    if (lang === 'java' || lang === 'csharp') {
        const api = lang === 'java' ? 'javaCallHierarchy' : 'csCallHierarchy';
        const extName = lang === 'java' ? 'Java Call Hierarchy' : 'C# Call Hierarchy';
        let sig: string | null = null;
        try {
            sig = await vscode.commands.executeCommand<string | null>(`${api}.resolveMethodSignature`, abs, line) ?? null;
        } catch (error) {
            return { success: false, error: `${extName} 拡張がインストールされていないか、エラーが発生しました（${error}）` };
        }
        if (!sig) return { success: false, error: `${line} 行にメソッドがありません` };
        try {
            const r = await vscode.commands.executeCommand<CollectionAnalysis>(`${api}.analyzeMethod`,
                { filePath: abs, methodSignature: sig, depth: -1, direction: 'outgoing' });
            if (!r || !r.success || !r.data) return { success: false, error: (r && r.error) || `${extName} 拡張から結果がありません` };
            return r;
        } catch (error) {
            return { success: false, error: `${extName} 拡張でエラーが発生しました（${error}）` };
        }
    }
    const api = lang === 'typescript' ? 'tsCallHierarchy' : 'jsCallHierarchy';
    const extName = lang === 'typescript' ? 'TypeScript Call Hierarchy' : 'JavaScript Call Hierarchy';
    let sig: string | null = null;
    try {
        const sigs = await vscode.commands.executeCommand<(string | null)[] | null>(`${api}.resolveMethodSignatures`, abs, [line]);
        sig = Array.isArray(sigs) ? sigs[0] ?? null : null;
    } catch (error) {
        return { success: false, error: `${extName} 拡張がインストールされていないか、エラーが発生しました（${error}）` };
    }
    if (!sig) return { success: false, error: `${line} 行に関数がありません` };
    try {
        return (await vscode.commands.executeCommand<CollectionAnalysis>(`${api}.analyzeMethod`, { filePath: abs, methodSignature: sig }))
            || { success: false, error: `${extName} 拡張から結果がありません` };
    } catch (error) {
        return { success: false, error: `${extName} 拡張でエラーが発生しました（${error}）` };
    }
}

/** 保存先: <ルート>/build/call-hierarchy-output/callcanvas_collection_<名前>.json */
function collectionJsonPath(root: string, name: string): string {
    return path.join(root, 'build', 'call-hierarchy-output', `callcanvas_collection_${collectionShortName(name)}.json`);
}

/**
 * callcanvas.openCollection: 渡されたファイル（と行）を 1 枚の集合キャンバスにして Viewer で開く。
 * 関係の推測はしない（合成は collection.ts）。同じ名前で開き直すと作り直す（ルート再解析の対象外）。
 * 描けなかった項目は警告にし、戻り値の errors にも入れる。
 */
export async function openCollection(openViewer: (jsonPath: vscode.Uri) => Promise<void>, arg?: OpenCollectionArg): Promise<OpenCollectionResult | undefined> {
    if (!arg || !Array.isArray(arg.items) || arg.items.length === 0) {
        vscode.window.showErrorMessage('集合キャンバス: ファイルの一覧（items）がありません');
        return undefined;
    }
    const editorFile = vscode.window.activeTextEditor?.document?.uri?.fsPath;
    let root = arg.root ? path.resolve(arg.root) : '';
    if (!root) {
        const startDir = (editorFile && fs.existsSync(editorFile)) ? path.dirname(editorFile) : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        root = (startDir && (await getRepoRoot(startDir))) || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
    }
    if (!root) {
        vscode.window.showErrorMessage('集合キャンバス: プロジェクトルートが分かりません');
        return undefined;
    }
    const name = (arg.name && String(arg.name).trim()) || 'collection';

    // 入力をルート相対にそろえる（同じ file + line は 1 つ）
    const rel = (abs: string) => {
        const r = path.relative(root, abs).split(path.sep).join('/');
        return r.startsWith('..') ? abs.split(path.sep).join('/') : r;
    };
    const items: CollectionItem[] = [];
    const absOf = new Map<string, string>();
    const seen = new Set<string>();
    for (const it of arg.items) {
        if (!it || typeof it.file !== 'string' || !it.file.trim()) continue;
        const abs = path.isAbsolute(it.file) ? path.normalize(it.file) : path.resolve(root, it.file);
        const file = rel(abs);
        const line = Number(it.line);
        const item: CollectionItem = Number.isInteger(line) && line > 0 ? { file, line } : { file };
        const key = `${file}:${item.line ?? ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        items.push(item);
        absOf.set(file, abs);
    }

    const contents: Record<string, string | null> = {};
    for (const [file, abs] of absOf) {
        try {
            contents[file] = fs.statSync(abs).isFile() ? readSourceFile(abs) : null;
        } catch {
            contents[file] = null;
        }
    }

    const analyses: Record<string, CollectionAnalysis> = {};
    const includeEdges: Array<{ from: string; to: string; line: number }> = [];
    try {
        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: `集合キャンバスを作成中: ${name}`,
            cancellable: false,
        }, async () => {
            for (const item of items) {
                if (contents[item.file] === null) continue;
                if (isAnalysisItem(item)) {
                    analyses[collectionAnalysisKey(item.file, item.line!)] = await analyzeItem(absOf.get(item.file)!, item.line!);
                }
            }
            // 渡されたテンプレートの include 辺（合成で渡されたものどうしの辺だけを使う）
            for (const [file, abs] of absOf) {
                if (contents[file] === null || detectAnalysisLanguage(file) !== null) continue;
                try {
                    const r = await vscode.commands.executeCommand<{ success: boolean; edges?: Array<{ fromFile: string; toFile: string; directiveLine: number }> }>(
                        'jsCallHierarchy.collectIncludeEdges', abs);
                    if (r && r.success) {
                        for (const e of r.edges || []) includeEdges.push({ from: rel(e.fromFile), to: rel(e.toFile), line: e.directiveLine });
                    }
                } catch (error) {
                    log(`jsCallHierarchy.collectIncludeEdges not available: ${error}`);
                }
            }
        });
    } catch (e) {
        logError(`openCollection failed: ${e}`);
        vscode.window.showErrorMessage(`集合キャンバスの作成に失敗しました: ${e instanceof Error ? e.message : e}`);
        return undefined;
    }

    const resultPaths: string[] = [];
    for (const a of Object.values(analyses)) {
        for (const w of (a && a.data && Array.isArray(a.data.windows) ? a.data.windows : [])) if (w && typeof w.filePath === 'string') resultPaths.push(w.filePath);
    }
    const composed = composeCollectionCanvas({
        name,
        items,
        contents,
        analyses,
        includeEdges,
        normalizeFilePath: makeFilePathNormalizer(root, items.map(i => i.file), resultPaths),
    });
    if (composed.canvas.windows.length === 0) {
        vscode.window.showErrorMessage(`集合キャンバス: 描けるファイルがありません（${composed.errors.join(' / ')}）`);
        return undefined;
    }
    if (composed.errors.length > 0) {
        vscode.window.showWarningMessage(`集合キャンバス: 描けなかった項目があります: ${composed.errors.join(' / ')}`);
    }

    const jsonPath = collectionJsonPath(root, name);
    try {
        fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
        fs.writeFileSync(jsonPath, JSON.stringify(composed.canvas, null, 2), 'utf8');
    } catch (e) {
        vscode.window.showErrorMessage(`集合キャンバスの保存に失敗しました: ${e}`);
        return undefined;
    }
    log(`Collection canvas saved: ${jsonPath} (${items.length} items, ${composed.canvas.windows.length} windows)`);
    await openViewer(vscode.Uri.file(jsonPath));
    return { jsonPath, itemCount: items.length, windowCount: composed.canvas.windows.length, errors: composed.errors };
}
