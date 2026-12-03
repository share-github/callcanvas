using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace CallCanvas.CsAnalyzer.Tests;

/// <summary>
/// 呼び出しインデックス: インデックスから辿った結果は Roslyn でその場で解析した結果と同じ（ゴールデン全ケース・ファイル単位の表示）、
/// 差分更新の結果は最初からの構築と同じ（編集のたびに比べる）、ディスクと合っていなければ解析の前に更新する
/// </summary>
public class IndexTest
{
    /// <summary>1 つのキャッシュで流す CLI（常駐と同じ。ログを返す）</summary>
    sealed class Runner(SolutionCache? cache = null)
    {
        public async Task<string> Run(params string[] args)
        {
            var stderr = new StringWriter();
            var code = await new Cli(new StringWriter(), stderr, cache).RunAsync(args);
            Assert.True(code == 0, string.Join(" ", args) + "\n" + stderr);
            return stderr.ToString();
        }
    }

    static string Normalize(string jsonPath)
    {
        var node = JsonNode.Parse(File.ReadAllText(jsonPath))!;
        if (node["metadata"] is JsonObject metadata) metadata["rootDir"] = "<workspace>";
        return node.ToJsonString(CallCanvasWriter.Options) + "\n";
    }

    static List<string[]> GoldenArgs(string dir, string outDir)
    {
        var list = new List<string[]>();
        foreach (var caseDir in Directory.GetDirectories(Path.Combine(Sample.TestDir, "golden")).OrderBy(d => d, StringComparer.Ordinal))
        {
            var config = JsonNode.Parse(File.ReadAllText(Path.Combine(caseDir, "config.json")))!;
            var args = new List<string>
            {
                "analyze", "--workspace", dir, "--file", Path.Combine(dir, (string)config["file"]!), "--root", (string)config["root"]!,
                "--output", Path.Combine(outDir, Path.GetFileName(caseDir) + ".json"),
            };
            if (config["direction"] is { } direction) args.AddRange(["--direction", (string)direction!]);
            if (config["depth"] is { } depth) args.AddRange(["--depth", ((int)depth).ToString()]);
            list.Add([.. args]);
        }
        return list;
    }

    [Fact]
    public async Task AnalysisThroughTheIndexMatchesTheLoadedSolution()
    {
        Sample.EnsureRestored();
        var dir = Sample.RestoredCopy();
        var runner = new Runner();
        var built = await runner.Run("build-index", "--workspace", dir, "--file", dir);
        Assert.Contains("call index built", built);

        foreach (var args in GoldenArgs(dir, Path.Combine(dir, "build", "index")))
        {
            var log = await runner.Run(args);
            Assert.Contains("using the call index", log);
            var output = args[Array.IndexOf(args, "--output") + 1];
            var expected = Path.Combine(Sample.TestDir, "golden", Path.GetFileNameWithoutExtension(output), "expected.json");
            Assert.Equal(File.ReadAllText(expected), Normalize(output));
        }

        // ファイル単位の表示: サンプルの全 .cs
        var files = Directory.GetFiles(Path.Combine(dir, "src"), "*.cs", SearchOption.AllDirectories)
            .Where(f => !f.Contains("/obj/") && !f.Contains("/bin/")).OrderBy(f => f, StringComparer.Ordinal).ToList();
        var filesJson = new JsonArray(files.Select(f => (JsonNode)f).ToArray()).ToJsonString();
        var viaIndex = Path.Combine(dir, "build", "deps-index.json");
        var viaSolution = Path.Combine(dir, "build", "deps-solution.json");
        Assert.Contains("using the call index", await runner.Run("file-deps", "--workspace", dir, "--files", filesJson, "--output", viaIndex));
        await runner.Run("file-deps", "--workspace", dir, "--files", filesJson, "--output", viaSolution, "--index", "off");
        Assert.Equal(Normalize(viaSolution), Normalize(viaIndex));
        Assert.True(JsonNode.Parse(File.ReadAllText(viaIndex))!["fileDeps"]!.AsArray().Count > 5);
    }

    /// <summary>インデックスの中身（世代のディレクトリの全ファイル）</summary>
    static Dictionary<string, string> Snapshot(string dir)
    {
        var index = new CallIndex(Path.Combine(dir, "SampleDotnetApp.sln"));
        var gen = index.CurrentGeneration()!;
        return Directory.GetFiles(gen).ToDictionary(Path.GetFileName, File.ReadAllText)!;
    }

