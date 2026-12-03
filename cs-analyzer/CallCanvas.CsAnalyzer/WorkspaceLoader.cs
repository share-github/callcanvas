using System.Text.Json.Nodes;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.MSBuild;
using Microsoft.VisualStudio.SolutionPersistence.Serializer;

namespace CallCanvas.CsAnalyzer;

/// <summary>
/// 解析するソリューション / プロジェクト（.sln / .slnx / .slnf / .csproj）を決めて MSBuildWorkspace で読む。
/// 対象は SDK スタイルの .NET プロジェクト（restore 済み）。読めなければ AnalyzerException で終える（代わりの解析経路は持たない）。
/// ソリューションから読むのは、`dotnet build` / `dotnet restore` と同じく既定のソリューション構成でビルドするプロジェクト
/// （とそれが参照するプロジェクト）。構成でビルドしないプロジェクト（slnx の &lt;Build Project="false" /&gt;・sln の .Build.0 が無いもの）は
/// restore もされず、ソリューションのビルドの一部ではないので解析の対象にしない。
/// </summary>
public static class WorkspaceLoader
{
    /// <summary>
    /// 起点のファイルから上へ、ワークスペースの境界までで最も近い .sln / .slnx を探す。無ければ最も近い .csproj。
    /// 同じディレクトリに複数あればディレクトリ名と同じ名前のもの、無ければ名前順の先頭（どれを選んだかは呼び出し側がログに出す）
    /// </summary>
    public static string? FindProjectFile(string file, string workspace)
    {
        var boundary = Path.GetFullPath(workspace).TrimEnd(Path.DirectorySeparatorChar);
        var start = Directory.Exists(file) ? Path.GetFullPath(file) : Path.GetDirectoryName(Path.GetFullPath(file))!;
        return Nearest(start, boundary, "*.sln", "*.slnx") ?? Nearest(start, boundary, "*.csproj");
    }

    static string? Nearest(string start, string boundary, params string[] patterns)
    {
        for (var dir = start; dir != null; dir = Path.GetDirectoryName(dir))
        {
            var found = patterns.SelectMany(p => Directory.GetFiles(dir, p)).OrderBy(f => f, StringComparer.Ordinal).ToList();
            if (found.Count > 0)
            {
                var dirName = Path.GetFileName(dir);
                return found.FirstOrDefault(f => Path.GetFileNameWithoutExtension(f) == dirName) ?? found[0];
            }
            if (dir.TrimEnd(Path.DirectorySeparatorChar) == boundary || !dir.StartsWith(boundary, StringComparison.Ordinal)) break;
        }
        return null;
    }

    public static async Task<Solution> LoadAsync(string projectFile, Action<string> log)
    {
        var workspace = MSBuildWorkspace.Create();
        var failures = new List<string>();
        workspace.RegisterWorkspaceFailedHandler(e =>
        {
            if (e.Diagnostic.Kind == WorkspaceDiagnosticKind.Failure) failures.Add(e.Diagnostic.Message);
            log("[workspace] " + e.Diagnostic.Kind + ": " + e.Diagnostic.Message);
        });

        try
        {
            return await OpenAndCheckAsync(workspace, projectFile, failures, log);
        }
        catch (Exception e) when (e is not AnalyzerException)
        {
            // MSBuild（BuildHost）が起動できないなど。スタックトレースではなく、AI / 人が次の手を決められる 1 行にする
            throw new AnalyzerException(SdkNotFound.Describe(e, failures, projectFile)
                ?? "C# のプロジェクトを読み込めませんでした: " + projectFile + ": " + OneLine(e.Message));
        }
    }

    static string OneLine(string s) => string.Join(" / ", s.Split('\n').Select(l => l.Trim()).Where(l => l.Length > 0));

