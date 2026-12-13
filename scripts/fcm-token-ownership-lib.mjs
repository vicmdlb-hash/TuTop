function asTime(value) {
  // Ownership timestamps are trusted ordering inputs, not display dates:
  // Firestore JSON must supply a canonical UTC ISO timestamp. Never coerce
  // arbitrary objects/numbers or accept Date.parse's silent date rollover.
  if (typeof value !== 'string'
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(value)) return 0n;
  const n = Date.parse(value);
  if (!Number.isFinite(n) || new Date(n).toISOString().slice(0, 19) !== value.slice(0, 19))
    return 0n;
  // Date.parse truncates fractional seconds to milliseconds. Preserve the
  // remaining six digits to distinguish Firestore timestamps exactly.
  const fractional = (value.match(/\.(\d{1,9})Z$/)?.[1] || '').padEnd(9, '0');
  return BigInt(n) * 1000000n + BigInt(fractional.slice(3));
}

// Firestore CAS and outbound claim times must be canonical UTC timestamps.
// Date.parse alone can silently normalize impossible calendar dates.
export function isCanonicalFcmTimestamp(value) {
  return asTime(value) > 0;
}

function tokenKey(target = {}) {
  return target && typeof target === 'object' && typeof target.token === 'string'
    ? target.token.trim() : '';
}

function recordTime(target = {}) {
  const updated = asTime(target.updated_at);
  const created = asTime(target.created_at);
  return updated > created ? updated : created;
}

function trustedOwnerRow(row, token) {
  if (!row || typeof row !== 'object' || Array.isArray(row)
    || typeof row.token !== 'string' || row.token !== token
    || recordTime(row) <= 0n
    || typeof row.active !== 'boolean'
    || typeof row.owner_uid !== 'string' || !row.owner_uid.trim()
    || row.owner_uid.trim() !== row.owner_uid
    || typeof row.id !== 'string' || !row.id.trim()
    || (row.created_at !== undefined && asTime(row.created_at) <= 0)
    || (row.updated_at !== undefined && asTime(row.updated_at) <= 0)
    || (row.created_at !== undefined && row.updated_at !== undefined
      && asTime(row.created_at) > asTime(row.updated_at))) return false;
  return true;
}

/**
 * Returns the single current trusted owner record for each raw FCM token.
 * Ownership is determined across active AND inactive records so an old active
 * record can never revive after a newer record was explicitly deactivated.
 * Ambiguous ties across different owners fail closed and produce no target.
 */
export function currentTokenOwnerRecords(records = []) {
  const groups = new Map();
  for (const record of records) {
    const token = tokenKey(record);
    if (!token) continue;
    const list = groups.get(token) || [];
    list.push(record);
    groups.set(token, list);
  }

  const current = [];
  for (const [token, list] of groups) {
    // A malformed row on a device cannot safely prove an older owner is still
    // current. Refuse selection and auto-cleanup instead of reviving that row.
    if (list.some(row => !trustedOwnerRow(row, token))) continue;
    const ranked = [...list].sort((a, b) => {
      const aTime = recordTime(a), bTime = recordTime(b);
      if (aTime !== bTime) return aTime < bTime ? 1 : -1;
      return String(a.id || '').localeCompare(String(b.id || ''));
    });
    const newestTime = recordTime(ranked[0]);
    // Unverified dates or a conflicting active/inactive tie cannot prove
    // current ownership; do not send to a possibly revoked device.
    if (newestTime <= 0) continue;
    const newest = ranked.filter((item) => recordTime(item) === newestTime);
    const owners = new Set(newest.map((item) => String(item.owner_uid || '')).filter(Boolean));
    if (owners.size !== 1 || newest.some((item) => item.active !== true)) continue;
    const owner = [...owners][0];
    const sameOwnerNewest = newest.filter((item) => String(item.owner_uid || '') === owner);
    const winner = sameOwnerNewest.sort((a, b) => String(a.id || '').localeCompare(String(b.id || '')))[0];
    if (!winner || winner.active !== true) continue;
    current.push({ ...winner, token });
  }
  return current;
}

export function eligibleRecipientTargets(records = [], recipientUid = '') {
  // A malformed notification recipient must not become someone else's UID
  // through implicit String(...) coercion or whitespace normalization.
  if (typeof recipientUid !== 'string' || !recipientUid.trim()
    || recipientUid.trim() !== recipientUid) return [];
  return currentTokenOwnerRecords(records).filter((target) => target.owner_uid === recipientUid);
}

/**
 * Returns active records that are safely superseded by a unique newest record
 * for the same raw token. Ambiguous cross-UID ties are never auto-cleaned.
 * This is intentionally separate from delivery filtering so trusted maintenance
 * can retire stale mappings before a physical send without changing app runtime.
 */
