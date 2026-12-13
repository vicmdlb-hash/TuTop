import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createNativePushOperationQueue, matchesNativePushSession, needsNativePushOwnershipReset, nativePushReconciliationStillPending } from '../src/lib/nativePushSessionGuard.ts';
import { isNativePushOptedOut, setNativePushOptOut, NATIVE_PUSH_OPT_OUT_PREFIX } from '../src/lib/nativePushOptOut.ts';
import { createFirstPushTokenDocument, normalizePushTokenIdentity, normalizePushAppVersion } from '../src/lib/pushTokenCreateFirst.ts';
const A={uid:'synthetic-A',refreshToken:'synthetic-session-A',generation:3,epoch:7};
const same={uid:A.uid,refreshToken:A.refreshToken};
assert.equal(matchesNativePushSession(A,same,3,7,false),true);
for(const [identity,generation,epoch,pending] of [
  [null,3,7,false], [{uid:'synthetic-B',refreshToken:'other'},3,7,false],
  [same,4,7,false], [same,3,8,false], [same,3,7,true],
  [{uid:'synthetic-A',refreshToken:'rotated'},3,7,false],
]) assert.equal(matchesNativePushSession(A,identity,generation,epoch,pending),false);
assert.equal(matchesNativePushSession(null,same,3,7,false),false);
// Native deleteToken is the decisive ownership boundary, regardless of server cleanup.
assert.equal(needsNativePushOwnershipReset(false), true, 'native deletion failure requires reset even when server unregister succeeded');
assert.equal(needsNativePushOwnershipReset(true), false, 'successful native deletion need not quarantine a new account');
for (const [deleted, cleared, pending] of [
  [false, false, true],
  [false, true, true],
  [true, false, true],
  [true, true, false],
]) assert.equal(nativePushReconciliationStillPending(deleted, cleared), pending,
  'native reset state requires BOTH token deletion and persistent quarantine removal');
const native=fs.readFileSync('src/services/nativeFirebaseSecurity.ts','utf8').replace(/\r\n/g, '\n');
const backend=fs.readFileSync('src/services/pushBackend.ts','utf8').replace(/\r\n/g, '\n');
const callback=native.slice(native.indexOf("await messaging.addListener('tokenReceived'"),native.indexOf("await messaging.addListener('notificationReceived'"));
assert(callback.includes('const witness = currentPushSessionWitness();'));
assert(callback.includes('syncGrantedPushTokenHealth(witness)'));
assert(!callback.includes('registerToken(token)'),'cannot bind stale event token');
const sync=native.slice(native.indexOf('async function syncGrantedPushTokenHealth('),native.indexOf('async function syncGrantedPushToken()'));
assert(sync.includes('await queueNativePushOperation(() => isCurrentPushSession(witness) && !nativePushOptedOut(), async () => {'), 'registration must obtain token only inside the shared queue and current-owner guard');
assert(sync.indexOf('getNativeAppCheckToken(false)') < sync.indexOf('return messaging.getToken()'));
assert(sync.lastIndexOf('getNativeAppCheckToken(false)') < sync.indexOf('await registerToken(token, witness)'));
{
  const code = sync.replace('providedWitness?: PushSessionWitness,', 'providedWitness,')
    .replace(': Promise<{ registered: boolean; reason: PushRegistrationReason }>', '')
    .replace(/ as PushRegistrationReason/g, '').replace('let result: any;', 'let result;');
  for (const scenario of ['no-app-check','app-check-reject','switch-before-token','opt-out-before-token','app-check-lost-after-token','switch-before-write','normal']) {
    let current = true, optedOut = false, checks = 0, nativeCalls = 0, writes = 0;
    const run = vm.runInNewContext(code + '\n syncGrantedPushTokenHealth', {
      currentPushSessionWitness: () => A,
      isCurrentPushSession: () => current,
      nativePushOptedOut: () => optedOut,
      capacitorPlugin: () => ({getToken: async () => {nativeCalls++; return {token:'synthetic-fcm'};}}),
      installMessagingListeners: async () => {},
      nativePushPermission: async () => 'granted',
      queueNativePushOperation: createNativePushOperationQueue(),
      getNativeAppCheckToken: async () => {
        checks++;
        if (scenario === 'app-check-reject') throw Error('synthetic unavailable');
        if (scenario === 'no-app-check' || (scenario === 'app-check-lost-after-token' && checks === 2)) return null;
        if (scenario === 'switch-before-token' || (scenario === 'switch-before-write' && checks === 2)) current = false;
        if (scenario === 'opt-out-before-token') optedOut = true;
        return 'synthetic-app-check';
      },
      registerToken: async () => {assert(current && !optedOut);writes++;},
      classifyPushFailure: () => 'token-registration-failed',
    });
    const result = await run(A);
    assert.equal(result.registered, scenario === 'normal', scenario);
    assert.equal(writes, scenario === 'normal' ? 1 : 0, scenario);
    assert.equal(nativeCalls, ['app-check-lost-after-token','switch-before-write','normal'].includes(scenario) ? 1 : 0, scenario);
    if (['no-app-check','app-check-reject','app-check-lost-after-token'].includes(scenario))
      assert.equal(result.reason, 'push-app-check-unavailable', scenario);
  }
  console.log('PASS push App Check availability gate before native token and backend registration (synthetic only)');
}
assert(sync.includes('if (!isCurrentPushSession(witness)) return denied;'));
assert(sync.includes('await registerToken(token, witness);'));
assert(
  /pushRegistrationEpoch \+= 1;\r?\n\s*initialization = null;/.test(native),
  'sign-out preparation must revoke the push epoch before clearing initialization',
);
const signout = native.slice(native.indexOf('export async function prepareNativePushForAccountSignOut()'));
assert(signout.includes('needsNativePushOwnershipReset(tokenDeleted)'),
  'signout must quarantine native token failures independent of serverDeactivated');
assert(!signout.includes('!serverDeactivated && !tokenDeleted'),
  'server unregister alone must never bypass pending native token reset');
const reconcileReset = native.slice(native.indexOf('async function reconcilePendingPushOwnershipReset()'),
  native.indexOf('export async function initializeNativeFirebaseSecurity()'));
