package tools.depquery;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import tools.depquery.CallIndexModels.SymbolEntry;
import tools.depquery.CallIndexModels.SymbolRef;
import tools.depquery.JdtCallCollector.FileResult;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;

import static tools.depquery.DiagnosticLogger.*;

/**
 * ファイル依存キャンバス（Viewer の「📁 ファイル単位で表示」）の元を作る（{@code --file-deps <input.json>}）。
 *
 * <p>入力 {@code {"files": ["<パス>", ...]}}（workspace からの相対か絶対。.java のみ）の各ファイルを JDT で解析し、
 * ファイル全文のウィンドウと、ファイル間の依存を出す。依存は「ソースに書かれた型参照」:
 * クラス宣言の extends / implements・注釈・フィールドの型（@Autowired 等の注入）・コンストラクタ引数の型・本体の型参照の
 * どれでも、宣言が別の入力ファイルにある型を指していれば from → to の線にする。import は見ない
 * （同じパッケージの型は import が要らず、使われていない import は依存ではないため）。参照の種類は区別しない。
 * 入力に無いファイルへの参照と自分自身への参照は線にしない。インデックスは使わない（渡したファイルだけを解析する）。
 *
 * <p>出力（{@code <out>/file-deps.json}、stderr に {@code [FILE_DEPS_FILE]<パス>}）:
 * <pre>
 * { "windows": [{id, filePath, displayName, startLine: 1, code, windowType: "file", refs?}],   // 入力の順
 *   "symbols": {...},                                   // refs が参照する宣言（キャンバスの symbols と同じ契約）
 *   "fileDeps": [{from, to, lines: [...]}] }            // lines は from の中で to の型を参照している行（昇順・重複なし）
 * </pre>
 * 読めない・.java でない入力はエラー（終了コード 2）。
 */
final class FileDepsAnalyzer {
    static final String OUTPUT_FILE_NAME = "file-deps.json";

    static final class FileDepsException extends Exception {
        FileDepsException(String message) {
            super(message);
        }
    }

    static void run(AnalyzerConfig cfg) throws Exception {
        Path workspace = (cfg.workspace != null ? cfg.workspace : Paths.get(".")).toAbsolutePath().normalize();
        List<Path> files = readInput(cfg.fileDepsPath, workspace);
        JSONObject out = analyze(cfg, workspace, files);
        Files.createDirectories(cfg.outDir);
        Path outPath = cfg.outDir.resolve(OUTPUT_FILE_NAME);
        Files.writeString(outPath, out.toString(2));
        protocol("[FILE_DEPS_FILE]" + outPath.toAbsolutePath());
        alwaysPrint("Wrote: " + outPath.toAbsolutePath());
    }

    static List<Path> readInput(Path inputPath, Path workspace) throws FileDepsException {
        JSONArray arr;
        try {
            arr = new JSONObject(Files.readString(inputPath, StandardCharsets.UTF_8)).getJSONArray("files");
        } catch (IOException | JSONException e) {
            throw new FileDepsException("Cannot read file deps input " + inputPath + ": " + e.getMessage());
        }
        LinkedHashSet<Path> files = new LinkedHashSet<>();
        List<String> bad = new ArrayList<>();
        for (int i = 0; i < arr.length(); i++) {
            String s = arr.optString(i, null);
            if (s == null || s.isEmpty()) continue;
            Path p = Path.of(s);
            Path abs = (p.isAbsolute() ? p : workspace.resolve(p)).normalize();
            if (!abs.toString().endsWith(".java") || !Files.isRegularFile(abs)) {
                bad.add(s);
                continue;
            }
            files.add(abs);
        }
        if (!bad.isEmpty()) {
            throw new FileDepsException("Not a readable .java file: " + String.join(", ", bad));
        }
        return new ArrayList<>(files);
    }

