/**
 * 集合キャンバス（Collection Canvas）の合成。
 *
 * 呼び出し側（AI など）が渡したファイルの一覧を 1 枚に描く。CallCanvas はファイルどうしの関係を推測しない
 * （Controller からテンプレートを引く等はしない）。描き方は既存の解析単位のまま:
 *   - Java / C# / JS / TS ＋行 = その行のメソッド（関数）を root にした呼び出し階層（既存の analyzeMethod の結果）
 *   - それ以外（テンプレート・xml・sql 等）と行の無いファイル = ファイル全体のファイル単位ウィンドウ
 *   - 渡されたテンプレートどうしは include 辺（jsCallHierarchy.collectIncludeEdges。Export HTML Include Map と同じ）で結ぶ
 *     （渡されていないテンプレートは引かない）
 * 配置は変更集合キャンバスと同じブロック（BLOCK_ORDER）と島。呼び出し階層が節点を共有する root どうし、
 * include でつながるテンプレートどうしは同じ島。ブロック間・島間は結ばない（推定リンクを持たない）。
 * 描けなかった項目（ファイルが無い・行にメソッドが無い・解析の失敗）は errors に残し、読めたファイルはファイル単位で出す。
 * 契約は README の「集合キャンバス（Collection Canvas）」節。I/O は collectionCommand.ts。
 */
import { BLOCK_LABELS, analysisGraph, baseName, blockGroupId, fromAnalysisWindow, hashId } from './changeSet';
import { BLOCK_ORDER, BlockKind, classifyBlock } from './gitUtils';
import { detectAnalysisLanguage } from './methodExtractor';

/** 入力の 1 項目（file はプロジェクトルート相対・`/` 区切り） */
export type CollectionItem = { file: string; line?: number };

/** analyzeMethod の結果（CallCanvas JSON） */
export type CollectionAnalysis = { success: boolean; data?: any; error?: string };

export type ComposeCollectionParams = {
    name: string;
    items: CollectionItem[];
    /** file → 内容（読めない・無いファイルは null） */
    contents: Record<string, string | null>;
    /** collectionAnalysisKey(file, line) → 呼び出し階層の解析結果（Java / JS / TS ＋行の項目） */
    analyses: Record<string, CollectionAnalysis>;
    /** 渡されたテンプレートの include 辺（file。from が to を include する。line は include の行） */
    includeEdges: Array<{ from: string; to: string; line: number }>;
    /** 解析結果の filePath を入力と同じ基準（プロジェクトルート相対）にそろえる */
    normalizeFilePath?: (filePath: string) => string;
};

export type ComposeCollectionResult = {
    canvas: any;
    /** 描けなかった項目（`file:line — 理由`）。空なら全部描けた */
    errors: string[];
};

/** 呼び出し階層を作る項目か（Java / C# / JS / TS で行がある） */
export function isAnalysisItem(item: CollectionItem): boolean {
    return typeof item.line === 'number' && item.line > 0 && detectAnalysisLanguage(item.file) !== null;
}

/** analyses のキー */
export function collectionAnalysisKey(file: string, line: number): string {
    return `${file}:${line}`;
}

/** 保存ファイル名に使う名前（callcanvas_collection_<名前>.json）。文字・数字・`._-` 以外（区切り・空白等）は `-` */
export function collectionShortName(name: string): string {
    const s = String(name || '').trim().replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^-+|-+$/g, '');
    return s || 'collection';
}

/** 集合キャンバスか（metadata.collection を持つ） */
export function isCollectionCanvas(json: any): boolean {
    const m = json && json.metadata;
    return !!(m && typeof m === 'object' && m.collection && typeof m.collection === 'object');
}

