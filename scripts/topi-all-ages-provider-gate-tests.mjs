import assert from 'node:assert/strict';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { topiRemoteProviderAudienceGate } from '../src/lib/topiAllAgesProviderGate.ts';
import { redactTopiRemoteText } from '../src/lib/topiPrivacy.ts';

import { TOPI_LAB_CANDIDATE, TOPI_LAB_MIN_FREE_BYTES, evaluateTopiLabDownloadPreflight, topiLabArtifactMetadataMatches, evaluateTopiLabArtifactHandoff } from '../src/lib/topiLocalModelLabPreflight.ts';
const labConsent = { ...TOPI_LAB_CANDIDATE, accepted: true };
const lab = { cancelled: false, consent: labConsent, network: 'wifi', metered: false, freeBytes: TOPI_LAB_MIN_FREE_BYTES };
const acceptedLab = evaluateTopiLabDownloadPreflight(lab);
assert.equal(acceptedLab.readyForLabPreparation, true);
assert.equal(acceptedLab.reason, 'lab_preflight_pass');
assert(Object.isFrozen(acceptedLab));
assert(Object.isFrozen(TOPI_LAB_CANDIDATE));
for (const [input, reason] of [
  [null, 'invalid_input'],
  [{ ...lab, cancelled: 'false' }, 'invalid_input'],
  [{ ...lab, cancelled: true }, 'cancelled'],
  [{ ...lab, consent: null }, 'explicit_consent_required'],
  [{ ...lab, consent: { ...labConsent, accepted: 'true' } }, 'explicit_consent_required'],
  [{ ...lab, consent: { ...labConsent, modelId: 'other/model' } }, 'candidate_mismatch'],
  [{ ...lab, consent: { ...labConsent, revision: 'main' } }, 'candidate_mismatch'],
  [{ ...lab, consent: { ...labConsent, filename: 'other.gguf' } }, 'candidate_mismatch'],
  [{ ...lab, consent: { ...labConsent, bytes: 1 } }, 'candidate_mismatch'],
  [{ ...lab, consent: { ...labConsent, sha256: 'a'.repeat(64) } }, 'candidate_mismatch'],
  [{ ...lab, network: 'cellular' }, 'unmetered_wifi_required'],
  [{ ...lab, network: 'unknown' }, 'unmetered_wifi_required'],
  [{ ...lab, metered: true }, 'unmetered_wifi_required'],
  [{ ...lab, metered: undefined }, 'unmetered_wifi_required'],
  [{ ...lab, freeBytes: TOPI_LAB_MIN_FREE_BYTES - 1 }, 'insufficient_or_unknown_space'],
  [{ ...lab, freeBytes: Infinity }, 'insufficient_or_unknown_space'],
  [{ ...lab, freeBytes: String(TOPI_LAB_MIN_FREE_BYTES) }, 'insufficient_or_unknown_space'],
]) {
  const result = evaluateTopiLabDownloadPreflight(input);
  assert.equal(result.readyForLabPreparation, false);
  assert.equal(result.reason, reason);
  assert.equal(result.downloadAuthorized, false);
  assert.equal(result.inferenceAuthorized, false);
  assert.equal(result.releaseApproved, false);
}
assert.equal(acceptedLab.downloadAuthorized, false);
assert.equal(acceptedLab.inferenceAuthorized, false);
assert.equal(acceptedLab.releaseApproved, false);
assert.equal(topiLabArtifactMetadataMatches(TOPI_LAB_CANDIDATE.bytes, TOPI_LAB_CANDIDATE.sha256), true);
assert.equal(topiLabArtifactMetadataMatches(TOPI_LAB_CANDIDATE.bytes - 1, TOPI_LAB_CANDIDATE.sha256), false);
assert.equal(topiLabArtifactMetadataMatches(TOPI_LAB_CANDIDATE.bytes, '0'.repeat(64)), false);
console.log('PASS Topi LAB pinned artifact and explicit consent/network/storage preflight; no download/inference/release authority');

