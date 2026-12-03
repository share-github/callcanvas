using System.Text;
using System.Text.Json.Nodes;
using Microsoft.CodeAnalysis.Text;

namespace CallCanvas.CsAnalyzer;

/// <summary>
/// C# の呼び出しインデックス（Java の call-index に当たるもの）。Roslyn で取り出した事実（RoslynFacts と同じもの）を
/// ソリューションのディレクトリの .callcanvas-cache/cs/&lt;ソリューションのファイル名&gt;/ に置き、解析はそこから辿る（IndexFacts）。
///
///   current         いまの世代のディレクトリ名（書き換えは新しい世代を書いてからこれを差し替える。読む側は途中の状態を見ない）
///   &lt;世代&gt;/meta.json   版・ファイルの順と更新時刻・プロジェクトのディレクトリの .cs・プロジェクトの入力・プロジェクトの指紋・生成コードの API・refs の位置
///   &lt;世代&gt;/facts.jsonl 1 行 1 ファイル: メンバー・呼び出し・override の関係・宣言しているシンボル
///   &lt;世代&gt;/refs.jsonl  1 行 1 ファイル: 参照（ウィンドウ・ファイル単位の表示で要るファイルだけ読む）
///   &lt;世代&gt;/deps.jsonl  1 行 1 ファイル: 差分更新の依存情報（使っている名前・依存している型・宣言している API。更新のときだけ読む）
///
/// パス・メンバーの Id はインデックスの根（ソリューションのディレクトリ）からの相対で持つ。
/// 版（Version）を上げたら拡張の CS_INDEX_VERSION も一緒に上げる。
/// </summary>
public sealed class CallIndex
{
    // 2: イベント・デリゲートの発火（facts の r）と登録（e）を足した
    public const int Version = 2;

    public string ProjectFile { get; }
    public string Root { get; }
    public string Dir { get; }

    public CallIndex(string projectFile)
    {
        ProjectFile = projectFile;
        Root = Path.GetDirectoryName(projectFile)!;
        Dir = Path.Combine(Root, ".callcanvas-cache", "cs", Path.GetFileName(projectFile));
    }

    string LockPath => Dir + ".lock";
    string CurrentPath => Path.Combine(Dir, "current");

    /// <summary>いまの世代のディレクトリ（無ければ null）</summary>
    public string? CurrentGeneration()
    {
        try
        {
            var name = File.ReadAllText(CurrentPath).Trim();
            var dir = Path.Combine(Dir, name);
            return name.Length > 0 && File.Exists(Path.Combine(dir, "meta.json")) ? dir : null;
        }
        catch (IOException)
        {
            return null;
        }
    }

    /// <summary>meta.json（無い・版違いなら null。理由は reason）</summary>
    public JsonObject? ReadMeta(out string? reason)
    {
        var gen = CurrentGeneration();
        if (gen == null)
        {
            reason = "no index";
            return null;
        }
        var meta = JsonNode.Parse(File.ReadAllText(Path.Combine(gen, "meta.json")))!.AsObject();
        if ((int?)meta["version"] != Version)
        {
            reason = $"index version {(int?)meta["version"]} (expected {Version})";
            return null;
        }
        reason = null;
        return meta;
    }

    public string Abs(string rel) => Path.GetFullPath(Path.Combine(Root, rel));
    public string Rel(string abs) => Path.GetRelativePath(Root, abs).Replace(Path.DirectorySeparatorChar, '/');
    public string AbsId(string relId) => Abs(relId[..relId.IndexOf('|')]) + relId[relId.IndexOf('|')..];
    public string RelId(string absId) => Rel(absId[..absId.IndexOf('|')]) + absId[absId.IndexOf('|')..];

