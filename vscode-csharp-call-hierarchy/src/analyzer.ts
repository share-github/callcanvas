import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * 解析器（resources/cs-analyzer/callcanvas-cs-analyzer.dll。Roslyn の CLI）を dotnet で常駐させて動かす。
 * 解析器は .NET 10 以降のランタイムで動き、プロジェクトの読み込みに .NET SDK を使う（restore 済みが前提）。
 */

export const ANALYZER_DLL = path.join('resources', 'cs-analyzer', 'callcanvas-cs-analyzer.dll');

/** 終了コード 2: 起点のメンバーが見つからない（解析器は出力を書かない） */
export const EXIT_ROOT_NOT_FOUND = 2;

export type RunResult = { code: number; stdout: string; stderr: string };

export class DotnetNotFoundError extends Error {}

/**
 * dotnet の場所。設定（csCallHierarchy.dotnetPath）→ PATH → DOTNET_ROOT → よくある導入先の順。
 * dotnet-install.sh の既定（~/.dotnet）は PATH に入っていないことが多いので探す
 */
export function findDotnet(configured: string): string {
    if (configured) {
        if (fs.existsSync(configured)) { return configured; }
        throw new DotnetNotFoundError(`csCallHierarchy.dotnetPath の dotnet がありません: ${configured}`);
    }
    const exe = process.platform === 'win32' ? 'dotnet.exe' : 'dotnet';
    const candidates: string[] = [];
    for (const dir of (process.env.PATH || '').split(path.delimiter)) {
        if (dir) { candidates.push(path.join(dir, exe)); }
    }
    if (process.env.DOTNET_ROOT) { candidates.push(path.join(process.env.DOTNET_ROOT, exe)); }
    candidates.push(
        path.join(os.homedir(), '.dotnet', exe),
        '/usr/share/dotnet/dotnet',
        '/usr/lib/dotnet/dotnet',
        '/usr/local/share/dotnet/dotnet'
    );
    for (const c of candidates) {
        try {
            if (fs.statSync(c).isFile()) { return c; }
        } catch {
            // 次の候補
        }
    }
    throw new DotnetNotFoundError(
        'dotnet が見つかりません。C# の解析には .NET 10 以降の SDK が必要です（場所は設定 csCallHierarchy.dotnetPath で指定できます）'
    );
}

/**
 * 解析器の常駐プロセス（`serve`）。読み込んだソリューションを持ち回るので、2 回目からは読み込み（大きいソリューションで数秒〜十数秒）を待たない。
 * 1 行 1 リクエストを順に処理する（解析器も順に処理する）。プロセスが終わったら次のリクエストで起動し直す。
 * 結果は毎回起動したときと同じ（変わったファイルは差し替え、構成が変われば読み直す。cs-analyzer の ServeTest）
 */
class AnalyzerServer {
    private child: cp.ChildProcessWithoutNullStreams | null = null;
    private buffer = '';
    private nextId = 1;
    private readonly pending = new Map<number, { resolve: (r: RunResult) => void; reject: (e: Error) => void }>();

    constructor(private readonly dll: string, private readonly dotnet: string, private readonly log: (line: string) => void) {}

    request(args: string[]): Promise<RunResult> {
        const child = this.ensureStarted();
        const id = this.nextId++;
        return new Promise<RunResult>((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            child.stdin.write(JSON.stringify({ id, args }) + '\n');
        });
    }

    dispose(): void {
        if (this.child) {
            this.child.stdin.end();
            this.child.kill();
            this.child = null;
        }
    }

    private ensureStarted(): cp.ChildProcessWithoutNullStreams {
        if (this.child) { return this.child; }
        this.log(`[RUN] ${this.dotnet} ${quote(this.dll)} serve`);
        const child = cp.spawn(this.dotnet, [this.dll, 'serve'], { env: analyzerEnv(this.dotnet) });
        this.child = child;
        this.buffer = '';
        child.stdout.on('data', d => {
            this.buffer += d.toString();
            let newline: number;
            while ((newline = this.buffer.indexOf('\n')) >= 0) {
                const line = this.buffer.substring(0, newline);
                this.buffer = this.buffer.substring(newline + 1);
                this.onResponse(line);
            }
        });
        // 応答の外に出た標準エラー（起動の失敗・ランタイムの不足）はそのままログへ。終了時に待っている要求へ渡す
        let startupErrors = '';
        child.stderr.on('data', d => {
            const text = d.toString();
            startupErrors += text;
            for (const line of text.split('\n')) {
                if (line.trim()) { this.log(line); }
            }
        });
        const fail = (error: Error) => {
            if (this.child === child) { this.child = null; }
            for (const p of this.pending.values()) { p.reject(error); }
            this.pending.clear();
        };
        child.on('error', fail);
        child.on('close', code => {
            if (this.pending.size === 0) {
                if (this.child === child) { this.child = null; }
                return;
            }
            // 応答を返さずに終わった: 要求は失敗（ランタイムが古い等の理由は標準エラーにある）
            const result: RunResult = { code: code ?? 1, stdout: '', stderr: startupErrors };
            if (this.child === child) { this.child = null; }
            for (const p of this.pending.values()) { p.resolve(result); }
            this.pending.clear();
        });
        return child;
    }

