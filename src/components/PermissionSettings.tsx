import { useEffect, useState, type ComponentType } from 'react';
import { Bell, Camera, CheckCircle2, MapPin, Mic, ShieldCheck, TriangleAlert } from 'lucide-react';
import {
  PERMISSION_PRIVACY_COPY,
  queryCapabilityPermission,
  requestCapabilityPermission,
  type CapabilityPermission,
  type PermissionState091,
} from '../lib/permissionCenter091';
import { nativePushRegistrationHealth, type PushRegistrationReason } from '../services/nativeFirebaseSecurity';
import NotificationPreferenceSettings from './NotificationPreferenceSettings';

type PermissionCard = {
  id: CapabilityPermission;
  label: string;
  hint: string;
  icon: ComponentType<{ className?: string }>;
};

const PERMISSIONS: PermissionCard[] = [
  { id: 'location', label: 'Ubicación aproximada', hint: 'Cerca de ti · 5, 10, 25 y 50 km', icon: MapPin },
  { id: 'camera', label: 'Cámara y galería', hint: 'Selector seguro de Android al publicar', icon: Camera },
  { id: 'microphone', label: 'Micrófono', hint: 'Dictado por voz con Topi', icon: Mic },
  { id: 'notifications', label: 'Notificaciones', hint: 'Mensajes y actividad importante', icon: Bell },
];

function stateLabel(id: CapabilityPermission, state: PermissionState091) {
  if (id === 'camera' && state === 'granted') return 'Disponible';
  if (state === 'granted') return 'Activo';
  if (state === 'prompt') return 'Listo para activar';
  if (state === 'denied') return 'Bloqueado';
  if (state === 'unsupported') return 'No disponible';
  return 'Sin comprobar';
}

function pushReasonCopy(reason: PushRegistrationReason | null) {
  if (reason === 'user-opted-out') return 'No hay autorización local activa para registrar push en esta cuenta. Si deseas recibir notificaciones, toca Activar push.';
  if (reason === 'preference-storage-unavailable') return 'No se pudo guardar tu preferencia de notificaciones de forma segura.';
  if (reason === 'push-app-check-unavailable') return 'App Check no está disponible; TuTop no registrará notificaciones hasta comprobarlo.';
  if (reason === 'firebase-config-rejected') return 'Firebase rechazó la configuración nativa de esta instalación.';
  if (reason === 'network-failure') return 'No hubo conexión suficiente para registrar notificaciones.';
  if (reason === 'server-registration-failed') return 'El teléfono obtuvo token, pero TuTop no pudo asociarlo a esta cuenta.';
  if (reason === 'plugin-unavailable') return 'El módulo nativo de notificaciones no está disponible.';
  if (reason === 'token-empty' || reason === 'token-registration-failed') return 'Android/Firebase no devolvió un token utilizable.';
  return 'El permiso está activo, pero el token FCM sigue pendiente.';
}

function actionLabel(id: CapabilityPermission, state: PermissionState091, busy: boolean, pushRegistered?: boolean | null, pushReason?: PushRegistrationReason | null) {
  if (busy) return 'Comprobando…';
  if (id === 'camera' && state === 'granted') return 'Verificar';
  if (id === 'notifications' && state === 'granted' && pushReason === 'user-opted-out') return 'Activar push';
  if (id === 'notifications' && state === 'granted' && pushRegistered === false) return 'Reintentar';
  return state === 'granted' ? 'Comprobar' : 'Activar';
}

