using System.Text.Json.Nodes;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace CallCanvas.CsAnalyzer;

/// <summary>ウィンドウの中の参照 1 つ（Viewer README の windows[].refs。line は 1 始まり、col は行内 0 始まりの UTF-16 位置）</summary>
public sealed record SymbolRef(int Line, int Col, int Len, string Symbol);

/// <summary>
/// 定義へ移動の symbols / refs（Viewer README の「JSON形式」。Java の解析器と同じ形）。
///   type:  ソースにある型（class / struct / interface / enum / record / delegate）。キーは "Ns.Outer.Inner"（ジェネリックは "Ns.Repo`1"）
///   field: ソースにあるフィールド・定数・enum のメンバー・プロパティ（自動実装を含む）。キーは "型のキー#名前"
/// 参照の位置は修飾を除いた単純名の部分（a.b.User の User）。var・nameof の中・コメントは対象外。
/// 出す symbols はウィンドウの refs が指すものだけ（CallCanvasWriter）
/// </summary>
public static class SymbolRefs
{
    /// <summary>
    /// scope（ファイル全体）の中の参照。参照先のシンボルは resolve に渡し、ソースにあればキーが返る（無ければ null で参照にしない）。
    /// using ディレクティブの中は見ない（ファイル単位の依存で import を見ない Java と同じ。使っていない using は依存ではない）
    /// </summary>
    public static async Task<List<SymbolRef>> CollectInAsync(Document document, SyntaxNode scope, Func<ISymbol, Task<string?>> resolve)
    {
        var list = new List<SymbolRef>();
        var model = await document.GetSemanticModelAsync();
        if (model == null) return list;
        var text = await document.GetTextAsync();
        var seen = new HashSet<(int, int)>();
        foreach (var name in scope.DescendantNodes(n => n is not UsingDirectiveSyntax).OfType<SimpleNameSyntax>())
        {
            if (name is IdentifierNameSyntax { IsVar: true } || InsideNameOf(name)) continue;
            var info = model.GetSymbolInfo(name);
            var symbol = Target(info.Symbol ?? (info.CandidateSymbols is [var only] ? only : null));
            if (symbol == null) continue;
            var key = await resolve(symbol);
            if (key == null) continue;
            var span = name.Identifier.Span;
            var pos = text.Lines.GetLinePosition(span.Start);
            if (!seen.Add((pos.Line, pos.Character))) continue;
            list.Add(new SymbolRef(pos.Line + 1, pos.Character, span.Length, key));
        }
        return list.OrderBy(r => r.Line).ThenBy(r => r.Col).ToList();
    }

    /// <summary>参照先のシンボル（型・フィールド・プロパティ）。属性の名前はコンストラクタに解決されるので型にする</summary>
    static ISymbol? Target(ISymbol? symbol) => symbol switch
    {
        IAliasSymbol alias => Target(alias.Target),
        IMethodSymbol { MethodKind: MethodKind.Constructor } ctor => ctor.ContainingType?.OriginalDefinition,
        INamedTypeSymbol type => type.OriginalDefinition,
        IFieldSymbol field => field.OriginalDefinition,
        IPropertySymbol property => property.OriginalDefinition,
        _ => null,
    };

    static bool InsideNameOf(SyntaxNode node) =>
        node.Ancestors().OfType<InvocationExpressionSyntax>().Any(inv => inv.Expression is IdentifierNameSyntax { Identifier.ValueText: "nameof" });