const handoff = {
  cancelled: false, consentStillActive: true,
  started: { sessionWitness: 'synthetic-session-1', attemptId: 'attempt-1' },
  current: { sessionWitness: 'synthetic-session-1', attemptId: 'attempt-1' },
  artifact: { attemptId: 'attempt-1', measuredBytes: TOPI_LAB_CANDIDATE.bytes,
    measuredSha256: TOPI_LAB_CANDIDATE.sha256 },
};
const reviewed = evaluateTopiLabArtifactHandoff(handoff);
assert.equal(reviewed.readyForLabArtifactReview, true);
assert.equal(reviewed.discardAttemptTemporaryFile, false);
assert.equal(reviewed.reason, 'lab_artifact_review_ready');
for (const [input, reason] of [
  [null, 'invalid_handoff'],
  [{ ...handoff, cancelled: 'false' }, 'invalid_handoff'],
  [{ ...handoff, cancelled: true }, 'cancelled'],
  [{ ...handoff, consentStillActive: false }, 'consent_revoked'],
  [{ ...handoff, consentStillActive: 'true' }, 'invalid_handoff'],
  [{ ...handoff, current: { ...handoff.current, sessionWitness: 'other-session' } }, 'session_or_attempt_mismatch'],
  [{ ...handoff, current: { ...handoff.current, attemptId: 'attempt-2' } }, 'session_or_attempt_mismatch'],
  [{ ...handoff, artifact: { ...handoff.artifact, attemptId: 'attempt-2' } }, 'session_or_attempt_mismatch'],
  [{ ...handoff, started: { ...handoff.started, sessionWitness: '' } }, 'invalid_handoff'],
  [{ ...handoff, artifact: { ...handoff.artifact, attemptId: '../file' } }, 'invalid_handoff'],
  [{ ...handoff, artifact: { ...handoff.artifact, measuredBytes: TOPI_LAB_CANDIDATE.bytes - 1 } }, 'artifact_mismatch'],
  [{ ...handoff, artifact: { ...handoff.artifact, measuredSha256: '0'.repeat(64) } }, 'artifact_mismatch'],
  [{ ...handoff, artifact: { ...handoff.artifact, measuredBytes: String(TOPI_LAB_CANDIDATE.bytes) } }, 'artifact_mismatch'],
]) {
  const decision = evaluateTopiLabArtifactHandoff(input);
  assert.equal(decision.readyForLabArtifactReview, false);
  assert.equal(decision.discardAttemptTemporaryFile, true);
  assert.equal(decision.reason, reason);
  assert.equal(decision.downloadAuthorized, false);
  assert.equal(decision.inferenceAuthorized, false);
  assert.equal(decision.releaseApproved, false);
  assert(Object.isFrozen(decision));
}
assert.equal(reviewed.downloadAuthorized, false);
assert.equal(reviewed.inferenceAuthorized, false);
assert.equal(reviewed.releaseApproved, false);
assert(Object.isFrozen(reviewed));
console.log('PASS Topi LAB artifact handoff 14 cases: stale session/attempt, cancellation, consent and measured integrity; no native IO or runtime authority');



// Current TuTop audience explicitly includes under13, 13–17 and adults.
// A successful App Check token, staging environment flag or user-declared
// age does NOT confer consent or contractual eligibility to Gemini Developer API.
for (const claimedConfig of [
  {}, { approved: true }, { ageBand: 'adult' }, { allAges: true },
  { appCheckToken: 'synthetic-not-a-secret', firebaseEnabled: true },
]) {
  const decision = topiRemoteProviderAudienceGate(claimedConfig);
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'audience-provider-not-approved');
  assert.equal(decision.upstreamVerified, false);
  assert.equal(decision.allAgesReleaseApproved, false);
  assert(Object.isFrozen(decision), 'gate must not be mutable at runtime');
}
const assistant = fs.readFileSync('src/services/assistantProvider.ts', 'utf8');
const configured = assistant.slice(assistant.indexOf('async function askConfiguredTopi('), assistant.indexOf('export async function askTopi('));
const configuredGuard = configured.indexOf('if (!topiRemoteProviderAudienceGate().allowed) return null;');
const configuredEndpoint = configured.indexOf('const endpoint = topiEndpoint();');
const configuredFetch = configured.indexOf('await fetch(endpoint,');
assert(configuredGuard >= 0 && configuredEndpoint > configuredGuard && configuredFetch > configuredEndpoint,
  'configured HTTPS Topi must fail closed before selecting or calling an endpoint');
