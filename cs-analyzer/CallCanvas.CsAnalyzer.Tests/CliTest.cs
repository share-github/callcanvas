namespace CallCanvas.CsAnalyzer.Tests;

/// <summary>終了コード・プロジェクトの探し方・restore の前提</summary>
public class CliTest
{
    const string Controller = "src/Sample.Api/Controllers/UsersController.cs";

    [Fact]
    public async Task RootNotFoundExitsWith2AndWritesNothing()
    {
        Sample.EnsureRestored();
        var output = Sample.TempFile("out.json");
        var code = await Sample.Analyze("--workspace", Sample.Dir, "--file", Sample.File(Controller), "--root", "Nope#Missing()", "--output", output);
        Assert.Equal(2, code);
        Assert.False(File.Exists(output));
    }

    [Theory]
    [InlineData("0")]
    [InlineData("-2")]
    public async Task InvalidDepthIsAnError(string depth)
    {
        var output = Sample.TempFile("out.json");
        var code = await Sample.Analyze("--workspace", Sample.Dir, "--file", Sample.File(Controller),
            "--root", "Sample.Api.Controllers.UsersController#Get(int)", "--depth", depth, "--output", output);
        Assert.Equal(1, code);
        Assert.False(File.Exists(output));
    }

    [Fact]
    public void FindsNearestSolutionThenProject()
    {
        Assert.Equal(Path.Combine(Sample.Dir, "SampleDotnetApp.sln"), WorkspaceLoader.FindProjectFile(Sample.File(Controller), Sample.Dir));

        // sln が無ければ最も近い csproj。境界より上は見ない
        var dir = Path.GetDirectoryName(Sample.TempFile("x"))!;
        Directory.CreateDirectory(Path.Combine(dir, "app", "src"));
        File.WriteAllText(Path.Combine(dir, "app", "App.csproj"), "<Project Sdk=\"Microsoft.NET.Sdk\" />");
        File.WriteAllText(Path.Combine(dir, "app", "src", "A.cs"), "class A {}");
        Assert.Equal(Path.Combine(dir, "app", "App.csproj"), WorkspaceLoader.FindProjectFile(Path.Combine(dir, "app", "src", "A.cs"), Path.Combine(dir, "app")));
        Assert.Null(WorkspaceLoader.FindProjectFile(Path.Combine(dir, "app", "src", "A.cs"), Path.Combine(dir, "app", "src")));
    }

    [Fact]
    public async Task NotRestoredProjectIsAnError()
    {
        var dir = Path.GetDirectoryName(Sample.TempFile("x"))!;
        Directory.CreateDirectory(dir);
        File.WriteAllText(Path.Combine(dir, "App.csproj"), "<Project Sdk=\"Microsoft.NET.Sdk\"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>");
        File.WriteAllText(Path.Combine(dir, "A.cs"), "class A { void M() {} }");
        var output = Path.Combine(dir, "out.json");
        var code = await Sample.Analyze("--workspace", dir, "--file", Path.Combine(dir, "A.cs"), "--root", "A#M()", "--output", output);
        Assert.Equal(1, code);
        Assert.False(File.Exists(output));
    }

    /// <summary>
    /// global.json が入っていない .NET SDK を指定していると MSBuild が起動できない。スタックトレースではなく、
    /// 何が足りず何をすれば直るか（指定の版・入れる SDK・global.json の場所・入っている SDK）を [ERROR] の 1 行で出す
    /// （拡張・nvim ホスト・AI は [ERROR] の行だけを読む。常駐（serve）でも同じ）
    /// </summary>
    [Fact]
    public async Task MissingSdkPinnedByGlobalJsonIsOneActionableErrorLine()
    {
        var dir = Path.GetDirectoryName(Sample.TempFile("x"))!;
        Directory.CreateDirectory(dir);
        File.WriteAllText(Path.Combine(dir, "global.json"), "{ // 入っていない版\n \"sdk\": { \"version\": \"1.0.100\", \"rollForward\": \"disable\" } }");
        File.WriteAllText(Path.Combine(dir, "App.csproj"), "<Project Sdk=\"Microsoft.NET.Sdk\"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>");
        File.WriteAllText(Path.Combine(dir, "A.cs"), "class A { void M() {} }");
        var output = Path.Combine(dir, "out.json");
        string[][] commands =
        [
            ["analyze", "--workspace", dir, "--file", Path.Combine(dir, "A.cs"), "--root", "A#M()", "--output", output, "--index", "off"],
            ["build-index", "--workspace", dir, "--file", dir],
        ];
        foreach (var args in commands)
        {
            var stderr = new StringWriter();
            Assert.Equal(1, await new Cli(TextWriter.Null, stderr, null).RunAsync(args));
            AssertOneActionableLine(stderr.ToString(), dir);
        }
        Assert.False(File.Exists(output));

        // 常駐でも同じ 1 行
        var request = new System.Text.Json.Nodes.JsonObject { ["id"] = 1, ["args"] = new System.Text.Json.Nodes.JsonArray(commands[0].Select(a => (System.Text.Json.Nodes.JsonNode)a!).ToArray()) };
        var response = new StringWriter();
        await Cli.ServeAsync(new StringReader(request.ToJsonString() + "\n"), response, new SolutionCache());
        var reply = System.Text.Json.Nodes.JsonNode.Parse(response.ToString())!;
        Assert.Equal(1, (int)reply["code"]!);
        AssertOneActionableLine((string)reply["stderr"]!, dir);
    }

