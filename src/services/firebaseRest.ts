import { firebaseFetch } from './firebaseHttp';
import { readFirebaseResponseText } from './firebaseHttp';
import { getNativeAppCheckToken } from './nativeAppCheckToken';
import { sameFirebaseSession, assertFirebaseRequestSessionCurrent } from '../lib/firebaseSharedSessionGuard';
import type { FirebaseRuntimeConfig } from './runtimeConfig';

export interface AuthSession {
  uid: string;
  idToken: string;
  refreshToken: string;
  expiresAt: number;
  phone: string;
}

export interface FirestoreDocument<T = Record<string, unknown>> {
  id: string;
  path: string;
  data: T;
  createTime?: string;
  updateTime?: string;
}

export type QueryOperator = 'EQUAL' | 'ARRAY_CONTAINS' | 'LESS_THAN' | 'LESS_THAN_OR_EQUAL' | 'GREATER_THAN' | 'GREATER_THAN_OR_EQUAL';
export interface QueryFilter { field: string; op: QueryOperator; value: unknown }
export interface QueryOrder { field: string; direction?: 'ASCENDING' | 'DESCENDING' }

const LEGACY_SESSION_KEY = 'tutop.firebase.session.v1';
const SESSION_KEY_PREFIX = 'tutop.firebase.session.v2.';
const TIMESTAMP_FIELDS = new Set([
  'created_at', 'updated_at', 'fecha_creacion', 'fecha_registro', 'date', 'fecha',
  'suspended_until', 'expires_at', 'last_message_at', 'confirmed_at', 'reviewed_at',
  'reservation_expires_at', 'meetup_at', 'buyer_confirmed_at', 'seller_confirmed_at',
  'needed_by', 'retention_delete_after', 'verified_at', 'read_at', 'outcome_recorded_at',
  'last_seen_at',
]);

function encodePath(path: string) {
  return path.split('/').filter(Boolean).map(encodeURIComponent).join('/');
}

function isIsoDate(value: string) {
  // Date.parse alone normalizes impossible dates (e.g. 2026-02-31), which
  // would otherwise turn a user-supplied expiration into a different day.
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(value)) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed)
    && new Date(parsed).toISOString().slice(0, 19) === value.slice(0, 19);
}

function encodeValue(value: unknown, fieldName?: string): Record<string, unknown> {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === 'string') {
    if (fieldName && TIMESTAMP_FIELDS.has(fieldName) && isIsoDate(value)) return { timestampValue: new Date(value).toISOString() };
    return { stringValue: value };
  }
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  if (Array.isArray(value)) return { arrayValue: { values: value.map((item) => encodeValue(item)) } };
  if (value instanceof Date) return { timestampValue: value.toISOString() };
  if (typeof value === 'object') {
    const fields: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (item !== undefined) fields[key] = encodeValue(item, key);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(value) };
}

function decodeValue(value: any): any {
  if (!value || typeof value !== 'object') return value;
  if ('nullValue' in value) return null;
  if ('stringValue' in value) return value.stringValue;
  if ('booleanValue' in value) return value.booleanValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return Number(value.doubleValue);
  if ('timestampValue' in value) {
    // Validate the wire value before normalization. A rollover date must not
    // become a plausible age proof, reservation expiry or retention timestamp.
    if (typeof value.timestampValue !== 'string' || !isIsoDate(value.timestampValue))
      throw new Error('FIRESTORE_TIMESTAMP_INVALID');
    return new Date(value.timestampValue).toISOString();
  }
  if ('arrayValue' in value) return (value.arrayValue?.values || []).map(decodeValue);
  if ('mapValue' in value) return decodeFields(value.mapValue?.fields || {});
  if ('referenceValue' in value) return value.referenceValue;
  return value;
}

function encodeFields(data: Record<string, unknown>) {
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (value !== undefined) fields[key] = encodeValue(value, key);
  }
  return fields;
}

function decodeFields(fields: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(fields || {}).map(([key, value]) => [key, decodeValue(value)]));
}