    private onResponse(line: string): void {
        if (!line.trim()) { return; }
        let response: { id: number; code: number; stdout: string; stderr: string };
        try {
            response = JSON.parse(line);
        } catch {
            this.log(`[serve] unexpected output: ${line}`);
            return;
        }
        for (const l of (response.stderr || '').split('\n')) {
            if (l.trim()) { this.log(l); }
        }
        const p = this.pending.get(response.id);
        if (p) {
            this.pending.delete(response.id);
            p.resolve({ code: response.code, stdout: response.stdout || '', stderr: response.stderr || '' });
        }
    }
}

const servers = new Map<string, AnalyzerServer>();

/** 解析器にコマンドを 1 つ頼む（常駐プロセス経由。dotnet ごとに 1 つ） */
export function runAnalyzer(extensionPath: string, dotnet: string, args: string[], log: (line: string) => void): Promise<RunResult> {
    const dll = path.join(extensionPath, ANALYZER_DLL);
    if (!fs.existsSync(dll)) {
        return Promise.reject(new Error(`C# の解析器がありません: ${dll}`));
    }
    log(`[REQ] ${args.map(quote).join(' ')}`);
    const key = `${dotnet}\u0000${dll}`;
    let server = servers.get(key);
    if (!server) {
        server = new AnalyzerServer(dll, dotnet, log);
        servers.set(key, server);
    }
    return server.request(args);
}

/**
 * 解析器を 1 回だけ起動して動かす（常駐を使わない）。インデックスの構築のように長くかかるものを常駐の列に並べない
 * （並べると、その間の Analyze Next Level 等が待たされる）
 */
export function runAnalyzerOnce(extensionPath: string, dotnet: string, args: string[], log: (line: string) => void): Promise<RunResult> {
    const dll = path.join(extensionPath, ANALYZER_DLL);
    if (!fs.existsSync(dll)) {
        return Promise.reject(new Error(`C# の解析器がありません: ${dll}`));
    }
    log(`[RUN] ${dotnet} ${quote(dll)} ${args.map(quote).join(' ')}`);
    return new Promise(resolve => {
        const child = cp.spawn(dotnet, [dll, ...args], { env: analyzerEnv(dotnet) });
        onceChildren.add(child);
        child.on('close', () => onceChildren.delete(child));
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', d => { stdout += d.toString(); });
        child.stderr.on('data', d => {
            const text = d.toString();
            stderr += text;
            for (const line of text.split('\n')) {
                if (line.trim()) { log(line); }
            }
        });
        child.on('error', e => resolve({ code: 1, stdout, stderr: stderr + e.message }));
        child.on('close', code => resolve({ code: code ?? 1, stdout, stderr }));
    });
}

/** runAnalyzerOnce で動いているプロセス（裏でのインデックスの構築） */
const onceChildren = new Set<cp.ChildProcess>();

/**
 * 常駐プロセスと、裏で動いている構築を止める（拡張の deactivate）。構築は新しい世代を書き終えてから
 * インデックスを差し替えるので、途中で止めても今のインデックスは壊れない
 */
export function disposeAnalyzers(): void {
    for (const server of servers.values()) { server.dispose(); }
    servers.clear();
    for (const child of onceChildren) { child.kill(); }
    onceChildren.clear();
}

/** 解析器の中の MSBuild（BuildHost）が同じ dotnet の SDK を使うように、DOTNET_ROOT と PATH を揃える */
function analyzerEnv(dotnet: string): NodeJS.ProcessEnv {
    const dotnetDir = path.dirname(dotnet);
    return {
        ...process.env,
        DOTNET_ROOT: process.env.DOTNET_ROOT || dotnetDir,
        PATH: dotnetDir + path.delimiter + (process.env.PATH || ''),
        DOTNET_CLI_TELEMETRY_OPTOUT: '1',
        DOTNET_NOLOGO: '1',
    };
}

/** 失敗したときに人へ出す文。ランタイムが古いときは .NET 10 が要ることを伝える */
export function describeFailure(result: RunResult): string {
    const stderr = result.stderr;
    if (/You must install or update \.NET|Framework: 'Microsoft\.NETCore\.App'/.test(stderr)) {
        return 'C# の解析器は .NET 10 以降のランタイムで動きます。.NET 10 SDK を入れるか、設定 csCallHierarchy.dotnetPath で指定してください';
    }
    // Windows では行末が CRLF（\r を残すと通知・AI が読む文に混ざる）
    const errors = stderr.split(/\r?\n/).filter(l => l.startsWith('[ERROR]')).map(l => l.substring('[ERROR] '.length));
    if (errors.length > 0) { return errors.join(' / '); }
    const lastLines = stderr.trim().split(/\r?\n/).slice(-3).join(' / ');
    return lastLines || `解析器が終了コード ${result.code} で終わりました`;
}

function quote(s: string): string {
    return /[\s"'<>]/.test(s) ? JSON.stringify(s) : s;
}