assert(reconcileReset.includes('const resetCleared = tokenDeleted && cleanupEpoch === pushRegistrationEpoch'),
  'a stale async reconciliation must not clear a newer token quarantine');
assert(reconcileReset.includes('? setPendingPushOwnershipReset(false)'),
  'native token cleanup must confirm the persistent marker was cleared');
assert(reconcileReset.includes('nativePushReconciliationStillPending(tokenDeleted, resetCleared) || pendingPushOwnershipReset()'),
  'reported pending state must fail closed if persistence or marker readback fails');
assert(!reconcileReset.includes('return { pending: !tokenDeleted, tokenDeleted }'),
  'native deleteToken success must no longer imply reconciliation success');
const register=backend.slice(backend.indexOf('async registerDeviceToken('),backend.indexOf('async unregisterDeviceToken('));
assert(register.includes('const assertOwner = () => {'));
assert(register.includes('const tokenHash = await sha256(cleanToken);\n    assertOwner();'));
assert(register.includes('await createFirstPushTokenDocument('), 'push registration must use create-first helper');
assert(register.includes('...options, requireAppCheck: true, beforeDispatch: assertOwner,'), 'both create and update must preserve attestation and current consent at dispatch');
assert(!register.includes('getDocument(`device_tokens/${id}`)'),
  'push registration must not pre-GET a missing token doc under strict rules');

const syntheticRecord = {
  owner_uid: 'synthetic-A',
  token: 'synthetic-fcm-token-abcdefghijklmnopqrstuvwxyz',
  platform: 'android',
  app_version: '0.9.2-beta.0',
  active: true,
  created_at: '2026-11-07T00:00:00.000Z',
  updated_at: '2026-11-07T00:00:00.000Z',
};
const createdWrites = [];
const created = await createFirstPushTokenDocument(
  async (payload, options) => { createdWrites.push({ payload, options }); },
  syntheticRecord, () => {},
);
assert.equal(created, 'created');
assert.equal(createdWrites.length, 1, 'registration must not pre-GET or need another write on new document');
assert.deepEqual(createdWrites[0].options, { exists: false });
assert.equal(createdWrites[0].payload.created_at, syntheticRecord.created_at);

const existsError = Object.assign(new Error('document exists'), {
  status: 409, payload: { error: { status: 'ALREADY_EXISTS' } },
});
const existingWrites = [];
const updated = await createFirstPushTokenDocument(
  async (payload, options) => {
    existingWrites.push({ payload, options });
    if (existingWrites.length === 1) throw existsError;
  }, syntheticRecord, () => {},
);
assert.equal(updated, 'updated');
assert.equal(existingWrites.length, 2);
assert.deepEqual(existingWrites[0].options, { exists: false });
assert.deepEqual(existingWrites[1].options, { merge: true, exists: true });
assert.equal('created_at' in existingWrites[1].payload, false, 'rebind must preserve original created_at');
assert.equal(existingWrites[1].payload.owner_uid, syntheticRecord.owner_uid);

for (const rejected of [
  Object.assign(new Error('denied'), { status: 403, payload: { error: { status: 'PERMISSION_DENIED' } } }),
  Object.assign(new Error('conflict'), { status: 409, payload: { error: { status: 'ABORTED' } } }),
  new Error('ALREADY_EXISTS'),
]) {
  let writes = 0;
  await assert.rejects(createFirstPushTokenDocument(async () => { writes += 1; throw rejected; },
    syntheticRecord, () => {}), (error) => error === rejected);
  assert.equal(writes, 1, 'any non-ALREADY_EXISTS failure must never trigger an update');
}
let ownerStillCurrent = true;
let attemptedWrites = 0;
await assert.rejects(createFirstPushTokenDocument(
  async () => { attemptedWrites += 1; ownerStillCurrent = false; throw existsError; },
  syntheticRecord,
  () => { if (!ownerStillCurrent) throw new Error('PUSH_OWNER_SESSION_CHANGED'); },
), /PUSH_OWNER_SESSION_CHANGED/);
assert.equal(attemptedWrites, 1, 'stale A must never update an existing record after B login');


// Runtime native callbacks can bypass TS annotations: reject invalid token,
// platform and appVersion before building Firestore keys or creating writes.
assert.deepEqual(normalizePushTokenIdentity(
  '  synthetic-fcm-token-abcdefghijklmnopqrstuvwxyz  ', 'android',
), { token: 'synthetic-fcm-token-abcdefghijklmnopqrstuvwxyz', platform: 'android' });
for (const badToken of [null, {}, [], false, 7, '', 'short', 'x'.repeat(4097)]) {
  assert.throws(() => normalizePushTokenIdentity(badToken, 'android'), /INVALID_PUSH_TOKEN/);
}
// Reject embedded whitespace, control and invisible directional characters
// before token hashing or document registration/unregistration.
for (const codePoint of [10, 0, 32, 127, 8203, 8238, 8294, 133]) {
  const malformed = 'a'.repeat(20) + String.fromCharCode(codePoint) + 'b'.repeat(20);
  assert.throws(() => normalizePushTokenIdentity(malformed, 'android'), /INVALID_PUSH_TOKEN/);
}
for (const valid of ['  synthetic-fcm-token-abcdefghijklmnopqrstuvwxyz  ',
  'synthetic:APA91b_abcdefghijklmnopqrstuvwxyz', 'x'.repeat(20), 'x'.repeat(4096)]) {
  assert.equal(normalizePushTokenIdentity(valid, 'android').token, valid.trim());
}
for (const badPlatform of ['android/../admin', 'Android', 'bluetooth', 1, {}, null, '']) {
  assert.throws(() => normalizePushTokenIdentity(syntheticRecord.token, badPlatform),
    /INVALID_PUSH_PLATFORM/);
}
assert.equal(normalizePushAppVersion('  0.9.2-beta.0  '), '0.9.2-beta.0');
for (const badVersion of [null, undefined, {}, [], 1, '', '   ', '\u0000private', 'x'.repeat(129)]) {
  assert.throws(() => normalizePushAppVersion(badVersion), /INVALID_PUSH_APP_VERSION/);
}
assert(register.includes('normalizePushTokenIdentity(token, platform)'),
  'push register must use runtime validation before hashing/writing');
