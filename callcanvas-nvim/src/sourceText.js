'use strict';
/**
 * ソースファイルを C# の解析器（Roslyn・csc）と同じ文字コードで読む（Shift_JIS 等の .NET Framework 時代のソース）。
 * 実装は Viewer 拡張の out/sourceText.js（変更集合・差分と同じもの）をそのまま使う。
 */
const path = require('path');
const { resolveExtensionDirs } = require('./extensionHost');

const VIEWER_ID = 'share-github.callcanvas-viewer';

function viewerSourceText() {
    const dir = resolveExtensionDirs()[VIEWER_ID];
    if (!dir) throw new Error('CallCanvas Viewer extension not found (out/sourceText.js)');
    return require(path.join(dir, 'out', 'sourceText.js'));
}

module.exports = {
    readSourceFile: file => viewerSourceText().readSourceFile(file),
    decodeSource: buffer => viewerSourceText().decodeSource(buffer)
};
