import * as vscode from 'vscode';
import { execFile, spawn } from 'child_process';
import { decodeGitOutput, decodeSource, readSourceFile } from './sourceText';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

/** Detailed diff types for before/after display */
export type DiffLineEntry = { type: 'add' | 'remove'; content: string };
export type DiffHunk = { oldStart: number; oldCount: number; newStart: number; newCount: number; lines: DiffLineEntry[] };
/**
 * filePath は新しい側のパス（削除ファイルは旧パス）。
 * oldPath はリネーム時の旧パス、binary はバイナリ（hunk 無し）のときだけ付く。
 */
export type FileDiff = { filePath: string; hunks: DiffHunk[]; oldPath?: string; binary?: boolean };

/**
 * Parse git diff output into detailed FileDiff structures including
 * added/removed line content for before/after inline display.
 *
 * ファイルの区切りは `diff --git` 行（無ければ hunk の外の `--- ` 行）。
 * パスは `+++ b/`（削除ファイルは `--- a/`）、リネームは `rename from/to`、
 * hunk も ---/+++ も無いもの（バイナリ・モードだけの変更）は `diff --git` 行から取る。
 * hunk の中身は @@ の行数で数えるので、内容が `--- ` / `+++ ` で始まる行も hunk に入る。
 *
 * テストは本関数をソースから切り出し、型注釈を簡易に外して動かす（load-functions.js）。
 * そのため補助関数は中に置き、型付きアロー関数や `) ? a : b` の三項演算子は使わない。
 */
