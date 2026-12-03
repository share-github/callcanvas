using System.Text.Json.Nodes;
using Microsoft.CodeAnalysis.Text;

namespace CallCanvas.CsAnalyzer;

/// <summary>
/// ウィンドウになるメンバー（メソッド・コンストラクタ・本体のあるプロパティ / インデクサ）。
/// Id は "絶対パス|シグネチャ|同じファイル・同じシグネチャの中の順番"（partial メソッドの宣言と実装は同じシグネチャになる）。
/// 行の位置を含めないので、ほかのファイルの編集・このファイルの別の場所の編集で変わらない（インデックスの呼び出し先の参照に使う）
/// </summary>
public sealed class Member
{
    public required string Id { get; init; }
    public required string Signature { get; init; }
    public required string DisplayName { get; init; }
    public required string FilePath { get; init; }
    /// <summary>ウィンドウの行範囲（直前のコメントを含む。1 始まり）</summary>
    public required int StartLine { get; init; }
    public required int EndLine { get; init; }
    /// <summary>宣言の名前の行（override の接続の位置）</summary>
    public required int NameLine { get; init; }
    /// <summary>宣言の範囲（コメントを含まない。行は 1 始まり・列は 0 始まり、終端は含まない）。ファイルの refs をメンバーのものに絞るのに使う</summary>
    public required SpanPosition Span { get; init; }

    public static string MakeId(string filePath, string signature, int occurrence) => filePath + "|" + signature + "|" + occurrence;
}

public readonly record struct SpanPosition(int StartLine, int StartCol, int EndLine, int EndCol)
{
    public bool Contains(int line, int col) =>
        (line, col).CompareTo((StartLine, StartCol)) >= 0 && (line, col).CompareTo((EndLine, EndCol)) < 0;
}

/// <summary>
/// 呼び出しの接続。Override は基底 / interface の宣言から実装へ（callEndCol 無し）。
/// Dispatch はイベント・デリゲートの発火から、そのチャネルに登録されたハンドラへ（実行時に呼ばれうるもの全部。override と同じ考え方）
/// </summary>
public sealed record Edge(Member From, Member To, int CallLine, int CallEndLine, int? CallEndCol, bool Override, bool Dispatch = false);

/// <summary>メンバーの中の呼び出し 1 つ（呼び出し先は Member.Id）。並びは実行順、同じ行・同じ呼び出し先は先に実行される方だけ</summary>
public sealed record CallFact(string To, int CallLine, int CallEndLine, int CallEndCol);

/// <summary>基底 / interface の宣言（Base）から実装（Impl）への関係。実装の型を宣言しているファイルの事実</summary>
public sealed record OverrideFact(string Base, string Impl);

/// <summary>
/// メンバーの中のイベント・デリゲートの発火（`Saved?.Invoke(...)`・`Saved(...)`・`var h = Saved; h(...)`）。
/// Channel はチャネル（イベント・デリゲート型のフィールド / プロパティ）のキー `型#名前`。位置は呼び出しと同じ定義
/// </summary>
public sealed record RaiseFact(string Channel, int CallLine, int CallEndLine, int CallEndCol);

/// <summary>
/// チャネルへのメソッドの登録（`x.Saved += Handler`・`+= new EventHandler(Handler)`・`Callback = Handler`・フィールドの初期化子）。
/// Handler は Member.Id、Label は登録の左辺（`this.` を除く。例 placeButton.Click）。
/// External はチャネルがソースの外（WinForms の Button.Click 等。発火はフレームワークの中なので、ハンドラは画面操作などの入口）
/// </summary>
public sealed record SubscribeFact(string Channel, string Handler, string Label, bool External);

