// App del Comprador · B1–B7 & B9 (Inicio, Chat, Propuestas, 360 Pay Modo A, Pedidos, Presupuesto con PIN, Auto 3c)
// + B8 Mis preferencias y lo que el agente aprendió (Ley 29733) + U8 Mi cuenta y seguridad.
import React, { useEffect, useState } from 'react';
import { v2Api, type BuyerProfile } from '../../api/v2';
import { v3Api, type BuyerBudgetSummary } from '../../api/v3';
import { hasSupportWhatsApp, supportDisplay, whatsappLink } from '../../config/support';
import { useToast } from '../../components/toast-context';
import { LoadState } from '../../components/LoadState';
import { Avatar } from '../../components/Avatar';
import { PhotoSourceSheet } from '../../components/PhotoSourceSheet';
import { BuyerAgenticHome } from '../v3/BuyerAgenticHome';
import { BuyerNetworkView } from '../v3/BuyerNetworkView';
import { ComplaintsBookModal } from '../../components/ComplaintsBookModal';
import { LegalDocumentModal, type LegalDocTab } from '../../components/LegalDocumentModal';
import { useConsumerHardware, type ComfortModePreference } from '../../hooks/useConsumerHardware';
import type { StoreOrder } from '../../api/v3';
import {
  BookOpen,
  Brain,
  Camera,
  ChevronRight,
  Compass,
  ExternalLink,
  KeyRound,
  LogOut,
  MessageCircle,
  Send,
  Shield,
  Smartphone,
  Store,
  Trash2
} from 'lucide-react';

interface BuyerAppProps {
  activeTab: 'buyer_home' | 'buyer_network' | 'buyer_prefs' | 'buyer_account';
  onTabChange: (tab: 'buyer_home' | 'buyer_network' | 'buyer_prefs' | 'buyer_account') => void;
  onLogout: () => void;
  hasCommerceAccount?: boolean;
  onSwitchToCommerce?: () => void;
  onOpenTour?: () => void;
}

const CATEGORIES = [
  'Ropa y moda',
  'Calzado',
  'Bodega y alimentos',
  'Restaurantes y cafés',
  'Tecnología',
  'Hogar y decoración',
  'Belleza y cuidado',
  'Deportes y mascotas'
];

const FREQUENCIES = [
  { id: 'WEEKLY', label: 'Cada semana' },
  { id: 'BIWEEKLY', label: 'Cada quincena' },
  { id: 'MONTHLY', label: 'Una vez al mes' },
  { id: 'OCCASIONAL', label: 'Ocasional' }
];

