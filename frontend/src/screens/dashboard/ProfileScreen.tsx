// P1–P10 Cuenta del Comercio (Kuota App v2 · APK-061, APK-062, P3 boletas automáticas).
// Sin datos demo ni secciones de crédito (aKuotas / Salud del negocio).
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { m, AnimatePresence } from 'framer-motion';
import {
  AlertTriangle,
  ArrowLeft,
  BadgeCheck,
  BatteryCharging,
  Bell,
  BellRing,
  BookOpen,
  Camera,
  ChevronRight,
  Clock,
  Compass,
  Download,
  ExternalLink,
  FileText,
  Fingerprint,
  Gauge,
  KeyRound,
  Landmark,
  LayoutGrid,
  Lock,
  LogOut,
  Monitor,
  Moon,
  Radio,
  Receipt,
  Send,
  Shield,
  ShoppingBag,
  Smartphone,
  Store,
  Sun,
  Trash2,
  Users,
  X
} from 'lucide-react';
import { api, getMerchantId } from '../../api/client';
import { Capacitor } from '@capacitor/core';
import { isCancelled, promptPin } from '../../api/payments';
import { v2Api } from '../../api/v2';
import { useToast } from '../../components/toast-context';
import { hasSupportWhatsApp, supportDisplay, whatsappLink } from '../../config/support';
import { readSwr, writeSwr } from '../../lib/swrCache';
import { KuotaBiometric } from '../../plugins/kuotaBiometric';
import { KuotaNotifications } from '../../plugins/kuotaNotifications';
import {
  isHeadsUpEnabled,
  isNotificationSoundEnabled
} from '../../services/notificationAlerts';
import { exportOrShareTextFile } from '../../plugins/kuotaFiles';
import {
  ProfileFormalidadModal,
  ProfileInvoicesModal,
  ProfileSettlementModal,
  ProfileSubscriptionsModal
} from '../../components/ProfileBillingModals';
import { ProfileNotificationsModal } from '../../components/ProfileNotificationsModal';
import { BiometricSetupSheet } from '../../components/BiometricSetupSheet';
import {
  getAutoLockMinutes,
  getThemePreference,
  isBiometricEnabled,
  setAutoLockMinutes,
  setBiometricEnabled,
  setThemePreference,
  type AutoLockMinutes,
  type ThemePreference
} from '../../services/appSettings';
import { forgetBiometric } from '../../services/biometricPin';
import {
  disableListener,
  enableListener,
  listenerStatus,
  onListenerChange,
  openBatteryGuideSettings,
  openRestrictedSettingsGuide,
  refreshListener,
  type ListenerStatus
} from '../../services/paymentListener';
import { useDialog } from '../../hooks/useDialog';
import { Avatar } from '../../components/Avatar';
import { PhotoSourceSheet } from '../../components/PhotoSourceSheet';
import { ProfileFaqModal } from '../../components/ProfileFaqModal';
import { ProfileTeamModal } from '../../components/ProfileTeamModal';
import { ProfileKycModal } from '../../components/ProfileKycModal';
import { ComplaintsBookModal } from '../../components/ComplaintsBookModal';
import { LegalDocumentModal, type LegalDocTab } from '../../components/LegalDocumentModal';
import { ChangePinPanel, DevicesPanel, LimitsPanel, SecurityActivityPanel } from './PaymentSecurityPanels';

interface ProfileScreenProps {
  onBack: () => void;
  onLogout?: () => void;
  onOpenFormalize?: () => void;
  onOpenProducts?: () => void;
  onOpenCatalog?: () => void;
  onFormalStatusChange?: (formal: boolean) => void;
  onSwitchToBuyer?: () => void | Promise<void>;
  onOpenTour?: () => void;
  onOpenCounter?: () => void;
  initialFocus?: 'validator' | null;
}

const CATEGORY_OPTIONS = [
  { id: 'TEXTILES', label: 'Ropa, textil y confección' },
  { id: 'FOOD', label: 'Bodega y minimarket' },
  { id: 'GASTRONOMY', label: 'Restaurante y cafetería' },
  { id: 'FOOTWEAR', label: 'Calzado y accesorios' },
  { id: 'TECH', label: 'Tecnología y celulares' },
  { id: 'OTHER', label: 'Otro rubro' }
];

const categoryLabel = (raw?: string | null) => {
  if (!raw) return '';
  return CATEGORY_OPTIONS.find((c) => c.id === raw)?.label ?? raw;
};

const normalizeCategoryCode = (raw?: string | null) => {
  if (!raw) return 'TEXTILES';
  const upper = raw.toUpperCase();
  if (CATEGORY_OPTIONS.some((c) => c.id === upper)) return upper;
  const byLabel = CATEGORY_OPTIONS.find((c) => c.label.toLowerCase() === raw.toLowerCase());
  if (byLabel) return byLabel.id;
  if (/bodega|alimento/i.test(raw)) return 'FOOD';
  if (/gastro|restaur|café|cafe/i.test(raw)) return 'GASTRONOMY';
  if (/calzado|cuero/i.test(raw)) return 'FOOTWEAR';
  if (/tecno|celul/i.test(raw)) return 'TECH';
  if (/textil|ropa|confecci/i.test(raw)) return 'TEXTILES';
  return 'OTHER';
};

const formatPePhone = (p?: string | null) => (!p ? '' : p.startsWith('+') ? p : `+51 ${p}`);

