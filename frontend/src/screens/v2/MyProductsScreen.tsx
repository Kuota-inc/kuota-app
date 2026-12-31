// M1 · Mis productos · M2 · Ficha de producto · M3 · Planes y activación (Kuota App v2).
import React, { useEffect, useRef, useState } from 'react';
import { m, useReducedMotion } from 'framer-motion';
import { v2Api, type V2ProductItem } from '../../api/v2';
import { useToast } from '../../components/toast-context';
import { LoadState } from '../../components/LoadState';
import { AnimatedAmount } from '../../components/AnimatedAmount';
import { useDialog } from '../../hooks/useDialog';
import { usePublicFeatures } from '../../hooks/usePublicFeatures';
import { AiProductScannerModal } from '../../components/AiProductScannerModal';
import {
  ArrowLeft,
  Bell,
  BookOpen,
  Bot,
  Camera,
  CheckCircle2,
  ChevronRight,
  CreditCard,
  Lock,
  Radio,
  Sparkles,
  Store,
  Wallet,
  X
} from 'lucide-react';

interface MyProductsScreenProps {
  onBack: () => void;
  onOpenFormalize: () => void;
  onConfigureProduct: (code: V2ProductItem['code']) => void;
  /** Abre directamente M2 (ficha del producto con "Activar", ej. botón central formal sin plan POS). */
  initialDetailCode?: V2ProductItem['code'] | null;
  /** Permite abrir directamente M3 para un producto específico (ej. tras formalizarse F6). */
  initialActivateCode?: 'KUOTA_POS' | 'SALES_AGENT' | null;
}

const iconFor = (code: V2ProductItem['code']) => {
  switch (code) {
    case 'VALIDATOR': return <Radio size={20} />;
    case 'KUOTA_POS': return <CreditCard size={20} />;
    case 'SALES_AGENT': return <Bot size={20} />;
    case 'AGENTIC_STORE': return <Store size={20} />;
    case 'BNPL_DAILY': return <Sparkles size={20} />;
    case 'LEVEL_CREDIT': return <Wallet size={20} />;
  }
};

const chipStyle = (status: V2ProductItem['status']) => {
  switch (status) {
    case 'ACTIVE': return 'bg-[#1A3BB0] text-[#FFFEFF]';
    case 'AVAILABLE': return 'bg-[#AFC5F6]/55 text-[#0B2545]';
    case 'REQUIRES_RUC': return 'bg-[#E6EDFD] text-[#0B2545] border border-[#AFC5F6]';
    case 'UPCOMING': return 'bg-[#E6EDFD] text-[#4A5F7E]';
  }
};