assert(register.includes('normalizePushAppVersion(appVersion)'),
  'push register must reject malformed app versions');
const unregister=backend.slice(backend.indexOf('async unregisterDeviceToken('),
  backend.indexOf('async loadTrustedNotifications('));
assert(unregister.includes('normalizePushTokenIdentity(token, platform)'),
  'unregister must validate the same token identity before constructing a document ID');

// Synthetic localStorage only, no real tokens/accounts/devices.
const pushMarkers = new Map();
const pushStorage = {
  getItem: (key) => pushMarkers.get(key) ?? null,
  setItem: (key, value) => { pushMarkers.set(key, value); },
  removeItem: (key) => { pushMarkers.delete(key); },
};
assert.equal(isNativePushOptedOut('synthetic-A', pushStorage), true, 'missing/legacy marker is not affirmative consent');
assert.equal(setNativePushOptOut('synthetic-A', true, pushStorage), true);
assert.equal(pushMarkers.get(NATIVE_PUSH_OPT_OUT_PREFIX + 'synthetic-A'), '1');
assert.equal(isNativePushOptedOut('synthetic-A', pushStorage), true);
assert.equal(isNativePushOptedOut('synthetic-B', pushStorage), true, 'other UID must independently opt in');
pushMarkers.set(NATIVE_PUSH_OPT_OUT_PREFIX + 'synthetic-A', 'corrupted');
assert.equal(isNativePushOptedOut('synthetic-A', pushStorage), true, 'tampered persistent opt-out must fail closed');
assert.equal(setNativePushOptOut('synthetic-A', false, pushStorage), true);
assert.equal(pushMarkers.get(NATIVE_PUSH_OPT_OUT_PREFIX + 'synthetic-A'), '0');
assert.equal(isNativePushOptedOut('synthetic-A', pushStorage), false);
assert.equal(isNativePushOptedOut('synthetic-B', pushStorage), true, 'A opt-in cannot authorize B');
// Padded/coerced identities must not read or overwrite another owner's consent.
for (const malformed of [' synthetic-A', 'synthetic-A ', 'synthetic-A\n', { toString: () => 'synthetic-A' }, 1234]) {
  const before = JSON.stringify([...pushMarkers]);
  assert.equal(isNativePushOptedOut(malformed, pushStorage), true);
  assert.equal(setNativePushOptOut(malformed, false, pushStorage), false);
  assert.equal(setNativePushOptOut(malformed, true, pushStorage), false);
  assert.equal(JSON.stringify([...pushMarkers]), before, 'invalid UID must not mutate consent storage');
}
for (const malformed of [undefined, null, 0, 1, '', 'false', {}, []]) {
  const before = JSON.stringify([...pushMarkers]);
  assert.equal(setNativePushOptOut('synthetic-A', malformed, pushStorage), false);
  assert.equal(JSON.stringify([...pushMarkers]), before, 'invalid consent must not change existing opt-in');
}
assert.equal(setNativePushOptOut('synthetic-A', true, pushStorage), true);
for (const malformed of [undefined, null, 0, '', 'false']) {
  assert.equal(setNativePushOptOut('synthetic-A', malformed, pushStorage), false);
  assert.equal(isNativePushOptedOut('synthetic-A', pushStorage), true, 'invalid consent must not enable push');
}
pushMarkers.delete(NATIVE_PUSH_OPT_OUT_PREFIX + 'synthetic-A');
assert.equal(isNativePushOptedOut('synthetic-A', pushStorage), true, 'lost preference must require renewed opt-in');
assert.equal(isNativePushOptedOut('invalid uid!', pushStorage), true);
assert.equal(setNativePushOptOut('invalid uid!', true, pushStorage), false);
const inaccessible = {
  getItem() { throw new Error('storage unavailable'); },
  setItem() { throw new Error('storage unavailable'); },
  removeItem() { throw new Error('storage unavailable'); },
};
assert.equal(isNativePushOptedOut('synthetic-A', inaccessible), true);
assert.equal(setNativePushOptOut('synthetic-A', false, inaccessible), false);
assert.equal(setNativePushOptOut('synthetic-A', true, inaccessible), false);


// A failed preference write must fence an older affirmative consent marker
// in this process, independently per UID, until verified explicit re-enable.
{
  const owner = 'synthetic-quota-owner';
  const other = 'synthetic-quota-other';
  const entries = new Map([[NATIVE_PUSH_OPT_OUT_PREFIX + owner, '0'],
    [NATIVE_PUSH_OPT_OUT_PREFIX + other, '0']]);
  let writeFails = true;
  const storage = {
    getItem: key => entries.get(key) ?? null,
    setItem: (key, value) => { if (writeFails) throw Error('synthetic quota'); entries.set(key, value); },
    removeItem: key => { entries.delete(key); },
  };
  assert.equal(isNativePushOptedOut(owner, storage), false);
  assert.equal(setNativePushOptOut(owner, true, storage), false);
  assert.equal(isNativePushOptedOut(owner, storage), true);
  assert.equal(isNativePushOptedOut(other, storage), false);
  assert.equal(setNativePushOptOut(owner, false, storage), false);
  assert.equal(isNativePushOptedOut(owner, storage), true);
  writeFails = false;
  assert.equal(isNativePushOptedOut(owner, storage), true);
  assert.equal(setNativePushOptOut(owner, false, storage), true);
  assert.equal(isNativePushOptedOut(owner, storage), false);
  assert.equal(setNativePushOptOut(owner, true, storage), true);
  assert.equal(isNativePushOptedOut(owner, storage), true);
}

const resetHelpers = native.slice(native.indexOf('function pendingPushOwnershipReset()'),
  native.indexOf('function installPushOwnershipRetryListener()'))
  // The source module is TypeScript; node:vm evaluates JavaScript, not TS annotations.
  .replace('function setPendingPushOwnershipReset(pending: boolean)',
    'function setPendingPushOwnershipReset(pending)');
