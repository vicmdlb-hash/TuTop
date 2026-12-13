import { appNotificationKindFromOutbox } from '../lib/notificationProjection';
import { isCurrentPushSession } from '../lib/pushBackendSessionWitness';
import { planNativePushCleanup, validPushCleanupVersion, type PushCleanupEntry } from '../lib/nativePushCleanupLedger';
import { createFirstPushTokenDocument, normalizePushTokenIdentity, normalizePushAppVersion } from '../lib/pushTokenCreateFirst';
import type { AppNotification } from '../types';
import { FirebaseRestClient, type AuthSession } from './firebaseRest';
import { nationalSchemaEnabled } from './nationalBackend';
import { getFirebaseConfig } from './runtimeConfig';

export type PushPlatform = 'android' | 'ios' | 'web';

function getClient() {
  if (!nationalSchemaEnabled()) throw new Error('SCHEMA_V2_DISABLED');
  const client = new FirebaseRestClient(getFirebaseConfig());
  if (!client.currentSession?.uid) throw new Error('AUTH_REQUIRED');
  return client;
}

function currentPushOwnerGuard(client: FirebaseRestClient) {
  const original = client.currentSession;
  if (!original?.uid || !original.refreshToken) throw new Error('AUTH_REQUIRED');
  return () => {
    // Secure native bridge shares this project-scoped readStoredSession method.
    // Never allow an old A request to return results after another login.
    const reader = client as unknown as { readStoredSession?: () => AuthSession | null };
    if (!isCurrentPushSession(original, client.currentSession, reader.readStoredSession?.() ?? null))
      throw new Error('PUSH_OWNER_SESSION_CHANGED');
  };
}

async function sha256(value: string) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function receiptId(uid: string, notificationId: string) {
  const full = `${uid}-${notificationId}`;
  if (full.length <= 240) return full;
  // Truncating two long IDs with the same prefix silently aliases their
  // read receipts. Hash the COMPLETE value, preserving old short-ID paths.
  return `${uid.slice(0, 100)}-sha256-${await sha256(full)}`;
}