export const MyProductsScreen: React.FC<MyProductsScreenProps> = ({
  onBack,
  onOpenFormalize,
  onConfigureProduct,
  initialDetailCode = null,
  initialActivateCode = null
}) => {
  const toast = useToast();
  const publicFeatures = usePublicFeatures();
  const [products, setProducts] = useState<V2ProductItem[]>([]);
  const [isFormal, setIsFormal] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [selected, setSelected] = useState<V2ProductItem | null>(null);
  const [activating, setActivating] = useState<V2ProductItem | null>(null);
  const [chosenPlan, setChosenPlan] = useState<string>('BASIC');
  const [billingCycle, setBillingCycle] = useState<'MONTHLY' | 'ANNUAL'>('MONTHLY');
  const [paymentMethod, setPaymentMethod] = useState<'CARD' | 'YAPE_PLIN'>('CARD');
  const [busy, setBusy] = useState(false);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [scannerGuideInit, setScannerGuideInit] = useState(false);
  const [scannedCount, setScannedCount] = useState<number | null>(null);
  const reduced = useReducedMotion();
  const detailModalRef = useRef<HTMLDivElement>(null);
  const plansModalRef = useRef<HTMLDivElement>(null);
  useDialog(detailModalRef, () => setSelected(null), { enabled: !!selected && !activating });
  useDialog(plansModalRef, () => setActivating(null), { enabled: !!activating && !busy });

  const load = () => {
    v2Api
      .getV2Products()
      .then((r) => {
        setProducts(r.products);
        setIsFormal(r.is_formal);
        setLoadError(false);
        if (initialActivateCode) {
          const target = r.products.find((p) => p.code === initialActivateCode);
          if (target && target.status !== 'REQUIRES_RUC') {
            setActivating(target);
            setChosenPlan(initialActivateCode === 'KUOTA_POS' ? 'BASIC' : 'AGENT_QR');
          }
        } else if (initialDetailCode) {
          const target = r.products.find((p) => p.code === initialDetailCode);
          if (target) setSelected(target);
        }
      })
      .catch(() => {
        setLoadError(true);
        toast.error('No pudimos cargar Mis productos.');
      })
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    load();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleInterest = async (p: V2ProductItem) => {
    setBusy(true);
    try {
      await v2Api.saveProductInterest(p.code);
      toast.success('¡Anotado! Te avisaremos cuando llegue.');
      setProducts((prev) => prev.map((x) => (x.code === p.code ? { ...x, interest_saved: true } : x)));
      setSelected((prev) => (prev ? { ...prev, interest_saved: true } : null));
    } catch (e: any) {
      toast.error(e?.message || 'No pudimos guardar tu aviso.');
    } finally {
      setBusy(false);
    }
  };

  const openPlansM3 = (p: V2ProductItem) => {
    setSelected(null);
    setActivating(p);
    setBillingCycle('MONTHLY');
    setChosenPlan(p.code === 'KUOTA_POS' ? (p.active_plan || 'BASIC') : (p.active_plan || 'AGENT_QR'));
  };

  const confirmActivation = async () => {
    if (!activating || (activating.code !== 'KUOTA_POS' && activating.code !== 'SALES_AGENT')) return;
    setBusy(true);
    try {
      await v2Api.activateSubscription({
        product_code: activating.code,
        plan_code: chosenPlan,
        billing_cycle: billingCycle,
        payment_method: paymentMethod
      });
      toast.success(`¡${activating.name} activado!`);
      const code = activating.code;
      setActivating(null);
      load();
      onConfigureProduct(code);
    } catch (e: any) {
      toast.error(e?.message || 'No pudimos activar el producto.');
    } finally {
      setBusy(false);
    }
  };

  const visibleProducts = products.filter((p) => {
    if (!publicFeatures.credit && (p.code === 'BNPL_DAILY' || p.code === 'LEVEL_CREDIT')) {
      return false;
    }
    return true;
  });
  const agenticStore = visibleProducts.find((p) => p.code === 'AGENTIC_STORE') ?? null;
  const restProducts = visibleProducts.filter((p) => p.code !== 'AGENTIC_STORE');
  const inUse = restProducts.filter((p) => p.status === 'ACTIVE');
  const available = restProducts.filter((p) => p.status === 'AVAILABLE' || p.status === 'REQUIRES_RUC');
  const upcoming = restProducts.filter((p) => p.status === 'UPCOMING');

  const renderCard = (p: V2ProductItem, idx = 0) => (
    <m.button
      key={p.code}
      type="button"
      initial={reduced ? false : { opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.2, delay: Math.min(0.24, idx * 0.045), ease: [0.22, 1, 0.36, 1] }}
      whileTap={reduced ? undefined : { scale: 0.985 }}
      onClick={() => setSelected(p)}
      className="w-full p-4 rounded-[24px] kuota-card flex items-center justify-between gap-3 text-left cursor-pointer transition"
    >
      <div className="flex items-center gap-3 min-w-0">
        <div className={`w-11 h-11 rounded-full flex items-center justify-center shrink-0 ${
          p.status === 'UPCOMING' ? 'bg-[#E6EDFD] text-[#4A5F7E]' : 'bg-[#D6E3FC] text-[#0B2545]'
        }`}>
          {iconFor(p.code)}
        </div>
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="font-display text-sm font-semibold text-[#0B2545]">{p.name}</span>
            <span className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-semibold ${chipStyle(p.status)}`}>
              {p.status === 'REQUIRES_RUC' && <Lock size={10} />}
              {p.chip}
            </span>
          </div>
          <p className="text-xs text-[#4A5F7E] mt-0.5 leading-snug truncate">{p.tagline}</p>
        </div>
      </div>
      <ChevronRight size={17} className="text-[#4A5F7E] shrink-0" />
    </m.button>
  );

  return (
    <div className="flex-1 flex flex-col bg-[#E6EDFD] pb-8">
      <div className="sticky top-0 z-20 bg-[#E6EDFD]/95 backdrop-blur-md px-4 py-3.5 flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <button type="button" aria-label="Volver" onClick={onBack} className="w-10 h-10 rounded-full bg-[#FFFEFF] border border-[#AFC5F6]/70 flex items-center justify-center text-[#0B2545] cursor-pointer active:scale-95 transition shrink-0">
            <ArrowLeft size={18} />
          </button>
          <h1 className="font-display text-xl font-bold text-[#0B2545] tracking-[-0.02em] truncate">Mis productos</h1>
        </div>
        <button
          type="button"
          onClick={() => {
            setScannerGuideInit(true);
            setScannerOpen(true);
          }}
          className="h-9 px-3 rounded-full bg-[#FFFEFF] border border-[#AFC5F6]/80 text-[#1A3BB0] font-display text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer active:scale-95 transition shrink-0"
        >
          <BookOpen size={13} />
          <span>Guía Lens</span>
        </button>
      </div>

      {loading || (loadError && products.length === 0) ? (
        <LoadState
          error={loadError}
          onRetry={() => {
            setLoading(true);
            setLoadError(false);
            load();
          }}
        />
      ) : (
        <div className="p-4 space-y-5">
          {/* #1 PRIMERO SIEMPRE · Tienda Agentic Commerce con Escáner de Cámara IA */}
          {agenticStore && (
            <section className="space-y-2.5">
              <div className="flex items-center justify-between px-1">
                <h2 className="font-display text-[13px] font-semibold text-[#1A3BB0] flex items-center gap-1.5">
                  <Sparkles size={14} /> Destacado · Agentic Commerce
                </h2>
                {scannedCount !== null && (
                  <span className="text-[11px] font-semibold text-[#4A5F7E] tabular-nums">
                    {scannedCount} en catálogo
                  </span>
                )}
              </div>

              <m.div
                initial={reduced ? false : { opacity: 0, y: 12, scale: 0.985 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                transition={{ type: 'spring', stiffness: 320, damping: 28 }}
                className="rounded-[26px] lg-hero-sapphire p-4.5 text-[#FFFEFF] space-y-3.5"
              >
                <div className="relative z-10 flex items-start justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-11 h-11 rounded-full bg-white/16 border border-white/25 flex items-center justify-center shrink-0 text-white">
                      <Store size={20} />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <h3 className="font-display text-base font-bold text-white">{agenticStore.name}</h3>
                        <span className="px-2.5 py-0.5 rounded-full bg-white/18 text-[10px] font-semibold text-white">
                          {isFormal ? (agenticStore.status === 'ACTIVE' ? 'Activa' : 'Lista para activar') : 'Catálogo IA activo'}
                        </span>
                      </div>
                      <p className="text-xs text-[#E6EDFD]/90 mt-0.5 leading-snug">
                        Toma foto a tus productos: la IA los reconoce y los suma a tu catálogo para vender a personas y agentes IA.
                      </p>
                    </div>
                  </div>
                </div>

                <div className="relative z-10 grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setScannerGuideInit(false);
                      setScannerOpen(true);
                    }}
                    className="h-11 px-3 rounded-full bg-[#FFFEFF] text-[#1A3BB0] font-display text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98] transition shadow-xs"
                  >
                    <Camera size={15} />
                    <span>Escanear con IA</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelected(agenticStore)}
                    className="h-11 px-3 rounded-full bg-white/15 border border-white/25 text-white font-display text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98] transition"
                  >
                    <span>Ver mi tienda</span>
                    <ChevronRight size={14} />
                  </button>
                </div>
              </m.div>
            </section>
          )}

          {inUse.length > 0 && (
            <section className="space-y-2.5">
              <h2 className="font-display text-[13px] font-semibold text-[#4A5F7E] px-1">En uso</h2>
              {inUse.map(renderCard)}
            </section>
          )}

          {available.length > 0 && (
            <section className="space-y-2.5">
              <h2 className="font-display text-[13px] font-semibold text-[#4A5F7E] px-1">Disponibles</h2>
              {available.map(renderCard)}
            </section>
          )}

          {upcoming.length > 0 && (
            <section className="space-y-2.5">
              <h2 className="font-display text-[13px] font-semibold text-[#4A5F7E] px-1">Próximamente</h2>
              {upcoming.map(renderCard)}
            </section>
          )}
        </div>
      )}

      {/* M2 · Ficha de producto (plantilla única) */}
      {selected && (
        <div className="fixed inset-0 z-50 bg-[#0B2545]/45 backdrop-blur-xs flex items-end justify-center" onClick={() => setSelected(null)}>
          <div ref={detailModalRef} role="dialog" aria-modal="true" aria-label={selected.name} onClick={(e) => e.stopPropagation()} className="w-full max-w-md bg-[#FFFEFF] rounded-t-[28px] p-5 pb-7 space-y-4 max-h-[85vh] overflow-y-auto">
            <div className="w-10 h-1 rounded-full bg-[#AFC5F6] mx-auto" />
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-3">
                <div className="w-12 h-12 rounded-full bg-[#E6EDFD] text-[#1A3BB0] flex items-center justify-center shrink-0">
                  {iconFor(selected.code)}
                </div>
                <div>
                  <h3 className="font-display text-lg font-bold text-[#0B2545]">{selected.name}</h3>
                  <span className={`inline-flex items-center gap-1 mt-0.5 px-2.5 py-0.5 rounded-full text-[10px] font-semibold ${chipStyle(selected.status)}`}>
                    {selected.status === 'REQUIRES_RUC' && <Lock size={10} />}
                    {selected.chip}
                  </span>
                </div>
              </div>
              <button type="button" onClick={() => setSelected(null)} className="w-9 h-9 rounded-full bg-[#E6EDFD] flex items-center justify-center text-[#0B2545] cursor-pointer">
                <X size={16} />
              </button>
            </div>

            <ul className="space-y-2.5 text-sm text-[#0B2545]">
              {selected.bullets.map((b) => (
                <li key={b} className="flex items-start gap-2.5">
                  <CheckCircle2 size={16} className="text-[#1A3BB0] shrink-0 mt-0.5" />
                  <span>{b}</span>
                </li>
              ))}
            </ul>

            <div className="grid grid-cols-1 gap-2 p-4 rounded-[20px] bg-[#E6EDFD]/70 border border-[#AFC5F6]/50 text-xs">
              <div><span className="text-[#4A5F7E]">Para quién:</span> <strong className="text-[#0B2545]">{selected.audience}</strong></div>
              <div><span className="text-[#4A5F7E]">Requisitos:</span> <strong className="text-[#0B2545]">{selected.requirements}</strong></div>
              {selected.status !== 'UPCOMING' && (
                <div><span className="text-[#4A5F7E]">Tarifa:</span> <strong className="text-[#1A3BB0]">{selected.pricing_summary}</strong></div>
              )}
            </div>

            {selected.code === 'AGENTIC_STORE' && (
              <button
                type="button"
                onClick={() => {
                  setSelected(null);
                  setScannerOpen(true);
                }}
                className="w-full h-13 rounded-full bg-[#0B2545] text-[#FFFEFF] font-display font-semibold text-sm flex items-center justify-center gap-2 cursor-pointer"
              >
                <Camera size={17} />
                <span>Escanear producto con cámara IA</span>
              </button>
            )}

            {selected.action === 'CONFIGURE' && (
              <div className="space-y-2">
                <button
                  type="button"
                  onClick={() => { const c = selected.code; setSelected(null); onConfigureProduct(c); }}
                  className="w-full h-14 rounded-full lg-btn-primary font-semibold text-sm cursor-pointer"
                >
                  Configurar
                </button>
                {(selected.code === 'KUOTA_POS' || selected.code === 'SALES_AGENT') && (
                  <button type="button" onClick={() => openPlansM3(selected)} className="w-full h-11 rounded-full bg-[#E6EDFD] text-xs font-semibold text-[#1A3BB0] cursor-pointer">
                    Cambiar plan
                  </button>
                )}
              </div>
            )}
            {selected.action === 'ACTIVATE' && (
              <button
                type="button"
                onClick={() => {
                  if (selected.code === 'AGENTIC_STORE' || selected.code === 'BNPL_DAILY' || selected.code === 'LEVEL_CREDIT') {
                    const c = selected.code;
                    setSelected(null);
                    onConfigureProduct(c);
                  } else {
                    openPlansM3(selected);
                  }
                }}
                className="w-full h-14 rounded-full lg-btn-primary font-semibold text-sm cursor-pointer"
              >
                Activar {selected.name}
              </button>
            )}
            {selected.action === 'FORMALIZE' && (
              <button
                type="button"
                onClick={() => { setSelected(null); onOpenFormalize(); }}
                className="w-full h-14 rounded-full lg-btn-primary font-semibold text-sm cursor-pointer"
              >
                Activar con tu RUC
              </button>
            )}
            {selected.action === 'NOTIFY' && (
              <button
                type="button"
                disabled={busy || selected.interest_saved}
                onClick={() => void handleInterest(selected)}
                className={`w-full h-14 rounded-full font-semibold text-sm flex items-center justify-center gap-2 cursor-pointer ${
                  selected.interest_saved ? 'bg-[#D6E3FC] text-[#0B2545]' : 'lg-btn-primary'
                }`}
              >
                <Bell size={16} />
                <span>{selected.interest_saved ? 'Aviso activado' : 'Avísame cuando llegue'}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* M3 · Planes y activación */}
      {activating && (
        <div className="fixed inset-0 z-50 bg-[#0B2545]/45 backdrop-blur-xs flex items-end justify-center" onClick={() => setActivating(null)}>
          <div ref={plansModalRef} role="dialog" aria-modal="true" aria-label={`Planes ${activating.name}`} onClick={(e) => e.stopPropagation()} className="w-full max-w-md bg-[#FFFEFF] rounded-t-[28px] p-5 pb-7 space-y-4 max-h-[88vh] overflow-y-auto">
            <div className="w-10 h-1 rounded-full bg-[#AFC5F6] mx-auto" />
            <div className="flex items-center justify-between">
              <h3 className="font-display text-lg font-bold text-[#0B2545]">Planes · {activating.name}</h3>
              <button type="button" onClick={() => setActivating(null)} className="w-9 h-9 rounded-full bg-[#E6EDFD] flex items-center justify-center text-[#0B2545] cursor-pointer">
                <X size={16} />
              </button>
            </div>

            {/* Selector Mensual / Anual con píldora deslizante */}
            <div className="relative grid grid-cols-2 p-1 bg-[#E6EDFD] rounded-full border border-[#AFC5F6]/70">
              <span
                aria-hidden="true"
                className={`pointer-events-none absolute top-1 bottom-1 left-1 w-[calc(50%-4px)] rounded-full bg-[#FFFEFF] shadow-xs transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                  billingCycle === 'ANNUAL' ? 'translate-x-full' : 'translate-x-0'
                }`}
              />
              <button
                type="button"
                onClick={() => setBillingCycle('MONTHLY')}
                aria-pressed={billingCycle === 'MONTHLY'}
                className={`relative z-10 py-2.5 rounded-full text-xs font-semibold cursor-pointer transition-colors ${
                  billingCycle === 'MONTHLY' ? 'text-[#0B2545]' : 'text-[#4A5F7E]'
                }`}
              >
                Mensual
              </button>
              <button
                type="button"
                onClick={() => setBillingCycle('ANNUAL')}
                aria-pressed={billingCycle === 'ANNUAL'}
                className={`relative z-10 py-2.5 rounded-xl text-xs font-black cursor-pointer flex items-center justify-center gap-1.5 transition-colors ${
                  billingCycle === 'ANNUAL' ? 'text-[#00248b]' : 'text-[#4a5f7e]'
                }`}
              >
                <span>Anual</span>
                <span className="px-1.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[10px] font-black">
                  2 meses gratis
                </span>
              </button>
            </div>

            {activating.early_adopter_promo?.active && activating.code === 'KUOTA_POS' && (
              <div className="p-2.5 rounded-xl bg-emerald-50 border border-emerald-200 text-[11px] font-bold text-emerald-900 flex items-center gap-2">
                <Sparkles size={14} className="text-emerald-600 shrink-0" />
                <span>{activating.early_adopter_promo.label}</span>
              </div>
            )}

            {billingCycle === 'ANNUAL' && (
              <div className="p-2.5 rounded-xl bg-emerald-50 border border-emerald-200 text-[11px] font-bold text-emerald-800 flex items-center gap-2">
                <Sparkles size={14} className="text-emerald-600 shrink-0" />
                <span>Beneficio anual: ahorras 17% e incluye implementación presencial para tu comercio.</span>
              </div>
            )}

            {/* Tarjetas de planes (Freemium / Basic / Pro o Agente) con odómetro vertical */}
            <div className={`grid gap-2 ${(activating.plans ?? []).length >= 3 ? 'grid-cols-3' : 'grid-cols-2'}`}>
              {(activating.plans ?? []).map((plan: any) => {
                const locked = plan.requires_formal && !isFormal;
                const active = chosenPlan === plan.id;
                const regularCents = billingCycle === 'ANNUAL' ? plan.annual_price_cents : plan.price_cents;
                const promoFree = activating.code === 'KUOTA_POS' && billingCycle === 'MONTHLY' && plan.effective_price_cents === 0 && plan.price_cents > 0;
                const priceCents = promoFree ? 0 : regularCents;
                return (
                  <button
                    key={plan.id}
                    type="button"
                    disabled={locked}
                    onClick={() => setChosenPlan(plan.id)}
                    className={`p-2.5 rounded-2xl border-2 text-left transition-all duration-200 cursor-pointer disabled:opacity-50 ${
                      active ? 'border-[#1a3bb0] bg-[#eff3ff] shadow-xs' : 'border-[#e1e8f8] bg-white'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="text-xs font-black text-[#0b2545] truncate">{plan.name}</span>
                      {locked && <Lock size={12} className="text-amber-600 shrink-0" />}
                    </div>
                    <p className="text-sm font-black text-[#1a3bb0] mt-1 flex items-baseline gap-0.5">
                      <AnimatedAmount cents={priceCents} decimals={0} durationMs={440} />
                      <span className="text-[10px] font-bold text-[#4a5f7e]">
                        {billingCycle === 'ANNUAL' ? '/año' : '/mes'}
                      </span>
                    </p>
                    {promoFree && (
                      <p className="text-[9px] font-black text-emerald-700">S/ 0 dic. (reg. S/ {(regularCents / 100).toFixed(0)})</p>
                    )}
                    {!promoFree && activating.code === 'KUOTA_POS' && (
                      <p className="text-[10px] text-[#4a5f7e]">
                        {plan.id === 'FREEMIUM' ? '3 ventas/día · 1%' : '+ IGV y 1% cobro'}
                      </p>
                    )}
                    {plan.usd_reference && (
                      <p className="text-[10px] text-[#4a5f7e]">Ref. US$ {plan.usd_reference}/mes</p>
                    )}
                  </button>
                );
              })}
            </div>

            {/* Detalle del plan seleccionado */}
            {(() => {
              const selPlan = (activating.plans ?? []).find((p: any) => p.id === chosenPlan);
              if (!selPlan) return null;
              return (
                <div className="space-y-2 bg-[#f7f9ff] p-3.5 rounded-2xl border border-[#e1e8f8]">
                  {selPlan.tagline && (
                    <p className="text-[11px] font-bold text-[#4a5f7e] leading-snug">{selPlan.tagline}</p>
                  )}
                  <ul className="space-y-1.5 text-xs text-[#0b2545]">
                    {(selPlan.features ?? []).map((f: string) => (
                      <li key={f} className="flex items-start gap-2">
                        <CheckCircle2 size={14} className="text-emerald-600 shrink-0 mt-0.5" />
                        <span>{f}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })()}

            {/* M3 · Medio de pago de la suscripción */}
            <div className="space-y-1.5">
              <p className="text-[11px] font-black text-[#0b2545]">Medio de pago de la suscripción</p>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setPaymentMethod('CARD')}
                  className={`p-2.5 rounded-2xl border-2 text-left transition cursor-pointer ${
                    paymentMethod === 'CARD' ? 'border-[#1a3bb0] bg-[#eff3ff]' : 'border-[#e1e8f8] bg-white'
                  }`}
                >
                  <p className="text-xs font-black text-[#0b2545] flex items-center gap-1.5">
                    <CreditCard size={14} className="text-[#1a3bb0]" /> Tarjeta
                  </p>
                  <p className="text-[10px] text-[#4a5f7e] mt-0.5">Débito o crédito · cargo recurrente</p>
                </button>
                <button
                  type="button"
                  onClick={() => setPaymentMethod('YAPE_PLIN')}
                  className={`p-2.5 rounded-2xl border-2 text-left transition cursor-pointer ${
                    paymentMethod === 'YAPE_PLIN' ? 'border-[#1a3bb0] bg-[#eff3ff]' : 'border-[#e1e8f8] bg-white'
                  }`}
                >
                  <p className="text-xs font-black text-[#0b2545] flex items-center gap-1.5">
                    <Wallet size={14} className="text-[#1a3bb0]" /> Yape / Plin
                  </p>
                  <p className="text-[10px] text-[#4a5f7e] mt-0.5">Pago por periodo con aviso previo</p>
                </button>
              </div>
            </div>

            <button
              type="button"
              disabled={busy}
              onClick={() => void confirmActivation()}
              className="w-full py-3.5 rounded-full lg-btn-primary text-white font-display font-semibold text-sm cursor-pointer disabled:opacity-60"
            >
              {busy ? 'Activando…' : 'Confirmar y activar plan'}
            </button>
          </div>
        </div>
      )}
      <AiProductScannerModal
        open={scannerOpen}
        onClose={() => {
          setScannerOpen(false);
          setScannerGuideInit(false);
        }}
        onProductAdded={(total) => setScannedCount(total)}
        initialShowGuide={scannerGuideInit}
      />
    </div>
  );
};
