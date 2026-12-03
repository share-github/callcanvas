using System.Text.Json;
using System.Text.Json.Nodes;
using CallCanvas.CsAnalyzer;
using Microsoft.CodeAnalysis.CSharp;

// C# の呼び出し階層を CallCanvas JSON にする。
//
//   resolve --file <cs> --lines <n[,n...]>
//       行を含むメンバーのシグネチャを JSON 配列で標準出力へ（無ければ null）。構文だけを見る（プロジェクトを読まない）
//   analyze --workspace <dir> --file <cs> --root <signature> --output <json>
//           [--direction outgoing|incoming] [--depth -1] [--project <sln|slnx|slnf|csproj>]
//       起点から呼び出しを辿る。--depth の既定は -1（制限なし）。0・-2 以下はエラー
//   file-deps --workspace <dir> --files <JSON の配列> --output <json> [--project <sln|slnx|slnf|csproj>]
//       ファイル単位の表示: 渡した .cs の全文のウィンドウと、ソースに書かれた型参照によるファイル間の依存（FileDeps）
//   build-index --workspace <dir> --file <cs かディレクトリ> [--project <sln|slnx|slnf|csproj>]
//       呼び出しインデックス（CallIndex）を作る。あれば差分で更新する（別プロセスの構築中は待つ）
//
// analyze / file-deps はインデックスがあればそこから辿る（ディスクと合っていなければ先に差分で更新する）。
// 無ければ読み込んだソリューションを Roslyn で解析する（結果は同じ。--index off で常にこちら）
//   serve
//       常駐する。標準入力の 1 行 = 1 リクエスト {"id":…, "args":["analyze", …]}（args は上のコマンドと同じ）、
//       標準出力の 1 行 = 1 応答 {"id":…, "code":…, "stdout":"…", "stderr":"…"}。読み込んだソリューションを持ち回り
//       （SolutionCache。変わったファイルだけ差し替え、構成が変われば読み直す）、標準入力が閉じたら終わる
//
// 終了コード: 0 = 成功、1 = エラー、2 = 起点のメンバーが見つからない（出力は書かない）。ログは標準エラーへ。

// 標準入出力は UTF-8（BOM 無し）。Windows の既定はコンソールのコードページ（日本語なら CP932）で、拡張（node）が UTF-8 で読むと化ける
Console.InputEncoding = new System.Text.UTF8Encoding(false);
Console.OutputEncoding = new System.Text.UTF8Encoding(false);

if (args.Length == 1 && args[0] == "serve")
{
    return await Cli.ServeAsync(Console.In, Console.Out, new SolutionCache());
}
return await Cli.RunConsoleAsync(args);

public sealed class Cli(TextWriter stdout, TextWriter stderr, SolutionCache? cache)
{
    /// <summary>コマンドを 1 つ動かす（終了コードを返す）。cache があれば読み込んだソリューションを使い回す</summary>
    public async Task<int> RunAsync(string[] args)
    {
        try
        {
            if (args.Length == 0) throw new AnalyzerException(Usage);
            var options = ParseOptions(args.Skip(1).ToArray());
            return args[0] switch
            {
                "resolve" => Resolve(options),
                "analyze" => await AnalyzeAsync(options),
                "file-deps" => await FileDepsAsync(options),
                "build-index" => await BuildIndexAsync(options),
                _ => throw new AnalyzerException(Usage),
            };
        }
        catch (AnalyzerException e)
        {
            stderr.WriteLine("[ERROR] " + e.Message);
            return 1;
        }
    }

    /// <summary>テストと CLI の共通の入口（標準出力・標準エラーへ書く）</summary>
    public static Task<int> RunConsoleAsync(string[] args, SolutionCache? cache = null) => new Cli(Console.Out, Console.Error, cache).RunAsync(args);

    /// <summary>serve: 1 行ずつリクエストを受けて順に処理する</summary>
    public static async Task<int> ServeAsync(TextReader input, TextWriter output, SolutionCache cache)
    {
        string? line;
        while ((line = await input.ReadLineAsync()) != null)
        {
            if (string.IsNullOrWhiteSpace(line)) continue;
            JsonNode? id = null;
            var outText = new StringWriter();
            var errText = new StringWriter();
            int code;
            try
            {
                var request = JsonNode.Parse(line) ?? throw new AnalyzerException("空のリクエスト");
                id = request["id"]?.DeepClone();
                var requestArgs = (request["args"] as JsonArray)?.Select(a => (string)a!).ToArray() ?? throw new AnalyzerException("args がありません");
                code = await new Cli(outText, errText, cache).RunAsync(requestArgs);
            }
            catch (Exception e)
            {
                // 1 つのリクエストの失敗で常駐を止めない。拡張は [ERROR] の行だけを読むので複数行のメッセージは 1 行にする
                errText.WriteLine("[ERROR] " + string.Join(" / ", e.Message.Split('\n').Select(l => l.Trim()).Where(l => l.Length > 0)));
                code = 1;
            }
            var response = new JsonObject
            {
                ["id"] = id,
                ["code"] = code,
                ["stdout"] = outText.ToString(),
                ["stderr"] = errText.ToString(),
            };
            await output.WriteLineAsync(response.ToJsonString());
            await output.FlushAsync();
        }
        return 0;
    }

