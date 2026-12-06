/**
 * LAB-only preflight for a pinned on-device model candidate. This is a pure
 * planning contract: no download, runtime, filesystem, network or user data.
 * Neither a passing plan nor matching metadata grants all-ages approval.
 * Future native implementation must independently inspect actual network/free
 * space, bind a fresh consent to the owner/session and verify the bytes,
 * support cancellation/cleanup, and retain the non-generative guided fallback.
 */
export const TOPI_LAB_CANDIDATE = Object.freeze({
  modelId: 'Qwen/Qwen2.5-0.5B-Instruct-GGUF',
  revision: 'df5bf01389a39c743ab467d734bf501681e041c5',
  filename: 'qwen2.5-0.5b-instruct-q4_k_m.gguf',
  // Publisher's immutable Git LFS pointer, not a hash calculated by TuTop:
  // https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/raw/df5bf01389a39c743ab467d734bf501681e041c5/qwen2.5-0.5b-instruct-q4_k_m.gguf
  bytes: 491400032,
  sha256: '74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db',
} as const);

// Conservative provisional LAB allocation: file + temporary copy + 256 MiB.
// Not a measured RAM requirement or an Android storage guarantee.
export const TOPI_LAB_MIN_FREE_BYTES = TOPI_LAB_CANDIDATE.bytes * 2 + 256 * 1024 * 1024;
type Reason = 'invalid_input' | 'explicit_consent_required' | 'candidate_mismatch' |
  'unmetered_wifi_required' | 'insufficient_or_unknown_space' | 'cancelled' | 'lab_preflight_pass';
type Decision = Readonly<{
  readyForLabPreparation: boolean;
  reason: Reason;
  downloadAuthorized: false;
  inferenceAuthorized: false;
  releaseApproved: false;
}>;
function decision(reason: Reason): Decision {
  return Object.freeze({
    readyForLabPreparation: reason === 'lab_preflight_pass',
    reason,
    downloadAuthorized: false,
    inferenceAuthorized: false,
    releaseApproved: false,
  });
}
function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}
export function evaluateTopiLabDownloadPreflight(raw: unknown): Decision {
  const input = record(raw);
  if (!input || typeof input.cancelled !== 'boolean') return decision('invalid_input');
  if (input.cancelled) return decision('cancelled');
  const consent = record(input.consent);
  if (!consent || consent.accepted !== true) return decision('explicit_consent_required');
  if (consent.modelId !== TOPI_LAB_CANDIDATE.modelId ||
      consent.revision !== TOPI_LAB_CANDIDATE.revision ||
      consent.filename !== TOPI_LAB_CANDIDATE.filename ||
      consent.bytes !== TOPI_LAB_CANDIDATE.bytes ||
      consent.sha256 !== TOPI_LAB_CANDIDATE.sha256) return decision('candidate_mismatch');
  if (input.network !== 'wifi' || input.metered !== false) return decision('unmetered_wifi_required');
  const free = input.freeBytes;
  if (typeof free !== 'number' || !Number.isSafeInteger(free) ||
      free < TOPI_LAB_MIN_FREE_BYTES) return decision('insufficient_or_unknown_space');
  return decision('lab_preflight_pass');
}
/** Compare independently measured artifact metadata; this does not read or hash a file. */
export function topiLabArtifactMetadataMatches(bytes: unknown, sha256: unknown): boolean {
  return bytes === TOPI_LAB_CANDIDATE.bytes && sha256 === TOPI_LAB_CANDIDATE.sha256;
}

/**
 * LAB-only post-transfer handoff contract. The native adapter must obtain
 * session witnesses and the measured hash/length independently, not from
 * downloaded metadata or a web request. Never accepts an arbitrary file path.
 * This is not a downloader, deletion implementation or inference authority.
 */
type HandoffReason = 'invalid_handoff' | 'cancelled' | 'consent_revoked' |
  'session_or_attempt_mismatch' | 'artifact_mismatch' | 'lab_artifact_review_ready';
type HandoffDecision = Readonly<{
  readyForLabArtifactReview: boolean;
  discardAttemptTemporaryFile: boolean;
  reason: HandoffReason;
  downloadAuthorized: false;
  inferenceAuthorized: false;
  releaseApproved: false;
}>;
function handoffDecision(reason: HandoffReason): HandoffDecision {
  const ready = reason === 'lab_artifact_review_ready';
  return Object.freeze({
    readyForLabArtifactReview: ready,
    discardAttemptTemporaryFile: !ready,
    reason,
    downloadAuthorized: false,
    inferenceAuthorized: false,
    releaseApproved: false,
  });
}
function validWitness(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 &&
    /^[A-Za-z0-9_-]+$/.test(value);
}
export function evaluateTopiLabArtifactHandoff(raw: unknown): HandoffDecision {
  const input = record(raw);
  if (!input || typeof input.cancelled !== 'boolean' ||
      typeof input.consentStillActive !== 'boolean') return handoffDecision('invalid_handoff');
  if (input.cancelled) return handoffDecision('cancelled');
  if (!input.consentStillActive) return handoffDecision('consent_revoked');
  const started = record(input.started);
  const current = record(input.current);
  const artifact = record(input.artifact);
  if (!started || !current || !artifact ||
      !validWitness(started.sessionWitness) || !validWitness(current.sessionWitness) ||
      !validWitness(started.attemptId) || !validWitness(current.attemptId) ||
      !validWitness(artifact.attemptId)) return handoffDecision('invalid_handoff');
  if (started.sessionWitness !== current.sessionWitness ||
      started.attemptId !== current.attemptId ||
      started.attemptId !== artifact.attemptId) return handoffDecision('session_or_attempt_mismatch');
  if (!topiLabArtifactMetadataMatches(artifact.measuredBytes, artifact.measuredSha256)) {
    return handoffDecision('artifact_mismatch');
  }
  return handoffDecision('lab_artifact_review_ready');
}