    static async Task<Solution> OpenAndCheckAsync(MSBuildWorkspace workspace, string projectFile, List<string> failures, Action<string> log)
    {
        Solution solution;
        if (projectFile.EndsWith(".csproj", StringComparison.OrdinalIgnoreCase))
        {
            var project = await workspace.OpenProjectAsync(projectFile);
            solution = project.Solution;
        }
        else
        {
            var scope = await BuildScopeAsync(projectFile);
            foreach (var skipped in scope.Skipped)
            {
                log($"[INFO] not built in the solution configuration {scope.Configuration} (not analyzed): {skipped}");
            }
            // MSBuildWorkspace はソリューションの全プロジェクトを読むので、ビルドするものだけをソリューションフィルタにして渡す
            // （ソリューションの読み方（SolutionDir 等）は元のソリューションのまま）
            var filterDir = Directory.CreateTempSubdirectory("callcanvas-cs-");
            try
            {
                var filter = Path.Combine(filterDir.FullName, "build.slnf");
                File.WriteAllText(filter, new JsonObject
                {
                    ["solution"] = new JsonObject
                    {
                        ["path"] = scope.Solution,
                        ["projects"] = new JsonArray(scope.Projects.Select(p => (JsonNode)p).ToArray()),
                    },
                }.ToJsonString());
                solution = await workspace.OpenSolutionAsync(filter);
            }
            finally
            {
                filterDir.Delete(recursive: true);
            }
        }

        // restore されていない（project.assets.json が無い）プロジェクトはパッケージの型が解決できず呼び出しが黙って抜けるので、エラーで終える。
        // MSBuild の設計時ビルドは assets が無くても失敗を報告しない。assets の場所は UseArtifactsOutput 等で変わるので、
        // 中間出力（obj/<構成>/<TFM>/x.dll・artifacts/obj/<名前>/<構成>/x.dll）から上へ探す
        // .NET Framework の旧形式の csproj（Sdk の無いもの）は、PackageReference を使っているときだけ assets を要る。
        // packages.config のものは packages/ に展開されているか（nuget restore 済みか）を見る
        var csharpProjects = solution.Projects.Where(p => p.Language == LanguageNames.CSharp).ToList();
        var notRestored = csharpProjects
            .Where(p => (p.FilePath == null || LegacyProject.NeedsAssets(p.FilePath)) && !HasAssetsFile(p))
            .Select(p => p.FilePath ?? p.Name)
            .Distinct()
            .ToList();
        if (notRestored.Count > 0)
        {
            throw new AnalyzerException(
                "restore されていないプロジェクトがあります。`dotnet restore " + projectFile + "` を実行してください"
                + "（Linux で restore できないプロジェクト（MAUI 等）を含むときは、それを除いた .slnf を csCallHierarchy.projectPath / --project に指定する）: "
                + string.Join(", ", notRestored));
        }
        var missingPackages = csharpProjects
            .Where(p => p.FilePath != null)
            .Select(p => p.FilePath!)
            .Distinct()
            .SelectMany(LegacyProject.MissingPackagesConfigPackages)
            .Distinct()
            .ToList();
        if (missingPackages.Count > 0)
        {
            throw new AnalyzerException(
                "packages.config のパッケージが展開されていません。`nuget restore " + projectFile + "`（または Visual Studio のパッケージの復元）を実行してください: "
                + string.Join(", ", missingPackages));
        }
        foreach (var legacy in csharpProjects.Where(p => p.FilePath != null && !LegacyProject.IsSdkStyle(p.FilePath)).Select(p => p.FilePath!).Distinct())
        {
            log("[INFO] .NET Framework (non-SDK) project: " + legacy);
        }

        var csharp = solution.Projects.Where(p => p.Language == LanguageNames.CSharp).ToList();
        if (csharp.Count == 0 || csharp.All(p => !p.Documents.Any()))
        {
            throw new AnalyzerException(SdkNotFound.Describe(null, failures, projectFile)
                ?? "C# のプロジェクトを読み込めませんでした: " + projectFile
                + (failures.Count > 0 ? " (" + OneLine(string.Join("; ", failures)) + ")" : ""));
        }
        return solution;
    }

    /// <summary>読むソリューション・既定の構成でビルドするプロジェクト（ソリューションからの相対パス）・ビルドしないプロジェクト</summary>
    public sealed record BuildScope(string Solution, string Configuration, IReadOnlyList<string> Projects, IReadOnlyList<string> Skipped);

    /// <summary>
    /// .sln / .slnx / .slnf のうち、既定のソリューション構成でビルドするプロジェクト。.slnf はフィルタに載っているものに絞る。
    /// 既定の構成は MSBuild（SolutionFile.GetDefaultConfigurationName / GetDefaultPlatformName）と同じ:
    /// 構成は Debug があれば Debug・無ければ先頭、プラットフォームは Mixed Platforms → Any CPU → 先頭
    /// </summary>
    public static async Task<BuildScope> BuildScopeAsync(string solutionOrFilter)
    {
        var solutionPath = solutionOrFilter;
        HashSet<string>? filter = null;
        if (solutionOrFilter.EndsWith(".slnf", StringComparison.OrdinalIgnoreCase))
        {
            var node = JsonNode.Parse(File.ReadAllText(solutionOrFilter))?["solution"]
                ?? throw new AnalyzerException("ソリューションフィルタを読めません: " + solutionOrFilter);
            solutionPath = Path.GetFullPath(Path.Combine(Path.GetDirectoryName(solutionOrFilter)!, Normalize((string)node["path"]!)));
            filter = new HashSet<string>(
                (node["projects"]?.AsArray() ?? []).Select(p => Normalize((string)p!)), StringComparer.Ordinal);
        }

        var serializer = SolutionSerializers.GetSerializerByMoniker(solutionPath)
            ?? throw new AnalyzerException("ソリューションの形式を読めません: " + solutionPath);
        var model = await serializer.OpenAsync(solutionPath, CancellationToken.None);
        var buildType = model.BuildTypes.Contains("Debug") ? "Debug" : model.BuildTypes.FirstOrDefault() ?? "Debug";
        var platform = new[] { "Mixed Platforms", "Any CPU" }.FirstOrDefault(model.Platforms.Contains) ?? model.Platforms.FirstOrDefault() ?? "Any CPU";

        var projects = new List<string>();
        var skipped = new List<string>();
        foreach (var project in model.SolutionProjects)
        {
            var path = Normalize(project.FilePath);
            if (filter != null && !filter.Contains(path)) continue;
            (project.GetProjectConfiguration(buildType, platform).Build ? projects : skipped).Add(path);
        }
        return new BuildScope(solutionPath, buildType + "|" + platform, projects, skipped);
    }

    static string Normalize(string path) => path.Replace('\\', '/');

    static bool HasAssetsFile(Project project)
    {
        var assembly = project.CompilationOutputInfo.AssemblyPath;
        var projectDir = project.FilePath == null ? null : Path.GetDirectoryName(project.FilePath);
        var dir = assembly == null ? null : Path.GetDirectoryName(assembly);
        for (var i = 0; dir != null && i < 4; i++, dir = Path.GetDirectoryName(dir))
        {
            if (File.Exists(Path.Combine(dir, "project.assets.json"))) return true;
            if (dir == projectDir) break;
        }
        // 中間出力が分からないときは既定の場所
        return projectDir != null && File.Exists(Path.Combine(projectDir, "obj", "project.assets.json"));
    }
}

public class AnalyzerException(string message) : Exception(message);