    [Fact]
    public async Task IncrementalUpdatesMatchAFullBuild()
    {
        Sample.EnsureRestored();
        var dir = Sample.RestoredCopy();
        var runner = new Runner(new SolutionCache());
        string P(string rel) => Path.Combine(dir, rel);
        void Edit(string rel, string from, string to)
        {
            var text = File.ReadAllText(P(rel));
            Assert.Contains(from, text);
            File.WriteAllText(P(rel), text.Replace(from, to));
        }
        const string service = "src/Sample.Domain/Services/UserService.cs";
        const string validation = "src/Sample.Domain/Services/UserService.Validation.cs";
        const string extensions = "src/Sample.Domain/Extensions/StringExtensions.cs";
        const string iservice = "src/Sample.Domain/Services/IUserService.cs";
        const string email = "src/Sample.Domain/Notifications/EmailNotifier.cs";
        const string audit = "src/Sample.Domain/Services/Audit.cs";
        const string shouter = "src/Sample.Domain/Services/Shouter.cs";
        const string globals = "src/Sample.Domain/GlobalUsings.cs";
        const string csproj = "src/Sample.Domain/Sample.Domain.csproj";

        await runner.Run("build-index", "--workspace", dir, "--file", dir);

        var steps = new List<(string Name, Action Change, int? Analyzed)>
        {
            ("本体だけの変更はそのファイルだけ", () => Edit(service, "return _repository.FindById(id);", "Validate(\"a\", \"b@c\");\n        return _repository.FindById(id);"), 1),
            ("オーバーロードの追加", () => Edit(service, "    public IEnumerable<User> ListActive()", "    public User? FindUser(string name) => null;\n\n    public IEnumerable<User> ListActive()"), null),
            ("ファイルの追加と、それを使う変更", () =>
            {
                File.WriteAllText(P(audit), "namespace Sample.Domain.Services;\n\npublic static class Audit\n{\n    public static void Record(int id)\n    {\n    }\n}\n");
                Edit(service, "Validate(\"a\", \"b@c\");", "Audit.Record(id);");
            }, null),
            // 拡張メソッドの名前の規則を確かめる: Shouter は StringExtensions の名前空間を using しているが、型には依存していない（呼び出しが解決しない）
            ("まだ無い拡張メソッドを呼ぶファイルの追加（解決できない）", () => File.WriteAllText(P(shouter),
                "using Sample.Domain.Extensions;\n\nnamespace Sample.Domain.Services;\n\npublic class Shouter\n{\n    public string Run() => \"x\".Shout();\n\n"
                + "    public int MaxLength() => Models.User.MaxNameLength;\n\n    public void Ping() => new Notifications.EmailNotifier().Ping();\n}\n"), 1),
            ("static クラスに拡張メソッドを足すと、名前を使うファイルの呼び出しが解決する", () =>
                Edit(extensions, "    private static string Truncate(", "    public static string Shout(this string value) => value.ToUpperInvariant();\n\n    private static string Truncate("), null),
            // Shouter は EmailNotifier に依存し、基底の NotifierBase には直接は依存していない（Ping は解決できない）
            ("基底クラスにメソッドを足すと、派生に依存するファイルの呼び出しが解決する", () =>
                Edit("src/Sample.Domain/Notifications/NotifierBase.cs", "    protected abstract Task SendAsync(", "    public void Ping()\n    {\n    }\n\n    protected abstract Task SendAsync("), null),
            // Shouter の Models.User は、内側の名前空間 Sample.Domain.Services.Models ができると そちらを指して解決できなくなる
            ("名前空間が現れると、その名前を使うファイルの解決が変わる", () =>
            {
                Directory.CreateDirectory(P("src/Sample.Domain/Services/Models"));
                File.WriteAllText(P("src/Sample.Domain/Services/Models/Thing.cs"), "namespace Sample.Domain.Services.Models;\n\npublic class Thing\n{\n}\n");
            }, null),
            ("条件付きコンパイルのメソッド（まだ無効）", () =>
                Edit(service, "    public IEnumerable<User> ListActive()", "#if EXTRA\n    public void Extra() => Validate(\"e\", \"f@g\");\n#endif\n\n    public IEnumerable<User> ListActive()"), 1),
            ("interface のメンバーの追加と実装", () =>
            {
                Edit(iservice, "    IEnumerable<User> ListActive();", "    IEnumerable<User> ListActive();\n\n    int Count();");
                Edit(validation, "    private void Validate(", "    public int Count() => ListActive().Count();\n\n    private void Validate(");
            }, null),
            ("呼ばれているメソッドの名前を変える（呼び出し側は解決できなくなる）", () => Edit(extensions, "public static string NormalizeName(", "public static string NormalizeName2("), null),
            ("基底クラスの virtual を消す（override の関係が変わる）", () =>
                Edit("src/Sample.Domain/Notifications/NotifierBase.cs", "    protected virtual string Format(string message)", "    protected string Format(string message)"), null),
            ("派生の基底を外す", () => Edit(email, "public class EmailNotifier : NotifierBase", "public class EmailNotifier : INotifier"), null),
            // Caller は Extensions を using していないので、Shout も [Marker] も解決できない
            ("using の無いファイルの追加（解決できない）", () => File.WriteAllText(P("src/Sample.Domain/Services/Caller.cs"),
                "namespace Sample.Domain.Services;\n\n[Marker]\npublic class Caller\n{\n    public string Run() => \"y\".Shout();\n}\n"), 1),
            ("属性の型を足すと、[Marker] と書いたファイルの参照が解決する", () => File.WriteAllText(P("src/Sample.Domain/Services/MarkerAttribute.cs"),
                "namespace Sample.Domain.Services;\n\npublic class MarkerAttribute : Attribute\n{\n}\n"), null),
            ("global using の追加（プロジェクトの全ファイルで Shout が解決する）", () => File.WriteAllText(P(globals), "global using Sample.Domain.Extensions;\n"), null),
            ("ファイルの削除", () =>
            {
                File.Delete(P(audit));
                Edit(service, "Audit.Record(id);", "");
            }, null),
            ("partial の別ファイルへメソッドを移す", () =>
            {
                Edit(service, "    private static bool IsActive(User user) => user.Status == UserStatus.Active;\n", "");
                Edit(validation, "    private void Validate(", "    private static bool IsActive(User user) => user.Status == UserStatus.Active;\n\n    private void Validate(");
            }, null),
            // 発火の行き先（登録されたハンドラ）は辿るときに全ファイルの登録から引くので、登録するファイルだけを解析し直せばよい
            ("イベントに登録するファイルの追加（発火の行き先が増える）", () => File.WriteAllText(P("src/Sample.Domain/Events/RegistryLogger.cs"),
                "namespace Sample.Domain.Events;\n\npublic class RegistryLogger\n{\n    public RegistryLogger(UserRegistry registry)\n    {\n"
                + "        registry.Registered += OnRegistered;\n    }\n\n    private void OnRegistered(object? sender, UserEventArgs e)\n    {\n    }\n}\n"), 1),
            ("イベントの名前を変える（登録しているファイルの解決が変わる）", () =>
                Edit("src/Sample.Domain/Events/UserRegistry.cs", "public event EventHandler<UserEventArgs>? Registered;", "public event EventHandler<UserEventArgs>? Joined;"), null),
            ("プロジェクトの設定の変更（そのプロジェクトの全ファイル。#if EXTRA のメソッドが現れる）", () => Edit(csproj, "<Nullable>enable</Nullable>", "<Nullable>enable</Nullable>\n    <DefineConstants>$(DefineConstants);EXTRA</DefineConstants>"), null),
        };

        var indexDir = new CallIndex(P("SampleDotnetApp.sln")).Dir;
        foreach (var (name, change, analyzed) in steps)
        {
            change();
            var log = await runner.Run("build-index", "--workspace", dir, "--file", dir);
            Assert.Contains("call index updated", log);
            if (analyzed != null)
            {
                Assert.True(Regex.Match(log, @"analyzed=(\d+)").Groups[1].Value == analyzed.ToString(), name + ": " + log);
            }
            var incremental = Snapshot(dir);

            Directory.Delete(indexDir, recursive: true);
            Assert.Contains("call index built", await runner.Run("build-index", "--workspace", dir, "--file", dir));
            var full = Snapshot(dir);
            Assert.Equal(full.Keys.Order(), incremental.Keys.Order());
            foreach (var (file, content) in full)
            {
                Assert.True(content == incremental[file], $"{name}: {file} が最初からの構築と違う");
            }
        }
    }

