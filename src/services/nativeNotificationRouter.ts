import { useAppStore } from '../store/useAppStore';
import { canApplyNativeNotificationSnapshot, canRouteNativeNotification } from '../lib/nativeNotificationSessionGuard';
import { NATIVE_NOTIFICATION_EVENT, type NativeNotificationIntent } from './nativeFirebaseSecurity';
import { nationalSchemaEnabled } from './nationalBackend';
import { onlineBackend } from './onlineBackend';
import { verifiedEmailBetaAuth } from './verifiedEmailBetaAuth';

let installed = false;
// Ignore a superseded snapshot even when two taps belong to the same session.
let latestNotificationSnapshotRequest = 0;

function activeRecipientUid() {
  try {
    if (!onlineBackend.ready) onlineBackend.configureFromRuntime();
  } catch { /* missing verified Auth must fail closed */ }
  // A cached FirebaseRestClient may still hold A after a separate client logs
  // in as B. Route only when it agrees with the canonical stored identity.
  const cachedUid = onlineBackend.session?.uid;
  const canonicalUid = verifiedEmailBetaAuth.readSessionIdentity()?.uid;
  return typeof cachedUid === 'string' && cachedUid.length > 0 && cachedUid === cachedUid.trim()
    && cachedUid === canonicalUid ? cachedUid : '';
}

function recipientMatchesActiveSession(intent: NativeNotificationIntent) {
  return canRouteNativeNotification(
    intent.recipient_uid,
    activeRecipientUid(),
    useAppStore.getState().user.id,
  );
}

// A recipient UID in a push payload does not authorize its chat target.
// Account switches can leave a stale chat object in memory until hydration.
function hasOwnedChat(chatId: string, uid: string) {
  if (!chatId || !uid) return false;
  return useAppStore.getState().chats.some((chat) =>
    chat.id === chatId && (chat.comprador_id === uid || chat.vendedor_id === uid));
}

function route(intent: NativeNotificationIntent, markRead = true) {
  if (!recipientMatchesActiveSession(intent)) return false;
  const state = useAppStore.getState();
  if (markRead && intent.source === 'action' && intent.notification_id) {
    // Merely receiving a push is not reading it. On a shared device, a
    // chat-less cached notification may belong to a previous account:
    // defer its read receipt until an owner-verified snapshot proves it.
    const cached = state.notifications.find((item) => item.id === intent.notification_id);
    // An absent cache entry has no proved owner. Wait for the authenticated
    // notification snapshot instead of sending a premature remote read.
    if (cached?.chat_id && hasOwnedChat(cached.chat_id, state.user.id)) {
      state.markNotificationRead(intent.notification_id);
    }
  }
  if (intent.source !== 'action') return true;

  if (intent.chat_id) {
    if (!hasOwnedChat(intent.chat_id, state.user.id)) {
      // Only show the Inbox until the online snapshot proves membership.
      state.setActiveTab('inbox');
      return false;
    }
    state.openChat(intent.chat_id);
    return true;
  }
  if (intent.listing_id) {
    state.setActiveTab('feed');
    // Even a cached "approved" listing can have been remoderated since its
    // last refresh. Never show it on a push tap before a trusted snapshot.
    if (markRead) return false;
    state.openProduct(intent.listing_id);
    return useAppStore.getState().selectedProductId === intent.listing_id;
  }
  if (intent.transaction_id) {
    const chat = state.chats.find((item: any) => item.transaction_id === intent.transaction_id);
    if (chat && hasOwnedChat(chat.id, state.user.id)) {
      state.openChat(chat.id);
      return true;
    }
    // On a cold start the store can be empty when Android delivers the tap.
    // Keep an immediate safe Inbox fallback, then retry the exact target once
    // the authoritative online snapshot has hydrated below.
    state.setActiveTab('inbox');
    return false;
  }
  if (intent.saved_search_id) {
    state.setActiveTab('feed');
    return true;
  }
  state.setActiveTab(intent.kind === 'new_message' || intent.kind === 'offer_received' || intent.kind === 'counter_offer' ? 'inbox' : 'feed');
  return true;
}

export function installNativeNotificationRouter() {
  if (installed || typeof window === 'undefined' || !nationalSchemaEnabled()) return;
  installed = true;
  window.addEventListener(NATIVE_NOTIFICATION_EVENT, ((event: CustomEvent<NativeNotificationIntent>) => {
    const intent = event.detail || { source: 'received' };
    if (!recipientMatchesActiveSession(intent)) return;
    const expectedUid = intent.recipient_uid || '';
    const expectedSessionGeneration = verifiedEmailBetaAuth.sessionGeneration();
    const expectedCanonicalSession = verifiedEmailBetaAuth.readSessionIdentity();
    if (!expectedCanonicalSession || expectedCanonicalSession.uid !== expectedUid) return;
    const snapshotRequest = ++latestNotificationSnapshotRequest;
    const cachedBeforeRoute = useAppStore.getState().notifications.find(
      (item) => item.id === intent.notification_id,
    );
    const cachedChatReadAlreadyIssued = intent.source === 'action'
      && Boolean(intent.notification_id)
      && Boolean(cachedBeforeRoute?.chat_id)
      && hasOwnedChat(String(cachedBeforeRoute?.chat_id || ''), expectedUid);
    const exactTargetResolved = route(intent);
    void onlineBackend.loadSnapshot().then((snapshot) => {
      // Two same-account push requests can resolve out of order. Never let
      // an older snapshot restore stale moderation, chat or notification data.
      if (snapshotRequest !== latestNotificationSnapshotRequest) return;
      // An A-owned request can settle after A logs out and B signs in.
      // Never hydrate or retry a target if the verified identity has changed.
      const store = useAppStore.getState();
      // UID checks alone are insufficient for logout -> login of the same UID.
      if (verifiedEmailBetaAuth.sessionGeneration() !== expectedSessionGeneration) return;
      const currentCanonicalSession = verifiedEmailBetaAuth.readSessionIdentity();
      // The phone-password path does not increment the email-beta generation.
      // Refresh-token ownership changes across logout/relogin of the same UID.
      if (!currentCanonicalSession
        || currentCanonicalSession.uid !== expectedCanonicalSession.uid
        || currentCanonicalSession.refreshToken !== expectedCanonicalSession.refreshToken) return;
      if (!canApplyNativeNotificationSnapshot(
        expectedUid, activeRecipientUid(), store.user.id, snapshot.user.id,
      )) return;
      store.hydrateOnline(snapshot);
      // The snapshot must prove notification ownership before a previously
      // unseen ID can trigger a remote read. For chats, also prove membership
      // from the newly hydrated owner-scoped chat list.
      if (!cachedChatReadAlreadyIssued
        && intent.source === 'action' && intent.notification_id
        && Array.isArray(snapshot.notifications)
        && snapshot.notifications.some((item) =>
          item.id === intent.notification_id
          && (!item.chat_id || hasOwnedChat(item.chat_id, expectedUid)))) {
        useAppStore.getState().markNotificationRead(intent.notification_id);
      }
      if (!exactTargetResolved && intent.source === 'action'
        && (intent.chat_id || intent.transaction_id || intent.listing_id)) route(intent, false);
    }).catch(() => undefined);
  }) as EventListener);
}

installNativeNotificationRouter();