    const string Usage = "usage: callcanvas-cs-analyzer resolve --file <cs> --lines <n,...> | analyze --workspace <dir> --file <cs> --root <signature> --output <json> [--direction outgoing|incoming] [--depth n] [--project <sln|slnx|slnf|csproj>] | file-deps --workspace <dir> --files <json array> --output <json> [--project ...] | build-index --workspace <dir> --file <cs|dir> [--project ...] | serve  (analyze / file-deps: [--index auto|off])";

    static Dictionary<string, string> ParseOptions(string[] args)
    {
        var options = new Dictionary<string, string>();
        for (var i = 0; i < args.Length; i++)
        {
            if (!args[i].StartsWith("--") || i + 1 >= args.Length) throw new AnalyzerException("不正な引数: " + args[i] + "\n" + Usage);
            options[args[i][2..]] = args[++i];
        }
        return options;
    }

    static string Required(Dictionary<string, string> options, string name) =>
        options.TryGetValue(name, out var v) ? v : throw new AnalyzerException("--" + name + " が必要です\n" + Usage);

    int Resolve(Dictionary<string, string> options)
    {
        var file = Path.GetFullPath(Required(options, "file"));
        if (!File.Exists(file)) throw new AnalyzerException("ファイルがありません: " + file);
        var lines = Required(options, "lines").Split(',', StringSplitOptions.RemoveEmptyEntries).Select(int.Parse).ToList();
        var tree = CSharpSyntaxTree.ParseText(SourceFiles.ReadText(file), path: file);
        var result = new JsonArray();
        foreach (var line in lines)
        {
            var member = Signatures.MemberAtLine(tree, line);
            result.Add(member == null ? null : JsonValue.Create(Signatures.Of(member)));
        }
        stdout.WriteLine(result.ToJsonString());
        return 0;
    }

    async Task<int> AnalyzeAsync(Dictionary<string, string> options)
    {
        var workspace = Path.GetFullPath(Required(options, "workspace"));
        var file = Path.GetFullPath(Required(options, "file"));
        var signature = Required(options, "root");
        var output = Path.GetFullPath(Required(options, "output"));
        var direction = options.GetValueOrDefault("direction", "outgoing");
        if (direction != "outgoing" && direction != "incoming") throw new AnalyzerException("--direction は outgoing か incoming: " + direction);
        var depth = options.TryGetValue("depth", out var depthText) ? int.Parse(depthText) : -1;
        if (depth == 0 || depth < -1) throw new AnalyzerException("--depth は 1 以上か -1（制限なし）: " + depth);

        var projectFile = options.TryGetValue("project", out var p) ? Path.GetFullPath(p) : WorkspaceLoader.FindProjectFile(file, workspace);
        if (projectFile == null || !File.Exists(projectFile))
        {
            throw new AnalyzerException("ソリューション / プロジェクト（.sln / .slnx / .slnf / .csproj）が見つかりません: " + file);
        }
        Log("[INFO] project: " + projectFile);

        var started = DateTime.UtcNow;
        var graph = new FactGraph(await OpenFactsAsync(projectFile, options));
        Log($"[INFO] loaded in {(DateTime.UtcNow - started).TotalMilliseconds:F0}ms");

        var root = await graph.FindBySignatureAsync(signature, file);
        if (root == null)
        {
            stderr.WriteLine("[ERROR] 起点のメンバーが見つかりません: " + signature);
            return 2;
        }

        var result = direction == "incoming"
            ? await Traversal.IncomingAsync(graph, root, depth)
            : await Traversal.OutgoingAsync(graph, root, depth);
        var json = await CallCanvasWriter.BuildAsync(result, root, workspace, projectFile, direction, depth, graph);
        Directory.CreateDirectory(Path.GetDirectoryName(output)!);
        await File.WriteAllTextAsync(output, json.ToJsonString(CallCanvasWriter.Options) + "\n");
        Log($"[INFO] windows={result.Windows.Count} connections={((JsonArray)json["connections"]!).Count} total={(DateTime.UtcNow - started).TotalMilliseconds:F0}ms");
        return 0;
    }

