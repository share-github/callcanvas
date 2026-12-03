import * as vscode from 'vscode';
import { log } from './logger';
import { isPerfLogEnabled, perfLog, perfTotal } from './perfLogger';
import { ReanalysisPlan, ReanalysisResult } from './reanalysis';

/**
 * C#（.cs）の解析。C# Call Hierarchy 拡張（csharp-call-hierarchy）の API を呼ぶだけ:
 *   csCallHierarchy.resolveMethodSignature(filePath, line) → シグネチャ（行を含むメンバー。/// コメント・属性の行も含む）
 *   csCallHierarchy.analyzeMethod({ filePath, methodSignature, depth, direction }) → CallCanvas JSON
 * シグネチャは解析器が構文から作るので、Java のような displayName からの推測（フォールバック）は持たない。
 */

type AnalyzeResult = { success: boolean; data?: any; error?: string };

type WindowData = { id?: string; displayName: string; filePath: string; code: string; startLine: number };

const NOT_INSTALLED = 'C# Call Hierarchy拡張（csharp-call-hierarchy）がインストールされていないか、エラーが発生しました';

async function resolveSignature(filePath: string, line: number): Promise<string | null> {
    try {
        const signature = await vscode.commands.executeCommand<string | null>('csCallHierarchy.resolveMethodSignature', filePath, line);
        if (signature) {
            log(`Got method signature from C# Call Hierarchy API: ${signature}`);
        }
        return signature || null;
    } catch (error) {
        log(`C# Call Hierarchy API not available: ${error}`);
        return null;
    }
}

async function callAnalyze(filePath: string, methodSignature: string, depth: number, direction: string): Promise<AnalyzeResult> {
    try {
        const result = await vscode.commands.executeCommand<AnalyzeResult>(
            'csCallHierarchy.analyzeMethod',
            { filePath, methodSignature, depth, direction }
        );
        return result || { success: false, error: NOT_INSTALLED };
    } catch (error) {
        log(`csCallHierarchy.analyzeMethod failed: ${error}`);
        return { success: false, error: NOT_INSTALLED };
    }
}

/**
 * 選択したウィンドウから 1 段（outgoing は呼び出し先、incoming は呼び出し元。depth -1 はルートまで）を解析してキャンバスに合流する
 */
export async function analyzeFromWindowCS(
    windowData: WindowData,
    panel: vscode.WebviewPanel,
    direction: 'outgoing' | 'incoming',
    depth: number,
    progressTitle?: string
): Promise<void> {
    const perfEnabled = isPerfLogEnabled();
    const opName = direction === 'incoming' ? 'analyzeIncomingCalls' : 'analyzeNextLevel';
    const totalStart = Date.now();

    const t0 = Date.now();
    const methodSignature = await resolveSignature(windowData.filePath, windowData.startLine);
    if (perfEnabled) { perfLog(opName, 'resolveSignature', Date.now() - t0); }
    if (!methodSignature) {
        vscode.window.showErrorMessage('メソッドのシグネチャを解決できませんでした（C# Call Hierarchy 拡張と .NET SDK を確認してください）');
        return;
    }

    const t1 = Date.now();
    const result = await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: progressTitle || (direction === 'incoming' ? `呼び出し元を解析中: ${windowData.displayName}` : `呼び出し先を解析中: ${windowData.displayName}`),
        cancellable: false
    }, () => callAnalyze(windowData.filePath, methodSignature, depth, direction));
    if (perfEnabled) {
        perfLog(opName, 'csAnalysis', Date.now() - t1, result?.data ? `windows:${result.data.windows?.length || 0},connections:${result.data.connections?.length || 0}` : undefined);
    }

    if (result.success && result.data) {
        panel.webview.postMessage({
            command: 'mergeCallCanvasData',
            data: result.data,
            sourceWindowDisplayName: windowData.displayName,
            sourceWindowId: windowData.id
        });
        const count = result.data.windows?.length || 0;
        vscode.window.showInformationMessage(direction === 'incoming' ? `${count} 件のメソッドを検出しました（呼び出し元）` : `${count} 件のメソッドを検出しました`);
    } else {
        vscode.window.showErrorMessage(`解析失敗: ${result.error || '不明なエラー'}`);
    }
    if (perfEnabled) { perfTotal(opName, Date.now() - totalStart); }
}

/**
 * ルート再解析。記録したシグネチャ・方向・深さをそのままやり直す。記録が無い・古い（名前を変えた等）ときは
 * ルートのウィンドウの宣言行から引き直す
 */
export async function reanalyzeRootCS(plan: ReanalysisPlan, absoluteFilePath: string): Promise<ReanalysisResult> {
    let methodSignature = plan.methodSignature;
    let resolvedFromSource = false;
    if (!methodSignature) {
        methodSignature = await resolveSignature(absoluteFilePath, plan.declLine);
        resolvedFromSource = true;
    }
    if (!methodSignature) {
        return { success: false, error: 'メソッドのシグネチャを解決できませんでした' };
    }

    log(`Re-analyzing C# with signature: ${methodSignature}, direction: ${plan.direction}, depth: ${plan.depth}`);
    let used = methodSignature;
    let result = await callAnalyze(absoluteFilePath, methodSignature, plan.depth, plan.direction);
    if (!result.success && !resolvedFromSource) {
        log(`Recorded signature failed (${result.error}) — re-resolving from source`);
        const fresh = await resolveSignature(absoluteFilePath, plan.declLine);
        if (fresh && fresh !== methodSignature) {
            used = fresh;
            result = await callAnalyze(absoluteFilePath, fresh, plan.depth, plan.direction);
        }
    }
    if (!result.success || !result.data) {
        return { success: false, error: result.error || '不明なエラー' };
    }
    if ((result.data.windows?.length || 0) === 0) {
        return { success: false, error: `解析対象が見つかりませんでした (${used})` };
    }
    return { success: true, data: result.data, signature: used };
}
