import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { assessOwnerLocalInstallMetadata as assess, planOwnerQaVersion as plan } from './owner-local-install-identity-preflight.mjs';

const fingerprint='a'.repeat(64);
const other='b'.repeat(64);
const complete = {
  candidatePackage: 'mx.tutop.app',
  candidateVersionCode: '90216',
  candidateCertSha256: fingerprint,
  installedState: 'present',
  installedPackage: 'mx.tutop.app',
  installedVersionCode: '90215',
  installedCertSha256: fingerprint,
};
function blocked(changes, expected) {
  const r=assess({ ...complete, ...changes });
  assert.equal(r.reason, expected);
  assert.equal(r.comparison_passed, false);
  assert.equal(r.permission_to_install, false);
  assert.equal(r.candidate_apk_verified, false);
  assert.equal(r.device_inventory_verified, false);
  assert.equal(r.physical_r6_passed, false);
  assert.equal(r.release_allowed, false);
  assert.equal(Object.keys(r).some(k => /sha256|password|path|device_id|token/i.test(k)),false);
}
const good=assess(complete);
assert.equal(good.comparison_passed,true);
assert.equal(good.permission_to_install,false);
assert.equal(good.candidate_apk_verified,false);
assert.equal(good.device_inventory_verified,false);
assert.equal(good.release_allowed,false);
assert.match(good.reason,/CLAIM_ONLY/);

