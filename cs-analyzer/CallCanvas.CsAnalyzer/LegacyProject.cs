using System.Xml.Linq;

namespace CallCanvas.CsAnalyzer;

/// <summary>
/// .NET Framework の旧形式の csproj（Sdk の無い csproj。Visual Studio の WinForms / WPF / ASP.NET 等）の判定と restore の確認。
/// 旧形式は MSBuildWorkspace が Windows では .NET Framework の BuildHost（Visual Studio / Build Tools の MSBuild）で読む。
/// project.assets.json を作るのは PackageReference を使うときだけで、packages.config のパッケージは nuget restore が
/// ソリューションの packages/ に展開する（HintPath で参照する）。
/// </summary>
public static class LegacyProject
{
    /// <summary>SDK スタイルか（&lt;Project Sdk="..."&gt;・&lt;Sdk Name="..."/&gt;・&lt;Import Sdk="..."/&gt; のどれか）。読めなければ SDK スタイルとみなす</summary>
    public static bool IsSdkStyle(string csproj)
    {
        var root = Load(csproj)?.Root;
        if (root == null) return true;
        if (root.Attribute("Sdk") != null) return true;
        return root.Elements().Any(e => e.Name.LocalName == "Sdk")
            || root.Descendants().Any(e => e.Name.LocalName == "Import" && e.Attribute("Sdk") != null);
    }

    /// <summary>restore で project.assets.json ができるはずのプロジェクトか（SDK スタイル、または旧形式で PackageReference を持つもの）</summary>
    public static bool NeedsAssets(string csproj)
    {
        if (IsSdkStyle(csproj)) return true;
        var doc = Load(csproj);
        return doc != null && doc.Descendants().Any(e => e.Name.LocalName == "PackageReference");
    }

    /// <summary>旧形式で packages.config にあるのに packages/&lt;id&gt;.&lt;version&gt; が無いパッケージ（"id version"）</summary>
    public static IEnumerable<string> MissingPackagesConfigPackages(string csproj)
    {
        if (IsSdkStyle(csproj)) yield break;
        var projectDir = Path.GetDirectoryName(csproj)!;
        var config = Path.Combine(projectDir, "packages.config");
        var doc = File.Exists(config) ? Load(config) : null;
        if (doc == null) yield break;

        var packages = doc.Descendants().Where(e => e.Name.LocalName == "package")
            .Select(e => (Id: (string?)e.Attribute("id"), Version: (string?)e.Attribute("version")))
            .Where(p => p.Id != null && p.Version != null)
            .ToList();
        if (packages.Count == 0) yield break;

        // packages/ はソリューションのディレクトリ（nuget.config の repositoryPath で変えられる）。プロジェクトから上の packages/ を全部候補にする
        var roots = new List<string>();
        for (var dir = projectDir; dir != null; dir = Path.GetDirectoryName(dir))
        {
            var candidate = Path.Combine(dir, "packages");
            if (Directory.Exists(candidate)) roots.Add(candidate);
        }
        foreach (var (id, version) in packages)
        {
            var name = id + "." + version;
            if (!roots.Any(r => Directory.Exists(Path.Combine(r, name))
                    || Directory.Exists(Path.Combine(r, id!.ToLowerInvariant(), version!.ToLowerInvariant()))))
            {
                yield return id + " " + version;
            }
        }
    }

    static XDocument? Load(string path)
    {
        try
        {
            return XDocument.Load(path);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or System.Xml.XmlException)
        {
            return null;
        }
    }
}
