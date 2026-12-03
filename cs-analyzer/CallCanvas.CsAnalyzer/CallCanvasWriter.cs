using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace CallCanvas.CsAnalyzer;

/// <summary>
/// CallCanvas JSON（Viewer README の「JSON形式」）にする。filePath はワークスペースからの相対（'/' 区切り）。
/// metadata.analysis はルート再解析が同じ解析をやり直すための記録（TS 拡張と同じ形）。symbols / windows[].refs は定義へ移動（SymbolRefs）。
/// 中身は事実（FactGraph）だけから作る（Roslyn から取り出したかインデックスから読んだかで変わらない）。
/// </summary>
public static class CallCanvasWriter
{
    public static async Task<JsonObject> BuildAsync(Traversal.Result result, Member root, string workspace, string projectFile, string direction, int depth,
        FactGraph graph)
    {
        var ids = new Dictionary<Member, string>();
        var windows = new JsonArray();
        var symbolKeys = new SortedSet<string>(StringComparer.Ordinal);
        foreach (var m in result.Windows)
        {
            var id = "window-" + (ids.Count + 1);
            ids[m] = id;
            var window = new JsonObject
            {
                ["id"] = id,
                ["displayName"] = m.DisplayName,
                ["filePath"] = Relative(workspace, m.FilePath),
                ["language"] = "csharp",
                ["code"] = await graph.CodeAsync(m),
                ["startLine"] = m.StartLine,
                ["endLine"] = m.EndLine,
            };
            // ソースの外のイベント（WinForms の placeButton.Click 等）に登録されたハンドラ: 画面操作などの入口
            var triggers = await graph.TriggersOfAsync(m);
            if (triggers.Count > 0) window["triggers"] = new JsonArray(triggers.Select(t => (JsonNode)t).ToArray());
            var refs = await graph.RefsOfAsync(m);
            if (refs.Count > 0)
            {
                symbolKeys.UnionWith(refs.Select(r => r.Symbol));
                window["refs"] = new JsonArray(refs.Select(r => (JsonNode)new JsonObject
                {
                    ["line"] = r.Line,
                    ["col"] = r.Col,
                    ["len"] = r.Len,
                    ["symbol"] = r.Symbol,
                }).ToArray());
            }
            windows.Add(window);
        }

        var connections = new JsonArray();
        var seen = new HashSet<(string, string, int)>();
        foreach (var e in result.Connections)
        {
            if (!ids.TryGetValue(e.From, out var from) || !ids.TryGetValue(e.To, out var to)) continue;
            if (!seen.Add((from, to, e.CallLine))) continue;
            var c = new JsonObject
            {
                ["id"] = "connection-" + (connections.Count + 1),
                ["from"] = from,
                ["to"] = to,
                ["callLine"] = e.CallLine,
                ["callEndLine"] = e.CallEndLine,
            };
            if (e.CallEndCol != null) c["callEndCol"] = e.CallEndCol;
            // イベント・デリゲートの発火から登録されたハンドラへ（実行時に呼ばれうるもの）
            if (e.Dispatch) c["dispatch"] = true;
            connections.Add(c);
        }

        var json = new JsonObject
        {
            ["autoLayout"] = true,
            ["metadata"] = new JsonObject
            {
                ["rootDir"] = workspace,
                ["projectFile"] = Relative(workspace, projectFile),
                ["analysis"] = new JsonObject
                {
                    ["language"] = "csharp",
                    ["root"] = root.Signature,
                    ["rootFilePath"] = Relative(workspace, root.FilePath),
                    ["rootWindowId"] = ids[root],
                    ["direction"] = direction,
                    ["depth"] = depth,
                },
            },
            ["windows"] = windows,
            ["connections"] = connections,
        };
        var symbols = await SymbolsAsync(graph.Source, symbolKeys, workspace);
        if (symbols.Count > 0) json["symbols"] = symbols;
        return json;
    }

    /// <summary>refs が指すシンボルの symbols（キーの順。filePath はワークスペースからの相対）</summary>
    public static async Task<JsonObject> SymbolsAsync(IFactSource source, IEnumerable<string> keys, string workspace)
    {
        var symbols = new JsonObject();
        foreach (var key in keys)
        {
            var entry = await source.SymbolAsync(key) ?? throw new InvalidOperationException("symbol not found: " + key);
            var copy = entry.DeepClone().AsObject();
            copy["filePath"] = Relative(workspace, (string)entry["filePath"]!);
            symbols[key] = copy;
        }
        return symbols;
    }

    public static string Relative(string workspace, string path)
    {
        var rel = Path.GetRelativePath(workspace, path);
        return rel.Replace(Path.DirectorySeparatorChar, '/');
    }

    public static readonly JsonSerializerOptions Options = new()
    {
        WriteIndented = true,
        // 改行は OS によらず LF（.NET 9 からの既定は Environment.NewLine で、Windows では CRLF になる）
        NewLine = "\n",
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };
}
