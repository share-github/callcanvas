using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace CallCanvas.CsAnalyzer;

/// <summary>
/// インデックスを作る・差分で更新する。最初の構築は「前のインデックスが空の差分更新」で、どちらも同じ経路。
///
/// 差分更新の結果は最初からの構築と同じになる（IndexTest）。インクリメンタルコンパイラ（Zinc の name hashing・JDT の参照の記録）と
/// Java のインデックス（IndexDeps）と同じ考え方で、ファイルごとに 使っている名前・依存している型（上位型込み）・宣言している API を持つ:
///   - 解析し直すファイル: 更新時刻かサイズが変わった・増えた・プロジェクトの指紋（コンパイルの設定・参照・アナライザー）が変わったプロジェクトのファイル
///   - その API を前と比べ、変わったものに応じてほかのファイルも解析し直す（増えたファイルの API が変わらなくなるまで繰り返す）:
///       型の追加・削除            → その単純名を使うファイル（と、削除ならその型に依存するファイル）
///       型の宣言（基底・修飾子等）・メンバーの変更 → その型に依存するファイル（依存は上位型込みなので、基底のメンバーの変更は派生に依存するファイルにも届く）
///       static クラスのメンバーの変更 → さらにその名前を使うファイル（拡張メソッドは型に依存せずに名前で見つかる）
///       名前空間の追加・削除（ソリューション全体で）→ その名前を使うファイル
///       global using・アセンブリ属性 → そのプロジェクトと、それを参照するプロジェクトの全ファイル
///   - source generator の生成コードは出力に出さないが、その API は同じように比べる（生成コードの変化がほかのファイルの解決を変える）
/// 本体だけの変更は API が変わらないので、そのファイルだけを解析し直す。
/// </summary>
public static class IndexBuilder
{
    public sealed record Summary(int Files, int Analyzed, int Removed);

