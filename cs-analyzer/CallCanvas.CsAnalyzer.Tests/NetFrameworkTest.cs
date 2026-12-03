using System.Diagnostics;
using System.Text.Json.Nodes;

namespace CallCanvas.CsAnalyzer.Tests;

/// <summary>
/// .NET Framework の旧形式の csproj（sample-project/sample-netfx-winforms: WinForms のアプリ + クラスライブラリ、.NET Framework 4.8）。
/// 旧形式は MSBuildWorkspace が .NET Framework の BuildHost（Visual Studio / Build Tools の MSBuild）で読むので、
/// 読み込むテストは Windows で Visual Studio か Build Tools があるときだけ動かす（無ければスキップ）。判定の単体テストはどこでも動かす
/// </summary>
public class NetFrameworkTest
{
    static readonly string Dir = Path.Combine(Sample.RepoRoot, "sample-project", "sample-netfx-winforms");

    static string F(string relative) => Path.Combine(Dir, relative);

    [Fact]
    public void DetectsNonSdkProjects()
    {
        Assert.False(LegacyProject.IsSdkStyle(F("OrderApp/OrderApp.csproj")));
        Assert.False(LegacyProject.NeedsAssets(F("OrderApp/OrderApp.csproj")));
        Assert.True(LegacyProject.IsSdkStyle(Path.Combine(Sample.Dir, "src", "Sample.Api", "Sample.Api.csproj")));

        var dir = Path.GetDirectoryName(Sample.TempFile("x"))!;
        Directory.CreateDirectory(dir);
        var importSdk = Path.Combine(dir, "ImportSdk.csproj");
        File.WriteAllText(importSdk, "<Project><Import Project=\"Sdk.props\" Sdk=\"Microsoft.NET.Sdk\" /></Project>");
        Assert.True(LegacyProject.IsSdkStyle(importSdk));
        // 旧形式でも PackageReference を使うものは restore で project.assets.json ができる
        var legacyWithPackageReference = Path.Combine(dir, "Legacy.csproj");
        File.WriteAllText(legacyWithPackageReference,
            "<Project ToolsVersion=\"15.0\" xmlns=\"http://schemas.microsoft.com/developer/msbuild/2003\"><ItemGroup><PackageReference Include=\"Newtonsoft.Json\" Version=\"13.0.3\" /></ItemGroup></Project>");
        Assert.True(LegacyProject.NeedsAssets(legacyWithPackageReference));
    }

    [Fact]
    public void PackagesConfigMustBeExpandedUnderPackages()
    {
        var root = Path.GetDirectoryName(Sample.TempFile("x"))!;
        var project = Path.Combine(root, "App", "App.csproj");
        Directory.CreateDirectory(Path.GetDirectoryName(project)!);
        File.WriteAllText(project, "<Project ToolsVersion=\"15.0\" xmlns=\"http://schemas.microsoft.com/developer/msbuild/2003\" />");
        File.WriteAllText(Path.Combine(root, "App", "packages.config"),
            "<?xml version=\"1.0\" encoding=\"utf-8\"?><packages><package id=\"Newtonsoft.Json\" version=\"13.0.3\" targetFramework=\"net48\" /><package id=\"Dapper\" version=\"2.1.35\" targetFramework=\"net48\" /></packages>");

        Assert.Equal(["Newtonsoft.Json 13.0.3", "Dapper 2.1.35"], LegacyProject.MissingPackagesConfigPackages(project).ToList());

        // nuget restore はソリューションのディレクトリの packages/<id>.<version> に展開する
        Directory.CreateDirectory(Path.Combine(root, "packages", "Newtonsoft.Json.13.0.3"));
        Directory.CreateDirectory(Path.Combine(root, "packages", "Dapper.2.1.35"));
        Assert.Empty(LegacyProject.MissingPackagesConfigPackages(project));
    }

    [WindowsMsBuildFact]
    public async Task OutgoingCrossesProjectsAndInterfaces()
    {
        var json = await Analyze("OrderApp/Forms/MainForm.cs", "OrderApp.Forms.MainForm#placeButton_Click(object,EventArgs)", "outgoing", "off");
        Assert.Equal(
            [
                "MainForm # placeButton_Click -> OrderService # PlaceOrder",
                "MainForm # placeButton_Click -> MainForm # ShowTotal",
                "OrderService # PlaceOrder -> OrderService # Validate",
                "OrderService # PlaceOrder -> OrderService # NextId",
                "OrderService # PlaceOrder -> IOrderRepository # Save",
                "OrderService # PlaceOrder -> OrderService # OnOrderPlaced",
                "MainForm # ShowTotal -> OrderService # Quote",
                "MainForm # ShowTotal -> ReceiptFormatter # Format",
                "OrderService # NextId -> IOrderRepository # All",
                "IOrderRepository # Save -> InMemoryOrderRepository # Save",
                "OrderService # OnOrderPlaced -> OrderEventArgs # OrderEventArgs",
                "OrderService # OnOrderPlaced -> MainForm # OnOrderPlaced",
                "OrderService # OnOrderPlaced -> AuditLog # OnOrderPlaced",
                "OrderService # Quote -> IOrderRepository # Find",
                "OrderService # Quote -> PriceCalculator # Total",
                "ReceiptFormatter # Format -> ReceiptFormatter # Group",
                "IOrderRepository # All -> InMemoryOrderRepository # All",
                "AuditLog # OnOrderPlaced -> AuditLog # Write",
                "IOrderRepository # Find -> InMemoryOrderRepository # Find",
                "PriceCalculator # Total -> Order # Subtotal",
                "PriceCalculator # Total -> PriceCalculator # Discount",
                "PriceCalculator # Total -> PriceCalculator # Tax",
            ],
            Edges(json));
    }

