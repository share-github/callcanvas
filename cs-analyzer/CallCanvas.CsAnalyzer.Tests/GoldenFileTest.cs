using System.Text.Json;
using System.Text.Json.Nodes;

namespace CallCanvas.CsAnalyzer.Tests;

/// <summary>
/// sample-dotnet-app の解析結果を golden/&lt;ケース&gt;/expected.json と比べる。
/// config.json: { description, file（サンプルからの相対）, root, direction?, depth? }。
/// 意図した変更のときは UPDATE_GOLDEN=1 dotnet test で expected.json を書き直す。
/// metadata.rootDir は実行環境の絶対パスなので "&lt;workspace&gt;" に置き換えて比べる。
/// </summary>
public class GoldenFileTest
{
    public static TheoryData<string> Cases()
    {
        var data = new TheoryData<string>();
        foreach (var dir in Directory.GetDirectories(Path.Combine(Sample.TestDir, "golden")).OrderBy(d => d, StringComparer.Ordinal))
        {
            data.Add(Path.GetFileName(dir));
        }
        return data;
    }

    [Theory]
    [MemberData(nameof(Cases))]
    public async Task MatchesExpected(string name)
    {
        Sample.EnsureRestored();
        var caseDir = Path.Combine(Sample.TestDir, "golden", name);
        var config = JsonNode.Parse(File.ReadAllText(Path.Combine(caseDir, "config.json")))!;
        var output = Sample.TempFile("out.json");
        var args = new List<string>
        {
            "--workspace", Sample.Dir,
            "--file", Sample.File((string)config["file"]!),
            "--root", (string)config["root"]!,
            "--output", output,
            // 読み込んだソリューションからの解析（インデックスからの解析が同じになることは IndexTest）
            "--index", "off",
        };
        if (config["direction"] is { } direction) args.AddRange(["--direction", (string)direction!]);
        if (config["depth"] is { } depth) args.AddRange(["--depth", ((int)depth).ToString()]);

        Assert.Equal(0, await Sample.Analyze([.. args]));

        var actual = JsonNode.Parse(File.ReadAllText(output))!;
        actual["metadata"]!["rootDir"] = "<workspace>";
        var actualText = actual.ToJsonString(CallCanvasWriter.Options) + "\n";
        var expectedPath = Path.Combine(caseDir, "expected.json");
        if (Environment.GetEnvironmentVariable("UPDATE_GOLDEN") == "1")
        {
            File.WriteAllText(expectedPath, actualText);
            return;
        }
        Assert.True(File.Exists(expectedPath), "expected.json がありません（UPDATE_GOLDEN=1 で作る）: " + expectedPath);
        Assert.Equal(File.ReadAllText(expectedPath), actualText);
    }
}
