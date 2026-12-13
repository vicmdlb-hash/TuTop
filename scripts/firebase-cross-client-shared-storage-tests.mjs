import assert from 'node:assert/strict';
import vm from 'node:vm';
import { compileTypescriptFixture } from './typescript-fixture-compiler.mjs';

// This suite loads the REAL REST client, lifecycle and bridge modules in a
// synthetic web runtime. No Firebase backend, account, token, or network access.
const transpile = compileTypescriptFixture;

const guardSource = transpile('src/lib/firebaseSharedSessionGuard.ts');
const lifecycleSource = transpile('src/lib/firebaseSessionLifecycle.ts');
const restSource = transpile('src/services/firebaseRest.ts');
const bridgeSource = transpile('src/services/firebaseSessionHardeningBridge.ts');
const projectId = 'demo-auth-isolation';
const key = 'tutop.firebase.session.v2.' + projectId;
const session = (uid, identity) => ({
  uid, idToken: 'synthetic-id-' + identity,
  refreshToken: 'synthetic-refresh-' + identity,
  expiresAt: 0, phone: '+520000000000',
});

function makeHarness(initial = session('A', 'old')) {
  const map = new Map();
  const writes = [];
  const localStorage = {
    getItem(k) { return map.get(k) ?? null; },
    setItem(k, v) { map.set(k, v); writes.push({ op: 'set', key: k }); },
    removeItem(k) { map.delete(k); writes.push({ op: 'remove', key: k }); },
  };
  if (initial) localStorage.setItem(key, JSON.stringify(initial));
  const requests = [];
  const firebaseFetch = (url) => {
    assert.match(url, /securetoken.googleapis.com/, 'only mock secure-token endpoint is allowed');
    return new Promise((resolve) => requests.push({ resolve }));
  };
  const exportsFor = (source, mocks = {}) => {
    const module = { exports: {} };
    vm.runInNewContext(source, {
      module, exports: module.exports,
      require(id) {
        if (!Object.prototype.hasOwnProperty.call(mocks, id)) throw new Error('Unexpected import: ' + id);
        return mocks[id];
      },
      localStorage, URLSearchParams, TextEncoder, Date, Promise,
    }, { timeout: 2000 });
    return module.exports;
  };
  const guard = exportsFor(guardSource);
  const lifecycle = exportsFor(lifecycleSource);
  const rest = exportsFor(restSource, {
    './firebaseHttp': { firebaseFetch, readFirebaseResponseText: async (response) => response.text() },
    './nativeAppCheckToken': { getNativeAppCheckToken: async () => null },
    '../lib/firebaseSharedSessionGuard': guard,
  });
  exportsFor(bridgeSource, {
    '../lib/firebaseSessionLifecycle': lifecycle,
    '../lib/firebaseSharedSessionGuard': guard,
    './firebaseRest': rest,
  });
  function readPersisted() {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  }
  function client() {
    return new rest.FirebaseRestClient({ apiKey: 'synthetic-no-real-key', projectId });
  }
  function writeNew(value) {
    const newest = client();
    newest.persistSession(value);
    return newest;
  }
  async function waitForRequest(index = 0) {
    for (let i = 0; i < 30 && requests.length <= index; i += 1) await Promise.resolve();
    assert.ok(requests[index], 'mock refresh never started');
    return requests[index];
  }
  function settle(request, owner = 'A', token = 'new') {
    request.resolve({
      ok: true, status: 200,
      text: async () => JSON.stringify({
        user_id: owner,
        id_token: 'synthetic-id-' + token,
        refresh_token: 'synthetic-refresh-' + token,
        expires_in: '3600',
      }),
    });
  }
  function reject(request, message = 'INVALID_REFRESH_TOKEN') {
    request.resolve({
      ok: false, status: 400,
      text: async () => JSON.stringify({ error: { message } }),
    });
  }
  return { client, writeNew, waitForRequest, settle, reject, readPersisted, writes };
}

{
  const h = makeHarness();
  const oldA = h.client();
  const p = oldA.getIdToken();
  const pending = await h.waitForRequest();
  oldA.signOut();
  h.writeNew(session('B', 'fresh'));
  h.settle(pending);
  await assert.rejects(p, /AUTH_SESSION_CHANGED/);
  assert.equal(h.readPersisted()?.uid, 'B', 'old A refresh must never erase B login');
  assert.equal(h.readPersisted()?.refreshToken, 'synthetic-refresh-fresh');
}
{
  const h = makeHarness();
  const oldA = h.client();
  const p = oldA.getIdToken();
  const pending = await h.waitForRequest();
  oldA.signOut();
  h.writeNew(session('A', 'relogin'));
  h.settle(pending);
  await assert.rejects(p, /AUTH_SESSION_CHANGED/);
  assert.equal(h.readPersisted()?.refreshToken, 'synthetic-refresh-relogin', 'same UID with new login is different session');
}
{
  const h = makeHarness();
  const oldA = h.client();
  h.writeNew(session('B', 'fresh'));
  oldA.signOut();
  assert.equal(h.readPersisted()?.uid, 'B', 'stale client signOut must not erase B');
}
{
  const h = makeHarness();
  const oldA = h.client();
  const p = oldA.getIdToken();
  const pending = await h.waitForRequest();
  h.writeNew(session('B', 'fresh'));
  h.reject(pending);
  await assert.rejects(p, /INVALID_REFRESH_TOKEN/);
  assert.equal(h.readPersisted()?.uid, 'B', 'old A terminal refresh failure must not clear B');
}
{
  const h = makeHarness();
  const validA = h.client();
  const p = validA.getIdToken();
  const pending = await h.waitForRequest();
  h.settle(pending, 'A', 'refreshed');
  assert.equal(await p, 'synthetic-id-refreshed');
  assert.equal(h.readPersisted()?.uid, 'A');
  assert.equal(h.readPersisted()?.refreshToken, 'synthetic-refresh-refreshed', 'legitimate refresh must still persist');
}
{
  const h = makeHarness();
  const oldA = h.client();
  h.writeNew(session('B', 'fresh'));
  await assert.rejects(oldA.getIdToken(), /AUTH_SESSION_CHANGED/, 'cached token must not pass for stale client');
  assert.equal(h.readPersisted()?.uid, 'B');
}
{
  const h = makeHarness();
  const oldA = h.client();
  const p = oldA.getIdToken();
  const pending = await h.waitForRequest();
  h.writeNew(session('B', 'fresh'));
  h.settle(pending);
  await assert.rejects(p, /AUTH_SESSION_CHANGED/, 'new B login without old explicit signOut must still win');
  assert.equal(h.readPersisted()?.uid, 'B');
}

