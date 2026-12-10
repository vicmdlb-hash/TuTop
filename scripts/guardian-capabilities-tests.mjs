import assert from 'node:assert/strict';
import fs from 'node:fs';
import { decideCapability, trustedAgeBandFromServerRecord, trustedUgcConsentReady } from '../src/lib/guardianCapabilities.ts';

const nowMs = 1_760_000_000_000;
const age = (band, extras = {}) => ({
  subjectUid: 'child', band, issuer: 'trusted_server',
  expiresAtMs: nowMs + 60_000, revoked: false, ...extras,
});
const guardian = (caps, extras = {}) => ({
  childUid: 'child', guardianUid: 'adult-guardian', issuer: 'trusted_server',
  active: true, expiresAtMs: nowMs + 60_000,
  consentVersion: 'v1', approvedCapabilities: caps, ...extras,
});
const check = (capability, band, opts = {}) => decideCapability({
  uid: 'child', capability, age: age(band), nowMs, ...opts,
});
const denied = (decision, why) => {
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, why);
};

// A caller must not mutate a later capability decision through a shared result.
const firstAllowed = check('browse_approved', 'adult');
firstAllowed.allowed = false;
firstAllowed.reason = 'age_unverified';
assert.deepEqual(check('browse_approved', 'adult'), { allowed: true, reason: 'approved' });
const teenAllowed = check('direct_chat', 'teen_13_17', { guardian: guardian(['direct_chat']) });
assert.notEqual(teenAllowed, firstAllowed);
assert.deepEqual(teenAllowed, { allowed: true, reason: 'approved' });
denied(check('direct_chat', 'under_13'), 'age_restricted');
denied(check('direct_chat', 'unknown'), 'age_unverified');
denied(check('publish_listing', 'adult', { age: null }), 'age_unverified');
denied(check('direct_chat', 'adult', { age: age('adult', { revoked: true }) }), 'age_unverified');
denied(check('browse_approved', 'adult', { age: age('adult', { expiresAtMs: nowMs }) }), 'age_unverified');
denied(check('direct_chat', 'adult', { age: age('adult', { subjectUid: 'other' }) }), 'age_unverified');
denied(check('publish_listing', 'under_13'), 'guardian_missing');
denied(check('publish_listing', 'under_13', { guardian: guardian(['publish_listing'], { active: false }) }), 'guardian_missing');
denied(check('publish_listing', 'under_13', { guardian: guardian(['publish_listing'], { childUid: 'other' }) }), 'guardian_missing');
denied(check('publish_listing', 'under_13', { guardian: guardian(['browse_approved']) }), 'guardian_missing');
denied(check('publish_listing', 'under_13', { guardian: guardian(['publish_listing'], { expiresAtMs: nowMs }) }), 'guardian_missing');
denied(check('publish_listing', 'under_13', { guardian: guardian(['publish_listing'], { issuer: 'client' }) }), 'guardian_missing');
assert.equal(check('publish_listing', 'under_13', { guardian: guardian(['publish_listing']) }).allowed, true);
denied(check('direct_chat', 'under_13', { guardian: guardian(['direct_chat']) }), 'age_restricted');
denied(check('share_personal_info', 'under_13', { guardian: guardian(['share_personal_info']), adultAction: { subjectUid: 'child', actorUid: 'guardian', capability: 'share_personal_info', issuer: 'trusted_server', authorized: true, expiresAtMs: nowMs + 60_000 } }), 'age_restricted');
denied(check('precise_location', 'under_13', { guardian: guardian(['precise_location']) }), 'age_restricted');
// A 13–17-year-old cannot enable social-commerce features merely by age.
for (const capability of ['direct_chat', 'publish_listing', 'make_offer']) {
  denied(check(capability, 'teen_13_17'), 'guardian_missing');
  denied(check(capability, 'teen_13_17', { guardian: guardian([capability], { active: false }) }), 'guardian_missing');
  assert.equal(check(capability, 'teen_13_17', { guardian: guardian([capability]) }).allowed, true);
}
denied(check('share_personal_info', 'teen_13_17'), 'requires_guardian_action');
denied(check('share_personal_info', 'teen_13_17', { adultAction: {
  subjectUid: 'other', actorUid: 'guardian', capability: 'share_personal_info',
  issuer: 'trusted_server', authorized: true, expiresAtMs: nowMs + 60_000,
} }), 'requires_guardian_action');
const adultAction = (extras = {}) => ({
  subjectUid: 'child', actorUid: 'adult-guardian',
  capability: 'share_personal_info', issuer: 'trusted_server',
  authorized: true, expiresAtMs: nowMs + 60_000,
  consentVersion: 'v1', ...extras,
});
const teenGuardian = guardian(['share_personal_info']);
assert.equal(check('share_personal_info', 'teen_13_17', {
  guardian: teenGuardian, adultAction: adultAction(),
}).allowed, true);
denied(check('share_personal_info', 'teen_13_17', { adultAction: adultAction() }),
  'requires_guardian_action');
