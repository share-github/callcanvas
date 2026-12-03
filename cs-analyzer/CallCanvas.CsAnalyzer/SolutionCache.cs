using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.Text;

namespace CallCanvas.CsAnalyzer;

/// <summary>
/// serve（常駐）で読み込んだソリューションを持ち回る。解析のたびにディスクと比べ、結果が読み直したときと同じになるようにする:
///   - 中身が変わった .cs（更新時刻・サイズ）だけ差し替える（Roslyn が変わっていないプロジェクトのコンパイルを使い回す）
///   - .cs の追加・削除（プロジェクトのディレクトリの下。obj/ bin/ を除く）、プロジェクトの入力
///     （sln / slnx / slnf・csproj・Directory.Build.props / .targets・Directory.Packages.props・global.json・project.assets.json）
///     の変化は読み直す
/// </summary>
public sealed class SolutionCache
{
    sealed class Entry
    {
        public required Solution Solution;
        public required Dictionary<string, Stamp> Documents;
        public required Dictionary<string, Stamp> Inputs;
        public required HashSet<string> DiskSources;
        public required List<string> ProjectDirs;
    }

    readonly Dictionary<string, Entry> _entries = new(StringComparer.Ordinal);
    readonly Dictionary<string, IndexFacts> _indexes = new(StringComparer.Ordinal);

    /// <summary>インデックスの世代ごとに読んだもの（世代が変われば読み直す）</summary>
    public IndexFacts IndexFacts(CallIndex index, string generation, System.Text.Json.Nodes.JsonObject meta)
    {
        if (_indexes.TryGetValue(index.Dir, out var cached) && cached.Generation == generation) return cached;
        var facts = new IndexFacts(index, generation, meta);
        _indexes[index.Dir] = facts;
        return facts;
    }

    public async Task<Solution> GetAsync(string projectFile, Action<string> log)
    {
        if (_entries.TryGetValue(projectFile, out var entry))
        {
            var reason = ReloadReason(entry);
            if (reason == null)
            {
                var updated = Refresh(entry, log);
                log(updated == 0 ? "[INFO] reused the loaded solution" : $"[INFO] reused the loaded solution ({updated} file(s) updated)");
                return entry.Solution;
            }
            log("[INFO] reloading the solution: " + reason);
            _entries.Remove(projectFile);
        }
        var solution = await WorkspaceLoader.LoadAsync(projectFile, log);
        _entries[projectFile] = Snapshot(projectFile, solution);
        return solution;
    }

    static Entry Snapshot(string projectFile, Solution solution)
    {
        var projects = solution.Projects.Where(p => p.Language == LanguageNames.CSharp).ToList();
        var projectDirs = ProjectInputs.ProjectDirs(projects);
        var documents = new Dictionary<string, Stamp>(StringComparer.Ordinal);
        foreach (var d in projects.SelectMany(p => p.Documents))
        {
            if (d.FilePath != null && File.Exists(d.FilePath)) documents[d.FilePath] = Stamp.Of(d.FilePath);
        }
        return new Entry
        {
            Solution = solution,
            Documents = documents,
            Inputs = ProjectInputs.InputFiles(projectFile, projects, projectDirs).ToDictionary(f => f, Stamp.Of, StringComparer.Ordinal),
            DiskSources = ProjectInputs.DiskSources(projectDirs),
            ProjectDirs = projectDirs,
        };
    }

    /// <summary>読み直しが要るか（要らなければ null）</summary>
    static string? ReloadReason(Entry entry)
    {
        foreach (var (file, stamp) in entry.Inputs)
        {
            if (Stamp.Of(file) != stamp) return "changed " + file;
        }
        var disk = ProjectInputs.DiskSources(entry.ProjectDirs);
        if (!disk.SetEquals(entry.DiskSources))
        {
            var added = disk.Except(entry.DiskSources).FirstOrDefault();
            return added != null ? "added " + added : "removed " + entry.DiskSources.Except(disk).First();
        }
        return null;
    }

    /// <summary>中身が変わった .cs を差し替える。差し替えた数</summary>
    static int Refresh(Entry entry, Action<string> log)
    {
        var updated = 0;
        foreach (var (path, stamp) in entry.Documents.ToList())
        {
            var now = Stamp.Of(path);
            if (now == stamp) continue;
            var text = SourceText.From(SourceFiles.ReadText(path), System.Text.Encoding.UTF8);
            foreach (var id in entry.Solution.GetDocumentIdsWithFilePath(path))
            {
                entry.Solution = entry.Solution.WithDocumentText(id, text);
            }
            entry.Documents[path] = now;
            updated++;
        }
        return updated;
    }

}
