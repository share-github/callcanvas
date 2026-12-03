using System.Text.Json.Nodes;

namespace CallCanvas.CsAnalyzer.Tests;

/// <summary>file-deps（ファイル単位の表示）: 型参照の宣言が別の入力ファイルにあれば線、using は見ない、入力の順のウィンドウ</summary>
public class FileDepsTest
{
    static readonly string[] Files =
    [
        "src/Sample.Api/Controllers/UsersController.cs",
        "src/Sample.Domain/Services/IUserService.cs",
        "src/Sample.Domain/Services/UserService.cs",
        "src/Sample.Domain/Services/UserService.Validation.cs",
        "src/Sample.Domain/Models/User.cs",
        "src/Sample.Domain/Repositories/IUserRepository.cs",
        "src/Sample.Domain/Notifications/INotifier.cs",
        "src/Sample.Domain/Notifications/EmailNotifier.cs",
        "src/Sample.Domain/Notifications/NotifierBase.cs",
    ];

    static async Task<JsonNode> Run(string[] files, SolutionCache? cache = null)
    {
        Sample.EnsureRestored();
        var output = Sample.TempFile("deps.json");
        var args = new[] { "file-deps", "--workspace", Sample.Dir, "--files", new JsonArray(files.Select(f => (JsonNode)f).ToArray()).ToJsonString(), "--output", output };
        Assert.Equal(0, await Cli.RunConsoleAsync(args, cache));
        return JsonNode.Parse(File.ReadAllText(output))!;
    }

    static List<string> Deps(JsonNode result)
    {
        var name = result["windows"]!.AsArray().ToDictionary(w => (string)w!["id"]!, w => (string)w!["displayName"]!);
        return result["fileDeps"]!.AsArray()
            .Select(d => $"{name[(string)d!["from"]!]} -> {name[(string)d["to"]!]} {d["lines"]!.ToJsonString()}")
            .ToList();
    }

    [Fact]
    public async Task WrittenTypeReferencesBecomeLines()
    {
        var result = await Run(Files);
        Assert.Equal(
        [
            "UsersController.cs -> IUserService.cs [12,14]",            // フィールドの型・コンストラクタ引数（注入）
            "UsersController.cs -> User.cs [23,34,48]",
            "IUserService.cs -> User.cs [7,9,11]",
            "UserService.cs -> IUserService.cs [7]",                    // implements
            "UserService.cs -> User.cs [18,23,26,32,37,39]",
            "UserService.cs -> IUserRepository.cs [9,12]",              // using（3 行目）は線の根拠にしない
            "UserService.cs -> INotifier.cs [10,12]",
            "UserService.Validation.cs -> User.cs [10]",                // partial の別ファイルも自分の参照で
            "IUserRepository.cs -> User.cs [7,9,11]",
            "EmailNotifier.cs -> NotifierBase.cs [3]",                  // 基底クラス
            "NotifierBase.cs -> INotifier.cs [3]",
        ], Deps(result));
        // ウィンドウは入力の順・全文・file
        var windows = result["windows"]!.AsArray();
        Assert.Equal(Files, windows.Select(w => (string)w!["filePath"]!).ToArray());
        Assert.All(windows, w => Assert.Equal("file", (string)w!["windowType"]!));
        Assert.Equal(File.ReadAllText(Sample.File(Files[0])).TrimEnd('\n'), (string)windows[0]!["code"]!);
    }

    [Fact]
    public async Task FilesOutsideTheInputGetNoLineButKeepTheirDeclaration()
    {
        var result = await Run(["src/Sample.Api/Controllers/UsersController.cs"]);
        Assert.Empty(result["fileDeps"]!.AsArray());
        // 定義へ移動は効く（入力に無いファイルの宣言も symbols に出す）
        Assert.Equal("src/Sample.Domain/Services/IUserService.cs", (string)result["symbols"]!["Sample.Domain.Services.IUserService"]!["filePath"]!);
    }

    [Fact]
    public async Task SameResultThroughTheServeCache()
    {
        var cache = new SolutionCache();
        var first = await Run(Files, cache);
        var second = await Run(Files, cache);
        Assert.Equal(first.ToJsonString(), second.ToJsonString());
        Assert.Equal((await Run(Files)).ToJsonString(), second.ToJsonString());
    }
}
