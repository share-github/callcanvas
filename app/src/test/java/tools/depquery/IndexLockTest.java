package tools.depquery;

import org.junit.jupiter.api.Test;

import java.io.ByteArrayOutputStream;
import java.nio.channels.FileChannel;
import java.nio.channels.FileLock;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.concurrent.TimeUnit;
import java.util.stream.Stream;

import static org.junit.jupiter.api.Assertions.*;

/**
 * --build-index は 1 プロジェクトにつき同時に 1 つ（別プロセスから重なっても .callcanvas-cache/build-index.lock で順番になる）。
 * テストがロックを握っている間、構築は待ち、ロックを離すと構築して正常終了する。
 */
public class IndexLockTest {

    @Test
    void buildWaitsForAnotherBuild() throws Exception {
        Path cur = Path.of(System.getProperty("user.dir")).toAbsolutePath();
        Path workspaceRoot = cur.getFileName().toString().equals("app") ? cur.getParent() : cur;
        Path jar;
        try (Stream<Path> s = Files.list(workspaceRoot.resolve("app/build/libs"))) {
            jar = s.filter(p -> p.getFileName().toString().matches("java-call-hierarchy-analyzer-.*\\.jar"))
                    .max(Comparator.comparingLong(p -> p.toFile().lastModified()))
                    .orElseThrow(() -> new IllegalStateException("Run './gradlew shadowJar' first"));
        }
        Path project = Files.createTempDirectory("index-lock-");
        Path src = project.resolve("src/main/java/com/example/lock");
        Files.createDirectories(src);
        Files.writeString(src.resolve("A.java"), "package com.example.lock;\n\npublic class A {\n    void a() {\n    }\n}\n");
        Path cache = project.resolve(".callcanvas-cache");
        Files.createDirectories(cache);

        List<String> cmd = new ArrayList<>(List.of("java", "-jar", jar.toString(), "--build-index",
                "--workspace", project.toString(), "--src", project.resolve("src/main/java").toString()));
        Process build;
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        Thread reader;
        try (FileChannel channel = FileChannel.open(cache.resolve("build-index.lock"),
                StandardOpenOption.CREATE, StandardOpenOption.WRITE);
             FileLock held = channel.lock()) {
            build = new ProcessBuilder(cmd).redirectErrorStream(true).start();
            reader = new Thread(() -> { try { build.getInputStream().transferTo(out); } catch (Exception ignored) { } });
            reader.start();
            assertFalse(build.waitFor(5, TimeUnit.SECONDS), "the build must wait while another one holds the lock\n" + out);
            assertTrue(out.toString(StandardCharsets.UTF_8).contains("Another call index build is running"), out.toString(StandardCharsets.UTF_8));
            assertFalse(Files.exists(cache.resolve("call-index.meta")), "nothing is written while waiting");
        }
        assertTrue(build.waitFor(120, TimeUnit.SECONDS), "the build finishes once the lock is released");
        reader.join();
        assertEquals(0, build.exitValue(), out.toString(StandardCharsets.UTF_8));
        assertTrue(Files.exists(cache.resolve("call-index.meta")), out.toString(StandardCharsets.UTF_8));
    }
}
