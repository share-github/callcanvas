using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace CallCanvas.CsAnalyzer;

/// <summary>
/// リポジトリの global.json が指定する .NET SDK が入っていなくて MSBuild（BuildHost）が起動できなかったとき、
/// 何が足りず何をすれば直るかを 1 行で返す（AI が読んで対処を決められるように。スタックトレースは出さない）。
/// 元のエラーは hostfxr の「A compatible .NET SDK was not found. Requested SDK version: x / global.json file: path」。
/// </summary>
public static partial class SdkNotFound
{
    const string Marker = "A compatible .NET SDK was not found";

    /// <summary>SDK が見つからない失敗なら案内の文、そうでなければ null</summary>
    public static string? Describe(Exception? error, IEnumerable<string> failures, string projectFile)
    {
        var text = string.Join("\n", failures) + "\n" + (error?.ToString() ?? "");
        if (!text.Contains(Marker, StringComparison.Ordinal)) return null;

        var globalJson = GlobalJsonPath().Match(text) is { Success: true } g ? g.Groups[1].Value.Trim() : FindGlobalJson(projectFile);
        var (version, rollForward) = ReadGlobalJson(globalJson);
        version ??= RequestedVersion().Match(text) is { Success: true } v ? v.Groups[1].Value.Trim() : null;
        rollForward ??= "latestPatch"; // version を書いたときの既定

        var band = version != null && Version.TryParse(version.Split('-')[0], out var parsed) ? $"{parsed.Major}.{parsed.Minor}" : null;
        var installed = InstalledSdks();
        return "このリポジトリの global.json が .NET SDK " + (version ?? "(版不明)") + "（rollForward: " + rollForward + "）を指定していて、"
            + "合う SDK が入っていないためプロジェクトを読み込めません。"
            + "対処: " + (band != null ? $".NET SDK {band} 系を追加で入れる（https://dotnet.microsoft.com/download/dotnet/{band}）" : "global.json の版の .NET SDK を追加で入れる")
            + "。今入っている .NET SDK は解析器が使うので消さない（複数の版は並べて入れられる）。"
            + "global.json: " + (globalJson ?? "(見つからない)")
            + "。入っている SDK: " + (installed.Count > 0 ? string.Join(", ", installed) : "(不明)");
    }

    static string? FindGlobalJson(string projectFile)
    {
        for (var dir = Path.GetDirectoryName(Path.GetFullPath(projectFile)); dir != null; dir = Path.GetDirectoryName(dir))
        {
            var candidate = Path.Combine(dir, "global.json");
            if (File.Exists(candidate)) return candidate;
        }
        return null;
    }

    static (string? Version, string? RollForward) ReadGlobalJson(string? path)
    {
        if (path == null || !File.Exists(path)) return (null, null);
        try
        {
            var sdk = JsonNode.Parse(File.ReadAllText(path), documentOptions: new JsonDocumentOptions
            {
                CommentHandling = JsonCommentHandling.Skip,
                AllowTrailingCommas = true,
            })?["sdk"];
            return ((string?)sdk?["version"], (string?)sdk?["rollForward"]);
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException or IOException)
        {
            return (null, null);
        }
    }

    /// <summary>
    /// 解析器を動かしている .NET の sdk/ にある版（dotnet --list-sdks と同じ場所）。
    /// ランタイムのディレクトリ（&lt;root&gt;/shared/Microsoft.NETCore.App/&lt;版&gt;/）から root を出す（dotnet 以外のホスト（テスト）でも同じ）
    /// </summary>
    static List<string> InstalledSdks()
    {
        try
        {
            var runtime = new DirectoryInfo(System.Runtime.InteropServices.RuntimeEnvironment.GetRuntimeDirectory().TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar));
            var root = runtime.Parent?.Parent?.Parent?.FullName;
            var sdkDir = root == null ? null : Path.Combine(root, "sdk");
            if (sdkDir == null || !Directory.Exists(sdkDir)) return [];
            return Directory.GetDirectories(sdkDir).Select(Path.GetFileName).OfType<string>()
                .Where(n => n.Length > 0 && char.IsDigit(n[0])).Order(StringComparer.Ordinal).ToList();
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            return [];
        }
    }

    [GeneratedRegex(@"global\.json file:\s*(.+?)\s*(?:\r|\n|$)")]
    private static partial Regex GlobalJsonPath();

    [GeneratedRegex(@"Requested SDK version:\s*(\S+)")]
    private static partial Regex RequestedVersion();
}