/** 集合キャンバスを 1 枚に合成する */
export function composeCollectionCanvas(params: ComposeCollectionParams): ComposeCollectionResult {
    const norm = params.normalizeFilePath || ((p: string) => p);
    const errors: string[] = [];
    const windows: any[] = [];
    const connections: any[] = [];
    const usedIds = new Set<string>();
    const addWindow = (w: any): string => {
        let id = w.id;
        for (let n = 2; usedIds.has(id); n++) id = `${w.id}-${n}`;
        w.id = id;
        usedIds.add(id);
        windows.push(w);
        return id;
    };
    const fileWindowId = new Map<string, string>();
    const fileWindow = (file: string, group: string, label?: string): string | null => {
        const content = params.contents[file];
        if (typeof content !== 'string') return null;
        const existing = fileWindowId.get(file);
        if (existing) return existing;
        const w: any = {
            id: hashId('f-', `file:${file}`),
            group,
            windowType: 'file',
            displayName: baseName(file),
            filePath: file,
            startLine: 1,
            code: content.replace(/\r?\n$/, ''),
        };
        if (label) w.change = { label };
        const id = addWindow(w);
        fileWindowId.set(file, id);
        return id;
    };

    type ItemEntry = { file: string; line?: number; block: BlockKind; windows: string[]; error?: string };
    const entries: ItemEntry[] = params.items.map(item => {
        const e: ItemEntry = { file: item.file, block: classifyBlock(item.file), windows: [] };
        if (typeof item.line === 'number') e.line = item.line;
        return e;
    });

    // ---- 呼び出し階層（Java / JS / TS ＋行）。節点を共有する root は同じ島 ----
    type Root = { entry: ItemEntry; graph: ReturnType<typeof analysisGraph>; data: any };
    const roots: Root[] = [];
    params.items.forEach((item, i) => {
        const e = entries[i];
        if (typeof params.contents[item.file] !== 'string') {
            e.error = 'ファイルがありません（読めません）';
            return;
        }
        if (!isAnalysisItem(item)) return;
        const a = params.analyses[collectionAnalysisKey(item.file, item.line!)];
        const g = a && a.success && a.data ? analysisGraph(a.data, norm) : null;
        if (!g || !g.root) {
            e.error = `呼び出し階層を作れませんでした（${(a && a.error) || '解析結果がありません'}）。ファイル全体で表示します`;
            return;
        }
        roots.push({ entry: e, graph: g, data: a!.data });
    });
    const parent = roots.map((_, i) => i);
    const find = (i: number): number => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
    const ownerOfNode = new Map<string, number>();
    roots.forEach((r, i) => {
        for (const k of r.graph.nodes.keys()) {
            const o = ownerOfNode.get(k);
            if (o === undefined) ownerOfNode.set(k, i);
            else { const a = find(o), b = find(i); if (a !== b) parent[Math.max(a, b)] = Math.min(a, b); }
        }
    });
    const islandGroups = new Map<BlockKind, any[]>();
    const pushIsland = (block: BlockKind, label: string): string => {
        const list = islandGroups.get(block) || [];
        const n = Array.from(islandGroups.values()).reduce((s, l) => s + l.length, 0) + 1;
        const id = `col-isl-${n}`;
        list.push({ id, kind: 'island', parent: blockGroupId(block), label: `島 ${n}: ${label}` });
        islandGroups.set(block, list);
        return id;
    };
    const islandOfComponent = new Map<number, string>();
    const nodeWindow = new Map<string, string>();
    const edgeSeen = new Set<string>();
    let symbols: Record<string, any> | undefined;
    let symbolIndex: Record<string, any> | undefined;
    roots.forEach((r, i) => {
        const c = find(i);
        let island = islandOfComponent.get(c);
        if (!island) {
            const rootWin = r.graph.nodes.get(r.graph.root!) || {};
            const members = roots.filter((_, j) => find(j) === c).length;
            island = pushIsland(r.entry.block, `${rootWin.displayName || r.entry.file}${members > 1 ? ' …' : ''}`);
            islandOfComponent.set(c, island);
        }
        for (const [k, w] of r.graph.nodes) {
            if (nodeWindow.has(k)) continue;
            nodeWindow.set(k, addWindow(fromAnalysisWindow(w, hashId('cm-', `node:${k}`), island, 'method', norm)));
        }
        r.entry.windows.push(nodeWindow.get(r.graph.root!)!);
        for (const [from, list] of r.graph.out) {
            for (const e of list) {
                const a = nodeWindow.get(from), b = nodeWindow.get(e.to);
                if (!a || !b || edgeSeen.has(`${a}->${b}`)) continue;
                edgeSeen.add(`${a}->${b}`);
                const conn: any = { from: a, to: b };
                if (typeof e.callLine === 'number') {
                    conn.callLine = e.callLine;
                    if (typeof e.callEndLine === 'number') conn.callEndLine = e.callEndLine;
                    if (typeof e.callEndCol === 'number') conn.callEndCol = e.callEndCol;
                }
                connections.push(conn);
            }
        }
        // Java の symbols（定義へ移動）・TS の symbolIndex（定数）は先勝ちで合わせる（既存の合流と同じ）
        const d = r.data || {};
        if (d.symbols && typeof d.symbols === 'object') {
            symbols = symbols || {};
            for (const [k, v] of Object.entries(d.symbols)) if (!(k in symbols)) symbols[k] = v;
        }
        if (d.symbolIndex && typeof d.symbolIndex === 'object') {
            symbolIndex = symbolIndex || {};
            for (const [k, v] of Object.entries(d.symbolIndex)) if (!(k in symbolIndex)) symbolIndex[k] = v;
        }
    });

    // ---- テンプレート（clientside の JS/TS 以外）: include でつながるものは島、ほかはブロック直下 ----
    const isTemplate = (e: ItemEntry) => e.block === 'clientside' && detectAnalysisLanguage(e.file) === null;
    const templates = Array.from(new Set(entries.filter(e => !e.error && isTemplate(e)).map(e => e.file)));
    const tplSet = new Set(templates);
    const tplEdges: Array<{ from: string; to: string; line: number }> = [];
    const tplEdgeSeen = new Set<string>();
    for (const e of params.includeEdges || []) {
        if (!e || e.from === e.to || !tplSet.has(e.from) || !tplSet.has(e.to)) continue;
        if (tplEdgeSeen.has(`${e.from}->${e.to}`)) continue;
        tplEdgeSeen.add(`${e.from}->${e.to}`);
        tplEdges.push(e);
    }
    const tp = new Map<string, string>(templates.map(t => [t, t]));
    const tfind = (x: string): string => { while (tp.get(x) !== x) x = tp.get(x)!; return x; };
    for (const e of tplEdges) {
        const a = tfind(e.from), b = tfind(e.to);
        if (a !== b) { if (templates.indexOf(a) < templates.indexOf(b)) tp.set(b, a); else tp.set(a, b); }
    }
    const linked = new Set<string>(tplEdges.flatMap(e => [e.from, e.to]));
    const tplIsland = new Map<string, string>();
    for (const t of templates) {
        let group = blockGroupId('clientside');
        if (linked.has(t)) {
            const r = tfind(t);
            if (!tplIsland.has(r)) tplIsland.set(r, pushIsland('clientside', `${baseName(r)} …`));
            group = tplIsland.get(r)!;
        }
        fileWindow(t, group);
    }
    for (const e of tplEdges) {
        connections.push({ from: fileWindowId.get(e.from)!, to: fileWindowId.get(e.to)!, callLine: e.line, callEndLine: e.line });
    }

    // ---- 残り: 行の無いファイル・ほかのブロック・呼び出し階層を作れなかったファイル（ファイル全体） ----
    params.items.forEach((item, i) => {
        const e = entries[i];
        if (e.windows.length > 0) return;
        if (typeof params.contents[item.file] !== 'string') return;
        const failed = !!e.error;
        const id = fileWindow(item.file, blockGroupId(e.block), failed ? '呼び出し階層を作れなかったためファイル全体' : undefined);
        if (id) e.windows.push(id);
    });
    for (const e of entries) if (e.error) errors.push(`${e.line !== undefined ? `${e.file}:${e.line}` : e.file} — ${e.error}`);

    // ---- groups（ブロックの順。島はそのブロックの直後） ----
    const usedBlocks = new Set<string>(windows.map(w => w.group));
    for (const list of islandGroups.values()) for (const g of list) usedBlocks.add(g.parent);
    const groups: any[] = [];
    for (const kind of BLOCK_ORDER) {
        if (!usedBlocks.has(blockGroupId(kind))) continue;
        groups.push({ id: blockGroupId(kind), kind, label: BLOCK_LABELS[kind] });
        groups.push(...(islandGroups.get(kind) || []));
    }

    const canvas: any = {
        autoLayout: true,
        groups,
        windows,
        connections,
    };
    if (symbols) canvas.symbols = symbols;
    if (symbolIndex) canvas.symbolIndex = symbolIndex;
    canvas.metadata = {
        collection: {
            name: params.name,
            items: entries.map(e => {
                const o: any = { file: e.file };
                if (e.line !== undefined) o.line = e.line;
                o.block = e.block;
                o.windows = e.windows;
                if (e.error) o.error = e.error;
                return o;
            }),
        },
    };
    return { canvas, errors };
}
