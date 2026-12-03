using System.Text.Json.Nodes;

namespace CallCanvas.CsAnalyzer.Tests;

/// <summary>定義へ移動の symbols / refs（ゴールデンの出力を使う）</summary>
public class SymbolRefTest
{
    static IEnumerable<JsonNode> GoldenOutputs() =>
        Directory.GetDirectories(Path.Combine(Sample.TestDir, "golden"))
            .Select(d => JsonNode.Parse(File.ReadAllText(Path.Combine(d, "expected.json")))!);

    [Fact]
    public void EveryRefPointsAtTheSimpleNameOfItsSymbolInTheSource()
    {
        var count = 0;
        foreach (var canvas in GoldenOutputs())
        {
            var symbols = canvas["symbols"]?.AsObject() ?? new JsonObject();
            foreach (var window in canvas["windows"]!.AsArray())
            {
                var lines = File.ReadAllLines(Sample.File((string)window!["filePath"]!));
                foreach (var r in window["refs"]?.AsArray() ?? [])
                {
                    var key = (string)r!["symbol"]!;
                    Assert.True(symbols.ContainsKey(key), "symbols に無い: " + key);
                    var line = lines[(int)r["line"]! - 1];
                    var text = line.Substring((int)r["col"]!, (int)r["len"]!);
                    // 型は "Ns.Outer.Inner"（`N 付きもある）の最後、フィールドは '#' の後
                    var name = key.Contains('#') ? key[(key.IndexOf('#') + 1)..] : key.Split('.').Last().Split('`')[0];
                    Assert.Equal(name, text);
                    // ウィンドウの行の中
                    Assert.InRange((int)r["line"]!, (int)window["startLine"]!, (int)window["endLine"]!);
                    count++;
                }
            }
            // symbols の宣言の行に名前がある
            foreach (var (key, entry) in symbols)
            {
                var name = key.Contains('#') ? key[(key.IndexOf('#') + 1)..] : key.Split('.').Last().Split('`')[0];
                var decl = File.ReadAllLines(Sample.File((string)entry!["filePath"]!))[(int)entry["line"]! - 1];
                Assert.Contains(name, decl);
            }
        }
        Assert.True(count > 50, "refs が少なすぎる: " + count);
    }

    [Fact]
    public void KindsOfSymbols()
    {
        var all = new Dictionary<string, JsonNode>();
        foreach (var canvas in GoldenOutputs())
        {
            foreach (var (key, entry) in canvas["symbols"]?.AsObject() ?? new JsonObject()) all[key] = entry!;
        }
        // 定数は値と static / final
        var max = all["Sample.Domain.Models.User#MaxNameLength"];
        Assert.Equal("50", (string)max["value"]!);
        Assert.True((bool)max["static"]! && (bool)max["final"]!);
        // enum のメンバー
        Assert.True((bool)all["Sample.Domain.Models.UserStatus#Active"]["enumConstant"]!);
        Assert.Equal("enum", (string)all["Sample.Domain.Models.UserStatus"]["typeKind"]!);
        // class・入れ子の型（キーは Outer.Inner、表示も Outer.Inner）
        Assert.Equal("class", (string)all["Sample.Domain.Models.User"]["typeKind"]!);
        Assert.Equal("ReportBuilder.Line", (string)all["Sample.Domain.Reports.ReportBuilder.Line"]["displayName"]!);
        // readonly のフィールド・get だけのプロパティは final、自動実装の get/set は final でない
        Assert.True((bool)all["Sample.Domain.Services.UserService#_repository"]["final"]!);
        Assert.True((bool)all["Sample.Domain.Models.User#DisplayName"]["final"]!);
        Assert.False((bool)all["Sample.Domain.Models.User#Email"]["final"]!);
        // ライブラリの型（string・Task 等）は出さない
        Assert.DoesNotContain(all.Keys, k => k.StartsWith("System."));
    }
}
