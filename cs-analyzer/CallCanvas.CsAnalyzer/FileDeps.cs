using System.Text.Json.Nodes;

namespace CallCanvas.CsAnalyzer;

/// <summary>
/// ファイル依存（Viewer の「📁 ファイル単位で表示」の元。Java の --file-deps と同じ出力の形）。
/// 渡した .cs ファイルを全文のウィンドウにし、ソースに書かれた型参照（基底クラス / interface・属性・フィールドやプロパティの型・
/// コンストラクタ引数の型・型引数・本体）の宣言が別の入力ファイルにあれば線にする（入れ子の型は外側の型のファイルへ、
/// partial の型はパスの順で先の宣言のファイルへ）。using ディレクティブは見ない。自分自身・入力に無いファイルへの参照は線にしない
/// （宣言は symbols に出すので定義へ移動は効く）。
/// 出力: windows（入力の順。{id: "file-cs-N", filePath, displayName, startLine: 1, code: 全文, windowType: "file", refs?}）・
/// symbols・fileDeps（{from, to, lines}。lines は from の中で to の型を参照している行、昇順・重複なし）
/// </summary>
public static class FileDeps
{
    public static async Task<JsonObject> BuildAsync(IFactSource source, IReadOnlyList<string> files, string workspace, Action<string> log)
    {
        var keys = new SortedSet<string>(StringComparer.Ordinal);
        var windows = new JsonArray();
        var idOf = new Dictionary<string, string>(StringComparer.Ordinal);
        var refsOf = new Dictionary<string, IReadOnlyList<SymbolRef>>(StringComparer.Ordinal);

        for (var i = 0; i < files.Count; i++)
        {
            var file = files[i];
            var id = "file-cs-" + (i + 1);
            idOf[file] = id;
            var code = SourceFiles.ReadText(file).Replace("\r\n", "\n");
            if (code.EndsWith('\n')) code = code[..^1];
            var window = new JsonObject
            {
                ["id"] = id,
                ["filePath"] = CallCanvasWriter.Relative(workspace, file),
                ["displayName"] = Path.GetFileName(file),
                ["startLine"] = 1,
                ["code"] = code,
                ["windowType"] = "file",
            };
            var refs = await source.FileRefsAsync(file);
            if (refs != null)
            {
                refsOf[file] = refs;
                keys.UnionWith(refs.Select(r => r.Symbol));
                if (refs.Count > 0)
                {
                    window["refs"] = new JsonArray(refs.Select(r => (JsonNode)new JsonObject
                    {
                        ["line"] = r.Line,
                        ["col"] = r.Col,
                        ["len"] = r.Len,
                        ["symbol"] = r.Symbol,
                    }).ToArray());
                }
            }
            else
            {
                log("[INFO] not in the loaded solution (no references): " + file);
            }
            windows.Add(window);
        }

        // 型の参照 → 宣言のファイル
        var inputs = new HashSet<string>(files, StringComparer.Ordinal);
        var raw = new Dictionary<string, JsonObject>(StringComparer.Ordinal);
        foreach (var key in keys) raw[key] = await source.SymbolAsync(key) ?? throw new InvalidOperationException("symbol not found: " + key);
        var deps = new JsonArray();
        foreach (var from in files)
        {
            if (!refsOf.TryGetValue(from, out var refs)) continue;
            var linesByTarget = new SortedDictionary<string, SortedSet<int>>(StringComparer.Ordinal);
            foreach (var r in refs)
            {
                var entry = raw[r.Symbol];
                if ((string?)entry["kind"] != "type") continue;
                var to = (string)entry["filePath"]!;
                if (!inputs.Contains(to) || to == from) continue;
                if (!linesByTarget.TryGetValue(to, out var lines)) linesByTarget[to] = lines = [];
                lines.Add(r.Line);
            }
            // 入力の順に並べる
            foreach (var to in files.Where(linesByTarget.ContainsKey))
            {
                deps.Add(new JsonObject
                {
                    ["from"] = idOf[from],
                    ["to"] = idOf[to],
                    ["lines"] = new JsonArray(linesByTarget[to].Select(l => (JsonNode)l).ToArray()),
                });
            }
        }

        return new JsonObject
        {
            ["windows"] = windows,
            ["symbols"] = await CallCanvasWriter.SymbolsAsync(source, keys, workspace),
            ["fileDeps"] = deps,
        };
    }
}
