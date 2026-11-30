import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { firebaseCiAccessToken } from './firebase-ci-auth.mjs';
import { collectCursorPages, assertAdminDocumentResponse } from './firestore-query-pagination.mjs';
import { validateReconciliationInventoryPage } from './reservation-reconcile-inventory-lib.mjs';

const AUDIT_PROJECT = 'tutop-beta-vicmdlb-1356585881';
function validAuditId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id) && !id.startsWith('__');
}
function validateAuditScope(projectId, pageSize, maxPages) {
  if (projectId !== AUDIT_PROJECT) throw Error('RESERVATION_AUDIT_SCOPE_INVALID');
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 500 ||
      !Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 10)
    throw Error('RESERVATION_AUDIT_BUDGET_INVALID');
}
export async function collectReservationAuditLocks(fetchRows, { projectId, pageSize = 300, maxPages = 10 } = {}) {
  validateAuditScope(projectId, pageSize, maxPages);
  return collectCursorPages(async ({ afterName, pageSize }) => {
    const rows = await fetchRows({
      from: [{ collectionId: 'listing_reservation_locks' }],
      orderBy: [{ field: { fieldPath: '__name__' }, direction: 'ASCENDING' }],
      ...(afterName ? { startAt: { values: [{ referenceValue: afterName }], before: false } } : {}),
      limit: pageSize,
    });
    if (!Array.isArray(rows) || rows.length === 0) throw Error('RESERVATION_AUDIT_EMPTY_ENVELOPE');
    return validateReconciliationInventoryPage(rows, { projectId, collectionId: 'listing_reservation_locks', limit: pageSize });
  }, { pageSize, maxPages });
}

function stop(message) {
  console.error(`DETENIDO: ${message}`);
  process.exit(2);
}

function decodeValue(value = {}) {
  if ('nullValue' in value) return null;
  if ('stringValue' in value) return value.stringValue;
  if ('timestampValue' in value) return value.timestampValue;
  if ('booleanValue' in value) return value.booleanValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return Number(value.doubleValue);
  if ('arrayValue' in value) return (value.arrayValue.values || []).map(decodeValue);
  if ('mapValue' in value) return decodeFields(value.mapValue.fields || {});
  return undefined;
}
function decodeFields(fields = {}) {
  return Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, decodeValue(value)]));
}

export function classifyReservationLockResidue(lock, transaction, listing) {
  if (!validAuditId(lock?.id) || !validAuditId(lock.transaction_id) || !validAuditId(lock.listing_id)) return { severity: 'critical', reason: 'malformed_lock' };
  if (!transaction) return { severity: 'critical', reason: 'orphan_lock_missing_transaction' };
  if (transaction.id !== lock.transaction_id || transaction.listing_id !== lock.listing_id) return { severity: 'critical', reason: 'lock_transaction_mismatch' };
  if (!listing) return { severity: 'critical', reason: 'lock_listing_missing' };
  if (lock.id !== lock.listing_id || listing.id !== lock.listing_id) return { severity: 'critical', reason: 'lock_listing_identity_mismatch' };

  const status = String(transaction.status || '');
  if (['reserved', 'meetup_scheduled', 'disputed'].includes(status)) {
    if (listing.status !== 'active') return { severity: 'critical', reason: `active_transaction_listing_${listing.status || 'unknown'}` };
    if (listing.availability_status !== 'reserved') return { severity: 'critical', reason: 'active_transaction_availability_inconsistent' };
    return { severity: 'expected', reason: 'active_transaction_lock' };
  }
  if (status === 'completed') {
    const bilateral = Boolean(transaction.buyer_confirmed_at) && Boolean(transaction.seller_confirmed_at);
    if (bilateral && listing.status === 'sold_out') return { severity: 'critical', reason: 'terminal_completed_lock_residue' };
    return { severity: 'critical', reason: 'completed_transaction_inconsistent' };
  }
  if (['cancelled', 'expired', 'no_show'].includes(status)) return { severity: 'critical', reason: `terminal_${status}_lock_residue` };
  return { severity: 'critical', reason: `unknown_transaction_status_${status || 'missing'}` };
}