export default function PermissionSettings() {
  const [states, setStates] = useState<Record<CapabilityPermission, PermissionState091>>({
    location: 'unknown', camera: 'unknown', microphone: 'unknown', notifications: 'unknown',
  });
  const [busy, setBusy] = useState<CapabilityPermission | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [pushTokenRegistered, setPushTokenRegistered] = useState<boolean | null>(null);
  const [pushOwnershipPending, setPushOwnershipPending] = useState(false);
  const [pushRegistrationReason, setPushRegistrationReason] = useState<PushRegistrationReason | null>(null);

  const refresh = async () => {
    const [entries, pushHealth] = await Promise.all([
      Promise.all(PERMISSIONS.map(async ({ id }) => [id, await queryCapabilityPermission(id)] as const)),
      nativePushRegistrationHealth().catch(() => null),
    ]);
    setStates(Object.fromEntries(entries) as Record<CapabilityPermission, PermissionState091>);
    setPushTokenRegistered(pushHealth?.permission === 'granted' ? pushHealth.tokenRegistered : null);
    setPushOwnershipPending(Boolean(pushHealth?.ownershipReconciliationPending));
    setPushRegistrationReason(pushHealth?.reason || null);
  };

  useEffect(() => {
    let active = true;
    const update = () => {
      Promise.all([
        Promise.all(PERMISSIONS.map(async ({ id }) => [id, await queryCapabilityPermission(id)] as const)),
        nativePushRegistrationHealth().catch(() => null),
      ]).then(([entries, pushHealth]) => {
        if (!active) return;
        setStates(Object.fromEntries(entries) as Record<CapabilityPermission, PermissionState091>);
        setPushTokenRegistered(pushHealth?.permission === 'granted' ? pushHealth.tokenRegistered : null);
        setPushOwnershipPending(Boolean(pushHealth?.ownershipReconciliationPending));
    setPushRegistrationReason(pushHealth?.reason || null);
      }).catch(() => undefined);
    };
    update();
    const onVisible = () => { if (document.visibilityState === 'visible') update(); };
    window.addEventListener('focus', update);
    window.addEventListener('online', update);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      active = false;
      window.removeEventListener('focus', update);
      window.removeEventListener('online', update);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  const request = async (id: CapabilityPermission) => {
    setBusy(id);
    setNote(null);
    try {
      const requested = await requestCapabilityPermission(id);
      const queried = await queryCapabilityPermission(id).catch(() => requested);
      const result = queried === 'unknown' ? requested : queried;
      setStates((current) => ({ ...current, [id]: result }));
      if (id === 'notifications' && result === 'granted') {
        const health = await nativePushRegistrationHealth().catch(() => null);
        const registered = health?.permission === 'granted' ? health.tokenRegistered : false;
        const ownershipPending = Boolean(health?.ownershipReconciliationPending);
        setPushTokenRegistered(registered);
        setPushOwnershipPending(ownershipPending);
        setPushRegistrationReason(health?.reason || null);
        setNote(ownershipPending
          ? 'Permiso Android activo, pero TuTop está invalidando un token que pertenecía a la cuenta anterior. No registrará ese mismo token para esta cuenta hasta completar la reconciliación.'
          : registered
            ? 'Permiso Android activo y token FCM registrado para esta cuenta. La entrega real se confirma sólo cuando llegue y se abra una notificación de prueba.'
            : health?.reason === 'user-opted-out'
              ? pushReasonCopy(health.reason)
              : `${pushReasonCopy(health?.reason || null)} Puedes tocar “Reintentar” después de recuperar conexión o corregir la configuración.`);
      } else if (id === 'camera' && result === 'granted') {
        setNote('Cámara/galería disponible. La prueba real se hace desde Publicar: toca Cámara o Galería y Android abrirá su selector del sistema.');
      } else if (id === 'location' && result !== 'granted') {
        setNote('Si Android ya mostró el permiso pero sigue sin ubicación, comprueba que los servicios de ubicación del teléfono estén encendidos y vuelve a intentar.');
      } else if (result === 'denied') {
        setNote('Android tiene este permiso bloqueado. Puedes cambiarlo desde los ajustes de la aplicación.');
      }
    } catch {
      if (id === 'notifications') {
        const health = await nativePushRegistrationHealth().catch(() => null);
        setPushTokenRegistered(health?.permission === 'granted' ? health.tokenRegistered : false);
        setPushOwnershipPending(Boolean(health?.ownershipReconciliationPending));
        setPushRegistrationReason(health?.reason || 'token-registration-failed');
        setNote(pushReasonCopy(health?.reason || 'token-registration-failed'));
      } else {
        setNote('No pudimos completar esta comprobación. Inténtalo de nuevo.');
      }
    } finally { setBusy(null); }
  };

  return (
    <section className="page-pad mt-4 pb-2" aria-labelledby="permissions-title">
      <div className="appearance-card overflow-hidden rounded-[26px] border p-4">
        <div className="flex items-start gap-3">
          <div className="grid h-10 w-10 shrink-0 place-items-center rounded-2xl bg-violet-500/10 text-violet-300"><ShieldCheck className="h-5 w-5" /></div>
          <div className="min-w-0 flex-1">
            <p className="eyebrow">PERMISOS Y CAPACIDADES</p>
            <h2 id="permissions-title" className="mt-1 text-sm font-black">Comprueba lo que realmente puede usar TuTop</h2>
            <p className="mt-1 text-[9px] leading-4 text-slate-500">No todo funciona como un permiso clásico: cámara y galería usan el selector seguro de Android, mientras ubicación, micrófono y notificaciones sí tienen estados de permiso.</p>
          </div>
        </div>

        <div className="mt-4 space-y-2">
          {PERMISSIONS.map(({ id, label, hint, icon: Icon }) => {
            const state = states[id];
            const active = state === 'granted';
            const blocked = state === 'denied';
            return (
              <div key={id} className="rounded-2xl border border-white/[0.06] bg-white/[0.025] p-3">
                <div className="flex items-center gap-3">
                  <div className={`grid h-10 w-10 shrink-0 place-items-center rounded-xl ${active ? 'bg-emerald-500/10 text-emerald-400' : blocked ? 'bg-rose-500/10 text-rose-300' : 'bg-violet-500/10 text-violet-300'}`}><Icon className="h-[18px] w-[18px]" /></div>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <strong className="text-[11px]">{label}</strong>
                      <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[8px] font-black ${active ? 'bg-emerald-500/10 text-emerald-400' : blocked ? 'bg-rose-500/10 text-rose-300' : 'bg-violet-500/10 text-violet-300'}`}>
                        {active ? <CheckCircle2 className="h-2.5 w-2.5" /> : blocked ? <TriangleAlert className="h-2.5 w-2.5" /> : null}{id === 'notifications' && state === 'granted'
                          ? (pushOwnershipPending ? 'Reconciliando cuenta' : pushTokenRegistered ? 'Permiso + token' : 'Token pendiente')
                          : stateLabel(id, state)}
                      </span>
                    </div>
                    <p className="mt-0.5 text-[9px] text-slate-500">{hint}</p>
                  </div>
                  <button type="button" disabled={busy !== null} onClick={() => void request(id)} className="rounded-xl bg-violet-600 px-3 py-2 text-[9px] font-black text-white disabled:opacity-50">
                    {actionLabel(id, state, busy === id, id === 'notifications' ? pushTokenRegistered : null, id === 'notifications' ? pushRegistrationReason : null)}
                  </button>
                </div>
                <p className="mt-2 text-[8px] leading-4 text-slate-600">{PERMISSION_PRIVACY_COPY[id]}</p>
                {id === 'notifications' && state === 'granted' && <p className="mt-1 text-[8px] leading-4 text-slate-500">Token FCM: <strong className={pushTokenRegistered ? 'text-emerald-300' : 'text-amber-300'}>{pushOwnershipPending ? 'reconciliando cuenta anterior' : pushTokenRegistered ? 'registrado' : pushRegistrationReason ? pushReasonCopy(pushRegistrationReason) : 'pendiente de registro'}</strong> · entrega/tap todavía requiere prueba E2E real.</p>}
              </div>
            );
          })}
        </div>
        {note && <div className="mt-3 rounded-xl border border-violet-300/10 bg-violet-500/[0.05] px-3 py-2 text-[9px] leading-4 text-violet-100/80">{note}</div>}
        <button type="button" onClick={() => void refresh()} className="mt-3 w-full rounded-xl border border-white/[0.06] bg-white/[0.03] py-2.5 text-[9px] font-black text-slate-300">Actualizar estados</button>
      </div>
      <NotificationPreferenceSettings />
    </section>
  );
}
