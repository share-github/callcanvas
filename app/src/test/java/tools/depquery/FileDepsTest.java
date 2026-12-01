package tools.depquery;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.*;
import java.util.stream.Stream;

import static org.junit.jupiter.api.Assertions.*;

/**
 * --file-deps（ファイル依存キャンバス）: ソースに書かれた型参照でファイル間の依存を出すこと。
 *
 * <p>線になるもの: implements / extends（同じパッケージで import 無し）・クラスとフィールドの注釈（ソースにある注釈型）・
 * フィールドの型（注入）・型引数・コンストラクタ引数の型・ネストした型（外側のファイルへ）。
 * 線にならないもの: 使われていない import・{@code import x.*} の使っていない型・ライブラリの型・自分自身・入力に無いファイル
 * （ただし宣言は symbols に出す）。lines・ウィンドウ（全文・windowType file）・読めない入力のエラー。
 */
public class FileDepsTest {

    private static Path jarPath;

    @BeforeAll
    static void setup() throws Exception {
        Path cur = Path.of(System.getProperty("user.dir")).toAbsolutePath();
        Path workspaceRoot = cur.getFileName().toString().equals("app") ? cur.getParent() : cur;
        try (Stream<Path> s = Files.list(workspaceRoot.resolve("app/build/libs"))) {
            jarPath = s.filter(p -> p.getFileName().toString().matches("java-call-hierarchy-analyzer-.*\\.jar"))
                    .max(Comparator.comparingLong(p -> p.toFile().lastModified()))
                    .orElseThrow(() -> new IllegalStateException("Run './gradlew shadowJar' first"));
        }
    }

    private static final String CONTROLLER = """
            package c;

            import p.Greeter;
            import p.Inject;
            import p.Item;
            import p.Outer;
            import q.Unused;
            import q.*;
            import java.util.List;

            @Inject
            public class Controller {
                @Inject
                private Greeter greeter;
                private final List<Item> items;

                public Controller(Outer.Inner inner, List<Item> items) {
                    this.items = items;
                }

                public String run() {
                    Controller self = this;
                    return greeter.greet() + self.hashCode();
                }
            }
            """;

    private static final String GREETER_IMPL = """
            package p;

            public class GreeterImpl extends Base
                    implements Greeter {
                public String greet() {
                    return "hi";
                }
            }
            """;

    private static Path newProject() throws Exception {
        Path project = Files.createTempDirectory("file-deps-");
        Path src = project.resolve("src/main/java");
        write(src, "c/Controller.java", CONTROLLER);
        write(src, "p/GreeterImpl.java", GREETER_IMPL);
        write(src, "p/Greeter.java", "package p;\n\npublic interface Greeter {\n    String greet();\n}\n");
        write(src, "p/Base.java", "package p;\n\npublic class Base {\n}\n");
        write(src, "p/Inject.java", "package p;\n\npublic @interface Inject {\n}\n");
        write(src, "p/Item.java", "package p;\n\npublic class Item {\n}\n");
        write(src, "p/Outer.java", "package p;\n\npublic class Outer {\n    public static class Inner {\n    }\n}\n");
        write(src, "q/Unused.java", "package q;\n\npublic class Unused {\n}\n");
        write(src, "q/Wild.java", "package q;\n\npublic class Wild {\n}\n");
        return project;
    }

    private static void write(Path src, String rel, String content) throws Exception {
        Path f = src.resolve(rel);
        Files.createDirectories(f.getParent());
        Files.writeString(f, content, StandardCharsets.UTF_8);
    }

    private static final List<String> ALL = List.of(
            "src/main/java/c/Controller.java", "src/main/java/p/GreeterImpl.java", "src/main/java/p/Greeter.java",
            "src/main/java/p/Base.java", "src/main/java/p/Inject.java", "src/main/java/p/Item.java",
            "src/main/java/p/Outer.java", "src/main/java/q/Unused.java", "src/main/java/q/Wild.java");

    /** fileDeps を "from のファイル名 -> to のファイル名" → lines にする */
    private static Map<String, List<Integer>> deps(JSONObject out) {
        Map<String, String> names = new HashMap<>();
        JSONArray windows = out.getJSONArray("windows");
        for (int i = 0; i < windows.length(); i++) {
            names.put(windows.getJSONObject(i).getString("id"), windows.getJSONObject(i).getString("displayName"));
        }
        Map<String, List<Integer>> result = new TreeMap<>();
        JSONArray deps = out.getJSONArray("fileDeps");
        for (int i = 0; i < deps.length(); i++) {
            JSONObject d = deps.getJSONObject(i);
            List<Integer> lines = new ArrayList<>();
            d.getJSONArray("lines").forEach(o -> lines.add((Integer) o));
            result.put(names.get(d.getString("from")) + " -> " + names.get(d.getString("to")), lines);
        }
        return result;
    }