export const ProfileScreen: React.FC<ProfileScreenProps> = ({
  onBack,
  onLogout,
  onOpenFormalize,
  onOpenProducts,
  onOpenCatalog,
  onFormalStatusChange,
  onSwitchToBuyer,
  onOpenTour,
  onOpenCounter,
  initialFocus = null
}) => {
  const toast = useToast();
  const [activeModal, setActiveModal] = useState<string | null>(null);
  const [complaintsOpen, setComplaintsOpen] = useState(false);
  const [legalTab, setLegalTab] = useState<LegalDocTab | null>(null);
  const validatorSectionRef = useRef<HTMLDivElement>(null);

  // Datos reales del comercio (/merchants/me/account-profile)
  const [profile, setProfile] = useState<any>(null);
  const [businessName, setBusinessName] = useState('');
  const [category, setCategory] = useState('TEXTILES');
  const [zone, setZone] = useState('');
  const [address, setAddress] = useState('');
  const [district, setDistrict] = useState('');
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [photoSheet, setPhotoSheet] = useState(false);

  // P3 · Facturación para boletas automáticas y OSE SUNAT (solo formal)
  const [billingSeries, setBillingSeries] = useState('B001');
  const [billingEmail, setBillingEmail] = useState('');
  const [billingEnabled, setBillingEnabled] = useState(true);
  const [oseProvider, setOseProvider] = useState('NUBEFACT');
  const [oseApiUrl, setOseApiUrl] = useState('');
  const [oseApiToken, setOseApiToken] = useState('');
  const [oseConfigured, setOseConfigured] = useState(false);
  const [oseMerchantOwn, setOseMerchantOwn] = useState(false);

  // P4 / P5 · Suscripciones, facturas de Kuota, Equipo Pro (APK-025) y FAQ remota (APK-066)
  const [subscriptions, setSubscriptions] = useState<any[]>([]);
  const [kuotaInvoices, setKuotaInvoices] = useState<any[]>([]);
  const [teamData, setTeamData] = useState<{ plan: string; max_users: number; can_invite: boolean; members: any[] } | null>(null);
  const [remoteFaq, setRemoteFaq] = useState<Array<{ id: string; question: string; answer: string }>>([]);

  // P6 · Cuenta de abono (solo formal; confirma con teclado seguro A7)
  const [bank, setBank] = useState('BCP');
  const [accountType, setAccountType] = useState('Ahorros Soles');
  const [cci, setCci] = useState('');

  // P7 · Validador Yape y Plin + estado WorkManager en segundo plano
  const [listenerState, setListenerState] = useState<ListenerStatus>(listenerStatus());
  const isListenerActive = listenerState === 'ACTIVE';
  const [bgSyncStatus, setBgSyncStatus] = useState<{ active: boolean; syncedCount: number } | null>(null);

  // P8 · Huella biométrica + v4.1 bloqueo automático y tema OLED
  const [biometricEnabled, setBiometricOn] = useState<boolean>(isBiometricEnabled());
  const [bioSheet, setBioSheet] = useState(false);
  const [autoLockMin, setAutoLockMin] = useState<AutoLockMinutes>(() => getAutoLockMinutes());
  const [themePref, setThemePref] = useState<ThemePreference>(() => getThemePreference());

  // P10 · Canales de notificaciones + sonido, emergentes y Yape Parlante (voz)
  const [pushEnabled, setPushEnabled] = useState(true);
  const [workshopReminder, setWorkshopReminder] = useState(true);
  const [headsUpOn, setHeadsUpOn] = useState<boolean>(() => isHeadsUpEnabled());
  const [soundOn, setSoundOn] = useState<boolean>(() => isNotificationSoundEnabled());
  const [voiceOn, setVoiceOn] = useState<boolean>(true);
  const [androidPostGranted, setAndroidPostGranted] = useState<boolean>(true);
  const [channels, setChannels] = useState({
    validated_payments: true,
    pos: true,
    agent: true,
    settlements: true,
    product_news: true
  });

  // Eliminación / Portabilidad de cuenta ARCO (APK-062 + v4.2 Ley 29733)
  const [deleteReason, setDeleteReason] = useState('');
  const [exportingArco, setExportingArco] = useState(false);
  const [busy, setBusy] = useState(false);

  const showToast = useCallback((msg: string, tone: 'success' | 'error' | 'info' = 'info') => {
    if (tone === 'error') toast.error(msg);
    else if (tone === 'success') toast.success(msg);
    else toast.info(msg);
  }, [toast]);

  const applyProfile = useCallback(
    (p: any) => {
      setProfile(p);
      setBusinessName(p.business_name || '');
      setCategory(normalizeCategoryCode(p.category));
      setZone(p.zone || '');
      setAddress(p.address || '');
      setDistrict(p.district || '');
      setAvatarUrl(p.avatar_url ?? null);
      setBillingSeries(p.billing?.series || 'B001');
      setBillingEmail(p.billing?.email || '');
      setBillingEnabled(p.billing?.enabled !== false);
      if (p.settlement_account?.bank) setBank(p.settlement_account.bank);
      if (p.settlement_account?.account_type) setAccountType(p.settlement_account.account_type);
      onFormalStatusChange?.(Boolean(p.is_formal));
    },
    [onFormalStatusChange]
  );

  const loadProfile = useCallback(async () => {
    try {
      const p: any = await v2Api.getAccountProfile();
      applyProfile(p);
    } catch {
      /* fallback silencioso */
    }
  }, [applyProfile]);

  useEffect(() => {
    let alive = true;
    const sc = getMerchantId() || 'anon';
    const cached = readSwr<any>('account_profile', sc);
    const cacheTimer = cached ? window.setTimeout(() => { if (alive) applyProfile(cached); }, 0) : undefined;
    v2Api
      .getAccountProfile()
      .then((p: any) => {
        if (alive) {
          applyProfile(p);
          writeSwr('account_profile', p, sc);
        }
      })
      .catch(() => {});
    if (Capacitor.isNativePlatform()) {
      KuotaNotifications.getBackgroundSyncStatus()
        .then((s) => {
          if (alive) setBgSyncStatus({ active: Boolean(s?.active), syncedCount: Number(s?.syncedCount || 0) });
        })
        .catch(() => {});
    }
    return () => {
      if (cacheTimer) clearTimeout(cacheTimer);
      alive = false;
    };
  }, [applyProfile]);

  useEffect(() => {
    void refreshListener().then(setListenerState);
    return onListenerChange(() => setListenerState(listenerStatus()));
  }, []);

  useEffect(() => {
    if (!isBiometricEnabled()) return;
    KuotaBiometric.status()
      .then((st) => {
        if ((!st.hasSigningKey && !st.registered) || st.invalidated) {
          void forgetBiometric();
          setBiometricOn(false);
          showToast(
            st.invalidated
              ? 'Cambiaron las huellas del teléfono: las llaves anteriores se invalidaron. Vuelve a vincular tu huella.'
              : 'Vincula tu huella en Kuota para ingresar con tu chip seguro.'
          );
        }
      })
      .catch(() => {});
  }, [showToast]);

  useEffect(() => {
    if (activeModal === 'modal-subs') {
      v2Api.getSubscriptions().then((r) => setSubscriptions(r.data ?? [])).catch(() => setSubscriptions([]));
    } else if (activeModal === 'modal-invoices') {
      v2Api.getKuotaInvoices().then((r) => setKuotaInvoices(r.items ?? [])).catch(() => setKuotaInvoices([]));
    } else if (activeModal === 'modal-notif-prefs') {
      KuotaNotifications.getVoiceAnnouncement()
        .then((r) => setVoiceOn(Boolean(r?.enabled)))
        .catch(() => {});
      if (Capacitor.isNativePlatform()) {
        KuotaNotifications.checkPostPermission()
          .then((r) => setAndroidPostGranted(Boolean(r?.granted)))
          .catch(() => {});
      }
      api
        .getNotificationPreferences()
        .then((s: any) => {
          setPushEnabled(Boolean(s.push_enabled));
          if (typeof s.workshop_reminder === 'boolean') setWorkshopReminder(s.workshop_reminder);
          if (s.channels) setChannels((prev) => ({ ...prev, ...s.channels }));
        })
        .catch(() => {});
    } else if (activeModal === 'modal-team') {
      v2Api.getTeam().then(setTeamData).catch(() => setTeamData(null));
    } else if (activeModal === 'modal-faq') {
      v2Api.getFaq().then((r) => setRemoteFaq(r.items ?? [])).catch(() => {});
    }
  }, [activeModal]);

  const isFormal = Boolean(profile?.is_formal);
  const listenerLabel = {
    ACTIVE: 'Activo',
    OFF: 'Inactivo',
    NO_PERMISSION: 'Sin permiso',
    UNSUPPORTED: 'Solo Android'
  }[listenerState];

  const toggleBiometric = async () => {
    if (biometricEnabled) {
      await forgetBiometric();
      setBiometricOn(false);
      showToast('Huella desvinculada del teléfono y llave pública revocada.');
      return;
    }
    setBioSheet(true);
  };

  const toggleListener = async () => {
    if (listenerState === 'UNSUPPORTED') {
      showToast('El validador automático funciona en la app Android.');
      return;
    }
    if (isListenerActive) {
      setActiveModal('modal-listener-alert');
      return;
    }
    const r = await enableListener();
    setListenerState(listenerStatus());
    showToast(
      r === 'ACTIVE'
        ? 'Validador Yape y Plin activado.'
        : 'En Ajustes, activa "Kuota" en Acceso a notificaciones y vuelve a la app.'
    );
  };

  useEffect(() => {
    if (initialFocus === 'validator' && validatorSectionRef.current) {
      validatorSectionRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [initialFocus]);

  const handleCroppedPhoto = async (dataUrl: string) => {
    setAvatarBusy(true);
    try {
      const r = await api.setAvatar(dataUrl);
      setAvatarUrl(r.avatar_url);
      showToast('Foto del negocio actualizada.', 'success');
    } catch (err: any) {
      showToast(err?.message || 'No pudimos guardar la foto.', 'error');
    } finally {
      setAvatarBusy(false);
    }
  };

  const removePhoto = async () => {
    setAvatarBusy(true);
    try {
      await api.removeAvatar();
      setAvatarUrl(null);
      showToast('Quitaste tu foto.');
    } catch (err: any) {
      showToast(err?.message || 'No pudimos quitar la foto.');
    } finally {
      setAvatarBusy(false);
    }
  };

  const saveBusiness = async () => {
    setBusy(true);
    try {
      await v2Api.updateBusiness({
        business_name: businessName.trim(),
        category,
        zone: zone.trim(),
        address: address.trim(),
        district: district.trim()
      });
      await loadProfile();
      showToast('Datos del negocio actualizados.');
      setActiveModal(null);
    } catch (e: any) {
      showToast(e?.message || 'No pudimos guardar los datos.');
    } finally {
      setBusy(false);
    }
  };

  const loadBillingConfig = async () => {
    try {
      const b = await v2Api.getBilling();
      setBillingSeries(b.billing_series || 'B001');
      setBillingEmail(b.billing_email || '');
      setBillingEnabled(b.billing_enabled !== false);
      setOseProvider(b.ose_provider || 'NUBEFACT');
      setOseApiUrl(b.ose_api_url || '');
      setOseApiToken('');
      setOseConfigured(Boolean(b.ose_configured));
      setOseMerchantOwn(Boolean(b.ose_merchant_own));
    } catch {
      /* mantener valores actuales */
    }
  };

  const saveBilling = async () => {
    setBusy(true);
    try {
      const payload: Parameters<typeof v2Api.updateBilling>[0] = {
        billing_series: billingSeries.trim().toUpperCase() || 'B001',
        billing_email: billingEmail.trim(),
        billing_enabled: billingEnabled
      };
      if (oseApiUrl.trim() || oseApiToken.trim()) {
        payload.ose_provider = oseProvider;
        payload.ose_api_url = oseApiUrl.trim();
        if (oseApiToken.trim()) payload.ose_api_token = oseApiToken.trim();
      }
      await v2Api.updateBilling(payload);
      await loadProfile();
      await loadBillingConfig();
      showToast('Datos de facturación guardados.');
      setActiveModal(null);
    } catch (e: any) {
      showToast(e?.message || 'No pudimos guardar tu facturación.');
    } finally {
      setBusy(false);
    }
  };

  const clearOwnOse = async () => {
    setBusy(true);
    try {
      await v2Api.updateBilling({
        billing_series: billingSeries.trim().toUpperCase() || 'B001',
        billing_email: billingEmail.trim(),
        billing_enabled: billingEnabled,
        clear_ose: true
      });
      await loadBillingConfig();
      showToast('OSE propio desconectado.');
    } catch (e: any) {
      showToast(e?.message || 'No pudimos desconectar el OSE.');
    } finally {
      setBusy(false);
    }
  };

  const saveSettlement = async () => {
    const cleanCci = cci.replace(/\D/g, '');
    if (cleanCci.length !== 20) {
      showToast('Ingresa un CCI válido de 20 dígitos.', 'error');
      return;
    }
    setBusy(true);
    let savedMsg = 'Cuenta de abono actualizada.';
    try {
      await promptPin({
        title: 'Cambiar cuenta de abono',
        kind: 'action',
        summary: `${bank} (${accountType}) · CCI •••• ${cleanCci.slice(-4)}`,
        verify: async (pin) => {
          const res = await v2Api.updateSettlementAccount({
            bank,
            account_type: accountType,
            cci: cleanCci,
            pin
          });
          if (res.message) savedMsg = res.message;
        }
      });
      setCci('');
      await loadProfile();
      showToast(savedMsg, 'success');
      setActiveModal(null);
    } catch (e: any) {
      if (!isCancelled(e)) {
        showToast(e?.message || 'No pudimos actualizar tu cuenta de abono.', 'error');
      }
    } finally {
      setBusy(false);
    }
  };

  const cancelPendingSettlementChange = async () => {
    setBusy(true);
    try {
      await v2Api.cancelPendingSettlement();
      await loadProfile();
      showToast('Cambio de cuenta pendiente cancelado.');
    } catch (e: any) {
      showToast(e?.message || 'No pudimos cancelar el cambio pendiente.');
    } finally {
      setBusy(false);
    }
  };

  const saveNotifChannels = async () => {
    setBusy(true);
    try {
      await v2Api.saveNotificationChannels({
        push_enabled: pushEnabled,
        workshop_reminder: workshopReminder,
        channels
      });
      showToast('Preferencias de notificaciones guardadas.');
      setActiveModal(null);
    } catch (e: any) {
      showToast(e?.message || 'No pudimos guardar tus notificaciones.');
    } finally {
      setBusy(false);
    }
  };

  const handleExportArcoData = async () => {
    setExportingArco(true);
    try {
      const data = await v2Api.exportArcoData();
      const filename = typeof data?.filename === 'string' ? data.filename : 'kuota-datos-ley29733.json';
      await exportOrShareTextFile({
        filename,
        content: JSON.stringify(data, null, 2),
        mimeType: 'application/json',
        title: 'Exportar mis datos Kuota (Ley 29733)'
      });
      showToast(
        Capacitor.isNativePlatform()
          ? 'Copia de tus datos lista para guardar o compartir.'
          : 'Copia de tus datos (Ley 29733) descargada.',
        'success'
      );
    } catch (e: any) {
      showToast(e?.message || 'No pudimos preparar la exportación de tus datos.', 'error');
    } finally {
      setExportingArco(false);
    }
  };

  const handleCancelSubscription = async (subId: string) => {
    setBusy(true);
    try {
      await v2Api.cancelSubscription(subId);
      const next = await v2Api.getSubscriptions();
      setSubscriptions(next.data ?? []);
      showToast('Suscripción cancelada.', 'info');
    } catch (e: any) {
      showToast(e?.message || 'No pudimos cancelar la suscripción.', 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteAccount = async () => {
    setBusy(true);
    try {
      const res = await v2Api.requestAccountDeletion(deleteReason.trim() || 'USER_REQUESTED');
      showToast(res.retention_note || 'Solicitud de eliminación registrada.');
      setActiveModal(null);
      onLogout?.();
    } catch (e: any) {
      showToast(e?.message || 'No pudimos procesar la solicitud.');
    } finally {
      setBusy(false);
    }
  };

  const closeModal = () => setActiveModal(null);
  const modalRef = useRef<HTMLDivElement>(null);
  useDialog(modalRef, closeModal, { enabled: !!activeModal });

  return (
    <div className="flex-1 flex flex-col bg-[#f9f9ff] text-[#151c27] relative pb-10">
      {bioSheet && (
        <BiometricSetupSheet
          onClose={() => setBioSheet(false)}
          onRegistered={() => {
            setBiometricEnabled(true);
            setBiometricOn(true);
            setBioSheet(false);
            showToast('Huella registrada.');
          }}
        />
      )}
      {photoSheet && (
        <PhotoSourceSheet
          hasPhoto={!!avatarUrl}
          title="Foto del negocio"
          onCropped={handleCroppedPhoto}
          onRemove={() => void removePhoto()}
          onClose={() => setPhotoSheet(false)}
        />
      )}

      {/* Top Header */}
      <div className="sticky top-0 z-30 bg-[#f9f9ff]/95 backdrop-blur-md border-b border-[#e7eefe] px-4 py-3 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onBack}
            className="p-1.5 -ml-1 text-[#00248b] hover:bg-[#e7eefe] rounded-xl transition cursor-pointer"
            aria-label="Volver al inicio"
          >
            <ArrowLeft size={20} />
          </button>
          <h1 className="text-base font-black text-[#0b2545]">Mi cuenta</h1>
        </div>
        <span
          className={`px-2.5 py-0.5 rounded-full text-[10px] font-black ${
            isFormal ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-900'
          }`}
        >
          {isFormal ? `Formal · ${profile?.ruc_masked ?? 'RUC'}` : 'Informal · DNI'}
        </span>
      </div>

      <div className="p-4 space-y-4">
        {/* Encabezado del comercio */}
        <section className="bg-white rounded-3xl p-4 shadow-sm border border-[#e1e8f8] flex items-center gap-3.5">
          <button
            type="button"
            onClick={() => setPhotoSheet(true)}
            disabled={avatarBusy}
            aria-label="Cambiar foto del negocio"
            className="relative group shrink-0 rounded-full cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[#1a3bb0]"
          >
            <Avatar url={avatarUrl} name={businessName} size={60} />
            <span className="absolute -bottom-1 -left-1 w-6 h-6 rounded-full bg-[#1a3bb0] border-2 border-white text-white flex items-center justify-center shadow-sm">
              <Camera size={12} />
            </span>
            {isFormal && (
              <span className="absolute -bottom-1 -right-1 w-5 h-5 rounded-full bg-emerald-600 border-2 border-white text-white flex items-center justify-center shadow-sm">
                <BadgeCheck size={12} />
              </span>
            )}
          </button>
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-black text-[#0b2545] truncate">{businessName || 'Mi comercio'}</h2>
            <p className="text-[11px] text-[#4a5f7e] truncate">
              {[categoryLabel(category), zone || district].filter(Boolean).join(' · ') || 'Completa los datos de tu negocio'}
            </p>
            <div className="flex items-center gap-2 mt-0.5">
              {profile?.phone && <p className="text-[10px] text-[#4a5f7e]">{formatPePhone(profile.phone)}</p>}
              <button
                type="button"
                onClick={() => setPhotoSheet(true)}
                className="text-[10px] font-black text-[#1a3bb0] cursor-pointer"
              >
                {avatarUrl ? 'Editar foto' : '+ Foto'}
              </button>
            </div>
          </div>
        </section>

        {/* Cambio 1-toque a modo Comprador (DESIGN.md tarjeta suave Periwinkle) */}
        {onSwitchToBuyer && (
          <button
            type="button"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await onSwitchToBuyer();
              } finally {
                setBusy(false);
              }
            }}
            className="w-full px-4 py-3.5 rounded-[24px] kuota-card-soft flex items-center justify-between gap-3 text-left cursor-pointer active:scale-[0.99] transition disabled:opacity-60"
          >
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-10 h-10 rounded-full bg-[#1A3BB0] text-[#FFFEFF] flex items-center justify-center shrink-0">
                <ShoppingBag size={18} />
              </div>
              <p className="font-display text-sm font-semibold text-[#0B2545] truncate">Cambiar a «Quiero comprar»</p>
            </div>
            <ChevronRight size={18} className="text-[#0B2545] shrink-0" />
          </button>
        )}

        {/* Grupo 1 · Negocio (DESIGN.md §6.8 lista plana con divisores Lavender) */}
        <section className="kuota-card overflow-hidden">
          <h3 className="font-display text-[13px] font-semibold text-[#4A5F7E] px-4 pt-3.5 pb-1">Negocio</h3>
          <div className="divide-y divide-[#E6EDFD]">
            <button
              type="button"
              onClick={() => setActiveModal('modal-business')}
              className="w-full flex items-center justify-between px-4 py-3.5 hover:bg-[#E6EDFD]/35 transition text-left cursor-pointer"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-10 h-10 rounded-full bg-[#E6EDFD] text-[#0B2545] flex items-center justify-center shrink-0">
                  <Store size={18} strokeWidth={1.9} />
                </div>
                <div className="min-w-0">
                  <p className="font-display text-sm font-semibold text-[#0B2545]">Datos y ubicación</p>
                  <p className="text-xs text-[#4A5F7E] truncate">
                    {address || district || 'Nombre, rubro y dirección'}
                  </p>
                </div>
              </div>
              <ChevronRight size={17} className="text-[#4A5F7E] shrink-0" />
            </button>

            <button
              type="button"
              onClick={() => {
                if (!isFormal) {
                  onOpenFormalize?.();
                } else {
                  setActiveModal('modal-formalidad');
                  void loadBillingConfig();
                }
              }}
              className="w-full flex items-center justify-between px-4 py-3.5 hover:bg-[#E6EDFD]/35 transition text-left cursor-pointer"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-10 h-10 rounded-full bg-[#E6EDFD] text-[#0B2545] flex items-center justify-center shrink-0">
                  <FileText size={18} strokeWidth={1.9} />
                </div>
                <div className="min-w-0">
                  <p className="font-display text-sm font-semibold text-[#0B2545]">
                    {isFormal ? 'Formalidad y boletas' : 'Activar con tu RUC'}
                  </p>
                  <p className="text-xs text-[#4A5F7E] truncate">
                    {isFormal
                      ? `RUC ${profile?.ruc} · Serie ${billingSeries}`
                      : 'KuotaPay (1%) y boletas'}
                  </p>
                </div>
              </div>
              <ChevronRight size={17} className="text-[#4A5F7E] shrink-0" />
            </button>

            {onOpenCatalog && (
              <button
                type="button"
                onClick={onOpenCatalog}
                className="w-full flex items-center justify-between px-4 py-3.5 hover:bg-[#E6EDFD]/35 transition text-left cursor-pointer"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-10 h-10 rounded-full bg-[#1A3BB0] text-[#FFFEFF] flex items-center justify-center shrink-0">
                    <Monitor size={18} strokeWidth={1.9} />
                  </div>
                  <div className="min-w-0">
                    <p className="font-display text-sm font-semibold text-[#0B2545]">Kuota Studio (PC)</p>
                    <p className="text-xs text-[#4A5F7E] truncate">Tienda, catálogo y pedidos</p>
                  </div>
                </div>
                <ExternalLink size={16} className="text-[#1A3BB0] shrink-0" />
              </button>
            )}
          </div>
        </section>

        {/* Grupo 2 · Productos y cobros */}
        <section className="kuota-card overflow-hidden">
          <h3 className="font-display text-[13px] font-semibold text-[#4A5F7E] px-4 pt-3.5 pb-1">Productos y cobros</h3>

          <div className="divide-y divide-[#E6EDFD]">
            <button
              type="button"
              onClick={() => setActiveModal('modal-subs')}
              className="w-full flex items-center justify-between px-4 py-3.5 hover:bg-[#E6EDFD]/35 transition text-left cursor-pointer"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-10 h-10 rounded-full bg-[#E6EDFD] text-[#0B2545] flex items-center justify-center shrink-0">
                  <LayoutGrid size={18} strokeWidth={1.9} />
                </div>
                <div className="min-w-0">
                  <p className="font-display text-sm font-semibold text-[#0B2545]">Productos y planes</p>
                  <p className="text-xs text-[#4A5F7E] truncate">KuotaPay, Agente y suscripciones</p>
                </div>
              </div>
              <ChevronRight size={17} className="text-[#4A5F7E] shrink-0" />
            </button>

            <button
              type="button"
              onClick={() => setActiveModal('modal-invoices')}
              className="w-full flex items-center justify-between px-4 py-3.5 hover:bg-[#E6EDFD]/35 transition text-left cursor-pointer"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-10 h-10 rounded-full bg-[#E6EDFD] text-[#0B2545] flex items-center justify-center shrink-0">
                  <Receipt size={18} strokeWidth={1.9} />
                </div>
                <div className="min-w-0">
                  <p className="font-display text-sm font-semibold text-[#0B2545]">Facturas de Kuota</p>
                  <p className="text-xs text-[#4A5F7E] truncate">Suscripciones y comisiones</p>
                </div>
              </div>
              <ChevronRight size={17} className="text-[#4A5F7E] shrink-0" />
            </button>

            <button
              type="button"
              onClick={() => setActiveModal('modal-team')}
              className="w-full flex items-center justify-between px-4 py-3.5 hover:bg-[#E6EDFD]/35 transition text-left cursor-pointer"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-10 h-10 rounded-full bg-[#E6EDFD] text-[#0B2545] flex items-center justify-center shrink-0">
                  <Users size={18} strokeWidth={1.9} />
                </div>
                <div className="min-w-0">
                  <p className="font-display text-sm font-semibold text-[#0B2545]">Equipo y cajeros</p>
                  <p className="text-xs text-[#4A5F7E] truncate">Hasta 5 roles de caja · Plan Pro</p>
                </div>
              </div>
              <ChevronRight size={17} className="text-[#4A5F7E] shrink-0" />
            </button>

            {/* P6 · Cuenta de abono */}
            <button
              type="button"
              onClick={() => {
                if (!isFormal) {
                  onOpenFormalize?.();
                } else {
                  setActiveModal('modal-settlement');
                }
              }}
              className="w-full flex items-center justify-between px-4 py-3.5 hover:bg-[#E6EDFD]/35 transition text-left cursor-pointer"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-10 h-10 rounded-full bg-[#E6EDFD] text-[#0B2545] flex items-center justify-center shrink-0">
                  <Landmark size={18} strokeWidth={1.9} />
                </div>
                <div className="min-w-0">
                  <p className="font-display text-sm font-semibold text-[#0B2545] flex items-center gap-1.5">
                    Cuenta de abono
                    {!isFormal && <Lock size={12} className="text-[#4A5F7E]" />}
                  </p>
                  <p className="text-xs text-[#4A5F7E] truncate">
                    {profile?.pending_settlement
                      ? `Pendiente (24 h): ${profile.pending_settlement.bank} · ${profile.pending_settlement.account_masked}`
                      : profile?.settlement_account
                        ? `${profile.settlement_account.bank} · ${profile.settlement_account.account_masked}`
                        : isFormal
                          ? 'Banco y CCI para abonos en 48 h'
                          : 'Activa tu RUC para cobrar abonos'}
                  </p>
                </div>
              </div>
              <ChevronRight size={17} className="text-[#4A5F7E] shrink-0" />
            </button>
          </div>
        </section>

        {/* Grupo 3 · PERMISOS Y NOTIFICACIONES (P7, P10) */}
        <section className="kuota-card rounded-[24px] p-4 space-y-3">
          <h3 className="font-display text-[13px] font-semibold text-[#4A5F7E] px-1">
            Permisos y alertas
          </h3>

          {/* P7 · Validador Yape y Plin */}
          <div ref={validatorSectionRef} className={`p-3.5 rounded-[20px] bg-[#E6EDFD]/60 border border-[#AFC5F6]/50 space-y-2.5 ${initialFocus === 'validator' ? 'ring-2 ring-[#1A3BB0]' : ''}`}>
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-start gap-3 min-w-0">
                <div className="w-10 h-10 rounded-full bg-[#FFFEFF] text-[#1A3BB0] flex items-center justify-center shrink-0">
                  <Radio size={18} className={isListenerActive ? 'text-[#1A3BB0]' : 'text-[#4A5F7E]'} />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <p className="font-display text-sm font-semibold text-[#0B2545]">Validador Yape y Plin</p>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                        isListenerActive ? 'bg-[#1A3BB0] text-white' : 'bg-[#FFFEFF] text-[#4A5F7E] border border-[#AFC5F6]'
                      }`}
                    >
                      {listenerLabel}
                    </span>
                  </div>
                  <p className="text-xs text-[#4A5F7E] leading-snug mt-0.5">
                    Solo lee notificaciones de pago. Nunca chats.
                  </p>
                </div>
              </div>

              <button
                type="button"
                role="switch"
                aria-checked={isListenerActive}
                aria-label="Activar validador Yape y Plin"
                onClick={() => void toggleListener()}
                className={`relative inline-flex h-7 w-12 shrink-0 cursor-pointer rounded-full p-0.5 transition-colors ${
                  isListenerActive ? 'bg-[#1A3BB0]' : 'bg-[#AFC5F6]'
                }`}
              >
                <span
                  className={`inline-block h-6 w-6 transform rounded-full bg-[#FFFEFF] shadow-xs transition ${
                    isListenerActive ? 'translate-x-5' : 'translate-x-0'
                  }`}
                />
              </button>
            </div>

            {listenerState === 'NO_PERMISSION' && (
              <div className="p-3 rounded-[16px] bg-[#FFFEFF] border border-[#AFC5F6] space-y-2">
                <p className="font-display text-xs font-semibold text-[#0B2545]">
                  ¿Android 13+ o Xiaomi bloquea el permiso?
                </p>
                <ol className="text-[11px] text-[#4A5F7E] list-decimal pl-4 space-y-0.5 leading-snug">
                  <li>Abre Información de la app abajo.</li>
                  <li>Toca <strong>⋮</strong> y activa <strong>Permitir ajustes restringidos</strong>.</li>
                  <li>Vuelve aquí y activa el interruptor.</li>
                </ol>
                <button
                  type="button"
                  onClick={() => void openRestrictedSettingsGuide()}
                  className="w-full h-10 px-4 rounded-full lg-btn-primary text-xs font-semibold flex items-center justify-between cursor-pointer"
                >
                  <span>Abrir Información de la app</span>
                  <ChevronRight size={15} />
                </button>
              </div>
            )}

            {bgSyncStatus?.active && isListenerActive && (
              <div className="px-3 py-2 rounded-full bg-[#FFFEFF] border border-[#AFC5F6]/70 text-[11px] font-medium text-[#0B2545] flex items-center justify-between gap-2">
                <span>Sincronización en 2do plano activa</span>
                {bgSyncStatus.syncedCount > 0 && <span className="font-semibold text-[#1A3BB0] tabular-nums">{bgSyncStatus.syncedCount}</span>}
              </div>
            )}

            <button
              type="button"
              onClick={() => void openBatteryGuideSettings()}
              className="w-full py-2.5 px-3 rounded-full bg-[#FFFEFF] border border-[#AFC5F6]/70 text-xs font-semibold text-[#0B2545] flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98] transition"
            >
              <BatteryCharging size={14} className="text-[#1A3BB0]" /> Optimizar batería en segundo plano
            </button>
          </div>

          <div className="divide-y divide-[#AFC5F6]/35">
            {/* P10 · Preferencias de notificaciones */}
            <button
              type="button"
              onClick={() => setActiveModal('modal-notif-prefs')}
              className="w-full flex items-center justify-between py-3 px-1 transition text-left cursor-pointer active:opacity-80"
            >
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-full bg-[#E6EDFD] text-[#0B2545] flex items-center justify-center shrink-0">
                  <Bell size={18} strokeWidth={1.9} />
                </div>
                <div>
                  <p className="font-display text-sm font-semibold text-[#0B2545]">Notificaciones</p>
                  <p className="text-xs text-[#4A5F7E]">Pagos, KuotaPay, agente y abonos</p>
                </div>
              </div>
              <ChevronRight size={17} className="text-[#4A5F7E]" />
            </button>

            {/* v4.1 · Apariencia Claro / Oscuro / Automático */}
            <div className="pt-3 pb-1 px-1 space-y-2.5">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-full bg-[#E6EDFD] text-[#0B2545] flex items-center justify-center shrink-0">
                  {themePref === 'dark' ? <Moon size={18} strokeWidth={1.9} /> : themePref === 'system' ? <Monitor size={18} strokeWidth={1.9} /> : <Sun size={18} strokeWidth={1.9} />}
                </div>
                <div>
                  <p className="font-display text-sm font-semibold text-[#0B2545]">Apariencia</p>
                  <p className="text-xs text-[#4A5F7E]">Claro, oscuro o del sistema</p>
                </div>
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                {(
                  [
                    { id: 'light', label: 'Claro' },
                    { id: 'dark', label: 'Oscuro' },
                    { id: 'system', label: 'Automático' }
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => {
                      setThemePreference(opt.id);
                      setThemePref(opt.id);
                      showToast(`Tema cambiado a ${opt.label}.`);
                    }}
                    className={`py-2 rounded-full text-xs font-semibold transition cursor-pointer ${
                      themePref === opt.id
                        ? 'bg-[#1A3BB0] text-white'
                        : 'bg-[#E6EDFD]/70 text-[#4A5F7E]'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </section>

        {/* Grupo 4 · SEGURIDAD (P8–P9) */}
        <section className="kuota-card rounded-[24px] p-4 divide-y divide-[#AFC5F6]/35">
          <h3 className="font-display text-[13px] font-semibold text-[#4A5F7E] px-1 pb-2.5">Seguridad</h3>

          <button
            type="button"
            onClick={() => setActiveModal('modal-kyc')}
            className="w-full flex items-center justify-between py-3 px-1 transition text-left cursor-pointer active:opacity-80"
          >
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-10 h-10 rounded-full bg-[#E6EDFD] text-[#0B2545] flex items-center justify-center shrink-0">
                <BadgeCheck size={18} strokeWidth={1.9} />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <p className="font-display text-sm font-semibold text-[#0B2545] truncate">Identidad KYC</p>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[10px] font-semibold shrink-0 ${
                      ['VERIFIED', 'APPROVED'].includes(String(profile?.kyc_status || '').toUpperCase())
                        ? 'bg-[#1A3BB0] text-white'
                        : 'bg-[#D6E3FC] text-[#0B2545]'
                    }`}
                  >
                    {['VERIFIED', 'APPROVED'].includes(String(profile?.kyc_status || '').toUpperCase()) ? 'Verificado' : 'Completar'}
                  </span>
                </div>
                <p className="text-xs text-[#4A5F7E] truncate">DNI, RENIEC y biometría</p>
              </div>
            </div>
            <ChevronRight size={17} className="text-[#4A5F7E] shrink-0" />
          </button>

          <button
            type="button"
            onClick={() => setActiveModal('modal-pin')}
            className="w-full flex items-center justify-between py-3 px-1 transition text-left cursor-pointer active:opacity-80"
          >
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-full bg-[#E6EDFD] text-[#0B2545] flex items-center justify-center shrink-0">
                <KeyRound size={18} strokeWidth={1.9} />
              </div>
              <div>
                <p className="font-display text-sm font-semibold text-[#0B2545]">Cambiar PIN</p>
                <p className="text-xs text-[#4A5F7E]">Clave de 6 dígitos</p>
              </div>
            </div>
            <ChevronRight size={17} className="text-[#4A5F7E]" />
          </button>

          <button
            type="button"
            onClick={() => void toggleBiometric()}
            role="switch"
            aria-checked={biometricEnabled}
            className="w-full flex items-center justify-between py-3 px-1 transition text-left cursor-pointer active:opacity-80"
          >
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-full bg-[#E6EDFD] text-[#0B2545] flex items-center justify-center shrink-0">
                <Fingerprint size={18} strokeWidth={1.9} />
              </div>
              <div>
                <p className="font-display text-sm font-semibold text-[#0B2545]">Huella o rostro</p>
                <p className="text-xs text-[#4A5F7E]">
                  {biometricEnabled ? 'Activa en este equipo' : 'Desbloqueo biométrico'}
                </p>
              </div>
            </div>
            <div className={`w-11 h-6 rounded-full ${biometricEnabled ? 'bg-[#1A3BB0]' : 'bg-[#AFC5F6]'} flex items-center px-0.5 transition-colors`}>
              <div className={`w-5 h-5 rounded-full bg-[#FFFEFF] shadow-xs transition-transform ${biometricEnabled ? 'translate-x-5' : 'translate-x-0'}`} />
            </div>
          </button>

          {/* v4.1 · Bloqueo automático por inactividad */}
          <div className="py-3 px-1 space-y-2.5">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-full bg-[#E6EDFD] text-[#0B2545] flex items-center justify-center shrink-0">
                <Clock size={18} strokeWidth={1.9} />
              </div>
              <div>
                <p className="font-display text-sm font-semibold text-[#0B2545]">Bloqueo automático</p>
                <p className="text-xs text-[#4A5F7E]">Pide PIN al volver a la app</p>
              </div>
            </div>
            <div className="grid grid-cols-4 gap-1.5">
              {(
                [
                  { min: 0, label: 'Nunca' },
                  { min: 1, label: '1 min' },
                  { min: 3, label: '3 min' },
                  { min: 5, label: '5 min' }
                ] as const
              ).map((opt) => (
                <button
                  key={opt.min}
                  type="button"
                  onClick={() => {
                    setAutoLockMinutes(opt.min);
                    setAutoLockMin(opt.min);
                    showToast(
                      opt.min === 0
                        ? 'Bloqueo automático desactivado.'
                        : `Kuota se bloqueará tras ${opt.min} min en segundo plano.`
                    );
                  }}
                  className={`py-2 rounded-full text-xs font-semibold transition cursor-pointer ${
                    autoLockMin === opt.min
                      ? 'bg-[#1A3BB0] text-white'
                      : 'bg-[#E6EDFD]/70 text-[#4A5F7E]'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <button
            type="button"
            onClick={() => setActiveModal('modal-dispositivos')}
            className="w-full flex items-center justify-between py-3 px-1 transition text-left cursor-pointer active:opacity-80"
          >
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-full bg-[#E6EDFD] text-[#0B2545] flex items-center justify-center shrink-0">
                <Smartphone size={18} strokeWidth={1.9} />
              </div>
              <div>
                <p className="font-display text-sm font-semibold text-[#0B2545]">Dispositivos</p>
                <p className="text-xs text-[#4A5F7E]">Sesiones activas</p>
              </div>
            </div>
            <ChevronRight size={17} className="text-[#4A5F7E]" />
          </button>

          <button
            type="button"
            onClick={() => setActiveModal('modal-limites')}
            className="w-full flex items-center justify-between py-3 px-1 transition text-left cursor-pointer active:opacity-80"
          >
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-full bg-[#E6EDFD] text-[#0B2545] flex items-center justify-center shrink-0">
                <Gauge size={18} strokeWidth={1.9} />
              </div>
              <div>
                <p className="font-display text-sm font-semibold text-[#0B2545]">Límites de cobro</p>
                <p className="text-xs text-[#4A5F7E]">Por operación y por día</p>
              </div>
            </div>
            <ChevronRight size={17} className="text-[#4A5F7E]" />
          </button>

          <button
            type="button"
            onClick={() => setActiveModal('modal-actividad')}
            className="w-full flex items-center justify-between pt-3 pb-1 px-1 transition text-left cursor-pointer active:opacity-80"
          >
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-full bg-[#E6EDFD] text-[#0B2545] flex items-center justify-center shrink-0">
                <BellRing size={18} strokeWidth={1.9} />
              </div>
              <div>
                <p className="font-display text-sm font-semibold text-[#0B2545]">Actividad</p>
                <p className="text-xs text-[#4A5F7E]">Accesos y cambios de PIN</p>
              </div>
            </div>
            <ChevronRight size={17} className="text-[#4A5F7E]" />
          </button>
        </section>

        {/* Grupo 5 · SOPORTE, LEGAL Y CIERRE */}
        <section className="kuota-card rounded-[24px] p-4 space-y-3">
          <h3 className="font-display text-[13px] font-semibold text-[#4A5F7E] px-1">Ayuda y legal</h3>

          <a
            href={whatsappLink('Hola Kuota, necesito ayuda con mi cuenta de comercio.\nPantalla: Mi cuenta')}
            target="_blank"
            rel="noopener noreferrer"
            className="w-full h-12 px-4 rounded-full lg-btn-primary text-sm font-semibold flex items-center justify-between"
          >
            <span className="flex items-center gap-2.5">
              <Send size={16} />
              <span>{hasSupportWhatsApp ? `Soporte WhatsApp · ${supportDisplay()}` : `Soporte Kuota · ${supportDisplay()}`}</span>
            </span>
            <ChevronRight size={16} />
          </a>

          <div className="divide-y divide-[#AFC5F6]/35">
            <button
              type="button"
              onClick={() => setLegalTab('terms')}
              className="w-full flex items-center justify-between py-2.5 px-1 text-xs font-medium text-[#0B2545] cursor-pointer"
            >
              <span className="flex items-center gap-2">
                <Shield size={15} className="text-[#4A5F7E]" /> Términos y condiciones
              </span>
              <ChevronRight size={14} className="text-[#4A5F7E]" />
            </button>
            <button
              type="button"
              onClick={() => setLegalTab('privacy')}
              className="w-full flex items-center justify-between py-2.5 px-1 text-xs font-medium text-[#0B2545] cursor-pointer"
            >
              <span className="flex items-center gap-2">
                <Shield size={15} className="text-[#4A5F7E]" /> Privacidad, RNPDP y flujo internacional
              </span>
              <ChevronRight size={14} className="text-[#4A5F7E]" />
            </button>
            <button
              type="button"
              onClick={() => setComplaintsOpen(true)}
              className="w-full flex items-center justify-between py-2.5 px-1 text-xs font-semibold text-[#1A3BB0] cursor-pointer"
            >
              <span className="flex items-center gap-2">
                <BookOpen size={15} className="text-[#1A3BB0]" /> Libro de Reclamaciones Virtual
              </span>
              <ChevronRight size={14} className="text-[#1A3BB0]" />
            </button>
          </div>
          <ComplaintsBookModal
            open={complaintsOpen}
            onClose={() => setComplaintsOpen(false)}
            prefill={{
              fullName: profile?.full_name || businessName,
              docType: isFormal && profile?.ruc ? 'RUC' : 'DNI',
              docNumber: isFormal && profile?.ruc ? String(profile.ruc) : undefined,
              phone: profile?.phone,
              email: billingEmail || profile?.email,
              address: [address, district].filter(Boolean).join(', ')
            }}
          />
          <LegalDocumentModal
            open={legalTab !== null}
            initialTab={legalTab || 'privacy'}
            onClose={() => setLegalTab(null)}
          />

          <div className="grid grid-cols-2 gap-2 pt-1">
            <button
              type="button"
              onClick={() => setActiveModal('modal-faq')}
              className="h-11 rounded-full bg-[#E6EDFD] text-[#0B2545] text-xs font-semibold cursor-pointer active:scale-[0.98] transition"
            >
              Preguntas
            </button>
            <button
              type="button"
              onClick={() => setActiveModal('modal-logout')}
              className="h-11 rounded-full bg-[#FFFEFF] border border-[#AFC5F6] text-[#0B2545] text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98] transition"
            >
              <LogOut size={14} /> Cerrar sesión
            </button>
          </div>

          {onOpenTour && (
            <button
              type="button"
              onClick={onOpenTour}
              className="w-full h-11 rounded-full bg-[#E6EDFD] text-[#1A3BB0] text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98] transition"
            >
              <Compass size={15} /> Ver guía de Kuota
            </button>
          )}

          <div className="flex items-center justify-between gap-2 pt-1 px-1">
            <button
              type="button"
              disabled={exportingArco}
              onClick={() => void handleExportArcoData()}
              className="text-xs font-semibold text-[#1A3BB0] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
            >
              <Download size={13} /> {exportingArco ? 'Preparando…' : 'Exportar mis datos'}
            </button>

            <button
              type="button"
              onClick={() => setActiveModal('modal-delete')}
              className="text-xs font-medium text-[#4A5F7E] hover:text-red-600 inline-flex items-center gap-1 cursor-pointer"
            >
              <Trash2 size={13} /> Eliminar cuenta
            </button>
          </div>
        </section>
      </div>

      {/* ================= MODALES ================= */}
      <AnimatePresence>
        {activeModal && (
          <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 backdrop-blur-xs">
            <div className="absolute inset-0" onClick={closeModal} aria-hidden="true" />
            <m.div
              ref={modalRef}
              role="dialog"
              aria-modal="true"
              aria-label="Configuración de cuenta"
              initial={{ opacity: 0, y: 100 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 100 }}
              transition={{ type: 'spring', damping: 26, stiffness: 320 }}
              className="relative w-full max-w-[430px] bg-white rounded-t-3xl p-5 shadow-2xl z-10 max-h-[85vh] overflow-y-auto space-y-4"
            >
              <div className="w-12 h-1 bg-slate-300 rounded-full mx-auto" />

              {/* P2 · Datos del negocio */}
              {activeModal === 'modal-business' && (
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <h4 className="text-base font-black text-[#0b2545]">Datos y ubicación</h4>
                    <button type="button" onClick={closeModal} className="w-7 h-7 rounded-full bg-[#eff3ff] flex items-center justify-center">
                      <X size={16} />
                    </button>
                  </div>
                  <label className="block space-y-1">
                    <span className="text-[11px] font-bold text-[#4a5f7e]">Nombre comercial</span>
                    <input value={businessName} onChange={(e) => setBusinessName(e.target.value)} className="w-full h-11 px-3 rounded-xl border border-[#c5cfe8] text-xs font-semibold" />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[11px] font-bold text-[#4a5f7e]">Rubro</span>
                    <select value={category} onChange={(e) => setCategory(e.target.value)} className="w-full h-11 px-3 rounded-xl border border-[#c5cfe8] text-xs font-semibold bg-white">
                      {CATEGORY_OPTIONS.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
                    </select>
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[11px] font-bold text-[#4a5f7e]">Zona o emporio</span>
                    <input value={zone} onChange={(e) => setZone(e.target.value)} placeholder="Ej. Gamarra, Mesa Redonda" className="w-full h-11 px-3 rounded-xl border border-[#c5cfe8] text-xs font-semibold" />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[11px] font-bold text-[#4a5f7e]">Dirección</span>
                    <input value={address} onChange={(e) => setAddress(e.target.value)} placeholder="Av. / Jr. y número" className="w-full h-11 px-3 rounded-xl border border-[#c5cfe8] text-xs font-semibold" />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[11px] font-bold text-[#4a5f7e]">Distrito</span>
                    <input value={district} onChange={(e) => setDistrict(e.target.value)} placeholder="Ej. La Victoria" className="w-full h-11 px-3 rounded-xl border border-[#c5cfe8] text-xs font-semibold" />
                  </label>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void saveBusiness()}
                    className="w-full h-11 rounded-full bg-[#1a3bb0] text-white text-xs font-bold cursor-pointer disabled:opacity-60"
                  >
                    {busy ? 'Guardando…' : 'Guardar datos'}
                  </button>
                </div>
              )}

              {/* P3–P6 · Facturación, Suscripciones, Facturas y Cuenta de abono (modulares v4.2) */}
              {activeModal === 'modal-formalidad' && (
                <ProfileFormalidadModal
                  profile={profile}
                  businessName={businessName}
                  billingSeries={billingSeries}
                  billingEmail={billingEmail}
                  billingEnabled={billingEnabled}
                  oseProvider={oseProvider}
                  oseApiUrl={oseApiUrl}
                  oseApiToken={oseApiToken}
                  oseConfigured={oseConfigured}
                  oseMerchantOwn={oseMerchantOwn}
                  busy={busy}
                  onSeriesChange={setBillingSeries}
                  onEmailChange={setBillingEmail}
                  onEnabledChange={setBillingEnabled}
                  onOseProviderChange={setOseProvider}
                  onOseUrlChange={setOseApiUrl}
                  onOseTokenChange={setOseApiToken}
                  onClearOse={() => void clearOwnOse()}
                  onSave={() => void saveBilling()}
                  onClose={closeModal}
                />
              )}
              {activeModal === 'modal-subs' && (
                <ProfileSubscriptionsModal
                  subscriptions={subscriptions}
                  busy={busy}
                  onCancelSubscription={(id) => void handleCancelSubscription(id)}
                  onOpenProducts={onOpenProducts}
                  onClose={closeModal}
                />
              )}
              {activeModal === 'modal-invoices' && (
                <ProfileInvoicesModal invoices={kuotaInvoices} onClose={closeModal} />
              )}
              {activeModal === 'modal-settlement' && (
                <ProfileSettlementModal
                  profile={profile}
                  bank={bank}
                  accountType={accountType}
                  cci={cci}
                  busy={busy}
                  onBankChange={setBank}
                  onAccountTypeChange={setAccountType}
                  onCciChange={setCci}
                  onCancelPending={() => void cancelPendingSettlementChange()}
                  onSave={() => void saveSettlement()}
                  onClose={closeModal}
                />
              )}

              {/* P10 · Canales de notificaciones y Yape Parlante (modular v4.2) */}
              {activeModal === 'modal-notif-prefs' && (
                <ProfileNotificationsModal
                  pushEnabled={pushEnabled}
                  headsUpOn={headsUpOn}
                  soundOn={soundOn}
                  voiceOn={voiceOn}
                  androidPostGranted={androidPostGranted}
                  channels={channels}
                  busy={busy}
                  onPushChange={setPushEnabled}
                  onHeadsUpChange={setHeadsUpOn}
                  onSoundChange={setSoundOn}
                  onVoiceChange={setVoiceOn}
                  onAndroidPostGranted={setAndroidPostGranted}
                  onChannelToggle={(k, v) => setChannels((prev) => ({ ...prev, [k]: v }))}
                  onSave={() => void saveNotifChannels()}
                  onClose={closeModal}
                  showToast={showToast}
                />
              )}

              {/* Alerta desactivar validador */}
              {activeModal === 'modal-listener-alert' && (
                <div className="space-y-3 text-center">
                  <div className="w-12 h-12 mx-auto rounded-full bg-amber-100 text-amber-700 flex items-center justify-center">
                    <AlertTriangle size={24} />
                  </div>
                  <h4 className="text-base font-black text-[#0b2545]">¿Pausar el Validador Yape y Plin?</h4>
                  <p className="text-xs text-[#4a5f7e]">
                    Dejarás de recibir validación instantánea y registro automático de tus ventas por Yape y Plin.
                  </p>
                  <div className="flex gap-2">
                    <button type="button" onClick={closeModal} className="flex-1 h-10 rounded-full bg-[#1a3bb0] text-white text-xs font-bold cursor-pointer">
                      Mantener activo
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        await disableListener();
                        setListenerState(listenerStatus());
                        showToast('Validador pausado.');
                        closeModal();
                      }}
                      className="flex-1 h-10 rounded-full bg-red-50 text-red-700 text-xs font-bold cursor-pointer"
                    >
                      Pausar
                    </button>
                  </div>
                </div>
              )}

              {/* Paneles de seguridad reales */}
              {activeModal === 'modal-pin' && <ChangePinPanel onClose={closeModal} />}
              {activeModal === 'modal-dispositivos' && <DevicesPanel onClose={closeModal} />}
              {activeModal === 'modal-limites' && <LimitsPanel onClose={closeModal} />}
              {activeModal === 'modal-actividad' && <SecurityActivityPanel onClose={closeModal} />}

              {/* APK-025 + v3.8 · Equipo y Caja en Vivo para cajeros */}
              {activeModal === 'modal-team' && (
                <ProfileTeamModal
                  teamData={teamData}
                  onTeamUpdated={setTeamData}
                  onOpenProducts={onOpenProducts}
                  onOpenCounter={onOpenCounter}
                  onClose={closeModal}
                  showToast={showToast}
                />
              )}

              {/* Verificación de identidad KYC (DNI + RENIEC + Didit) */}
              {activeModal === 'modal-kyc' && (
                <ProfileKycModal
                  profile={profile}
                  onClose={closeModal}
                  onUpdated={loadProfile}
                  onToast={showToast}
                />
              )}

              {/* FAQ v2 remota (APK-066) con respaldo local */}
              {activeModal === 'modal-faq' && <ProfileFaqModal items={remoteFaq} onClose={closeModal} />}

              {/* Cerrar sesión */}
              {activeModal === 'modal-logout' && (
                <div className="space-y-3 text-center">
                  <h4 className="text-base font-black text-[#0b2545]">¿Cerrar sesión en este equipo?</h4>
                  <p className="text-xs text-[#4a5f7e]">Volverás a necesitar tu celular y PIN de 6 dígitos para entrar.</p>
                  <div className="flex gap-2">
                    <button type="button" onClick={closeModal} className="flex-1 h-11 rounded-full bg-[#eff3ff] text-[#00248b] text-xs font-bold cursor-pointer">
                      Cancelar
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        closeModal();
                        onLogout?.();
                      }}
                      className="flex-1 h-11 rounded-full bg-red-600 text-white text-xs font-bold cursor-pointer"
                    >
                      Cerrar sesión
                    </button>
                  </div>
                </div>
              )}

              {/* APK-062 · Eliminación de cuenta ARCO */}
              {activeModal === 'modal-delete' && (
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <h4 className="text-base font-black text-red-700">Eliminar mi cuenta</h4>
                    <button type="button" onClick={closeModal} className="w-7 h-7 rounded-full bg-slate-100 flex items-center justify-center">
                      <X size={16} />
                    </button>
                  </div>
                  <p className="text-xs text-[#4a5f7e] leading-relaxed">
                    En cumplimiento de la Ley 29733 (derechos ARCO) y políticas de Google Play, desactivaremos tu cuenta y tus datos personales. Los comprobantes financieros/tributarios se conservan únicamente por el plazo legal obligatorio.
                  </p>
                  <input
                    type="text"
                    value={deleteReason}
                    onChange={(e) => setDeleteReason(e.target.value)}
                    placeholder="Motivo (opcional)"
                    className="w-full h-11 px-3 rounded-xl border border-red-200 text-xs"
                  />
                  <div className="flex gap-2">
                    <button type="button" onClick={closeModal} className="flex-1 h-11 rounded-full bg-slate-100 text-xs font-bold text-[#4a5f7e] cursor-pointer">
                      Cancelar
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleDeleteAccount()}
                      className="flex-1 h-11 rounded-full bg-red-600 text-white text-xs font-bold cursor-pointer disabled:opacity-60"
                    >
                      {busy ? 'Procesando…' : 'Confirmar eliminación'}
                    </button>
                  </div>
                </div>
              )}
            </m.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
};