async function readJson(response: Response) {
  const text = await readFirebaseResponseText(response);
  let data: any = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
  }
  if (!response.ok) {
    // Firebase errors are untrusted HTTP content. Never surface remote text,
    // email addresses or bearer credentials in UI/logs via Error or payload.
    // Preserve only exact known diagnostic codes and the numeric HTTP status.
    const safeCodes = new Set([
      'INVALID_REFRESH_TOKEN','TOKEN_EXPIRED','USER_DISABLED','USER_NOT_FOUND',
      'INVALID_GRANT','MISSING_REFRESH_TOKEN','INVALID_ID_TOKEN',
      'INVALID_PASSWORD','INVALID_LOGIN_CREDENTIALS','EMAIL_NOT_FOUND',
      'EMAIL_EXISTS','INVALID_EMAIL','WEAK_PASSWORD','TOO_MANY_ATTEMPTS_TRY_LATER',
      'PERMISSION_DENIED','UNAUTHENTICATED','NOT_FOUND','ALREADY_EXISTS',
      'RESOURCE_EXHAUSTED','FAILED_PRECONDITION','ABORTED','UNAVAILABLE',
      'DEADLINE_EXCEEDED','INVALID_ARGUMENT','INTERNAL',
    ]);
    let code = '';
    for (const value of [data?.error?.message, data?.error?.status]) {
      if (typeof value !== 'string') continue;
      const match = /^([A-Z][A-Z0-9_]{1,79})(?=[: ]|$)/.exec(value);
      if (match && safeCodes.has(match[1])) { code = match[1]; break; }
    }
    const error = new Error(code || `FIREBASE_HTTP_${response.status}`);
    (error as any).status = response.status;
    throw error;
  }
  return data;
}

async function sha256(text: string) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function appCheckHeader(): Promise<Record<string, string>> {
  const token = await getNativeAppCheckToken(false).catch(() => null);
  const headers: Record<string, string> = {};
  if (token) headers['X-Firebase-AppCheck'] = token;
  return headers;
}

export function normalizeMexicoPhone(input: string) {
  const clean = input.replace(/[^\d+]/g, '');
  if (clean.startsWith('+')) {
    const digits = clean.slice(1).replace(/\D/g, '');
    if (digits.length < 10 || digits.length > 15) throw new Error('Escribe un número válido con lada.');
    return `+${digits}`;
  }
  const digits = clean.replace(/\D/g, '');
  if (digits.length === 10) return `+52${digits}`;
  if (digits.startsWith('52') && digits.length === 12) return `+${digits}`;
  throw new Error('Para México escribe 10 dígitos, por ejemplo 2461234567.');
}

export async function phoneAliasEmail(phone: string) {
  const digest = await sha256(normalizeMexicoPhone(phone));
  return `phone-${digest.slice(0, 40)}@auth.tutop.app`;
}

export class FirebaseRestClient {
  private config: FirebaseRuntimeConfig;
  private session: AuthSession | null = null;

  constructor(config: FirebaseRuntimeConfig) {
    this.config = config;
    this.session = this.readStoredSession();
  }

  get projectId() { return this.config.projectId; }
  get currentSession() { return this.session; }

  private get sessionStorageKey() { return `${SESSION_KEY_PREFIX}${this.config.projectId}`; }

  private readStoredSession(): AuthSession | null {
    try {
      const scoped = localStorage.getItem(this.sessionStorageKey);
      const legacy = !scoped ? localStorage.getItem(LEGACY_SESSION_KEY) : null;
      const raw = scoped || legacy;
      if (!raw) return null;
      const parsed = JSON.parse(raw) as AuthSession;
      // localStorage is user-editable JSON, not trusted AuthSession typing.
      // Reject spoofed objects/tokens and malformed expiry before any
      // rehydrated session may authorize a Firestore or refresh request.
      const validIdentity = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        && typeof parsed.uid === 'string' && parsed.uid.length > 0
        && parsed.uid.length <= 256 && parsed.uid.trim() === parsed.uid
        && typeof parsed.idToken === 'string' && parsed.idToken.length > 0
        && parsed.idToken.length <= 16384
        && typeof parsed.refreshToken === 'string' && parsed.refreshToken.length > 0
        && parsed.refreshToken.length <= 16384
        && Number.isFinite(parsed.expiresAt) && parsed.expiresAt >= 0
        && (parsed.phone === undefined || typeof parsed.phone === 'string');
      if (!validIdentity) return null;
      if (legacy) {
        localStorage.setItem(this.sessionStorageKey, raw);
        localStorage.removeItem(LEGACY_SESSION_KEY);
      }
      return parsed;
    } catch { return null; }
  }