// Historical Build121 90215 cannot normally be updated by the 90200 plan.
blocked({candidateVersionCode:'90200'},'DOWNGRADE_BLOCKED');
blocked({candidateVersionCode:90215},'SAME_CODE_REQUIRES_SEPARATE_QA_REVIEW');
blocked({candidateVersionCode:'90214'},'DOWNGRADE_BLOCKED');
blocked({candidateVersionCode:'90216',candidateCertSha256:other},'SIGNER_MISMATCH_OR_ROTATION_UNVERIFIED');
blocked({candidateCertSha256:'unknown'},'CERTIFICATE_METADATA_UNKNOWN_OR_INVALID');
blocked({installedCertSha256:null},'CERTIFICATE_METADATA_UNKNOWN_OR_INVALID');
blocked({installedState:'unknown'},'INSTALLED_STATE_UNKNOWN');
blocked({installedState:'absent'},'NO_INSTALLED_COMPARISON_PHYSICAL_ABSENCE_UNVERIFIED');
blocked({installedState:''},'INSTALLED_STATE_UNKNOWN');
blocked({installedPackage:'another.app'},'INSTALLED_PACKAGE_UNKNOWN_OR_MISMATCH');
blocked({candidatePackage:'another.app'},'CANDIDATE_PACKAGE_UNKNOWN_OR_INVALID');
blocked({candidateVersionCode:'garbage'},'CANDIDATE_VERSION_CODE_UNKNOWN_OR_INVALID');
blocked({installedVersionCode:''},'INSTALLED_VERSION_CODE_UNKNOWN_OR_INVALID');
blocked({installedVersionCode:0},'INSTALLED_VERSION_CODE_UNKNOWN_OR_INVALID');
blocked({candidateVersionCode:0},'CANDIDATE_VERSION_CODE_UNKNOWN_OR_INVALID');
blocked({candidateVersionCode:'90216.1'},'CANDIDATE_VERSION_CODE_UNKNOWN_OR_INVALID');
blocked({candidateVersionCode:Infinity},'CANDIDATE_VERSION_CODE_UNKNOWN_OR_INVALID');
assert.equal(assess({...complete,candidateCertSha256:fingerprint.toUpperCase()}).comparison_passed,true);
assert.equal(assess({...complete,candidateCertSha256:fingerprint.match(/.{2}/g).join(':')}).comparison_passed,true);
assert.equal(assess(null).reason,'INPUT_INVALID');
const device = {installedState:'present',installedPackage:'mx.tutop.app',installedVersionCode:'90215',installedCertSha256:fingerprint};
const planInput = {highestIssuedVersionCode:'90215',candidatePackage:'mx.tutop.app',candidateCertSha256:fingerprint,poco:device,samsung:{...device,installedVersionCode:'90220'}};
assert.equal(plan(planInput).candidateVersionCode,90221);
assert.equal(plan({...planInput,samsung:device}).candidateVersionCode,90216);
for (const [input,reason] of [
  [{...planInput,highestIssuedVersionCode:null},'HISTORICAL_VERSION_INVENTORY_UNKNOWN'],
  [{...planInput,highestIssuedVersionCode:90199},'HISTORICAL_VERSION_INVENTORY_BELOW_KNOWN_BUILD121'],
  [{...planInput,highestIssuedVersionCode:90200},'HISTORICAL_VERSION_INVENTORY_BELOW_KNOWN_BUILD121'],
  [{...planInput,highestIssuedVersionCode:90214},'HISTORICAL_VERSION_INVENTORY_BELOW_KNOWN_BUILD121'],
  [{...planInput,candidateCertSha256:null},'CANDIDATE_SIGNER_UNKNOWN_OR_INVALID'],
  [{...planInput,poco:null},'TWO_INSTALLED_DEVICE_IDENTITIES_REQUIRED'],
  [{...planInput,samsung:{...device,installedVersionCode:null}},'INSTALLED_VERSION_CODE_UNKNOWN_OR_INVALID'],
  [{...planInput,poco:{...device,installedCertSha256:other}},'INSTALLED_SIGNER_UNKNOWN_OR_MISMATCH'],
  [{...planInput,highestIssuedVersionCode:90299},'BETA_VERSION_RANGE_EXHAUSTED_REVIEW_REQUIRED'],
]) {
  const result=plan(input);
  assert.equal(result.reason,reason);
  assert.equal(result.plan_passed,false);
  assert.equal(result.candidateVersionCode,null);
}
for (const input of [planInput,{...planInput,poco:null}]) {
  const result=plan(input);
  assert.equal(result.permission_to_install,false);
  assert.equal(result.device_inventory_verified,false);
  assert.equal(result.candidate_apk_verified,false);
  assert.equal(result.release_allowed,false);
}
console.log('PASS two-device declared QA version planning; signer, unknown inventory and beta range fail closed');
const src=fs.readFileSync('scripts/owner-local-install-identity-preflight.mjs','utf8');
assert.doesNotMatch(src,/from ['"]node:(?:fs|child_process|net|http|https)['"]/);
assert.doesNotMatch(src,/execFile|spawnSync|\badb\s+install\b|firebase:deploy|unlinkSync|rmSync/);
const invocation=spawnSync(process.execPath,['scripts/owner-local-install-identity-preflight.mjs'],{
  encoding:'utf8',env:{PATH:process.env.PATH||''},timeout:15000,
});
assert.equal(invocation.status,0);
assert.equal(invocation.stderr,'');
const fallback=JSON.parse(invocation.stdout);
assert.equal(fallback.comparison_passed,false);
assert.equal(fallback.reason,'CANDIDATE_PACKAGE_UNKNOWN_OR_INVALID');
assert.equal(fallback.permission_to_install,false);
console.log('PASS owner-declared Android identity preflight: downgrade/equal-code/mismatched-cert/unknown blocked; no ADB, APK, secret reads or install');

// Exercise the real configurator in a virtual filesystem: no Android project or APK writes.
const configureSource=fs.readFileSync('scripts/configure-android-beta-version.mjs','utf8');
const configureCases=[["0.9.2-beta.0",null,90200],["0.9.1-beta.0",null,90100],["0.9.2-beta.0","90216",90216],["0.9.2-beta.0","90299",90299],["0.9.1-beta.0","90199",90199],["0.9.2-beta.0","",null],["0.9.2-beta.0"," ",null],["0.9.2-beta.0"," 90216",null],["0.9.2-beta.0","90216 ",null],["0.9.2-beta.0","+90216",null],["0.9.2-beta.0","090216",null],["0.9.2-beta.0","0x16068",null],["0.9.2-beta.0","9.0216e4",null],["0.9.2-beta.0","90216.0",null],["0.9.2-beta.0","90216.5",null],["0.9.2-beta.0","90199",null],["0.9.2-beta.0","90300",null],["0.9.2-beta.0","NaN",null],["0.9.2-beta.0","Infinity",null],["0.9.2-beta.0","90216x",null],["0.9.2-beta.0","９０２１６",null],["0.9.3-beta.0","90216",null],["0.9.1-beta.0","90216",null]];
for(const [version,raw,expected] of configureCases){
  let gradle='android {\n versionCode 1\n versionName "1.0"\n}',writes=0,exitCode=0;
  const env=raw===null?{}:{TUTOP_ANDROID_VERSION_CODE:raw};
  const virtualFs={readFileSync:p=>p==='package.json'?JSON.stringify({version}):gradle,existsSync:()=>true,writeFileSync:(p,v)=>{assert.equal(p,'android/app/build.gradle');gradle=v;writes++}};
  const halted=Symbol('halted');
  try {new Function('fs','process','console',configureSource.replace("import fs from 'node:fs';",""))(virtualFs,{env,exit:n=>{exitCode=n;throw halted}},{log(){},error(){}});}catch(e){if(e!==halted)throw e;}
  if(expected===null){assert.equal(exitCode,2);assert.equal(writes,0);}else{assert.equal(exitCode,0);assert.equal(writes,1);assert(gradle.includes('versionCode '+expected));assert(gradle.includes('versionName "'+version+'"'));}
}
console.log('PASS Android version configurator canonical decimal input: 23 synthetic cases, no real Gradle writes');
