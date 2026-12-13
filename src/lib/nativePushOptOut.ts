/**
 * Per-account, per-installation native push opt-out.
 * OS notification permission and Firebase token registration are separate.
 * Never store token values, refresh credentials or emails here.
 */
export const NATIVE_PUSH_OPT_OUT_PREFIX = 'tutop.push.opt-out.v1.';
// A failed preference write must never leave this process opted in to an old marker.
// Only a subsequent explicit, verified enable may clear the per-account fence.
const volatileOptOut = new Set<string>();

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function safeKey(uid: string) {
  // UID is an opaque account identity; do not coerce or normalize aliases.
  return typeof uid === 'string' && /^[A-Za-z0-9:_-]{4,160}$/.test(uid) && uid === uid.trim()
    ? NATIVE_PUSH_OPT_OUT_PREFIX + uid : '';
}

function availableStorage(storage?: StorageLike): StorageLike | null {
  if (storage) return storage;
  try { return typeof localStorage === 'undefined' ? null : localStorage; }
  catch { return null; }
}

/**
 * Unknown or unavailable persistence fails closed to no automatic registration.
 * Missing/legacy or malformed preferences are NOT explicit consent.
 * Require an affirmative per-account marker written by the enable action.
 */
export function isNativePushOptedOut(uid: string, storage?: StorageLike): boolean {
  const key = safeKey(uid);
  const target = availableStorage(storage);
  if (!key || volatileOptOut.has(key) || !target) return true;
  try {
    const value = target.getItem(key);
    return value !== '0';
  } catch { return true; }
}

/** Write then verify; failures must never be mistaken for durable consent. */
export function setNativePushOptOut(uid: string, optedOut: boolean, storage?: StorageLike): boolean {
  // Only an explicit boolean can alter the persisted consent marker.
  if (typeof optedOut !== 'boolean') return false;
  const key = safeKey(uid);
  if (!key) return false;
  volatileOptOut.add(key);
  const target = availableStorage(storage);
  if (!target) return false;
  try {
    const marker = optedOut ? '1' : '0';
    target.setItem(key, marker);
    if (target.getItem(key) !== marker) return false;
    if (!optedOut) volatileOptOut.delete(key);
    return true;
  } catch { return false; }
}