export async function requestReservationAudit(fetcher, token, url, options = {}, allowStatuses = []) {
  let response;
  try {
    response = await fetcher(url, {
      ...options,
      // Keep read-only audit requests bounded and reject HTTP redirects.
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(options.headers || {}) },
    });
  } catch {
    throw Error('RESERVATION_AUDIT_TRANSPORT_FAILED');
  }
  const status = response?.status;
  if (!Number.isInteger(status) || status < 100 || status > 599)
    throw Error('RESERVATION_AUDIT_HTTP_STATUS_INVALID');
  if (!response.ok) {
    if (allowStatuses.includes(status)) return { status, data: null };
    throw Error('RESERVATION_AUDIT_HTTP_' + status);
  }
  let body;
  try { body = await response.text(); }
  catch { throw Error('RESERVATION_AUDIT_RESPONSE_READ_FAILED'); }
  let data;
  try { data = JSON.parse(body); }
  catch { throw Error('RESERVATION_AUDIT_RESPONSE_JSON_INVALID'); }
  return { status, data };
}

async function main() {
  const projectId = String(process.env.TUTOP_FIREBASE_PROJECT_ID || '').trim();
  const limit = Number(process.env.TUTOP_RESERVATION_LOCK_AUDIT_LIMIT ?? 300);
  const maxPages = Number(process.env.TUTOP_RESERVATION_LOCK_AUDIT_MAX_PAGES ?? 10);
  validateAuditScope(projectId, limit, maxPages);

  const token = await firebaseCiAccessToken();
  const base = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents`;

  async function request(url, options = {}, allowStatuses = []) {
    return requestReservationAudit(fetch, token, url, options, allowStatuses);
  }

  async function queryLocks() {
    const documents = await collectReservationAuditLocks(async structuredQuery => {
      const result = await request(`${base}:runQuery`, {
        method: 'POST',
        body: JSON.stringify({ structuredQuery }),
      });
      return result.data;
    }, { projectId, pageSize: limit, maxPages });
    return documents.map(document => ({
      ...decodeFields(document.fields),
      id: document.name.split('/').pop(),
    }));
  }

  async function getDoc(documentPath) {
    const result = await request(`${base}/${documentPath.split('/').map(encodeURIComponent).join('/')}`, {}, [404]);
    if (result.status === 404) return null;
    const document = assertAdminDocumentResponse(result.data, `projects/${projectId}/databases/(default)/documents/${documentPath}`);
    return { ...decodeFields(document.fields || {}), id: document.name.split('/').pop() };
  }

  const locks = await queryLocks();
  const rows = [];
  for (const lock of locks) {
    if (!validAuditId(lock.id) || !validAuditId(lock.transaction_id) || !validAuditId(lock.listing_id)) {
      rows.push({ lock_id: 'invalid', severity: 'critical', reason: 'malformed_lock' });
      continue;
    }
    const [transaction, listing] = await Promise.all([
      getDoc(`transactions_v2/${lock.transaction_id}`),
      getDoc(`listings_v2/${lock.listing_id}`),
    ]);
    const classification = classifyReservationLockResidue(lock, transaction, listing);
    rows.push({
      lock_id: lock.id,
      transaction_id: lock.transaction_id || 'missing',
      listing_id: lock.listing_id || 'missing',
      transaction_status: transaction?.status || 'missing',
      listing_status: listing?.status || 'missing',
      ...classification,
    });
  }

  const critical = rows.filter((row) => row.severity === 'critical');
  console.log(`Reservation lock residue audit · ${projectId}`);
  console.log(`locks=${rows.length} expected=${rows.length - critical.length} critical=${critical.length}`);
  if (critical.length) console.table(critical);
  else console.log('PASS no se detectaron reservation locks inconsistentes en el inventario observado; no acredita snapshot atómico.');

  if (critical.length) {
    console.error('DETENIDO: residue audit detectó locks ambiguos/terminales. No se borran automáticamente; mantener fail-closed hasta corregir la causa raíz.');
    process.exit(2);
  }
}

if (import.meta.url === pathToFileURL(path.resolve(process.argv[1] || '')).href) await main();
