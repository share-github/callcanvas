/**
 * Root re-analysis planning (pure logic, no vscode API).
 *
 * "ルート再解析" used to assume `windows[0]` is the root and always re-ran an
 * outgoing analysis with the config depth. That silently produced a wrong (or
 * empty) canvas whenever:
 *   - windows[0] was not the graph entry (callers merged in, root window deleted)
 *   - the window's `startLine` pointed at the Javadoc/annotation block instead of
 *     the declaration, so signature resolution fell back to a regex guess
 *   - the original export used a different direction than the current config
 *
 * The fix records the analysis that produced the canvas in `metadata.analysis`
 * and replays it verbatim. For canvases exported before that field existed the
 * plan is inferred from the graph itself (entry window). Outgoing always runs with
 * no depth limit.
 *
 * NOTE: these functions are extracted as plain JS by the golden test harness
 * (test-fixtures/helpers/load-functions.js), so keep them free of generic type
 * arguments on expressions (`new Map<K, V>()`), non-null assertions and typed
 * arrow parameters — annotate the declaration instead.
 */

/** What produced (or will reproduce) a canvas. Persisted as `metadata.analysis`. */
export interface AnalysisRecord {
    /** 'java' | 'typescript' | 'javascript' | 'csharp' */
    language?: string;
    /** Fully resolved root method signature passed to the analyzer. */
    root?: string;
    /** Class FQN for class-level exports (mutually exclusive with `root`). */
    rootClass?: string;
    /** Source file the root lives in (as stored in the canvas: repo-relative or absolute). */
    rootFilePath?: string;
    /** Window id of the root at export time (best-effort hint). */
    rootWindowId?: string;
    /** 'outgoing' | 'incoming' */
    direction?: string;
    /** Analysis depth (-1 = no limit: callees until they run out / callers up to the root). */
    depth?: number;
}

/** Outcome of one language-specific re-analysis attempt. */
export interface ReanalysisResult {
    success: boolean;
    /** Fresh CallCanvas JSON (only when success). */
    data?: any;
    error?: string;
    /** Signature actually used — recorded back into metadata so renames self-heal. */
    signature?: string;
}

export interface ReanalysisPlan {
    /** Window treated as the canvas root (used for language/path/fallback resolution). */
    rootWindow: any;
    /** Recorded signature to replay, or null when it must be resolved from source. */
    methodSignature: string | null;
    /** Recorded class FQN for class-level canvases, or null. */
    rootClass: string | null;
    /** File path of the root as stored in the canvas (relative or absolute). */
    rootFilePath: string;
    direction: string;
    depth: number;
    /** Line to hand to `resolveMethodSignature` — the declaration, not the Javadoc. */
    declLine: number;
    /** 'metadata' when replayed from a recorded analysis, 'inferred' otherwise. */
    source: string;
}

/** The `metadata.analysis` record of a canvas, or an empty record. */
export function readAnalysisRecord(currentJson: any): AnalysisRecord {
    const metadata = currentJson && currentJson.metadata;
    if (metadata && typeof metadata === 'object' && metadata.analysis && typeof metadata.analysis === 'object') {
        return metadata.analysis;
    }
    return {};
}

/**
 * Pick the window the canvas is rooted at.
 *
 * Priority: recorded window id → windows[0] when it is a graph entry (the CLI
 * emits the root first) → first entry window (handles canvases where callers
 * were merged in above the original root) → windows[0] (fully cyclic graphs).
 */
export function pickRootWindow(windows: any[], connections: any[], rootWindowId?: string): any {
    if (!Array.isArray(windows) || windows.length === 0) {
        return null;
    }
    if (rootWindowId) {
        const recorded = windows.find(w => w.id === rootWindowId);
        if (recorded) {
            return recorded;
        }
    }

    // Ids that are the target of at least one non-self connection.
    const incoming: Set<string> = new Set();
    if (Array.isArray(connections)) {
        for (const conn of connections) {
            if (conn && conn.from !== conn.to) {
                incoming.add(conn.to);
            }
        }
    }
    function isEntry(w: any): boolean {
        return !incoming.has(w.id);
    }

    if (isEntry(windows[0])) {
        return windows[0];
    }
    const visibleEntry = windows.find(w => isEntry(w) && w.visible !== false);
    if (visibleEntry) {
        return visibleEntry;
    }
    const anyEntry = windows.find(isEntry);
    if (anyEntry) {
        return anyEntry;
    }
    return windows[0];
}

