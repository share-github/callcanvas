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
 * 解析の深さに黙って打ち切る上限が無いこと。
 *
 * <p>m0 → m1 → … → m{N-1} と一直線に呼ぶクラスを一時プロジェクトに作る。N は旧 incoming の安全上限（50）より長い。
 * --depth を省いた outgoing（既定 = 制限なし）・--depth -1 の outgoing（インデックス有無）・
 * --depth -1 の incoming（ルートまで）が全メソッドに届くこと、--depth n は n 階層で止まること、
 * 不正な --depth（0・-2）は別の値に置き換えずエラーで終わることを確かめる。
 */
public class DepthTest {

    private static final int N = 60;
    private static final String CLS = "com.example.chain.Chain";
    private static Path jarPath;
    private static Path project;

    @BeforeAll
    static void setup() throws Exception {
        Path cur = Path.of(System.getProperty("user.dir")).toAbsolutePath();
        Path workspaceRoot = cur.getFileName().toString().equals("app") ? cur.getParent() : cur;
        try (Stream<Path> s = Files.list(workspaceRoot.resolve("app/build/libs"))) {
            jarPath = s.filter(p -> p.getFileName().toString().matches("java-call-hierarchy-analyzer-.*\\.jar"))
                    .max(Comparator.comparingLong(p -> p.toFile().lastModified()))
                    .orElseThrow(() -> new IllegalStateException("Run './gradlew shadowJar' first"));
        }
        project = newProject();
    }

    /** インデックスはプロジェクトに作られるので、インデックス無しを確かめるテストは新しいプロジェクトを使う */
    private static Path newProject() throws Exception {
        Path project = Files.createTempDirectory("depth-project-");
        Path dir = project.resolve("src/main/java/com/example/chain");
        Files.createDirectories(dir);
        StringBuilder src = new StringBuilder("package com.example.chain;\n\npublic class Chain {\n");
        for (int i = 0; i < N; i++) {
            src.append("    public void m").append(i).append("() {\n");
            if (i + 1 < N) src.append("        m").append(i + 1).append("();\n");
            src.append("    }\n");
        }
        src.append("}\n");
        Files.writeString(dir.resolve("Chain.java"), src.toString(), StandardCharsets.UTF_8);
        return project;
    }

    @Test
    void outgoingIsUnlimitedByDefault() throws Exception {
        assertEquals(N, windows(analyze(newProject(), CLS + "#m0()", "outgoing", null)).size());
    }

    @Test
    void outgoingUnlimitedWithAndWithoutIndex() throws Exception {
        Path fresh = newProject();
        Set<String> noIndex = windows(analyze(fresh, CLS + "#m0()", "outgoing", "-1"));
        assertEquals(N, noIndex.size());
        buildIndex(fresh);
        assertEquals(noIndex, windows(analyze(fresh, CLS + "#m0()", "outgoing", "-1")));
    }

    @Test
    void incomingToRootHasNoCap() throws Exception {
        buildIndex(project);
        assertEquals(N, windows(analyze(project, CLS + "#m" + (N - 1) + "()", "incoming", "-1")).size());
    }

    @Test
    void explicitDepthStopsThere() throws Exception {
        // 階層 n のメソッドからの辺まで描くので、その呼び出し先（階層 n+1）までウィンドウになる
        Set<String> names = windows(analyze(project, CLS + "#m0()", "outgoing", "2"));
        assertEquals(Set.of("Chain # m0", "Chain # m1", "Chain # m2", "Chain # m3"), names);
    }

    @Test
    void invalidDepthIsAnError() throws Exception {
        for (String bad : List.of("0", "-2")) {
            String log = run(List.of("--root", CLS + "#m0()", "--depth", bad, "--format", "callcanvas",
                    "--workspace", project.toString(), "--src", project.resolve("src/main/java").toString(),
                    "--out", Files.createTempDirectory("depth-out-").toString()), 1);
            assertTrue(log.contains("Invalid --depth value: " + bad), log);
        }
    }

    private static void buildIndex(Path project) throws Exception {
        run(List.of("--build-index", "--workspace", project.toString(),
                "--src", project.resolve("src/main/java").toString()), 0);
    }

    private static JSONObject analyze(Path project, String root, String direction, String depth) throws Exception {
        Path outDir = Files.createTempDirectory("depth-out-");
        List<String> args = new ArrayList<>(List.of("--root", root, "--direction", direction,
                "--format", "callcanvas", "--workspace", project.toString(),
                "--src", project.resolve("src/main/java").toString(), "--out", outDir.toString()));
        if (depth != null) args.addAll(List.of("--depth", depth));
        run(args, 0);
        try (Stream<Path> s = Files.list(outDir)) {
            Path json = s.filter(p -> p.getFileName().toString().startsWith("callcanvas")).findFirst()
                    .orElseThrow(() -> new AssertionError("no callcanvas output in " + outDir));
            return new JSONObject(Files.readString(json, StandardCharsets.UTF_8));
        }
    }

    private static Set<String> windows(JSONObject json) {
        Set<String> names = new TreeSet<>();
        JSONArray ws = json.getJSONArray("windows");
        for (int i = 0; i < ws.length(); i++) names.add(ws.getJSONObject(i).getString("displayName"));
        return names;
    }

    private static String run(List<String> args, int expectedExit) throws Exception {
        List<String> cmd = new ArrayList<>(List.of("java", "-jar", jarPath.toString()));
        cmd.addAll(args);
        Process p = new ProcessBuilder(cmd).redirectErrorStream(true).start();
        String output = new String(p.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
        assertEquals(expectedExit, p.waitFor(), "exit code: " + String.join(" ", cmd) + "\n" + output);
        return output;
    }
}
