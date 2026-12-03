using System.Text.Json.Nodes;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Text;

namespace CallCanvas.CsAnalyzer;

/// <summary>
/// 読み込んだソリューションから Roslyn で事実を取り出す（必要になったものだけ。インデックスの構築も同じものを使う）。
/// ソースにあるメンバーだけを辿る（ライブラリ・自動生成（obj/ 等）は出さない）。ラムダ・ローカル関数の中の呼び出しは外側のメンバーのもの。
/// interface / abstract / virtual のメンバーへの呼び出しはそのメンバーへ線を引き、宣言から実装（override）へも線を引く。
/// </summary>
public sealed class RoslynFacts : IFactSource
{
    readonly Solution _solution;
    readonly Dictionary<string, Document> _docByPath;
    readonly Dictionary<string, FileMembers> _members = new(StringComparer.Ordinal);
    readonly Dictionary<string, List<CallFact>> _calls = new(StringComparer.Ordinal);
    readonly Dictionary<string, List<RaiseFact>> _raises = new(StringComparer.Ordinal);
    readonly Dictionary<string, List<SubscribeFact>> _subscriptions = new(StringComparer.Ordinal);
    readonly Dictionary<string, List<SymbolRef>> _refs = new(StringComparer.Ordinal);
    readonly Dictionary<string, JsonObject> _symbols = new(StringComparer.Ordinal);

    sealed record FileMembers(List<Member> List, Dictionary<int, Member> BySpanStart, Dictionary<string, SyntaxNode> DeclById);

    public RoslynFacts(Solution solution)
    {
        _solution = solution;
        Documents = solution.Projects
            .Where(p => p.Language == LanguageNames.CSharp)
            .SelectMany(p => p.Documents)
            .Where(d => d.FilePath != null && IsSourcePath(d.FilePath))
            .GroupBy(d => d.FilePath!, StringComparer.Ordinal)
            .Select(g => g.First())
            .ToList();
        _docByPath = Documents.ToDictionary(d => d.FilePath!, StringComparer.Ordinal);
        Files = Documents.Select(d => d.FilePath!).ToList();
    }

    /// <summary>
    /// 解析対象の文書（同じファイルが複数の TargetFramework で読まれても 1 つ。obj/ bin/ の自動生成は除く）
    /// </summary>
    public IReadOnlyList<Document> Documents { get; }

    public IReadOnlyList<string> Files { get; }

    public Document? DocumentOf(string file) => _docByPath.GetValueOrDefault(file);

    static bool IsSourcePath(string path)
    {
        var parts = path.Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        return !parts.Contains("obj") && !parts.Contains("bin");
    }

    public async Task<IReadOnlyList<Member>> MembersAsync(string file) => (await FileMembersAsync(file))?.List ?? [];

    async Task<FileMembers?> FileMembersAsync(string file)
    {
        if (_members.TryGetValue(file, out var cached)) return cached;
        if (!_docByPath.TryGetValue(file, out var doc)) return null;
        var root = await doc.GetSyntaxRootAsync();
        var text = await doc.GetTextAsync();
        var result = new FileMembers([], [], new(StringComparer.Ordinal));
        var occurrences = new Dictionary<string, int>(StringComparer.Ordinal);
        foreach (var decl in root?.DescendantNodes().Where(HasWindow) ?? [])
        {
            var signature = Signatures.Of(decl);
            if (signature == null) continue;
            var n = occurrences.GetValueOrDefault(signature);
            occurrences[signature] = n + 1;
            var (start, end) = Signatures.WindowLines(decl, text);
            var spanStart = text.Lines.GetLinePosition(decl.Span.Start);
            var spanEnd = text.Lines.GetLinePosition(decl.Span.End);
            var member = new Member
            {
                Id = Member.MakeId(file, signature, n),
                Signature = signature,
                DisplayName = Signatures.DisplayName(decl),
                FilePath = file,
                StartLine = start,
                EndLine = end,
                NameLine = text.Lines.GetLineFromPosition(NameToken(decl).SpanStart).LineNumber + 1,
                Span = new SpanPosition(spanStart.Line + 1, spanStart.Character, spanEnd.Line + 1, spanEnd.Character),
            };
            result.List.Add(member);
            result.BySpanStart[decl.SpanStart] = member;
            result.DeclById[member.Id] = decl;
        }
        _members[file] = result;
        return result;
    }