    /// <summary>
    /// インデックスが今のディスクと合っていなければその理由（合っていれば null）: インデックスにあるファイルの更新時刻とサイズ・
    /// プロジェクトのディレクトリの .cs の追加と削除・プロジェクトの入力（常駐の読み直しと同じ定義）
    /// </summary>
    public string? StaleReason(JsonObject meta)
    {
        foreach (var (rel, stamp) in meta["stamps"]!.AsObject())
        {
            if (Stamp.Of(Abs(rel)) != ReadStamp(stamp!)) return "changed " + rel;
        }
        foreach (var (rel, stamp) in meta["inputs"]!.AsObject())
        {
            if (Stamp.Of(Abs(rel)) != ReadStamp(stamp!)) return "changed " + rel;
        }
        var disk = ProjectInputs.DiskSources(meta["projectDirs"]!.AsArray().Select(d => Abs((string)d!)).ToList());
        var indexed = meta["disk"]!.AsArray().Select(d => Abs((string)d!)).ToHashSet(StringComparer.Ordinal);
        if (!disk.SetEquals(indexed))
        {
            var added = disk.Except(indexed).FirstOrDefault();
            return added != null ? "added " + Rel(added) : "removed " + Rel(indexed.Except(disk).First());
        }
        return null;
    }

    public static JsonArray WriteStamp(Stamp s) => new(s.Ticks, s.Length);
    public static Stamp ReadStamp(JsonNode node) => new((long)node[0]!, (long)node[1]!);

    /// <summary>構築・更新を 1 つずつにする（別プロセスの構築中は待つ）</summary>
    public async Task<IDisposable> LockAsync(Action<string> log)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(LockPath)!);
        var waited = false;
        while (true)
        {
            try
            {
                return new FileStream(LockPath, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
            }
            catch (IOException)
            {
                if (!waited) log("[INFO] waiting for another index build: " + LockPath);
                waited = true;
                await Task.Delay(200);
            }
        }
    }

    /// <summary>新しい世代として書き、current を差し替える（古い世代は消す）</summary>
    public void Write(IndexData data)
    {
        Directory.CreateDirectory(Dir);
        var name = "gen-" + DateTime.UtcNow.ToString("yyyyMMddHHmmssfff") + "-" + Guid.NewGuid().ToString("N")[..8];
        var gen = Path.Combine(Dir, name);
        Directory.CreateDirectory(gen);
        var refsOffsets = new JsonObject();
        using (var facts = new StreamWriter(Path.Combine(gen, "facts.jsonl"), false, new UTF8Encoding(false)))
        using (var deps = new StreamWriter(Path.Combine(gen, "deps.jsonl"), false, new UTF8Encoding(false)))
        using (var refs = new FileStream(Path.Combine(gen, "refs.jsonl"), FileMode.Create))
        {
            // 行の区切りは OS によらず LF（refs.jsonl はバイト位置で引くので 3 つとも揃える）
            facts.NewLine = "\n";
            deps.NewLine = "\n";
            foreach (var file in data.Files)
            {
                facts.WriteLine(file.Facts);
                deps.WriteLine(file.Deps.ToJson().ToJsonString());
                var bytes = Encoding.UTF8.GetBytes(file.Refs + "\n");
                refsOffsets[file.Rel] = new JsonArray(refs.Position, bytes.Length);
                refs.Write(bytes);
            }
        }
        var meta = data.Meta.DeepClone().AsObject();
        meta["version"] = Version;
        meta["refs"] = refsOffsets;
        File.WriteAllText(Path.Combine(gen, "meta.json"), meta.ToJsonString());

        var tmp = CurrentPath + ".tmp";
        File.WriteAllText(tmp, name);
        File.Move(tmp, CurrentPath, overwrite: true);
        foreach (var old in Directory.GetDirectories(Dir).Where(d => Path.GetFileName(d) != name))
        {
            try { Directory.Delete(old, recursive: true); } catch (IOException) { /* 読んでいる最中なら次の書き込みで消す */ }
        }
    }

    /// <summary>更新のために全部読む（版が合わなければ null）</summary>
    public IndexData? ReadAll()
    {
        var meta = ReadMeta(out _);
        var gen = CurrentGeneration();
        if (meta == null || gen == null) return null;
        var facts = File.ReadAllLines(Path.Combine(gen, "facts.jsonl"));
        var deps = File.ReadAllLines(Path.Combine(gen, "deps.jsonl"));
        var refsBytes = File.ReadAllBytes(Path.Combine(gen, "refs.jsonl"));
        var offsets = meta["refs"]!.AsObject();
        var files = new List<FileRecord>();
        for (var i = 0; i < facts.Length; i++)
        {
            var depsJson = JsonNode.Parse(deps[i])!.AsObject();
            var rel = (string)depsJson["f"]!;
            var off = offsets[rel]!;
            var refs = Encoding.UTF8.GetString(refsBytes, (int)(long)off[0]!, (int)off[1]! - 1);
            files.Add(new FileRecord { Rel = rel, Facts = facts[i], Refs = refs, Deps = FileDepsInfo.FromJson(depsJson) });
        }
        meta.Remove("refs");
        return new IndexData(meta, files);
    }
}

