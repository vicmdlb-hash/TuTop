import assert from 'node:assert/strict';
import fs from 'node:fs';
import { classifyReservationLockResidue, collectReservationAuditLocks, requestReservationAudit } from './reservation-lock-residue-audit.mjs';

const lock = { id: 'listing-1', transaction_id: 'tx-1', listing_id: 'listing-1' };
const activeTx = { id: 'tx-1', listing_id: 'listing-1', status: 'reserved' };
const activeListing = { id: 'listing-1', status: 'active', availability_status: 'reserved' };
assert.equal(classifyReservationLockResidue({...lock,id:'listing-2'}, activeTx, activeListing).reason, 'lock_listing_identity_mismatch');
assert.equal(classifyReservationLockResidue(lock, activeTx, {...activeListing,id:'listing-2'}).reason, 'lock_listing_identity_mismatch');
for (const availability_status of ['available',undefined,null,'sold_out']) {
  assert.equal(classifyReservationLockResidue(lock, activeTx, {...activeListing,availability_status}).reason, 'active_transaction_availability_inconsistent');
}
for (const status of ['reserved','meetup_scheduled','disputed']) {
  assert.equal(classifyReservationLockResidue(lock, {...activeTx,status}, activeListing).severity,'expected');
}
assert.equal(classifyReservationLockResidue({...lock,transaction_id:'bad/path'},activeTx,activeListing).reason,'malformed_lock');
assert.deepEqual(classifyReservationLockResidue(lock, activeTx, activeListing), { severity: 'expected', reason: 'active_transaction_lock' });

assert.equal(classifyReservationLockResidue(lock, null, activeListing).reason, 'orphan_lock_missing_transaction');
assert.equal(classifyReservationLockResidue(lock, { ...activeTx, id: 'tx-2' }, activeListing).reason, 'lock_transaction_mismatch');
assert.equal(classifyReservationLockResidue(lock, activeTx, null).reason, 'lock_listing_missing');
assert.match(classifyReservationLockResidue(lock, activeTx, { id: 'listing-1', status: 'sold_out' }).reason, /active_transaction_listing/);

const completed = {
  id: 'tx-1', listing_id: 'listing-1', status: 'completed',
  buyer_confirmed_at: '2026-09-07T00:00:00.000Z', seller_confirmed_at: '2026-09-07T00:01:00.000Z',
};
assert.equal(classifyReservationLockResidue(lock, completed, { id: 'listing-1', status: 'sold_out' }).reason, 'terminal_completed_lock_residue');
for (const status of ['cancelled', 'expired', 'no_show']) {
  assert.equal(classifyReservationLockResidue(lock, { ...activeTx, status }, activeListing).reason, `terminal_${status}_lock_residue`);
}
assert.match(classifyReservationLockResidue(lock, { ...activeTx, status: 'mystery' }, activeListing).reason, /unknown_transaction_status/);

const source = fs.readFileSync('scripts/reservation-lock-residue-audit.mjs', 'utf8');
assert.doesNotMatch(source, /deleteWrite|:commit/);
assert.match(source, /transactions_v2\/\$\{lock\.transaction_id\}/);
assert.match(source, /listings_v2\/\$\{lock\.listing_id\}/);
assert.match(source, /No se borran automáticamente/);

console.log('PASS active reservation locks are recognized as expected');
console.log('PASS orphan/mismatched/missing and terminal residues fail closed');
console.log('PASS post-maintenance auditor performs direct document verification');
console.log('PASS residue auditor is read-only and never deletes ambiguous locks');
console.log('Reservation lock residue audit tests: PASS');