assert(resetHelpers.includes('function setPendingPushOwnershipReset(pending)'),
  'synthetic VM must execute the actual reset helper after removing its one TS annotation');
const makeResetGuard = (localStorage) => vm.runInNewContext(
  `let pendingPushOwnershipResetVolatile = false;
const PENDING_PUSH_OWNERSHIP_RESET_KEY = 'tutop.synthetic-push-reset';
${resetHelpers}
({ pendingPushOwnershipReset, setPendingPushOwnershipReset });`,
  { localStorage },
);
const storedReset = new Map();
const normalResetStore = {
  getItem: key => storedReset.get(key) ?? null,
  setItem: (key, value) => { storedReset.set(key, value); },
  removeItem: key => { storedReset.delete(key); },
};
const normalGuard = makeResetGuard(normalResetStore);
assert.equal(normalGuard.pendingPushOwnershipReset(), false);
assert.equal(normalGuard.setPendingPushOwnershipReset(true), true);
assert.equal(normalGuard.pendingPushOwnershipReset(), true);
assert.equal(normalGuard.setPendingPushOwnershipReset(false), true);
assert.equal(normalGuard.pendingPushOwnershipReset(), false);
// A native deleteToken success cannot clear the gate when localStorage removal fails.
const unclearedMarker = new Map([['tutop.synthetic-push-reset', '1']]);
const failingRemoval = makeResetGuard({
  getItem: key => unclearedMarker.get(key) ?? null,
  setItem: (key, value) => { unclearedMarker.set(key, value); },
  removeItem: () => { throw new Error('storage blocked'); },
});
assert.equal(failingRemoval.pendingPushOwnershipReset(), true);
assert.equal(failingRemoval.setPendingPushOwnershipReset(false), false);
assert.equal(failingRemoval.pendingPushOwnershipReset(), true);
assert.equal(nativePushReconciliationStillPending(true, false), true);
let writeAllowed = false;
const failingWriteStore = {
  getItem: () => null,
  setItem: () => { if (!writeAllowed) throw new Error('quota exceeded'); },
  removeItem: () => {},
};
const quotaGuard = makeResetGuard(failingWriteStore);
assert.equal(quotaGuard.setPendingPushOwnershipReset(true), false);
assert.equal(quotaGuard.pendingPushOwnershipReset(), true,
  'push ownership reset persistence failure must quarantine within this process');
writeAllowed = true;
assert.equal(quotaGuard.pendingPushOwnershipReset(), true,
  'later storage availability alone must not silently clear quarantine');
assert.equal(quotaGuard.setPendingPushOwnershipReset(false), true);
assert.equal(quotaGuard.pendingPushOwnershipReset(), false);
const readFailureGuard = makeResetGuard({
  getItem: () => { throw new Error('blocked'); },
  setItem: () => {},
  removeItem: () => {},
});
assert.equal(readFailureGuard.pendingPushOwnershipReset(), true,
  'failed storage read must never authorize reusing a token under another owner');