export const pushBackend = {
  // Exact-version cleanup cannot overwrite a newer registration. The caller
  // must provide a current owner/action fence and a previously confirmed write.
  async deactivateConfirmedNativeRecord(entry: PushCleanupEntry, isOriginalSession: () => boolean) {
    const client = getClient();
    const uid = client.currentSession!.uid;
    const assertOwner = currentPushOwnerGuard(client);
    const plan = planNativePushCleanup(uid, entry);
    const assertAction = () => {
      assertOwner();
      if (!isOriginalSession()) throw Error('PUSH_OWNER_SESSION_CHANGED');
    };
    assertAction();
    await client.setDocument(plan.path, { active: false, updated_at: new Date().toISOString() }, {
      ...plan.options, beforeDispatch: assertAction,
    });
    assertAction();
  },

  async registerDeviceToken(
    token: string, platform: PushPlatform, appVersion: string,
    isOriginalSession?: () => boolean,
    cleanupReceipt?: { beforeWrite: (id: string) => void; confirmed: (id: string, updateTime: string) => void },
  ) {
    const client = getClient();
    const uid = client.currentSession!.uid;
    const canonicalGuard = currentPushOwnerGuard(client);
    const assertOwner = () => {
      canonicalGuard();
      if (isOriginalSession && !isOriginalSession()) throw new Error('PUSH_OWNER_SESSION_CHANGED');
    };
    assertOwner();
    const { token: cleanToken, platform: cleanPlatform } = normalizePushTokenIdentity(token, platform);
    const cleanAppVersion = normalizePushAppVersion(appVersion);
    const tokenHash = await sha256(cleanToken);
    assertOwner();
    const id = `${uid}-${cleanPlatform}-${tokenHash.slice(0, 20)}`;
    const now = new Date().toISOString();
    const payload = {
      owner_uid: uid,
      token: cleanToken,
      platform: cleanPlatform,
      app_version: cleanAppVersion,
      active: true,
      created_at: now,
      updated_at: now,
    };
    // Optional cleanup receipt hooks: persist intent before ANY remote write.
    // Keep the exact response version, not a later GET that may belong to
    // another registration. No receipt on a failed/ambiguous write.
    assertOwner();
    cleanupReceipt?.beforeWrite(id);
    let committedVersion: unknown;
    await createFirstPushTokenDocument(
      async (record, options) => {
        const result = await client.setDocument(`device_tokens/${id}`, record, {
          ...options, requireAppCheck: true, beforeDispatch: assertOwner,
        });
        committedVersion = result?.updateTime;
        return result;
      },
      payload,
      assertOwner,
    );
    assertOwner();
    if (cleanupReceipt && validPushCleanupVersion(committedVersion)) cleanupReceipt.confirmed(id, committedVersion);
    return id;
  },

  async unregisterDeviceToken(token: string, platform: PushPlatform) {
    const client = getClient();
    const uid = client.currentSession!.uid;
    const assertOwner = currentPushOwnerGuard(client);
    assertOwner();
    const { token: cleanToken, platform: cleanPlatform } = normalizePushTokenIdentity(token, platform);
    const tokenHash = await sha256(cleanToken);
    assertOwner();
    const id = `${uid}-${cleanPlatform}-${tokenHash.slice(0, 20)}`;
    // A missing or unreadable token cannot be distinguished safely by a
    // pre-GET under owner-only Rules: update only an existing owner record.
    // Any 404/403/failed precondition propagates to the sign-out quarantine;
    // never report server deactivation without an acknowledged write.
    assertOwner();
    await client.setDocument(
      `device_tokens/${id}`,
      { active: false, updated_at: new Date().toISOString() },
      { merge: true, exists: true, beforeDispatch: assertOwner },
    );
    assertOwner();
  },

  async loadTrustedNotifications(limit = 80): Promise<AppNotification[]> {
    const client = getClient();
    const uid = client.currentSession!.uid;
    const assertOwner = currentPushOwnerGuard(client);
    assertOwner();
    const [docs, receipts] = await Promise.all([
      client.runQuery<any>(
        'notification_outbox',
        [{ field: 'recipient_uid', op: 'EQUAL', value: uid }],
        [{ field: 'created_at', direction: 'DESCENDING' }],
        Math.max(1, Math.min(100, limit)),
      ),
      client.runQuery<any>('notification_receipts', [{ field: 'owner_uid', op: 'EQUAL', value: uid }], [], 200).catch(() => {
        // A failed read is UNKNOWN, not proof that every notification is unread.
        // Reject stale account sessions and never leak a remote error body.
        assertOwner();
        throw new Error('NOTIFICATION_RECEIPTS_UNAVAILABLE');
      }),
    ]);
    assertOwner(); // Reject A's completed query when B has logged in.
    const read = new Set(receipts.filter((doc) => Boolean(doc.data?.read_at)).map((doc) => String(doc.data.notification_id || '')));
    return docs.map((doc) => ({
      id: doc.id,
      kind: appNotificationKindFromOutbox(doc.data.kind),
      title: String(doc.data.title || 'TuTop'),
      body: String(doc.data.body || ''),
      created_at: String(doc.data.created_at || new Date().toISOString()),
      read: read.has(doc.id),
      chat_id: doc.data.chat_id ? String(doc.data.chat_id) : undefined,
      product_id: doc.data.listing_id ? String(doc.data.listing_id) : undefined,
      transaction_id: doc.data.transaction_id ? String(doc.data.transaction_id) : undefined,
      offer_id: doc.data.offer_id ? String(doc.data.offer_id) : undefined,
      saved_search_id: doc.data.saved_search_id ? String(doc.data.saved_search_id) : undefined,
    }));
  },

  async markNotificationRead(notificationId: string) {
    const client = getClient();
    const uid = client.currentSession!.uid;
    const assertOwner = currentPushOwnerGuard(client);
    assertOwner();
    const outbox = await client.getDocument<any>(`notification_outbox/${notificationId}`);
    assertOwner();
    if (!outbox || outbox.data?.recipient_uid !== uid) throw new Error('NOTIFICATION_NOT_FOUND');
    const id = await receiptId(uid, notificationId);
    assertOwner(); // Hashing may outlive logout or same-UID session rotation.
    const now = new Date().toISOString();
    const existing = await client.getDocument<any>(`notification_receipts/${id}`);
    assertOwner();
    const payload = { owner_uid: uid, notification_id: notificationId, read_at: now, updated_at: now, ...(existing ? {} : { created_at: now }) };
    if (existing) await client.setDocument(`notification_receipts/${id}`, payload, { merge: true, beforeDispatch: assertOwner });
    else await client.setDocument(`notification_receipts/${id}`, payload, { exists: false, beforeDispatch: assertOwner });
    // A completed network write can race a logout or same-UID re-login.
    // Never report this receipt as completed by the superseded session.
    assertOwner();
  },

  async markAllNotificationsRead(notificationIds: string[]) {
    const ids = [...new Set(notificationIds)].slice(0, 100);
    if (!ids.length) return;
    // One immutable session witness for the entire batch. Without this,
    // each iteration can instantiate a NEW client for B after A logs out.
    const ownerClient = getClient();
    const assertBatchOwner = currentPushOwnerGuard(ownerClient);
    for (const id of ids) {
      assertBatchOwner();
      await this.markNotificationRead(id);
      assertBatchOwner();
    }
  },
};