    /// <summary>
    /// symbols の 1 項目。filePath は宣言のファイルの絶対パス（出力のときにワークスペースからの相対にする）、line は名前のある行
    /// </summary>
    public static JsonObject Entry(ISymbol symbol, string filePath, int line)
    {
        if (symbol is INamedTypeSymbol type)
        {
            return new JsonObject
            {
                ["kind"] = "type",
                ["displayName"] = DisplayTypeName(type),
                ["filePath"] = filePath,
                ["line"] = line,
                ["typeKind"] = TypeKind(type),
            };
        }
        var declaring = symbol.ContainingType!;
        var field = symbol as IFieldSymbol;
        var property = symbol as IPropertySymbol;
        var isEnumMember = field != null && declaring.TypeKind == Microsoft.CodeAnalysis.TypeKind.Enum;
        return new JsonObject
        {
            ["kind"] = "field",
            ["displayName"] = DisplayTypeName(declaring) + " # " + symbol.Name,
            ["filePath"] = filePath,
            ["line"] = line,
            ["type"] = (field?.Type ?? property?.Type)?.ToDisplayString(SymbolDisplayFormat.MinimallyQualifiedFormat),
            ["declaringClass"] = KeyOf(declaring),
            ["static"] = symbol.IsStatic || (field?.IsConst ?? false),
            ["final"] = field != null ? field.IsConst || field.IsReadOnly : property!.SetMethod == null,
            ["enumConstant"] = isEnumMember,
            ["value"] = field is { HasConstantValue: true } && !isEnumMember
                ? SymbolDisplay.FormatPrimitive(field.ConstantValue!, quoteStrings: true, useHexadecimalNumbers: false)
                : null,
        };
    }

    /// <summary>symbols に出せるシンボルか（型・フィールド・プロパティ）</summary>
    public static bool IsSymbolKind(ISymbol symbol) => symbol is INamedTypeSymbol or IFieldSymbol or IPropertySymbol;

    /// <summary>
    /// 型は "Ns.Outer.Inner"（ジェネリックは "`N" を付ける）、フィールド・プロパティは "型のキー#名前"。
    /// 名前の無い型（匿名型・タプル）とそのメンバーはキーを持たない（宣言して名前で参照する型ではない）
    /// </summary>
    public static string? KeyOf(ISymbol symbol) => symbol switch
    {
        INamedTypeSymbol { IsAnonymousType: true } or INamedTypeSymbol { IsTupleType: true } => null,
        INamedTypeSymbol type => type.GetDocumentationCommentId() is { Length: > 2 } id && id.StartsWith("T:") ? id[2..] : null,
        IFieldSymbol or IPropertySymbol when symbol.ContainingType != null => KeyOf(symbol.ContainingType) is { } t ? t + "#" + symbol.Name : null,
        _ => null,
    };

    /// <summary>宣言の名前のトークン（宣言の行）</summary>
    public static SyntaxToken DeclarationNameToken(SyntaxNode node) => node switch
    {
        BaseTypeDeclarationSyntax t => t.Identifier,
        DelegateDeclarationSyntax d => d.Identifier,
        VariableDeclaratorSyntax v => v.Identifier,
        EnumMemberDeclarationSyntax e => e.Identifier,
        PropertyDeclarationSyntax p => p.Identifier,
        ParameterSyntax p => p.Identifier,
        _ => node.GetFirstToken(),
    };

    /// <summary>表示名: 入れ子は Outer.Inner（名前空間・型引数なし）</summary>
    static string DisplayTypeName(INamedTypeSymbol type)
    {
        var names = new List<string>();
        for (var t = type; t != null; t = t.ContainingType) names.Insert(0, t.Name);
        return string.Join(".", names);
    }

    static string TypeKind(INamedTypeSymbol type) => type switch
    {
        { IsRecord: true, TypeKind: Microsoft.CodeAnalysis.TypeKind.Struct } => "record struct",
        { IsRecord: true } => "record",
        { TypeKind: Microsoft.CodeAnalysis.TypeKind.Interface } => "interface",
        { TypeKind: Microsoft.CodeAnalysis.TypeKind.Enum } => "enum",
        { TypeKind: Microsoft.CodeAnalysis.TypeKind.Struct } => "struct",
        { TypeKind: Microsoft.CodeAnalysis.TypeKind.Delegate } => "delegate",
        _ => "class",
    };
}
