import { FaqList } from '../../components/FaqList';
import { receiptText } from '../../services/purchaseReceipt';
import React, { useEffect, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  ArrowLeft,
  CheckCircle2,
  ChevronRight,
  Shield,
  BookOpen,
  Smartphone,
  X,
  AlertTriangle,
  Send,
  ExternalLink,
  Fingerprint,
  KeyRound,
  Store,
  FileText,
  BadgeCheck,
  Camera,
  CreditCard,
  BarChart3,
  Package,
  Radio,
  Info,
  Gauge,
  BellRing,
  LogOut
} from 'lucide-react';
import { API_ORIGIN, api, type CreditPurchaseSummary, type PaidInstallment, type SalesMonthly } from '../../api/client';
import { CatalogRow } from './CatalogRow';
import { supportDisplay, whatsappLink } from '../../config/support';
import { KuotaBiometric } from '../../plugins/kuotaBiometric';
import { BiometricSetupSheet } from '../../components/BiometricSetupSheet';
import { isBiometricEnabled, setBiometricEnabled } from '../../services/appSettings';
import { disableListener, enableListener, listenerStatus, onListenerChange, refreshListener, type ListenerStatus } from '../../services/paymentListener';
import { useDialog } from '../../hooks/useDialog';
import { PlanPanel } from '../../components/PlanPanel';
import { Avatar } from '../../components/Avatar';
import { PhotoSourceSheet } from '../../components/PhotoSourceSheet';
import { photoToAvatar } from '../../utils/image';
import { clearPendingSales } from '../../services/paymentListener';
import { ChangePinPanel, CloseAccountPanel, DevicesPanel, LimitsPanel, SecurityActivityPanel } from './PaymentSecurityPanels';

interface ProfileScreenProps {
  onBack: () => void;
  onLogout?: () => void;
}

