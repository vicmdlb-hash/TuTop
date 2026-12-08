package tutop.lab.topi;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.IOException;
import java.util.function.BooleanSupplier;

/**
 * Disk-backed LAB preparation only. The caller must provide a trusted app-private
 * directory and a bounded/timeout-controlled stream, with fresh consent and
 * session/cancellation checks. Never accepts a remote path or keeps a model.
 * Only the uniquely created temporary file is deleted; no directory sweep.
 * This class is not registered with Android or authorized for downloads.
 */
public final class TopiLabTemporaryArtifact {
    private TopiLabTemporaryArtifact() {}
    public enum Result { VERIFIED_AND_DISCARDED, INVALID_INPUT, CANCELLED, SIZE_MISMATCH,
        HASH_MISMATCH, IO_FAILED, CLEANUP_FAILED }

    public static Result stagePinnedAndDiscard(File privateDirectory, InputStream source,
                                             BooleanSupplier cancelled) {
        return stageAndDiscard(privateDirectory, source, cancelled,
            TopiLabArtifactVerifier.PINNED_BYTES, TopiLabArtifactVerifier.PINNED_SHA256);
    }

    /** Trusted native caller supplies a locally obtained admission witness.
     * It must bind fresh session/attempt, consent, Wi-Fi and storage checks.
     * This LAB seam owns the opened stream, never selects a URL, starts a
     * download or grants inference. Caller must enforce blocking IO timeouts.
     */
    @FunctionalInterface
    public interface StreamFactory {
        InputStream open() throws IOException;
    }

    public static Result stageGuardedPinnedAndDiscard(File privateDirectory, StreamFactory factory,
            BooleanSupplier admissionCurrent, BooleanSupplier cancelled) {
        return stageGuardedAndDiscard(privateDirectory, factory, admissionCurrent, cancelled,
            TopiLabArtifactVerifier.PINNED_BYTES, TopiLabArtifactVerifier.PINNED_SHA256);
    }

    static Result stageGuardedAndDiscard(File privateDirectory, StreamFactory factory,
            BooleanSupplier admissionCurrent, BooleanSupplier cancelled,
            long expectedBytes, String expectedHash) {
        if (privateDirectory == null || factory == null || admissionCurrent == null || cancelled == null ||
            expectedBytes <= 0 || expectedHash == null || !expectedHash.matches("[0-9a-f]{64}"))
            return Result.INVALID_INPUT;
        BooleanSupplier stop = () -> cancelled.getAsBoolean() || !admissionCurrent.getAsBoolean();
        try {
            if (!privateDirectory.isDirectory()) return Result.INVALID_INPUT;
            if (stop.getAsBoolean()) return Result.CANCELLED;
            Result result;
            try (InputStream opened = factory.open()) {
                if (opened == null) return Result.INVALID_INPUT;
                if (stop.getAsBoolean()) return Result.CANCELLED;
                result = stageAndDiscard(privateDirectory, opened, stop, expectedBytes, expectedHash);
            } catch (IOException | RuntimeException ex) {
                return Result.IO_FAILED;
            }
            // Recheck after stream closure and owned-file cleanup. A stale
            // session cannot publish a successful LAB result. Do not mask a
            // cleanup failure with a later cancellation.
            if (result == Result.VERIFIED_AND_DISCARDED && stop.getAsBoolean()) return Result.CANCELLED;
            return result;
        } catch (RuntimeException ex) {
            return Result.IO_FAILED;
        }
    }

    // Fixture seam remains package-private; the public method pins both values.
    static Result stageAndDiscard(File privateDirectory, InputStream source,
                                  BooleanSupplier cancelled, long expectedBytes, String expectedHash) {
        if (privateDirectory == null || source == null || cancelled == null || expectedBytes <= 0 ||
            expectedHash == null || !expectedHash.matches("[0-9a-f]{64}"))
            return Result.INVALID_INPUT;
        File owned = null;
        Result result = Result.IO_FAILED;
        try {
            if (!privateDirectory.isDirectory()) return Result.INVALID_INPUT;
            if (cancelled.getAsBoolean()) return Result.CANCELLED;
            File canonical = privateDirectory.getCanonicalFile();
            // The native caller must supply an app-private directory; this does not
            // establish trust in a directory supplied by an arbitrary caller.
            owned = File.createTempFile("topi-lab-", ".part", canonical);
            result = copyAndVerify(owned, source, cancelled, expectedBytes, expectedHash);
        } catch (IOException | RuntimeException ex) {
            result = Result.IO_FAILED;
        } finally {
            if (owned != null) {
                try {
                    if (!owned.delete() && owned.exists()) result = Result.CLEANUP_FAILED;
                } catch (RuntimeException ex) {
                    result = Result.CLEANUP_FAILED;
                }
            }
        }
        return result;
    }

    private static Result copyAndVerify(File owned, InputStream source,
                                        BooleanSupplier cancelled, long expectedBytes,
                                        String expectedHash) throws IOException {
        byte[] buffer = new byte[32768];
        long total = 0;
        try (FileOutputStream out = new FileOutputStream(owned)) {
            while (total < expectedBytes) {
                if (cancelled.getAsBoolean()) return Result.CANCELLED;
                int requested = (int)Math.min(buffer.length, expectedBytes - total);
                int count = source.read(buffer, 0, requested);
                if (cancelled.getAsBoolean()) return Result.CANCELLED;
                if (count < 0) return Result.SIZE_MISMATCH;
                if (count == 0 || count > requested) return Result.IO_FAILED;
                out.write(buffer, 0, count);
                total += count;
            }
            if (cancelled.getAsBoolean()) return Result.CANCELLED;
            int extra = source.read();
            if (cancelled.getAsBoolean()) return Result.CANCELLED;
            if (extra != -1) return Result.SIZE_MISMATCH;
            out.flush();
            out.getFD().sync();
        }
        // Verify independently from persisted bytes, not the incoming stream.
        try (FileInputStream stored = new FileInputStream(owned)) {
            switch (TopiLabArtifactVerifier.verify(stored, cancelled, expectedBytes, expectedHash)) {
                case MATCH: return cancelled.getAsBoolean() ? Result.CANCELLED : Result.VERIFIED_AND_DISCARDED;
                case CANCELLED: return Result.CANCELLED;
                case SIZE_MISMATCH: return Result.SIZE_MISMATCH;
                case HASH_MISMATCH: return Result.HASH_MISMATCH;
                case INVALID_INPUT: return Result.INVALID_INPUT;
                default: return Result.IO_FAILED;
            }
        }
    }
}