const emit = native.slice(native.indexOf('function emitNotificationIntent('), native.indexOf('function currentPushSessionWitness()'));
const init = native.slice(native.indexOf('export async function initializeNativeFirebaseSecurity()'), native.indexOf('export async function nativePushRegistrationHealth()'));
const health = native.slice(native.indexOf('export async function nativePushRegistrationHealth()'), native.indexOf('export async function enableNativePushNotifications()'));
const enable = native.slice(native.indexOf('export async function enableNativePushNotifications()'), native.indexOf('export async function disableNativePushNotifications()'));
const disable = native.slice(native.indexOf('export async function disableNativePushNotifications()'), native.indexOf('function bounded<'));
assert(emit.includes('pendingPushOwnershipReset() || nativePushOptedOut()'), 'opted-out owners must not route stale token events');
assert(native.includes('if (pendingPushOwnershipReset() || nativePushOptedOut()) return null;'));
assert(sync.includes("if (nativePushOptedOut()) return { registered: false, reason: 'user-opted-out' };"));
assert(init.includes('await syncGrantedPushToken().catch(() => false)'), 'automatic registration must preserve opt-out check inside sync');
assert(health.includes('if (nativePushOptedOut())'), 'health checks must never re-enable opt-out');
assert(health.includes("reason: 'user-opted-out'"));
assert(enable.includes('setNativePushOptOut(uid, false)'), 'only direct explicit enable action may clear opt-out');
assert(enable.includes('pushRegistrationEpoch += 1;'));
assert(disable.includes('setNativePushOptOut(owner.uid, true)'), 'disable must persist opt-out before touching native token');
assert(disable.indexOf('setNativePushOptOut(owner.uid, true)') < disable.indexOf('pushRegistrationEpoch += 1;'));
assert(disable.includes('if (!isSameOwner()) return false;'), 'late token cleanup must reject new owner');


 // Health probe must stay bound to the session that initiated it, even when
 // permission/reconciliation await native callbacks. No native or network IO.
 {
   const code = health.replace(/^export /, '').replace(/ as (PushPermission|PushRegistrationReason)/g, '');
   for (const scenario of ['permission-switch','permission-rotation','reconcile-switch','reconcile-optout','registration-switch','registration-optout','registration-quarantine','initial-optout','no-session','permission-denied','reconcile-pending','normal']) {
     let identity = scenario === 'no-session' ? null : { uid: 'synthetic-A', refreshToken: 'synthetic-session-A' };
     let generation = 1, pending = false, optedOut = scenario === 'initial-optout';
     const calls = [];
     const switchOwner = () => { identity = { uid: 'synthetic-B', refreshToken: 'synthetic-session-B' }; generation++; };
     const current = (witness) => matchesNativePushSession(witness, identity, generation, 7, pending);
     const run = vm.runInNewContext(code + '\n nativePushRegistrationHealth', {
       pushRegistrationEpoch: 7, matchesNativePushSession,
       verifiedEmailBetaAuth: { readSessionIdentity: () => identity, sessionGeneration: () => generation },
       pendingPushOwnershipReset: () => pending,
       nativePushOptedOut: () => optedOut || !identity,
       isCurrentPushSession: current,
       nativePushPermission: async () => {
         if (scenario === 'permission-switch') switchOwner();
         if (scenario === 'permission-rotation') { identity = { ...identity, refreshToken: 'rotated' }; generation++; }
         return scenario === 'permission-denied' ? 'denied' : 'granted';
       },
       reconcilePendingPushOwnershipReset: async () => {
         if (scenario === 'reconcile-switch') switchOwner();
         if (scenario === 'reconcile-optout') optedOut = true;
         if (scenario === 'reconcile-pending') pending = true;
         return { pending };
       },
       syncGrantedPushTokenHealth: async (witness) => {
         if (!witness || !current(witness) || optedOut) throw Error('STALE_PROBE_REACHED_SYNC');
         calls.push(witness.uid);
         if (scenario === 'registration-switch') switchOwner();
         if (scenario === 'registration-optout') optedOut = true;
         if (scenario === 'registration-quarantine') pending = true;
         return { registered: true, reason: 'registered' };
       },
     });
     const result = await run();
     assert.equal(result.tokenRegistered, scenario === 'normal', scenario);
     if (['permission-switch','permission-rotation','reconcile-switch','reconcile-optout','initial-optout','no-session','permission-denied','reconcile-pending'].includes(scenario))
       assert.equal(calls.length, 0, scenario);
     if (scenario === 'registration-quarantine') assert.equal(result.ownershipReconciliationPending, true);
     if (scenario === 'normal') assert.deepEqual(calls, ['synthetic-A']);
   }
   console.log('PASS native push health probe rejects stale session, opt-out and quarantine results');
 }

 // Exercise real disable function, not just a static marker. A local delete
 // may succeed while server retirement is unknown; opt-out still persists.
 const disableCode = disable.replace(/^export /, '');
 for (const scenario of [
   { receipt: true, serverFails: false, deleteFails: false, expected: true },
   { receipt: true, serverFails: true, deleteFails: false, expected: false },
   { receipt: false, serverFails: false, deleteFails: false, expected: false },
   { receipt: true, serverFails: false, deleteFails: true, expected: false },
 ]) {
   let optedOut = false, serverCalls = 0, deleteCalls = 0;
   const ctx = {
     pushRegistrationEpoch: 0,
     isNativeFirebaseRuntime: () => true,
     verifiedEmailBetaAuth: {
       readSessionIdentity: () => ({ uid: 'synthetic-owner', refreshToken: 'synthetic-refresh' }),
       sessionGeneration: () => 1,
     },
     setNativePushOptOut: () => { optedOut = true; return true; },
     capacitorPlugin: () => ({
       getToken: () => assert.fail('disable must not mint or obtain a token'),
       deleteToken: async () => { deleteCalls++; if (scenario.deleteFails) throw Error('synthetic'); },
     }),
     queueNativePushOperation: async (guard, operation) => {
       assert(guard()); return operation();
     },
     retireNativePushReceipts: async () => {
       serverCalls++; if (scenario.serverFails) throw Error('synthetic');
       return scenario.receipt;
     },
     bounded: (promise, _ms, fallback) => Promise.resolve(promise).catch(() => fallback),
   };
   const runDisable = vm.runInNewContext(disableCode + '\n disableNativePushNotifications', ctx);
   assert.equal(await runDisable(), scenario.expected);
   assert.equal(optedOut, true);
   assert.equal(serverCalls, 1);
   assert.equal(deleteCalls, 1, 'native deletion is attempted even when server cleanup fails or is unknown');
 }
 console.log('PASS disable native push: no false server acknowledgement');

const permissionUI = fs.readFileSync('src/components/PermissionSettings.tsx','utf8');
const deviceHealthUI = fs.readFileSync('src/components/DeviceHealthPanel.tsx','utf8');
assert(permissionUI.includes("reason === 'user-opted-out'"));
assert(permissionUI.includes("return 'Activar push'"), 'explicit opt-in action must not be disguised as a status check');
assert(deviceHealthUI.includes("reason === 'user-opted-out'"));
console.log('PASS synthetic native push per-owner opt-out persistence, fail-closed storage, no automatic re-register or stale routing');

// Exercise the real initialization function with delayed App Check, without
// connecting native plugins or Firebase. An old startup cannot register a new
// UID after sign-out or erase a newer initialization promise.
const isolatedInitCode = init.replace(/^export /, '');
const appCheckResolvers = [];
let pluginAvailable = true;
let installedListeners = 0;
let nativeRegistrations = 0;
const initContext = {
  initialization: null,
  pushRegistrationEpoch: 0,
  isNativeFirebaseRuntime: () => true,
  installPushOwnershipRetryListener: () => {},
  initializeNativeAppCheck: () => new Promise(resolve => { appCheckResolvers.push(resolve); }),
  capacitorPlugin: () => pluginAvailable ? { getToken: async () => ({ token: 'synthetic' }) } : null,
  installMessagingListeners: async () => { installedListeners += 1; },
  reconcilePendingPushOwnershipReset: async () => ({ pending: false, tokenDeleted: false }),
  syncGrantedPushToken: async () => { nativeRegistrations += 1; return true; },
};
const startNativeInitialization = vm.runInNewContext(
  isolatedInitCode + '\ninitializeNativeFirebaseSecurity', initContext,
);
const oldInitialization = startNativeInitialization();
assert.equal(appCheckResolvers.length, 1);
initContext.pushRegistrationEpoch += 1; // Simulated sign-out revokes old startup.
initContext.initialization = null;
const currentInitialization = startNativeInitialization();
const currentPendingPromise = initContext.initialization;
assert.equal(appCheckResolvers.length, 2);
appCheckResolvers[0](); // Old App Check resolves after next session starts.
await oldInitialization;
assert.equal(nativeRegistrations, 0, 'old startup must not register the new account');
assert.equal(installedListeners, 0, 'old startup must not install stale listeners');
assert.equal(initContext.initialization, currentPendingPromise,
  'old startup cannot reset a newer initialization promise');
appCheckResolvers[1]();
await currentInitialization;
assert.equal(nativeRegistrations, 1, 'current startup alone registers push');
assert.equal(installedListeners, 1);