/// <summary>
/// 呼び出しグラフの元になる事実。ファイルごとに: メンバー・メンバーの呼び出し・override の関係・参照（refs）・参照先のシンボル。
/// Roslyn でその場で取り出す（RoslynFacts）か、インデックスから読む（IndexFacts）かだけが違い、辿り方と出力（FactGraph 以降）は同じ
/// </summary>
public interface IFactSource
{
    /// <summary>解析対象のファイル（絶対パス）。順番は解析結果の並び（呼び出し元・override の順）を決める</summary>
    IReadOnlyList<string> Files { get; }
    /// <summary>ファイルのメンバー（宣言の順）。対象外のファイルは空</summary>
    Task<IReadOnlyList<Member>> MembersAsync(string file);
    Task<Member?> MemberAsync(string id);
    Task<IReadOnlyList<CallFact>> CallsAsync(Member member);
    /// <summary>ファイルの override の関係（重複は FactGraph がファイルの順に除く）</summary>
    Task<IReadOnlyList<OverrideFact>> OverridesAsync(string file);
    /// <summary>メンバーの中のイベント・デリゲートの発火（並びは実行順）</summary>
    Task<IReadOnlyList<RaiseFact>> RaisesAsync(Member member);
    /// <summary>ファイルの中のチャネルへの登録（ファイルの中の順）</summary>
    Task<IReadOnlyList<SubscribeFact>> SubscriptionsAsync(string file);
    /// <summary>ファイルの全体の参照（using ディレクティブの中を除く）。対象外のファイルは null</summary>
    Task<IReadOnlyList<SymbolRef>?> FileRefsAsync(string file);
    /// <summary>参照先のシンボル（Viewer README の symbols の 1 項目）。ソースに無ければ null</summary>
    Task<JsonObject?> SymbolAsync(string key);
    Task<SourceText> TextAsync(string file);
}

/// <summary>事実から辿る呼び出しグラフ（RoslynFacts と IndexFacts で共通）</summary>
public sealed class FactGraph(IFactSource source)
{
    public IFactSource Source => source;

    readonly Dictionary<string, List<Edge>> _calls = new();
    Dictionary<string, List<Edge>>? _callers;
    Dictionary<string, List<Edge>>? _overrides;
    Dictionary<string, List<SubscribeFact>>? _subscriptions;

    /// <summary>シグネチャのメンバー。file があればそのファイルを先に探す。見つからなければ null</summary>
    public async Task<Member?> FindBySignatureAsync(string signature, string? file)
    {
        IEnumerable<string> files = source.Files;
        if (file != null)
        {
            var full = Path.GetFullPath(file);
            files = files.Where(f => f == full).Concat(files.Where(f => f != full));
        }
        foreach (var f in files)
        {
            var found = (await source.MembersAsync(f)).FirstOrDefault(m => m.Signature == signature);
            if (found != null) return found;
        }
        return null;
    }

    /// <summary>
    /// メンバーからの呼び出し: 呼び出しと、イベント・デリゲートの発火からそのチャネルに登録されたハンドラ全部（Dispatch）。
    /// 並びは実行順、同じ行・同じ呼び出し先は先に実行される方だけ（呼び出しと同じ規則）
    /// </summary>
    public async Task<List<Edge>> CallsFromAsync(Member from)
    {
        if (_calls.TryGetValue(from.Id, out var cached)) return cached;
        var edges = new List<Edge>();
        foreach (var c in await source.CallsAsync(from))
        {
            var to = await source.MemberAsync(c.To);
            if (to != null) edges.Add(new Edge(from, to, c.CallLine, c.CallEndLine, c.CallEndCol, false));
        }
        var raises = await source.RaisesAsync(from);
        if (raises.Count > 0)
        {
            var subscriptions = await SubscriptionsAsync();
            foreach (var r in raises)
            {
                foreach (var s in subscriptions.GetValueOrDefault(r.Channel) ?? [])
                {
                    var to = await source.MemberAsync(s.Handler);
                    if (to == null) continue;
                    var edge = new Edge(from, to, r.CallLine, r.CallEndLine, r.CallEndCol, false, Dispatch: true);
                    var same = edges.FindIndex(e => e.To == to && e.CallLine == r.CallLine);
                    if (same < 0) edges.Add(edge);
                    else if ((edge.CallEndLine, edge.CallEndCol ?? 0).CompareTo((edges[same].CallEndLine, edges[same].CallEndCol ?? 0)) < 0) edges[same] = edge;
                }
            }
            // 実行順（安定ソートなので同じ位置は呼び出し → 登録の順）
            edges = edges.OrderBy(e => e.CallEndLine).ThenBy(e => e.CallEndCol).ToList();
        }
        _calls[from.Id] = edges;
        return edges;
    }

