package tutop.lab.topi;

import java.io.InputStream;
import java.io.IOException;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.function.BooleanSupplier;

/**
 * Isolated LAB primitive; not registered in Android, no network or filesystem paths.
 * Caller owns the stream and must provide trusted session/cancellation state,
 * timeouts, attempt-owned temporary storage and cleanup. Verification never
 * grants consent, download, inference or distribution authority.
 */
public final class TopiLabArtifactVerifier {
    private TopiLabArtifactVerifier() {}
    private static final long PINNED_BYTES = 491400032L;
    private static final String PINNED_SHA256 =
        "74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db";
    public enum Result { MATCH, INVALID_INPUT, CANCELLED, SIZE_MISMATCH, HASH_MISMATCH, READ_FAILED }

    public static Result verifyPinned(InputStream input, BooleanSupplier cancelled) {
        return verify(input, cancelled, PINNED_BYTES, PINNED_SHA256);
    }

    // Package-private fixture seam; the public API always pins the artifact.
    static Result verify(InputStream input, BooleanSupplier cancelled, long expectedBytes, String expectedHash) {
        if (input == null || cancelled == null || expectedBytes <= 0 ||
            expectedHash == null || !expectedHash.matches("[0-9a-f]{64}")) return Result.INVALID_INPUT;
        try {
            if (cancelled.getAsBoolean()) return Result.CANCELLED;
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] buffer = new byte[32768];
            long total = 0;
            while (total < expectedBytes) {
                if (cancelled.getAsBoolean()) return Result.CANCELLED;
                int count = input.read(buffer, 0, (int)Math.min(buffer.length, expectedBytes - total));
                if (cancelled.getAsBoolean()) return Result.CANCELLED;
                if (count < 0) return Result.SIZE_MISMATCH;
                if (count == 0 || count > buffer.length || count > expectedBytes - total)
                    return Result.READ_FAILED;
                digest.update(buffer, 0, count);
                total += count;
            }
            // Read at most one extra byte: reject oversize without draining input.
            if (cancelled.getAsBoolean()) return Result.CANCELLED;
            int extra = input.read();
            if (cancelled.getAsBoolean()) return Result.CANCELLED;
            if (extra != -1) return Result.SIZE_MISMATCH;
            byte[] expected = new byte[32];
            for (int i = 0; i < expected.length; i++)
                expected[i] = (byte)Integer.parseInt(expectedHash.substring(i * 2, i * 2 + 2), 16);
            return MessageDigest.isEqual(digest.digest(), expected) ? Result.MATCH : Result.HASH_MISMATCH;
        } catch (IOException | NoSuchAlgorithmException | RuntimeException ex) {
            return Result.READ_FAILED;
        }
    }
}