export function parseGitDiffDetailed(stdout: string): FileDiff[] {
    const result: FileDiff[] = [];
    const rawLines = stdout.split('\n');
    let current: FileDiff | null = null;
    let headerPath = '';     // diff --git 行から取ったパス（フォールバック）
    let minusPath = '';      // --- a/ のパス
    let plusPath = '';       // +++ b/ のパス
    let renameFrom = '';
    let renameTo = '';
    let currentHunk: DiffHunk | null = null;
    let oldRemaining = 0;
    let newRemaining = 0;

    // git の C 形式クォート（"a/\303\251.txt" 等）を外す
    function unquote(p: string): string {
        if (!p.startsWith('"') || !p.endsWith('"') || p.length < 2) return p;
        const body = p.slice(1, -1);
        const bytes: number[] = [];
        const esc: { [k: string]: number } = { n: 10, t: 9, r: 13, b: 8, f: 12, v: 11, a: 7, '\\': 92, '"': 34 };
        for (let i = 0; i < body.length; i++) {
            const ch = body[i];
            if (ch === '\\' && i + 1 < body.length) {
                const nx = body[i + 1];
                if (/[0-7]/.test(nx)) {
                    bytes.push(parseInt(body.substr(i + 1, 3), 8));
                    i += 3;
                } else {
                    bytes.push(esc[nx] !== undefined ? esc[nx] : nx.charCodeAt(0));
                    i += 1;
                }
            } else {
                for (const b of Buffer.from(ch, 'utf-8')) bytes.push(b);
            }
        }
        return Buffer.from(bytes).toString('utf-8');
    }
    // "a/x" → "x"、/dev/null → ''。--- / +++ 行は末尾にタブが付くことがある
    function stripSide(p: string, prefix: string): string {
        const v = unquote(p.replace(/\t$/, ''));
        if (v === '/dev/null') return '';
        if (v.startsWith(prefix)) return v.substring(prefix.length);
        return v;
    }
    // "diff --git a/P b/Q" のパス。リネームでなければ P === Q なので長さから割る（空白入りパス対策）
    function pathFromGitHeader(rest: string): string {
        if (rest.startsWith('"')) {
            const m = rest.match(/^"((?:[^"\\]|\\.)*)" (.*)$/);
            if (!m) return '';
            return stripSide(m[2], 'b/');
        }
        if (rest.endsWith('"')) {
            const idx = rest.lastIndexOf(' "');
            if (idx < 0) return '';
            return stripSide(rest.substring(idx + 1), 'b/');
        }
        if ((rest.length - 1) % 2 === 0) {
            const half = (rest.length - 1) / 2;
            const a = rest.substring(0, half);
            const b = rest.substring(half + 1);
            if (a.startsWith('a/') && b.startsWith('b/') && a.substring(2) === b.substring(2)) return b.substring(2);
        }
        const idx = rest.lastIndexOf(' b/');
        if (idx < 0) return '';
        return rest.substring(idx + 3);
    }

    function flushHunk() {
        if (currentHunk && current) current.hunks.push(currentHunk);
        currentHunk = null;
        oldRemaining = 0;
        newRemaining = 0;
    }
    function flushFile() {
        flushHunk();
        if (current) {
            const isRename = renameFrom !== '' && renameTo !== '' && renameFrom !== renameTo;
            current.filePath = plusPath || renameTo || minusPath || headerPath;
            if (isRename) current.oldPath = renameFrom;
            if (current.filePath) result.push(current);
        }
        current = null;
        headerPath = minusPath = plusPath = renameFrom = renameTo = '';
    }
    function startFile() {
        flushFile();
        current = { filePath: '', hunks: [] };
    }

    for (const line of rawLines) {
        // hunk の中（@@ の行数が残っている間）は内容行
        if (currentHunk && (oldRemaining > 0 || newRemaining > 0)) {
            const h: DiffHunk = currentHunk;
            if (line.startsWith('-') && oldRemaining > 0) {
                h.lines.push({ type: 'remove', content: line.substring(1) });
                oldRemaining--;
                continue;
            } else if (line.startsWith('+') && newRemaining > 0) {
                h.lines.push({ type: 'add', content: line.substring(1) });
                newRemaining--;
                continue;
            } else if (line.startsWith(' ')) {
                oldRemaining = Math.max(0, oldRemaining - 1);
                newRemaining = Math.max(0, newRemaining - 1);
                continue;
            } else if (line.startsWith('\\')) {
                continue; // "\ No newline at end of file"
            }
            // 行数と合わない入力は、以下の通常処理に任せる
        }

        if (line.startsWith('diff --git ')) {
            startFile();
            headerPath = pathFromGitHeader(line.substring('diff --git '.length));
        } else if (line.startsWith('--- ')) {
            // diff --git 行の無い入力では --- がファイルの区切り
            const inHeader = current !== null && !currentHunk && (current as FileDiff).hunks.length === 0 && !minusPath && !plusPath;
            if (!inHeader) startFile();
            minusPath = stripSide(line.substring(4), 'a/');
        } else if (line.startsWith('+++ ') && current && !currentHunk) {
            plusPath = stripSide(line.substring(4), 'b/');
        } else if (line.startsWith('rename from ') && current && !currentHunk) {
            renameFrom = unquote(line.substring('rename from '.length));
        } else if (line.startsWith('rename to ') && current && !currentHunk) {
            renameTo = unquote(line.substring('rename to '.length));
        } else if ((line.startsWith('Binary files ') || line === 'GIT binary patch') && current && !currentHunk) {
            (current as FileDiff).binary = true;
        } else if (line.startsWith('@@')) {
            flushHunk();
            const match = line.match(/@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
            if (match) {
                if (!current) current = { filePath: '', hunks: [] };
                let oldCount = 1;
                if (match[2] !== undefined) oldCount = parseInt(match[2]);
                let newCount = 1;
                if (match[4] !== undefined) newCount = parseInt(match[4]);
                currentHunk = {
                    oldStart: parseInt(match[1]),
                    oldCount: oldCount,
                    newStart: parseInt(match[3]),
                    newCount: newCount,
                    lines: []
                };
                oldRemaining = oldCount;
                newRemaining = newCount;
            }
        } else if (currentHunk) {
            // @@ の行数を超えた +/- 行も従来どおり拾う（手書きの差分など）
            const h: DiffHunk = currentHunk;
            if (line.startsWith('-') && !line.startsWith('---')) {
                h.lines.push({ type: 'remove', content: line.substring(1) });
            } else if (line.startsWith('+') && !line.startsWith('+++')) {
                h.lines.push({ type: 'add', content: line.substring(1) });
            } else if (!line.startsWith(' ') && !line.startsWith('\\')) {
                flushHunk(); // コミットヘッダ等。hunk の外に出た
            }
        }
    }
    flushFile();
    return result;
}

// ---------------------------------------------------------------------------
// 変更集合キャンバス（Change Set Canvas）用の git 層
//
// vscode.git 拡張 API は nvim ホストのシムで動かないので child_process で git を呼ぶ。
// パスはすべてリポジトリのトップレベルからの相対パス（'/' 区切り）。cwd にはトップレベルを渡す
// （getRepoRoot で求める）。
// ---------------------------------------------------------------------------

/**
 * コミットハッシュの入力欄（「📝 コミット変更」の差分表示と変更集合キャンバスで共用）。
 * 取り消し・空なら undefined
 */
export async function showCommitHashInput(): Promise<string | undefined> {
    const commitHash = await vscode.window.showInputBox({
        prompt: 'コミットハッシュを入力してください',
        placeHolder: '例: 7d0b453 または 7d0b453fa33636440206a9632692b212fb631ee0',
        validateInput: (value) => {
            if (!value || value.trim().length === 0) {
                return 'コミットハッシュを入力してください';
            }
            if (value.trim().length < 7) {
                return 'コミットハッシュは最低7文字必要です';
            }
            return null;
        }
    });
    return commitHash ? commitHash.trim() : undefined;
}