export const ProfileScreen: React.FC<ProfileScreenProps> = ({ onBack, onLogout }) => {
  // Active modal state: null or modal id string
  const [activeModal, setActiveModal] = useState<string | null>(null);

  // Profile data states
  const [selectedRucType, setSelectedRucType] = useState<'10' | '20' | 'NONE'>('NONE');
  const [rucNumber, setRucNumber] = useState<string>('');
  const [businessName, setBusinessName] = useState<string>('');
  const [rubro, setRubro] = useState<string>('');
  const [zona, setZona] = useState<string>('');
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [photoSheet, setPhotoSheet] = useState(false);

  // Listener Yape/Plin: refleja el permiso real de Android y la preferencia guardada.
  const [listenerState, setListenerState] = useState<ListenerStatus>(listenerStatus());
  const isListenerActive = listenerState === 'ACTIVE';
  const [biometricEnabled, setBiometricOn] = useState<boolean>(isBiometricEnabled());
  const [bioSheet, setBioSheet] = useState(false);
  // La opción solo vale si hay un registro real vinculado a las huellas del teléfono (puede haberse invalidado).
  useEffect(() => {
    if (!isBiometricEnabled()) return;
    KuotaBiometric.status()
      .then((st) => {
        if (!st.registered) {
          setBiometricEnabled(false);
          setBiometricOn(false);
          showToast(st.invalidated ? 'Cambiaron las huellas del teléfono: registra tu huella de nuevo.' : 'Registra tu huella en Kuota para usar el desbloqueo biométrico.');
        }
      })
      .catch(() => {});
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    void refreshListener().then(setListenerState);
    return onListenerChange(() => setListenerState(listenerStatus()));
  }, []);

  // Activar = registrar la huella (no es solo un interruptor); desactivar borra el registro del teléfono.
  const toggleBiometric = async () => {
    if (biometricEnabled) {
      await KuotaBiometric.disable().catch(() => {});
      setBiometricEnabled(false);
      setBiometricOn(false);
      showToast('Huella desactivada y registro borrado del teléfono.');
      return;
    }
    setBioSheet(true);
  };

  const toggleListener = async () => {
    if (listenerState === 'UNSUPPORTED') {
      showToast('La detección automática solo funciona en la app Android.');
      return;
    }
    if (isListenerActive) {
      setActiveModal('modal-listener-alert');
      return;
    }
    const r = await enableListener();
    setListenerState(listenerStatus());
    showToast(r === 'ACTIVE' ? 'Listener Yape & Plin activado.' : 'En Ajustes, activa "Kuota" en Acceso a notificaciones y vuelve a la app.');
  };

  const listenerLabel = { ACTIVE: 'Activo', OFF: 'Inactivo', NO_PERMISSION: 'Sin permiso', UNSUPPORTED: 'No disponible' }[listenerState];
  const [catalogProducts, setCatalogProducts] = useState<any[] | null>(null);
  const [catalogError, setCatalogError] = useState(false);
  const [importState, setImportState] = useState<
    { kind: 'idle' } | { kind: 'busy' } | { kind: 'done'; imported: number; skipped: string[] } | { kind: 'error'; message: string }
  >({ kind: 'idle' });
  const [history, setHistory] = useState<PaidInstallment[] | 'error' | null>(null);
  const [purchases, setPurchases] = useState<CreditPurchaseSummary[] | 'error' | null>(null);
  const [monthly, setMonthly] = useState<SalesMonthly | 'error' | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  useEffect(() => {
    if (activeModal === 'modal-pagos') {
      setHistory(null);
      api.getInstallmentHistory().then((d) => setHistory(d.installments)).catch(() => setHistory('error'));
      setPurchases(null);
      api.getCreditPurchases().then((d) => setPurchases(d.purchases)).catch(() => setPurchases('error'));
    }
    if (activeModal === 'modal-dashboard') {
      setMonthly(null);
      api.getSalesMonthly().then(setMonthly).catch(() => setMonthly('error'));
    }
    if (activeModal === 'modal-productos' && catalogProducts === null && !catalogError) {
      api.getProducts().then((data: any) => setCatalogProducts(data?.products ?? data ?? [])).catch(() => setCatalogError(true));
    }
  }, [activeModal, catalogProducts, catalogError]);

  useEffect(() => {
    api.getWelcomeSummary().then((data: any) => {
      if (!data?.business) return;
      const b = data.business;
      if (b.name) setBusinessName(b.name);
      setAvatarUrl(b.avatar_url ?? null);
      if (b.ruc) {
        setRucNumber(b.ruc);
        setSelectedRucType(b.ruc.startsWith('20') ? '20' : '10');
      }
      if (b.category) setRubro(b.category);
      if (b.district) setZona(b.district);
    }).catch(() => {});
  }, []);

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 3500);
  };

  // La foto se recorta y se reduce en el teléfono (sin datos de ubicación) y la ven quienes te pagan o te buscan.
  const handlePhoto = async (file: File) => {
    setAvatarBusy(true);
    try {
      const r = await api.setAvatar(await photoToAvatar(file));
      setAvatarUrl(r.avatar_url);
      showToast('Foto actualizada. Ya la ven quienes te pagan.');
    } catch (err: any) {
      showToast(err?.message || 'No pudimos guardar la foto.');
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

  const closeModal = () => setActiveModal(null);
  const shareReceipt = async (p: CreditPurchaseSummary) => {
    const text = receiptText(p);
    try {
      if (navigator.share) await navigator.share({ title: 'Recibo Kuota', text });
      else {
        await navigator.clipboard.writeText(text);
        showToast('Recibo copiado');
      }
    } catch {
      /* la persona cerró el menú de compartir */
    }
  };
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
            showToast('Huella registrada. Donde Kuota te pida el PIN, podrás usar tu huella.');
          }}
        />
      )}
      {photoSheet && <PhotoSourceSheet hasPhoto={!!avatarUrl} onFile={(f) => void handlePhoto(f)} onRemove={() => void removePhoto()} onClose={() => setPhotoSheet(false)} />}
      {/* Toast Notification */}
      <AnimatePresence>
        {toastMessage && (
          <motion.div
            initial={{ opacity: 0, y: -20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -20 }}
            className="fixed top-12 left-1/2 -translate-x-1/2 z-50 bg-[#00248b] text-white text-xs font-semibold px-4 py-2.5 rounded-full shadow-lg flex items-center gap-2 border border-blue-400/40"
          >
            <CheckCircle2 size={16} className="text-teal-300" />
            <span>{toastMessage}</span>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Top Header */}
      <div className="sticky top-0 z-30 bg-[#f9f9ff]/90 backdrop-blur-md border-b border-[#e7eefe] px-4 py-3 flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <button
            onClick={onBack}
            className="p-1.5 -ml-1 text-[#00248b] hover:bg-[#e7eefe] active:scale-95 rounded-xl transition cursor-pointer flex items-center"
            title="Volver"
          >
            <ArrowLeft size={20} />
          </button>
          <span className="text-[#00248b] font-black text-xl tracking-tight">kuota</span>
        </div>
        <h1 className="text-sm font-bold text-[#151c27] truncate max-w-[170px]">
          Mi Perfil Y Negocio
        </h1>
        <div className="w-8 h-8 rounded-full bg-[#00248b] flex items-center justify-center text-white text-xs font-bold shadow-sm">
          <span className="material-symbols-outlined text-[17px]">person</span>
        </div>
      </div>

      {/* Main Body Content */}
      <div className="p-4 space-y-4">
        {/* 2. Identidad y Datos del Negocio */}
        <section className="bg-white rounded-3xl p-4 shadow-sm border border-[#e1e8f8] space-y-3.5">
          <div className="flex items-center gap-3.5">
            <div className="relative">
              <Avatar url={avatarUrl} name={businessName} size={52} className="shadow-inner" />
              <button
                type="button"
                onClick={() => setPhotoSheet(true)}
                disabled={avatarBusy}
                aria-label={avatarUrl ? 'Cambiar foto de perfil' : 'Agregar foto de perfil'}
                className="absolute -bottom-1 -left-1 w-6 h-6 rounded-full bg-white border border-[#c9d5f3] text-[#00248b] flex items-center justify-center shadow-sm cursor-pointer disabled:opacity-60"
              >
                <Camera size={13} />
              </button>
              <div className="absolute -bottom-1 -right-1 w-5 h-5 rounded-full bg-[#00248b] text-white flex items-center justify-center shadow-sm">
                <BadgeCheck size={14} />
              </div>
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <h2 className="text-sm font-black text-[#151c27] truncate">{businessName || 'Mi Negocio'}</h2>
              </div>
              <p className="text-[11px] text-[#4a5f7e] truncate mt-0.5">
                {rubro} · {zona.split(' ')[0]}
              </p>
              <span className="inline-block px-2 py-0.5 mt-1 rounded-md bg-[#d8e2ff]/70 text-[#00248b] text-[10px] font-bold">
                Cuenta Comercial &amp; Personal Unificada
              </span>
              <div className="flex items-center gap-3 mt-1.5 text-[11px] font-bold">
                <button type="button" onClick={() => setPhotoSheet(true)} disabled={avatarBusy} className="py-1.5 text-[#1a3bb0] underline cursor-pointer disabled:opacity-60">
                  {avatarBusy ? 'Guardando…' : avatarUrl ? 'Cambiar foto' : 'Agregar foto'}
                </button>
                {avatarUrl && !avatarBusy && (
                  <button type="button" onClick={() => void removePhoto()} className="py-1.5 text-[#4a5f7e] underline cursor-pointer">Quitar</button>
                )}
              </div>
              <p className="text-[10px] text-[#4a5f7e] leading-snug">Tu foto la ven quienes te pagan o te buscan por celular.</p>
            </div>
          </div>

          {/* Chips / Opciones Interactivas */}
          <div className="space-y-2 pt-1">
            {/* Chip RUC */}
            <button
              type="button"
              onClick={() => setActiveModal('modal-ruc')}
              className="w-full flex items-center justify-between p-3 rounded-2xl bg-[#eff3ff] hover:bg-[#e7eefe] active:scale-[0.99] transition text-left cursor-pointer border border-transparent hover:border-blue-200"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-8 h-8 rounded-xl bg-[#d8e2ff] text-[#00248b] flex items-center justify-center shrink-0">
                  <FileText size={18} />
                </div>
                <div className="min-w-0">
                  <p className="text-[10px] text-[#4a5f7e]">Estado de formalidad</p>
                  <p className="text-xs font-bold text-[#151c27] truncate">
                    {selectedRucType === '10' && `RUC 10 · ${rucNumber || '—'}`}
                    {selectedRucType === '20' && `RUC 20 · ${rucNumber || '—'}`}
                    {selectedRucType === 'NONE' && 'Sin RUC registrado'}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-1 shrink-0 text-[#4a5f7e]">
                <span className="text-[11px] text-[#00248b] font-bold">Ver</span>
                <ChevronRight size={16} />
              </div>
            </button>

            {/* Chip Rubro y Zona */}
            <button
              type="button"
              onClick={() => setActiveModal('modal-rubro')}
              className="w-full flex items-center justify-between p-3 rounded-2xl bg-[#eff3ff] hover:bg-[#e7eefe] active:scale-[0.99] transition text-left cursor-pointer border border-transparent hover:border-blue-200"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-8 h-8 rounded-xl bg-[#d8e2ff] text-[#00248b] flex items-center justify-center shrink-0">
                  <Store size={18} />
                </div>
                <div className="min-w-0">
                  <p className="text-[10px] text-[#4a5f7e]">Rubro y zona operativa</p>
                  <p className="text-xs font-bold text-[#151c27] truncate">
                    {rubro} · {zona}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-1 shrink-0 text-[#4a5f7e]">
                <span className="text-[11px] text-[#00248b] font-bold">Cambiar</span>
                <ChevronRight size={16} />
              </div>
            </button>

            {/* Chip Facturas y Boletas */}
            <button
              type="button"
              onClick={() => setActiveModal('modal-facturas')}
              className="w-full flex items-center justify-between p-3 rounded-2xl bg-[#eff3ff] hover:bg-[#e7eefe] active:scale-[0.99] transition text-left cursor-pointer border border-transparent hover:border-blue-200"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-8 h-8 rounded-xl bg-[#d8e2ff] text-[#00248b] flex items-center justify-center shrink-0">
                  <span className="material-symbols-outlined text-[19px]">receipt_long</span>
                </div>
                <div className="min-w-0">
                  <p className="text-[10px] text-[#4a5f7e]">Mis facturas y boletas</p>
                  <p className="text-xs font-bold text-[#151c27] truncate">Comprobantes emitidos Kuota</p>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <span className="px-2 py-0.5 rounded-full bg-[#d8e2ff] text-[#00248b] text-[10px] font-bold">
                  Al día
                </span>
                <ChevronRight size={16} className="text-[#4a5f7e]" />
              </div>
            </button>
          </div>
        </section>

        {/* 3. Crédito aKuotas! */}
        <section className="bg-white rounded-3xl p-4 shadow-sm border border-[#e1e8f8] space-y-2.5">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-black text-[#151c27] uppercase tracking-wider">aKuotas!</h3>
          </div>
          <button
            type="button"
            onClick={() => setActiveModal('modal-pagos')}
            className="w-full flex items-center justify-between p-3 rounded-2xl bg-[#eff3ff] hover:bg-[#e7eefe] active:scale-[0.99] transition text-left cursor-pointer border border-transparent hover:border-blue-200"
          >
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-8 h-8 rounded-xl bg-[#d8e2ff] text-[#00248b] flex items-center justify-center shrink-0">
                <CreditCard size={18} />
              </div>
              <div className="min-w-0">
                <p className="text-xs font-bold text-[#151c27] truncate">Mis pagos</p>
                <p className="text-[10px] text-[#4a5f7e] truncate mt-0.5">mis pagos realizados a tiempo</p>
              </div>
            </div>
            <ChevronRight size={16} className="text-[#4a5f7e] shrink-0" />
          </button>
        </section>

        {/* 4. Salud del Negocio */}
        <section className="bg-white rounded-3xl p-4 shadow-sm border border-[#e1e8f8] space-y-2.5">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-black text-[#151c27] uppercase tracking-wider">Salud del negocio</h3>
            <span className="text-[10px] font-semibold text-[#4a5f7e]">Este mes</span>
          </div>
          <div className="space-y-2">
            <button
              type="button"
              onClick={() => setActiveModal('modal-dashboard')}
              className="w-full flex items-center justify-between p-3 rounded-2xl bg-[#eff3ff] hover:bg-[#e7eefe] active:scale-[0.99] transition text-left cursor-pointer border border-transparent hover:border-blue-200"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-8 h-8 rounded-xl bg-[#d8e2ff] text-[#00248b] flex items-center justify-center shrink-0">
                  <BarChart3 size={18} />
                </div>
                <div className="min-w-0">
                  <p className="text-xs font-bold text-[#151c27] truncate">Dashboard financiero</p>
                  <p className="text-[10px] text-[#4a5f7e] truncate mt-0.5">Ingresos, Yape/Plin y compras aKuotas</p>
                </div>
              </div>
              <ChevronRight size={16} className="text-[#4a5f7e] shrink-0" />
            </button>

            <button
              type="button"
              onClick={() => setActiveModal('modal-productos')}
              className="w-full flex items-center justify-between p-3 rounded-2xl bg-[#eff3ff] hover:bg-[#e7eefe] active:scale-[0.99] transition text-left cursor-pointer border border-transparent hover:border-blue-200"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-8 h-8 rounded-xl bg-[#d8e2ff] text-[#00248b] flex items-center justify-center shrink-0">
                  <Package size={18} />
                </div>
                <div className="min-w-0">
                  <p className="text-xs font-bold text-[#151c27] truncate">Mis productos</p>
                  <p className="text-[10px] text-[#4a5f7e] truncate mt-0.5">Catálogo y lista de precios (48 items)</p>
                </div>
              </div>
              <ChevronRight size={16} className="text-[#4a5f7e] shrink-0" />
            </button>
          </div>
        </section>

        {/* 5. Permisos y Conexiones en Vivo */}
        <section className="bg-white rounded-3xl p-4 shadow-sm border border-[#e1e8f8] space-y-3">
          <h3 className="text-xs font-black text-[#151c27] uppercase tracking-wider">
            Permisos &amp; Conexiones en Vivo
          </h3>

          {/* Switch Listener Yape / Plin */}
          <div className="p-3 rounded-2xl bg-[#eff3ff] flex items-center justify-between gap-3 border border-transparent hover:border-blue-200">
            <div className="flex items-start gap-3 min-w-0">
              <div className="w-8 h-8 rounded-xl bg-[#d8e2ff] text-[#00248b] flex items-center justify-center shrink-0 mt-0.5">
                <Radio size={18} className={isListenerActive ? 'animate-pulse text-[#00248b]' : 'text-slate-500'} />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <p className="text-xs font-bold text-[#151c27]">Listener Yape &amp; Plin</p>
                  <span
                    className={`px-1.5 py-0.2 rounded text-[10px] font-black uppercase ${
                      isListenerActive ? 'bg-[#00248b]/10 text-[#00248b]' : 'bg-slate-200 text-slate-600'
                    }`}
                  >
                    {listenerLabel}
                  </span>
                </div>
                <p className="text-[10px] text-[#4a5f7e] mt-0.5 leading-tight">
                  Detección automática de abonos sin comprobantes falsos
                </p>
              </div>
            </div>

            {/* Toggle button interactivo */}
            <button
              type="button"
              aria-label="Cambiar estado del listener de notificaciones"
              onClick={() => void toggleListener()}
              role="switch"
              aria-checked={isListenerActive}
              className={`relative inline-flex h-7 w-12 shrink-0 cursor-pointer rounded-full p-0.5 transition-colors duration-200 focus:outline-none ${
                isListenerActive ? 'bg-[#1a3bb0]' : 'bg-slate-300'
              }`}
            >
              <span
                className={`pointer-events-none inline-block h-6 w-6 transform rounded-full bg-white shadow-md transition duration-200 ${
                  isListenerActive ? 'translate-x-5' : 'translate-x-0'
                }`}
              />
            </button>
          </div>

          {/* Enlaces Legales & Reclamaciones */}
          <div className="space-y-1 pt-1 border-t border-[#e7eefe]">
            <a
              href={`${API_ORIGIN}/legal/privacidad`}
              target="_blank"
              rel="noopener noreferrer"
              className="w-full flex items-center justify-between p-2.5 rounded-xl hover:bg-[#eff3ff] transition text-left"
            >
              <div className="flex items-center gap-2.5">
                <Shield size={16} className="text-[#4a5f7e]" />
                <span className="text-xs font-medium text-[#151c27]">
                  Privacidad y Ley 29733 (Datos Personales)
                </span>
              </div>
              <ExternalLink size={14} className="text-[#4a5f7e]" />
            </a>
            <a
              href={`${API_ORIGIN}/reclamaciones`}
              target="_blank"
              rel="noopener noreferrer"
              className="w-full flex items-center justify-between p-2.5 rounded-xl hover:bg-[#eff3ff] transition text-left"
            >
              <div className="flex items-center gap-2.5">
                <BookOpen size={16} className="text-[#4a5f7e]" />
                <span className="text-xs font-medium text-[#151c27]">
                  Libro de Reclamaciones Virtual
                </span>
              </div>
              <ExternalLink size={14} className="text-[#4a5f7e]" />
            </a>
          </div>
        </section>

        <PlanPanel />

        {/* 6. Seguridad */}
        <section className="bg-white rounded-3xl p-4 shadow-sm border border-[#e1e8f8] space-y-3">
          <h3 className="text-xs font-black text-[#151c27] uppercase tracking-wider">Seguridad de la cuenta</h3>
          <div className="space-y-2">
            {/* Cambiar PIN */}
            <button
              type="button"
              onClick={() => setActiveModal('modal-pin')}
              className="w-full flex items-center justify-between p-3 rounded-2xl bg-[#eff3ff] hover:bg-[#e7eefe] active:scale-[0.99] transition text-left cursor-pointer border border-transparent hover:border-blue-200"
            >
              <div className="flex items-center gap-3">
                <div className="w-8 h-8 rounded-xl bg-[#d8e2ff] text-[#00248b] flex items-center justify-center">
                  <KeyRound size={18} />
                </div>
                <div>
                  <p className="text-xs font-bold text-[#151c27]">Cambiar PIN de seguridad</p>
                  <p className="text-[10px] text-[#4a5f7e]">Clave de 6 dígitos para autorizar cobros</p>
                </div>
              </div>
              <ChevronRight size={16} className="text-[#4a5f7e]" />
            </button>

            {/* Huella / FaceID */}
            <button
              type="button"
              onClick={() => void toggleBiometric()}
              role="switch"
              aria-checked={biometricEnabled}
              className="w-full flex items-center justify-between p-3 rounded-2xl bg-[#eff3ff] hover:bg-[#e7eefe] active:scale-[0.99] transition text-left cursor-pointer border border-transparent hover:border-blue-200"
            >
              <div className="flex items-center gap-3">
                <div className="w-8 h-8 rounded-xl bg-[#d8e2ff] text-[#00248b] flex items-center justify-center">
                  <Fingerprint size={18} />
                </div>
                <div>
                  <p className="text-xs font-bold text-[#151c27]">Huella digital</p>
                  <p className="text-[10px] text-[#4a5f7e]">{biometricEnabled ? 'Registrada · úsala donde Kuota te pide el PIN' : 'Sin registrar · toca para registrar tu huella'}</p>
                </div>
              </div>
              <div className={`w-10 h-5 rounded-full transition-colors ${biometricEnabled ? 'bg-[#1a3bb0]' : 'bg-slate-200'} flex items-center px-0.5`}>
                <div className={`w-4 h-4 rounded-full bg-white shadow transition-transform ${biometricEnabled ? 'translate-x-5' : 'translate-x-0'}`} />
              </div>
            </button>

            {/* Dispositivos Activos */}
            <button
              type="button"
              onClick={() => setActiveModal('modal-dispositivos')}
              className="w-full flex items-center justify-between p-3 rounded-2xl bg-[#eff3ff] hover:bg-[#e7eefe] active:scale-[0.99] transition text-left cursor-pointer border border-transparent hover:border-blue-200"
            >
              <div className="flex items-center gap-3">
                <div className="w-8 h-8 rounded-xl bg-[#d8e2ff] text-[#00248b] flex items-center justify-center">
                  <Smartphone size={18} />
                </div>
                <div>
                  <p className="text-xs font-bold text-[#151c27]">Dispositivos vinculados</p>
                  <p className="text-[10px] text-[#4a5f7e]">Revisa y desvincula los que no reconozcas</p>
                </div>
              </div>
              <ChevronRight size={16} className="text-[#4a5f7e]" />
            </button>
            {/* Límites de cobro */}
            <button
              type="button"
              onClick={() => setActiveModal('modal-limites')}
              className="w-full flex items-center justify-between p-3 rounded-2xl bg-[#eff3ff] hover:bg-[#e7eefe] active:scale-[0.99] transition text-left cursor-pointer border border-transparent hover:border-blue-200"
            >
              <div className="flex items-center gap-3">
                <div className="w-8 h-8 rounded-xl bg-[#d8e2ff] text-[#00248b] flex items-center justify-center">
                  <Gauge size={18} />
                </div>
                <div>
                  <p className="text-xs font-bold text-[#151c27]">Límites de cobro</p>
                  <p className="text-[10px] text-[#4a5f7e]">Por cobro, por día y número de cobros</p>
                </div>
              </div>
              <ChevronRight size={16} className="text-[#4a5f7e]" />
            </button>

            {/* Actividad de seguridad */}
            <button
              type="button"
              onClick={() => setActiveModal('modal-actividad')}
              className="w-full flex items-center justify-between p-3 rounded-2xl bg-[#eff3ff] hover:bg-[#e7eefe] active:scale-[0.99] transition text-left cursor-pointer border border-transparent hover:border-blue-200"
            >
              <div className="flex items-center gap-3">
                <div className="w-8 h-8 rounded-xl bg-[#d8e2ff] text-[#00248b] flex items-center justify-center">
                  <BellRing size={18} />
                </div>
                <div>
                  <p className="text-xs font-bold text-[#151c27]">Actividad de seguridad</p>
                  <p className="text-[10px] text-[#4a5f7e]">Cobros, dispositivos nuevos y cambios</p>
                </div>
              </div>
              <ChevronRight size={16} className="text-[#4a5f7e]" />
            </button>
          </div>

          <div className="p-3 rounded-xl bg-[#eff3ff] text-[10px] text-[#4a5f7e] flex items-start gap-2 border border-blue-100">
            <Info size={15} className="text-[#00248b] shrink-0 mt-0.5" />
            <span>
              Esta cuenta opera con el correo <strong className="text-[#151c27]">lucho.confecciones@gmail.com</strong> para cobros y créditos.
            </span>
          </div>
        </section>

        {/* 7. Ayuda y Soporte */}
        <section className="bg-white rounded-3xl p-4 shadow-sm border border-[#e1e8f8] space-y-3">
          <h3 className="text-xs font-black text-[#151c27] uppercase tracking-wider">Ayuda y Soporte</h3>

          {/* WhatsApp Oficial CTA */}
          <a
            href={whatsappLink('Hola Kuota, necesito ayuda con mi cuenta.\nPantalla: Mi cuenta')}
            target="_blank"
            rel="noopener noreferrer"
            className="w-full flex items-center justify-between p-3.5 rounded-2xl bg-[#00248b] hover:bg-[#1a3bb0] text-white active:scale-[0.98] transition shadow-md shadow-blue-900/20"
          >
            <div className="flex items-center gap-3">
              <div className="w-8 h-8 rounded-xl bg-white/20 flex items-center justify-center text-white">
                <Send size={18} />
              </div>
              <div className="text-left">
                <p className="text-xs font-bold">Soporte Kuota (WhatsApp oficial)</p>
                <p className="text-[10px] text-blue-200">{supportDisplay()} · Atención inmediata</p>
              </div>
            </div>
            <ChevronRight size={18} />
          </a>

          <div className="grid grid-cols-2 gap-2 pt-1">
            <button
              type="button"
              onClick={() => setActiveModal('modal-faq')}
              className="p-3 rounded-2xl bg-[#eff3ff] hover:bg-[#e7eefe] text-[#151c27] text-xs font-bold text-center transition cursor-pointer"
            >
              Preguntas frecuentes
            </button>
            <button
              type="button"
              onClick={() => setActiveModal('modal-logout')}
              className="p-3 rounded-2xl bg-red-50 text-red-700 hover:bg-red-100 text-xs font-bold text-center transition cursor-pointer"
            >
              Cerrar sesión
            </button>
          </div>
          <button
            type="button"
            onClick={() => setActiveModal('modal-cierre')}
            className="w-full pt-2 text-[11px] font-semibold text-[#4a5f7e] underline underline-offset-2 text-center cursor-pointer"
          >
            Cerrar mi cuenta y borrar mis datos
          </button>
        </section>
      </div>

      {/* ================= MODALES Y POP-UPS ================= */}
      <AnimatePresence>
        {activeModal && (
          <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 backdrop-blur-xs">
            {/* Scrim click outside */}
            <div className="absolute inset-0" onClick={closeModal} aria-hidden="true" />

            {/* Modal Container */}
            <motion.div
              ref={modalRef}
              role="dialog"
              aria-modal="true"
              aria-label="Editar datos del negocio"
              initial={{ opacity: 0, y: 120 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 120 }}
              transition={{ type: 'spring', damping: 26, stiffness: 320 }}
              className="relative w-full max-w-[390px] bg-white rounded-t-3xl p-5 shadow-2xl z-10 max-h-[85vh] overflow-y-auto"
            >
              <div className="w-12 h-1 bg-slate-300 rounded-full mx-auto mb-4" />

              {/* 1. Modal RUC */}
              {activeModal === 'modal-ruc' && (
                <div className="space-y-4">
                  <div className="flex items-center justify-between">
                    <h4 className="text-base font-black text-[#151c27]">Estado de Formalidad</h4>
                    <button aria-label="Cerrar"
                      onClick={closeModal}
                      className="w-7 h-7 rounded-full bg-[#eff3ff] flex items-center justify-center text-[#4a5f7e]"
                    >
                      <X size={16} />
                    </button>
                  </div>
                  <div className="p-4 rounded-2xl bg-[#eff3ff] space-y-1">
                    <p className="text-[11px] text-[#4a5f7e]">Tu RUC</p>
                    <p className="text-sm font-black text-[#151c27]">
                      {selectedRucType === 'NONE' ? 'Sin RUC registrado' : `RUC ${selectedRucType} · ${rucNumber}`}
                    </p>
                  </div>
                  <p className="text-[11px] text-[#4a5f7e] leading-relaxed">
                    Tu RUC se valida con SUNAT al crear tu cuenta y no se puede cambiar desde la app. Si necesitas corregirlo, escríbenos desde Ayuda.
                  </p>
                  <button
                    type="button"
                    onClick={closeModal}
                    className="w-full h-12 rounded-full bg-[#1a3bb0] hover:bg-[#00248b] text-white text-xs font-bold shadow-md active:scale-95 transition cursor-pointer"
                  >
                    Entendido
                  </button>
                </div>
              )}

              {/* 2. Modal Rubro y Zona */}
              {activeModal === 'modal-rubro' && (
                <div className="space-y-4">
                  <div className="flex items-center justify-between">
                    <h4 className="text-base font-black text-[#151c27]">Rubro y Zona Operativa</h4>
                    <button aria-label="Cerrar"
                      onClick={closeModal}
                      className="w-7 h-7 rounded-full bg-[#eff3ff] flex items-center justify-center text-[#4a5f7e]"
                    >
                      <X size={16} />
                    </button>
                  </div>
                  <p className="text-xs text-[#4a5f7e]">
                    Mejora las ofertas de financiamiento de proveedores locales ajustando tu zona.
                  </p>
                  <div className="space-y-3">
                    <div>
                      <label className="text-xs text-[#4a5f7e] font-semibold block mb-1">Rubro Comercial</label>
                      <select
                        value={rubro}
                        onChange={(e) => setRubro(e.target.value)}
                        className="w-full h-11 px-3.5 rounded-xl bg-white border border-[#c5c5d6] text-xs font-semibold text-[#151c27] focus:outline-none focus:ring-2 focus:ring-[#00248b]"
                      >
                        <option>Textil y Confección</option>
                        <option>Bodega y Minimarket</option>
                        <option>Gastronomía y Cafetería</option>
                        <option>Calzado y Cuero</option>
                        <option>Tecnología y Accesorios</option>
                      </select>
                    </div>
                    <div>
                      <label className="text-xs text-[#4a5f7e] font-semibold block mb-1">Zona Comercial Principal</label>
                      <select
                        value={zona}
                        onChange={(e) => setZona(e.target.value)}
                        className="w-full h-11 px-3.5 rounded-xl bg-white border border-[#c5c5d6] text-xs font-semibold text-[#151c27] focus:outline-none focus:ring-2 focus:ring-[#00248b]"
                      >
                        <option>Gamarra (La Victoria)</option>
                        <option>Mesa Redonda / Mercado Central</option>
                        <option>Polvos Azules (Cercado)</option>
                        <option>Huamantanga (Puente Piedra)</option>
                        <option>Otro emporio o local independiente</option>
                      </select>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      showToast('Datos de ubicación y rubro guardados');
                      closeModal();
                    }}
                    className="w-full h-12 rounded-full bg-[#1a3bb0] hover:bg-[#00248b] text-white text-xs font-bold shadow-md active:scale-95 transition cursor-pointer"
                  >
                    Actualizar Datos
                  </button>
                </div>
              )}

              {/* 3. Modal Listener Alert */}
              {activeModal === 'modal-listener-alert' && (
                <div className="space-y-4 text-center">
                  <div className="w-12 h-12 rounded-2xl bg-red-100 text-red-600 flex items-center justify-center mx-auto">
                    <AlertTriangle size={28} />
                  </div>
                  <h4 className="text-base font-black text-[#151c27]">¡Alerta Crítica!</h4>
                  <p className="text-xs text-[#4a5f7e] leading-relaxed">
                    Desactivar el listener suspenderá tus cobros y validaciones automáticas de{' '}
                    <strong className="text-[#151c27]">Yape y Plin en tiempo real</strong>. Tus clientes no podrán validar pagos por código QR sin intervención manual.
                  </p>
                  <div className="flex flex-col gap-2 pt-2">
                    <button
                      type="button"
                      onClick={closeModal}
                      className="w-full h-11 rounded-full bg-[#1a3bb0] hover:bg-[#00248b] text-white text-xs font-bold shadow-md active:scale-95 transition cursor-pointer"
                    >
                      Mantener Listener Activo
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        void disableListener().then(() => setListenerState(listenerStatus()));
                        closeModal();
                        showToast('Listener suspendido');
                      }}
                      className="w-full h-11 rounded-full bg-[#eff3ff] text-red-600 hover:bg-red-50 text-xs font-bold active:scale-95 transition cursor-pointer"
                    >
                      Desactivar bajo mi riesgo
                    </button>
                  </div>
                </div>
              )}

              {/* 4. Cambiar PIN (backend real) */}
              {activeModal === 'modal-pin' && <ChangePinPanel onClose={closeModal} />}
              {activeModal === 'modal-cierre' && (
                <CloseAccountPanel
                  onClose={closeModal}
                  onClosed={() => {
                    clearPendingSales();
                    closeModal();
                    if (onLogout) { onLogout(); } else { onBack(); }
                  }}
                />
              )}

              {/* 5. Dispositivos, límites y actividad de Kuota Payments */}
              {activeModal === 'modal-dispositivos' && <DevicesPanel onClose={closeModal} />}
              {activeModal === 'modal-limites' && <LimitsPanel onClose={closeModal} />}
              {activeModal === 'modal-actividad' && <SecurityActivityPanel onClose={closeModal} />}

              {/* 6. Modal Historial Pagos */}
              {activeModal === 'modal-pagos' && (
                <div className="space-y-4">
                  <div className="flex items-center justify-between">
                    <h4 className="text-base font-black text-[#151c27]">Historial de Cuotas aKuotas!</h4>
                    <button aria-label="Cerrar"
                      onClick={closeModal}
                      className="w-7 h-7 rounded-full bg-[#eff3ff] flex items-center justify-center text-[#4a5f7e]"
                    >
                      <X size={16} />
                    </button>
                  </div>
                  <div className="space-y-2">
                    {history === null && <p className="text-xs text-[#4a5f7e] text-center py-4">Cargando…</p>}
                    {history === 'error' && <p className="text-xs text-red-600 text-center py-4">No pudimos cargar tu historial. Inténtalo de nuevo.</p>}
                    {Array.isArray(history) && history.length === 0 && (
                      <p className="text-xs text-[#4a5f7e] text-center py-4">Todavía no has pagado ninguna cuota.</p>
                    )}
                    {Array.isArray(history) && history.map((h) => (
                      <div key={h.id} className="p-3 rounded-2xl bg-[#eff3ff] flex justify-between items-center">
                        <div>
                          <p className="text-xs font-bold text-[#151c27]">Cuota {h.number}/{h.total}{h.provider_name ? ` - ${h.provider_name}` : ''}</p>
                          <p className="text-[10px] text-[#4a5f7e]">
                            {h.paid_at ? `Pagada el ${new Date(`${h.paid_at.replace(' ', 'T')}Z`).toLocaleDateString('es-PE', { day: 'numeric', month: 'short', timeZone: 'America/Lima' })}` : 'Pagada'}
                            {h.late_days > 0 ? ` · ${h.late_days} día${h.late_days === 1 ? '' : 's'} de atraso` : ' · A tiempo'}
                          </p>
                        </div>
                        <span className="text-xs font-extrabold text-[#00248b]">S/ {(h.amount_cents / 100).toFixed(2)}</span>
                      </div>
                    ))}
                  </div>
                  <h5 className="text-xs font-black text-[#151c27] pt-1">Mis compras a crédito</h5>
                  <div className="space-y-2">
                    {purchases === null && <p className="text-xs text-[#4a5f7e] text-center py-2">Cargando…</p>}
                    {purchases === 'error' && <p className="text-xs text-red-600 text-center py-2">No pudimos cargar tus compras.</p>}
                    {Array.isArray(purchases) && purchases.length === 0 && (
                      <p className="text-xs text-[#4a5f7e] text-center py-2">Todavía no has hecho compras a crédito.</p>
                    )}
                    {Array.isArray(purchases) && purchases.map((p) => (
                      <div key={p.id} className="p-3 rounded-2xl bg-[#eff3ff] flex justify-between items-center">
                        <div className="min-w-0">
                          <p className="text-xs font-bold text-[#151c27] truncate">{p.provider_name || 'Proveedor'}{p.receipt_number ? ` · ${p.receipt_number}` : ''}</p>
                          <p className="text-[10px] text-[#4a5f7e]">
                            {new Date(`${p.issued_at.replace(' ', 'T')}Z`).toLocaleDateString('es-PE', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'America/Lima' })}
                            {' · '}{p.settled_at ? 'Pagada' : `${p.paid_installments}/${p.installments_count} cuotas pagadas`}
                          </p>
                        </div>
                        <div className="flex items-center gap-2 shrink-0 ml-2">
                          <span className="text-xs font-extrabold text-[#00248b]">S/ {(p.total_cents / 100).toFixed(2)}</span>
                          <button
                            type="button"
                            aria-label={`Compartir recibo ${p.receipt_number ?? ''}`.trim()}
                            onClick={() => void shareReceipt(p)}
                            className="w-7 h-7 rounded-full bg-white text-[#1a3bb0] flex items-center justify-center cursor-pointer"
                          >
                            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">share</span>
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={closeModal}
                    className="w-full h-12 rounded-full bg-[#1a3bb0] hover:bg-[#00248b] text-white text-xs font-bold shadow-md active:scale-95 transition cursor-pointer"
                  >
                    Entendido
                  </button>
                </div>
              )}

              {/* 7. Modal Dashboard Financiero */}
              {activeModal === 'modal-dashboard' && (
                <div className="space-y-4">
                  <div className="flex items-center justify-between">
                    <h4 className="text-base font-black text-[#151c27]">Balance del Mes</h4>
                    <button aria-label="Cerrar"
                      onClick={closeModal}
                      className="w-7 h-7 rounded-full bg-[#eff3ff] flex items-center justify-center text-[#4a5f7e]"
                    >
                      <X size={16} />
                    </button>
                  </div>
                  {monthly === null && <p className="text-xs text-[#4a5f7e] text-center py-4">Cargando…</p>}
                  {monthly === 'error' && <p className="text-xs text-red-600 text-center py-4">No pudimos cargar tu balance. Inténtalo de nuevo.</p>}
                  {monthly && monthly !== 'error' && (
                    <div className="space-y-2.5">
                      {([
                        ['Cobros con link o tarjeta', 'Kuota Payments', monthly.payment_link],
                        ['Abonos Yape y Plin', 'Detectados por Kuota', monthly.wallet],
                        ['Ventas anotadas a mano', 'Registradas por ti', monthly.manual]
                      ] as const).map(([title, hint, c]) => {
                        const count = c.verified.count + c.declared.count;
                        const total = c.verified.total_cents + c.declared.total_cents;
                        return (
                          <div key={title} className="p-3.5 rounded-2xl bg-[#eff3ff]">
                            <p className="text-[11px] text-[#4a5f7e]">{title}</p>
                            <p className="text-xl font-black text-[#00248b] mt-0.5">S/ {(total / 100).toFixed(2)}</p>
                            <p className="text-[10px] text-[#4a5f7e] mt-0.5">
                              {count === 0 ? 'Sin movimientos este mes' : `${count} venta${count === 1 ? '' : 's'} · ${hint}${c.declared.count > 0 ? ` · ${c.declared.count} sin comprobar` : ''}`}
                            </p>
                          </div>
                        );
                      })}
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={closeModal}
                    className="w-full h-12 rounded-full bg-[#1a3bb0] hover:bg-[#00248b] text-white text-xs font-bold shadow-md active:scale-95 transition cursor-pointer"
                  >
                    Cerrar Balance
                  </button>
                </div>
              )}

              {/* 8. Modal Productos */}
              {activeModal === 'modal-productos' && (
                <div className="space-y-4">
                  <div className="flex items-center justify-between">
                    <h4 className="text-base font-black text-[#151c27]">
                      Catálogo de Productos
                      {catalogProducts !== null && <span className="ml-2 text-xs font-bold text-[#4a5f7e]">{catalogProducts.length}/50</span>}
                    </h4>
                    <button aria-label="Cerrar"
                      onClick={closeModal}
                      className="w-7 h-7 rounded-full bg-[#eff3ff] flex items-center justify-center text-[#4a5f7e]"
                    >
                      <X size={16} />
                    </button>
                  </div>
                  <div className="space-y-2">
                    {catalogError && (
                      <div role="alert" className="text-xs text-[#93000a] bg-[#ffdad6] rounded-2xl p-3 text-center">
                        No pudimos cargar tu catálogo.{' '}
                        <button type="button" className="font-bold underline" onClick={() => setCatalogError(false)}>Reintentar</button>
                      </div>
                    )}
                    {catalogProducts === null && !catalogError && (
                      <p className="text-xs text-[#4a5f7e] text-center py-4">Cargando catálogo…</p>
                    )}
                    {catalogProducts !== null && catalogProducts.length === 0 && (
                      <p className="text-xs text-[#4a5f7e] text-center py-4">Aún no tienes productos registrados.</p>
                    )}
                    {catalogProducts !== null && catalogProducts.map((p: any) => (
                      <CatalogRow key={`${p.id}:${p.name}:${p.price_cents}`} product={p} onChanged={() => setCatalogProducts(null)} />
                    ))}
                  </div>
                  <div className="space-y-2">
                    <label className={`block w-full h-11 rounded-full border border-[#1a3bb0] text-[#1a3bb0] text-xs font-bold flex items-center justify-center cursor-pointer ${importState.kind === 'busy' ? 'opacity-60 pointer-events-none' : ''}`}>
                      {importState.kind === 'busy' ? 'Importando…' : 'Importar desde archivo CSV'}
                      <input
                        type="file"
                        accept=".csv,text/csv,text/plain"
                        className="sr-only"
                        onChange={async (e) => {
                          const file = e.target.files?.[0];
                          e.target.value = '';
                          if (!file) return;
                          setImportState({ kind: 'busy' });
                          try {
                            const r = await api.importProducts(await file.text());
                            setImportState({ kind: 'done', imported: r.imported, skipped: r.skipped.map((x) => (x.line ? `Línea ${x.line}: ${x.reason}` : x.reason)) });
                            setCatalogProducts(null);
                          } catch (err: any) {
                            setImportState({ kind: 'error', message: err?.message || 'No pudimos importar el archivo.' });
                          }
                        }}
                      />
                    </label>
                    <p className="text-[11px] text-[#4a5f7e] text-center">Una línea por producto: nombre;precio (ej. Pan;1.50). Hasta 50 productos.</p>
                    {importState.kind === 'error' && <p role="alert" className="text-xs text-[#93000a] text-center">{importState.message}</p>}
                    {importState.kind === 'done' && (
                      <div role="status" className="text-xs text-[#151c27] bg-[#eff3ff] rounded-2xl p-3">
                        <p className="font-bold">{importState.imported === 0 ? 'No se importó ningún producto.' : `Importamos ${importState.imported} producto${importState.imported === 1 ? '' : 's'}.`}</p>
                        {importState.skipped.length > 0 && (
                          <ul className="mt-1 list-disc pl-4 text-[#4a5f7e]">
                            {importState.skipped.slice(0, 5).map((m) => <li key={m}>{m}</li>)}
                            {importState.skipped.length > 5 && <li>y {importState.skipped.length - 5} más</li>}
                          </ul>
                        )}
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={closeModal}
                    className="w-full h-12 rounded-full bg-[#1a3bb0] hover:bg-[#00248b] text-white text-xs font-bold shadow-md active:scale-95 transition cursor-pointer"
                  >
                    Cerrar Catálogo
                  </button>
                </div>
              )}

              {/* 9. Modal Facturas y Boletas */}
              {activeModal === 'modal-facturas' && (
                <div className="space-y-4">
                  <div className="flex items-center justify-between">
                    <h4 className="text-base font-black text-[#151c27]">Comprobantes Emitidos</h4>
                    <button aria-label="Cerrar"
                      onClick={closeModal}
                      className="w-7 h-7 rounded-full bg-[#eff3ff] flex items-center justify-center text-[#4a5f7e]"
                    >
                      <X size={16} />
                    </button>
                  </div>
                  <div className="p-4 rounded-2xl bg-[#eff3ff] text-xs text-[#4a5f7e] leading-relaxed">
                    Kuota todavía no emite boletas ni facturas electrónicas. Cuando esté disponible, tus comprobantes aparecerán aquí.
                  </div>
                  <button
                    type="button"
                    onClick={closeModal}
                    className="w-full h-12 rounded-full bg-[#1a3bb0] hover:bg-[#00248b] text-white text-xs font-bold shadow-md active:scale-95 transition cursor-pointer"
                  >
                    Entendido
                  </button>
                </div>
              )}

              {/* 10. Modal FAQ */}
              {activeModal === 'modal-faq' && (
                <div className="space-y-4">
                  <div className="flex items-center justify-between">
                    <h4 className="text-base font-black text-[#151c27]">Preguntas Frecuentes</h4>
                    <button aria-label="Cerrar"
                      onClick={closeModal}
                      className="w-7 h-7 rounded-full bg-[#eff3ff] flex items-center justify-center text-[#4a5f7e]"
                    >
                      <X size={16} />
                    </button>
                  </div>
                  <FaqList />
                  <button
                    type="button"
                    onClick={closeModal}
                    className="w-full h-12 rounded-full bg-[#1a3bb0] hover:bg-[#00248b] text-white text-xs font-bold shadow-md active:scale-95 transition cursor-pointer"
                  >
                    Cerrar
                  </button>
                </div>
              )}
              {/* Modal Logout */}
              {activeModal === 'modal-logout' && (
                <div className="space-y-5">
                  <div className="flex flex-col items-center text-center space-y-2 pt-2">
                    <div className="w-14 h-14 rounded-full bg-red-50 flex items-center justify-center">
                      <LogOut size={26} className="text-red-600" />
                    </div>
                    <h4 className="text-base font-black text-[#151c27]">Cerrar sesión</h4>
                    <p className="text-xs text-[#4a5f7e] leading-relaxed">
                      ¿Estás seguro que deseas cerrar tu sesión de Kuota? Tendrás que ingresar tus credenciales para volver a acceder.
                    </p>
                  </div>
                  <div className="grid grid-cols-2 gap-3 pt-1">
                    <button
                      type="button"
                      onClick={closeModal}
                      className="h-12 rounded-2xl bg-[#eff3ff] hover:bg-[#e7eefe] text-[#151c27] text-xs font-bold transition cursor-pointer"
                    >
                      Cancelar
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        closeModal();
                        if (onLogout) { onLogout(); } else { onBack(); }
                      }}
                      className="h-12 rounded-2xl bg-red-500 hover:bg-red-600 text-white text-xs font-bold transition cursor-pointer shadow-md shadow-red-200"
                    >
                      Sí, cerrar sesión
                    </button>
                  </div>
                </div>
              )}
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
};