/** Window code (string or `[{line, content}]`) as a list of raw text lines. */
function toCodeLines(code: any): string[] {
    if (typeof code === 'string') {
        return code.split(String.fromCharCode(10));
    }
    if (Array.isArray(code)) {
        return code.map(line => (line && typeof line.content === 'string' ? line.content : ''));
    }
    return [];
}

/** Window code as a single string (canvas JSON stores either form). */
export function codeToString(code: any): string {
    if (typeof code === 'string') {
        return code;
    }
    return toCodeLines(code).join(String.fromCharCode(10));
}

function countParenDelta(text: string): number {
    let delta = 0;
    for (const ch of text) {
        if (ch === '(') {
            delta++;
        } else if (ch === ')') {
            delta--;
        }
    }
    return delta;
}

/**
 * Offset (0-based, within the snippet) of the actual declaration line.
 *
 * The exporter starts a window at the Javadoc / line-comment block above the
 * method (OutputGenerator#findCommentStartLine), and JavaParser reports
 * annotations as part of the declaration. Signature resolvers only look at the
 * line they are given plus a few neighbours, so handing them the stored
 * `startLine` misses the declaration whenever that block is longer than that.
 */
export function findDeclarationLineOffset(code: any): number {
    const lines = toCodeLines(code);
    let inBlockComment = false;
    let annotationDepth = 0;

    for (let i = 0; i < lines.length; i++) {
        const text = (lines[i] || '').trim();

        if (inBlockComment) {
            if (text.indexOf('*/') >= 0) {
                inBlockComment = false;
                const after = text.substring(text.lastIndexOf('*/') + 2).trim();
                if (after.length > 0 && annotationDepth === 0 && after.charAt(0) !== '@') {
                    return i;
                }
            }
            continue;
        }

        // Continuation lines of a multi-line annotation / decorator argument list
        if (annotationDepth > 0) {
            annotationDepth += countParenDelta(text);
            continue;
        }

        if (text.length === 0 || text.indexOf('//') === 0) {
            continue;
        }
        if (text.indexOf('/*') === 0) {
            if (text.indexOf('*/') < 0) {
                inBlockComment = true;
            }
            continue;
        }
        if (text.charAt(0) === '@') {
            const delta = countParenDelta(text);
            annotationDepth = delta > 0 ? delta : 0;
            continue;
        }
        return i;
    }
    return 0;
}

/** Absolute source line of the declaration for a window. */
export function resolveDeclarationLine(windowData: any): number {
    if (!windowData) {
        return 1;
    }
    const offset = findDeclarationLineOffset(windowData.code);
    if (Array.isArray(windowData.code) && windowData.code[offset] && typeof windowData.code[offset].line === 'number') {
        return windowData.code[offset].line;
    }
    const startLine = typeof windowData.startLine === 'number' ? windowData.startLine : 1;
    return startLine + offset;
}

/**
 * Build the plan for "ルート再解析" from the canvas on disk.
 * Outgoing is always re-analysed with no depth limit (-1), whatever depth the canvas
 * was exported with; incoming keeps the recorded depth (1 = direct callers or
 * -1 = to the root, both chosen by the user). A change set canvas
 * (`metadata.changeSet`) has no plan (null).
 */
export function buildReanalysisPlan(currentJson: any): ReanalysisPlan | null {
    // 変更集合キャンバス（metadata.changeSet）はルートを持たない。再生成は callcanvas.openChangeSet で行う
    const meta = currentJson && currentJson.metadata;
    if (meta && typeof meta === 'object' && meta.changeSet && typeof meta.changeSet === 'object') {
        return null;
    }
    // 集合キャンバス（metadata.collection）も同じ（root が複数・ファイル単位を含む。開き直すと作り直す）
    if (meta && typeof meta === 'object' && meta.collection && typeof meta.collection === 'object') {
        return null;
    }
    const windows = (currentJson && Array.isArray(currentJson.windows)) ? currentJson.windows : [];
    if (windows.length === 0) {
        return null;
    }
    const connections = (currentJson && Array.isArray(currentJson.connections)) ? currentJson.connections : [];
    const recorded: AnalysisRecord = readAnalysisRecord(currentJson);

    const rootWindow = pickRootWindow(windows, connections, recorded.rootWindowId);
    const hasRecordedRoot = typeof recorded.root === 'string' && recorded.root.length > 0;
    const hasRecordedClass = typeof recorded.rootClass === 'string' && recorded.rootClass.length > 0;

    const direction = (recorded.direction === 'incoming') ? 'incoming' : 'outgoing';
    const depth = (direction === 'incoming' && typeof recorded.depth === 'number' && recorded.depth !== 0)
        ? recorded.depth
        : -1;

    const recordedPath = (typeof recorded.rootFilePath === 'string' && recorded.rootFilePath.length > 0)
        ? recorded.rootFilePath
        : '';
    const rootFilePath = recordedPath || (rootWindow ? rootWindow.filePath : '');

    return {
        rootWindow,
        methodSignature: hasRecordedRoot && recorded.root ? recorded.root : null,
        rootClass: hasRecordedClass && recorded.rootClass ? recorded.rootClass : null,
        rootFilePath,
        direction,
        depth,
        declLine: resolveDeclarationLine(rootWindow),
        source: (hasRecordedRoot || hasRecordedClass) ? 'metadata' : 'inferred'
    };
}