// Corrupted or client-edited storage must not become an authenticated runtime
// session. Use synthetic tokens and the real FirebaseRestClient constructor.
for (const malformed of [
  { ...session('A', 'x'), uid: {} },
  { ...session('A', 'x'), uid: ' A ' },
  { ...session('A', 'x'), uid: 'A'.repeat(257) },
  { ...session('A', 'x'), idToken: {} },
  { ...session('A', 'x'), idToken: '' },
  { ...session('A', 'x'), refreshToken: ['synthetic-token'] },
  { ...session('A', 'x'), refreshToken: '' },
  { ...session('A', 'x'), expiresAt: '0' },
  { ...session('A', 'x'), expiresAt: -1 },
  { ...session('A', 'x'), phone: {} },
]) {
  const h = makeHarness(malformed);
  const restored = h.client();
  assert.equal(restored.currentSession, null,
    'untrusted storage JSON must not be treated as a verified auth identity');
  await assert.rejects(restored.getIdToken(), /AUTH_REQUIRED/);
}
assert.equal(makeHarness(session('A', 'valid')).client().currentSession?.uid, 'A',
  'valid previously persisted session must continue to restore');
// The real REST client must never reveal malicious Firebase response bodies
// as user-visible errors or stash those bodies on exception payloads.
for (const [remote, expected] of [
  ['INVALID_REFRESH_TOKEN: user=private@example.test bearer=secret-token', 'INVALID_REFRESH_TOKEN'],
  ['USER_DISABLED: private@example.test', 'USER_DISABLED'],
  ['Invalid account private@example.test bearer=secret-token', 'FIREBASE_HTTP_400'],
  ['INVALID_REFRESH_TOKEN_SUFFIX private@example.test', 'FIREBASE_HTTP_400'],
  ['PERMISSION_DENIED: private@example.test', 'PERMISSION_DENIED'],
]) {
  const h = makeHarness();
  const p = h.client().getIdToken();
  const pending = await h.waitForRequest();
  h.reject(pending, remote);
  await assert.rejects(p, (error) =>
    error && typeof error.message === 'string' && error.message === expected
    && error.status === 400 && !Object.hasOwn(error, 'payload')
    && !String(error).includes('private@example.test')
    && !String(error).includes('secret-token'),
    'Firebase REST errors must be allowlisted and data-free');
}
console.log('PASS Firebase REST errors expose only safe diagnostics and HTTP status (synthetic)');

console.log('PASS malformed Firestore REST persisted sessions rejected before network (synthetic)');
console.log('PASS 7 synthetic cross-client shared-session scenarios using actual FirebaseRestClient/lifecycle/bridge; no Firebase traffic');

// R223: auth_status is part of the five-document atomic signup. A string
// instead of a Firestore timestamp denies the entire commit; preserve Rules.
{
  const client = makeHarness().client();
  const at = '2026-12-13T02:12:20.000Z';
  const fields = client.encodeDocumentForWrite('auth_status/A', {
    uid: 'A', email_verified: false, auth_mode: 'email_password_verified_beta',
    last_client_code: 'EMAIL_VERIFICATION_PENDING', last_seen_at: at,
  }).fields;
  assert.equal(fields.last_seen_at.timestampValue, at);
  assert.equal(Object.hasOwn(fields.last_seen_at, 'stringValue'), false);
  for (const invalid of ['2026-02-31T00:00:00.000Z', 'not-a-date']) {
    const v = client.encodeDocumentForWrite('auth_status/A', { last_seen_at: invalid }).fields.last_seen_at;
    assert.equal(v.stringValue, invalid);
    assert.equal(Object.hasOwn(v, 'timestampValue'), false);
  }
  const other = client.encodeDocumentForWrite('users/A', { created_at: at, updated_at: at, nombre: at }).fields;
  assert.equal(other.created_at.timestampValue, at);
  assert.equal(other.updated_at.timestampValue, at);
  assert.equal(other.nombre.stringValue, at);
}
console.log('PASS auth_status last_seen_at REST wire timestamp and invalid-date regressions');