    public async Task<Member?> MemberAsync(string id)
    {
        var file = id[..id.IndexOf('|')];
        return (await MembersAsync(file)).FirstOrDefault(m => m.Id == id);
    }

    /// <summary>
    /// ウィンドウにするか。メソッド・コンストラクタは本体が無くても（interface / abstract）出す。
    /// プロパティ / インデクサは本体のあるアクセサか式本体があるときだけ（自動実装プロパティはフィールドの読み書きと同じ）
    /// </summary>
    static bool HasWindow(SyntaxNode decl) => decl switch
    {
        BasePropertyDeclarationSyntax p => (p is PropertyDeclarationSyntax { ExpressionBody: not null })
            || (p is IndexerDeclarationSyntax { ExpressionBody: not null })
            || (p.AccessorList?.Accessors.Any(a => a.Body != null || a.ExpressionBody != null) ?? false),
        _ => Signatures.IsMemberDeclaration(decl)
    };

    static SyntaxToken NameToken(SyntaxNode decl) => decl switch
    {
        MethodDeclarationSyntax m => m.Identifier,
        ConstructorDeclarationSyntax c => c.Identifier,
        PropertyDeclarationSyntax p => p.Identifier,
        IndexerDeclarationSyntax i => i.ThisKeyword,
        _ => decl.GetFirstToken()
    };

    /// <summary>シンボルのメンバー（ソースにあり、ウィンドウになるものだけ）</summary>
    async Task<Member?> MemberOfSymbolAsync(ISymbol? symbol)
    {
        symbol = Normalize(symbol);
        if (symbol == null) return null;
        foreach (var reference in symbol.DeclaringSyntaxReferences)
        {
            var node = await reference.GetSyntaxAsync();
            if (node is AccessorDeclarationSyntax accessor) node = accessor.Parent!.Parent!;
            if (!Signatures.IsMemberDeclaration(node)) continue;
            var path = node.SyntaxTree.FilePath;
            if (path == null || !_docByPath.ContainsKey(path)) continue;
            var members = await FileMembersAsync(path);
            return members != null && members.BySpanStart.TryGetValue(node.SpanStart, out var m) ? m : null;
        }
        return null;
    }

    /// <summary>
    /// シンボルのソースでの宣言の位置（ファイル・名前のある行）。解析対象の文書に無ければ null。
    /// partial の型のように宣言が複数あればパスの順で先のもの（同じファイルなら先の宣言）
    /// </summary>
    public async Task<(string FilePath, int Line)?> SourceLocationAsync(ISymbol symbol)
    {
        (string, int)? best = null;
        foreach (var reference in symbol.DeclaringSyntaxReferences)
        {
            var node = await reference.GetSyntaxAsync();
            var path = node.SyntaxTree.FilePath;
            if (path == null || !_docByPath.ContainsKey(path)) continue;
            var line = SymbolRefs.DeclarationNameToken(node).GetLocation().GetLineSpan().StartLinePosition.Line + 1;
            if (best == null || string.CompareOrdinal(path, best.Value.Item1) < 0) best = (path, line);
        }
        return best;
    }

    static ISymbol? Normalize(ISymbol? symbol)
    {
        if (symbol is IMethodSymbol method)
        {
            method = method.ReducedFrom ?? method;
            method = method.OriginalDefinition;
            if (method.PartialImplementationPart != null) method = method.PartialImplementationPart;
            if (method.MethodKind is MethodKind.PropertyGet or MethodKind.PropertySet && method.AssociatedSymbol != null)
            {
                return method.AssociatedSymbol.OriginalDefinition;
            }
            if (method.MethodKind is MethodKind.LocalFunction or MethodKind.AnonymousFunction) return null;
            return method;
        }
        if (symbol is IPropertySymbol property) return property.OriginalDefinition;
        return null;
    }

