// App del Comprador · B1–B7 & B9 (Inicio, Chat, Propuestas, 360 Pay Modo A, Pedidos, Presupuesto con PIN, Auto 3c)
// + B8 Mis preferencias y lo que el agente aprendió (Ley 29733) + U8 Mi cuenta y seguridad.
import React, { useEffect, useState } from 'react';
import { API_ORIGIN } from '../../api/client';
import { v2Api, type BuyerProfile } from '../../api/v2';
import { v3Api, type BuyerBudgetSummary } from '../../api/v3';
import { supportDisplay, whatsappLink } from '../../config/support';
import { useToast } from '../../components/toast-context';
import { LoadState } from '../../components/LoadState';
import { Avatar } from '../../components/Avatar';
import { PhotoSourceSheet } from '../../components/PhotoSourceSheet';
import { BuyerAgenticHome } from '../v3/BuyerAgenticHome';
import { BuyerNetworkView } from '../v3/BuyerNetworkView';
import {
  Brain,
  Camera,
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
  onSwitchToCommerce
}) => {
  const toast = useToast();
  const [profile, setProfile] = useState<BuyerProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [retryTick, setRetryTick] = useState(0);
  const [saving, setSaving] = useState(false);
  const [agentShortcut, setAgentShortcut] = useState<{ storeSlug: string; storeName: string; prompt?: string } | null>(null);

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
      <div className="flex-1 flex flex-col justify-center bg-[#f9f9ff] p-4 space-y-3">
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
            className="mx-auto px-5 py-2.5 rounded-full bg-white border border-[#c5cfe8] text-xs font-bold text-[#00248b] cursor-pointer"
          >
            Cerrar sesión e ingresar de nuevo
          </button>
        )}
      </div>
    );
  }

  // ── B1–B7 & B9 · Inicio del Comprador (Límites obligatorios + Agente + 360 Pay Modo A) ──
  if (activeTab === 'buyer_home') {
    return (
      <BuyerAgenticHome
        buyerName={profile?.full_name || 'Comprador'}
        hasCommerceAccount={hasCommerceAccount}
        onSwitchToCommerce={onSwitchToCommerce}
        onOpenPrefs={() => onTabChange('buyer_prefs')}
        onOpenNetwork={() => onTabChange('buyer_network')}
        agentShortcut={agentShortcut}
        onConsumeAgentShortcut={() => setAgentShortcut(null)}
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
      />
    );
  }

  // ── B8 · Mis preferencias + Lo que el agente aprendió (editable y borrable · Ley 29733) ──
  if (activeTab === 'buyer_prefs') {
    return (
      <div className="flex-1 p-4 space-y-4 bg-[#f9f9ff] overflow-y-auto pb-8">
        <div>
          <h1 className="text-lg font-black text-[#0b2545]">Mis preferencias</h1>
          <p className="text-xs text-[#4a5f7e]">Controlas lo que tu agente sabe y recuerda.</p>
        </div>

        <section className="p-4 rounded-3xl bg-white border border-[#e1e8f8] space-y-3">
          <h2 className="text-xs font-black uppercase tracking-wider text-[#4a5f7e]">Categorías de interés</h2>
          <div className="flex flex-wrap gap-2">
            {CATEGORIES.map((cat) => {
              const active = categories.includes(cat);
              return (
                <button
                  key={cat}
                  type="button"
                  onClick={() =>
                    setCategories((prev) => (prev.includes(cat) ? prev.filter((c) => c !== cat) : [...prev, cat]))
                  }
                  className={`px-3 py-1.5 rounded-2xl text-xs font-bold border transition cursor-pointer ${
                    active
                      ? 'bg-[#1a3bb0] text-white border-[#1a3bb0]'
                      : 'bg-[#f9f9ff] text-[#151c27] border-[#d3dcf2]'
                  }`}
                >
                  {cat}
                </button>
              );
            })}
          </div>
        </section>

        <section className="p-4 rounded-3xl bg-white border border-[#e1e8f8] space-y-3">
          <label className="block space-y-1">
            <span className="text-xs font-bold text-[#0b2545]">Marcas, gustos o tallas</span>
            <textarea
              rows={3}
              value={brands}
              onChange={(e) => setBrands(e.target.value)}
              placeholder="Ej. Ropa algodón pima, café orgánico, entregas en Miraflores…"
              className="w-full p-3 rounded-2xl bg-[#f9f9ff] border border-[#d3dcf2] text-xs outline-none focus:ring-2 focus:ring-[#1a3bb0]/40"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-bold text-[#0b2545]">Restricciones o notas</span>
            <input
              type="text"
              value={restrictions}
              onChange={(e) => setRestrictions(e.target.value)}
              placeholder="Ej. Sin azúcar, alergias, horario preferido"
              className="w-full h-11 px-3.5 rounded-2xl bg-[#f9f9ff] border border-[#d3dcf2] text-xs outline-none focus:ring-2 focus:ring-[#1a3bb0]/40"
            />
          </label>
          <div className="space-y-1.5">
            <span className="text-xs font-bold text-[#0b2545] block">Frecuencia de compra</span>
            <div className="grid grid-cols-2 gap-2">
              {FREQUENCIES.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setFrequency(f.id)}
                  className={`p-2.5 rounded-xl border text-xs font-bold cursor-pointer ${
                    frequency === f.id
                      ? 'bg-[#eff3ff] border-[#1a3bb0] text-[#00248b]'
                      : 'bg-white border-[#e1e8f8] text-[#4a5f7e]'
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
          className="w-full h-12 rounded-full bg-gradient-to-r from-[#00248b] to-[#1a3bb0] text-white font-bold text-sm shadow-md cursor-pointer disabled:opacity-60"
        >
          {saving ? 'Guardando…' : 'Guardar cambios'}
        </button>

        {/* B8 · Lo que el agente aprendió de tus compras y valoraciones */}
        <section className="p-4 rounded-3xl bg-white border border-[#e1e8f8] space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-xs font-black uppercase tracking-wider text-[#4a5f7e] flex items-center gap-1.5">
              <Brain size={14} className="text-[#1a3bb0]" /> Lo que tu agente aprendió ({learned.length})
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
                className="text-[11px] font-bold text-red-600 cursor-pointer"
              >
                Borrar todo
              </button>
            )}
          </div>
          {learned.length === 0 ? (
            <p className="text-xs text-[#4a5f7e]">
              Cuando valores tus pedidos entregados, tu agente recordará aquí tus comercios favoritos o vetados. Puedes borrarlos cuando quieras.
            </p>
          ) : (
            <div className="space-y-2">
              {learned.map((item) => (
                <div key={item.id} className="p-2.5 rounded-2xl bg-[#f7f9ff] border border-[#e1e8f8] flex items-center justify-between gap-2">
                  <p className="text-xs font-semibold text-[#0b2545]">{item.label}</p>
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
                    className="p-1.5 rounded-lg text-red-600 hover:bg-red-50 cursor-pointer shrink-0"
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
    <div className="flex-1 p-4 space-y-4 bg-[#f9f9ff] overflow-y-auto pb-8">
      {photoSheet && (
        <PhotoSourceSheet
          hasPhoto={!!profile?.avatar_url}
          title="Foto de perfil"
          onCropped={handleCroppedAvatar}
          onRemove={() => void handleRemoveAvatar()}
          onClose={() => setPhotoSheet(false)}
        />
      )}

      <div className="p-4 rounded-3xl bg-white border border-[#e1e8f8] flex items-center gap-3.5">
        <button
          type="button"
          disabled={avatarBusy}
          onClick={() => setPhotoSheet(true)}
          aria-label="Cambiar foto de perfil"
          className="relative shrink-0 rounded-full cursor-pointer"
        >
          <Avatar url={profile?.avatar_url} name={profile?.full_name || 'Comprador'} size={58} />
          <span className="absolute -bottom-1 -right-1 w-6 h-6 rounded-full bg-[#1a3bb0] border-2 border-white text-white flex items-center justify-center shadow-sm">
            <Camera size={12} />
          </span>
        </button>
        <div className="min-w-0 flex-1">
          <h1 className="text-base font-black text-[#0b2545] truncate">{profile?.full_name || 'Mi cuenta'}</h1>
          <p className="text-xs text-[#4a5f7e]">{formatPePhone(profile?.phone)}</p>
          <button
            type="button"
            onClick={() => setPhotoSheet(true)}
            className="text-[11px] font-black text-[#1a3bb0] mt-0.5 cursor-pointer"
          >
            {profile?.avatar_url ? 'Editar foto de perfil' : '+ Agregar foto de perfil'}
          </button>
        </div>
      </div>

      {hasCommerceAccount && onSwitchToCommerce && (
        <button
          type="button"
          onClick={onSwitchToCommerce}
          className="w-full p-3.5 rounded-3xl bg-gradient-to-r from-[#00248b] to-[#1a3bb0] text-white flex items-center justify-between gap-3 text-left shadow-sm cursor-pointer active:scale-[0.99] transition"
        >
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-2xl bg-white/15 flex items-center justify-center shrink-0">
              <Store size={18} />
            </div>
            <div className="min-w-0">
              <p className="text-xs font-black">Cambiar a «Soy comercio»</p>
              <p className="text-[10px] text-blue-100 truncate">Ventas, Validador Yape/Plin, POS y Tienda</p>
            </div>
          </div>
          <span className="text-[11px] font-black bg-white/20 px-2.5 py-1 rounded-full shrink-0">Entrar</span>
        </button>
      )}

      <section className="p-4 rounded-3xl bg-white border border-[#e1e8f8] space-y-3">
        <h2 className="text-xs font-black uppercase tracking-wider text-[#4a5f7e]">Tus datos</h2>
        <label className="block space-y-1">
          <span className="text-[11px] font-bold text-[#4a5f7e]">Nombre completo</span>
          <input
            type="text"
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            className="w-full h-11 px-3.5 rounded-xl bg-[#f9f9ff] border border-[#d3dcf2] text-xs font-semibold"
          />
        </label>
        <label className="block space-y-1">
          <span className="text-[11px] font-bold text-[#4a5f7e]">Correo electrónico</span>
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="Opcional"
            className="w-full h-11 px-3.5 rounded-xl bg-[#f9f9ff] border border-[#d3dcf2] text-xs font-semibold"
          />
        </label>
        <label className="flex items-center justify-between p-3 rounded-2xl bg-[#eff3ff] cursor-pointer">
          <span className="flex items-center gap-2 text-xs font-bold text-[#0b2545]">
            <MessageCircle size={16} className="text-emerald-700" />
            WhatsApp conectado
          </span>
          <input
            type="checkbox"
            checked={waAuthorized}
            onChange={(e) => setWaAuthorized(e.target.checked)}
            className="w-4 h-4 accent-[#1a3bb0]"
          />
        </label>
        <button
          type="button"
          disabled={saving}
          onClick={() => void saveAccount()}
          className="w-full h-11 rounded-full bg-[#1a3bb0] text-white text-xs font-bold cursor-pointer disabled:opacity-60"
        >
          {saving ? 'Guardando…' : 'Actualizar datos'}
        </button>
      </section>

      <section className="p-4 rounded-3xl bg-white border border-[#e1e8f8] space-y-2.5">
        <h2 className="text-xs font-black uppercase tracking-wider text-[#4a5f7e]">Seguridad</h2>
        <button
          type="button"
          onClick={() => setShowPinForm((v) => !v)}
          className="w-full flex items-center justify-between p-3 rounded-2xl bg-[#eff3ff] text-xs font-bold text-[#0b2545] cursor-pointer"
        >
          <span className="flex items-center gap-2">
            <KeyRound size={15} className="text-[#1a3bb0]" /> Cambiar PIN de 6 dígitos
          </span>
          <span className="text-[#1a3bb0]">{showPinForm ? 'Ocultar' : 'Cambiar'}</span>
        </button>

        {showPinForm && (
          <div className="p-3 rounded-2xl bg-[#f9f9ff] border border-[#d3dcf2] space-y-2">
            <input
              type="password"
              inputMode="numeric"
              maxLength={6}
              value={curPin}
              onChange={(e) => setCurPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="PIN actual (6 dígitos)"
              className="w-full h-10 px-3 rounded-xl bg-white border border-[#c5cfe8] text-xs font-mono tracking-widest"
            />
            <input
              type="password"
              inputMode="numeric"
              maxLength={6}
              value={newPin}
              onChange={(e) => setNewPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="Nuevo PIN (6 dígitos)"
              className="w-full h-10 px-3 rounded-xl bg-white border border-[#c5cfe8] text-xs font-mono tracking-widest"
            />
            <input
              type="password"
              inputMode="numeric"
              maxLength={6}
              value={confirmNewPin}
              onChange={(e) => setConfirmNewPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="Confirma tu nuevo PIN"
              className="w-full h-10 px-3 rounded-xl bg-white border border-[#c5cfe8] text-xs font-mono tracking-widest"
            />
            {confirmNewPin.length === 6 && confirmNewPin !== newPin && (
              <p className="text-[11px] font-bold text-red-600">Los PIN no coinciden.</p>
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
              className="w-full h-10 rounded-full bg-[#1a3bb0] text-white text-xs font-bold cursor-pointer disabled:opacity-50"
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
          className="w-full flex items-center justify-between p-3 rounded-2xl bg-[#eff3ff] text-xs font-bold text-[#0b2545] cursor-pointer"
        >
          <span className="flex items-center gap-2">
            <Smartphone size={15} className="text-[#1a3bb0]" /> Dispositivos vinculados
          </span>
          <span className="text-[#1a3bb0]">{showDevices ? 'Ocultar' : 'Ver'}</span>
        </button>

        {showDevices && (
          <div className="space-y-1.5">
            {devices.length === 0 ? (
              <p className="text-[11px] text-[#4a5f7e] px-2">Solo este dispositivo tiene sesión activa.</p>
            ) : (
              devices.map((d) => (
                <div key={d.id} className="p-2.5 rounded-xl bg-[#f9f9ff] border border-[#e1e8f8] flex items-center justify-between text-xs">
                  <div>
                    <p className="font-bold text-[#0b2545]">{d.device_label}</p>
                    <p className="text-[10px] text-[#4a5f7e]">Último acceso: {d.last_seen_at?.slice(0, 16).replace('T', ' ')}</p>
                  </div>
                  {d.revoked_at ? (
                    <span className="text-[10px] font-bold text-slate-500">Cerrado</span>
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
                      className="text-[10px] font-bold text-red-600 cursor-pointer disabled:opacity-50"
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

      <section className="p-4 rounded-3xl bg-white border border-[#e1e8f8] space-y-2">
        <h2 className="text-xs font-black uppercase tracking-wider text-[#4a5f7e]">Soporte y legal</h2>
        <a
          href={whatsappLink('Hola Kuota, tengo una consulta sobre mi cuenta de comprador.')}
          target="_blank"
          rel="noopener noreferrer"
          className="w-full flex items-center justify-between p-3 rounded-2xl bg-[#00248b] text-white text-xs font-bold"
        >
          <span className="flex items-center gap-2">
            <Send size={15} /> Soporte WhatsApp ({supportDisplay()})
          </span>
          <ExternalLink size={14} />
        </a>
        <a
          href={`${API_ORIGIN}/legal/privacidad`}
          target="_blank"
          rel="noopener noreferrer"
          className="w-full flex items-center justify-between p-2.5 rounded-xl hover:bg-[#eff3ff] text-xs font-medium text-[#151c27]"
        >
          <span className="flex items-center gap-2">
            <Shield size={15} className="text-[#4a5f7e]" /> Privacidad y Ley 29733
          </span>
          <ExternalLink size={14} className="text-[#4a5f7e]" />
        </a>
        <a
          href={`${API_ORIGIN}/legal/terminos`}
          target="_blank"
          rel="noopener noreferrer"
          className="w-full flex items-center justify-between p-2.5 rounded-xl hover:bg-[#eff3ff] text-xs font-medium text-[#151c27]"
        >
          <span className="flex items-center gap-2">
            <Shield size={15} className="text-[#4a5f7e]" /> Términos y condiciones
          </span>
          <ExternalLink size={14} className="text-[#4a5f7e]" />
        </a>
      </section>

      <section className="p-4 rounded-3xl bg-white border border-[#e1e8f8] space-y-2.5">
        <button
          type="button"
          onClick={onLogout}
          className="w-full h-11 rounded-2xl bg-[#eff3ff] text-[#00248b] text-xs font-bold flex items-center justify-center gap-2 cursor-pointer"
        >
          <LogOut size={15} /> Cerrar sesión
        </button>

        {!confirmDelete ? (
          <button
            type="button"
            onClick={() => setConfirmDelete(true)}
            className="w-full h-10 rounded-2xl bg-red-50 text-red-700 text-xs font-bold flex items-center justify-center gap-2 cursor-pointer"
          >
            <Trash2 size={15} /> Eliminar mi cuenta (Ley 29733)
          </button>
        ) : (
          <div className="p-3 rounded-2xl bg-red-50 border border-red-200 space-y-2">
            <p className="text-xs font-bold text-red-800">¿Seguro que deseas eliminar tu cuenta de comprador?</p>
            <input
              type="text"
              value={deleteReason}
              onChange={(e) => setDeleteReason(e.target.value)}
              placeholder="Motivo (opcional)"
              className="w-full h-9 px-3 rounded-xl bg-white border border-red-200 text-xs"
            />
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setConfirmDelete(false)}
                className="flex-1 h-9 rounded-xl bg-white text-xs font-bold text-[#4a5f7e] cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleDeleteAccount()}
                className="flex-1 h-9 rounded-xl bg-red-600 text-white text-xs font-bold cursor-pointer"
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