/// <summary>インデックスの中身（更新のときにメモリに持つ）</summary>
public sealed record IndexData(JsonObject Meta, List<FileRecord> Files);

/// <summary>1 ファイルの事実（facts.jsonl・refs.jsonl の 1 行）と依存情報</summary>
public sealed class FileRecord
{
    public required string Rel { get; init; }
    public required string Facts { get; init; }
    public required string Refs { get; init; }
    public required FileDepsInfo Deps { get; init; }
}

/// <summary>
/// インデックスから読む事実（RoslynFacts と同じ答えを返す。IndexTest で確かめる）。
/// facts.jsonl は最初に全部読み、refs は要るファイルの行だけ読む。ソースの本文はディスクから読む（インデックスはディスクと合っているときだけ使う）
/// </summary>
public sealed class IndexFacts : IFactSource
{
    readonly CallIndex _index;
    readonly string _gen;
    readonly JsonObject _refOffsets;
    readonly Dictionary<string, List<Member>> _members = new(StringComparer.Ordinal);
    readonly Dictionary<string, Member> _byId = new(StringComparer.Ordinal);
    readonly Dictionary<string, List<CallFact>> _calls = new(StringComparer.Ordinal);
    readonly Dictionary<string, List<OverrideFact>> _overrides = new(StringComparer.Ordinal);
    readonly Dictionary<string, List<RaiseFact>> _raises = new(StringComparer.Ordinal);
    readonly Dictionary<string, List<SubscribeFact>> _subscriptions = new(StringComparer.Ordinal);
    readonly Dictionary<string, JsonObject> _symbols = new(StringComparer.Ordinal);
    readonly Dictionary<string, IReadOnlyList<SymbolRef>> _refs = new(StringComparer.Ordinal);
    readonly Dictionary<string, SourceText> _texts = new(StringComparer.Ordinal);

    public IReadOnlyList<string> Files { get; }
    /// <summary>読んだ世代（常駐で読み直しが要るかの判断に使う）</summary>
    public string Generation => _gen;