for (const invalidGrant of [
  null,
  guardian(['share_personal_info'], { active: false }),
  guardian(['share_personal_info'], { expiresAtMs: nowMs }),
  guardian(['share_personal_info'], { issuer: 'client' }),
  guardian(['publish_listing']),
]) {
  denied(check('share_personal_info', 'teen_13_17', {
    guardian: invalidGrant, adultAction: adultAction(),
  }), 'requires_guardian_action');
}
denied(check('share_personal_info', 'teen_13_17', {
  guardian: teenGuardian, adultAction: adultAction({ actorUid: 'different-adult' }),
}), 'requires_guardian_action');
// Revoked consent cannot be replayed after an issuer creates a NEW grant
// with the same guardian but a new consent version/epoch.
denied(check('share_personal_info', 'teen_13_17', {
  guardian: guardian(['share_personal_info'], { consentVersion: 'v2' }),
  adultAction: adultAction({ consentVersion: 'v1' }),
}), 'requires_guardian_action');
denied(check('share_personal_info', 'teen_13_17', {
  guardian: teenGuardian, adultAction: adultAction({ consentVersion: undefined }),
}), 'requires_guardian_action');
denied(check('share_personal_info', 'teen_13_17', {
  guardian: teenGuardian, adultAction: adultAction({ consentVersion: ' ' }),
}), 'requires_guardian_action');
// Only a new trusted action bound to the new consent epoch can pass this
// pure policy decision. Backend identity/provenance remain unproven.
assert.equal(check('share_personal_info', 'teen_13_17', {
  guardian: guardian(['share_personal_info'], { consentVersion: 'v2' }),
  adultAction: adultAction({ consentVersion: 'v2' }),
}).allowed, true);
denied(check('share_personal_info', 'teen_13_17', { adultAction: adultAction({ expiresAtMs: nowMs }) }), 'requires_guardian_action');
denied(check('share_personal_info', 'teen_13_17', { adultAction: adultAction({ authorized: false }) }), 'requires_guardian_action');
denied(check('share_personal_info', 'teen_13_17', { adultAction: adultAction({ actorUid: 'child' }) }), 'requires_guardian_action');
denied(check('share_personal_info', 'teen_13_17', { adultAction: adultAction({ issuer: 'client' }) }), 'requires_guardian_action');
denied(check('share_personal_info', 'teen_13_17', { adultAction: adultAction({ capability: 'direct_chat' }) }), 'requires_guardian_action');
denied(check('precise_location', 'teen_13_17'), 'age_restricted');
denied(check('topi_generative', 'adult'), 'topi_runtime_unapproved');
denied(check('topi_generative', 'adult', { topi: { approved: true, issuer: 'trusted_server', audience: 'adults_only' } }), 'topi_runtime_unapproved');
denied(check('topi_generative', 'under_13', { guardian: guardian(['topi_generative']) }), 'topi_runtime_unapproved');
assert.equal(check('topi_generative', 'under_13', {
  guardian: guardian(['topi_generative']),
  topi: { approved: true, issuer: 'trusted_server', audience: 'all_ages' },
}).allowed, true);

// A stale, fractional or untrusted clock must never turn an otherwise valid
// adult proof into a permitted action. This is client-side synthetic policy only.
for (const invalidNow of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY, '1760000000000', null, undefined, {}]) {
  denied(check('browse_approved', 'adult', { nowMs: invalidNow }), 'age_unverified');
  denied(check('direct_chat', 'adult', { nowMs: invalidNow }), 'age_unverified');
}
assert.equal(check('browse_approved', 'adult').allowed, true);

