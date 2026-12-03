using Microsoft.CodeAnalysis.CSharp;

namespace CallCanvas.CsAnalyzer.Tests;

/// <summary>resolve（行 → シグネチャ）とウィンドウの行範囲。構文だけで決まる</summary>
public class SignatureTest
{
    static string? At(string source, int line) =>
        Signatures.MemberAtLine(CSharpSyntaxTree.ParseText(source), line) is { } m ? Signatures.Of(m) : null;

    [Fact]
    public void ResolvesSampleMembers()
    {
        var tree = CSharpSyntaxTree.ParseText(File.ReadAllText(Sample.File("src/Sample.Domain/Reports/ReportBuilder.cs")));
        string? Sig(int line) => Signatures.MemberAtLine(tree, line) is { } m ? Signatures.Of(m) : null;
        const string T = "Sample.Domain.Reports.ReportBuilder";
        Assert.Equal($"{T}#.cctor()", Sig(10));
        Assert.Equal($"{T}#this[int]", Sig(19));
        Assert.Equal($"{T}#Add(string)", Sig(22));
        Assert.Equal($"{T}#Add(string,int)", Sig(27));
        Assert.Equal($"{T}#Summarize(IEnumerable<User>)", Sig(33));
        // ローカル関数の行は外側のメンバー
        Assert.Equal($"{T}#Summarize(IEnumerable<User>)", Sig(49));
        Assert.Equal($"{T}#Map<TResult>(IEnumerable<User>,Func<User,TResult>)", Sig(54));
        Assert.Equal($"{T}#TryFirst(IEnumerable<User>,out User)", Sig(59));
        Assert.Equal($"{T}#IDisposable.Dispose()", Sig(67));
        // 入れ子の型
        Assert.Equal($"{T}.Line#.ctor(string,int)", Sig(79));
        // 空行・フィールドはメンバーではない
        Assert.Null(Sig(66));
        Assert.Null(Sig(15));
    }

    [Fact]
    public void DocCommentAndAttributeLinesBelongToTheMember()
    {
        var file = Sample.File("src/Sample.Api/Controllers/UsersController.cs");
        var tree = CSharpSyntaxTree.ParseText(File.ReadAllText(file));
        // 19-21: /// summary, 22: [HttpGet], 23: 宣言
        foreach (var line in new[] { 19, 20, 21, 22, 23, 30 })
        {
            Assert.Equal("Sample.Api.Controllers.UsersController#Get(int)", Signatures.Of(Signatures.MemberAtLine(tree, line)!));
        }
        var member = Signatures.MemberAtLine(tree, 23)!;
        Assert.Equal((19, 31), Signatures.WindowLines(member, tree.GetText()));
        Assert.Equal("UsersController # Get", Signatures.DisplayName(member));
    }

    [Fact]
    public void BlankLineSeparatesCommentFromMember()
    {
        const string source = """
            namespace N;
            class C
            {
                // 離れたコメント

                // 1 行目
                // 2 行目
                void M()
                {
                }

                /* ブロック */
                int P => 1;
            }
            """;
        var tree = CSharpSyntaxTree.ParseText(source);
        Assert.Equal((6, 10), Signatures.WindowLines(Signatures.MemberAtLine(tree, 8)!, tree.GetText()));
        Assert.Null(At(source, 4));
        Assert.Null(At(source, 5));
        Assert.Equal("N.C#M()", At(source, 6));
        Assert.Equal("N.C#P", At(source, 12));
    }

    [Fact]
    public void GenericTypesNamespacesAndModifiers()
    {
        const string source = """
            namespace A.B
            {
                namespace C
                {
                    class Repo<T> where T : class
                    {
                        public Repo(ref int x, in long y, params string[] z) { }
                        static Repo() { }
                        public T this[int i, string k] => default!;
                        public void Put(T item, out bool ok) { ok = true; }
                    }
                }
            }
            """;
        Assert.Equal("A.B.C.Repo<T>#.ctor(ref int,in long,params string[])", At(source, 7));
        Assert.Equal("A.B.C.Repo<T>#.cctor()", At(source, 8));
        Assert.Equal("A.B.C.Repo<T>#this[int,string]", At(source, 9));
        Assert.Equal("A.B.C.Repo<T>#Put(T,out bool)", At(source, 10));
    }
}