    public static async Task<(IndexData Data, Summary Summary)> UpdateAsync(Solution solution, CallIndex index, IndexData? old, Action<string> log)
    {
        var facts = new RoslynFacts(solution);
        var projects = solution.Projects.Where(p => p.Language == LanguageNames.CSharp && p.FilePath != null)
            .GroupBy(p => p.FilePath!, StringComparer.Ordinal).Select(g => g.First()).ToList();

        var oldMeta = old?.Meta;
        var oldFiles = old?.Files.ToDictionary(f => f.Rel, StringComparer.Ordinal) ?? new Dictionary<string, FileRecord>(StringComparer.Ordinal);
        var oldStamps = oldMeta?["stamps"]?.AsObject() ?? new JsonObject();
        var oldProjects = oldMeta?["projects"]?.AsObject() ?? new JsonObject();
        var oldGenerated = oldMeta?["generated"]?.AsObject() ?? new JsonObject();

        var files = facts.Files.Select(index.Rel).ToList();
        var projectOf = facts.Files.ToDictionary(index.Rel, f => index.Rel(facts.DocumentOf(f)!.Project.FilePath!), StringComparer.Ordinal);

        // プロジェクトの指紋と参照
        var projectInfo = new JsonObject();
        var changedProjects = new HashSet<string>(StringComparer.Ordinal);
        var referencedBy = new Dictionary<string, HashSet<string>>(StringComparer.Ordinal);
        foreach (var p in projects)
        {
            var rel = index.Rel(p.FilePath!);
            var fingerprint = Fingerprint(p);
            var refs = p.ProjectReferences.Select(r => solution.GetProject(r.ProjectId)?.FilePath).Where(f => f != null).Select(f => index.Rel(f!)).Distinct().OrderBy(f => f, StringComparer.Ordinal).ToList();
            projectInfo[rel] = new JsonObject { ["fingerprint"] = fingerprint, ["refs"] = new JsonArray(refs.Select(r => (JsonNode)r).ToArray()) };
            if ((string?)oldProjects[rel]?["fingerprint"] != fingerprint)
            {
                changedProjects.Add(rel);
                if (oldProjects[rel] != null) log("[INFO] project settings changed (all its files are analyzed again): " + rel);
            }
            foreach (var r in refs)
            {
                if (!referencedBy.TryGetValue(r, out var set)) referencedBy[r] = set = new(StringComparer.Ordinal);
                set.Add(rel);
            }
        }

        var reasons = new Reasons(referencedBy);
        var stamps = new Dictionary<string, Stamp>(StringComparer.Ordinal);
        var records = new Dictionary<string, FileRecord>(StringComparer.Ordinal);
        var analyzed = new HashSet<string>(StringComparer.Ordinal);
        var worklist = new Queue<string>();
        foreach (var rel in files)
        {
            var stamp = Stamp.Of(index.Abs(rel));
            var unchanged = oldFiles.ContainsKey(rel) && oldStamps[rel] is { } s && CallIndex.ReadStamp(s) == stamp
                && !changedProjects.Contains(projectOf[rel]) && oldFiles[rel].Deps.Project == projectOf[rel];
            if (unchanged)
            {
                records[rel] = oldFiles[rel];
                stamps[rel] = stamp;
            }
            else worklist.Enqueue(rel);
        }
        var removed = oldFiles.Keys.Where(rel => !projectOf.ContainsKey(rel)).ToList();
        foreach (var rel in removed) reasons.Diff(oldFiles[rel].Deps.Api, FileApi.Empty, oldFiles[rel].Deps.Project);

        // 生成コードの API（プロジェクトごと）。解析し直したファイルのあるプロジェクトと指紋の変わったプロジェクトだけ作り直す
        var generated = new JsonObject();
        var generatedDone = new HashSet<string>(StringComparer.Ordinal);
        var removedProjects = oldGenerated.Select(kv => kv.Key).Where(k => projectInfo[k] == null).ToList();
        foreach (var rel in removedProjects) reasons.Diff(FileApi.FromJson(oldGenerated[rel]!.AsObject()), FileApi.Empty, rel);
        foreach (var (rel, api) in oldGenerated)
        {
            if (projectInfo[rel] != null) generated[rel] = api!.DeepClone();
        }

        while (true)
        {
            while (worklist.Count > 0)
            {
                var rel = worklist.Dequeue();
                if (!analyzed.Add(rel)) continue;
                var abs = index.Abs(rel);
                var record = await ExtractAsync(facts, index, abs, projectOf[rel]);
                reasons.Diff(oldFiles.TryGetValue(rel, out var before) ? before.Deps.Api : FileApi.Empty, record.Deps.Api, projectOf[rel]);
                records[rel] = record;
                // 解析した中身がいまのディスクと同じときだけ更新時刻を記録する（読み込みの後に書き換わったファイルは次の確認で解析し直す）。
                // 時刻を先に取るので、読んだ後に書き換わっても時刻が変わって見つかる
                var stamp = Stamp.Of(abs);
                var disk = File.Exists(abs) ? SourceFiles.ReadText(abs) : null;
                stamps[rel] = disk == (await facts.DocumentOf(abs)!.GetTextAsync()).ToString() ? stamp : new Stamp(-2, -2);
            }
            foreach (var p in projects)
            {
                var rel = index.Rel(p.FilePath!);
                if (generatedDone.Contains(rel)) continue;
                if (!changedProjects.Contains(rel) && !analyzed.Any(f => projectOf[f] == rel)) continue;
                generatedDone.Add(rel);
                var api = await GeneratedApiAsync(p);
                var before = oldGenerated[rel] is JsonObject o ? FileApi.FromJson(o) : FileApi.Empty;
                reasons.Diff(before, api, rel);
                generated[rel] = api.ToJson();
            }
            reasons.DiffNamespaces(
                oldFiles.Values.Select(f => f.Deps.Api).Concat(oldGenerated.Select(kv => FileApi.FromJson(kv.Value!.AsObject()))),
                files.Select(rel => records[rel].Deps.Api).Concat(generated.Select(kv => FileApi.FromJson(kv.Value!.AsObject()))));
            // 理由に当たるファイル（まだ解析し直していないもの）を足す
            foreach (var rel in files)
            {
                if (!analyzed.Contains(rel) && reasons.Affects(records[rel].Deps)) worklist.Enqueue(rel);
            }
            if (worklist.Count == 0) break;
        }

        var projectDirs = ProjectInputs.ProjectDirs(projects);
        var csharpProjects = solution.Projects.Where(p => p.Language == LanguageNames.CSharp).ToList();
        var meta = new JsonObject
        {
            ["projectFile"] = Path.GetFileName(index.ProjectFile),
            ["stamps"] = new JsonObject(files.Select(rel => KeyValuePair.Create(rel, (JsonNode?)CallIndex.WriteStamp(stamps[rel])))),
            ["inputs"] = new JsonObject(ProjectInputs.InputFiles(index.ProjectFile, csharpProjects, projectDirs).Distinct(StringComparer.Ordinal)
                .Select(f => KeyValuePair.Create(index.Rel(f), (JsonNode?)CallIndex.WriteStamp(Stamp.Of(f))))),
            ["projectDirs"] = new JsonArray(projectDirs.Select(d => (JsonNode)index.Rel(d)).ToArray()),
            ["disk"] = new JsonArray(ProjectInputs.DiskSources(projectDirs).OrderBy(f => f, StringComparer.Ordinal).Select(f => (JsonNode)index.Rel(f)).ToArray()),
            ["projects"] = projectInfo,
            ["generated"] = new JsonObject(generated.OrderBy(kv => kv.Key, StringComparer.Ordinal).Select(kv => KeyValuePair.Create(kv.Key, kv.Value?.DeepClone()))),
        };
        var data = new IndexData(meta, files.Select(rel => records[rel]).ToList());
        return (data, new Summary(files.Count, analyzed.Count, removed.Count));
    }