const projectId = 'tutop-beta-vicmdlb-1356585881';
const prefix = 'projects/' + projectId + '/databases/(default)/documents/listing_reservation_locks/';
const row = i => ({document:{name:prefix+String(i).padStart(5,'0'),fields:{}}});
const empty = [{readTime:'2026-11-28T00:00:00Z'}];
const docs = Array.from({length:2505},(_,i)=>row(i));
let calls = 0;
const inventory = await collectReservationAuditLocks(async q => {
  calls++;
  assert.equal(q.orderBy[0].field.fieldPath,'__name__');
  assert.equal(q.orderBy[0].direction,'ASCENDING');
  const after = q.startAt?.values[0].referenceValue;
  if (after) assert.equal(q.startAt.before,false);
  const start = after ? docs.findIndex(x=>x.document.name===after)+1 : 0;
  return docs.slice(start,start+q.limit);
}, {projectId,pageSize:500});
assert.equal(inventory.length,2505);
assert.equal(new Set(inventory.map(x=>x.name)).size,2505);
assert.equal(calls,6);
let fullCalls=0;
assert.equal((await collectReservationAuditLocks(async()=>fullCalls++ ? empty : [row(0),row(1)],{projectId,pageSize:2})).length,2);
assert.equal(fullCalls,2);
assert.equal((await collectReservationAuditLocks(async()=>empty,{projectId})).length,0);
for (const [rows,error] of [
  [[],/EMPTY_ENVELOPE/],
  [[{error:{code:13}}],/ROW_INVALID/],
  [[{...row(0),skippedResults:1}],/SKIPPED/],
  [[{document:{name:prefix.replace('listing_reservation_locks','users')+'fake',fields:{}}}],/PATH_INVALID/],
  [[{document:{name:prefix+'fake',fields:[]}}],/FIELDS_INVALID/],
  [[row(0),row(0)],/DUPLICATE/],
  [[row(1),row(0)],/OUT_OF_ORDER/],
  [[row(0),row(1),row(2)],/OVERFULL/],
]) await assert.rejects(()=>collectReservationAuditLocks(async()=>rows,{projectId,pageSize:2}),error);
await assert.rejects(()=>collectReservationAuditLocks(async()=>[row(0),row(1)],{projectId,pageSize:2}),/NOT_ADVANCING/);
await assert.rejects(()=>collectReservationAuditLocks(async()=>[row(0),row(1)],{projectId,pageSize:2,maxPages:1}),/PAGE_LIMIT/);
let wrongProjectCalled=false;
await assert.rejects(()=>collectReservationAuditLocks(async()=>{wrongProjectCalled=true;return empty;},{projectId:'other'}),/SCOPE_INVALID/);
assert.equal(wrongProjectCalled,false);
for (const pageSize of [0,501,1.5,NaN]) await assert.rejects(()=>collectReservationAuditLocks(async()=>empty,{projectId,pageSize}),/BUDGET_INVALID/);
await assert.rejects(()=>collectReservationAuditLocks(async()=>empty,{projectId,maxPages:11}),/BUDGET_INVALID/);
assert.match(source,/assertAdminDocumentResponse\(result\.data,/);
console.log('PASS reservation audit traverses bounded ordered pages and rejects incomplete/malformed inventories');

const fakePrivate = 'SYNTHETIC_PRIVATE_MARKER_NOT_REAL';
const fakeUrl = 'https://example.invalid';
let deniedBodyReads = 0;
const denied = status => async () => ({ok:false,status,text:async()=>{deniedBodyReads++;return fakePrivate;}});
const expectSafeFailure = async (fetcher, code, allow = []) => {
  await assert.rejects(() => requestReservationAudit(fetcher, 'synthetic', fakeUrl, {}, allow),
    e => e instanceof Error && e.message === code && !String(e).includes(fakePrivate));
};
await expectSafeFailure(denied(403), 'RESERVATION_AUDIT_HTTP_403');
await expectSafeFailure(denied(500), 'RESERVATION_AUDIT_HTTP_500');
await expectSafeFailure(denied(404), 'RESERVATION_AUDIT_HTTP_404');
assert.deepEqual(await requestReservationAudit(denied(404), 'synthetic', fakeUrl, {}, [404]), {status:404,data:null});
assert.equal(deniedBodyReads, 0);
await expectSafeFailure(async()=>{throw Error(fakePrivate);}, 'RESERVATION_AUDIT_TRANSPORT_FAILED');
await expectSafeFailure(async()=>({ok:true,status:200,text:async()=>{throw Error(fakePrivate);}}), 'RESERVATION_AUDIT_RESPONSE_READ_FAILED');
await expectSafeFailure(async()=>({ok:true,status:200,text:async()=>fakePrivate}), 'RESERVATION_AUDIT_RESPONSE_JSON_INVALID');
await expectSafeFailure(async()=>({ok:true,status:200,text:async()=>''}), 'RESERVATION_AUDIT_RESPONSE_JSON_INVALID');
await expectSafeFailure(async()=>({ok:false,status:fakePrivate,text:async()=>fakePrivate}), 'RESERVATION_AUDIT_HTTP_STATUS_INVALID');
const sample = [{document:{name:'synthetic'}}];
assert.deepEqual(await requestReservationAudit(async(url,options)=>{
  assert.equal(url,fakeUrl);
  assert.equal(options.headers.Authorization,'Bearer synthetic');
  assert.equal(options.redirect,'error');
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(options.signal.aborted,false);
  return {ok:true,status:200,text:async()=>JSON.stringify(sample)};
},'synthetic',fakeUrl),{status:200,data:sample});
assert.doesNotMatch(source, /text\.slice\(0, 600\)/);
assert.match(source, /return requestReservationAudit\(fetch, token, url, options, allowStatuses\)/);
console.log('PASS reservation audit redacts remote HTTP/transport/parse errors without weakening read-only checks');