    /// <summary>
    /// イベント: .NET Framework 時代の発火（var handler = OrderPlaced; handler(...)）から登録された 2 つのハンドラへ dispatch の接続。
    /// WinForms の Click（発火はフレームワークの中）に登録されたハンドラには入口の印（triggers）
    /// </summary>
    [WindowsMsBuildFact]
    public async Task EventsAreDispatchedAndFrameworkEventsMarkEntries()
    {
        var json = await Analyze("OrderApp/Forms/MainForm.cs", "OrderApp.Forms.MainForm#placeButton_Click(object,EventArgs)", "outgoing", "off");
        var windows = json["windows"]!.AsArray();
        var name = windows.ToDictionary(w => (string)w!["id"]!, w => (string)w!["displayName"]!);
        Assert.Equal(
            ["OrderService # OnOrderPlaced -> MainForm # OnOrderPlaced", "OrderService # OnOrderPlaced -> AuditLog # OnOrderPlaced"],
            json["connections"]!.AsArray().Where(c => (bool?)c!["dispatch"] == true)
                .Select(c => name[(string)c!["from"]!] + " -> " + name[(string)c["to"]!]).ToList());
        Assert.Equal(
            ["MainForm # placeButton_Click: placeButton.Click"],
            windows.Where(w => w!["triggers"] != null)
                .Select(w => (string)w!["displayName"]! + ": " + string.Join(", ", w["triggers"]!.AsArray().Select(t => (string)t!))).ToList());
    }

    /// <summary>購読者の呼び出し元: 登録した場所と、イベントの発火（dispatch）を通ってボタンのハンドラ・Main まで</summary>
    [WindowsMsBuildFact]
    public async Task IncomingThroughTheEventReachesMain()
    {
        var json = await Analyze("OrderCore/Services/AuditLog.cs", "OrderCore.Services.AuditLog#OnOrderPlaced(object,OrderEventArgs)", "incoming", "off");
        Assert.Equal(
            [
                "AuditLog # AuditLog -> AuditLog # OnOrderPlaced",
                "OrderService # OnOrderPlaced -> AuditLog # OnOrderPlaced",
                "Program # Main -> AuditLog # AuditLog",
                "OrderService # PlaceOrder -> OrderService # OnOrderPlaced",
                "MainForm # placeButton_Click -> OrderService # PlaceOrder",
                "MainForm # InitializeComponent -> MainForm # placeButton_Click",
                "MainForm # MainForm -> MainForm # InitializeComponent",
                "Program # Main -> MainForm # MainForm",
            ],
            Edges(json));
    }

    /// <summary>incoming はイベントハンドラから Designer の InitializeComponent（Click += ...）・フォームのコンストラクタ・Main まで上がる</summary>
    [WindowsMsBuildFact]
    public async Task IncomingReachesMainThroughTheDesigner()
    {
        var json = await Analyze("OrderCore/Services/PriceCalculator.cs", "OrderCore.Services.PriceCalculator#Tax(decimal)", "incoming", "off");
        Assert.Equal(
            [
                "PriceCalculator # Total -> PriceCalculator # Tax",
                "OrderService # Quote -> PriceCalculator # Total",
                "MainForm # ShowTotal -> OrderService # Quote",
                "MainForm # placeButton_Click -> MainForm # ShowTotal",
                "MainForm # InitializeComponent -> MainForm # placeButton_Click",
                "MainForm # MainForm -> MainForm # InitializeComponent",
                "Program # Main -> MainForm # MainForm",
            ],
            Edges(json));
        Assert.Contains(json["windows"]!.AsArray(), w => (string)w!["filePath"]! == "OrderApp/Forms/MainForm.Designer.cs");
    }

    [WindowsMsBuildFact]
    public async Task IndexGivesTheSameResult()
    {
        var copy = Path.GetDirectoryName(Sample.TempFile("x"))!;
        Sample.CopySources(Dir, copy);
        var withoutIndex = await Analyze("OrderApp/Forms/MainForm.cs", "OrderApp.Forms.MainForm#placeButton_Click(object,EventArgs)", "outgoing", "off", copy);
        Assert.Equal(0, await Cli.RunConsoleAsync(["build-index", "--workspace", copy, "--file", copy]));
        var withIndex = await Analyze("OrderApp/Forms/MainForm.cs", "OrderApp.Forms.MainForm#placeButton_Click(object,EventArgs)", "outgoing", "auto", copy);
        withoutIndex.Remove("metadata");
        withIndex.Remove("metadata");
        Assert.Equal(withoutIndex.ToJsonString(), withIndex.ToJsonString());
    }

