using System.Text;

namespace CallCanvas.CsAnalyzer;

/// <summary>
/// .cs を Roslyn（MSBuildWorkspace・csc）と同じ文字コードで読む: BOM があればそれ、無ければ UTF-8（不正なバイトがあれば失敗）、
/// UTF-8 として読めなければシステムの ANSI コードページ（日本語の Windows なら CP932 = Shift_JIS）。
/// .NET Framework 時代のソースは Shift_JIS / Latin-1 が多く、UTF-8 と決め打ちで読むとキャンバスのコードが化け、
/// インデックスがディスクと「違う」と判定され続けて毎回ソリューションを読み直す（Open Hardware Monitor で踏んだ）。
/// </summary>
public static class SourceFiles
{
    static readonly UTF8Encoding StrictUtf8 = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);

    /// <summary>UTF-8 として読めないときの文字コード（Roslyn の EncodedStringText と同じく、コードページ 0 = システムの ANSI、無ければ Latin-1）</summary>
    public static readonly Encoding Fallback = CreateFallback();

    static Encoding CreateFallback()
    {
        try
        {
            Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);
            return Encoding.GetEncoding(0);
        }
        catch (Exception e) when (e is NotSupportedException or ArgumentException)
        {
            return Encoding.Latin1;
        }
    }

    public static string ReadText(string path) => Decode(File.ReadAllBytes(path));

    public static string Decode(byte[] bytes)
    {
        var bom = BomEncoding(bytes, out var preamble);
        if (bom != null) return bom.GetString(bytes, preamble, bytes.Length - preamble);
        try
        {
            return StrictUtf8.GetString(bytes);
        }
        catch (DecoderFallbackException)
        {
            return Fallback.GetString(bytes);
        }
    }

    static Encoding? BomEncoding(byte[] b, out int length)
    {
        if (b.Length >= 3 && b[0] == 0xEF && b[1] == 0xBB && b[2] == 0xBF) { length = 3; return Encoding.UTF8; }
        if (b.Length >= 2 && b[0] == 0xFF && b[1] == 0xFE) { length = 2; return Encoding.Unicode; }
        if (b.Length >= 2 && b[0] == 0xFE && b[1] == 0xFF) { length = 2; return Encoding.BigEndianUnicode; }
        length = 0;
        return null;
    }
}