    /// <summary>解析し直す理由の集まり（Diff で足し、Affects で当たるファイルを見る）</summary>
    sealed class Reasons(Dictionary<string, HashSet<string>> referencedBy)
    {
        readonly HashSet<string> _names = new(StringComparer.Ordinal);
        readonly HashSet<string> _types = new(StringComparer.Ordinal);
        readonly HashSet<string> _projects = new(StringComparer.Ordinal);

        public void Diff(FileApi before, FileApi after, string project)
        {
            foreach (var key in before.Types.Keys.Union(after.Types.Keys))
            {
                before.Types.TryGetValue(key, out var b);
                after.Types.TryGetValue(key, out var a);
                if (b == null || a == null)
                {
                    _names.Add(SimpleName(key));
                    _types.Add(key);
                    continue;
                }
                if (b.Header != a.Header) _types.Add(key);
                if (!b.Members.SetEquals(a.Members))
                {
                    _types.Add(key);
                    if (b.IsStatic || a.IsStatic)
                    {
                        foreach (var m in b.Members.Except(a.Members).Concat(a.Members.Except(b.Members))) _names.Add(TypeApi.MemberName(m));
                    }
                }
            }
            if (!before.Globals.SetEquals(after.Globals)) AddProject(project);
        }

        /// <summary>
        /// ソリューション全体で現れた・消えた名前空間（"A.B.C" なら A・A.B・A.B.C を数える）の最後の名前を使うファイル。
        /// 名前空間はどこかのファイルが宣言していればあるので、ファイルごとではなく全体で比べる
        /// </summary>
        public void DiffNamespaces(IEnumerable<FileApi> before, IEnumerable<FileApi> after)
        {
            static HashSet<string> Prefixes(IEnumerable<FileApi> apis)
            {
                var set = new HashSet<string>(StringComparer.Ordinal);
                foreach (var ns in apis.SelectMany(a => a.Namespaces))
                {
                    var parts = ns.Split('.');
                    for (var i = 1; i <= parts.Length; i++) set.Add(string.Join(".", parts.Take(i)));
                }
                return set;
            }
            var b = Prefixes(before);
            var a = Prefixes(after);
            foreach (var ns in b.Except(a).Concat(a.Except(b))) _names.Add(ns.Split('.')[^1]);
        }

        void AddProject(string project)
        {
            if (!_projects.Add(project)) return;
            foreach (var r in referencedBy.GetValueOrDefault(project) ?? []) AddProject(r);
        }