// Current missing-plugin startup may still safely clear its own memoized
// promise and be retried; the epoch guard must not permanently poison retry.
initContext.pushRegistrationEpoch += 1;
initContext.initialization = null;
pluginAvailable = false;
const unavailableInitialization = startNativeInitialization();
assert.equal(appCheckResolvers.length, 3);
appCheckResolvers[2]();
await unavailableInitialization;
assert.equal(initContext.initialization, null,
  'current missing-plugin startup must allow an eventual retry');
pluginAvailable = true;
const retriedInitialization = startNativeInitialization();
assert.equal(appCheckResolvers.length, 4);
appCheckResolvers[3]();
await retriedInitialization;
assert.equal(nativeRegistrations, 2);
console.log('PASS native initialization epoch: obsolete App Check completion cannot register next owner or clobber newer startup');



// Exercise the actual (TypeScript-free) sign-out function in a synthetic VM.
// The marker must be durable before receipt retirement awaits, including when the native
// plugin is temporarily missing. Never access Firebase or a physical device.
const signOutCode = native.slice(native.indexOf('export async function prepareNativePushForAccountSignOut()'))
  .replace(/^export /, '').replace('null as any', 'null');
assert(signOutCode.startsWith('async function prepareNativePushForAccountSignOut()'));
const makeSyntheticResetStorage = (failRemoval = false) => {
  const entries = new Map();
  return { entries, storage: {
    getItem: key => entries.get(key) ?? null,
    setItem: (key, value) => { entries.set(key, value); },
    removeItem: key => { if (failRemoval) throw new Error('synthetic-blocked-remove'); entries.delete(key); },
  } };
};
const syntheticSignOut = (plugin, resetGuard, retire = async () => true) => {
  const context = {
    pushRegistrationEpoch: 0, initialization: null,
    isNativeFirebaseRuntime: () => true,
    capacitorPlugin: () => plugin,
    setPendingPushOwnershipReset: resetGuard.setPendingPushOwnershipReset,
    pendingPushOwnershipReset: resetGuard.pendingPushOwnershipReset,
    verifiedEmailBetaAuth: { readSessionIdentity: () => same, sessionGeneration: () => 3 },
    matchesNativePushSession, queueNativePushOperation: createNativePushOperationQueue(),
    needsNativePushOwnershipReset,
    retireNativePushReceipts: retire,
    bounded: (promise, _ms, fallback) => Promise.resolve(promise).catch(() => fallback),
  };
  return vm.runInNewContext(signOutCode + '\nprepareNativePushForAccountSignOut', context)();
};
const offlinePluginStorage = makeSyntheticResetStorage();
const offlinePluginReset = makeResetGuard(offlinePluginStorage.storage);
const pluginMissing = await syntheticSignOut(null, offlinePluginReset);
assert.equal(pluginMissing.tokenDeleted, false);
assert.equal(pluginMissing.ownershipResetQueued, true);
assert.equal(offlinePluginReset.pendingPushOwnershipReset(), true,
  'missing native plugin during logout must quarantine previous owner');
assert.equal(offlinePluginStorage.entries.get('tutop.synthetic-push-reset'), '1');

const interruptedStorage = makeSyntheticResetStorage();
const interruptedReset = makeResetGuard(interruptedStorage.storage);
let resolveRetirement;
const delayedRetirement = new Promise(resolve => { resolveRetirement = resolve; });
const pendingLogout = syntheticSignOut({
  getToken: () => assert.fail('sign-out must not mint or obtain a token'), deleteToken: async () => undefined,
}, interruptedReset, () => delayedRetirement);
assert.equal(interruptedStorage.entries.get('tutop.synthetic-push-reset'), '1',
  'owner reset marker MUST persist synchronously before server retirement resolves');
resolveRetirement(true);
const completedLogout = await pendingLogout;
assert.equal(completedLogout.tokenDeleted, true);
assert.equal(completedLogout.ownershipResetQueued, false);
assert.equal(interruptedReset.pendingPushOwnershipReset(), false,
  'clear marker only after native token deletion and successful readback');

const failedNativeStorage = makeSyntheticResetStorage();
const failedNativeReset = makeResetGuard(failedNativeStorage.storage);
const failedNativeLogout = await syntheticSignOut({
  getToken: async () => ({ token: 'synthetic-token-abcdefghijklmnopqrstuvwxyz' }),
  deleteToken: async () => { throw new Error('synthetic-native-delete-failure'); },
}, failedNativeReset);
assert.equal(failedNativeLogout.ownershipResetQueued, true);
assert.equal(failedNativeReset.pendingPushOwnershipReset(), true,
  'native deletion failure must preserve quarantine');

const failedRemovalStorage = makeSyntheticResetStorage(true);
const failedRemovalReset = makeResetGuard(failedRemovalStorage.storage);
const failedRemovalLogout = await syntheticSignOut({
  getToken: async () => ({ token: 'synthetic-token-abcdefghijklmnopqrstuvwxyz' }),
  deleteToken: async () => undefined,
}, failedRemovalReset);
assert.equal(failedRemovalLogout.ownershipResetQueued, true,
  'successful native delete is insufficient without durable marker removal');
