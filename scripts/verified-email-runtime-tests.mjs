import assert from 'node:assert/strict';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
const source = fs.readFileSync(process.argv[2] || 'src/services/verifiedEmailBetaAuth.ts', 'utf8').replace(/\r\n/g, '\n');
// The runtime harness strips TS imports. Inject the real source helper explicitly;
// omitting it would yield a false failure unrelated to Firebase auth behavior.
const phoneIndicatorSource = stripTypeScriptTypes(fs.readFileSync('src/lib/nationalVerificationIndicators.ts', 'utf8'))
  .replace(/^export /gm, '');
const nationalVerificationIndicators = new Function(
  phoneIndicatorSource + '; return nationalVerificationIndicators;'
)();
// Execute the actual TypeScript national profile normalizer in the isolated harness.
const academicSource = stripTypeScriptTypes(fs.readFileSync('src/lib/nationalAcademicMetadata.ts', 'utf8')).replace(/^export /gm, '');
const { nationalAcademicMetadata, validateBetaAcademicCatalog } = new Function(academicSource + '; return { nationalAcademicMetadata, validateBetaAcademicCatalog };')();
const INSTITUTIONS = [
  { id: 'uatx', name: 'Universidad Autónoma de Tlaxcala', active: true },
  { id: 'unam', name: 'Universidad Nacional Autónoma de México', active: true },
];
const CAMPUSES = [
  { id: 'uatx-riberena', institution_id: 'uatx', name: 'Campus Ribereña', active: true },
  { id: 'unam-cu', institution_id: 'unam', name: 'Ciudad Universitaria', active: true },
  { id: 'closed-campus', institution_id: 'uatx', name: 'Campus cerrado', active: false },
];
function harness() {
  let session = null;
  let privateEmail = '';
  const calls = [];
  let commitError, sendError, authHttpError, commitWait, deleteWait, signupWait, sendWait, lookupWait, signInWait, updateWait, profileWait, statusWait, profileMissing=false, lookupVerified=true, lookupEmail='a@example.test', refreshUid='u1', refreshOverride=null, lookupError=null, identityOverride=null;
  let appCheckWait, privateReadWait, privateDispatch;
  let appCheckStarted=false, privateReadStarted=false;
  class Client {
    get currentSession() { return session && {...session}; }
    persistSession(value) { session = value; }
    signOut() { session = null; }
    encodeDocumentForWrite(path, data) { return {path,data}; }
    async commit(writes) { calls.push({kind:'commit',writes}); if(commitWait) await commitWait; if(commitError) throw new Error(commitError); }
    async getDocument(path) {
      if(profileWait) await profileWait;
      if(String(path).startsWith('user_private/')) {
        privateReadStarted=true;
        if(privateReadWait) await privateReadWait;
        return {data:{uid:'u1',telefono:'+522461234567',auth_mode:'phone_password_beta',...(privateEmail?{institutional_email:privateEmail}:{})}};
      }
      return profileMissing ? null : {data:{uid:'u1'}};
    }
    async setDocument(path,data,options) {
      if(String(path).startsWith('user_private/') && privateDispatch) privateDispatch();
      options?.beforeDispatch?.();
      calls.push({kind:'setDocument',path,data,options});
      if(statusWait && String(path).startsWith('auth_status/')) await statusWait;
      if(data?.institutional_email) privateEmail=String(data.institutional_email);
    }
    async getIdToken() { return session.idToken; }
  }
  const normalizeMexicoPhone = (input) => {
    const digits=input.replace(/\D/g,'');
    if(digits.length===10) return '+52'+digits;
    if(input.startsWith('+') && digits.length>=10 && digits.length<=15) return '+'+digits;
    throw new Error('INVALID_PHONE');
  };
  const phoneAliasEmail = async (input) => `phone-${normalizeMexicoPhone(input).slice(1)}@auth.tutop.app`;
  const fetch = async (url, options) => {
    const body = options.body instanceof URLSearchParams ? Object.fromEntries(options.body) : JSON.parse(options.body);
    calls.push({kind:url,body});
    if(url.includes('accounts:signUp') && signupWait) await signupWait;
    if(url.includes('accounts:delete') && deleteWait) await deleteWait;
    if(url.includes('sendOobCode') && sendWait) await sendWait;
    if(url.includes('accounts:lookup') && lookupWait) await lookupWait;
    if(url.includes('accounts:lookup') && lookupError) return {ok:false,status:400,text:async()=>JSON.stringify({error:{message:lookupError}})};
    if(url.includes('accounts:signInWithPassword') && signInWait) await signInWait;
    if(url.includes('accounts:update') && updateWait) await updateWait;
    if(url.includes('sendOobCode') && sendError) throw new Error(sendError);
    if(url.includes('accounts:signInWithPassword') && authHttpError) {
      return {ok:false,status:400,text:async()=>JSON.stringify(authHttpError)};
    }
    let data = url.includes('accounts:lookup') ? {users:[{localId:'u1',email:lookupEmail,emailVerified:lookupVerified}]} :
      url.includes('accounts:update') ? {localId:'u1',email:body.email,idToken:'migrated-token',refreshToken:'migrated-refresh',expiresIn:'3600'} :
      url.includes('securetoken') ? (refreshOverride ?? {user_id:refreshUid,id_token:'renewed',refresh_token:'r2',expires_in:'3600'}) :
      {localId:'u1',idToken:'token',refreshToken:'r1',expiresIn:'3600'};
    if(identityOverride && /accounts:(signUp|signInWithPassword|update)/.test(url)) data=identityOverride;
    return {ok:true,text:async()=>JSON.stringify(data)};
  };
  const firebaseFetch = fetch;
  const readFirebaseResponseText = async (response) => response.text();
  const isFirebaseRequestTimeout = (error) => error?.message === 'FIREBASE_REQUEST_TIMEOUT' || error?.code === 'FIREBASE_REQUEST_TIMEOUT';
  const js=stripTypeScriptTypes(source.replace(/^import .*;\n/gm,'')).replace('export const verifiedEmailBetaAuth','const verifiedEmailBetaAuth');
  const auth=new Function('FirebaseRestClient','getFirebaseConfig','getNativeAppCheckToken','normalizeMexicoPhone','phoneAliasEmail','fetch','firebaseFetch','readFirebaseResponseText','isFirebaseRequestTimeout','nationalVerificationIndicators','nationalAcademicMetadata','validateBetaAcademicCatalog','INSTITUTIONS','CAMPUSES',js+'; return verifiedEmailBetaAuth;')(Client,()=>({apiKey:'test',projectId:'test'}),async()=>{appCheckStarted=true;if(appCheckWait)await appCheckWait;return null;},normalizeMexicoPhone,phoneAliasEmail,fetch,firebaseFetch,readFirebaseResponseText,isFirebaseRequestTimeout,nationalVerificationIndicators,nationalAcademicMetadata,validateBetaAcademicCatalog,INSTITUTIONS,CAMPUSES);
  return {auth,calls,get session(){return session;},set session(v){session=v;},set commitError(v){commitError=v;},set sendError(v){sendError=v;},set authHttpError(v){authHttpError=v;},set commitWait(v){commitWait=v;},set deleteWait(v){deleteWait=v;},set signupWait(v){signupWait=v;},set sendWait(v){sendWait=v;},set lookupWait(v){lookupWait=v;},set lookupVerified(v){lookupVerified=v;},set lookupEmail(v){lookupEmail=v;},set refreshUid(v){refreshUid=v;},set refreshOverride(v){refreshOverride=v;},set identityOverride(v){identityOverride=v;},set appCheckWait(v){appCheckWait=v;},get appCheckStarted(){return appCheckStarted;},set privateReadWait(v){privateReadWait=v;},get privateReadStarted(){return privateReadStarted;},set privateDispatch(v){privateDispatch=v;},set lookupError(v){lookupError=v;},set signInWait(v){signInWait=v;},set updateWait(v){updateWait=v;},set profileWait(v){profileWait=v;},set profileMissing(v){profileMissing=v;},set statusWait(v){statusWait=v;}};
}
const profile={nombre:'Tester',facultad:'Campus',institution_id:'uatx',institution_name:'Universidad Autónoma de Tlaxcala',campus_id:'uatx-riberena',campus_name:'Campus Ribereña'};
const replacementSession={uid:'u2',idToken:'newer-B-token',refreshToken:'newer-B-refresh',expiresAt:Date.now()+600000,phone:''};
async function waitForCall(h, fragment) {
  for(let i=0;i<30;i++) {
    if(h.calls.some(c=>String(c.kind).includes(fragment))) return;
    await new Promise(r=>setImmediate(r));
  }
  assert.fail('synthetic request was not reached: '+fragment);
}
const tests = [
 ['optional Mexican phone is normalized before profile commit',async()=>{
   const h=harness(); await h.auth.register('a@example.test','password123',{...profile,phone:'246 123 4567'});
   assert.equal(h.calls.find(c=>c.kind==='commit').writes.find(w=>w.update.path==='user_private/u1').update.data.telefono,'+522461234567');
 }],
 ['incomplete academic pair cannot create an orphan Firebase Auth identity',async()=>{
   const h=harness();
   await assert.rejects(h.auth.register('a@example.test','password123',{...profile,campus_name:''}),/ACADEMIC_NAME_INVALID/);
   assert.equal(h.calls.length,0);
 }],
 ['invalid, mismatched, or inactive campus does not create a Firebase Auth UID',async()=>{
   for(const values of [
     {campus_id:'missing-campus'},
     {campus_id:'unam-cu',campus_name:'Ciudad Universitaria'},
     {campus_id:'closed-campus',campus_name:'Campus cerrado'},
     {institution_name:'Universidad inventada'},
     {campus_name:'Campus inventado'},
   ]) {
     const h=harness();
     await assert.rejects(h.auth.register('a@example.test','password123',{...profile,...values}),/ACADEMIC_CATALOG_/);
     assert.equal(h.calls.length,0);
   }
 }],
 ['invalid optional phone rejected before account creation',async()=>{
   const h=harness(); await assert.rejects(h.auth.register('a@example.test','password123',{...profile,phone:'123'}));
   assert.equal(h.calls.length,0);
 }],
 ['mail transport failure preserves committed account and pending session',async()=>{
   const h=harness(); h.sendError='NETWORK_FAILED'; const result=await h.auth.register('a@example.test','password123',profile);
   assert.equal(result.emailVerified,false); assert.equal(result.verificationEmailSent,false); assert.equal(h.session.uid,'u1');
   assert.equal(h.calls.some(c=>c.kind.includes('accounts:delete')),false);
   h.sendError=null; await h.auth.resendVerificationEmail();
 }],
 ['Auth HTTP failures preserve safe codes but never expose remote PII or tokens',async()=>{
   for (const [payload,expected] of [
     [{error:{message:'INVALID_PASSWORD: private-token=secret@example.test',status:'INVALID_ARGUMENT'}},'INVALID_PASSWORD'],
     [{error:{message:'Private server error secret@example.test bearer=abc.def'}},'FIREBASE_AUTH_HTTP_400'],
     [{error:{status:'EMAIL_NOT_FOUND'}},'EMAIL_NOT_FOUND'],
     [{error:{message:'INVALID_PASSWORD_EXTRA private data'}},'FIREBASE_AUTH_HTTP_400'],
   ]) {
     const h=harness();
     h.authHttpError=payload;
     await assert.rejects(h.auth.login('a@example.test','password123'),
       error=>error instanceof Error && error.message===expected
         && !/private-token|secret@example|bearer=|abc\.def/.test(error.message));
     assert.equal(h.session,null,'failed login cannot create a session');
   }
 }],
 ['password reset hides nonexistent accounts and does not create an identity',async()=>{
   const h=harness();
   assert.equal(await h.auth.requestPasswordReset('TEST@Example.test'),true);
   const requests=h.calls.filter(c=>String(c.kind).includes('accounts:sendOobCode'));
   assert.equal(requests.length,1);
   assert.deepEqual(requests[0].body,{requestType:'PASSWORD_RESET',email:'test@example.test'});
   assert.equal(h.calls.some(c=>String(c.kind).includes('accounts:signUp')),false);
   assert.equal(h.session,null);
   h.sendError='EMAIL_NOT_FOUND';
   assert.equal(await h.auth.requestPasswordReset('unknown@example.test'),true,
     'nonexistent emails must receive the same success-shaped response');
 }],
 ['password reset rejects invalid addresses and propagates transport errors',async()=>{
   const h=harness();
   await assert.rejects(h.auth.requestPasswordReset('invalid-email'),/EMAIL_INVALID/);
   assert.equal(h.calls.length,0,'no Firebase request may be sent for an invalid email');
   h.sendError='NETWORK_FAILED';
   await assert.rejects(h.auth.requestPasswordReset('a@example.test'),/NETWORK_FAILED/);
   assert.equal(h.session,null);
 }],
 ['verification resend failure preserves pending session without claiming delivery',async()=>{
   const h=harness(); await h.auth.register('a@example.test','password123',profile);
   h.sendError='NETWORK_FAILED';
   await assert.rejects(h.auth.resendVerificationEmail(),/NETWORK_FAILED/);
   assert.equal(h.session.uid,'u1','a failed verification mail must not delete the account');
   const audit=h.calls.findLast(c=>c.kind==='setDocument' && c.path==='auth_status/u1');
   assert.equal(audit?.data.last_client_code,'VERIFICATION_EMAIL_SEND_FAILED');
   h.sendError=null;
   assert.equal(await h.auth.resendVerificationEmail(),true);
   const retried=h.calls.findLast(c=>c.kind==='setDocument' && c.path==='auth_status/u1');
   assert.equal(retried?.data.last_client_code,'VERIFICATION_EMAIL_SENT');
 }],
 ['definite denied profile commit still rolls back Auth',async()=>{
   const h=harness(); h.commitError='PERMISSION_DENIED'; await assert.rejects(h.auth.register('a@example.test','password123',profile),/PERMISSION_DENIED/);
   assert.equal(h.session,null); assert.equal(h.calls.filter(c=>c.kind.includes('accounts:delete')).length,1);
   assert.equal(h.calls.filter(c=>String(c.kind).includes('accounts:sendOobCode')).length,0,
     'a rejected profile commit must not claim verification email was sent');
 }],
 ['staging Firebase client credentials may never reuse historical V1 Auth identity',async()=>{
   const env={VITE_TUTOP_SCHEMA_V2:'true',VITE_TUTOP_ENVIRONMENT:'staging'};
   const typed=fs.readFileSync('src/services/runtimeConfig.ts','utf8').replace(/import\.meta\.env/g,'__env');
   const js=stripTypeScriptTypes(typed).replace(/^export /gm,'');
   const {assertRuntimeEnvironment,builtIn}=new Function('__env',js+'; return {assertRuntimeEnvironment,builtIn:BUILT_IN_CONFIG};')(env);
   const stage={apiKey:'synthetic-stage-key',projectId:'tutop-beta-vicmdlb-1356585881',appId:'1:987654321:web:abcdef'};
   assert.deepEqual(assertRuntimeEnvironment(stage),stage);
   for(const invalid of [{...stage,apiKey:builtIn.apiKey},{...stage,appId:builtIn.appId},{...stage,appId:undefined}]) {
     assert.throws(()=>assertRuntimeEnvironment(invalid),/V2_STAGING_CLIENT_IDENTITY_MISMATCH/);
   }
   const gate=fs.readFileSync('src/components/BackendGate.tsx','utf8');
   assert.match(gate,/V2_STAGING_CLIENT_IDENTITY_MISMATCH/);
 }],
 ['a generic Firebase 403 must not tell the user to verify a mail never requested',async()=>{
   const gate=fs.readFileSync('src/components/BackendGate.tsx','utf8');
   const match=gate.split('\n').find(line=>line.includes('if (/PERMISSION_DENIED|403/i.test(raw))')) || '';
   assert.match(match,/Firebase rechazó esta operación/);
   assert.doesNotMatch(match,/Verifica tu correo e inténtalo otra vez/i);
 }],
 ['ambiguous profile commit timeout preserves Auth session and avoids destructive rollback',async()=>{
   const h=harness(); h.commitError='FIREBASE_REQUEST_TIMEOUT'; await assert.rejects(h.auth.register('a@example.test','password123',profile),/FIREBASE_REQUEST_TIMEOUT/);
   assert.equal(h.session.uid,'u1'); assert.equal(h.calls.filter(c=>c.kind.includes('accounts:delete')).length,0);
 }],
 ['signup response after sign-out cannot restore or commit an old account',async()=>{
   const h=harness(); let release;
   h.signupWait=new Promise(r=>release=r);
   const pending=h.auth.register('a@example.test','password123',profile);
   await waitForCall(h,'accounts:signUp');
   h.auth.signOut(); release();
   await assert.rejects(pending,/AUTH_SESSION_CHANGED/);
   assert.equal(h.session,null);
   assert.equal(h.calls.some(c=>c.kind==='commit'),false,'stale signup must not start marketplace writes');
 }],
 ['signup response after independent Firebase client logs B cannot replace that session',async()=>{
   const h=harness(); let release;
   h.signupWait=new Promise(r=>release=r);
   const pending=h.auth.register('a@example.test','password123',profile);
   await waitForCall(h,'accounts:signUp');
   h.session={...replacementSession}; // Another FirebaseRestClient persisted B without changing authGeneration.
   release();
   await assert.rejects(pending,/AUTH_SESSION_CHANGED/);
   assert.equal(h.session.uid,'u2');
   assert.equal(h.session.idToken,'newer-B-token');
   assert.equal(h.calls.some(c=>c.kind==='commit'),false,'stale signup must not write a profile after B logs in');
   assert.equal(h.calls.some(c=>String(c.kind).includes('accounts:delete')),false);
 }],
 ['signup response after independent same-UID re-login cannot replace newer tokens',async()=>{
   const h=harness(); let release;
   h.session={uid:'u1',idToken:'earlier-A-token',refreshToken:'earlier-A-refresh',expiresAt:Date.now()+600000,phone:''};
   h.signupWait=new Promise(r=>release=r);
   const pending=h.auth.register('a@example.test','password123',profile);
   await waitForCall(h,'accounts:signUp');
   h.session={uid:'u1',idToken:'newer-A-token',refreshToken:'newer-A-refresh',expiresAt:Date.now()+600000,phone:''};
   release();
   await assert.rejects(pending,/AUTH_SESSION_CHANGED/);
   assert.equal(h.session.idToken,'newer-A-token');
   assert.equal(h.session.refreshToken,'newer-A-refresh');
   assert.equal(h.calls.some(c=>c.kind==='commit'),false,'stale signup must not write a profile after A re-logs in');
   assert.equal(h.calls.some(c=>String(c.kind).includes('accounts:delete')),false);
 }],
 ['failed profile commit cannot clear a newer signed-in account',async()=>{
   const h=harness(); let release;
   h.commitWait=new Promise(r=>release=r); h.commitError='PERMISSION_DENIED';
   const pending=h.auth.register('a@example.test','password123',profile);
   await waitForCall(h,'commit');
   h.session={...replacementSession}; release();
   await assert.rejects(pending,/AUTH_SESSION_CHANGED/);
   assert.equal(h.session.uid,'u2');
   assert.equal(h.calls.filter(c=>String(c.kind).includes('accounts:delete')).length,0,
     'stale signup must not delete an identity after an account switch');
 }],
 ['rollback response cannot clear a newer login',async()=>{
   const h=harness(); let release;
   h.commitError='PERMISSION_DENIED';
   h.deleteWait=new Promise(r=>release=r);
   const pending=h.auth.register('a@example.test','password123',profile);
   await waitForCall(h,'accounts:delete');
   h.session={...replacementSession}; release();
   await assert.rejects(pending,/AUTH_SESSION_CHANGED/);
   assert.equal(h.session.uid,'u2','late Auth rollback must preserve newer login');
 }],
 ['verification email response cannot complete a stale signup',async()=>{
   const h=harness(); let release;
   h.sendWait=new Promise(r=>release=r);
   const pending=h.auth.register('a@example.test','password123',profile);
   await waitForCall(h,'accounts:sendOobCode');
   h.session={...replacementSession}; release();
   await assert.rejects(pending,/AUTH_SESSION_CHANGED/);
   assert.equal(h.session.uid,'u2');
   assert.equal(h.calls.filter(c=>String(c.kind).includes('accounts:delete')).length,0);
 }],
 ['lookup response after sign-out cannot restore session',async()=>{
   const h=harness(); await h.auth.register('a@example.test','password123',profile);
   h.lookupVerified=false; let release; h.lookupWait=new Promise(r=>release=r); const pending=h.auth.refreshVerificationStatus();
   await new Promise(r=>setImmediate(r)); h.auth.signOut(); release();
   await assert.rejects(pending,/AUTH_SESSION_CHANGED|AUTH_REQUIRED/); assert.equal(h.session,null);
 }],
 ['old lookup cannot overwrite a new login with identical tokens',async()=>{
   const h=harness(); await h.auth.register('a@example.test','password123',profile);
   h.lookupVerified=false; let release; h.lookupWait=new Promise(r=>release=r);
   const pending=h.auth.refreshVerificationStatus();
   await new Promise(r=>setImmediate(r)); h.auth.signOut(); h.lookupWait=null;
   await h.auth.login('a@example.test','password123'); release();
   await assert.rejects(pending,/AUTH_SESSION_CHANGED/); assert.equal(h.session.uid,'u1');
 }],
 ['sign-in response after sign-out cannot restore session',async()=>{
   const h=harness(); let release; h.signInWait=new Promise(r=>release=r);
   const pending=h.auth.login('a@example.test','password123'); await new Promise(r=>setImmediate(r));
   h.auth.signOut(); release(); await assert.rejects(pending,/AUTH_SESSION_CHANGED/); assert.equal(h.session,null);
 }],
 ['delayed login response cannot overwrite independent B or newer same-UID A session',async()=>{
   for (const [starting, successor] of [
     [null, replacementSession],
     [{uid:'u1',idToken:'old-A-id',refreshToken:'old-A-refresh',expiresAt:Date.now()+600000,phone:''},
       {uid:'u1',idToken:'new-A-id',refreshToken:'new-A-refresh',expiresAt:Date.now()+600000,phone:''}],
   ]) {
     const h=harness(); h.session=starting;
     let release; h.signInWait=new Promise(resolve=>{release=resolve;});
     const pending=h.auth.login('a@example.test','password123');
     await waitForCall(h,'accounts:signInWithPassword');
     h.session={...successor}; // Independent FirebaseRestClient did not bump authGeneration.
     release();
     await assert.rejects(pending,/AUTH_SESSION_CHANGED/);
     assert.deepEqual(h.session,successor,'stale login must not replace independent session');
     assert.equal(h.calls.some(call=>call.kind==='setDocument'),false,
       'obsolete sign-in must not write account status');
   }
 }],
 ['missing-profile cleanup cannot sign out a newer independent B session',async()=>{
   const h=harness(); h.profileMissing=true;
   let releaseStatus; h.statusWait=new Promise(resolve=>{releaseStatus=resolve;});
   const pending=h.auth.login('a@example.test','password123');
   await waitForCall(h,'setDocument');
   h.session={...replacementSession};
   releaseStatus();
   await assert.rejects(pending,/AUTH_SESSION_CHANGED/);
   assert.equal(h.session.uid,'u2');
   assert.equal(h.session.refreshToken,'newer-B-refresh');
 }],
 ['profile response after sign-out cannot restore session',async()=>{
   const h=harness(); let release; h.profileWait=new Promise(r=>release=r);
   const pending=h.auth.login('a@example.test','password123'); await new Promise(r=>setImmediate(r));
   h.auth.signOut(); release(); await assert.rejects(pending,/AUTH_SESSION_CHANGED/); assert.equal(h.session,null);
 }],
 ['signed-out legacy phone recovery keeps the same uid and changes only the Firebase email identity',async()=>{
   const h=harness();
   const result=await h.auth.recoverLegacyPhoneAccount('246 123 4567','password123','legacy@example.test');
   const signIn=h.calls.find(c=>String(c.kind).includes('accounts:signInWithPassword'));
   const update=h.calls.find(c=>String(c.kind).includes('accounts:update'));
   assert.equal(signIn.body.email,'phone-522461234567@auth.tutop.app');
   assert.equal(update.body.email,'legacy@example.test');
   assert.equal(update.body.idToken,'token');
   assert.equal(result.uid,'u1');
   assert.equal(h.session.uid,'u1');
   assert.equal(h.session.email,'legacy@example.test');
   assert.equal(h.session.phone,'+522461234567');
   assert.equal(h.calls.some(c=>String(c.kind).includes('accounts:signUp')),false);
   assert.equal(h.calls.some(c=>String(c.kind).includes('accounts:delete')),false);
 }],
 ['current legacy migration succeeds only when its canonical session stays unchanged',async()=>{
   const h=harness();
   h.session={uid:'u1',idToken:'legacy-token',refreshToken:'legacy-r1',expiresAt:Date.now()+300000,phone:'+522461234567'};
   const result=await h.auth.migrateCurrentLegacySession('legacy@example.test');
   assert.equal(result.uid,'u1');
   assert.equal(h.session.email,'legacy@example.test');
   assert.equal(h.session.refreshToken,'migrated-refresh');
 }],
 ['delayed current legacy migration cannot overwrite B or a same-UID re-login',async()=>{
   for(const replacement of [
     {uid:'u2',idToken:'token-B',refreshToken:'refresh-B'},
     {uid:'u1',idToken:'new-A-token',refreshToken:'new-A-refresh'},
   ]) {
     const h=harness();
     h.session={uid:'u1',idToken:'legacy-token',refreshToken:'legacy-r1',expiresAt:Date.now()+300000,phone:'+522461234567'};
     let release; h.updateWait=new Promise(r=>release=r);
     const pending=h.auth.migrateCurrentLegacySession('legacy@example.test');
     await new Promise(r=>setImmediate(r));
     assert(h.calls.some(c=>String(c.kind).includes('accounts:update')), 'update request must be pending');
     h.session={...replacement,expiresAt:Date.now()+300000,phone:''};
     release();
     await assert.rejects(pending,/AUTH_SESSION_CHANGED/);
     assert.equal(h.session.idToken,replacement.idToken,'new canonical session must survive stale migration response');
     assert.equal(h.calls.filter(c=>String(c.kind).includes('accounts:sendOobCode')).length,0,'stale migration cannot request verification email');
   }
 }],
 ['signed-out legacy recovery cannot resurrect A after another client logs in as B',async()=>{
   const h=harness();
   let release; h.updateWait=new Promise(r=>release=r);
   const pending=h.auth.recoverLegacyPhoneAccount('2461234567','password123','legacy@example.test');
   await new Promise(r=>setImmediate(r));
   assert(h.calls.some(c=>String(c.kind).includes('accounts:update')),'recovery update must be pending');
   h.session={uid:'u2',idToken:'token-B',refreshToken:'refresh-B',expiresAt:Date.now()+300000,phone:''};
   release();
   await assert.rejects(pending,/AUTH_SESSION_CHANGED/);
   assert.equal(h.session.uid,'u2');
   assert.equal(h.calls.filter(c=>String(c.kind).includes('accounts:sendOobCode')).length,0);
 }],
 ['verified legacy recovery synchronizes private email without creating a new marketplace account',async()=>{
   const h=harness(); h.lookupEmail='legacy@example.test';
   await h.auth.recoverLegacyPhoneAccount('2461234567','password123','legacy@example.test');
   assert.equal((await h.auth.refreshVerificationStatus()).emailVerified,true);
   const privateWrite=h.calls.find(c=>c.kind==='setDocument' && c.path==='user_private/u1');
   assert.equal(privateWrite.data.institutional_email,'legacy@example.test');
   assert.equal(privateWrite.options.merge,true);
   assert.equal(h.calls.filter(c=>c.kind==='commit').length,0);
 }],
 ['refresh with a different or missing UID must never persist foreign tokens',async()=>{
   for (const untrustedUid of ['u2', '']) {
     const h=harness(); await h.auth.register('a@example.test','password123',profile);
     const original={...h.session};
     h.refreshUid=untrustedUid;
     await assert.rejects(h.auth.refreshVerificationStatus(),/AUTH_UID_MISMATCH/);
     assert.deepEqual(h.session,original,
       'invalid Secure Token response must not replace the canonical A session');
   }
 }],
 ['malformed forced refresh preserves canonical credentials',async()=>{
   const good={user_id:'u1',id_token:'renewed',refresh_token:'r2',expires_in:'3600'};
   for(const change of [{id_token:undefined},{id_token:''},{id_token:' '},{id_token:'x'.repeat(16385)},{expires_in:undefined},{expires_in:'0'},{expires_in:'NaN'},{expires_in:'1e100'},{refresh_token:null},{refresh_token:''},{refresh_token:42}]){
     const h=harness(); await h.auth.register('a@example.test','password123',profile);
     const original={...h.session}; h.refreshOverride={...good,...change};
     await assert.rejects(h.auth.refreshVerificationStatus(),/AUTH_REFRESH_RESPONSE_INVALID/);
     assert.deepEqual(h.session,original);
     assert.equal(h.calls.some(c=>c.kind==='setDocument'),false);
   }
 }],
 ['late verification link does not refresh newer owner or logged-out session',async()=>{
   for(const successor of [null,replacementSession,{...replacementSession,uid:'u1'}]){
     const h=harness(); await h.auth.register('a@example.test','password123',profile);
     let release; h.updateWait=new Promise(r=>release=r);
     const pending=h.auth.applyVerificationLink('https://example.test/auth?mode=verifyEmail&oobCode=synthetic-code');
     await waitForCall(h,'accounts:update'); h.session=successor&&{...successor}; release();
     await assert.rejects(pending,/AUTH_SESSION_CHANGED/);
     assert.deepEqual(h.session,successor);
     assert.equal(h.calls.some(c=>String(c.kind).includes('accounts:lookup')),false);
   }
 }],
 ['late lookup or expired-token failure cannot force-refresh successor session',async()=>{
   for(const error of [null,'INVALID_ID_TOKEN']){
     const h=harness(); await h.auth.register('a@example.test','password123',profile);
     let release; h.lookupWait=new Promise(r=>release=r); h.lookupError=error;
     const pending=h.auth.refreshVerificationStatus(); await waitForCall(h,'accounts:lookup');
     h.session={...replacementSession}; release();
     await assert.rejects(pending,/AUTH_SESSION_CHANGED/);
     assert.deepEqual(h.session,replacementSession);
     assert.equal(h.calls.some(c=>String(c.kind).includes('securetoken')),false);
   }
 }],
 ['late verification resend cannot report success or failure for successor session',async()=>{
   for(const successor of [null,replacementSession,{...replacementSession,uid:'u1'}]){
     for(const sendError of [null,'NETWORK_FAILED']){
       const h=harness();
       h.session={uid:'u1',idToken:'old-id',refreshToken:'old-refresh',expiresAt:Date.now()+600000,email:'a@example.test',phone:''};
       let release; h.sendWait=new Promise(r=>release=r); h.sendError=sendError;
       const pending=h.auth.resendVerificationEmail();
       await waitForCall(h,'sendOobCode'); h.session=successor&&{...successor}; release();
       await assert.rejects(pending,/AUTH_SESSION_CHANGED/);
       assert.deepEqual(h.session,successor);
       assert.equal(h.calls.some(c=>c.kind==='setDocument'),false);
     }
   }
 }],
 ['resend diagnostic completing after owner switch cannot return stale success',async()=>{
   const h=harness();
   h.session={uid:'u1',idToken:'old-id',refreshToken:'old-refresh',expiresAt:Date.now()+600000,email:'a@example.test',phone:''};
   let release; h.statusWait=new Promise(r=>release=r);
   const pending=h.auth.resendVerificationEmail();
   await waitForCall(h,'setDocument'); h.session={...replacementSession}; release();
   await assert.rejects(pending,/AUTH_SESSION_CHANGED/);
   assert.deepEqual(h.session,replacementSession);
 }],
 ['legacy migration email completion cannot report an obsolete session',async()=>{
   for(const successor of [null,replacementSession,{...replacementSession,uid:'u1'}]){
     for(const sendError of [null,'NETWORK_FAILED']){
       const h=harness();
       h.session={uid:'u1',idToken:'legacy-token',refreshToken:'legacy-r1',expiresAt:Date.now()+600000,phone:'+522461234567'};
       let release; h.sendWait=new Promise(r=>release=r); h.sendError=sendError;
       const pending=h.auth.migrateCurrentLegacySession('legacy@example.test');
       await waitForCall(h,'sendOobCode'); h.session=successor&&{...successor}; release();
       await assert.rejects(pending,/AUTH_SESSION_CHANGED/);
       assert.deepEqual(h.session,successor);
     }
   }
 }],
 ['malformed identity success never replaces session or starts profile or migration',async()=>{
   const valid={localId:'u1',idToken:'token',refreshToken:'r1',expiresIn:'3600'};
   const invalid=[{localId:undefined},{localId:'a/b'},{localId:'..'},{localId:'x'.repeat(129)},{idToken:''},{idToken:'a b'},{refreshToken:null},{refreshToken:'x'.repeat(16385)},{expiresIn:undefined},{expiresIn:'0'},{expiresIn:'1e100'}];
   for(const mode of ['register','login','legacy']){
     for(const patch of invalid){
       const h=harness(); h.session={...replacementSession}; h.identityOverride={...valid,...patch};
       const pending=mode==='register'?h.auth.register('a@example.test','password123',profile):mode==='login'?h.auth.login('a@example.test','password123'):h.auth.recoverLegacyPhoneAccount('2461234567','password123','legacy@example.test');
       await assert.rejects(pending,/AUTH_SESSION_RESPONSE_INVALID/);
       assert.deepEqual(h.session,replacementSession);
       assert.equal(h.calls.some(c=>c.kind==='commit'||c.kind==='setDocument'||/accounts:(delete|update|sendOobCode|lookup)/.test(c.kind)),false);
     }
   }
 }],
 ['stale legacy sign-in cannot dispatch email mutation',async()=>{
   for(const successor of [replacementSession,{...replacementSession,uid:'u1'}]){
     const h=harness(); let release;
     h.signInWait=new Promise(r=>release=r);
     const pending=h.auth.recoverLegacyPhoneAccount('2461234567','password123','legacy@example.test');
     await waitForCall(h,'accounts:signInWithPassword'); h.session={...successor}; release();
     await assert.rejects(pending,/AUTH_SESSION_CHANGED/);
     assert.deepEqual(h.session,successor);
     assert.equal(h.calls.some(c=>/accounts:(update|sendOobCode)/.test(c.kind)),false);
   }
 }],
 ['stale migration or verification link cannot dispatch after AppCheck wait',async()=>{
   for(const mode of ['migration','link']){
     const h=harness();
     h.session={uid:'u1',idToken:'old-token',refreshToken:'old-refresh',expiresAt:Date.now()+600000,phone:'+522461234567'};
     let release; h.appCheckWait=new Promise(r=>release=r);
     const pending=mode==='migration'?h.auth.migrateCurrentLegacySession('legacy@example.test'):h.auth.applyVerificationLink('https://example.test/auth?mode=verifyEmail&oobCode=synthetic-code');
     for(let i=0;i<30&&!h.appCheckStarted;i++) await new Promise(r=>setImmediate(r));
     assert.equal(h.appCheckStarted,true);
     h.session={...replacementSession}; release();
     await assert.rejects(pending,/AUTH_SESSION_CHANGED/);
     assert.deepEqual(h.session,replacementSession);
     assert.equal(h.calls.some(c=>/accounts:update/.test(c.kind)),false);
   }
 }],
 ['private email sync cannot write after owner changes at read or dispatch boundary',async()=>{
   for(const boundary of ['read','dispatch']){
     const h=harness();
     h.session={uid:'u1',idToken:'old-token',refreshToken:'old-refresh',expiresAt:Date.now()+600000,email:'a@example.test',phone:''};
     let release;
     if(boundary==='read') h.privateReadWait=new Promise(r=>release=r);
     else h.privateDispatch=()=>{h.session={...replacementSession};};
     const pending=h.auth.refreshVerificationStatus();
     if(boundary==='read'){
       for(let i=0;i<30&&!h.privateReadStarted;i++) await new Promise(r=>setImmediate(r));
       assert.equal(h.privateReadStarted,true); h.session={...replacementSession}; release();
     }
     await assert.rejects(pending,/AUTH_SESSION_CHANGED/);
     assert.deepEqual(h.session,replacementSession);
     assert.equal(h.calls.some(c=>c.kind==='setDocument'),false);
   }
 }],
 ['successful verification refreshes signed token',async()=>{
   const h=harness(); await h.auth.register('a@example.test','password123',profile);
   assert.equal((await h.auth.refreshVerificationStatus()).emailVerified,true);
   assert.equal(h.session.idToken,'renewed');
 }],
];
let failed=0; for(const [name,run] of tests) {try{await run(); console.log('PASS '+name);}catch(e){failed++;console.error('FAIL '+name+': '+e.message);}}
console.log(tests.length-failed+'/'+tests.length+' passed'); process.exitCode=failed?1:0;