        public bool Affects(FileDepsInfo deps) =>
            _projects.Contains(deps.Project) || deps.Types.Overlaps(_types) || deps.Names.Overlaps(_names);

        static string SimpleName(string typeKey)
        {
            var name = typeKey.Split('.')[^1];
            var tick = name.IndexOf('`');
            return tick < 0 ? name : name[..tick];
        }
    }

    /// <summary>1 ファイルの事実と依存情報を Roslyn で取り出す</summary>
    static async Task<FileRecord> ExtractAsync(RoslynFacts facts, CallIndex index, string file, string project)
    {
        var members = await facts.MembersAsync(file);
        var memberArray = new JsonArray();
        var callArray = new JsonArray();
        var raiseArray = new JsonArray();
        foreach (var m in members)
        {
            var occurrence = int.Parse(m.Id[(m.Id.LastIndexOf('|') + 1)..]);
            memberArray.Add(new JsonArray(m.Signature, occurrence, m.DisplayName, m.StartLine, m.EndLine, m.NameLine,
                m.Span.StartLine, m.Span.StartCol, m.Span.EndLine, m.Span.EndCol));
            callArray.Add(new JsonArray((await facts.CallsAsync(m))
                .Select(c => (JsonNode)new JsonArray(index.RelId(c.To), c.CallLine, c.CallEndLine, c.CallEndCol)).ToArray()));
            raiseArray.Add(new JsonArray((await facts.RaisesAsync(m))
                .Select(r => (JsonNode)new JsonArray(r.Channel, r.CallLine, r.CallEndLine, r.CallEndCol)).ToArray()));
        }
        var subscriptions = new JsonArray((await facts.SubscriptionsAsync(file))
            .Select(s => (JsonNode)new JsonArray(s.Channel, index.RelId(s.Handler), s.Label, s.External)).ToArray());
        var overrides = new JsonArray((await facts.OverridesAsync(file))
            .Select(o => (JsonNode)new JsonArray(index.RelId(o.Base), index.RelId(o.Impl))).ToArray());
        var symbols = new JsonArray();
        foreach (var (key, entry) in await facts.DeclaredSymbolsAsync(file))
        {
            entry["filePath"] = index.Rel((string)entry["filePath"]!);
            symbols.Add(new JsonArray(key, entry));
        }
        var factsLine = new JsonObject
        {
            ["f"] = index.Rel(file),
            ["m"] = memberArray,
            ["c"] = callArray,
            ["o"] = overrides,
            ["r"] = raiseArray,
            ["e"] = subscriptions,
            ["s"] = symbols,
        }.ToJsonString();
        var refs = new JsonArray((await facts.FileRefsAsync(file) ?? [])
            .Select(r => (JsonNode)new JsonArray(r.Line, r.Col, r.Len, r.Symbol)).ToArray()).ToJsonString();

        var doc = facts.DocumentOf(file)!;
        var model = (await doc.GetSemanticModelAsync())!;
        var root = (await doc.GetSyntaxRootAsync())!;
        var deps = new FileDepsInfo
        {
            Rel = index.Rel(file),
            Project = project,
            Names = UsedNames(root),
            Types = DependedTypes(root, model),
            Api = Api(root, model, members.ToLookup(m => m.Id, m => m)),
        };
        return new FileRecord { Rel = deps.Rel, Facts = factsLine, Refs = refs, Deps = deps };
    }

    /// <summary>ファイルに書かれている名前（識別子。属性の名前は Attribute を付けた名前も）</summary>
    static HashSet<string> UsedNames(SyntaxNode root)
    {
        var names = new HashSet<string>(StringComparer.Ordinal);
        foreach (var token in root.DescendantTokens())
        {
            if (token.IsKind(SyntaxKind.IdentifierToken)) names.Add(token.ValueText);
        }
        foreach (var attribute in root.DescendantNodes().OfType<AttributeSyntax>())
        {
            var name = attribute.Name switch
            {
                QualifiedNameSyntax q => q.Right.Identifier.ValueText,
                AliasQualifiedNameSyntax a => a.Name.Identifier.ValueText,
                SimpleNameSyntax s => s.Identifier.ValueText,
                _ => null,
            };
            if (name != null) names.Add(name + "Attribute");
        }
        return names;
    }

