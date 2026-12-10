/** Owner-initiated, local-only, read-only Android package inventory.
 * No install/uninstall/clear/pull, no account access, no user data extraction.
 * Prints no serials, paths, Android ID, package dumps or private certificates.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PACKAGE = 'mx.tutop.app';
const ACK = 'READ_ONLY_PHONE_METADATA';
const SCHEMA = 'tutop.owner-device-inventory.v1';
function output(status, versionCode = null, androidRelease = null) {
  return {
    schema: SCHEMA,
    status,
    package: PACKAGE,
    installed_version_code: versionCode,
    android_release: androidRelease,
    certificate_verified: false,
    current_apk_verified: false,
    install_authorized: false,
    physical_r6_passed: false,
    phone_data_modified: false,
  };
}

// Only the "List of devices attached" header and states matter.
// Ignore device serials and any optional product/transport descriptors.
function parseConnectedDeviceTarget(raw) {
  const fail = status => ({status, serial: null});
  if (typeof raw !== 'string') return fail('ADB_DEVICE_LIST_UNKNOWN');
  const lines = raw.replace(/\r/g, '').split('\n').map(x => x.trim()).filter(Boolean);
  if (lines.shift() !== 'List of devices attached') return fail('ADB_DEVICE_LIST_UNKNOWN');
  const entries = lines.filter(x => !x.startsWith('* daemon ') && !x.startsWith('adb server '));
  if (!entries.length) return fail('NO_CONNECTED_DEVICE');
  const matches = entries.map(x => x.match(/^([A-Za-z0-9][A-Za-z0-9_.:-]{0,255})\s+(device|unauthorized|offline|recovery|sideload|bootloader)(?:\s|$)/));
  if (matches.some(x => !x)) return fail('ADB_DEVICE_LIST_UNKNOWN');
  if (entries.length !== 1) return fail('MULTIPLE_OR_UNREADY_DEVICES');
  return matches[0][2] === 'device'
    ? {status: 'ONE_DEVICE_READY', serial: matches[0][1]}
    : fail('DEVICE_NOT_AUTHORIZED_OR_READY');
}

export function parseConnectedDeviceState(raw) {
  return parseConnectedDeviceTarget(raw).status;
}

export function parsePackageListing(raw) {
  if (typeof raw !== 'string') return 'unknown';
  const lines = raw.replace(/\r/g, '').split('\n').map(x => x.trim()).filter(Boolean);
  if (!lines.length) return 'absent_claim_only';
  if (!lines.every(x => /^package:[a-zA-Z0-9_.]+$/.test(x))) return 'unknown';
  return lines.includes('package:' + PACKAGE) ? 'present' : 'unknown';
}

export function parseInstalledVersionCode(raw) {
  if (typeof raw !== 'string') return null;
  const lines = raw.replace(/\r/g, '').split('\n');
  const starts = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*Package \[mx\.tutop\.app\](?:\s|$)/.test(lines[i])) starts.push(i);
  }
  if (starts.length !== 1) return null;
  const codes = [];
  for (let i = starts[0] + 1; i < lines.length && i <= starts[0] + 100; i++) {
    if (/^\s*Package \[/.test(lines[i])) break;
    const match = lines[i].match(/^\s*versionCode=(\d{1,10})(?:\s|$)/);
    if (match) {
      const value = Number(match[1]);
      if (Number.isSafeInteger(value) && value > 0) codes.push(value);
    }
  }
  return codes.length === 1 ? codes[0] : null;
}

// Public Android OS version only: no unique device ID, build fingerprint,
// paths or raw getprop output. Unexpected values remain UNKNOWN.
export function parseAndroidRelease(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  return /^(?:[1-9]|[1-9][0-9])(?:\.[0-9]{1,2}){0,2}$/.test(value) ? value : null;
}

/** Tool execution is opt-in, exactly one authorized device and read-only commands. */
export function collectOwnerDeviceInventory({
  argv = [],
  env = {},
  run = spawnSync,
} = {}) {
  if (argv.length !== 1 || argv[0] !== '--owner-read-only'
      || env.TUTOP_OWNER_DEVICE_INVENTORY_ACK !== ACK) {
    return output('OWNER_READ_ONLY_ACK_REQUIRED');
  }
  const safeRun = args => {
    const r = run('adb', args, {
      encoding: 'utf8', windowsHide: true, shell: false,
      timeout: 25000, maxBuffer: 2 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (r.error || r.status !== 0 || typeof r.stdout !== 'string') {
      throw Error('ADB_QUERY_NOT_CONFIRMED');
    }
    return r.stdout;
  };
  try {
    const target = parseConnectedDeviceTarget(safeRun(['devices']));
    if (target.status !== 'ONE_DEVICE_READY') return output(target.status);
    // Bind every read to the same device selected at the start; never print its serial.
    const deviceRun = args => safeRun(['-s', target.serial, ...args]);
    const installed = parsePackageListing(deviceRun(['shell', 'pm', 'list', 'packages', PACKAGE]));
    if (installed === 'absent_claim_only') return output('NOT_INSTALLED_CLAIM_REQUIRES_OWNER_CONFIRMATION');
    if (installed !== 'present') return output('PACKAGE_INVENTORY_UNKNOWN');
    const version = parseInstalledVersionCode(deviceRun(['shell', 'dumpsys', 'package', PACKAGE]));
    if (version === null) return output('INSTALLED_VERSION_UNKNOWN');
    // The OS release is useful for R6 without another owner device session.
    // It is optional and cannot prevent verified installed-version reporting.
    let androidRelease = null;
    try {
      androidRelease = parseAndroidRelease(
        deviceRun(['shell', 'getprop', 'ro.build.version.release']));
    } catch { /* Failed read remains unknown; never print raw output. */ }
    const finalTarget = parseConnectedDeviceTarget(safeRun(['devices']));
    if (finalTarget.status !== 'ONE_DEVICE_READY' || finalTarget.serial !== target.serial) {
      return output('DEVICE_CHANGED_DURING_INVENTORY');
    }
    return output('INSTALLED_VERSION_OBSERVED_REQUIRES_CERT_AND_OWNER_REVIEW',
      version, androidRelease);
  } catch {
    // Never print raw device output, adb serial, host paths or tool errors.
    return output('ADB_UNAVAILABLE_OR_QUERY_FAILED');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  console.log(JSON.stringify(collectOwnerDeviceInventory({
    argv: process.argv.slice(2),
    env: process.env,
  })));
}