    /// <summary>メンバーの中の呼び出し（ソースのメンバーへのものだけ。同じ行・同じ呼び出し先は先に実行される方）</summary>
    public async Task<IReadOnlyList<CallFact>> CallsAsync(Member from)
    {
        if (_calls.TryGetValue(from.Id, out var cached)) return cached;
        var doc = _docByPath[from.FilePath];
        var decl = (await FileMembersAsync(from.FilePath))!.DeclById[from.Id];
        var model = await doc.GetSemanticModelAsync() ?? throw new AnalyzerException("semantic model を作れません: " + from.FilePath);
        var text = await doc.GetTextAsync();
        var calls = new List<CallFact>();
        var raises = new List<RaiseFact>();

        async Task Add(ISymbol? symbol, SyntaxToken nameToken, SyntaxNode endNode)
        {
            var to = await MemberOfSymbolAsync(symbol);
            if (to == null) return;
            var line = text.Lines.GetLineFromPosition(nameToken.SpanStart).LineNumber + 1;
            var end = text.Lines.GetLinePosition(endNode.Span.End);
            var call = new CallFact(to.Id, line, end.Line + 1, end.Character);
            var same = calls.FindIndex(c => c.To == to.Id && c.CallLine == line);
            if (same < 0) calls.Add(call);
            else if ((call.CallEndLine, call.CallEndCol).CompareTo((calls[same].CallEndLine, calls[same].CallEndCol)) < 0) calls[same] = call;
        }

        foreach (var node in decl.DescendantNodes())
        {
            switch (node)
            {
                case InvocationExpressionSyntax inv:
                    if (IsNameOf(inv, model)) break;
                    var invoked = SymbolOf(model, inv);
                    if (invoked is IMethodSymbol { MethodKind: MethodKind.DelegateInvoke })
                    {
                        // イベント・デリゲートの発火: 呼び出し先はチャネルに登録されたハンドラ（FactGraph が全ファイルの登録から引く）
                        // 実装・override しているイベント（interface / 基底）のチャネルへの登録にも届く（IHardware.SensorAdded に登録し Hardware の中で発火する等）
                        foreach (var channel in RaisedChannelKeys(DelegateChannel(model, inv, decl)))
                        {
                            var at = text.Lines.GetLineFromPosition(InvokedName(inv.Expression).SpanStart).LineNumber + 1;
                            var raiseEnd = text.Lines.GetLinePosition(inv.Span.End);
                            if (!raises.Any(r => r.Channel == channel && r.CallLine == at)) raises.Add(new RaiseFact(channel, at, raiseEnd.Line + 1, raiseEnd.Character));
                        }
                        break;
                    }
                    await Add(invoked, InvokedName(inv.Expression), inv);
                    break;
                case BaseObjectCreationExpressionSyntax creation:
                    await Add(SymbolOf(model, creation), creation.NewKeyword, creation);
                    break;
                case ConstructorInitializerSyntax init:
                    await Add(SymbolOf(model, init), init.ThisOrBaseKeyword, init);
                    break;
                case ElementAccessExpressionSyntax element:
                    if (model.GetSymbolInfo(element).Symbol is IPropertySymbol { IsIndexer: true } indexer)
                        await Add(indexer, element.ArgumentList.OpenBracketToken, element);
                    break;
                case SimpleNameSyntax name:
                    if (IsInvocationTarget(name) || InsideNameOf(name, model)) break;
                    var symbol = model.GetSymbolInfo(name).Symbol;
                    if (symbol is IPropertySymbol)
                    {
                        await Add(symbol, name.Identifier, AccessExpression(name));
                    }
                    else if (symbol is IMethodSymbol { MethodKind: MethodKind.Ordinary or MethodKind.ReducedExtension })
                    {
                        // メソッドを値として渡す（Select(Describe) 等）: 受け取る呼び出しと同じ位置（その呼び出しの後）
                        var receiver = ReceivingCall(name);
                        await Add(symbol, name.Identifier, receiver ?? AccessExpression(name));
                    }
                    break;
            }
        }
        // 実行順（呼び出し式の終端の順。引数が先・チェーンは左から）に並べる
        calls = calls.OrderBy(c => c.CallEndLine).ThenBy(c => c.CallEndCol).ToList();
        _calls[from.Id] = calls;
        _raises[from.Id] = raises.OrderBy(r => r.CallEndLine).ThenBy(r => r.CallEndCol).ToList();
        return calls;
    }