  private persistSession(session: AuthSession | null) {
    this.session = session;
    localStorage.removeItem(LEGACY_SESSION_KEY);
    if (session) localStorage.setItem(this.sessionStorageKey, JSON.stringify(session));
    else localStorage.removeItem(this.sessionStorageKey);
  }

  signOut() { this.persistSession(null); }

  private async authRequest(endpoint: string, body: Record<string, unknown>) {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(await appCheckHeader()) };
    const response = await firebaseFetch(`https://identitytoolkit.googleapis.com/v1/${endpoint}?key=${encodeURIComponent(this.config.apiKey)}`, {
      method: 'POST', headers, body: JSON.stringify(body),
    });
    return readJson(response);
  }

  async registerWithPhonePassword(phoneInput: string, password: string) {
    const phone = normalizeMexicoPhone(phoneInput);
    if (password.length < 8) throw new Error('Tu Clave TuTop debe tener al menos 8 caracteres.');
    const email = await phoneAliasEmail(phone);
    const data = await this.authRequest('accounts:signUp', { email, password, returnSecureToken: true });
    const session: AuthSession = {
      uid: data.localId, idToken: data.idToken, refreshToken: data.refreshToken,
      expiresAt: Date.now() + Number(data.expiresIn || 3600) * 1000, phone,
    };
    this.persistSession(session);
    return session;
  }

  async signInWithPhonePassword(phoneInput: string, password: string) {
    const phone = normalizeMexicoPhone(phoneInput);
    const email = await phoneAliasEmail(phone);
    const data = await this.authRequest('accounts:signInWithPassword', { email, password, returnSecureToken: true });
    const session: AuthSession = {
      uid: data.localId, idToken: data.idToken, refreshToken: data.refreshToken,
      expiresAt: Date.now() + Number(data.expiresIn || 3600) * 1000, phone,
    };
    this.persistSession(session);
    return session;
  }

  async deleteAuthAccount(): Promise<never> {
    // Auth account deletion is not a browser-side rollback. Only a trusted
    // processor may delete an identity AFTER the full residual inventory,
    // admission freeze and retention checks have passed.
    throw new Error('ACCOUNT_ERASURE_TRUSTED_PROCESSOR_REQUIRED');
  }

  async getIdToken() {
    const starting = this.session;
    if (!starting) throw new Error('AUTH_REQUIRED');
    // Multiple FirebaseRestClient instances share a project-scoped persisted
    // session. Do not use an old instance's credentials after a new login.
    if (!sameFirebaseSession(this.readStoredSession(), starting)) throw new Error('AUTH_SESSION_CHANGED');
    if (starting.expiresAt > Date.now() + 60_000) return starting.idToken;
    const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', ...(await appCheckHeader()) };
    const response = await firebaseFetch(`https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(this.config.apiKey)}`, {
      method: 'POST', headers,
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: starting.refreshToken }),
    });
    const data = await readJson(response);
    // Check immediately before persistence; a different FirebaseRestClient
    // may have signed out, or signed in as B (or re-signed in as A) meanwhile.
    if (!sameFirebaseSession(this.session, starting)
      || !sameFirebaseSession(this.readStoredSession(), starting)
      || typeof data?.user_id !== 'string' || data.user_id !== starting.uid) {
      throw new Error('AUTH_SESSION_CHANGED');
    }
    // A malformed Secure Token success body must not poison the canonical
    // credentials or expiry. Firebase normally returns all these fields.
    const expiresIn = Number(data?.expires_in);
    if (typeof data?.id_token !== 'string' || !data.id_token.trim()
      || data.id_token.length > 16_384
      || !Number.isFinite(expiresIn) || expiresIn <= 0) {
      throw new Error('AUTH_REFRESH_RESPONSE_INVALID');
    }
    const refreshed: AuthSession = {
      ...starting, idToken: data.id_token, refreshToken: data.refresh_token || starting.refreshToken,
      uid: starting.uid, expiresAt: Date.now() + expiresIn * 1000,
    };
    this.persistSession(refreshed);
    return refreshed.idToken;
  }

  private firestoreBase() {
    return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(this.config.projectId)}/databases/(default)/documents`;
  }

  private async firestoreFetch(url: string, init: RequestInit = {}, security: { requireAppCheck?: boolean; beforeDispatch?: () => void } = {}) {
    const token = await this.getIdToken();
    // Capture the exact post-refresh identity: UID alone is not enough on A -> A relogin.
    const requestSession = this.session;
    // getIdToken() can yield: reject if an A token now belongs to a newer B or A login.
    if (!requestSession || requestSession.idToken !== token) throw new Error('AUTH_SESSION_CHANGED');
    const assertCurrent = () => assertFirebaseRequestSessionCurrent(
      requestSession, this.session, this.readStoredSession(),
    );
    assertCurrent();
    const headers = new Headers(init.headers || {});
    headers.set('Authorization', `Bearer ${token}`);
    const appCheck = await getNativeAppCheckToken(false).catch(() => null);
    // An App Check wait must not send A's request after a logout or account switch.
    assertCurrent();
    if (security.requireAppCheck && !appCheck) throw new Error('PUSH_APP_CHECK_UNAVAILABLE');
    if (appCheck) headers.set('X-Firebase-AppCheck', appCheck);
    // Revalidate the caller's consent/session fence after the last awaited credential.
    security.beforeDispatch?.();
    if (init.body) headers.set('Content-Type', 'application/json');
    // Guard both successful and rejected network/body promises. Without finally,
    // a late 404 could become a false "not found" for the newly signed-in account.
    try {
      const response = await firebaseFetch(url, { ...init, headers });
      assertCurrent();
      return await readJson(response);
    } finally {
      assertCurrent();
    }
  }

  async getDocument<T = Record<string, unknown>>(path: string): Promise<FirestoreDocument<T> | null> {
    try {
      const raw = await this.firestoreFetch(`${this.firestoreBase()}/${encodePath(path)}`);
      return this.decodeDocument<T>(raw);
    } catch (error: any) {
      if (error?.status === 404) return null;
      throw error;
    }
  }

  async setDocument(
    path: string,
    data: Record<string, unknown>,
    options: { merge?: boolean; exists?: boolean; updateTime?: string; requireAppCheck?: boolean; beforeDispatch?: () => void } = {},
  ) {
    const parts = path.split('/').filter(Boolean);
    const documentId = parts.pop();
    if (!documentId || parts.length < 1) throw new Error(`Ruta de documento inválida: ${path}`);
    const parent = parts.join('/');
    if (options.updateTime && options.exists !== undefined) {
      throw new Error('FIRESTORE_PRECONDITION_CONFLICT');
    }
    if (options.exists === false) {
      const url = `${this.firestoreBase()}/${encodePath(parent)}?documentId=${encodeURIComponent(documentId)}`;
      return this.firestoreFetch(url, { method: 'POST', body: JSON.stringify({ fields: encodeFields(data) }) }, options);
    }
    const encodedEntries = Object.entries(data).filter(([, value]) => value !== undefined);
    const encodedData = Object.fromEntries(encodedEntries);
    const params = new URLSearchParams();
    if (options.merge) {
      for (const [field] of encodedEntries) params.append('updateMask.fieldPaths', field);
    }
    if (options.exists === true) params.set('currentDocument.exists', 'true');
    if (options.updateTime) params.set('currentDocument.updateTime', options.updateTime);
    const query = params.toString();
    const suffix = query ? `?${query}` : '';
    return this.firestoreFetch(`${this.firestoreBase()}/${encodePath(path)}${suffix}`, { method: 'PATCH', body: JSON.stringify({ fields: encodeFields(encodedData) }) }, options);
  }

  async deleteDocument(path: string) {
    return this.firestoreFetch(`${this.firestoreBase()}/${encodePath(path)}`, { method: 'DELETE' });
  }

  async listDocuments<T = Record<string, unknown>>(collectionPath: string, pageSize = 100): Promise<FirestoreDocument<T>[]> {
    const url = `${this.firestoreBase()}/${encodePath(collectionPath)}?pageSize=${Math.min(Math.max(pageSize, 1), 300)}`;
    const raw = await this.firestoreFetch(url);
    return (raw.documents || []).map((doc: any) => this.decodeDocument<T>(doc));
  }

  async runQuery<T = Record<string, unknown>>(
    collectionId: string,
    filters: QueryFilter[] = [],
    orders: QueryOrder[] = [],
    limit = 100,
    parentPath = '',
  ): Promise<FirestoreDocument<T>[]> {
    const parent = parentPath ? `${this.firestoreBase()}/${encodePath(parentPath)}` : this.firestoreBase();
    const structuredQuery: any = { from: [{ collectionId }], limit: Math.min(Math.max(limit, 1), 300) };
    if (filters.length === 1) structuredQuery.where = this.toFieldFilter(filters[0]);
    else if (filters.length > 1) structuredQuery.where = { compositeFilter: { op: 'AND', filters: filters.map((filter) => this.toFieldFilter(filter)) } };
    if (orders.length) structuredQuery.orderBy = orders.map((order) => ({ field: { fieldPath: order.field }, direction: order.direction || 'ASCENDING' }));
    const raw = await this.firestoreFetch(`${parent}:runQuery`, { method: 'POST', body: JSON.stringify({ structuredQuery }) });
    // HTTP 200 is not proof that every Firestore streaming row succeeded.
    // Never silently discard an in-band error, skipped result, or malformed
    // envelope and present an incomplete marketplace/moderation read as truth.
    if (!Array.isArray(raw)) throw new Error('FIRESTORE_QUERY_RESPONSE_INVALID');
    // Firestore document.name is a resource name, never the REST HTTP URL.
    // Limit this response to the queried collection, not just the project.
    const expectedDocumentPrefix = `${this.documentName(parentPath ? `${parentPath}/${collectionId}` : collectionId)}/`;
    const documents: FirestoreDocument<T>[] = [];
    for (const row of raw) {
      if (!row || typeof row !== 'object' || Array.isArray(row)
          || Object.prototype.hasOwnProperty.call(row, 'error')) {
        throw new Error('FIRESTORE_QUERY_ROW_INVALID');
      }
      if (Object.prototype.hasOwnProperty.call(row, 'skippedResults')
          && (!Number.isSafeInteger(row.skippedResults) || row.skippedResults !== 0)) {
        throw new Error('FIRESTORE_QUERY_SKIPPED_RESULTS_UNSAFE');
      }
      if (!Object.prototype.hasOwnProperty.call(row, 'document')) {
        if (!('readTime' in row) && !('skippedResults' in row) && !('explainMetrics' in row))
          throw new Error('FIRESTORE_QUERY_ROW_INVALID');
        continue;
      }
      const doc = row.document;
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)
          || typeof doc.name !== 'string'
          || !doc.name.startsWith(expectedDocumentPrefix)
          || !doc.name.slice(expectedDocumentPrefix.length)
          || doc.name.slice(expectedDocumentPrefix.length).includes('/')
          || (doc.fields !== undefined
            && (!doc.fields || typeof doc.fields !== 'object' || Array.isArray(doc.fields)))) {
        throw new Error('FIRESTORE_QUERY_DOCUMENT_INVALID');
      }
      documents.push(this.decodeDocument<T>(doc));
    }
    return documents;
  }

  private toFieldFilter(filter: QueryFilter) {
    return { fieldFilter: { field: { fieldPath: filter.field }, op: filter.op, value: encodeValue(filter.value, filter.field) } };
  }

  async commit(writes: any[]) {
    return this.firestoreFetch(`https://firestore.googleapis.com/v1/projects/${encodeURIComponent(this.config.projectId)}/databases/(default)/documents:commit`, {
      method: 'POST', body: JSON.stringify({ writes }),
    });
  }

  documentName(path: string) {
    return `projects/${this.config.projectId}/databases/(default)/documents/${path.split('/').filter(Boolean).join('/')}`;
  }

  encodeDocumentForWrite(path: string, data: Record<string, unknown>) {
    return { name: this.documentName(path), fields: encodeFields(data) };
  }

  private decodeDocument<T>(doc: any): FirestoreDocument<T> {
    const path = String(doc.name || '').split('/documents/')[1] || '';
    return {
      id: path.split('/').pop() || '', path, data: decodeFields(doc.fields || {}) as T,
      createTime: doc.createTime, updateTime: doc.updateTime,
    };
  }
}