    async Task<int> FileDepsAsync(Dictionary<string, string> options)
    {
        var workspace = Path.GetFullPath(Required(options, "workspace"));
        var output = Path.GetFullPath(Required(options, "output"));
        List<string> files;
        try
        {
            files = (JsonNode.Parse(Required(options, "files")) as JsonArray ?? throw new AnalyzerException("--files は JSON の配列"))
                .Select(f => Path.GetFullPath((string)f!, workspace)).ToList();
        }
        catch (JsonException e)
        {
            throw new AnalyzerException("--files は JSON の配列: " + e.Message);
        }
        if (files.Count == 0) throw new AnalyzerException("--files が空です");
        foreach (var f in files)
        {
            if (!f.EndsWith(".cs", StringComparison.OrdinalIgnoreCase) || !File.Exists(f)) throw new AnalyzerException("読めない .cs ファイル: " + f);
        }
        var projectFile = options.TryGetValue("project", out var p) ? Path.GetFullPath(p) : WorkspaceLoader.FindProjectFile(files[0], workspace);
        if (projectFile == null || !File.Exists(projectFile))
        {
            throw new AnalyzerException("ソリューション / プロジェクト（.sln / .slnx / .slnf / .csproj）が見つかりません: " + files[0]);
        }
        Log("[INFO] project: " + projectFile);
        var started = DateTime.UtcNow;
        var json = await FileDeps.BuildAsync(await OpenFactsAsync(projectFile, options), files, workspace, Log);
        Directory.CreateDirectory(Path.GetDirectoryName(output)!);
        await File.WriteAllTextAsync(output, json.ToJsonString(CallCanvasWriter.Options) + "\n");
        Log($"[INFO] files={files.Count} deps={((JsonArray)json["fileDeps"]!).Count} total={(DateTime.UtcNow - started).TotalMilliseconds:F0}ms");
        return 0;
    }

    async Task<int> BuildIndexAsync(Dictionary<string, string> options)
    {
        var workspace = Path.GetFullPath(Required(options, "workspace"));
        var file = Path.GetFullPath(Required(options, "file"));
        var projectFile = options.TryGetValue("project", out var p) ? Path.GetFullPath(p) : WorkspaceLoader.FindProjectFile(file, workspace);
        if (projectFile == null || !File.Exists(projectFile))
        {
            throw new AnalyzerException("ソリューション / プロジェクト（.sln / .slnx / .slnf / .csproj）が見つかりません: " + file);
        }
        Log("[INFO] project: " + projectFile);
        var index = new CallIndex(projectFile);
        using (await index.LockAsync(Log))
        {
            await UpdateIndexAsync(index);
        }
        return 0;
    }

    /// <summary>
    /// 解析の元になる事実: インデックスがあればそれ（ディスクと合っていなければ先に差分で更新する）、無ければ読み込んだソリューション。
    /// インデックスを新しく作るのは build-index だけ（拡張が裏で流す）
    /// </summary>
    async Task<IFactSource> OpenFactsAsync(string projectFile, Dictionary<string, string> options)
    {
        var mode = options.GetValueOrDefault("index", "auto");
        if (mode != "auto" && mode != "off") throw new AnalyzerException("--index は auto か off: " + mode);
        if (mode == "auto")
        {
            var index = new CallIndex(projectFile);
            var meta = index.ReadMeta(out var reason);
            if (meta != null)
            {
                var stale = index.StaleReason(meta);
                if (stale != null)
                {
                    Log("[INFO] the call index is out of date (" + stale + "): updating it");
                    using (await index.LockAsync(Log))
                    {
                        await UpdateIndexAsync(index);
                    }
                    meta = index.ReadMeta(out _) ?? throw new AnalyzerException("インデックスを更新できませんでした: " + index.Dir);
                }
                var generation = index.CurrentGeneration()!;
                Log("[INFO] using the call index: " + generation);
                return cache?.IndexFacts(index, generation, meta) ?? new IndexFacts(index, generation, meta);
            }
            Log("[INFO] " + reason + ": analyzing the loaded solution");
        }
        return new RoslynFacts(await LoadSolutionAsync(projectFile));
    }

    Task<Microsoft.CodeAnalysis.Solution> LoadSolutionAsync(string projectFile) =>
        cache != null ? cache.GetAsync(projectFile, Log) : WorkspaceLoader.LoadAsync(projectFile, Log);

    /// <summary>インデックスを作る・差分で更新する（ロックを持って呼ぶ）。ディスクと合っていれば何もしない</summary>
    async Task UpdateIndexAsync(CallIndex index)
    {
        var started = DateTime.UtcNow;
        var old = index.ReadAll();
        if (old != null && index.StaleReason(old.Meta) == null)
        {
            Log("[INFO] the call index is up to date: " + index.Dir);
            return;
        }
        var solution = await LoadSolutionAsync(index.ProjectFile);
        var (data, summary) = await IndexBuilder.UpdateAsync(solution, index, old, Log);
        index.Write(data);
        Log($"[INFO] call index {(old == null ? "built" : "updated")}: files={summary.Files} analyzed={summary.Analyzed} removed={summary.Removed} total={(DateTime.UtcNow - started).TotalMilliseconds:F0}ms -> {index.Dir}");
    }

    void Log(string message) => stderr.WriteLine(message);
}
