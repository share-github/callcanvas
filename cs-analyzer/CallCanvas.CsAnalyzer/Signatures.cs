using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Text;

namespace CallCanvas.CsAnalyzer;

/// <summary>
/// メンバーのシグネチャ（拡張と解析器のあいだの識別子）。構文だけから作るので、1 ファイルを読むだけで
/// カーソル行から引け（resolve）、解析ではシンボルの宣言の構文から同じ文字列を作って突き合わせる。
///
///   メソッド:        Namespace.Type#Name(int,List&lt;string&gt;)   （ジェネリックメソッドは Name&lt;T&gt;、明示的な実装は IDisposable.Dispose()）
///   コンストラクタ:  Namespace.Type#.ctor(string)            （static コンストラクタは .cctor()）
///   プロパティ:      Namespace.Type#Name                     （インデクサは this[int]）
///
/// 型は名前空間 + 入れ子の型を '.' でつなぐ（型引数は Repo&lt;T&gt;）。引数の型はソースの表記から空白を除いたもの
/// （ref / out / in は "ref int" の形で残す。拡張メソッドの this は付けない）。
/// </summary>
public static class Signatures
{
    /// <summary>ウィンドウになるメンバーの宣言か（ローカル関数・ラムダは外側のメンバーに含める）</summary>
    public static bool IsMemberDeclaration(SyntaxNode node) => node is
        MethodDeclarationSyntax or ConstructorDeclarationSyntax or PropertyDeclarationSyntax or IndexerDeclarationSyntax;

    public static string? Of(SyntaxNode member)
    {
        var type = TypeName(member);
        if (type == null) return null;
        return member switch
        {
            MethodDeclarationSyntax m => $"{type}#{Explicit(m.ExplicitInterfaceSpecifier)}{m.Identifier.ValueText}{TypeParams(m.TypeParameterList)}({Params(m.ParameterList)})",
            ConstructorDeclarationSyntax c => $"{type}#{(c.Modifiers.Any(SyntaxKind.StaticKeyword) ? ".cctor" : ".ctor")}({Params(c.ParameterList)})",
            PropertyDeclarationSyntax p => $"{type}#{Explicit(p.ExplicitInterfaceSpecifier)}{p.Identifier.ValueText}",
            IndexerDeclarationSyntax i => $"{type}#{Explicit(i.ExplicitInterfaceSpecifier)}this[{Params(i.ParameterList)}]",
            _ => null
        };
    }

    /// <summary>表示名（Viewer のタイトル）: "Type # Member"。型は入れ子を含み名前空間を含まない。コンストラクタは型名</summary>
    public static string DisplayName(SyntaxNode member)
    {
        var types = TypeChain(member);
        var typeLabel = string.Join(".", types.Select(t => t.Identifier.ValueText));
        var memberLabel = member switch
        {
            MethodDeclarationSyntax m => Explicit(m.ExplicitInterfaceSpecifier) + m.Identifier.ValueText,
            ConstructorDeclarationSyntax => types.Count > 0 ? types[^1].Identifier.ValueText : ".ctor",
            PropertyDeclarationSyntax p => Explicit(p.ExplicitInterfaceSpecifier) + p.Identifier.ValueText,
            IndexerDeclarationSyntax i => Explicit(i.ExplicitInterfaceSpecifier) + "this[]",
            _ => "?"
        };
        return $"{typeLabel} # {memberLabel}";
    }

    /// <summary>型の表示用の短い名前（入れ子込み・名前空間なし）</summary>
    public static string ShortTypeName(SyntaxNode member) =>
        string.Join(".", TypeChain(member).Select(t => t.Identifier.ValueText));

    public static string? TypeName(SyntaxNode member)
    {
        var types = TypeChain(member);
        if (types.Count == 0) return null;
        var parts = new List<string>();
        foreach (var ns in member.Ancestors().OfType<BaseNamespaceDeclarationSyntax>().Reverse())
        {
            parts.Add(ns.Name.ToString().Replace(" ", ""));
        }
        parts.AddRange(types.Select(t => t.Identifier.ValueText + TypeParams((t as TypeDeclarationSyntax)?.TypeParameterList)));
        return string.Join(".", parts);
    }

    static List<BaseTypeDeclarationSyntax> TypeChain(SyntaxNode member)
    {
        var types = member.Ancestors().OfType<BaseTypeDeclarationSyntax>().ToList();
        types.Reverse();
        return types;
    }