    /// <summary>
    /// チャネルごとの登録（全ファイル。ファイルの順・ファイルの中の順）。同じハンドラの登録が複数あっても残す
    /// （入口の印は左辺ごと: okButton.Click と applyButton.Click は同じチャネル Control#Click。線の重複は CallsFromAsync が除く）
    /// </summary>
    async Task<Dictionary<string, List<SubscribeFact>>> SubscriptionsAsync()
    {
        if (_subscriptions != null) return _subscriptions;
        var result = new Dictionary<string, List<SubscribeFact>>(StringComparer.Ordinal);
        foreach (var file in source.Files)
        {
            foreach (var s in await source.SubscriptionsAsync(file))
            {
                if (!result.TryGetValue(s.Channel, out var list)) result[s.Channel] = list = [];
                list.Add(s);
            }
        }
        return _subscriptions = result;
    }

    /// <summary>
    /// メンバーをハンドラとして登録しているソースの外のイベント（WinForms の placeButton.Click 等）の左辺。
    /// 発火はフレームワークの中なのでソースからは線を引けない。ウィンドウに入口の印（triggers）として出す
    /// </summary>
    public async Task<List<string>> TriggersOfAsync(Member member) =>
        (await SubscriptionsAsync()).Values.SelectMany(l => l)
            .Where(s => s.External && s.Handler == member.Id).Select(s => s.Label).Distinct().ToList();

    /// <summary>呼び出し元（全ファイルのメンバーの呼び出しを、ファイル・宣言・実行の順に逆引きする）</summary>
    public async Task<List<Edge>> CallersOfAsync(Member to)
    {
        if (_callers == null)
        {
            _callers = new();
            foreach (var file in source.Files)
            {
                foreach (var m in await source.MembersAsync(file))
                {
                    foreach (var e in await CallsFromAsync(m))
                    {
                        if (!_callers.TryGetValue(e.To.Id, out var list)) _callers[e.To.Id] = list = [];
                        list.Add(e);
                    }
                }
            }
        }
        return _callers.TryGetValue(to.Id, out var callers) ? callers : [];
    }

    /// <summary>基底 / interface の宣言から実装（override・interface の実装）への接続</summary>
    public async Task<List<Edge>> OverridesOfAsync(Member baseMember)
    {
        var overrides = await OverridesAsync();
        return overrides.TryGetValue(baseMember.Id, out var list) ? list : [];
    }

    /// <summary>実装から基底 / interface の宣言への逆引き（incoming 用。並びは宣言の初出の順）</summary>
    public async Task<List<Edge>> OverriddenByAsync(Member impl) =>
        (await OverridesAsync()).Values.SelectMany(l => l).Where(e => e.To == impl).ToList();

    async Task<Dictionary<string, List<Edge>>> OverridesAsync()
    {
        if (_overrides != null) return _overrides;
        var result = new Dictionary<string, List<Edge>>();
        var seen = new HashSet<(string, string)>();
        foreach (var file in source.Files)
        {
            foreach (var o in await source.OverridesAsync(file))
            {
                var b = await source.MemberAsync(o.Base);
                var i = await source.MemberAsync(o.Impl);
                if (b == null || i == null || b == i || !seen.Add((b.Id, i.Id))) continue;
                if (!result.TryGetValue(b.Id, out var list)) result[b.Id] = list = [];
                list.Add(new Edge(b, i, b.NameLine, b.NameLine, null, true));
            }
        }
        return _overrides = result;
    }

    /// <summary>メンバーの中の参照（ファイルの参照のうち宣言の範囲にあるもの）</summary>
    public async Task<List<SymbolRef>> RefsOfAsync(Member member) =>
        (await source.FileRefsAsync(member.FilePath) ?? []).Where(r => member.Span.Contains(r.Line, r.Col)).ToList();

    public async Task<string> CodeAsync(Member member) =>
        Signatures.Code(await source.TextAsync(member.FilePath), member.StartLine, member.EndLine);
}