export function supersededActiveTokenRecords(records = []) {
  const groups = new Map();
  for (const record of records) {
    const token = tokenKey(record);
    if (!token) continue;
    const list = groups.get(token) || [];
    list.push(record);
    groups.set(token, list);
  }

  const stale = [];
  for (const [token, list] of groups) {
    // A malformed row on a device cannot safely prove an older owner is still
    // current. Refuse selection and auto-cleanup instead of reviving that row.
    if (list.some(row => !trustedOwnerRow(row, token))) continue;
    const ranked = [...list].sort((a, b) => {
      const aTime = recordTime(a), bTime = recordTime(b);
      if (aTime !== bTime) return aTime < bTime ? 1 : -1;
      return String(a.id || '').localeCompare(String(b.id || ''));
    });
    const newestTime = recordTime(ranked[0]);
    if (newestTime <= 0) continue;
    const newest = ranked.filter((item) => recordTime(item) === newestTime);
    // If a tie contains a revocation/malformed status, never pick an
    // alphabetical winner to mutate potentially current ownership.
    if (newest.some((item) => item.active !== newest[0].active)) continue;
    const owners = new Set(newest.map((item) => String(item.owner_uid || '')).filter(Boolean));
    if (owners.size !== 1) continue;

    const owner = [...owners][0];
    const sameOwnerNewest = newest.filter((item) => String(item.owner_uid || '') === owner)
      .sort((a, b) => String(a.id || '').localeCompare(String(b.id || '')));
    const winner = sameOwnerNewest[0];
    if (!winner) continue;

    for (const record of ranked) {
      if (record === winner || record?.active !== true) continue;
      const older = recordTime(record) < newestTime;
      const sameOwnerTieDuplicate = recordTime(record) === newestTime
        && String(record.owner_uid || '') === owner
        && String(record.id || '') !== String(winner.id || '');
      if (older || sameOwnerTieDuplicate) stale.push({ ...record, token });
    }
  }
  return stale;
}

export function isPermanentFcmTokenError(status, body = '') {
  // A generic HTTP 404 NOT_FOUND does NOT prove an invalid device token.
  // Preserve tokens on ambiguous project, endpoint or service errors.
  const code = Number(status);
  if (code !== 400 && code !== 404) return false;
  const text = typeof body === 'string' ? body.trim() : '';
  if (/^messaging\/registration-token-not-registered$/i.test(text)) return true;
  if (code === 404 && text === 'UNREGISTERED') return true;
  try {
    const parsed = JSON.parse(text);
    const error = parsed?.error;
    if (!error || typeof error !== 'object') return false;
    const details = Array.isArray(error.details) ? error.details : [];
    if (details.some(item => item && typeof item === 'object'
        && item.errorCode === 'UNREGISTERED')) return true;
    return code === 404 && error.status === 'UNREGISTERED';
  } catch {
    return false;
  }
}

/**
 * Safe pre-send guard for a bounded Firestore runQuery result. A LIMIT is only
 * an upper bound; reaching it does not prove the collection is exhausted.
 * With partial device_tokens history, an older owner could look current.
 * Refuse ALL sends (even for a single target) until a trustworthy, complete
 * inventory/paginated snapshot is available. No token content is logged.
 */
export function assertCompleteFcmInventory(rows, maxDocuments, collectionId) {
  if (!['notification_outbox', 'device_tokens'].includes(collectionId)
      || !Number.isSafeInteger(maxDocuments) || maxDocuments < 1 || maxDocuments > 500
      || !Array.isArray(rows)
      || rows.some(row => !row || typeof row !== 'object'
        || Array.isArray(row) || Object.hasOwn(row, 'error'))) {
    throw new Error('FCM_QUERY_INVENTORY_INVALID');
  }
  // runQuery may report skippedResults even when fewer than LIMIT documents
  // were returned. Missing rows could hide a newer owner or revocation.
  // Do not treat malformed/non-document envelopes as an exhausted inventory.
  const allowedFields = new Set(['document', 'readTime', 'skippedResults', 'explainMetrics']);
  for (const row of rows) {
    if (Object.keys(row).some(key => !allowedFields.has(key))
        || !Object.keys(row).length
        || (Object.hasOwn(row, 'document') && (!row.document
          || typeof row.document !== 'object' || Array.isArray(row.document)))) {
      throw new Error('FCM_QUERY_INVENTORY_INVALID');
    }
    if (Object.hasOwn(row, 'skippedResults')) {
      if (!Number.isSafeInteger(row.skippedResults) || row.skippedResults < 0)
        throw new Error('FCM_QUERY_INVENTORY_INVALID');
      if (row.skippedResults > 0)
        throw new Error('FCM_QUERY_INCOMPLETE_DENIED');
    }
  }
  const docs = rows.filter(row => Object.hasOwn(row, 'document'));
  if (docs.some(row => typeof row.document.name !== 'string'
      || !row.document.name.includes('/documents/' + collectionId + '/'))) {
    throw new Error('FCM_QUERY_INVENTORY_INVALID');
  }
  // A top-level runQuery returns each document at most once. Repeated names
  // can hide omitted history or disagree about owner/version; do not dedupe
  // and then treat an inconsistent inventory as a complete send authority.
  if (new Set(docs.map(row => row.document.name)).size !== docs.length)
    throw new Error('FCM_QUERY_INVENTORY_INVALID');
  if (docs.length >= maxDocuments) throw new Error('FCM_QUERY_INCOMPLETE_DENIED');
  return docs;
}

/**
 * A cleanup must only update the EXACT Firestore document version previously
 * read during token-owner selection. exists:true alone can revoke a newly
 * re-registered device record after another account takes ownership.
 */
export function fcmTokenCleanupPrecondition(record) {
  const stamp = record?._document_update_time;
  if (!isCanonicalFcmTimestamp(stamp))
    throw new Error('FCM_STALE_TOKEN_UPDATE_TIME_REQUIRED');
  return { updateTime: stamp };
}