/**
 * 変更集合の対象。既存の差分表示（「📝 コミット変更」「📄 ワークベンチ」）と同じ 2 種:
 * commit = そのコミットの変更（第 1 親との差 C^1..C。ルートコミットは空ツリーとの差）、
 * workbench = 未コミットの変更（git diff HEAD = 作業ツリー＋ステージと HEAD の差。追跡ファイルのみ）。
 * range = 範囲（git と同じ書式。`A..B` = git diff A B、`A...B` = git diff A...B（base は merge-base(A, B)）。片側が空なら HEAD）。
 * live = ライブ（固定の base から、ある時点の作業ツリーのスナップショット head までの差。未追跡ファイルも含む）。
 * base はライブを始めたときに決まって動かない（起動時点の作業ツリーのスナップショット、または切り替え元の変更集合の base）。
 * head は作り直すたびに撮る（snapshotWorktree）
 */
export type ChangeSetTarget =
    | { kind: 'commit'; commit: string }
    | { kind: 'workbench' }
    | { kind: 'range'; base: string; head: string; threeDot: boolean }
    | { kind: 'live'; base: string; head: string };

/** ワークベンチを指す引数（nvim の `:CallCanvasChangeSet workbench`・`callcanvas changeset workbench`） */
export const WORKBENCH_ARG = 'workbench';

/**
 * ライブを指す引数。`live` = 今の作業ツリーを base にして始める（`callcanvas changeset live`）、
 * `live:<base>` = その base から始める（開いている変更集合から切り替えるとき。base は元の変更集合の base）
 */
export const LIVE_ARG = 'live';

/** ライブの始め方（parseLiveArg の結果）。base が null なら今の作業ツリーを base にする */
export type LiveStart = { base: string | null };

/** 引数がライブ（`live` / `live:<base>`）ならその始め方、そうでなければ null */
export function parseLiveArg(text: string): LiveStart | null {
    const t = (text || '').trim();
    if (t.toLowerCase() === LIVE_ARG) return { base: null };
    const m = /^live:(.+)$/i.exec(t);
    if (!m) return null;
    const base = m[1].trim();
    if (!base || base.startsWith('-') || base.includes('..')) throw new Error(`ライブの base が不正です: '${text}'`);
    return { base };
}

/**
 * 解決済みの比較。base / head は完全な hash（ライブは tree の hash もある）。head が null なら作業ツリー（ワークベンチ。base は HEAD）。
 * excludeCallcanvasOutputs（ライブ）: CallCanvas 自身の出力を差分に入れない（AI が `git add -A` でコミットして追跡済みになっていても）
 */
export type ResolvedChangeSet = { base: string; head: string | null; excludeCallcanvasOutputs?: boolean };

/** 範囲の書式（git と同じ）: `A..B`・`A...B`。片側が空なら HEAD（`A..` = `A..HEAD`、`..B` = `HEAD..B`） */
const RANGE_PATTERN = /^(.*?)(\.\.\.?)(.*)$/;

export type ChangeStatus = 'added' | 'modified' | 'deleted' | 'renamed';

/** 変更ファイル 1 つ。hunks は --unified=0（add/remove 行のみ）。削除ファイルの filePath は旧パス */
export type ChangedFile = {
    filePath: string;
    status: ChangeStatus;
    oldPath?: string;
    binary: boolean;
    hunks: DiffHunk[];
};

export type BlockKind = 'java' | 'csharp' | 'clientside' | 'xml' | 'sql' | 'other';

/** ブロックの表示順（契約: java, csharp, clientside, xml, sql, other） */
export const BLOCK_ORDER: BlockKind[] = ['java', 'csharp', 'clientside', 'xml', 'sql', 'other'];

/** git のツリーが空のときの hash（親の無いルートコミットの比較元） */
const EMPTY_TREE_HASH = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** 出力・パスの表記を利用者の git 設定に左右されないようにする共通オプション */
const GIT_BASE_ARGS = ['-c', 'core.quotePath=false', '-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false'];

type GitRunResult = { code: number; stdout: Buffer; stderr: string };