    [Fact]
    public async Task OutOfDateIndexIsUpdatedBeforeTheAnalysis()
    {
        Sample.EnsureRestored();
        var dir = Sample.RestoredCopy();
        var runner = new Runner();
        await runner.Run("build-index", "--workspace", dir, "--file", dir);
        var service = Path.Combine(dir, "src/Sample.Domain/Services/UserService.cs");
        File.WriteAllText(service, File.ReadAllText(service).Replace("return _repository.FindById(id);", "Validate(\"a\", \"b@c\");\n        return _repository.FindById(id);"));

        var args = new[] { "analyze", "--workspace", dir, "--file", Path.Combine(dir, "src/Sample.Api/Controllers/UsersController.cs"), "--root", "Sample.Api.Controllers.UsersController#Get(int)" };
        var viaIndex = Path.Combine(dir, "build", "index.json");
        var viaSolution = Path.Combine(dir, "build", "solution.json");
        var log = await runner.Run([.. args, "--output", viaIndex]);
        Assert.Contains("the call index is out of date (changed src/Sample.Domain/Services/UserService.cs)", log);
        Assert.Contains("analyzed=1", log);
        await runner.Run([.. args, "--output", viaSolution, "--index", "off"]);
        Assert.Equal(Normalize(viaSolution), Normalize(viaIndex));
        Assert.Contains("UserService # Validate", File.ReadAllText(viaIndex));

        // 次の解析は更新しない
        Assert.DoesNotContain("out of date", await runner.Run([.. args, "--output", viaIndex]));
    }
}