    static JSONObject analyze(AnalyzerConfig cfg, Path workspace, List<Path> files) throws IOException, FileDepsException {
        Map<Path, FileResult> byFile = new HashMap<>();
        Map<String, SymbolEntry> declared = new HashMap<>();
        if (!files.isEmpty()) {
            for (FileResult r : new JdtCallCollector(cfg).collectFileRefs().analyze(files)) {
                byFile.put(r.file().toAbsolutePath().normalize(), r);
                declared.putAll(r.symbols());
            }
        }
        List<String> failed = new ArrayList<>();
        for (Path f : files) if (!byFile.containsKey(f)) failed.add(workspace.relativize(f).toString());
        if (!failed.isEmpty()) throw new FileDepsException("Failed to analyze: " + String.join(", ", failed));

        // 入力に無いファイルにある宣言（定義へ移動の先）も引けるように、そのファイルも解析しておく（参照は集めない）
        Set<String> missing = new TreeSet<>();
        for (FileResult r : byFile.values()) {
            for (String s : r.fileRefs()) {
                SymbolRef ref = SymbolRef.decode(s);
                if (ref != null && !declared.containsKey(ref.symbol())) missing.add(ref.symbol());
            }
        }
        if (!missing.isEmpty()) {
            SourceLocator locator = new SourceLocator(cfg.srcRoots);
            Set<Path> need = new LinkedHashSet<>();
            for (String key : missing) {
                int h = key.indexOf('#');
                Path f = locator.resolveClassFile(h < 0 ? key : key.substring(0, h));
                if (f != null && !byFile.containsKey(f.toAbsolutePath().normalize())) need.add(f);
            }
            if (!need.isEmpty()) {
                for (FileResult r : new JdtCallCollector(cfg).analyze(new ArrayList<>(need))) declared.putAll(r.symbols());
            }
        }

        Map<Path, String> windowIds = new HashMap<>();
        for (int i = 0; i < files.size(); i++) windowIds.put(files.get(i), "file-" + (i + 1));

        JSONArray windows = new JSONArray();
        JSONArray deps = new JSONArray();
        Map<String, SymbolEntry> usedSymbols = new TreeMap<>();
        for (Path f : files) {
            FileResult r = byFile.get(f);
            List<SymbolRef> refs = new ArrayList<>();
            // to のウィンドウ → 参照している行（to は入力の順に並べる）
            Map<Path, TreeSet<Integer>> targets = new TreeMap<>(Comparator.comparingInt(files::indexOf));
            for (String s : r.fileRefs()) {
                SymbolRef ref = SymbolRef.decode(s);
                if (ref == null) continue;
                SymbolEntry e = declared.get(ref.symbol());
                if (e == null) continue;
                refs.add(ref);
                usedSymbols.put(ref.symbol(), e);
                if (!e.isType() || e.file == null) continue;
                Path to = Path.of(e.file).toAbsolutePath().normalize();
                if (to.equals(f) || !windowIds.containsKey(to)) continue;
                targets.computeIfAbsent(to, k -> new TreeSet<>()).add(ref.line());
            }
            windows.put(window(windowIds.get(f), f, refs, cfg, workspace));
            targets.forEach((to, lines) -> deps.put(new JSONObject()
                    .put("from", windowIds.get(f))
                    .put("to", windowIds.get(to))
                    .put("lines", new JSONArray(lines))));
        }

        JSONObject out = new JSONObject();
        out.put("windows", windows);
        out.put("symbols", OutputGenerator.symbolsJson(usedSymbols, cfg.srcRoots, workspace));
        out.put("fileDeps", deps);
        info("[INFO] File deps: " + files.size() + " files, " + deps.length() + " dependencies");
        return out;
    }

    private static JSONObject window(String id, Path file, List<SymbolRef> refs, AnalyzerConfig cfg, Path workspace)
            throws IOException {
        JSONObject w = new JSONObject();
        w.put("id", id);
        w.put("filePath", OutputGenerator.toRelativePath(file.toString(), cfg.srcRoots, workspace));
        w.put("displayName", file.getFileName().toString());
        w.put("startLine", 1);
        w.put("code", String.join("\n", Files.readAllLines(file, StandardCharsets.UTF_8)));
        w.put("windowType", "file");
        if (!refs.isEmpty()) {
            refs.sort(Comparator.comparingInt(SymbolRef::line).thenComparingInt(SymbolRef::col));
            JSONArray arr = new JSONArray();
            for (SymbolRef r : refs) {
                arr.put(new JSONObject().put("line", r.line()).put("col", r.col()).put("len", r.len()).put("symbol", r.symbol()));
            }
            w.put("refs", arr);
        }
        return w;
    }
}
