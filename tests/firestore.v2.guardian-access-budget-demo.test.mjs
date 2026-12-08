import assert from 'node:assert/strict';
import test, { after, beforeEach } from 'node:test';
import { initializeTestEnvironment, assertSucceeds, assertFails } from '@firebase/rules-unit-testing';
import { doc, setDoc, writeBatch, getDoc } from 'firebase/firestore';

// Diagnostic of the documented per-operation access-call ceiling, NOT
// production rules, actual offers, or proof of the guardian root cause.
// Run in a separate emulator invocation so the minimal rules cannot replace
// the full guardian suite's rules or alter its result.
const projectId = 'demo-tutop-post120-rules';
if (process.env.GCLOUD_PROJECT !== projectId || process.env.FIREBASE_PROJECT_ID !== projectId
    || !process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error('GUARDIAN_ACCESS_BUDGET_DEMO_ONLY');
}
const [host, port] = process.env.FIRESTORE_EMULATOR_HOST.split(':');
if (!['127.0.0.1', 'localhost', '::1'].includes(host) || !Number.isInteger(Number(port))) {
  throw new Error('GUARDIAN_ACCESS_BUDGET_LOCAL_EMULATOR_REQUIRED');
}
const checks = (n) => Array.from({ length: n }, (_, i) =>
  'exists(/databases/$(database)/documents/budget_fixture/d' + (i + 1) + ')').join(' && ');
const rules = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /budget_probe/{id} {
      allow create: if request.auth != null && request.auth.uid == 'budget-buyer'
        && ((id == 'ten' && (${checks(10)}))
         || (id == 'eleven' && (${checks(11)}))
         || (id == 'nine-plus-lock' && (${checks(9)})
           && !exists(/databases/$(database)/documents/budget_fixture/lock))
         || (id == 'ten-plus-lock' && (${checks(10)})
           && !exists(/databases/$(database)/documents/budget_fixture/lock)));
      allow read, update, delete: if false;
    }
    match /budget_counter/{uid} {
      allow create: if request.auth != null && request.auth.uid == 'budget-buyer'
        && uid == request.auth.uid && request.resource.data.keys().hasOnly(['count'])
        && request.resource.data.count == 1;
      allow read, update, delete: if false;
    }
    match /{document=**} { allow read, write: if false; }
  }
}`;
const env = await initializeTestEnvironment({ projectId, firestore: { host, port: Number(port), rules } });
after(async () => env.cleanup());
beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    const batch = writeBatch(db);
    for (let i = 1; i <= 11; i++) batch.set(doc(db, 'budget_fixture/d' + i), { present: true });
    await batch.commit();
  });
});
function probe(n) {
  const db = env.authenticatedContext('budget-buyer').firestore();
  return setDoc(doc(db, 'budget_probe/' + n), { synthetic: true });
}
function atomicProbe(n) {
  const db = env.authenticatedContext('budget-buyer').firestore();
  const batch = writeBatch(db);
  batch.set(doc(db, 'budget_probe/' + n), { synthetic: true });
  batch.set(doc(db, 'budget_counter/budget-buyer'), { count: 1 });
  return batch.commit();
}
test('ten distinct exists calls are allowed for one operation', async () => {
  await assertSucceeds(probe('ten'));
});
test('eleven distinct exists calls exceed the per-operation ceiling', async () => {
  await assertFails(probe('eleven'));
});
test('ten distinct exists calls plus independent counter write are allowed', async () => {
  await assertSucceeds(atomicProbe('ten'));
});
test('eleven distinct exists calls plus counter write fail atomically', async () => {
  await assertFails(atomicProbe('eleven'));
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    assert.equal((await getDoc(doc(db, 'budget_probe/eleven'))).exists(), false);
    assert.equal((await getDoc(doc(db, 'budget_counter/budget-buyer'))).exists(), false);
  });
});

// Compare a missing negative lock lookup against the positive-read budget.
// All fixtures are synthetic and isolated; no application rules are edited.
async function seedLock() {
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), 'budget_fixture/lock'), { present: true });
  });
}
async function assertAtomicOutcome(id, present) {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    assert.equal((await getDoc(doc(db, 'budget_probe/' + id))).exists(), present);
    assert.equal((await getDoc(doc(db, 'budget_counter/budget-buyer'))).exists(), present);
  });
}
test('nine positive reads plus absent lock fit the access budget', async () => {
  await assertSucceeds(probe('nine-plus-lock'));
});
test('ten positive reads plus absent lock exceed the access budget', async () => {
  await assertFails(probe('ten-plus-lock'));
});
test('existing lock denies even below the access budget', async () => {
  await seedLock();
  await assertFails(probe('nine-plus-lock'));
});
test('nine positive reads plus absent lock allow both atomic writes', async () => {
  await assertSucceeds(atomicProbe('nine-plus-lock'));
  await assertAtomicOutcome('nine-plus-lock', true);
});
test('ten positive reads plus absent lock deny both atomic writes', async () => {
  await assertFails(atomicProbe('ten-plus-lock'));
  await assertAtomicOutcome('ten-plus-lock', false);
});
test('existing lock denies both atomic writes below the access budget', async () => {
  await seedLock();
  await assertFails(atomicProbe('nine-plus-lock'));
  await assertAtomicOutcome('nine-plus-lock', false);
});
