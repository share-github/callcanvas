using System.Diagnostics;

namespace CallCanvas.CsAnalyzer.Tests;

/// <summary>sample-project/sample-dotnet-app の場所と restore（テストの前提。restore されていなければ 1 回だけ行う）</summary>
public static class Sample
{
    public static readonly string RepoRoot = FindRepoRoot();
    public static readonly string Dir = Path.Combine(RepoRoot, "sample-project", "sample-dotnet-app");
    public static readonly string TestDir = Path.Combine(RepoRoot, "cs-analyzer", "CallCanvas.CsAnalyzer.Tests");

    static readonly Lazy<bool> Restored = new(() =>
    {
        Run("dotnet", "restore SampleDotnetApp.sln", Dir);
        // 拡張・nvim のテストが裏で作ったインデックスは消す（サンプルそのものを使うテストは読み込んだソリューションから解析する。インデックスは IndexTest が写しで見る）
        var index = Path.Combine(Dir, ".callcanvas-cache", "cs");
        if (Directory.Exists(index)) Directory.Delete(index, recursive: true);
        return true;
    });

    public static void EnsureRestored() => _ = Restored.Value;

    public static string File(string relative) => Path.Combine(Dir, relative);

    static string FindRepoRoot()
    {
        for (var dir = AppContext.BaseDirectory; dir != null; dir = Path.GetDirectoryName(dir))
        {
            if (Directory.Exists(Path.Combine(dir, "sample-project")) && Directory.Exists(Path.Combine(dir, "cs-analyzer"))) return dir;
        }
        throw new InvalidOperationException("repository root not found from " + AppContext.BaseDirectory);
    }

    public static void Run(string file, string args, string cwd)
    {
        var p = Process.Start(new ProcessStartInfo(file, args) { WorkingDirectory = cwd, RedirectStandardOutput = true, RedirectStandardError = true })!;
        var stdout = p.StandardOutput.ReadToEndAsync();
        var stderr = p.StandardError.ReadToEndAsync();
        p.WaitForExit();
        if (p.ExitCode != 0) throw new InvalidOperationException($"{file} {args} failed: {stdout.Result}{stderr.Result}");
    }

    /// <summary>解析器を CLI と同じ引数で動かす（終了コードを返す）</summary>
    public static Task<int> Analyze(params string[] args) => Cli.RunConsoleAsync(["analyze", .. args]);

    public static string TempFile(string name) =>
        Path.Combine(Path.GetTempPath(), "callcanvas-cs-test-" + Guid.NewGuid().ToString("N"), name);

    /// <summary>サンプルのソースを写す（obj / bin / build / .callcanvas-cache は写さない）</summary>
    public static void CopySources(string from, string to)
    {
        foreach (var file in Directory.EnumerateFiles(from, "*", SearchOption.AllDirectories))
        {
            var rel = Path.GetRelativePath(from, file);
            var parts = rel.Split(Path.DirectorySeparatorChar);
            if (parts.Contains("obj") || parts.Contains("bin") || parts.Contains("build") || parts.Contains(".callcanvas-cache")) continue;
            var target = Path.Combine(to, rel);
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            System.IO.File.Copy(file, target);
        }
    }

    /// <summary>サンプルを一時ディレクトリへ写して restore する（書き換えるテスト用）</summary>
    public static string RestoredCopy()
    {
        var dir = Path.GetDirectoryName(TempFile("x"))!;
        CopySources(Dir, dir);
        Run("dotnet", "restore SampleDotnetApp.sln", dir);
        return dir;
    }
}