    /// <summary>
    /// ファイルの解決が依存しているソースの型（上位型込み）: 宣言している型の基底と interface、式・名前が解決したシンボルの宣言している型と
    /// シンボルの型（戻り値・フィールド / プロパティ / ローカル / 引数の型）、式の型（変換後も）
    /// </summary>
    static HashSet<string> DependedTypes(SyntaxNode root, SemanticModel model)
    {
        var types = new HashSet<string>(StringComparer.Ordinal);
        var seen = new HashSet<ITypeSymbol>(SymbolEqualityComparer.Default);

        void AddType(ITypeSymbol? type)
        {
            switch (type)
            {
                case null:
                    return;
                case IArrayTypeSymbol array:
                    AddType(array.ElementType);
                    return;
                case IPointerTypeSymbol pointer:
                    AddType(pointer.PointedAtType);
                    return;
                case INamedTypeSymbol named:
                    foreach (var arg in named.TypeArguments) AddType(arg);
                    var definition = named.OriginalDefinition;
                    if (!seen.Add(definition)) return;
                    if (definition.Locations.Any(l => l.IsInSource) && SymbolRefs.KeyOf(definition) is { } key) types.Add(key);
                    AddType(definition.ContainingType);
                    AddType(definition.BaseType);
                    foreach (var i in definition.Interfaces) AddType(i);
                    return;
            }
        }

        void AddSymbol(ISymbol? symbol)
        {
            switch (symbol)
            {
                case null:
                    return;
                case ITypeSymbol type:
                    AddType(type);
                    return;
                case IMethodSymbol method:
                    AddType(method.ContainingType);
                    AddType(method.ReturnType);
                    if (method.ReducedFrom != null) AddType(method.ReducedFrom.ContainingType);
                    foreach (var p in method.Parameters) AddType(p.Type);
                    return;
                case IFieldSymbol field:
                    AddType(field.ContainingType);
                    AddType(field.Type);
                    return;
                case IPropertySymbol property:
                    AddType(property.ContainingType);
                    AddType(property.Type);
                    return;
                case IEventSymbol e:
                    AddType(e.ContainingType);
                    AddType(e.Type);
                    return;
                case ILocalSymbol local:
                    AddType(local.Type);
                    return;
                case IParameterSymbol parameter:
                    AddType(parameter.Type);
                    return;
                case IAliasSymbol alias:
                    AddSymbol(alias.Target);
                    return;
            }
        }

        foreach (var node in root.DescendantNodes())
        {
            switch (node)
            {
                case BaseTypeDeclarationSyntax or DelegateDeclarationSyntax:
                    AddSymbol(model.GetDeclaredSymbol(node));
                    break;
                case ExpressionSyntax or ConstructorInitializerSyntax:
                    var info = model.GetSymbolInfo(node);
                    AddSymbol(info.Symbol);
                    foreach (var candidate in info.CandidateSymbols) AddSymbol(candidate);
                    if (node is ExpressionSyntax)
                    {
                        var typeInfo = model.GetTypeInfo(node);
                        AddType(typeInfo.Type);
                        AddType(typeInfo.ConvertedType);
                    }
                    break;
            }
        }
        return types;
    }