    @Test
    void writtenTypeReferencesBecomeFileDependencies() throws Exception {
        Path project = newProject();
        JSONObject out = analyze(project, ALL);
        Map<String, List<Integer>> expected = new TreeMap<>();
        expected.put("Controller.java -> Inject.java", List.of(11, 13));   // クラス・フィールドの注釈
        expected.put("Controller.java -> Greeter.java", List.of(14));      // フィールドの型（注入）
        expected.put("Controller.java -> Item.java", List.of(15, 17));     // 型引数・コンストラクタ引数
        expected.put("Controller.java -> Outer.java", List.of(17));        // ネストした型は外側のファイルへ
        expected.put("GreeterImpl.java -> Base.java", List.of(3));         // extends
        expected.put("GreeterImpl.java -> Greeter.java", List.of(4));      // implements（同じパッケージ・import 無し）
        // 使われていない import（Unused）・import q.*（Wild）・java.util.List・自分自身（Controller）は線にしない
        assertEquals(expected, deps(out));
    }

    @Test
    void windowsAreWholeFilesInInputOrder() throws Exception {
        Path project = newProject();
        JSONObject out = analyze(project, List.of("src/main/java/c/Controller.java", "src/main/java/p/Greeter.java"));
        JSONArray windows = out.getJSONArray("windows");
        assertEquals(2, windows.length());
        JSONObject w = windows.getJSONObject(0);
        assertEquals("file-1", w.getString("id"));
        assertEquals("src/main/java/c/Controller.java", w.getString("filePath"));
        assertEquals("Controller.java", w.getString("displayName"));
        assertEquals("file", w.getString("windowType"));
        assertEquals(1, w.getInt("startLine"));
        assertEquals(CONTROLLER.stripTrailing(), w.getString("code"));
        assertEquals("file-2", windows.getJSONObject(1).getString("id"));

        // refs: クラス宣言・フィールドの部分（メソッドの外）も入り、import の名前は入らない
        Set<String> refs = new TreeSet<>();
        JSONArray arr = w.getJSONArray("refs");
        for (int i = 0; i < arr.length(); i++) {
            JSONObject r = arr.getJSONObject(i);
            refs.add(r.getInt("line") + ":" + r.getInt("col") + ":" + r.getString("symbol"));
        }
        assertTrue(refs.contains("11:1:p.Inject"), refs.toString());
        assertTrue(refs.contains("14:12:p.Greeter"), refs.toString());
        assertTrue(refs.stream().noneMatch(r -> Integer.parseInt(r.split(":")[0]) < 10), "no import refs: " + refs);
    }

    @Test
    void filesNotGivenGetNoLineButTheirDeclarationsAreKnown() throws Exception {
        Path project = newProject();
        JSONObject out = analyze(project, List.of("src/main/java/p/GreeterImpl.java", "src/main/java/p/Greeter.java"));
        assertEquals(Map.of("GreeterImpl.java -> Greeter.java", List.of(4)), deps(out));
        JSONObject base = out.getJSONObject("symbols").getJSONObject("p.Base");
        assertEquals("src/main/java/p/Base.java", base.getString("filePath"));
        assertEquals(3, base.getInt("line"));
    }

    @Test
    void unreadableInputIsAnError() throws Exception {
        Path project = newProject();
        Path input = Files.createTempFile("file-deps-input-", ".json");
        Files.writeString(input, new JSONObject().put("files", new JSONArray(List.of("src/main/java/p/Missing.java"))).toString());
        Path outDir = Files.createTempDirectory("file-deps-out-");
        String log = run(project, input, outDir, 2);
        assertTrue(log.contains("[ERROR] Not a readable .java file: src/main/java/p/Missing.java"), log);
        assertFalse(Files.exists(outDir.resolve(FileDepsAnalyzer.OUTPUT_FILE_NAME)));
    }

    private static JSONObject analyze(Path project, List<String> files) throws Exception {
        Path input = Files.createTempFile("file-deps-input-", ".json");
        Files.writeString(input, new JSONObject().put("files", new JSONArray(files)).toString());
        Path outDir = Files.createTempDirectory("file-deps-out-");
        String log = run(project, input, outDir, 0);
        assertTrue(log.contains("[FILE_DEPS_FILE]"), log);
        return new JSONObject(Files.readString(outDir.resolve(FileDepsAnalyzer.OUTPUT_FILE_NAME), StandardCharsets.UTF_8));
    }

    private static String run(Path project, Path input, Path outDir, int expectedExit) throws Exception {
        List<String> cmd = List.of("java", "-jar", jarPath.toString(), "--file-deps", input.toString(),
                "--workspace", project.toString(), "--src", project.resolve("src/main/java").toString(),
                "--out", outDir.toString());
        Process p = new ProcessBuilder(cmd).redirectErrorStream(true).start();
        String output = new String(p.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
        assertEquals(expectedExit, p.waitFor(), "exit code: " + String.join(" ", cmd) + "\n" + output);
        return output;
    }
}