/** Stable identity of a window across analyses (window ids are regenerated per run). */
function windowKey(w: any): string {
    return (w && w.filePath ? w.filePath : '') + '|' + (w && w.displayName ? w.displayName : '');
}

/** First/last source line covered by a window. */
function windowLineRange(w: any): number[] {
    if (Array.isArray(w.code) && w.code.length > 0) {
        const firstEntry = w.code[0];
        const lastEntry = w.code[w.code.length - 1];
        const first = typeof firstEntry.line === 'number' ? firstEntry.line : 1;
        const last = typeof lastEntry.line === 'number' ? lastEntry.line : first;
        return [first, last];
    }
    const start = typeof w.startLine === 'number' ? w.startLine : 1;
    const lines = toCodeLines(w.code);
    const span = lines.length > 0 ? lines.length - 1 : 0;
    return [start, start + span];
}

/**
 * Carry hand-authored line comments from the previous canvas into the freshly
 * analysed one. Comments whose line is no longer inside the window (the source
 * moved) are dropped rather than pinned to an unrelated line.
 */
export function preserveLineComments(oldJson: any, newData: any): any {
    const oldWindows = (oldJson && Array.isArray(oldJson.windows)) ? oldJson.windows : [];
    const newWindows = (newData && Array.isArray(newData.windows)) ? newData.windows : [];
    if (oldWindows.length === 0 || newWindows.length === 0) {
        return newData;
    }

    const commentsByKey: Map<string, any> = new Map();
    for (const w of oldWindows) {
        if (w && w.lineComments && Object.keys(w.lineComments).length > 0) {
            commentsByKey.set(windowKey(w), w.lineComments);
        }
    }
    if (commentsByKey.size === 0) {
        return newData;
    }

    for (const w of newWindows) {
        const carried = commentsByKey.get(windowKey(w));
        if (!carried) {
            continue;
        }
        const range = windowLineRange(w);
        const kept: any = {};
        for (const lineKey of Object.keys(carried)) {
            const lineNumber = parseInt(lineKey, 10);
            if (!isNaN(lineNumber) && lineNumber >= range[0] && lineNumber <= range[1]) {
                kept[lineKey] = carried[lineKey];
            }
        }
        if (Object.keys(kept).length > 0) {
            w.lineComments = Object.assign({}, kept, w.lineComments || {});
        }
    }
    return newData;
}

/**
 * Stamp the analysis that produced `data` so the next ルート再解析 can replay it
 * exactly, even if the canvas is later edited or re-rooted by the user.
 */
export function withAnalysisMetadata(data: any, record: AnalysisRecord): any {
    if (!data || typeof data !== 'object') {
        return data;
    }
    const hasMeta = data.metadata && typeof data.metadata === 'object' && !Array.isArray(data.metadata);
    const existing = hasMeta ? data.metadata : {};
    const analysis = Object.assign({}, existing.analysis || {}, record);
    if (Array.isArray(data.windows) && data.windows.length > 0 && data.windows[0].id) {
        analysis.rootWindowId = data.windows[0].id;
    }
    data.metadata = Object.assign({}, existing, { analysis });
    return data;
}

/**
 * Keep the canvas filter (`filters`: windows the person hid on the canvas), the comment display mode
 * (`commentDisplay`) and the diff display (`diffDisplay`) on a canvas regenerated from scratch (ルート再解析,
 * live change set refresh). They are the person's intent for this canvas, not analysis output.
 */
export function carryCanvasFilters(oldJson: any, newData: any): any {
    if (!newData || typeof newData !== 'object') {
        return newData;
    }
    const filters = oldJson && oldJson.filters;
    if (filters && typeof filters === 'object' && !Array.isArray(filters)) {
        newData.filters = filters;
    }
    if (oldJson && oldJson.commentDisplay === 'focus') {
        newData.commentDisplay = 'focus';
    }
    if (oldJson && oldJson.diffDisplay === 'after') {
        newData.diffDisplay = 'after';
    }
    if (oldJson && oldJson.overviewDisplay === 'off') {
        newData.overviewDisplay = 'off';
    }
    return carryEvidence(oldJson, carryWindowNotes(oldJson, newData));
}