    static readonly SymbolDisplayFormat ApiFormat = new(
        globalNamespaceStyle: SymbolDisplayGlobalNamespaceStyle.Included,
        typeQualificationStyle: SymbolDisplayTypeQualificationStyle.NameAndContainingTypesAndNamespaces,
        genericsOptions: SymbolDisplayGenericsOptions.IncludeTypeParameters | SymbolDisplayGenericsOptions.IncludeTypeConstraints | SymbolDisplayGenericsOptions.IncludeVariance,
        memberOptions: SymbolDisplayMemberOptions.IncludeAccessibility | SymbolDisplayMemberOptions.IncludeModifiers | SymbolDisplayMemberOptions.IncludeParameters
            | SymbolDisplayMemberOptions.IncludeType | SymbolDisplayMemberOptions.IncludeRef | SymbolDisplayMemberOptions.IncludeExplicitInterface,
        kindOptions: SymbolDisplayKindOptions.IncludeMemberKeyword | SymbolDisplayKindOptions.IncludeTypeKeyword,
        propertyStyle: SymbolDisplayPropertyStyle.ShowReadWriteDescriptor,
        parameterOptions: SymbolDisplayParameterOptions.IncludeType | SymbolDisplayParameterOptions.IncludeName | SymbolDisplayParameterOptions.IncludeDefaultValue
            | SymbolDisplayParameterOptions.IncludeParamsRefOut | SymbolDisplayParameterOptions.IncludeExtensionThis | SymbolDisplayParameterOptions.IncludeOptionalBrackets,
        miscellaneousOptions: SymbolDisplayMiscellaneousOptions.IncludeNullableReferenceTypeModifier | SymbolDisplayMiscellaneousOptions.UseSpecialTypes);

    /// <summary>
    /// ファイルで宣言している API: 型ごとの宣言（種類・修飾子・型引数と制約・基底・interface）と、このファイルで宣言しているメンバー
    /// （暗黙のメンバーは型の最初の宣言のファイル）とウィンドウのメンバーの Id。名前空間・global using・アセンブリ / モジュールの属性
    /// </summary>
    static FileApi Api(SyntaxNode root, SemanticModel model, ILookup<string, Member>? windows)
    {
        var api = new FileApi();
        var tree = root.SyntaxTree;
        foreach (var decl in root.DescendantNodes().Where(n => n is BaseTypeDeclarationSyntax or DelegateDeclarationSyntax))
        {
            if (model.GetDeclaredSymbol(decl) is not INamedTypeSymbol type || SymbolRefs.KeyOf(type.OriginalDefinition) is not { } key) continue;
            if (!api.Types.TryGetValue(key, out var typeApi))
            {
                var header = new StringBuilder(type.ToDisplayString(ApiFormat));
                header.Append(" static=").Append(type.IsStatic).Append(" abstract=").Append(type.IsAbstract).Append(" sealed=").Append(type.IsSealed)
                    .Append(" access=").Append(type.DeclaredAccessibility).Append(" kind=").Append(type.TypeKind).Append(" record=").Append(type.IsRecord);
                header.Append(" : ").Append(type.BaseType?.ToDisplayString(ApiFormat));
                foreach (var i in type.Interfaces) header.Append(", ").Append(i.ToDisplayString(ApiFormat));
                if (type.EnumUnderlyingType != null) header.Append(" enum ").Append(type.EnumUnderlyingType.ToDisplayString(ApiFormat));
                if (type.DelegateInvokeMethod != null) header.Append(" invoke ").Append(type.DelegateInvokeMethod.ToDisplayString(ApiFormat));
                typeApi = new TypeApi(header.ToString(), type.IsStatic);
                api.Types[key] = typeApi;
            }
            var firstPart = type.DeclaringSyntaxReferences.FirstOrDefault()?.SyntaxTree == tree;
            foreach (var member in type.GetMembers())
            {
                var declaredHere = member.DeclaringSyntaxReferences.Any(r => r.SyntaxTree == tree && decl.Span.Contains(r.Span));
                var implicitHere = member.DeclaringSyntaxReferences.Length == 0 && firstPart
                    && type.DeclaringSyntaxReferences[0].Span == decl.Span;
                if (declaredHere || implicitHere) typeApi.Members.Add(TypeApi.Member(member.Name, member.ToDisplayString(ApiFormat)));
            }
        }
        if (windows != null)
        {
            // ウィンドウのメンバーの Id（構文のシグネチャ。ほかのファイルの呼び出しがこの Id で指す）は、その型の API に含める
            foreach (var decl in root.DescendantNodes().Where(Signatures.IsMemberDeclaration))
            {
                var typeDecl = decl.Ancestors().FirstOrDefault(a => a is BaseTypeDeclarationSyntax);
                if (typeDecl == null || model.GetDeclaredSymbol(typeDecl) is not INamedTypeSymbol type || SymbolRefs.KeyOf(type.OriginalDefinition) is not { } key) continue;
                var signature = Signatures.Of(decl);
                if (signature == null) continue;
                foreach (var m in windows.SelectMany(g => g).Where(m => m.Signature == signature)) api.Types[key].Members.Add(TypeApi.Member("#id", m.Id[(m.Id.IndexOf('|') + 1)..]));
            }
        }
        foreach (var ns in root.DescendantNodes().OfType<BaseNamespaceDeclarationSyntax>()) api.Namespaces.Add(ns.Name.ToString());
        foreach (var u in root.DescendantNodes().OfType<UsingDirectiveSyntax>().Where(u => u.GlobalKeyword != default)) api.Globals.Add(u.ToString());
        foreach (var a in root.DescendantNodes().OfType<AttributeListSyntax>().Where(a => a.Target != null && a.Parent is CompilationUnitSyntax)) api.Globals.Add(a.ToString());
        return api;
    }