    /// <summary>
    /// UTF-8 でないソース（ReceiptFormatter.cs は Shift_JIS）は Roslyn と同じくシステムの ANSI コードページで読む。
    /// インデックスから出したコードも読み込んだソリューションからと同じで、インデックスは「ディスクと違う」と判定され続けない
    /// （UTF-8 と決め打ちで読んでいたときは毎回ソリューションを読み直していた。Open Hardware Monitor の Latin-1 のソースで踏んだ）
    /// </summary>
    [WindowsMsBuildFact]
    public async Task NonUtf8SourceIsReadLikeRoslyn()
    {
        var copy = Path.GetDirectoryName(Sample.TempFile("x"))!;
        Sample.CopySources(Dir, copy);
        const string Root = "OrderCore.Services.ReceiptFormatter#Format(decimal)";
        var withoutIndex = await Analyze("OrderCore/Services/ReceiptFormatter.cs", Root, "outgoing", "off", copy);
        var code = (string)withoutIndex["windows"]![0]!["code"]!;
        if (SourceFiles.Fallback.CodePage == 932) Assert.Contains("\" 円（税込）\"", code);

        Assert.Equal(0, await Cli.RunConsoleAsync(["build-index", "--workspace", copy, "--file", copy]));
        var log = new StringWriter();
        var output = Path.Combine(copy, "out.json");
        Assert.Equal(0, await new Cli(TextWriter.Null, log, null).RunAsync(["analyze", "--workspace", copy,
            "--file", Path.Combine(copy, "OrderCore", "Services", "ReceiptFormatter.cs"), "--root", Root, "--output", output]));
        Assert.Contains("using the call index", log.ToString());
        Assert.DoesNotContain("out of date", log.ToString());
        var withIndex = JsonNode.Parse(File.ReadAllText(output))!.AsObject();
        withoutIndex.Remove("metadata");
        withIndex.Remove("metadata");
        Assert.Equal(withoutIndex.ToJsonString(), withIndex.ToJsonString());
    }

    [Fact]
    public void DecodesLikeRoslyn()
    {
        var text = "// 円\n";
        Assert.Equal(text, SourceFiles.Decode(System.Text.Encoding.UTF8.GetBytes(text)));
        Assert.Equal(text, SourceFiles.Decode([0xEF, 0xBB, 0xBF, .. System.Text.Encoding.UTF8.GetBytes(text)]));
        // UTF-8 として不正なバイト列は ANSI コードページ
        var latin = new byte[] { (byte)'M', 0xF6, (byte)'l' };
        Assert.Equal(SourceFiles.Fallback.GetString(latin), SourceFiles.Decode(latin));
    }

    static async Task<JsonObject> Analyze(string file, string root, string direction, string index, string? dir = null)
    {
        dir ??= Dir;
        var output = Sample.TempFile("out.json");
        Directory.CreateDirectory(Path.GetDirectoryName(output)!);
        var code = await Sample.Analyze("--workspace", dir, "--file", Path.Combine(dir, file), "--root", root,
            "--direction", direction, "--index", index, "--output", output);
        Assert.Equal(0, code);
        return JsonNode.Parse(File.ReadAllText(output))!.AsObject();
    }

    static List<string> Edges(JsonObject json)
    {
        var name = json["windows"]!.AsArray().ToDictionary(w => (string)w!["id"]!, w => (string)w!["displayName"]!);
        return json["connections"]!.AsArray().Select(c => name[(string)c!["from"]!] + " -> " + name[(string)c["to"]!]).ToList();
    }
}

/// <summary>Windows で Visual Studio / Build Tools（vswhere が MSBuild を見つける）があるときだけ動く Fact</summary>
public sealed class WindowsMsBuildFactAttribute : FactAttribute
{
    public WindowsMsBuildFactAttribute()
    {
        if (!OperatingSystem.IsWindows()) Skip = ".NET Framework の旧形式の csproj は Windows（Visual Studio / Build Tools の MSBuild）で読む";
        else if (!HasMsBuild.Value) Skip = "Visual Studio / Build Tools の MSBuild が見つからない（vswhere）";
    }

    static readonly Lazy<bool> HasMsBuild = new(() =>
    {
        var vswhere = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "Microsoft Visual Studio", "Installer", "vswhere.exe");
        if (!File.Exists(vswhere)) return false;
        var p = Process.Start(new ProcessStartInfo(vswhere, "-products * -requires Microsoft.Component.MSBuild -property installationPath")
        {
            RedirectStandardOutput = true,
        })!;
        var output = p.StandardOutput.ReadToEnd();
        p.WaitForExit();
        return p.ExitCode == 0 && output.Trim().Length > 0;
    });
}
