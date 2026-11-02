package tools.depquery;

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
 * --root に一致するメソッドが無いときは空のキャンバスを書かずにエラーで終わること。
 *
 * <p>入れ子の record を引数に取るメソッドを、入れ子を落とした FQN（拡張の旧シグネチャ解決が作っていた形）で
 * 指定するとエラー、入れ子の FQN（"pkg.Outer.Inner"）なら解析できることを、インデックスの有無で確かめる。
 */
public class RootNotFoundTest {

    private static final String PKG = "com.example.nested";
    private static final String WRONG = PKG + ".Api#create(" + PKG + ".CreateRequest)";
    private static final String RIGHT = PKG + ".Api#create(" + PKG + ".Api.CreateRequest)";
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

    private static Path newProject() throws Exception {
        Path project = Files.createTempDirectory("root-not-found-");
        Path dir = project.resolve("src/main/java/com/example/nested");
        Files.createDirectories(dir);
        Files.writeString(dir.resolve("Api.java"), """
                package com.example.nested;

                public class Api {
                    public record CreateRequest(String name) {
                    }

                    public String create(CreateRequest req) {
                        return normalize(req.name());
                    }

                    private String normalize(String s) {
                        return s.trim();
                    }
                }
                """, StandardCharsets.UTF_8);
        return project;
    }

    @Test
    void unresolvedRootIsAnErrorWithoutIndex() throws Exception {
        assertRootNotFound(newProject());
    }

    @Test
    void unresolvedRootIsAnErrorWithIndex() throws Exception {
        Path project = newProject();
        run(List.of("--build-index", "--workspace", project.toString(),
                "--src", project.resolve("src/main/java").toString()), 0);
        assertRootNotFound(project);
    }

    private static void assertRootNotFound(Path project) throws Exception {
        Path badOut = Files.createTempDirectory("root-not-found-out-");
        String log = run(args(project, WRONG, badOut), 2);
        assertTrue(log.contains("[ERROR] root not found: " + WRONG), log);
        try (Stream<Path> s = Files.list(badOut)) {
            assertEquals(List.of(), s.map(p -> p.getFileName().toString()).toList(), "no output on error");
        }

        Path okOut = Files.createTempDirectory("root-not-found-out-");
        run(args(project, RIGHT, okOut), 0);
        JSONObject json = new JSONObject(Files.readString(okOut.resolve("callcanvas_Api_create.json"),
                StandardCharsets.UTF_8));
        assertTrue(json.getJSONArray("windows").length() >= 2, json.toString());
    }

    private static List<String> args(Path project, String root, Path outDir) {
        return List.of("--root", root, "--format", "callcanvas", "--workspace", project.toString(),
                "--src", project.resolve("src/main/java").toString(), "--out", outDir.toString());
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
