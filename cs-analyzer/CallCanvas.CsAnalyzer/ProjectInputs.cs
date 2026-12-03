using Microsoft.CodeAnalysis;

namespace CallCanvas.CsAnalyzer;

/// <summary>ファイルの更新時刻とサイズ（無いファイルは (-1, -1)）</summary>
public readonly record struct Stamp(long Ticks, long Length)
{
    public static Stamp Of(string path)
    {
        var info = new FileInfo(path);
        return info.Exists ? new Stamp(info.LastWriteTimeUtc.Ticks, info.Length) : new Stamp(-1, -1);
    }
}

/// <summary>
/// 読み込んだソリューションの前提になるファイル（常駐の SolutionCache とインデックスが、読み直し・作り直しの判断に使う）:
///   - プロジェクトの入力（sln / slnx / slnf・csproj・Directory.Build.props / .targets・Directory.Packages.props・global.json・NuGet.Config・project.assets.json）
///   - プロジェクトのディレクトリの下の .cs（obj/ bin/ を除く。追加・削除を見る）
/// </summary>
public static class ProjectInputs
{
    static readonly string[] InputFileNames = ["Directory.Build.props", "Directory.Build.targets", "Directory.Packages.props", "global.json", "NuGet.Config", "nuget.config"];

    public static List<string> ProjectDirs(IEnumerable<Project> projects) =>
        projects.Where(p => p.FilePath != null).Select(p => Path.GetDirectoryName(p.FilePath!)!).Distinct().ToList();

    public static IEnumerable<string> InputFiles(string projectFile, List<Project> projects, List<string> projectDirs)
    {
        var files = new HashSet<string>(StringComparer.Ordinal) { projectFile };
        if (projectFile.EndsWith(".slnf", StringComparison.OrdinalIgnoreCase))
        {
            // ソリューションフィルタが指すソリューション
            try
            {
                var node = System.Text.Json.Nodes.JsonNode.Parse(File.ReadAllText(projectFile));
                var sln = (string?)node?["solution"]?["path"];
                if (sln != null) files.Add(Path.GetFullPath(Path.Combine(Path.GetDirectoryName(projectFile)!, sln.Replace('\\', Path.DirectorySeparatorChar))));
            }
            catch (System.Text.Json.JsonException)
            {
                // 読めなければ slnf 自身の変化だけを見る
            }
        }
        foreach (var p in projects)
        {
            if (p.FilePath != null)
            {
                files.Add(p.FilePath);
                // .NET Framework の旧形式のパッケージの一覧（無いものも「無い」で覚える）
                files.Add(Path.Combine(Path.GetDirectoryName(p.FilePath)!, "packages.config"));
            }
            var assets = AssetsFile(p);
            if (assets != null) files.Add(assets);
        }
        // Directory.Build.props 等はプロジェクトのディレクトリから上（ファイルシステムの根まで。MSBuild と同じ探し方）。無いものも「無い」で覚える
        var root = Path.GetDirectoryName(projectFile)!;
        foreach (var start in projectDirs.Append(root))
        {
            for (var dir = start; dir != null; dir = Path.GetDirectoryName(dir))
            {
                foreach (var name in InputFileNames) files.Add(Path.Combine(dir, name));
            }
        }
        return files;
    }

    static string? AssetsFile(Project project)
    {
        var assembly = project.CompilationOutputInfo.AssemblyPath;
        for (var dir = assembly == null ? null : Path.GetDirectoryName(assembly); dir != null; dir = Path.GetDirectoryName(dir))
        {
            var candidate = Path.Combine(dir, "project.assets.json");
            if (File.Exists(candidate)) return candidate;
        }
        return null;
    }

    public static HashSet<string> DiskSources(List<string> projectDirs)
    {
        var set = new HashSet<string>(StringComparer.Ordinal);
        foreach (var dir in projectDirs)
        {
            if (!Directory.Exists(dir)) continue;
            foreach (var f in Directory.EnumerateFiles(dir, "*.cs", SearchOption.AllDirectories))
            {
                var rel = Path.GetRelativePath(dir, f).Split(Path.DirectorySeparatorChar);
                if (rel.Contains("obj") || rel.Contains("bin")) continue;
                set.Add(f);
            }
        }
        return set;
    }

}
