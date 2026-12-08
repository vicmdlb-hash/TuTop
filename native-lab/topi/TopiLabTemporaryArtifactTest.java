package tutop.lab.topi;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.concurrent.atomic.AtomicInteger;
import static tutop.lab.topi.TopiLabTemporaryArtifact.Result.*;

public final class TopiLabTemporaryArtifactTest {
    private static final String HASH = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    private static int cases = 0;
    private static InputStream bytes(String value) {
        return new ByteArrayInputStream(value.getBytes(StandardCharsets.UTF_8));
    }
    private static void expect(File directory, File sentinel, TopiLabTemporaryArtifact.Result expected,
                               TopiLabTemporaryArtifact.Result actual) throws IOException {
        if (expected != actual) throw new AssertionError(expected + " != " + actual);
        String[] names = directory.list();
        if (names == null || names.length != 1 || !names[0].equals(sentinel.getName()))
            throw new AssertionError("temporary artifact leaked or unrelated file changed");
        if (!Arrays.equals(Files.readAllBytes(sentinel.toPath()), new byte[]{7, 9}))
            throw new AssertionError("sentinel changed");
        cases++;
    }
    public static void main(String[] args) throws IOException {
        File root = Files.createTempDirectory("tutop-lab-fixture-").toFile();
        File sentinel = new File(root, "keep-original");
        Files.write(sentinel.toPath(), new byte[]{7, 9});
        try {
            expect(root, sentinel, VERIFIED_AND_DISCARDED, TopiLabTemporaryArtifact.stageAndDiscard(root, bytes("abc"), () -> false, 3, HASH));
            expect(root, sentinel, SIZE_MISMATCH, TopiLabTemporaryArtifact.stageAndDiscard(root, bytes("ab"), () -> false, 3, HASH));
            expect(root, sentinel, SIZE_MISMATCH, TopiLabTemporaryArtifact.stageAndDiscard(root, bytes("abcd"), () -> false, 3, HASH));
            expect(root, sentinel, HASH_MISMATCH, TopiLabTemporaryArtifact.stageAndDiscard(root, bytes("abd"), () -> false, 3, HASH));
            expect(root, sentinel, CANCELLED, TopiLabTemporaryArtifact.stageAndDiscard(root, bytes("abc"), () -> true, 3, HASH));
            AtomicInteger checks = new AtomicInteger();
            expect(root, sentinel, CANCELLED, TopiLabTemporaryArtifact.stageAndDiscard(root, bytes("abc"), () -> checks.incrementAndGet() >= 3, 3, HASH));
            AtomicInteger handoff = new AtomicInteger();
            expect(root, sentinel, CANCELLED, TopiLabTemporaryArtifact.stageAndDiscard(root, bytes("abc"), () -> handoff.incrementAndGet() >= 7, 3, HASH));
            expect(root, sentinel, IO_FAILED, TopiLabTemporaryArtifact.stageAndDiscard(root, new InputStream() {
                public int read() throws IOException { throw new IOException("fixture"); }
            }, () -> false, 3, HASH));
            expect(root, sentinel, IO_FAILED, TopiLabTemporaryArtifact.stageAndDiscard(root, new InputStream() {
                public int read() { return 0; }
                public int read(byte[] b, int off, int len) { return 0; }
            }, () -> false, 3, HASH));
            expect(root, sentinel, INVALID_INPUT, TopiLabTemporaryArtifact.stageAndDiscard(root, bytes("abc"), () -> false, 3, "bad"));
            expect(root, sentinel, INVALID_INPUT, TopiLabTemporaryArtifact.stageAndDiscard(sentinel, bytes("abc"), () -> false, 3, HASH));
            expect(root, sentinel, SIZE_MISMATCH, TopiLabTemporaryArtifact.stagePinnedAndDiscard(root, bytes("abc"), () -> false));
            // Guarded LAB adapter: the stream is owned, admission stays fresh,
            // and unrelated files survive both success and cancellation.
            AtomicInteger guardedOpens = new AtomicInteger();
            AtomicInteger guardedCloses = new AtomicInteger();
            TopiLabTemporaryArtifact.StreamFactory guardedFactory = () -> {
                guardedOpens.incrementAndGet();
                return new ByteArrayInputStream(new byte[]{97,98,99}) {
                    public void close() throws IOException { guardedCloses.incrementAndGet(); super.close(); }
                };
            };
            expect(root, sentinel, CANCELLED, TopiLabTemporaryArtifact.stageGuardedAndDiscard(root, guardedFactory, () -> false, () -> false, 3, HASH));
            expect(root, sentinel, CANCELLED, TopiLabTemporaryArtifact.stageGuardedAndDiscard(root, guardedFactory, () -> true, () -> true, 3, HASH));
            if (guardedOpens.get() != 0 || guardedCloses.get() != 0) throw new AssertionError("blocked admission opened stream");
            expect(root, sentinel, VERIFIED_AND_DISCARDED, TopiLabTemporaryArtifact.stageGuardedAndDiscard(root, guardedFactory, () -> true, () -> false, 3, HASH));
            if (guardedOpens.get() != 1 || guardedCloses.get() != 1) throw new AssertionError("stream ownership");
            AtomicInteger admissionChecks = new AtomicInteger();
            expect(root, sentinel, CANCELLED, TopiLabTemporaryArtifact.stageGuardedAndDiscard(root, guardedFactory, () -> admissionChecks.incrementAndGet() < 2, () -> false, 3, HASH));
            if (guardedOpens.get() != 2 || guardedCloses.get() != 2) throw new AssertionError("stale admission leaked stream");
            java.util.concurrent.atomic.AtomicBoolean admitted = new java.util.concurrent.atomic.AtomicBoolean(true);
            expect(root, sentinel, CANCELLED, TopiLabTemporaryArtifact.stageGuardedAndDiscard(root, () -> new ByteArrayInputStream(new byte[]{97,98,99}) {
                public void close() throws IOException { admitted.set(false); super.close(); }
            }, admitted::get, () -> false, 3, HASH));
            expect(root, sentinel, IO_FAILED, TopiLabTemporaryArtifact.stageGuardedAndDiscard(root, () -> { throw new IOException("fixture"); }, () -> true, () -> false, 3, HASH));
            expect(root, sentinel, INVALID_INPUT, TopiLabTemporaryArtifact.stageGuardedAndDiscard(root, () -> null, () -> true, () -> false, 3, HASH));
            expect(root, sentinel, IO_FAILED, TopiLabTemporaryArtifact.stageGuardedAndDiscard(root, () -> new ByteArrayInputStream(new byte[]{97,98,99}) {
                public void close() throws IOException { throw new IOException("fixture"); }
            }, () -> true, () -> false, 3, HASH));
            System.out.println("PASS Topi LAB temporary artifact " + cases + " cases; actual disk IO, verified cleanup, unrelated sentinel preserved");
        } finally {
            Files.deleteIfExists(sentinel.toPath());
            Files.delete(root.toPath());
        }
    }
}