    static void AssertOneActionableLine(string stderr, string dir)
    {
        var errors = stderr.Split('\n').Where(l => l.StartsWith("[ERROR]")).ToList();
        var error = Assert.Single(errors);
        Assert.Contains("global.json が .NET SDK 1.0.100（rollForward: disable）を指定", error);
        Assert.Contains("https://dotnet.microsoft.com/download/dotnet/1.0", error);
        Assert.Contains("消さない", error);
        Assert.Contains(Path.Combine(dir, "global.json"), error);
        Assert.Contains("入っている SDK: 10.", error);
        Assert.DoesNotContain("   at ", error);
    }

    /// <summary>
    /// ソリューション構成でビルドしないプロジェクト（restore されない）があっても、ビルドするプロジェクトを解析できる
    /// （OrchardCore の slnx の &lt;Build Project="false" /&gt; のテスト用プロジェクトで踏んだ）
    /// </summary>
    [Theory]
    [InlineData("slnx")]
    [InlineData("sln")]
    public async Task ProjectsNotBuiltInTheSolutionConfigurationAreNotAnalyzed(string format)
    {
        var dir = Path.GetDirectoryName(Sample.TempFile("x"))!;
        foreach (var name in new[] { "App", "Excluded" })
        {
            Directory.CreateDirectory(Path.Combine(dir, name));
            File.WriteAllText(Path.Combine(dir, name, name + ".csproj"),
                "<Project Sdk=\"Microsoft.NET.Sdk\"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>");
            File.WriteAllText(Path.Combine(dir, name, name + ".cs"), "class " + name + " { void M() { N(); } void N() {} }");
        }
        Sample.Run("dotnet", $"new sln -n Both --format {format}", dir);
        var solution = Path.Combine(dir, "Both." + format);
        Sample.Run("dotnet", $"sln {solution} add App/App.csproj Excluded/Excluded.csproj", dir);
        File.WriteAllText(solution, format == "slnx"
            ? File.ReadAllText(solution).Replace("<Project Path=\"Excluded/Excluded.csproj\" />",
                "<Project Path=\"Excluded/Excluded.csproj\"><Build Project=\"false\" /></Project>")
            : string.Join("\n", File.ReadAllLines(solution).Where(l => !(l.Contains(ExcludedGuid(solution)) && l.Contains(".Build.0")))));
        Sample.Run("dotnet", $"restore {solution}", dir);
        Assert.False(File.Exists(Path.Combine(dir, "Excluded", "obj", "project.assets.json")));

        var scope = await WorkspaceLoader.BuildScopeAsync(solution);
        Assert.Equal(["App/App.csproj"], scope.Projects);
        Assert.Equal(["Excluded/Excluded.csproj"], scope.Skipped);

        var output = Path.Combine(dir, "out.json");
        var code = await Sample.Analyze("--workspace", dir, "--file", Path.Combine(dir, "App", "App.cs"), "--root", "App#M()", "--output", output);
        Assert.Equal(0, code);
        Assert.Equal(2, System.Text.Json.Nodes.JsonNode.Parse(File.ReadAllText(output))!["windows"]!.AsArray().Count);

        // .slnf はフィルタに載っていて、かつビルドするものだけ
        var filter = Path.Combine(dir, "Filter.slnf");
        File.WriteAllText(filter, $$$"""{"solution": {"path": "Both.{{{format}}}", "projects": ["App\\App.csproj", "Excluded\\Excluded.csproj"]}}""");
        Assert.Equal(["App/App.csproj"], (await WorkspaceLoader.BuildScopeAsync(filter)).Projects);
        File.WriteAllText(filter, $$$"""{"solution": {"path": "Both.{{{format}}}", "projects": ["Excluded\\Excluded.csproj"]}}""");
        Assert.Empty((await WorkspaceLoader.BuildScopeAsync(filter)).Projects);
    }

    static string ExcludedGuid(string sln) =>
        System.Text.RegularExpressions.Regex.Match(File.ReadAllText(sln), "\"Excluded\", \"[^\"]+\", \"(\\{[^}]+\\})\"").Groups[1].Value;
}