/**
 * The windows' one-line notes (`windowNote`, `callcanvas note`) go to the new window of the same file and
 * displayName (the same method). A window the new canvas no longer has loses its note.
 */
export function carryWindowNotes(oldJson: any, newData: any): any {
    const oldWindows: any[] = (oldJson && Array.isArray(oldJson.windows)) ? oldJson.windows : [];
    const newWindows: any[] = (newData && Array.isArray(newData.windows)) ? newData.windows : [];
    const notes: Map<string, string> = new Map();
    for (const w of oldWindows) {
        if (w && typeof w.windowNote === 'string' && w.windowNote.trim()) {
            notes.set(windowKey(w), w.windowNote);
        }
    }
    if (notes.size === 0) {
        return newData;
    }
    for (const w of newWindows) {
        const note = notes.get(windowKey(w));
        if (note !== undefined && !(typeof w.windowNote === 'string' && w.windowNote.trim())) {
            w.windowNote = note;
        }
    }
    return newData;
}

/** line → content of the lines a window shows (not its diff-removed ones), for carryEvidence */
function evidenceWindowLines(w: any): Map<number, string> {
    const lines: Map<number, string> = new Map();
    if (Array.isArray(w.code)) {
        for (const l of w.code) {
            if (l && !l.diffType) {
                lines.set(l.line, l.content);
            }
        }
    } else {
        const text: string[] = String(w.code ?? '').split('\n');
        for (let i = 0; i < text.length; i++) {
            lines.set((w.startLine || 1) + i, text[i]);
        }
    }
    return lines;
}

/** The lines the windows of one file show (deleted-content windows excluded: old line numbers) */
function evidenceFileLines(windows: any[], filePath: string): Map<number, string> {
    const lines: Map<number, string> = new Map();
    for (const w of windows) {
        if (!w || w.filePath !== filePath || (w.change && w.change.source === 'base')) {
            continue;
        }
        for (const [n, content] of evidenceWindowLines(w)) {
            lines.set(n, content);
        }
    }
    return lines;
}

/**
 * Keep the e2e evidence (`evidence`, written by `callcanvas evidence`) on a regenerated canvas, file by file,
 * while it still fits: every line the new canvas shows of the file is shown by the old canvas with the same
 * number and content (the evidence was checked against those lines when it was written). Otherwise the file
 * is marked stale (not hatched): its coverage is of other code. Files no longer on the canvas are dropped.
 */
export function carryEvidence(oldJson: any, newData: any): any {
    const evidence = oldJson && oldJson.evidence;
    if (!newData || typeof newData !== 'object' || !evidence || typeof evidence !== 'object'
        || !evidence.files || typeof evidence.files !== 'object') {
        return newData;
    }
    const oldWindows: any[] = Array.isArray(oldJson.windows) ? oldJson.windows : [];
    const newWindows: any[] = Array.isArray(newData.windows) ? newData.windows : [];
    const files: any = {};
    for (const filePath of Object.keys(evidence.files)) {
        const entry = evidence.files[filePath];
        const now = evidenceFileLines(newWindows, filePath);
        if (now.size === 0) {
            continue;
        }
        if (entry && entry.stale) {
            files[filePath] = entry;
            continue;
        }
        const before = evidenceFileLines(oldWindows, filePath);
        let changed = 0;
        for (const [n, content] of now) {
            if (before.get(n) !== content) {
                changed = n;
                break;
            }
        }
        files[filePath] = changed ? { stale: true, reason: `line ${changed} changed after the e2e` } : entry;
    }
    newData.evidence = Object.assign({}, evidence, { files });
    return newData;
}

/** Window-count comparison used for the completion message. */
export function summarizeReanalysis(oldJson: any, newData: any): any {
    const oldWindows = (oldJson && Array.isArray(oldJson.windows)) ? oldJson.windows : [];
    const newWindows = (newData && Array.isArray(newData.windows)) ? newData.windows : [];
    const oldKeys: Set<string> = new Set();
    const newKeys: Set<string> = new Set();
    for (const w of oldWindows) {
        oldKeys.add(windowKey(w));
    }
    for (const w of newWindows) {
        newKeys.add(windowKey(w));
    }
    let added = 0;
    let removed = 0;
    for (const key of newKeys) {
        if (!oldKeys.has(key)) {
            added++;
        }
    }
    for (const key of oldKeys) {
        if (!newKeys.has(key)) {
            removed++;
        }
    }
    return { total: newWindows.length, previous: oldWindows.length, added, removed };
}
