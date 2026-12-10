package tutop.lab.topi;
import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicInteger;
import static tutop.lab.topi.TopiLabArtifactVerifier.Result.*;

public final class TopiLabArtifactVerifierTest {
    private static final byte[] ABC = "abc".getBytes(StandardCharsets.UTF_8);
    private static final String HASH = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    private static int cases = 0;
    private static void expect(TopiLabArtifactVerifier.Result expected, TopiLabArtifactVerifier.Result actual) {
        if (expected != actual) throw new AssertionError(expected + " != " + actual);
        cases++;
    }
    private static InputStream bytes(String value) {
        return new ByteArrayInputStream(value.getBytes(StandardCharsets.UTF_8));
    }
    public static void main(String[] args) {
        expect(MATCH, TopiLabArtifactVerifier.verify(bytes("abc"), () -> false, 3, HASH));
        expect(SIZE_MISMATCH, TopiLabArtifactVerifier.verify(bytes("ab"), () -> false, 3, HASH));
        expect(SIZE_MISMATCH, TopiLabArtifactVerifier.verify(bytes("abcd"), () -> false, 3, HASH));
        expect(HASH_MISMATCH, TopiLabArtifactVerifier.verify(bytes("abd"), () -> false, 3, HASH));
        expect(CANCELLED, TopiLabArtifactVerifier.verify(bytes("abc"), () -> true, 3, HASH));
        AtomicInteger checks = new AtomicInteger();
        expect(CANCELLED, TopiLabArtifactVerifier.verify(bytes("abc"), () -> checks.incrementAndGet() >= 3, 3, HASH));
        expect(READ_FAILED, TopiLabArtifactVerifier.verify(new InputStream() {
            public int read() throws IOException { throw new IOException("fixture"); }
        }, () -> false, 3, HASH));
        expect(READ_FAILED, TopiLabArtifactVerifier.verify(new InputStream() {
            public int read() { return 0; }
            public int read(byte[] b, int off, int len) { return 0; }
        }, () -> false, 3, HASH));
        expect(INVALID_INPUT, TopiLabArtifactVerifier.verify(bytes("abc"), () -> false, 3, "bad"));
        expect(INVALID_INPUT, TopiLabArtifactVerifier.verify(null, () -> false, 3, HASH));
        expect(SIZE_MISMATCH, TopiLabArtifactVerifier.verifyPinned(new ByteArrayInputStream(ABC), () -> false));
        System.out.println("PASS Topi LAB Java stream verifier " + cases + " cases; no native integration or inference");
    }
}