    public IndexFacts(CallIndex index, string generation, JsonObject meta)
    {
        _index = index;
        _gen = generation;
        _refOffsets = meta["refs"]!.AsObject();
        var files = new List<string>();
        foreach (var line in File.ReadLines(Path.Combine(generation, "facts.jsonl")))
        {
            var facts = JsonNode.Parse(line)!.AsObject();
            var file = index.Abs((string)facts["f"]!);
            files.Add(file);
            var members = new List<Member>();
            var callsOfMembers = facts["c"]!.AsArray();
            var raisesOfMembers = facts["r"]!.AsArray();
            var i = 0;
            foreach (var m in facts["m"]!.AsArray())
            {
                var signature = (string)m![0]!;
                var member = new Member
                {
                    Id = Member.MakeId(file, signature, (int)m[1]!),
                    Signature = signature,
                    DisplayName = (string)m[2]!,
                    FilePath = file,
                    StartLine = (int)m[3]!,
                    EndLine = (int)m[4]!,
                    NameLine = (int)m[5]!,
                    Span = new SpanPosition((int)m[6]!, (int)m[7]!, (int)m[8]!, (int)m[9]!),
                };
                members.Add(member);
                _byId[member.Id] = member;
                _calls[member.Id] = callsOfMembers[i]!.AsArray()
                    .Select(c => new CallFact(index.AbsId((string)c![0]!), (int)c[1]!, (int)c[2]!, (int)c[3]!)).ToList();
                _raises[member.Id] = raisesOfMembers[i++]!.AsArray()
                    .Select(r => new RaiseFact((string)r![0]!, (int)r[1]!, (int)r[2]!, (int)r[3]!)).ToList();
            }
            _members[file] = members;
            _overrides[file] = facts["o"]!.AsArray().Select(o => new OverrideFact(index.AbsId((string)o![0]!), index.AbsId((string)o[1]!))).ToList();
            _subscriptions[file] = facts["e"]!.AsArray()
                .Select(e => new SubscribeFact((string)e![0]!, index.AbsId((string)e[1]!), (string)e[2]!, (bool)e[3]!)).ToList();
            foreach (var s in facts["s"]!.AsArray())
            {
                var key = (string)s![0]!;
                var entry = s[1]!.DeepClone().AsObject();
                entry["filePath"] = index.Abs((string)entry["filePath"]!);
                // 宣言が複数のファイルにある（partial の型）ときはパスの順で先のもの（RoslynFacts.SourceLocationAsync と同じ）
                if (!_symbols.TryGetValue(key, out var existing) || string.CompareOrdinal(file, (string)existing["filePath"]!) < 0)
                {
                    _symbols[key] = entry;
                }
            }
        }
        Files = files;
    }

    public Task<IReadOnlyList<Member>> MembersAsync(string file) =>
        Task.FromResult<IReadOnlyList<Member>>(_members.TryGetValue(file, out var list) ? list : []);

    public Task<Member?> MemberAsync(string id) => Task.FromResult(_byId.GetValueOrDefault(id));

    public Task<IReadOnlyList<CallFact>> CallsAsync(Member member) =>
        Task.FromResult<IReadOnlyList<CallFact>>(_calls.TryGetValue(member.Id, out var list) ? list : []);

    public Task<IReadOnlyList<OverrideFact>> OverridesAsync(string file) =>
        Task.FromResult<IReadOnlyList<OverrideFact>>(_overrides.TryGetValue(file, out var list) ? list : []);

    public Task<IReadOnlyList<RaiseFact>> RaisesAsync(Member member) =>
        Task.FromResult<IReadOnlyList<RaiseFact>>(_raises.TryGetValue(member.Id, out var list) ? list : []);

    public Task<IReadOnlyList<SubscribeFact>> SubscriptionsAsync(string file) =>
        Task.FromResult<IReadOnlyList<SubscribeFact>>(_subscriptions.TryGetValue(file, out var list) ? list : []);

    public async Task<IReadOnlyList<SymbolRef>?> FileRefsAsync(string file)
    {
        if (_refs.TryGetValue(file, out var cached)) return cached;
        if (_refOffsets[_index.Rel(file)] is not JsonArray offset) return null;
        var buffer = new byte[(int)offset[1]!];
        await using (var stream = new FileStream(Path.Combine(_gen, "refs.jsonl"), FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
        {
            stream.Position = (long)offset[0]!;
            await stream.ReadExactlyAsync(buffer);
        }
        var refs = JsonNode.Parse(buffer)!.AsArray()
            .Select(r => new SymbolRef((int)r![0]!, (int)r[1]!, (int)r[2]!, (string)r[3]!)).ToList();
        _refs[file] = refs;
        return refs;
    }

    public Task<JsonObject?> SymbolAsync(string key) => Task.FromResult(_symbols.GetValueOrDefault(key));

    public Task<SourceText> TextAsync(string file)
    {
        if (!_texts.TryGetValue(file, out var text))
        {
            // Roslyn が読むときと同じ（BOM は除き、改行はそのまま。UTF-8 でなければ ANSI コードページ）
            text = SourceText.From(SourceFiles.ReadText(file), Encoding.UTF8);
            _texts[file] = text;
        }
        return Task.FromResult(text);
    }
}
