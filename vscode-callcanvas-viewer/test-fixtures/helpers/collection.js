/**
 * collection スイート用ヘルパー（集合キャンバスの合成 = src/collection.ts）。
 * change-set.js と同じく src をその場でトランスパイルして読む。解析結果・include 辺・ファイル内容は入力でモックする。
 */
const path = require('path');
const { loadTs } = require('./change-set');

const ROOT = path.resolve(__dirname, '../..');

/** 合成し、結果と「渡した全項目が metadata.collection.items に 1 つずつ・windows か error を持つ」の検査を返す */
function compose(input) {
    const c = loadTs(path.join(ROOT, 'src/collection.ts'));
    const { canvas, errors } = c.composeCollectionCanvas({
        name: input.name || 'test',
        items: input.items,
        contents: input.contents || {},
        analyses: input.analyses || {},
        includeEdges: input.includeEdges || [],
    });
    const items = canvas.metadata.collection.items;
    const ids = new Set(canvas.windows.map(w => w.id));
    const groupIds = new Set(canvas.groups.map(g => g.id));
    const problems = [];
    if (items.length !== input.items.length) problems.push(`items ${items.length} != input ${input.items.length}`);
    items.forEach(i => {
        if (i.windows.length === 0 && !i.error) problems.push(`${i.file}: no window and no error`);
        i.windows.forEach(w => { if (!ids.has(w)) problems.push(`${i.file}: unknown window ${w}`); });
    });
    canvas.windows.forEach(w => { if (!groupIds.has(w.group)) problems.push(`${w.id}: unknown group ${w.group}`); });
    canvas.connections.forEach(cn => {
        const a = canvas.windows.find(w => w.id === cn.from), b = canvas.windows.find(w => w.id === cn.to);
        if (!a || !b) problems.push(`connection ${cn.from}->${cn.to}: unknown window`);
        else if (a.group !== b.group) problems.push(`connection ${cn.from}->${cn.to}: across groups`);
    });
    return {
        errors,
        problems,
        groups: canvas.groups,
        windows: canvas.windows.map(w => ({ id: w.id, group: w.group, windowType: w.windowType, displayName: w.displayName,
            filePath: w.filePath, startLine: w.startLine, ...(w.change ? { label: w.change.label } : {}) })),
        connections: canvas.connections,
        items,
        symbols: canvas.symbols || null,
        symbolIndex: canvas.symbolIndex || null,
    };
}

/** 名前・判定の小さな関数 */
function helpers(input) {
    const c = loadTs(path.join(ROOT, 'src/collection.ts'));
    return {
        shortNames: (input.names || []).map(n => c.collectionShortName(n)),
        isAnalysisItem: (input.items || []).map(i => c.isAnalysisItem(i)),
        isCollectionCanvas: (input.canvases || []).map(j => c.isCollectionCanvas(j)),
    };
}

module.exports = { compose, helpers };