assert.equal(failedRemovalReset.pendingPushOwnershipReset(), true);
// Two asynchronous logouts share the module epoch: older cleanup must not
// erase a newer logout's marker even if its native token deletion resolves.
const overlappingStorage = makeSyntheticResetStorage();
const overlappingReset = makeResetGuard(overlappingStorage.storage);
let activeSyntheticPlugin;
const sharedContext = {
  pushRegistrationEpoch: 0, initialization: null,
  isNativeFirebaseRuntime: () => true,
  capacitorPlugin: () => activeSyntheticPlugin,
  setPendingPushOwnershipReset: overlappingReset.setPendingPushOwnershipReset,
  pendingPushOwnershipReset: overlappingReset.pendingPushOwnershipReset,
  verifiedEmailBetaAuth: { readSessionIdentity: () => same, sessionGeneration: () => 3 },
  matchesNativePushSession, queueNativePushOperation: createNativePushOperationQueue(),
  needsNativePushOwnershipReset,
  retireNativePushReceipts: async () => true,
  bounded: (promise, _ms, fallback) => Promise.resolve(promise).catch(() => fallback),
};
const sharedSignOut = vm.runInNewContext(
  signOutCode + '\nprepareNativePushForAccountSignOut', sharedContext,
);
let resolveFirstDelete;
activeSyntheticPlugin = {
  getToken: async () => ({ token: 'synthetic-token-first-abcdefghijklmnopqrstuvwxyz' }),
  deleteToken: () => new Promise(resolve => { resolveFirstDelete = resolve; }),
};
const oldLogout = sharedSignOut();
for (let i = 0; i < 32 && !resolveFirstDelete; i++) await Promise.resolve();
assert.equal(typeof resolveFirstDelete, 'function', 'first logout must reach pending native deletion');
let resolveSecondDelete;
activeSyntheticPlugin = {
  getToken: async () => ({ token: 'synthetic-token-second-abcdefghijklmnopqrstuvwxyz' }),
  deleteToken: () => new Promise(resolve => { resolveSecondDelete = resolve; }),
};
const newLogout = sharedSignOut();
for (let i = 0; i < 32; i++) await Promise.resolve();
assert.equal(resolveSecondDelete, undefined, 'new logout must NOT enter native deletion while old delete is unsettled');
assert.equal(sharedContext.pushRegistrationEpoch, 2);
resolveFirstDelete();
const staleCleanup = await oldLogout;
assert.equal(staleCleanup.tokenDeleted, true);
assert.equal(staleCleanup.ownershipResetQueued, true,
  'stale successful deletion cannot clear the newer ownership reset');
assert.equal(overlappingReset.pendingPushOwnershipReset(), true);
assert.equal(overlappingStorage.entries.get('tutop.synthetic-push-reset'), '1');
for (let i = 0; i < 64 && !resolveSecondDelete; i++) await Promise.resolve();
assert.equal(typeof resolveSecondDelete, 'function', 'new logout must enter deletion after old native operation settles');
resolveSecondDelete();
const currentCleanup = await newLogout;
assert.equal(currentCleanup.ownershipResetQueued, false);
assert.equal(overlappingReset.pendingPushOwnershipReset(), false);
console.log('PASS overlapping native push signouts: stale cleanup cannot release new owner quarantine');

// Reconciliation can race with sign-out too: a late deleteToken() success must
// not erase the new owner's marker, and a current retry may clear it safely.
const reconcileStorage = makeSyntheticResetStorage();
const reconcileGuard = makeResetGuard(reconcileStorage.storage);
assert.equal(reconcileGuard.setPendingPushOwnershipReset(true), true);
let resolveOldReconcileDelete;
let currentReconcilePlugin = {
  deleteToken: () => new Promise(resolve => { resolveOldReconcileDelete = resolve; }),
};
const reconcileContext = {
  pushRegistrationEpoch: 0,
  pendingPushOwnershipReset: reconcileGuard.pendingPushOwnershipReset,
  setPendingPushOwnershipReset: reconcileGuard.setPendingPushOwnershipReset,
  capacitorPlugin: () => currentReconcilePlugin,
  nativePushReconciliationStillPending,
  queueNativePushOperation: createNativePushOperationQueue(),
  bounded: (promise, _ms, fallback) => Promise.resolve(promise).catch(() => fallback),
};
const runReconcile = vm.runInNewContext(
  reconcileReset + '\nreconcilePendingPushOwnershipReset', reconcileContext,
);
const obsoleteReconcile = runReconcile();
for (let i = 0; i < 32 && !resolveOldReconcileDelete; i++) await Promise.resolve();
assert.equal(typeof resolveOldReconcileDelete, 'function');
reconcileContext.pushRegistrationEpoch += 1;
reconcileGuard.setPendingPushOwnershipReset(true);
resolveOldReconcileDelete();
const obsoleteResult = await obsoleteReconcile;
assert.equal(obsoleteResult.tokenDeleted, true);
assert.equal(obsoleteResult.pending, true, 'obsolete reconciliation cannot clear a new sign-out gate');
assert.equal(reconcileStorage.entries.get('tutop.synthetic-push-reset'), '1');
currentReconcilePlugin = { deleteToken: async () => undefined };
const currentReconcile = await runReconcile();
assert.equal(currentReconcile.pending, false, 'current epoch may clear after native deletion');
assert.equal(reconcileGuard.pendingPushOwnershipReset(), false);
console.log('PASS native token reconciliation epoch: outdated cleanup preserves new quarantine');



console.log('PASS synthetic native logout: pre-await quarantine, absent plugin, deletion failure, marker readback failure');

console.log('PASS synthetic native push owner epoch guard, delayed callback and backend CAS pre-write contracts');