// All proof expiry times must be safe integer milliseconds, not just finite.
for (const invalidExpiry of [nowMs + 0.5, Number.MAX_SAFE_INTEGER + 1, 1e30]) {
  denied(check('browse_approved', 'adult', { age: age('adult', { expiresAtMs: invalidExpiry }) }), 'age_unverified');
  denied(check('direct_chat', 'teen_13_17', { guardian: guardian(['direct_chat'], { expiresAtMs: invalidExpiry }) }), 'guardian_missing');
  denied(check('share_personal_info', 'teen_13_17', { guardian: teenGuardian, adultAction: adultAction({ expiresAtMs: invalidExpiry }) }), 'requires_guardian_action');
}
assert.equal(check('browse_approved', 'adult').allowed, true);
assert.equal(check('direct_chat', 'teen_13_17', { guardian: guardian(['direct_chat']) }).allowed, true);
assert.equal(check('share_personal_info', 'teen_13_17', { guardian: teenGuardian, adultAction: adultAction() }).allowed, true);

// Untrusted runtime JSON must not turn strings, absent fields or unknown
// capability names into approval. These tests are synthetic only.
denied(check('not_registered_capability', 'adult'), 'capability_unknown');
denied(check('not_registered_capability', 'teen_13_17'), 'capability_unknown');
denied(check('browse_approved', 'adult', { age: age('adult', { revoked: 'false' }) }), 'age_unverified');
denied(check('browse_approved', 'adult', { age: age('malformed_band') }), 'age_unverified');
denied(check('browse_approved', 'adult', { age: age('adult', { expiresAtMs: '9999999999999' }) }), 'age_unverified');
denied(check('browse_approved', 'adult', { uid: {} }), 'age_unverified');
denied(check('publish_listing', 'under_13', { guardian: guardian(['publish_listing'], { active: 'true' }) }), 'guardian_missing');
denied(check('publish_listing', 'under_13', { guardian: guardian(['publish_listing'], { consentVersion: null }) }), 'guardian_missing');
denied(check('publish_listing', 'under_13', { guardian: guardian('publish_listing') }), 'guardian_missing');
denied(check('publish_listing', 'under_13', { guardian: guardian(null) }), 'guardian_missing');
denied(check('publish_listing', 'under_13', { guardian: guardian(['publish_listing'], { guardianUid: {} }) }), 'guardian_missing');
denied(check('publish_listing', 'under_13', { guardian: guardian(['publish_listing'], { guardianUid: '  ' }) }), 'guardian_missing');
denied(check('topi_generative', 'adult', {
  topi: { audience: 'all_ages', approved: 'true', issuer: 'trusted_server' },
}), 'topi_runtime_unapproved');
denied(check('share_personal_info', 'teen_13_17', {
  adultAction: adultAction({ authorized: 'true' }),
}), 'requires_guardian_action');
denied(check('share_personal_info', 'teen_13_17', {
  adultAction: adultAction({ actorUid: {} }),
}), 'requires_guardian_action');
denied(check('share_personal_info', 'teen_13_17', {
  adultAction: adultAction({ actorUid: '  ' }),
}), 'requires_guardian_action');
// Neutral age-status presentation must not trust an input field or a previous
// user's proof. REST decoded server-only timestamps are ISO strings.
const record = (band = 'adult', overrides = {}) => ({
  subjectUid: 'child', band, issuer: 'trusted_server',
  revoked: false, expires_at: new Date(nowMs + 60_000).toISOString(), ...overrides,
});
for (const band of ['adult', 'under_13', 'teen_13_17']) {
  assert.equal(trustedAgeBandFromServerRecord('child', record(band), nowMs), band);
}
for (const bad of [null, {}, record('unknown'), record('adult', { revoked: true }),
  record('adult', { issuer: 'client' }), record('adult', { subjectUid: 'other' }),
  record('adult', { expires_at: new Date(nowMs).toISOString() }),
  record('adult', { expires_at: 'not-a-date' }),
  record('adult', { expires_at: 99999999999999 }), record('adult', { band: 'untrusted' })]) {
  assert.equal(trustedAgeBandFromServerRecord('child', bad, nowMs), 'unknown');
}
assert.equal(trustedAgeBandFromServerRecord('other', record(), nowMs), 'unknown');
for (const expiry of ['2099-02-31T12:00:00.000Z','2099-04-31T12:00:00.000Z',
  '2099-01-01T24:00:00.000Z','2099-01-01T12:00:00','2099-01-01T12:00:00.000+00:00',
  '2099-01-01T12:00:00Z','2099-01-01T12:00:00.000Z trailing']) {
  assert.equal(trustedAgeBandFromServerRecord('child', record('adult',{expires_at:expiry}),nowMs),'unknown',expiry);
}
assert.equal(trustedAgeBandFromServerRecord('child', record('adult',{expires_at:'2096-02-29T12:00:00.000Z'}),nowMs),'adult');
console.log('PASS trusted age presentation rejects noncanonical or impossible expiry strings (synthetic)');
const agePanel = fs.readFileSync('src/components/NationalAccountControls.tsx', 'utf8');
const ageSettings = fs.readFileSync('src/services/nationalUserSettings.ts', 'utf8');
assert.match(agePanel, /trustedAgeBand, setTrustedAgeBand/);
assert.match(agePanel, /readTrustedAgeBand\(\)\.catch\(\(\) => 'unknown'/);
assert.match(agePanel, /Verificación de edad del servidor/);
assert.match(agePanel, /Este panel solo informa; no concede acceso/);
assert.match(ageSettings, /age_proofs_v2\/\$\{ownerUid\}/);
assert.match(ageSettings, /firebase\.currentSession\?\.uid !== ownerUid/);
assert.doesNotMatch(agePanel, /setTrustedAgeBand\(event\.target\.value\)/);
console.log('PASS neutral server-age presentation unknown fail-closed; account/session binding; no self-declared authority');
// Source-only UGC contract: no checkbox can stand in for trusted issuance.
const ruleVersion = 'ugc-beta-draft-2026-11-14-v1';
const ugc = (overrides = {}) => ({
  subjectUid: 'child', issuer: 'trusted_server', rulesVersion: ruleVersion,
  granted: true, revoked: false, expiresAtMs: nowMs + 60_000, ...overrides,
});
const ugcCheck = (overrides = {}) => trustedUgcConsentReady({
  uid: 'child', rulesVersion: ruleVersion, nowMs, age: age('adult'),
  consent: ugc(), ...overrides,
});
assert.equal(ugcCheck(), true);
for (const invalid of [null, ugc({ subjectUid: 'other' }), ugc({ issuer: 'client' }),
  ugc({ rulesVersion: 'superseded' }), ugc({ granted: false }), ugc({ revoked: true }),
  ugc({ expiresAtMs: nowMs }), ugc({ expiresAtMs: '9999999999999' })]) {
  assert.equal(ugcCheck({ consent: invalid }), false);
}
assert.equal(ugcCheck({ age: null }), false);
assert.equal(ugcCheck({ age: age('adult', { revoked: true }) }), false);
assert.equal(ugcCheck({ rulesVersion: '' }), false);
assert.equal(ugcCheck({ rulesVersion: 'new-version', consent: ugc() }), false);
for (const band of ['teen_13_17', 'under_13']) {
  assert.equal(ugcCheck({ age: age(band), consent: ugc() }), false);
  assert.equal(ugcCheck({ age: age(band), guardian: guardian(['publish_listing']), consent: ugc() }), false);
  assert.equal(ugcCheck({ age: age(band), guardian: guardian(['publish_listing']),
    consent: ugc({ guardianConsentVersion: 'v1' }) }), true);
  assert.equal(ugcCheck({ age: age(band), guardian: guardian(['publish_listing'], { consentVersion: 'v2' }),
    consent: ugc({ guardianConsentVersion: 'v1' }) }), false);
  assert.equal(ugcCheck({ age: age(band), guardian: guardian(['publish_listing'], { active: false }),
    consent: ugc({ guardianConsentVersion: 'v1' }) }), false);
}
console.log('PASS UGC trusted server consent source contract: version/uid/expiry/revocation/guardian epoch; not deployed');

console.log('PASS guardian strict runtime-proof rejection cases (synthetic; backend authority still pending)');
