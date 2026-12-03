using System.Text.Json.Nodes;

namespace CallCanvas.CsAnalyzer.Tests;

/// <summary>
/// serve（常駐）の結果は、毎回読み込む解析と同じになる: ゴールデンの全ケースを 1 つの常駐で流しても同じ、
/// ファイルを書き換える・足す・消すたびに、その時点で読み込んだ結果と比べる（読み込みを使い回すか読み直すかはログで確かめる）
/// </summary>
public class ServeTest
{
    sealed class Server
    {
        readonly SolutionCache _cache = new();
        int _id;

        public async Task<(int code, string stdout, string stderr)> Run(params string[] args)
        {
            var request = new JsonObject { ["id"] = ++_id, ["args"] = new JsonArray(args.Select(a => (JsonNode)JsonValue.Create(a)!).ToArray()) };
            var output = new StringWriter();
            // 1 行のリクエストを流し、1 行の応答を読む（プロセスの代わりに同じ ServeAsync を同じキャッシュで回す）
            await ServeOnce(request.ToJsonString(), output);
            var response = JsonNode.Parse(output.ToString().Trim())!;
            Assert.Equal(_id, (int)response["id"]!);
            return ((int)response["code"]!, (string)response["stdout"]!, (string)response["stderr"]!);
        }

        Task ServeOnce(string line, TextWriter output) => Cli.ServeAsync(new StringReader(line + "\n"), output, _cache);
    }

    static string Normalize(string jsonPath)
    {
        var node = JsonNode.Parse(File.ReadAllText(jsonPath))!;
        node["metadata"]!["rootDir"] = "<workspace>";
        return node.ToJsonString(CallCanvasWriter.Options);
    }

    [Fact]
    public async Task GoldenCasesThroughOneServerMatchExpected()
    {
        Sample.EnsureRestored();
        var server = new Server();
        foreach (var name in Directory.GetDirectories(Path.Combine(Sample.TestDir, "golden")).Select(Path.GetFileName).OrderBy(n => n, StringComparer.Ordinal))
        {
            var caseDir = Path.Combine(Sample.TestDir, "golden", name!);
            var config = JsonNode.Parse(File.ReadAllText(Path.Combine(caseDir, "config.json")))!;
            var output = Sample.TempFile("out.json");
            var args = new List<string> { "analyze", "--workspace", Sample.Dir, "--file", Sample.File((string)config["file"]!), "--root", (string)config["root"]!, "--output", output };
            if (config["direction"] is { } direction) args.AddRange(["--direction", (string)direction!]);
            if (config["depth"] is { } depth) args.AddRange(["--depth", ((int)depth).ToString()]);
            var (code, _, stderr) = await server.Run([.. args]);
            Assert.True(code == 0, stderr);
            Assert.Equal(File.ReadAllText(Path.Combine(caseDir, "expected.json")), Normalize(output) + "\n");
        }
    }

    [Fact]
    public async Task EditsAreSeenAsAFreshLoadWouldSeeThem()
    {
        Sample.EnsureRestored();
        // サンプルを一時ディレクトリへ写して restore し、そこを書き換える
        var dir = Path.GetDirectoryName(Sample.TempFile("x"))!;
        Sample.CopySources(Sample.Dir, dir);
        Sample.Run("dotnet", "restore SampleDotnetApp.sln", dir);
        var controller = Path.Combine(dir, "src/Sample.Api/Controllers/UsersController.cs");
        var service = Path.Combine(dir, "src/Sample.Domain/Services/UserService.cs");
        var root = "Sample.Api.Controllers.UsersController#Get(int)";
        var server = new Server();

        async Task Check(string step, string expectLog)
        {
            var served = Path.Combine(dir, "build", step + "-served.json");
            var fresh = Path.Combine(dir, "build", step + "-fresh.json");
            var (code, _, stderr) = await server.Run("analyze", "--workspace", dir, "--file", controller, "--root", root, "--output", served);
            Assert.True(code == 0, stderr);
            Assert.Contains(expectLog, stderr);
            Assert.Equal(0, await Sample.Analyze("--workspace", dir, "--file", controller, "--root", root, "--output", fresh));
            Assert.Equal(Normalize(fresh), Normalize(served));
        }

        await Check("0-first", "[INFO] loaded in");
        await Check("1-same", "reused the loaded solution");

        // 本体だけの変更: 差し替えで足りる（呼び出しが増える）
        var original = File.ReadAllText(service);
        File.WriteAllText(service, original.Replace("return _repository.FindById(id);", "Validate(\"a\", \"b@c\");\n        return _repository.FindById(id);"));
        await Check("2-body", "1 file(s) updated");
        Assert.Contains("UserService # Validate", File.ReadAllText(Path.Combine(dir, "build", "2-body-served.json")));

        // ファイルの追加: 読み直す
        var added = Path.Combine(dir, "src/Sample.Domain/Services/Audit.cs");
        File.WriteAllText(added, "namespace Sample.Domain.Services;\n\npublic static class Audit\n{\n    public static void Record(int id)\n    {\n    }\n}\n");
        File.WriteAllText(service, File.ReadAllText(service).Replace("Validate(\"a\", \"b@c\");", "Audit.Record(id);"));
        await Check("3-added", "reloading the solution: added");
        Assert.Contains("Audit # Record", File.ReadAllText(Path.Combine(dir, "build", "3-added-served.json")));

        // ファイルの削除と元に戻す: 読み直す
        File.Delete(added);
        File.WriteAllText(service, original);
        await Check("4-removed", "reloading the solution: removed");

        // プロジェクトファイルの変更: 読み直す
        var csproj = Path.Combine(dir, "src/Sample.Domain/Sample.Domain.csproj");
        File.WriteAllText(csproj, File.ReadAllText(csproj).Replace("<Nullable>enable</Nullable>", "<Nullable>enable</Nullable>\n    <LangVersion>latest</LangVersion>"));
        await Check("5-csproj", "reloading the solution: changed");
    }

    [Fact]
    public async Task OneBadRequestDoesNotStopTheServer()
    {
        var output = new StringWriter();
        await Cli.ServeAsync(new StringReader("not json\n{\"id\":2,\"args\":[\"resolve\",\"--file\",\"/nonexistent.cs\",\"--lines\",\"1\"]}\n"), output, new SolutionCache());
        var lines = output.ToString().Trim().Split('\n');
        Assert.Equal(2, lines.Length);
        Assert.Equal(1, (int)JsonNode.Parse(lines[0])!["code"]!);
        Assert.Equal(2, (int)JsonNode.Parse(lines[1])!["id"]!);
        Assert.Equal(1, (int)JsonNode.Parse(lines[1])!["code"]!);
    }
}