// R288/R292: durable, exact-version cleanup intent. Pure fake storage only.
const { createNativePushCleanupLedger, planNativePushCleanup } = await import('../src/lib/nativePushCleanupLedger.ts');
{
  const entries=new Map();
  const storage={getItem:key=>entries.get(key)??null,setItem:(key,value)=>entries.set(key,value)};
  const uid='synthetic-A', other='synthetic-B';
  const id=(owner,n)=>owner+'-android-'+n.toString(16).padStart(20,'0');
  const a=id(uid,1), b=id(uid,2), attempt='attempt_01', newer='attempt_02';
  const version='2026-11-26T23:00:00.123456Z';
  const ledger=createNativePushCleanupLedger(storage,uid);
  ledger.begin(a,attempt);
  assert.equal(createNativePushCleanupLedger(storage,uid).read()[0].updateTime,null,'unknown write survives restart');
  assert.throws(()=>planNativePushCleanup(uid,ledger.read()[0]),/RECEIPT_INVALID/);
  assert.throws(()=>ledger.begin(a,attempt),/ATTEMPT_REUSED/);
  assert.deepEqual(createNativePushCleanupLedger(storage,other).read(),[]);
  assert.throws(()=>ledger.begin(id(other,1),attempt),/INTENT_INVALID/);
  assert.throws(()=>ledger.begin(uid+'-android-../x',attempt),/INTENT_INVALID/);
  assert.throws(()=>ledger.confirm(a,attempt,'2026-02-31T00:00:00Z'),/RECEIPT_INVALID/);
  ledger.confirm(a,attempt,version);
  const old=ledger.read()[0];
  assert.deepEqual(planNativePushCleanup(uid,old),{path:'device_tokens/'+a,options:{merge:true,updateTime:version}});
  assert.throws(()=>planNativePushCleanup(other,old),/RECEIPT_INVALID/);
  ledger.begin(a,newer);
  assert.throws(()=>ledger.confirm(a,attempt,version),/INTENT_STALE/);
  assert.throws(()=>ledger.acknowledge(old),/INTENT_STALE/);
  assert.equal(ledger.read()[0].updateTime,null);
  ledger.confirm(a,newer,version);
  ledger.begin(b,attempt);
  const confirmed=ledger.read().find(e=>e.id===a);
  assert.throws(()=>ledger.confirm(a,newer,'2026-11-26T23:01:00Z'),/RECEIPT_CONFLICT/);
  ledger.acknowledge(confirmed);
  assert.deepEqual(ledger.read(),[{id:b,attempt,updateTime:null}],'only exact confirmed record removed');
  for(let i=3;i<=17;i++)ledger.begin(id(uid,i),attempt);
  assert.throws(()=>ledger.begin(id(uid,18),attempt),/LEDGER_FULL/);
  assert.equal(ledger.read().length,16);
  assert.throws(()=>createNativePushCleanupLedger({getItem:()=>null,setItem:()=>{}},uid).begin(a,attempt),/LEDGER_READBACK/);
  assert.throws(()=>createNativePushCleanupLedger({getItem:()=>null,setItem:()=>{throw Error('quota');}},uid).begin(a,attempt),/quota/);
  entries.set('tutop.push.cleanup.v1.'+uid,JSON.stringify([{id:id(other,1),attempt,updateTime:version}]));
  assert.throws(()=>ledger.read(),/LEDGER_INVALID/);
  console.log('PASS native push cleanup intent ledger and exact-version CAS planning');
}

// R300: real native runtime helper contracts using fake storage and backend only.
const receiptRuntimeSource = native.slice(native.indexOf('async function registerToken('),
  native.indexOf('export async function nativePushPermission('))
  .replace('token: string, witness: PushSessionWitness', 'token, witness')
  .replace('uid: string, isCurrent: () => boolean', 'uid, isCurrent');
assert(!disable.includes('messaging.getToken('));
assert(!signout.includes('messaging.getToken('));
{
  const map = new Map();
  const uid = 'synthetic-A', id = uid + '-android-' + '1'.repeat(20);
  const token = 'synthetic-fcm-token-abcdefghijklmnopqrstuvwxyz';
  const version = '2026-11-26T23:00:00.123456Z';
  let current = true, optOut = false, mode = 'normal', writes = 0, retirements = 0, seed = 0;
  const storage = {getItem:key=>map.get(key)??null,setItem:(key,value)=>map.set(key,value)};
  const backend = {
    registerDeviceToken: async (value, platform, app, guard, hooks) => {
      assert(guard()); assert.equal(value, token); assert.equal(platform, 'android');
      hooks.beforeWrite(id);
      assert.equal(createNativePushCleanupLedger(storage,uid).read()[0].updateTime, null);
      writes++;
      if (mode === 'switch') { current = false; throw Error('synthetic session change'); }
      if (mode !== 'missing') hooks.confirmed(id,version);
    },
    deactivateConfirmedNativeRecord: async (entry,guard) => {
      assert(guard()); assert.equal(entry.id,id); assert.equal(entry.updateTime,version);
      retirements++;
      if (mode === 'conflict') throw Error('synthetic CAS conflict');
    },
  };
  const ctx = {
    isCurrentPushSession:()=>current, nativePushOptedOut:()=>optOut,
    queueNativePushBackendOperation:createNativePushOperationQueue(),
    createNativePushCleanupLedger, localStorage:storage, pushBackend:backend,
    crypto:{getRandomValues:array=>array.fill(++seed)}, appVersion:()=> '0.9.2-beta.0',
  };
  const runtime=vm.runInNewContext(receiptRuntimeSource+'\n({registerToken,retireNativePushReceipts})',ctx);
  const ledger=createNativePushCleanupLedger(storage,uid);
  await runtime.registerToken(token,{uid});
  assert.equal(writes,1); assert.equal(ledger.read()[0].updateTime,version);
  assert(!JSON.stringify([...map]).includes(token),'no raw token at rest');
  mode='conflict';
  assert.equal(await runtime.retireNativePushReceipts(uid,()=>current),false);
  assert.equal(ledger.read()[0].updateTime,version);
  mode='normal';
  assert.equal(await runtime.retireNativePushReceipts(uid,()=>current),true);
  assert.equal(ledger.read().length,0);
  assert.equal(await runtime.retireNativePushReceipts(uid,()=>current),false,'legacy/no receipt remains unknown');
  mode='missing';
  await assert.rejects(runtime.registerToken(token,{uid}),/RECEIPT_UNCONFIRMED/);
  assert.equal(ledger.read()[0].updateTime,null);
  const previousRetirements=retirements;
  assert.equal(await runtime.retireNativePushReceipts(uid,()=>current),false);
  assert.equal(retirements,previousRetirements,'unknown receipt must not authorize a remote write');
  mode='switch';
  await assert.rejects(runtime.registerToken(token,{uid}),/synthetic session change/);
  assert.equal(ledger.read()[0].updateTime,null);
  const previousWrites=writes;
  await assert.rejects(runtime.registerToken(token,{uid}),/PUSH_OWNER_SESSION_CHANGED/);
  current=true;optOut=true;
  await assert.rejects(runtime.registerToken(token,{uid}),/PUSH_OWNER_SESSION_CHANGED/);
  optOut=false;mode='normal';
  ctx.localStorage={getItem:()=>null,setItem:()=>{throw Error('synthetic quota');}};
  await assert.rejects(runtime.registerToken(token,{uid}),/synthetic quota/);
  assert.equal(writes,previousWrites,'storage failure and stale session cannot write remote');
  console.log('PASS native runtime receipt lifecycle: durable intent, exact CAS, conflict, unknown, opt-out, storage failure');
}