/** git を実行する（シェルを通さない）。input があれば stdin に書く。env は追加の環境変数 */
export function runGit(cwd: string, args: string[], input?: string, env?: Record<string, string>): Promise<GitRunResult> {
    return new Promise((resolve, reject) => {
        const child = spawn('git', [...GIT_BASE_ARGS, ...args], { cwd, env: { ...process.env, GIT_PAGER: 'cat', LC_ALL: 'C', ...(env || {}) } });
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        child.stdout.on('data', (d: Buffer) => out.push(d));
        child.stderr.on('data', (d: Buffer) => err.push(d));
        child.on('error', reject);
        child.on('close', (code) => {
            resolve({ code: code === null ? -1 : code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf-8') });
        });
        if (input !== undefined) child.stdin.end(input);
        else child.stdin.end();
    });
}

async function gitText(cwd: string, args: string[], input?: string, env?: Record<string, string>): Promise<string> {
    const r = await runGit(cwd, args, input, env);
    if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr.trim()}`);
    return r.stdout.toString('utf-8');
}

/** cwd を含むリポジトリのトップレベル。git 管理外なら null */
export async function getRepoRoot(cwd: string): Promise<string | null> {
    const r = await runGit(cwd, ['rev-parse', '--show-toplevel']);
    if (r.code !== 0) return null;
    const top = r.stdout.toString('utf-8').trim();
    // Windows の git は D:/a/b と / で区切って返すので、ほかのパス（path.join 等）と比べられるよう OS の形にする
    return top ? path.resolve(top) : null;
}

/** rev をコミットの完全な hash にする。'-' 始まり（オプション扱いになる）や存在しない rev はエラー */
export async function resolveCommit(cwd: string, rev: string): Promise<string> {
    const v = (rev || '').trim();
    if (!v || v.startsWith('-')) throw new Error(`Invalid revision: '${rev}'`);
    const r = await runGit(cwd, ['rev-parse', '--verify', '--quiet', `${v}^{commit}`]);
    if (r.code !== 0) throw new Error(`Unknown revision: '${rev}'`);
    return r.stdout.toString('utf-8').trim();
}

/**
 * 引数の文字列を対象にする。`workbench`（大文字小文字は問わない）はワークベンチ、`..` を含めば範囲（git と同じ書式:
 * `A..B` = git diff A B、`A...B` = git diff A...B。片側が空なら HEAD）、それ以外はコミット。
 */
export function parseChangeSetTarget(text: string): ChangeSetTarget {
    const t = (text || '').trim();
    if (!t) throw new Error('コミットハッシュを指定してください');
    if (t.toLowerCase() === WORKBENCH_ARG) return { kind: 'workbench' };
    const m = t.includes('..') ? RANGE_PATTERN.exec(t) : null;
    if (m) {
        const base = m[1].trim() || 'HEAD';
        const head = m[3].trim() || 'HEAD';
        if ((!m[1].trim() && !m[3].trim()) || base.includes('..') || head.includes('..')) {
            throw new Error(`範囲の指定が不正です（A..B か A...B）: '${text}'`);
        }
        return { kind: 'range', base, head, threeDot: m[2] === '...' };
    }
    return { kind: 'commit', commit: t };
}

/**
 * CallCanvas 自身が作業ツリーに書くもの（キャンバスの JSON と作り直しの保留・解析器の入出力・呼び出しインデックス・
 * 一時ディレクトリ）。ライブのスナップショットから除く: 利用者の .gitignore に無いと、自分の出力が AI の変更として
 * キャンバスに出て、作り直すたびに作業ツリーが変わって毎回作り直しになる。
 */
const CALLCANVAS_OUTPUT_PATHSPECS = [
    ':(exclude,glob)**/build/call-hierarchy-output/**',
    ':(exclude,glob)**/.callcanvas-cache/**',
    ':(exclude,glob)**/.callcanvas-temp*/**',
    ':(exclude,glob)**/*_callcanvas.json',
    ':(exclude,glob)**/*_callcanvas.json.bak',
];

/**
 * 作業ツリーのスナップショット（tree の hash）。未追跡ファイルを含み、.gitignore に当たるファイルは含まない
 * （`git add -A` と同じ。CallCanvas 自身の出力も含まない）。利用者のインデックス・HEAD・作業ツリーには触れない（一時インデックスに書いて write-tree）。
 * 一時インデックスは実際のインデックスを写してから始める: 空から始めると、追跡しているが .gitignore に当たる
 * ファイルとサブモジュールが落ちて削除に見える（実際の作業の再現で確認）。写したインデックスの stat 情報で
 * 変わっていないファイルは読み直さない。
 */
export async function snapshotWorktree(cwd: string): Promise<string> {
    const indexPath = (await gitText(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])).trim();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'callcanvas-live-'));
    const tmpIndex = path.join(tmpDir, 'index');
    try {
        if (fs.existsSync(indexPath)) fs.copyFileSync(indexPath, tmpIndex);
        const env = { GIT_INDEX_FILE: tmpIndex };
        await gitText(cwd, ['add', '-A', '--', '.', ...CALLCANVAS_OUTPUT_PATHSPECS], undefined, env);
        return (await gitText(cwd, ['write-tree'], undefined, env)).trim();
    } finally {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 一時ファイル */ }
    }
}

/**
 * 2 つのスナップショットに CallCanvas 自身の出力以外の差があるか。出力が追跡済みになると（AI の `git add -A`）
 * tree の hash は変わるが、キャンバスに出る差は変わらない
 */
export async function snapshotsDiffer(cwd: string, a: string, b: string): Promise<boolean> {
    if (a === b) return false;
    const r = await runGit(cwd, ['diff', '--quiet', '--no-ext-diff', '--ignore-submodules=dirty', a, b, '--', '.', ...CALLCANVAS_OUTPUT_PATHSPECS]);
    if (r.code === 0) return false;
    if (r.code === 1) return true;
    throw new Error(`git diff ${a} ${b} failed: ${r.stderr.trim()}`);
}

/** ライブの base を完全な hash にする（コミットか tree。tree はスナップショット） */
export async function resolveLiveBase(cwd: string, base: string): Promise<string> {
    const v = (base || '').trim();
    if (!v || v.startsWith('-')) throw new Error(`Invalid revision: '${base}'`);
    const r = await runGit(cwd, ['rev-parse', '--verify', '--quiet', `${v}^{tree}`]);
    if (r.code !== 0) throw new Error(`Unknown revision: '${base}'`);
    const full = await runGit(cwd, ['rev-parse', '--verify', '--quiet', v]);
    return full.stdout.toString('utf-8').trim();
}

/**
 * 対象を hash に解決する。コミットが親を持たない（ルート）なら空ツリーと比べる。ワークベンチは HEAD と作業ツリー。
 * 範囲は `A..B` なら A と B、`A...B` なら merge-base(A, B) と B（git diff A...B と同じ。複数あれば git merge-base が返す 1 つ）
 */
export async function resolveChangeSetTarget(cwd: string, target: ChangeSetTarget): Promise<ResolvedChangeSet> {
    if (target.kind === 'workbench') {
        return { base: await resolveCommit(cwd, 'HEAD'), head: null };
    }
    if (target.kind === 'live') {
        return { base: await resolveLiveBase(cwd, target.base), head: await resolveLiveBase(cwd, target.head), excludeCallcanvasOutputs: true };
    }
    if (target.kind === 'range') {
        const from = await resolveCommit(cwd, target.base);
        const head = await resolveCommit(cwd, target.head);
        if (!target.threeDot) return { base: from, head };
        const mb = await runGit(cwd, ['merge-base', from, head]);
        if (mb.code === 1) throw new Error(`'${target.base}' と '${target.head}' に共通の祖先（merge-base）がありません`);
        if (mb.code !== 0) throw new Error(`git merge-base ${target.base} ${target.head} failed: ${mb.stderr.trim()}`);
        return { base: mb.stdout.toString('utf-8').trim().split('\n')[0], head };
    }
    const head = await resolveCommit(cwd, target.commit);
    const parent = await runGit(cwd, ['rev-parse', '--verify', '--quiet', `${head}^1`]);
    const base = parent.code === 0 ? parent.stdout.toString('utf-8').trim() : EMPTY_TREE_HASH;
    return { base, head };
}

/** 範囲の候補に出す直近のコミットの数（nvim の :CallCanvasChangeSet の一覧と同じ 20 件） */
export const RANGE_RECENT_COMMIT_COUNT = 20;

/**
 * 範囲（比較元 / 比較先）の候補 1 つ。rev は範囲に書く名前（ブランチ名・短縮 hash・HEAD）、hash は完全な hash
 * （base と同じものを比較先から外すのに使う）。current は今のブランチ
 */
export type RangeRevCandidate = { kind: 'branch' | 'commit' | 'head'; rev: string; hash: string; subject: string; date: string; current: boolean };

/** 範囲の候補の元: ローカルブランチ（git for-each-ref refs/heads の順）と直近のコミット（git log）。headHash は HEAD の完全な hash */
export type RangeRevSource = { branches: RangeRevCandidate[]; commits: RangeRevCandidate[]; headHash: string | null };

/** ローカルブランチと直近のコミット（範囲の候補の元）。コミットが無いリポジトリは空 */
export async function listRangeRevSource(cwd: string, count: number = RANGE_RECENT_COMMIT_COUNT): Promise<RangeRevSource> {
    const branches: RangeRevCandidate[] = [];
    const refs = await runGit(cwd, ['for-each-ref', 'refs/heads', '--format=%(HEAD)%09%(refname:short)%09%(objectname)%09%(committerdate:relative)%09%(subject)']);
    if (refs.code === 0) {
        for (const line of refs.stdout.toString('utf-8').split('\n')) {
            const m = /^(.)\t([^\t]*)\t([^\t]*)\t([^\t]*)\t(.*)$/.exec(line);
            if (m) branches.push({ kind: 'branch', rev: m[2], hash: m[3], date: m[4], subject: m[5], current: m[1] === '*' });
        }
    }
    const commits: RangeRevCandidate[] = [];
    const log = await runGit(cwd, ['log', `-${count}`, '--no-color', '--format=%h%x09%H%x09%cr%x09%s']);
    if (log.code === 0) {
        for (const line of log.stdout.toString('utf-8').split('\n')) {
            const m = /^([^\t]*)\t([^\t]*)\t([^\t]*)\t(.*)$/.exec(line);
            if (m) commits.push({ kind: 'commit', rev: m[1], hash: m[2], date: m[3], subject: m[4], current: false });
        }
    }
    const head = await runGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    return { branches, commits, headHash: head.code === 0 ? head.stdout.toString('utf-8').trim() : null };
}

/**
 * 範囲の候補の並び（純関数）。base（比較元）はローカルブランチ → 直近のコミット。head（比較先）は先頭が今のブランチ
 * （ブランチに居なければ HEAD）で、比較元と同じコミット（excludeHash）を指すものは出さない
 */
export function rangeRevCandidates(source: RangeRevSource, side: 'base' | 'head', excludeHash?: string): RangeRevCandidate[] {
    let list: RangeRevCandidate[];
    if (side === 'base') {
        list = [...source.branches, ...source.commits];
    } else {
        const current = source.branches.filter(b => b.current);
        const first: RangeRevCandidate[] = current.length > 0 ? current
            : source.headHash ? [{ kind: 'head', rev: 'HEAD', hash: source.headHash, subject: source.commits.find(c => c.hash === source.headHash)?.subject || '', date: '', current: true }]
            : [];
        list = [...first, ...source.branches.filter(b => !b.current), ...source.commits];
    }
    return excludeHash ? list.filter(c => c.hash !== excludeHash) : list;
}

/** a が b の祖先か（a と b が同じコミットも祖先。git merge-base --is-ancestor） */
export async function isAncestor(cwd: string, a: string, b: string): Promise<boolean> {
    const r = await runGit(cwd, ['merge-base', '--is-ancestor', a, b]);
    if (r.code === 0) return true;
    if (r.code === 1) return false;
    throw new Error(`git merge-base --is-ancestor ${a} ${b} failed: ${r.stderr.trim()}`);
}

/**
 * a と b が分岐しているか（どちらももう片方の祖先でない）。分岐していなければ A..B と A...B を選ぶ意味が無い
 * （a が祖先なら同じ差、b が祖先なら A...B は空）
 */
export async function isDiverged(cwd: string, a: string, b: string): Promise<boolean> {
    return !(await isAncestor(cwd, a, b)) && !(await isAncestor(cwd, b, a));
}

/** --name-status -z の出力 → パスごとの状態 */
function parseNameStatusZ(out: string): { status: ChangeStatus; filePath: string; oldPath?: string }[] {
    const parts = out.split('\0');
    const res: { status: ChangeStatus; filePath: string; oldPath?: string }[] = [];
    let i = 0;
    while (i < parts.length) {
        const code = parts[i];
        if (!code) { i++; continue; }
        const letter = code[0];
        if (letter === 'R' || letter === 'C') {
            const oldPath = parts[i + 1];
            const newPath = parts[i + 2];
            i += 3;
            if (letter === 'R') res.push({ status: 'renamed', filePath: newPath, oldPath });
            else res.push({ status: 'added', filePath: newPath });
            continue;
        }
        const p = parts[i + 1];
        i += 2;
        if (p === undefined) break;
        if (letter === 'A') res.push({ status: 'added', filePath: p });
        else if (letter === 'D') res.push({ status: 'deleted', filePath: p });
        else res.push({ status: 'modified', filePath: p }); // M / T / U 等
    }
    return res;
}

/**
 * 変更ファイル一覧（status・oldPath・binary・hunk）。git diff -M（リネーム検出）。
 * head が null（ワークベンチ）なら base（HEAD）と作業ツリーを比べる（git diff HEAD と同じ。未登録ファイルは含まない）。
 * 並びはパス順。
 */
export async function getChangeSetFiles(cwd: string, range: ResolvedChangeSet): Promise<ChangedFile[]> {
    const revs = range.head ? [range.base, range.head] : [range.base];
    const common = ['diff', '-M', '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=dirty'];
    const paths = range.excludeCallcanvasOutputs ? ['.', ...CALLCANVAS_OUTPUT_PATHSPECS] : [];
    const nameStatus = await gitText(cwd, [...common, '--name-status', '-z', ...revs, '--', ...paths]);
    // 本文の行はファイルの文字コード（Shift_JIS 等）のまま出るので、行ごとに読む（decodeGitOutput）
    const patchRun = await runGit(cwd, [...common, '--unified=0', '--src-prefix=a/', '--dst-prefix=b/', ...revs, '--', ...paths]);
    if (patchRun.code !== 0) throw new Error(`git diff failed: ${patchRun.stderr.trim()}`);
    const patch = decodeGitOutput(patchRun.stdout);

    const diffs = parseGitDiffDetailed(patch);
    const byPath = new Map<string, FileDiff>();
    for (const d of diffs) if (!byPath.has(d.filePath)) byPath.set(d.filePath, d);

    const files: ChangedFile[] = parseNameStatusZ(nameStatus).map(e => {
        const d = byPath.get(e.filePath);
        const f: ChangedFile = { filePath: e.filePath, status: e.status, binary: !!(d && d.binary), hunks: d ? d.hunks : [] };
        if (e.oldPath !== undefined) f.oldPath = e.oldPath;
        return f;
    });
    files.sort((a, b) => (a.filePath < b.filePath ? -1 : a.filePath > b.filePath ? 1 : 0));
    return files;
}

/** rev 時点のファイル内容（git show rev:path）。その時点に無ければ null */
export async function getFileAtRevision(cwd: string, rev: string, filePath: string): Promise<string | null> {
    if (!rev || rev.startsWith('-')) throw new Error(`Invalid revision: '${rev}'`);
    const r = await runGit(cwd, ['show', '--no-textconv', `${rev}:${filePath}`]);
    if (r.code !== 0) return null;
    return decodeSource(r.stdout);
}

/** head 時点の内容。head が null（作業ツリー）なら作業ツリーのファイルを読む。無ければ null */
export async function getHeadContent(cwd: string, range: ResolvedChangeSet, filePath: string): Promise<string | null> {
    if (range.head) return getFileAtRevision(cwd, range.head, filePath);
    try { return readSourceFile(path.join(cwd, filePath)); } catch { return null; }
}

/** base 時点の内容（削除ファイル・削除メソッドの表示用）。無ければ null */
export async function getBaseContent(cwd: string, range: ResolvedChangeSet, filePath: string): Promise<string | null> {
    return getFileAtRevision(cwd, range.base, filePath);
}

/**
 * head 時点の内容が作業ツリーと一致するか（パスごと）。head が null なら常に一致。
 * 比較は blob の hash（作業ツリー側は git hash-object で .gitattributes の改行変換等を通す）。
 * 両方に無いファイルは一致、片方にだけ有るファイルは不一致。
 */
export async function getWorktreeMatchMap(cwd: string, head: string | null, filePaths: string[]): Promise<Map<string, boolean>> {
    const res = new Map<string, boolean>();
    if (!head) {
        for (const p of filePaths) res.set(p, true);
        return res;
    }
    if (head.startsWith('-')) throw new Error(`Invalid revision: '${head}'`);
    const unique = Array.from(new Set(filePaths));
    if (unique.length === 0) return res;

    // head 側の blob hash（ls-tree -z: "<mode> <type> <hash>\t<path>"）
    const headHash = new Map<string, string>();
    const tree = await gitText(cwd, ['ls-tree', '-r', '-z', '--full-tree', head, '--', ...unique.map(p => `:(literal)${p}`)]);
    for (const rec of tree.split('\0').filter(Boolean)) {
        const tab = rec.indexOf('\t');
        const meta = rec.substring(0, tab).split(' ');
        if (meta[1] === 'blob') headHash.set(rec.substring(tab + 1), meta[2]);
    }

    // 作業ツリー側の hash（存在するファイルだけ）
    const existing = unique.filter(p => {
        try { return fs.statSync(path.join(cwd, p)).isFile(); } catch { return false; }
    });
    const wtHash = new Map<string, string>();
    if (existing.length > 0) {
        const out = await gitText(cwd, ['hash-object', '--stdin-paths'], existing.join('\n') + '\n');
        const hashes = out.split('\n').filter(Boolean);
        existing.forEach((p, i) => wtHash.set(p, hashes[i]));
    }

    for (const p of unique) {
        const h = headHash.get(p);
        const w = wtHash.get(p);
        res.set(p, h === w);
    }
    return res;
}

/** 1 ファイル版の getWorktreeMatchMap */
export async function isHeadContentSameAsWorktree(cwd: string, head: string | null, filePath: string): Promise<boolean> {
    const m = await getWorktreeMatchMap(cwd, head, [filePath]);
    return m.get(filePath) === true;
}

const CLIENTSIDE_EXTENSIONS = new Set([
    // テンプレート: JS 拡張の TEMPLATE_EXTENSIONS（vscode-javascript-call-hierarchy/src/templateIncludeResolver.ts）と同じ
    '.html', '.htm', '.jsp', '.jspf', '.ftl', '.ftlh', '.mayaa',
    // JS / TS: viewer の detectAnalysisLanguage（src/methodExtractor.ts）が JS / TS 拡張に回す拡張子と同じ
    '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx',
]);

/**
 * ファイルパスをブロックに分類する。拡張子（大小文字無視）で決め、分類できないものはすべて other。
 * java: .java / csharp: .cs / clientside: 既存の JS・TS 拡張が扱うテンプレートと JS・TS / xml: .xml / sql: .sql
 */
export function classifyBlock(filePath: string): BlockKind {
    const base = (filePath || '').split(/[\\/]/).pop() || '';
    const dot = base.lastIndexOf('.');
    if (dot < 0) return 'other';
    const ext = base.substring(dot).toLowerCase();
    if (ext === '.java') return 'java';
    if (ext === '.cs') return 'csharp';
    if (ext === '.xml') return 'xml';
    if (ext === '.sql') return 'sql';
    if (CLIENTSIDE_EXTENSIONS.has(ext)) return 'clientside';
    return 'other';
}

/** ファイルをブロックごとに分ける。全ブロックのキーを持ち、入力の数 = 各配列の長さの合計 */
export function classifyFiles<T extends { filePath: string }>(files: T[]): Record<BlockKind, T[]> {
    const res: Record<BlockKind, T[]> = { java: [], csharp: [], clientside: [], xml: [], sql: [], other: [] };
    for (const f of files) res[classifyBlock(f.filePath)].push(f);
    return res;
}

/**
 * Get commit changes from git and send to webview
 */
export async function getCommitChanges(commitHash: string, panel: vscode.WebviewPanel): Promise<void> {
    try {
        const workspaceFolders = vscode.workspace.workspaceFolders;
        if (!workspaceFolders || workspaceFolders.length === 0) {
            vscode.window.showErrorMessage('No workspace folder open');
            return;
        }

        const workspaceRoot = workspaceFolders[0].uri.fsPath;
        // 本文の行はファイルの文字コードのまま出るので Buffer で受けて行ごとに読む（シェルは通さない）
        execFile('git', ['show', '-m', commitHash, '--unified=0', '--no-color'], { cwd: workspaceRoot, maxBuffer: 10 * 1024 * 1024, encoding: 'buffer' }, (error, stdout, stderr) => {
            if (error) {
                vscode.window.showErrorMessage(`Git error: ${stderr.toString('utf-8') || error.message}`);
                return;
            }

            const diffs = parseGitDiffDetailed(decodeGitOutput(stdout));
            panel.webview.postMessage({
                command: 'commitDiffDetails',
                diffs: diffs
            });
            vscode.window.showInformationMessage(`Found changes in ${diffs.length} file(s)`);
        });
    } catch (error) {
        vscode.window.showErrorMessage(`Failed to get commit changes: ${error}`);
    }
}

/**
 * Get workbench (uncommitted) changes and send to webview.
 * Uses git diff HEAD: working tree + staged vs HEAD.
 */
export async function getWorkbenchChanges(panel: vscode.WebviewPanel): Promise<void> {
    try {
        const workspaceFolders = vscode.workspace.workspaceFolders;
        if (!workspaceFolders || workspaceFolders.length === 0) {
            vscode.window.showErrorMessage('No workspace folder open');
            return;
        }

        const workspaceRoot = workspaceFolders[0].uri.fsPath;
        execFile('git', ['diff', 'HEAD', '--unified=0', '--no-color'], { cwd: workspaceRoot, maxBuffer: 10 * 1024 * 1024, encoding: 'buffer' }, (error, stdout, stderr) => {
            if (error) {
                vscode.window.showErrorMessage(`Git error: ${stderr.toString('utf-8') || error.message}`);
                return;
            }

            const diffs = parseGitDiffDetailed(decodeGitOutput(stdout));
            panel.webview.postMessage({
                command: 'commitDiffDetails',
                diffs: diffs
            });
            vscode.window.showInformationMessage(`ワークベンチの変更: ${diffs.length} ファイル`);
        });
    } catch (error) {
        vscode.window.showErrorMessage(`Failed to get workbench changes: ${error}`);
    }
}