    /// <summary>source generator の生成コードの API（プロジェクトの全生成ファイル）</summary>
    static async Task<FileApi> GeneratedApiAsync(Project project)
    {
        var api = new FileApi();
        foreach (var doc in await project.GetSourceGeneratedDocumentsAsync())
        {
            var root = await doc.GetSyntaxRootAsync();
            var model = await doc.GetSemanticModelAsync();
            if (root == null || model == null) continue;
            var part = Api(root, model, null);
            foreach (var (key, t) in part.Types)
            {
                if (!api.Types.TryGetValue(key, out var existing)) api.Types[key] = existing = new TypeApi(t.Header, t.IsStatic);
                existing.Members.UnionWith(t.Members);
            }
            api.Namespaces.UnionWith(part.Namespaces);
            api.Globals.UnionWith(part.Globals);
        }
        return api;
    }

    /// <summary>
    /// プロジェクトの指紋: 解決に効くコンパイルの設定・参照（ファイルの更新時刻とサイズ込み）・プロジェクト参照・アナライザー（source generator）・
    /// アナライザーの設定ファイル。変われば、そのプロジェクトの全ファイルを解析し直す
    /// </summary>
    static string Fingerprint(Project project)
    {
        var sb = new StringBuilder();
        sb.AppendLine("assembly " + project.AssemblyName);
        if (project.ParseOptions is CSharpParseOptions parse)
        {
            sb.AppendLine("lang " + parse.LanguageVersion + " " + parse.Kind + " " + parse.DocumentationMode);
            sb.AppendLine("symbols " + string.Join(",", parse.PreprocessorSymbolNames.OrderBy(s => s, StringComparer.Ordinal)));
            sb.AppendLine("features " + string.Join(",", parse.Features.OrderBy(f => f.Key, StringComparer.Ordinal).Select(f => f.Key + "=" + f.Value)));
        }
        if (project.CompilationOptions is CSharpCompilationOptions options)
        {
            sb.AppendLine($"options {options.OutputKind} {options.ModuleName} {options.MainTypeName} {options.NullableContextOptions} {options.AllowUnsafe} {options.Platform} {options.MetadataImportOptions} {options.PublicSign} {Convert.ToHexString(options.CryptoPublicKey.AsSpan())}");
            sb.AppendLine("usings " + string.Join(",", options.Usings));
        }
        foreach (var r in project.MetadataReferences.OfType<PortableExecutableReference>().OrderBy(r => r.FilePath, StringComparer.Ordinal))
        {
            var stamp = r.FilePath == null ? default : Stamp.Of(r.FilePath);
            sb.AppendLine($"ref {r.FilePath} {stamp.Ticks} {stamp.Length} {string.Join(",", r.Properties.Aliases)} {r.Properties.EmbedInteropTypes}");
        }
        foreach (var r in project.ProjectReferences.OrderBy(r => project.Solution.GetProject(r.ProjectId)?.FilePath, StringComparer.Ordinal))
        {
            sb.AppendLine($"project {project.Solution.GetProject(r.ProjectId)?.FilePath} {string.Join(",", r.Aliases)} {r.EmbedInteropTypes}");
        }
        foreach (var r in project.AnalyzerReferences.Select(r => r.FullPath).OrderBy(p => p, StringComparer.Ordinal))
        {
            var stamp = r == null ? default : Stamp.Of(r);
            sb.AppendLine($"analyzer {r} {stamp.Ticks} {stamp.Length}");
        }
        foreach (var d in project.AnalyzerConfigDocuments.Select(d => d.FilePath).OrderBy(p => p, StringComparer.Ordinal))
        {
            var stamp = d == null ? default : Stamp.Of(d);
            sb.AppendLine($"config {d} {stamp.Ticks} {stamp.Length}");
        }
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(sb.ToString())));
    }
}

