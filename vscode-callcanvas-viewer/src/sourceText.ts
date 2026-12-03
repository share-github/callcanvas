import { execFileSync } from 'child_process';
import * as fs from 'fs';

/**
 * ソースを C# の解析器（Roslyn・csc）と同じ文字コードで読む: BOM があればそれ、無ければ UTF-8（不正なバイトがあれば失敗）、
 * UTF-8 として読めなければシステムの ANSI コードページ（日本語の Windows なら CP932 = Shift_JIS、ほかは windows-1252）。
 * .NET Framework 時代のソース（Shift_JIS / Latin-1）の変更集合・差分・ファイル全文を化けさせない
 * （キャンバスのメソッドのコードは解析器が同じ規則で読むので、差分の行とキャンバスの行が同じ文字になる）。
 * nvim ホストのファイルパネルも out/sourceText.js をそのまま使う。
 */

// Windows の ANSI コードページ → TextDecoder のラベル
const CODE_PAGE_LABELS: Record<number, string> = {
    874: 'windows-874', 932: 'shift_jis', 936: 'gbk', 949: 'euc-kr', 950: 'big5',
    1250: 'windows-1250', 1251: 'windows-1251', 1252: 'windows-1252', 1253: 'windows-1253',
    1254: 'windows-1254', 1255: 'windows-1255', 1256: 'windows-1256', 1257: 'windows-1257', 1258: 'windows-1258'
};

let fallbackLabel: string | null = null;

/** UTF-8 として読めないときの文字コードのラベル（Windows はレジストリの ACP。読めなければ windows-1252） */
export function fallbackEncoding(): string {
    if (fallbackLabel) return fallbackLabel;
    fallbackLabel = 'windows-1252';
    if (process.platform === 'win32') {
        try {
            const out = execFileSync('reg', ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage', '/v', 'ACP'],
                { encoding: 'utf8', windowsHide: true, timeout: 5000 });
            const match = /ACP\s+REG_SZ\s+(\d+)/.exec(out);
            const label = match ? CODE_PAGE_LABELS[Number(match[1])] : undefined;
            if (label) fallbackLabel = label;
        } catch {
            // reg が使えなければ windows-1252
        }
    }
    return fallbackLabel;
}

/** テスト用: ANSI コードページの代わりに使うラベルを決める（null で元に戻す） */
export function setFallbackEncodingForTest(label: string | null): void {
    fallbackLabel = label;
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

/** UTF-8 として読めれば UTF-8、読めなければ ANSI コードページ（BOM は見ない） */
function decodeUtf8OrFallback(bytes: Uint8Array): string {
    try {
        return strictUtf8.decode(bytes);
    } catch {
        return new TextDecoder(fallbackEncoding()).decode(bytes);
    }
}

/** ファイル 1 つ分のバイト列を文字列にする（BOM は除く） */
export function decodeSource(buffer: Uint8Array): string {
    if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
        return new TextDecoder('utf-8').decode(buffer.subarray(3));
    }
    if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) return new TextDecoder('utf-16le').decode(buffer.subarray(2));
    if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) return new TextDecoder('utf-16be').decode(buffer.subarray(2));
    return decodeUtf8OrFallback(buffer);
}

export function readSourceFile(file: string): string {
    return decodeSource(fs.readFileSync(file));
}

/**
 * git diff / git show の出力を文字列にする。ヘッダ（パスは git が C 形式でクォートする）と、ファイルごとに文字コードの違う
 * 本文の行が混ざるので、行ごとに UTF-8 → ANSI コードページで読む（Shift_JIS の行が UTF-8 として通ることはまず無い）。
 * 全体が UTF-8 として読めるなら（ほとんどの場合）そのまま
 */
export function decodeGitOutput(buffer: Uint8Array): string {
    try {
        return strictUtf8.decode(buffer);
    } catch {
        // 行ごと
    }
    const lines: string[] = [];
    let start = 0;
    for (let i = 0; i <= buffer.length; i++) {
        if (i === buffer.length || buffer[i] === 0x0a) {
            lines.push(decodeUtf8OrFallback(buffer.subarray(start, i)));
            start = i + 1;
        }
    }
    return lines.join('\n');
}