export const BuyerApp: React.FC<BuyerAppProps> = ({
  activeTab,
  onTabChange,
  onLogout,
  hasCommerceAccount = false,
  onSwitchToCommerce,
  onOpenTour
}) => {
  const toast = useToast();
  const { profile: hwProfile, metrics: uxMetrics, setPreference: setComfortPref } = useConsumerHardware();
  const [profile, setProfile] = useState<BuyerProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [retryTick, setRetryTick] = useState(0);
  const [saving, setSaving] = useState(false);
  const [agentShortcut, setAgentShortcut] = useState<{ storeSlug: string; storeName: string; prompt?: string } | null>(null);
  const [directPayOrder, setDirectPayOrder] = useState<StoreOrder | null>(null);
  const [openLimitsShortcut, setOpenLimitsShortcut] = useState(false);
  const [complaintsOpen, setComplaintsOpen] = useState(false);
  const [legalTab, setLegalTab] = useState<LegalDocTab | null>(null);

  // B8 / U7 editable state + lo que el agente aprendió (borrable Ley 29733)
  const [categories, setCategories] = useState<string[]>([]);
  const [brands, setBrands] = useState('');
  const [restrictions, setRestrictions] = useState('');
  const [frequency, setFrequency] = useState('WEEKLY');
  const [learned, setLearned] = useState<BuyerBudgetSummary['learned_preferences']>([]);

  // U8 editable state + seguridad (PIN y dispositivos)
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [waAuthorized, setWaAuthorized] = useState(true);
  const [showPinForm, setShowPinForm] = useState(false);
  const [curPin, setCurPin] = useState('');
  const [newPin, setNewPin] = useState('');
  const [confirmNewPin, setConfirmNewPin] = useState('');
  const [showDevices, setShowDevices] = useState(false);
  const [devices, setDevices] = useState<Array<{ id: string; device_label: string; last_seen_at: string; revoked_at?: string | null }>>([]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteReason, setDeleteReason] = useState('');
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [photoSheet, setPhotoSheet] = useState(false);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const formatPePhone = (p?: string | null) => (!p ? '' : p.startsWith('+') ? p : `+51 ${p}`);

  const handleCroppedAvatar = async (dataUrl: string) => {
    setAvatarBusy(true);
    try {
      const r = await v2Api.setBuyerAvatar(dataUrl);
      setProfile((p) => (p ? { ...p, avatar_url: r.avatar_url } : p));
      toast.success('Foto de perfil actualizada.');
    } catch (e: any) {
      toast.error(e?.message || 'No pudimos guardar tu foto.');
    } finally {
      setAvatarBusy(false);
    }
  };

  const handleRemoveAvatar = async () => {
    setAvatarBusy(true);
    try {
      await v2Api.removeBuyerAvatar();
      setProfile((p) => (p ? { ...p, avatar_url: null } : p));
      toast.info('Quitaste tu foto de perfil.');
    } catch (e: any) {
      toast.error(e?.message || 'No pudimos quitar tu foto.');
    } finally {
      setAvatarBusy(false);
    }
  };

  useEffect(() => {
    let alive = true;
    v2Api
      .getBuyerMe()
      .then((me) => {
        if (!alive) return;
        setProfile(me);
        setLoadError(false);
        setCategories(Array.isArray(me.preferences?.categories) ? me.preferences.categories : []);
        setBrands(me.preferences?.brands_or_tastes || '');
        setRestrictions(me.preferences?.restrictions || '');
        setFrequency(me.preferences?.frequency || 'WEEKLY');
        setFullName(me.full_name || '');
        setEmail(me.email || '');
        setWaAuthorized(Boolean(me.whatsapp_authorized));
        v3Api.getBuyerBudget().then((b) => alive && setLearned(b.learned_preferences || [])).catch(() => {});
      })
      .catch(() => {
        if (alive) {
          setLoadError(true);
          toast.error('No pudimos cargar tu perfil de comprador.');
        }
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [toast, retryTick]);

  const savePrefs = async () => {
    setSaving(true);
    try {
      const updated = await v2Api.updateBuyerPreferences({
        categories,
        brands_or_tastes: brands.trim(),
        restrictions: restrictions.trim(),
        frequency
      });
      setProfile(updated);
      toast.success('Preferencias actualizadas');
    } catch (e: any) {
      toast.error(e?.message || 'No pudimos guardar tus preferencias.');
    } finally {
      setSaving(false);
    }
  };

  const saveAccount = async () => {
    if (fullName.trim().length < 2) {
      toast.error('Ingresa tu nombre completo.');
      return;
    }
    setSaving(true);
    try {
      const updated = await v2Api.updateBuyerProfile({
        full_name: fullName.trim(),
        email: email.trim(),
        whatsapp_authorized: waAuthorized
      });
      setProfile(updated);
      toast.success('Datos de tu cuenta guardados');
    } catch (e: any) {
      toast.error(e?.message || 'No pudimos actualizar tu cuenta.');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteAccount = async () => {
    setSaving(true);
    try {
      await v2Api.deleteBuyerAccount(deleteReason.trim() || 'USER_REQUESTED');
      toast.info('Solicitud de eliminación registrada (Ley 29733).');
      onLogout();
    } catch (e: any) {
      toast.error(e?.message || 'No pudimos eliminar tu cuenta.');
    } finally {
      setSaving(false);
    }
  };

  if ((loading || loadError) && !profile) {
    return (
      <div className="flex-1 flex flex-col justify-center bg-[#E6EDFD] p-4 space-y-3">
        <LoadState
          error={loadError}
          onRetry={() => {
            setLoading(true);
            setLoadError(false);
            setRetryTick((n) => n + 1);
          }}
        />
        {loadError && (
          <button
            type="button"
            onClick={onLogout}
            className="mx-auto px-5 py-2.5 rounded-full bg-[#FFFEFF] border border-[#AFC5F6] text-xs font-semibold text-[#1A3BB0] cursor-pointer"
          >
            Cerrar sesión e ingresar de nuevo
          </button>
        )}
      </div>
    );
  }

  // ── B1–B7 & B9 · Inicio del Comprador (Límites obligatorios + Agente + 360 Pay Modo A) ──
  if (activeTab === 'buyer_home') {
    const savedPrefsTotal =
      categories.length +
      (brands.trim() ? 1 : 0) +
      (restrictions.trim() ? 1 : 0) +
      (learned?.length || 0);
    return (
      <BuyerAgenticHome
        buyerName={profile?.full_name || 'Comprador'}
        savedPreferencesCount={savedPrefsTotal}
        hasCommerceAccount={hasCommerceAccount}
        onSwitchToCommerce={onSwitchToCommerce}
        onOpenPrefs={() => onTabChange('buyer_prefs')}
        onOpenNetwork={() => onTabChange('buyer_network')}
        agentShortcut={agentShortcut}
        onConsumeAgentShortcut={() => setAgentShortcut(null)}
        directPayOrder={directPayOrder}
        onConsumeDirectPayOrder={() => setDirectPayOrder(null)}
        openLimitsShortcut={openLimitsShortcut}
        onConsumeLimitsShortcut={() => setOpenLimitsShortcut(false)}
        onOpenTour={onOpenTour}
      />
    );
  }

  // ── Red de Comercios Kuota Commerce ───────────────────────────────────────────
  if (activeTab === 'buyer_network') {
    return (
      <BuyerNetworkView
        onShopWithAgent={(storeSlug, storeName, prompt) => {
          setAgentShortcut({ storeSlug, storeName, prompt });
          onTabChange('buyer_home');
        }}
        onDirectOrderCreated={(ord) => {
          setDirectPayOrder(ord);
          onTabChange('buyer_home');
        }}
        onLimitsRequired={() => {
          setOpenLimitsShortcut(true);
          onTabChange('buyer_home');
        }}
        onOpenTour={onOpenTour}
      />
    );
  }

  // ── B8 · Mis preferencias + Lo que el agente aprendió (editable y borrable · Ley 29733) ──
  if (activeTab === 'buyer_prefs') {
    return (
      <div className="flex-1 p-4 space-y-4 bg-[#E6EDFD] overflow-y-auto pb-8">
        <div>
          <h1 className="font-display text-xl font-bold text-[#0B2545] tracking-[-0.02em]">Mis preferencias</h1>
          <p className="text-xs text-[#4A5F7E]">Controlas lo que tu agente sabe y recuerda.</p>
        </div>

        <section className="p-4 rounded-[24px] kuota-card space-y-3">
          <h2 className="font-display text-xs font-semibold text-[#4A5F7E]">Categorías de interés</h2>
          <div className="flex flex-wrap gap-2">
            {CATEGORIES.map((cat) => {
              const active = categories.includes(cat);
              return (
                <button
                  key={cat}
                  type="button"
                  aria-pressed={active}
                  onClick={() =>
                    setCategories((prev) => (prev.includes(cat) ? prev.filter((c) => c !== cat) : [...prev, cat]))
                  }
                  className={`px-3.5 py-1.5 rounded-full text-xs font-semibold border transition cursor-pointer ${
                    active
                      ? 'bg-[#1A3BB0] text-[#FFFEFF] border-[#1A3BB0]'
                      : 'bg-[#E6EDFD]/70 text-[#0B2545] border-[#AFC5F6]/70'
                  }`}
                >
                  {cat}
                </button>
              );
            })}
          </div>
        </section>

        <section className="p-4 rounded-[24px] kuota-card space-y-3">
          <label className="block space-y-1">
            <span className="font-display text-xs font-semibold text-[#0B2545]">Marcas, gustos o tallas</span>
            <textarea
              rows={3}
              value={brands}
              onChange={(e) => setBrands(e.target.value)}
              placeholder="Ej. Ropa algodón pima, café orgánico, entregas en Miraflores…"
              className="w-full p-3 rounded-[16px] bg-[#FFFEFF] border border-[#AFC5F6] text-xs outline-none focus:border-[#1A3BB0]"
            />
          </label>
          <label className="block space-y-1">
            <span className="font-display text-xs font-semibold text-[#0B2545]">Restricciones o notas</span>
            <input
              type="text"
              value={restrictions}
              onChange={(e) => setRestrictions(e.target.value)}
              placeholder="Ej. Sin azúcar, alergias, horario preferido"
              className="w-full h-11 px-3.5 rounded-[16px] bg-[#FFFEFF] border border-[#AFC5F6] text-xs outline-none focus:border-[#1A3BB0]"
            />
          </label>
          <div className="space-y-1.5">
            <span className="font-display text-xs font-semibold text-[#0B2545] block">Frecuencia de compra</span>
            <div className="grid grid-cols-2 gap-2">
              {FREQUENCIES.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setFrequency(f.id)}
                  className={`p-2.5 rounded-full border text-xs font-semibold cursor-pointer ${
                    frequency === f.id
                      ? 'bg-[#1A3BB0] border-[#1A3BB0] text-[#FFFEFF]'
                      : 'bg-[#FFFEFF] border-[#AFC5F6]/70 text-[#4A5F7E]'
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>
        </section>

        <button
          type="button"
          disabled={saving}
          onClick={() => void savePrefs()}
          className="w-full h-12 rounded-full lg-btn-primary text-[#FFFEFF] font-display font-semibold text-sm cursor-pointer disabled:opacity-60"
        >
          {saving ? 'Guardando…' : 'Guardar cambios'}
        </button>

        {/* B8 · Lo que el agente aprendió de tus compras y valoraciones */}
        <section className="p-4 rounded-[24px] kuota-card space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-display text-xs font-semibold text-[#4A5F7E] flex items-center gap-1.5">
              <Brain size={14} className="text-[#1A3BB0]" /> Lo que tu agente aprendió ({learned.length})
            </h2>
            {learned.length > 0 && (
              <button
                type="button"
                onClick={async () => {
                  try {
                    await v3Api.clearBuyerLearnedPrefs();
                    setLearned([]);
                    toast.info('Memoria del agente borrada por completo.');
                  } catch (e: any) {
                    toast.error(e?.message || 'No pudimos borrar los recuerdos.');
                  }
                }}
                className="text-[11px] font-semibold text-red-600 cursor-pointer"
              >
                Borrar todo
              </button>
            )}
          </div>
          {learned.length === 0 ? (
            <p className="text-xs text-[#4A5F7E]">
              Cuando valores tus pedidos entregados, tu agente recordará aquí tus comercios favoritos o vetados. Puedes borrarlos cuando quieras.
            </p>
          ) : (
            <div className="space-y-2">
              {learned.map((item) => (
                <div key={item.id} className="p-2.5 rounded-[18px] bg-[#E6EDFD]/60 border border-[#AFC5F6]/70 flex items-center justify-between gap-2">
                  <p className="text-xs font-semibold text-[#0B2545]">{item.label}</p>
                  <button
                    type="button"
                    aria-label="Borrar recuerdo"
                    onClick={async () => {
                      try {
                        const r = await v3Api.deleteBuyerLearnedPref(item.id);
                        setLearned(r.items || []);
                        toast.info('Recuerdo eliminado.');
                      } catch (e: any) {
                        toast.error(e?.message || 'No pudimos eliminar el recuerdo.');
                      }
                    }}
                    className="p-1.5 rounded-full text-red-600 hover:bg-red-50 cursor-pointer shrink-0"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    );
  }

  // ── U8 · Mi cuenta del Comprador ─────────────────────────────────────────────
  return (
    <div className="flex-1 p-4 space-y-4 bg-[#E6EDFD] overflow-y-auto pb-8">
      <ComplaintsBookModal
        open={complaintsOpen}
        onClose={() => setComplaintsOpen(false)}
        prefill={{
          fullName: profile?.full_name || fullName,
          phone: profile?.phone,
          email: profile?.email || email,
          defaultService: 'Comercio Agéntico (compras IA, MCP y 360 Pay)'
        }}
      />
      <LegalDocumentModal
        open={legalTab !== null}
        initialTab={legalTab || 'privacy'}
        onClose={() => setLegalTab(null)}
      />
      {photoSheet && (
        <PhotoSourceSheet
          hasPhoto={!!profile?.avatar_url}
          title="Foto de perfil"
          onCropped={handleCroppedAvatar}
          onRemove={() => void handleRemoveAvatar()}
          onClose={() => setPhotoSheet(false)}
        />
      )}

      <div className="p-4 rounded-[24px] kuota-card flex items-center gap-3.5">
        <button
          type="button"
          disabled={avatarBusy}
          onClick={() => setPhotoSheet(true)}
          aria-label="Cambiar foto de perfil"
          className="relative shrink-0 rounded-full cursor-pointer"
        >
          <Avatar url={profile?.avatar_url} name={profile?.full_name || 'Comprador'} size={58} />
          <span className="absolute -bottom-1 -right-1 w-6 h-6 rounded-full bg-[#1A3BB0] border-2 border-[#FFFEFF] text-[#FFFEFF] flex items-center justify-center shadow-sm">
            <Camera size={12} />
          </span>
        </button>
        <div className="min-w-0 flex-1">
          <h1 className="font-display text-base font-bold text-[#0B2545] truncate">{profile?.full_name || 'Mi cuenta'}</h1>
          <p className="text-xs text-[#4A5F7E] tabular-nums">{formatPePhone(profile?.phone)}</p>
          <button
            type="button"
            onClick={() => setPhotoSheet(true)}
            className="font-display text-[11px] font-semibold text-[#1A3BB0] mt-0.5 cursor-pointer"
          >
            {profile?.avatar_url ? 'Editar foto de perfil' : '+ Agregar foto de perfil'}
          </button>
        </div>
      </div>

      {hasCommerceAccount && onSwitchToCommerce && (
        <button
          type="button"
          onClick={onSwitchToCommerce}
          className="w-full p-3.5 rounded-[24px] lg-hero-sapphire text-[#FFFEFF] flex items-center justify-between gap-3 text-left cursor-pointer active:scale-[0.99] transition"
        >
          <div className="relative z-10 flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-full bg-white/15 flex items-center justify-center shrink-0">
              <Store size={18} />
            </div>
            <div className="min-w-0">
              <p className="font-display text-xs font-bold">Cambiar a «Soy comercio»</p>
              <p className="text-[11px] text-[#AFC5F6] truncate">Ventas, Validador Yape/Plin, KuotaPay y Tienda</p>
            </div>
          </div>
          <span className="relative z-10 font-display text-[11px] font-semibold bg-white/18 px-3 py-1 rounded-full shrink-0">Entrar</span>
        </button>
      )}

      <section className="p-4 rounded-[24px] kuota-card space-y-3">
        <h2 className="font-display text-xs font-semibold text-[#4A5F7E]">Tus datos</h2>
        <label className="block space-y-1">
          <span className="font-display text-xs font-semibold text-[#0B2545]">Nombre completo</span>
          <input
            type="text"
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            className="w-full h-11 px-3.5 rounded-[16px] bg-[#FFFEFF] border border-[#AFC5F6] text-xs font-semibold text-[#0B2545] outline-none focus:border-[#1A3BB0]"
          />
        </label>
        <label className="block space-y-1">
          <span className="font-display text-xs font-semibold text-[#0B2545]">Correo electrónico</span>
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="Opcional"
            className="w-full h-11 px-3.5 rounded-[16px] bg-[#FFFEFF] border border-[#AFC5F6] text-xs font-semibold text-[#0B2545] outline-none focus:border-[#1A3BB0]"
          />
        </label>
        <label className="flex items-center justify-between p-3 rounded-[18px] bg-[#E6EDFD]/70 cursor-pointer">
          <span className="flex items-center gap-2 font-display text-xs font-semibold text-[#0B2545]">
            <MessageCircle size={16} className="text-[#1A3BB0]" />
            WhatsApp conectado
          </span>
          <input
            type="checkbox"
            checked={waAuthorized}
            onChange={(e) => setWaAuthorized(e.target.checked)}
            className="w-4 h-4 accent-[#1A3BB0]"
          />
        </label>
        <button
          type="button"
          disabled={saving}
          onClick={() => void saveAccount()}
          className="w-full h-11 rounded-full lg-btn-primary text-[#FFFEFF] font-display text-xs font-semibold cursor-pointer disabled:opacity-60"
        >
          {saving ? 'Guardando…' : 'Actualizar datos'}
        </button>
      </section>

      <section className="p-4 rounded-[24px] kuota-card space-y-2.5">
        <h2 className="font-display text-xs font-semibold text-[#4A5F7E]">Seguridad</h2>
        <button
          type="button"
          onClick={() => setShowPinForm((v) => !v)}
          className="w-full flex items-center justify-between p-3 rounded-[18px] bg-[#E6EDFD]/70 font-display text-xs font-semibold text-[#0B2545] cursor-pointer"
        >
          <span className="flex items-center gap-2">
            <KeyRound size={15} className="text-[#1A3BB0]" /> Cambiar PIN de 6 dígitos
          </span>
          <span className="text-[#1A3BB0]">{showPinForm ? 'Ocultar' : 'Cambiar'}</span>
        </button>

        {showPinForm && (
          <div className="p-3 rounded-[18px] bg-[#E6EDFD]/45 border border-[#AFC5F6] space-y-2">
            <input
              type="password"
              inputMode="numeric"
              maxLength={6}
              value={curPin}
              onChange={(e) => setCurPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="PIN actual (6 dígitos)"
              className="w-full h-10 px-3 rounded-[14px] bg-[#FFFEFF] border border-[#AFC5F6] text-xs font-mono tracking-widest text-[#0B2545]"
            />
            <input
              type="password"
              inputMode="numeric"
              maxLength={6}
              value={newPin}
              onChange={(e) => setNewPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="Nuevo PIN (6 dígitos)"
              className="w-full h-10 px-3 rounded-[14px] bg-[#FFFEFF] border border-[#AFC5F6] text-xs font-mono tracking-widest text-[#0B2545]"
            />
            <input
              type="password"
              inputMode="numeric"
              maxLength={6}
              value={confirmNewPin}
              onChange={(e) => setConfirmNewPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="Confirma tu nuevo PIN"
              className="w-full h-10 px-3 rounded-[14px] bg-[#FFFEFF] border border-[#AFC5F6] text-xs font-mono tracking-widest text-[#0B2545]"
            />
            {confirmNewPin.length === 6 && confirmNewPin !== newPin && (
              <p className="text-[11px] font-semibold text-red-600">Los PIN no coinciden.</p>
            )}
            <button
              type="button"
              disabled={saving || curPin.length !== 6 || newPin.length !== 6 || confirmNewPin !== newPin}
              onClick={async () => {
                setSaving(true);
                try {
                  await v2Api.changeBuyerPin(curPin, newPin);
                  setCurPin('');
                  setNewPin('');
                  setConfirmNewPin('');
                  setShowPinForm(false);
                  toast.success('PIN de comprador actualizado.');
                } catch (e: any) {
                  toast.error(e?.message || 'No pudimos cambiar tu PIN.');
                } finally {
                  setSaving(false);
                }
              }}
              className="w-full h-10 rounded-full bg-[#1A3BB0] text-[#FFFEFF] font-display text-xs font-semibold cursor-pointer disabled:opacity-50"
            >
              Guardar nuevo PIN
            </button>
          </div>
        )}

        <button
          type="button"
          onClick={async () => {
            const next = !showDevices;
            setShowDevices(next);
            if (next) {
              const r = await v2Api.getBuyerDevices().catch(() => ({ data: [] }));
              setDevices(r.data ?? []);
            }
          }}
          className="w-full flex items-center justify-between p-3 rounded-[18px] bg-[#E6EDFD]/70 font-display text-xs font-semibold text-[#0B2545] cursor-pointer"
        >
          <span className="flex items-center gap-2">
            <Smartphone size={15} className="text-[#1A3BB0]" /> Dispositivos vinculados
          </span>
          <span className="text-[#1A3BB0]">{showDevices ? 'Ocultar' : 'Ver'}</span>
        </button>

        {showDevices && (
          <div className="space-y-1.5">
            {devices.length === 0 ? (
              <p className="text-xs text-[#4A5F7E] px-2">Solo este dispositivo tiene sesión activa.</p>
            ) : (
              devices.map((d) => (
                <div key={d.id} className="p-2.5 rounded-[16px] bg-[#E6EDFD]/50 border border-[#AFC5F6]/70 flex items-center justify-between text-xs">
                  <div>
                    <p className="font-display font-semibold text-[#0B2545]">{d.device_label}</p>
                    <p className="text-[11px] text-[#4A5F7E] tabular-nums">Último acceso: {d.last_seen_at?.slice(0, 16).replace('T', ' ')}</p>
                  </div>
                  {d.revoked_at ? (
                    <span className="text-[11px] font-semibold text-[#4A5F7E]">Cerrado</span>
                  ) : (
                    <button
                      type="button"
                      disabled={revokingId === d.id}
                      onClick={async () => {
                        setRevokingId(d.id);
                        try {
                          await v2Api.revokeBuyerDevice(d.id);
                          setDevices((prev) => prev.map((x) => (x.id === d.id ? { ...x, revoked_at: new Date().toISOString() } : x)));
                          toast.info('Dispositivo desvinculado.');
                        } catch (e: any) {
                          toast.error(e?.message || 'No pudimos desvincular el dispositivo.');
                        } finally {
                          setRevokingId(null);
                        }
                      }}
                      className="text-[11px] font-semibold text-red-600 cursor-pointer disabled:opacity-50"
                    >
                      {revokingId === d.id ? 'Cerrando…' : 'Desvincular'}
                    </button>
                  )}
                </div>
              ))
            )}
          </div>
        )}
      </section>

      <section className="p-4 rounded-[24px] kuota-card space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="font-display text-xs font-semibold text-[#4A5F7E]">Comodidad y rendimiento</h2>
            <p className="font-display text-sm font-bold text-[#0B2545] mt-0.5">
              {hwProfile.activeTier === 'lite'
                ? 'Modo ahorro y fluidez'
                : hwProfile.activeTier === 'balanced'
                  ? 'Modo equilibrado'
                  : 'Modo máximo detalle'}
            </p>
          </div>
          <span className="px-2.5 py-1 rounded-full bg-[#E6EDFD] text-[#1A3BB0] text-[10.5px] font-semibold shrink-0">
            {hwProfile.preference === 'auto' ? 'Auto' : 'Manual'}
          </span>
        </div>

        <div className="grid grid-cols-3 gap-1.5" role="radiogroup" aria-label="Nivel de comodidad visual">
          {(
            [
              { id: 'auto', label: 'Automático' },
              { id: 'comfort', label: 'Detalle' },
              { id: 'lite', label: 'Ahorro' }
            ] as Array<{ id: ComfortModePreference; label: string }>
          ).map((opt) => {
            const active = hwProfile.preference === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => setComfortPref(opt.id)}
                className={`min-h-[38px] px-2 rounded-full text-xs font-semibold border transition cursor-pointer ${
                  active
                    ? 'bg-[#1A3BB0] text-white border-[#1A3BB0]'
                    : 'bg-[#E6EDFD]/70 text-[#0B2545] border-[#AFC5F6]/70'
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>

        <details className="rounded-[16px] bg-[#E6EDFD]/60 px-3 py-2 text-[11px] text-[#4A5F7E]">
          <summary className="font-display font-semibold text-[#0B2545] cursor-pointer select-none">
            Diagnóstico del dispositivo ({hwProfile.activeTier === 'lite' ? 'Modo ligero' : hwProfile.activeTier === 'balanced' ? 'Modo equilibrado' : 'Modo estándar'})
          </summary>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-2">
            <div className="p-2 rounded-[12px] bg-[#FFFEFF]/80">
              <p className="text-[#4A5F7E]">Equipo</p>
              <p className="font-display font-bold text-[#0B2545] tabular-nums">
                {hwProfile.deviceMemoryGb ? `${hwProfile.deviceMemoryGb} GB` : 'Auto'}
                {hwProfile.cpuCores ? ` · ${hwProfile.cpuCores}c` : ''}
              </p>
            </div>
            <div className="p-2 rounded-[12px] bg-[#FFFEFF]/80">
              <p className="text-[#4A5F7E]">Red y control</p>
              <p className="font-display font-bold text-[#0B2545] uppercase">
                {hwProfile.effectiveNetwork || 'Estándar'} · {hwProfile.pointerClass === 'fine' ? 'PC' : 'Táctil'}
              </p>
            </div>
            <div className="p-2 rounded-[12px] bg-[#FFFEFF]/80">
              <p className="text-[#4A5F7E]">Velocidad</p>
              <p className="font-display font-bold text-[#0B2545] tabular-nums">
                {uxMetrics.lcpMs !== null ? `${(uxMetrics.lcpMs / 1000).toFixed(2)} s` : 'Óptima'}
              </p>
            </div>
            <div className="p-2 rounded-[12px] bg-[#FFFEFF]/80">
              <p className="text-[#4A5F7E]">Respuesta</p>
              <p className="font-display font-bold text-[#0B2545] tabular-nums">
                {uxMetrics.inpMs !== null ? `${uxMetrics.inpMs} ms` : 'Fluida'}
              </p>
            </div>
          </div>
          {uxMetrics.lastCheckoutMs !== null && (
            <p className="text-[11px] text-[#4A5F7E] tabular-nums mt-2">
              Última compra preparada en {(uxMetrics.lastCheckoutMs / 1000).toFixed(1)} s
              {uxMetrics.lastCheckoutItems ? ` (${uxMetrics.lastCheckoutItems} ${uxMetrics.lastCheckoutItems === 1 ? 'producto' : 'productos'})` : ''}.
            </p>
          )}
        </details>
      </section>

      <section className="p-4 rounded-[24px] kuota-card space-y-2.5">
        <h2 className="font-display text-xs font-semibold text-[#4A5F7E]">Soporte y legal</h2>
        {onOpenTour && (
          <button
            type="button"
            onClick={onOpenTour}
            className="w-full flex items-center justify-between p-3 rounded-full bg-[#E6EDFD] text-[#1A3BB0] text-xs font-semibold cursor-pointer"
          >
            <span className="flex items-center gap-2">
              <Compass size={15} /> Ver guía interactiva de compras
            </span>
            <span>Iniciar →</span>
          </button>
        )}
        <a
          href={whatsappLink('Hola Kuota, tengo una consulta sobre mi cuenta de comprador.')}
          target="_blank"
          rel="noopener noreferrer"
          className="w-full h-12 px-4 flex items-center justify-between rounded-full lg-btn-primary text-[#FFFEFF] text-xs font-semibold"
        >
          <span className="flex items-center gap-2">
            <Send size={15} /> {hasSupportWhatsApp ? `Soporte WhatsApp (${supportDisplay()})` : `Soporte Kuota (${supportDisplay()})`}
          </span>
          <ExternalLink size={14} />
        </a>
        <div className="divide-y divide-[#AFC5F6]/35 pt-1">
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
            onClick={() => setComplaintsOpen(true)}
            className="w-full flex items-center justify-between py-2.5 px-1 text-xs font-semibold text-[#1A3BB0] cursor-pointer"
          >
            <span className="flex items-center gap-2">
              <BookOpen size={15} className="text-[#1A3BB0]" /> Libro de Reclamaciones Virtual
            </span>
            <ChevronRight size={14} className="text-[#1A3BB0]" />
          </button>
        </div>
      </section>

      <section className="p-4 rounded-[24px] kuota-card space-y-2.5">
        <button
          type="button"
          onClick={onLogout}
          className="w-full h-11 rounded-full bg-[#E6EDFD] text-[#1A3BB0] font-display text-xs font-semibold flex items-center justify-center gap-2 cursor-pointer"
        >
          <LogOut size={15} /> Cerrar sesión
        </button>

        {!confirmDelete ? (
          <button
            type="button"
            onClick={() => setConfirmDelete(true)}
            className="w-full h-10 rounded-full bg-red-50 text-red-700 font-display text-xs font-semibold flex items-center justify-center gap-2 cursor-pointer"
          >
            <Trash2 size={15} /> Eliminar mi cuenta (Ley 29733)
          </button>
        ) : (
          <div className="p-3 rounded-[18px] bg-red-50 border border-red-200 space-y-2">
            <p className="font-display text-xs font-semibold text-red-800">¿Seguro que deseas eliminar tu cuenta de comprador?</p>
            <input
              type="text"
              value={deleteReason}
              onChange={(e) => setDeleteReason(e.target.value)}
              placeholder="Motivo (opcional)"
              className="w-full h-9 px-3 rounded-[12px] bg-[#FFFEFF] border border-red-200 text-xs"
            />
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setConfirmDelete(false)}
                className="flex-1 h-9 rounded-full bg-[#FFFEFF] text-xs font-semibold text-[#4A5F7E] cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleDeleteAccount()}
                className="flex-1 h-9 rounded-full bg-red-600 text-white text-xs font-semibold cursor-pointer"
              >
                Confirmar eliminación
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
};