    public async Task<IReadOnlyList<RaiseFact>> RaisesAsync(Member member)
    {
        if (!_raises.ContainsKey(member.Id)) await CallsAsync(member);
        return _raises[member.Id];
    }

    /// <summary>チャネル（イベント・デリゲート型のフィールド / プロパティ）のシンボル。チャネルでなければ null</summary>
    static ISymbol? ChannelSymbol(ISymbol? symbol) => symbol switch
    {
        IEventSymbol e => e.OriginalDefinition,
        IFieldSymbol { Type.TypeKind: TypeKind.Delegate } f => f.OriginalDefinition,
        IPropertySymbol { Type.TypeKind: TypeKind.Delegate, IsIndexer: false } p => p.OriginalDefinition,
        _ => null,
    };

    /// <summary>チャネルのキー `型#名前`（型は SymbolRefs と同じキー）。インスタンスは区別しない（override と同じく型の上で決まる候補）</summary>
    static string? ChannelKey(ISymbol? channel) =>
        channel?.ContainingType is { } type && SymbolRefs.KeyOf(type.OriginalDefinition) is { } key ? key + "#" + channel.Name : null;

    /// <summary>
    /// 発火したチャネルのキー: そのもの・それが override している基底のイベント / プロパティ・それが実装している interface のメンバー
    /// （登録は宣言された型で書かれる: hardware.SensorAdded += … の hardware が IHardware なら IHardware#SensorAdded）
    /// </summary>
    static IEnumerable<string> RaisedChannelKeys(ISymbol? channel)
    {
        if (channel == null) yield break;
        var keys = new List<string>();
        void Add(ISymbol s) { if (ChannelKey(s.OriginalDefinition) is { } k && !keys.Contains(k)) keys.Add(k); }
        Add(channel);
        for (var o = channel switch { IEventSymbol e => (ISymbol?)e.OverriddenEvent, IPropertySymbol p => p.OverriddenProperty, _ => null };
             o != null;
             o = o switch { IEventSymbol e => e.OverriddenEvent, IPropertySymbol p => p.OverriddenProperty, _ => null })
        {
            Add(o);
        }
        if (channel.ContainingType is { } type)
        {
            foreach (var im in type.AllInterfaces.SelectMany(i => i.GetMembers(channel.Name)))
            {
                if (SymbolEqualityComparer.Default.Equals(type.FindImplementationForInterfaceMember(im)?.OriginalDefinition, channel.OriginalDefinition)) Add(im);
            }
        }
        foreach (var k in keys) yield return k;
    }

    /// <summary>
    /// 発火（デリゲートの Invoke）の対象のチャネル: `E(...)`・`E.Invoke(...)`・`E?.Invoke(...)`、
    /// .NET Framework 時代の `var handler = E; if (handler != null) handler(...)`（ローカルの初期化子がチャネルのとき）
    /// </summary>
    static ISymbol? DelegateChannel(SemanticModel model, InvocationExpressionSyntax inv, SyntaxNode member)
    {
        ExpressionSyntax? receiver = inv.Expression switch
        {
            MemberAccessExpressionSyntax { Name.Identifier.ValueText: "Invoke" } ma => ma.Expression,
            MemberBindingExpressionSyntax { Name.Identifier.ValueText: "Invoke" } =>
                inv.Ancestors().OfType<ConditionalAccessExpressionSyntax>().FirstOrDefault(ca => ca.WhenNotNull.Span.Contains(inv.Span))?.Expression,
            var e => e,
        };
        if (receiver == null) return null;
        var symbol = model.GetSymbolInfo(receiver).Symbol;
        if (symbol is ILocalSymbol local)
        {
            var declarator = member.DescendantNodes().OfType<VariableDeclaratorSyntax>()
                .FirstOrDefault(d => SymbolEqualityComparer.Default.Equals(model.GetDeclaredSymbol(d), local));
            symbol = declarator?.Initializer?.Value is { } init ? model.GetSymbolInfo(init).Symbol : null;
        }
        return ChannelSymbol(symbol);
    }