    /// <summary>明示的なインターフェースの実装の前置き（"IDisposable."）</summary>
    static string Explicit(ExplicitInterfaceSpecifierSyntax? specifier) =>
        specifier == null ? "" : Compact(specifier.Name.ToString()) + ".";

    static string TypeParams(TypeParameterListSyntax? list) =>
        list == null || list.Parameters.Count == 0 ? "" : "<" + string.Join(",", list.Parameters.Select(p => p.Identifier.ValueText)) + ">";

    static string Params(BaseParameterListSyntax list) => string.Join(",", list.Parameters.Select(Param));

    static string Param(ParameterSyntax p)
    {
        var type = p.Type == null ? "" : Compact(p.Type.ToString());
        var modifier = p.Modifiers.FirstOrDefault(m =>
            m.IsKind(SyntaxKind.RefKeyword) || m.IsKind(SyntaxKind.OutKeyword) || m.IsKind(SyntaxKind.InKeyword) || m.IsKind(SyntaxKind.ParamsKeyword));
        return modifier == default ? type : $"{modifier.ValueText} {type}";
    }

    static string Compact(string s) => new(s.Where(c => !char.IsWhiteSpace(c)).ToArray());

    /// <summary>
    /// 行（1 始まり）を含む最も内側のメンバー宣言。宣言の直前のコメント（/// 等）と属性の行も含める
    /// （Viewer のウィンドウの範囲と同じ）。無ければ null
    /// </summary>
    public static SyntaxNode? MemberAtLine(SyntaxTree tree, int line)
    {
        var text = tree.GetText();
        SyntaxNode? best = null;
        foreach (var node in tree.GetRoot().DescendantNodes().Where(IsMemberDeclaration))
        {
            var (start, end) = WindowLines(node, text);
            if (line < start || line > end) continue;
            // 入れ子（型の中の型のメンバー）は内側を採る。同じ行の範囲を持つものは後に見つかった方（内側）
            if (best == null || node.SpanStart >= best.SpanStart) best = node;
        }
        return best;
    }

    /// <summary>ウィンドウの行範囲（1 始まり・両端含む）。先頭は直前のコメントの塊（空行で切る）</summary>
    public static (int start, int end) WindowLines(SyntaxNode member, SourceText text)
    {
        var startPos = member.SpanStart;
        var trivia = member.GetLeadingTrivia();
        // 後ろから見て、コメントの行が続く間を含める。空行が来たら止める。
        // 前の行の改行は前のトークンの後ろのトリビアなので、先頭のトリビアの改行は「コメントの行末」か「空行」のどちらか
        // （/// の文書コメントは自分の行末の改行を含む）
        for (var i = trivia.Count - 1; i >= 0; i--)
        {
            var t = trivia[i];
            if (t.IsKind(SyntaxKind.WhitespaceTrivia)) continue;
            if (t.IsKind(SyntaxKind.EndOfLineTrivia))
            {
                var j = i - 1;
                while (j >= 0 && trivia[j].IsKind(SyntaxKind.WhitespaceTrivia)) j--;
                if (j >= 0 && IsLineComment(trivia[j])) continue;
                break;
            }
            if (IsLineComment(t) || t.IsKind(SyntaxKind.SingleLineDocumentationCommentTrivia)
                || t.IsKind(SyntaxKind.MultiLineDocumentationCommentTrivia))
            {
                startPos = t.SpanStart;
                continue;
            }
            break;
        }
        var start = text.Lines.GetLineFromPosition(startPos).LineNumber + 1;
        var end = text.Lines.GetLineFromPosition(member.Span.End).LineNumber + 1;
        return (start, end);
    }

    static bool IsLineComment(SyntaxTrivia t) =>
        t.IsKind(SyntaxKind.SingleLineCommentTrivia) || t.IsKind(SyntaxKind.MultiLineCommentTrivia);

    /// <summary>行範囲のソース（行単位。インデントを保つ）</summary>
    public static string Code(SourceText text, int startLine, int endLine)
    {
        var first = text.Lines[startLine - 1].Start;
        var last = text.Lines[endLine - 1].End;
        return text.ToString(TextSpan.FromBounds(first, last)).Replace("\r\n", "\n");
    }
}