const source = fs.readFileSync('src/services/nativeTopiAI.ts', 'utf8');
const support = fs.readFileSync('src/services/topiConsumerSupport.ts', 'utf8');
const start = source.indexOf('export async function generateNativeTopiText(');
assert(start >= 0);
const generate = source.slice(start);
const gate = generate.indexOf('if (!topiRemoteProviderAudienceGate().allowed)');
const getPlugin = generate.indexOf('const ai = plugin();');
const getToken = generate.indexOf('getNativeAppCheckToken(false)');
const invokeRemote = generate.indexOf('ai.generate(');
assert(gate >= 0 && getPlugin > gate && getToken > gate && invokeRemote > gate,
  'native bridge must fail closed before acquiring plugin/tokens and invoking remote provider');
// The lowest native transport boundary must sanitize even if a caller forgets
// its own privacy filter; secrets crossing the payload limit are not exempt.
const redactInGenerate = generate.indexOf('redactTopiRemoteText(prompt, 6000)');
const passClean = generate.indexOf('ai.generate({ prompt: clean, model })');
assert(redactInGenerate > getPlugin && passClean > redactInGenerate,
  'native AI must redact the complete prompt before limiting the provider payload');
assert.doesNotMatch(generate, /const clean = prompt\.replace\(/);
const boundaryPrompt = redactTopiRemoteText('P'.repeat(5995) + ' usuario@example.com', 6000);
assert(boundaryPrompt.redactions.includes('email'));
assert(!boundaryPrompt.text?.includes('usuario@'),
  'a clipped email must not reach the native AI provider even as a prefix');

const nativeAvail = source.slice(source.indexOf('export function nativeTopiAIAvailable()'),
  source.indexOf('export function nativeTopiAIStatus()'));
assert.match(nativeAvail, /topiRemoteProviderAudienceGate\(\)\.allowed/);
const nativeStatus = source.slice(source.indexOf('export function nativeTopiAIStatus()'),
  source.indexOf('function timeout'));
assert.match(nativeStatus, /audience-provider-not-approved/);
assert.match(support, /reason === 'audience-provider-not-approved'/);
assert.match(support, /su proveedor aún no está aprobado para todas las edades/);
assert.match(support, /source: 'unavailable'/);
assert(!source.includes('topiRemoteProviderAudienceGate().allowed ||'),
  'a client feature flag must not bypass the compliance gate');
// Current privacy behavior: test it directly rather than running the
// historical PR84 source-shape contract, whose unrelated Nearby TS aliases
// have since been superseded. None of these strings is a real credential.
const syntheticKeys = [
  'AIza' + 'a'.repeat(35),
  'sk-' + 'b'.repeat(24),
  'sk-proj-' + 'c'.repeat(36),
];
for (const key of syntheticKeys) {
  const result = redactTopiRemoteText('Clave copiada: ' + key);
  assert.equal(result.text?.includes(key), false);
  assert(result.redactions.includes('token'));
}
const email = redactTopiRemoteText('Escribe a vendedor@example.com');
assert(!email.text?.includes('vendedor@example.com'));
assert(email.redactions.includes('email'));
// A long explicitly labelled credential must never leak its residual tail.
const longSyntheticCredential = 'Z'.repeat(180) + 'TAILSYNTHETIC';
for (const label of ['contraseña:', 'password=', 'clave secreta es']) {
  for (const separator of [';', ',']) {
    const value = redactTopiRemoteText(label + ' ' + longSyntheticCredential + separator + ' vendo libro');
    assert.equal(value.text, '[credencial omitida]' + separator + ' vendo libro');
    assert(value.redactions.includes('credential'));
    assert(!value.text?.includes('TAILSYNTHETIC'));
  }
}
const clippedCredential = redactTopiRemoteText('P'.repeat(1180) + ' password: ' + longSyntheticCredential, 1200);
assert(clippedCredential.redactions.includes('credential'));
assert(!clippedCredential.text?.includes('TAILSYNTHETIC'));
assert(!clippedCredential.text?.includes('ZZZZ'));
const product = 'Vendo iPhone 13 128GB, batería 88%';
assert.equal(redactTopiRemoteText(product).text, product);
console.log('PASS Topi privacy redaction synthetic API keys, email, and product-fact preservation');
// Exercise the actual beta entrypoints with synthetic collaborators. A guided
// session must not even attempt native AI, endpoint, token or network access.
function loadGuidedEntrypoint(source, marker, exportName, env, mocks) {
  const index = source.indexOf(marker);
  assert(index >= 0, 'missing guided beta entrypoint: ' + exportName);
  const functionSource = source.slice(index).replace(/^export /, '').replaceAll('import.meta.env', 'ENV');
  const js = stripTypeScriptTypes(functionSource);
  return new Function('ENV', ...Object.keys(mocks), js + ';return ' + exportName + ';')(env, ...Object.values(mocks));
}
const guidedEnv = { VITE_TUTOP_ENVIRONMENT: 'staging', VITE_TUTOP_TOPI_GUIDED_BETA: 'true' };
let remoteCalls = 0;
const blockedRemote = async () => { remoteCalls++; throw new Error('REMOTE_CALL_FORBIDDEN_IN_GUIDED_BETA'); };
const askLocal = loadGuidedEntrypoint(assistant, 'export async function askTopi(', 'askTopi', guidedEnv, {
  localTopi: () => ({ source: 'local', compose: { title: 'Libro de prueba' } }),
  askNativeFirebaseTopi: blockedRemote,
  askConfiguredTopi: blockedRemote,
  physicalQaRequiresRealAI: () => true,
  nativeTopiAIStatus: () => ({ reason: 'audience-provider-not-approved' }),
});
const localResult = await askLocal('compose', { prompt: 'Libro de prueba', draft: {}, products: [] });
assert.equal(localResult.source, 'local');
assert.equal(localResult.compose.title, 'Libro de prueba');
assert.equal(remoteCalls, 0, 'guided publishing must not call any remote provider');
const supportEntry = loadGuidedEntrypoint(support, 'export async function answerConsumerSupport(', 'answerConsumerSupport', guidedEnv, {
  safeQuestion: (value) => String(value).trim(),
  resolveRoute: () => 'root',
  deterministicAnswer: (_question, route) => ({ text: 'Guía local', source: 'guided', route }),
  generateNativeTopiText: blockedRemote,
  redactTopiRemoteText: () => { throw new Error('REMOTE_REDACTION_PATH_FORBIDDEN'); },
});
const guidedAnswer = await supportEntry('¿Cómo publico mi libro?');
assert.equal(guidedAnswer.source, 'guided');
assert.equal(remoteCalls, 0, 'guided support must not attempt remote AI');
assert.match(assistant, /VITE_TUTOP_TOPI_GUIDED_BETA/);
assert.match(support, /VITE_TUTOP_TOPI_GUIDED_BETA/);
const publishUi = fs.readFileSync('src/components/NationalPublishScreen.tsx','utf8');
const supportUi = fs.readFileSync('src/components/TopiSupportAssistant.tsx','utf8');
assert.match(publishUi, /Beta guiada: Topi organiza datos mediante reglas locales/);
assert.match(supportUi, /Guía local de reglas. No es IA generativa/);
console.log('PASS approved Topi guided beta: local publishing and local support, zero remote attempts and honest UI');

// Source-only report gate: the user must initiate reports on actual AI answers;
// no raw prompt/answer, guided response or unrelated account may be auto-submitted.
const uiReports = fs.readFileSync('src/components/TopiSupportAssistant.tsx', 'utf8');
const backendReports = fs.readFileSync('src/services/onlineBackend.ts', 'utf8');
for (const rulePath of ['firebase/firestore.rules', 'firebase/firestore.v2.rules']) {
  const rules = fs.readFileSync(rulePath, 'utf8');
  assert.match(rules, /target_type in \[[^\]]*'ai_response'/);
}
assert.match(backendReports, /'product' \| 'user' \| 'chat' \| 'ai_response'/);
assert.match(backendReports, /if \(client\.currentSession\?\.uid !== uid\) throw new Error\('SESSION_CHANGED'\)/);
assert.match(uiReports, /shown\?\.source !== 'firebase-ai'/);
assert.match(uiReports, /useAppStore\.getState\(\)\.user\.id !== reporterUid/);
assert.match(uiReports, /reportPendingRef\.current/);
assert.match(uiReports, /answer\.source === 'firebase-ai' && answerReportTarget && <button/);
assert.match(uiReports, /reportTarget = answerReportTarget/);
assert.match(uiReports, /redactTopiRemoteText\(reason, 500\)\.redactions\.length > 0/);
assert.match(uiReports, /Categoría del reporte: 1=Exactitud, 2=Seguridad, 3=Privacidad, 4=Otro/);
assert.match(uiReports, /if \(!category\)/);
assert.match(uiReports, /classifiedReason =/);
assert.match(uiReports, /submitReport\('ai_response', reportTarget, classifiedReason\)/);
assert.match(uiReports, /El motivo incluye datos sensibles/);
assert.match(uiReports, /globalThis\.crypto\?\.randomUUID\?\.\(\)/);
assert.match(uiReports, /setAnswerReportTarget\(null\)/);
assert.doesNotMatch(uiReports, /topi-firebase-ai:\$\{shown\.route\}\`/);
assert.match(uiReports, /onlineBackend\.submitReport\('ai_response',/);
assert.doesNotMatch(uiReports, /submitReport\('ai_response'[^\n]*(?:answer\.text|question)/);
// Administrative Topi queue is only a VIEW over the existing role-scoped
// backend. Review, resolve and dismissal must remain server-authorized and audited.
const moderatorUi = fs.readFileSync('src/admin/ScopedModerationDashboard.tsx', 'utf8');
const moderatorBackend = fs.readFileSync('src/services/scopedAdminBackend.ts', 'utf8');
assert.match(moderatorUi, /reportView === 'all' \|\| item\.data\.target_type === 'ai_response'/);
assert.match(moderatorUi, /Respuestas de Topi \(\{openAiReportCount\}\)/);
assert.match(moderatorUi, /resolveReport\(item\.id,'reviewing',item\.data\.institution_id\)/);
assert.match(moderatorUi, /resolveReport\(item\.id,'resolved',item\.data\.institution_id\)/);
assert.match(moderatorUi, /resolveReport\(item\.id,'dismissed',item\.data\.institution_id\)/);
assert.match(moderatorBackend, /moderationQueryScope\(admin, kind\)/);
assert.match(moderatorBackend, /return firebase\.runQuery<any>\('reports', filters/);
assert.match(moderatorBackend, /if \(admin\.role === 'verification_reviewer' \|\| admin\.role === 'support'\)/);
assert.match(moderatorBackend, /admin\.institution_id !== reportInstitution/);
assert.match(moderatorBackend, /REPORT_INVALID_TRANSITION/);
assert.match(moderatorBackend, /REPORT_VERSION_UNVERIFIED/);
assert.match(moderatorBackend, /currentDocument: \{ updateTime: expectedUpdateTime \}/);
assert.match(moderatorBackend, /expectedUpdateTime: current\.updateTime/);
assert.match(moderatorBackend, /institutionId: reportInstitution \|\| undefined/);
assert.match(moderatorBackend, /await auditedPatch\(\{[\s\S]*?path: `reports\/\$\{reportId\}`/);
console.log('PASS AI report moderation view uses existing scoped backend and auditable review/resolve/dismiss path');

console.log('PASS Topi AI answer reporting opt-in, account-bound, guarded and without automatic raw-text capture');

console.log('PASS Topi mixed-age remote Gemini provider gate: no client feature/env/App Check bypass, honest UX; local model is NOT implemented');