    /// <summary>
    /// ファイルの中のチャネルへの登録: `x.E += M`・`x.E += new EventHandler(M)`・`x.E = M`（オブジェクト初期化子も）・フィールド / プロパティの初期化子。
    /// ハンドラがソースのメソッドのものだけ（ラムダ・匿名メソッドは対象外: 中の呼び出しは外側のメンバーのものとして既に出る）
    /// </summary>
    public async Task<IReadOnlyList<SubscribeFact>> SubscriptionsAsync(string file)
    {
        if (_subscriptions.TryGetValue(file, out var cached)) return cached;
        var result = new List<SubscribeFact>();
        _subscriptions[file] = result;
        if (!_docByPath.TryGetValue(file, out var doc)) return result;
        var model = await doc.GetSemanticModelAsync();
        var root = await doc.GetSyntaxRootAsync();
        if (model == null || root == null) return result;

        async Task Add(ISymbol? target, string left, ExpressionSyntax value)
        {
            var channel = ChannelSymbol(target);
            if (ChannelKey(channel) is not { } key) return;
            if (HandlerMethod(model, value) is not { } method || await MemberOfSymbolAsync(method) is not { } handler) return;
            var label = string.Join("", left.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
            if (label.StartsWith("this.", StringComparison.Ordinal)) label = label["this.".Length..];
            var external = !channel!.DeclaringSyntaxReferences.Any(r => r.SyntaxTree.FilePath is { } p && _docByPath.ContainsKey(p));
            result.Add(new SubscribeFact(key, handler.Id, label, external));
        }

        foreach (var node in root.DescendantNodes())
        {
            switch (node)
            {
                case AssignmentExpressionSyntax a when a.IsKind(SyntaxKind.AddAssignmentExpression) || a.IsKind(SyntaxKind.SimpleAssignmentExpression):
                    await Add(model.GetSymbolInfo(a.Left).Symbol, a.Left.ToString(), a.Right);
                    break;
                case VariableDeclaratorSyntax { Initializer.Value: var init } v when v.Parent?.Parent is FieldDeclarationSyntax or EventFieldDeclarationSyntax:
                    await Add(model.GetDeclaredSymbol(v), v.Identifier.ValueText, init);
                    break;
                case PropertyDeclarationSyntax { Initializer.Value: var pinit } p:
                    await Add(model.GetDeclaredSymbol(p), p.Identifier.ValueText, pinit);
                    break;
            }
        }
        return result;
    }

    /// <summary>登録の右辺のメソッド: メソッドグループ（`M`・`this.M`・`obj.M`）か `new EventHandler(M)`（括弧・キャストは外す）</summary>
    static IMethodSymbol? HandlerMethod(SemanticModel model, ExpressionSyntax value)
    {
        while (true)
        {
            switch (value)
            {
                case ParenthesizedExpressionSyntax paren: value = paren.Expression; continue;
                case CastExpressionSyntax cast: value = cast.Expression; continue;
                case BaseObjectCreationExpressionSyntax { ArgumentList.Arguments: [var only] } creation
                    when model.GetTypeInfo(creation).Type?.TypeKind == TypeKind.Delegate:
                    value = only.Expression; continue;
            }
            break;
        }
        if (value is not (SimpleNameSyntax or MemberAccessExpressionSyntax)) return null;
        var symbol = SymbolOf(model, value);
        return symbol is IMethodSymbol { MethodKind: MethodKind.Ordinary or MethodKind.ReducedExtension } m ? m : null;
    }

    static ISymbol? SymbolOf(SemanticModel model, SyntaxNode node)
    {
        var info = model.GetSymbolInfo(node);
        if (info.Symbol != null) return info.Symbol;
        // オーバーロードを決められないときも候補が 1 つならそれ（restore 済みでも型の欠けで起きうる）
        return info.CandidateSymbols.Length == 1 ? info.CandidateSymbols[0] : null;
    }

    static SyntaxToken InvokedName(ExpressionSyntax expression) => expression switch
    {
        MemberAccessExpressionSyntax ma => ma.Name.Identifier,
        MemberBindingExpressionSyntax mb => mb.Name.Identifier,
        SimpleNameSyntax sn => sn.Identifier,
        _ => expression.GetLastToken()
    };

    /// <summary>呼び出しの対象の名前（Foo() の Foo・a.Foo() の Foo・a?.Foo() の Foo）。呼び出しとして別に数える</summary>
    static bool IsInvocationTarget(SimpleNameSyntax name)
    {
        SyntaxNode expr = name;
        if (name.Parent is MemberAccessExpressionSyntax ma && ma.Name == name) expr = ma;
        else if (name.Parent is MemberBindingExpressionSyntax mb && mb.Name == name) expr = mb;
        return expr.Parent is InvocationExpressionSyntax inv && inv.Expression == expr;
    }

    static SyntaxNode AccessExpression(SimpleNameSyntax name) =>
        name.Parent is MemberAccessExpressionSyntax ma && ma.Name == name ? ma
        : name.Parent is MemberBindingExpressionSyntax mb && mb.Name == name ? mb
        : name;

    static SyntaxNode? ReceivingCall(SimpleNameSyntax name)
    {
        var expr = AccessExpression(name);
        if (expr.Parent is ArgumentSyntax { Parent: ArgumentListSyntax { Parent: var call } }
            && call is InvocationExpressionSyntax or BaseObjectCreationExpressionSyntax)
        {
            return call;
        }
        return null;
    }

    static bool IsNameOf(InvocationExpressionSyntax inv, SemanticModel model) =>
        inv.Expression is IdentifierNameSyntax { Identifier.ValueText: "nameof" } && model.GetSymbolInfo(inv).Symbol == null;

    static bool InsideNameOf(SyntaxNode node, SemanticModel model) =>
        node.Ancestors().OfType<InvocationExpressionSyntax>().Any(inv => IsNameOf(inv, model));

    /// <summary>ファイルで宣言している型の、基底 / interface の宣言から実装（override・interface の実装。基底クラスにある実装も）への関係</summary>
    public async Task<IReadOnlyList<OverrideFact>> OverridesAsync(string file)
    {
        var result = new List<OverrideFact>();
        if (!_docByPath.TryGetValue(file, out var doc)) return result;
        var model = await doc.GetSemanticModelAsync();
        var root = await doc.GetSyntaxRootAsync();
        if (model == null || root == null) return result;

        async Task Add(ISymbol baseSymbol, ISymbol implSymbol)
        {
            var b = await MemberOfSymbolAsync(baseSymbol);
            var i = await MemberOfSymbolAsync(implSymbol);
            if (b != null && i != null && b != i) result.Add(new OverrideFact(b.Id, i.Id));
        }

        foreach (var typeDecl in root.DescendantNodes().OfType<TypeDeclarationSyntax>())
        {
            if (model.GetDeclaredSymbol(typeDecl) is not INamedTypeSymbol type) continue;
            foreach (var member in type.GetMembers())
            {
                if (!member.DeclaringSyntaxReferences.Any(r => r.SyntaxTree == typeDecl.SyntaxTree && typeDecl.Span.Contains(r.Span))) continue;
                switch (member)
                {
                    case IMethodSymbol { OverriddenMethod: { } overridden }:
                        await Add(overridden, member);
                        break;
                    case IPropertySymbol { OverriddenProperty: { } overriddenProperty }:
                        await Add(overriddenProperty, member);
                        break;
                }
                var explicitImpls = member switch
                {
                    IMethodSymbol m => m.ExplicitInterfaceImplementations.Cast<ISymbol>(),
                    IPropertySymbol p => p.ExplicitInterfaceImplementations,
                    _ => []
                };
                foreach (var im in explicitImpls) await Add(im, member);
            }
            // 暗黙の実装（基底クラスにある実装も含む）
            foreach (var iface in type.AllInterfaces)
            {
                foreach (var im in iface.GetMembers())
                {
                    var impl = type.FindImplementationForInterfaceMember(im);
                    if (impl != null) await Add(im, impl);
                }
            }
        }
        return result;
    }

    public async Task<IReadOnlyList<SymbolRef>?> FileRefsAsync(string file)
    {
        if (_refs.TryGetValue(file, out var cached)) return cached;
        if (!_docByPath.TryGetValue(file, out var doc)) return null;
        var root = await doc.GetSyntaxRootAsync();
        var refs = root == null ? [] : await SymbolRefs.CollectInAsync(doc, root, ResolveSymbolAsync);
        _refs[file] = refs;
        return refs;
    }

    /// <summary>参照先のシンボルのキー（ソースに無ければ null）。初めて見たら symbols に足す</summary>
    async Task<string?> ResolveSymbolAsync(ISymbol symbol)
    {
        var key = SymbolRefs.KeyOf(symbol);
        if (key == null) return null;
        if (_symbols.ContainsKey(key)) return key;
        var location = await SourceLocationAsync(symbol);
        if (location == null) return null;
        _symbols[key] = SymbolRefs.Entry(symbol, location.Value.FilePath, location.Value.Line);
        return key;
    }

    /// <summary>参照先のシンボル（FileRefsAsync で見つけたもの）</summary>
    public Task<JsonObject?> SymbolAsync(string key) => Task.FromResult(_symbols.GetValueOrDefault(key));

    public async Task<SourceText> TextAsync(string file) =>
        _docByPath.TryGetValue(file, out var doc) ? await doc.GetTextAsync() : SourceText.From(SourceFiles.ReadText(file));

    /// <summary>
    /// ファイルで宣言しているシンボル（symbols に出せるもの）の、このファイルでの宣言の位置の項目（インデックス用）。
    /// 宣言が複数のファイルにあるもの（partial の型）は、読むときにパスの順で先のものを採る（SourceLocationAsync と同じ）
    /// </summary>
    public async Task<List<(string Key, JsonObject Entry)>> DeclaredSymbolsAsync(string file)
    {
        var result = new List<(string, JsonObject)>();
        if (!_docByPath.TryGetValue(file, out var doc)) return result;
        var model = await doc.GetSemanticModelAsync();
        var root = await doc.GetSyntaxRootAsync();
        if (model == null || root == null) return result;
        var seen = new HashSet<string>(StringComparer.Ordinal);

        async Task Add(ISymbol symbol)
        {
            var key = SymbolRefs.KeyOf(symbol);
            if (key == null || seen.Contains(key)) return;
            foreach (var reference in symbol.DeclaringSyntaxReferences)
            {
                if (reference.SyntaxTree.FilePath != file) continue;
                var node = await reference.GetSyntaxAsync();
                var line = SymbolRefs.DeclarationNameToken(node).GetLocation().GetLineSpan().StartLinePosition.Line + 1;
                seen.Add(key);
                result.Add((key, SymbolRefs.Entry(symbol, file, line)));
                return;
            }
        }

        foreach (var decl in root.DescendantNodes().Where(n => n is BaseTypeDeclarationSyntax or DelegateDeclarationSyntax))
        {
            if (model.GetDeclaredSymbol(decl) is not INamedTypeSymbol type) continue;
            await Add(type.OriginalDefinition);
            foreach (var member in type.GetMembers().Where(m => m is IFieldSymbol or IPropertySymbol))
            {
                await Add(member.OriginalDefinition);
            }
        }
        return result;
    }
}