/// <summary>差分更新の依存情報（deps.jsonl の 1 行）</summary>
public sealed class FileDepsInfo
{
    public required string Rel { get; init; }
    public required string Project { get; init; }
    public required HashSet<string> Names { get; init; }
    public required HashSet<string> Types { get; init; }
    public required FileApi Api { get; init; }

    public JsonObject ToJson() => new()
    {
        ["f"] = Rel,
        ["p"] = Project,
        ["names"] = new JsonArray(Names.OrderBy(n => n, StringComparer.Ordinal).Select(n => (JsonNode)n).ToArray()),
        ["types"] = new JsonArray(Types.OrderBy(n => n, StringComparer.Ordinal).Select(n => (JsonNode)n).ToArray()),
        ["api"] = Api.ToJson(),
    };

    public static FileDepsInfo FromJson(JsonObject json) => new()
    {
        Rel = (string)json["f"]!,
        Project = (string)json["p"]!,
        Names = json["names"]!.AsArray().Select(n => (string)n!).ToHashSet(StringComparer.Ordinal),
        Types = json["types"]!.AsArray().Select(n => (string)n!).ToHashSet(StringComparer.Ordinal),
        Api = FileApi.FromJson(json["api"]!.AsObject()),
    };
}

public sealed class FileApi
{
    public static readonly FileApi Empty = new();

    public SortedDictionary<string, TypeApi> Types { get; } = new(StringComparer.Ordinal);
    public SortedSet<string> Namespaces { get; } = new(StringComparer.Ordinal);
    public SortedSet<string> Globals { get; } = new(StringComparer.Ordinal);

    public JsonObject ToJson() => new()
    {
        ["types"] = new JsonObject(Types.Select(t => KeyValuePair.Create(t.Key, (JsonNode?)new JsonObject
        {
            ["header"] = t.Value.Header,
            ["static"] = t.Value.IsStatic,
            ["members"] = new JsonArray(t.Value.Members.Select(m => (JsonNode)m).ToArray()),
        }))),
        ["namespaces"] = new JsonArray(Namespaces.Select(n => (JsonNode)n).ToArray()),
        ["globals"] = new JsonArray(Globals.Select(n => (JsonNode)n).ToArray()),
    };

    public static FileApi FromJson(JsonObject json)
    {
        var api = new FileApi();
        foreach (var (key, t) in json["types"]!.AsObject())
        {
            var typeApi = new TypeApi((string)t!["header"]!, (bool)t["static"]!);
            typeApi.Members.UnionWith(t["members"]!.AsArray().Select(m => (string)m!));
            api.Types[key] = typeApi;
        }
        api.Namespaces.UnionWith(json["namespaces"]!.AsArray().Select(n => (string)n!));
        api.Globals.UnionWith(json["globals"]!.AsArray().Select(n => (string)n!));
        return api;
    }
}

/// <summary>型の API。メンバーは "名前\t表示" の文字列（名前で「その名前を使うファイル」を引く）</summary>
public sealed class TypeApi(string header, bool isStatic)
{
    public string Header { get; } = header;
    public bool IsStatic { get; } = isStatic;
    public SortedSet<string> Members { get; } = new(StringComparer.Ordinal);

    public static string Member(string name, string display) => name + "\t" + display;
    public static string MemberName(string member) => member[..member.IndexOf('\t')];
}
