// Fase 4 · Hub financiero y comercial: BNPL diario 0%, Crédito por niveles, Cashback 2.5% y Red de Proveedores Unificada.
import React, { useCallback, useEffect, useState } from 'react';
import { m, useReducedMotion } from 'framer-motion';
import {
  v3Api,
  type BnplOverview,
  type CashbackResponse,
  type MySupplierProfile,
  type NetworkSupplier
} from '../../api/v3';
import { getMerchantId } from '../../api/client';
import { isCancelled, promptPin } from '../../api/payments';
import { AnimatedAmount } from '../../components/AnimatedAmount';
import { useToast } from '../../components/toast-context';
import { LoadState } from '../../components/LoadState';
import { usePublicFeatures } from '../../hooks/usePublicFeatures';
import { readSwr, writeSwr } from '../../lib/swrCache';
import {
  ArrowLeft,
  ArrowUpRight,
  BadgePercent,
  Building2,
  CheckCircle2,
  Clock,
  Coins,
  Layers,
  ShieldCheck,
  Sparkles,
  Store,
  TrendingUp,
  Wallet
} from 'lucide-react';

export type Phase4Tab = 'bnpl' | 'credit' | 'cashback' | 'network';

interface Phase4HubScreenProps {
  initialTab?: Phase4Tab;
  onBack: () => void;
  onOpenProfile?: () => void;
}

const soles = (cents: number) =>
  `S/ ${(cents / 100).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const GRACE_TIERS = [
  { label: '0–2 pagos', days: 1, title: '1 día 0%' },
  { label: '3–5 pagos', days: 2, title: '2 días 0%' },
  { label: '6–9 pagos', days: 3, title: '3 días 0%' },
  { label: '10+ pagos', days: 7, title: '7 días 0%' }
];

export const Phase4HubScreen: React.FC<Phase4HubScreenProps> = ({
  initialTab = 'bnpl',
  onBack,
  onOpenProfile
}) => {
  const toast = useToast();
  const publicFeatures = usePublicFeatures();
  const reduced = useReducedMotion();
  const swrScope = getMerchantId() || 'anon';
  const cachedP4 = readSwr<any>('phase4_bundle', swrScope);
  const safeInitialTab: Phase4Tab =
    !publicFeatures.credit && (initialTab === 'bnpl' || initialTab === 'credit') ? 'cashback' : initialTab;
  const [tab, setTab] = useState<Phase4Tab>(safeInitialTab);
  const [prevInitialTab, setPrevInitialTab] = useState<Phase4Tab>(safeInitialTab);
  if (safeInitialTab !== prevInitialTab) {
    setPrevInitialTab(safeInitialTab);
    setTab(safeInitialTab);
  }
  const activeTab: Phase4Tab =
    !publicFeatures.credit && (tab === 'bnpl' || tab === 'credit') ? 'cashback' : tab;
  const [loading, setLoading] = useState(() => !cachedP4);
  const [loadError, setLoadError] = useState(false);

  const [bnpl, setBnpl] = useState<BnplOverview | null>(() => cachedP4?.bnpl ?? null);
  const [cashback, setCashback] = useState<CashbackResponse | null>(() => cachedP4?.cashback ?? null);
  const [suppliers, setSuppliers] = useState<NetworkSupplier[]>(() => cachedP4?.suppliers ?? []);
  const [mySupplier, setMySupplier] = useState<MySupplierProfile | null>(() => cachedP4?.mySupplier ?? null);
  const [creditLine, setCreditLine] = useState<Awaited<ReturnType<typeof v3Api.getCreditLine>> | null>(() => cachedP4?.creditLine ?? null);
  const [creditLevels, setCreditLevels] = useState<Array<{ level: number; name: string; max_line_cents: number; down_payment_pct: number }>>(
    () => cachedP4?.creditLevels ?? []
  );
  const [creditScore, setCreditScore] = useState<Awaited<ReturnType<typeof v3Api.getCreditScore>> | null>(() => cachedP4?.creditScore ?? null);
  const [activeCredit, setActiveCredit] = useState<Awaited<ReturnType<typeof v3Api.getActiveCreditPurchase>>>(
    () => cachedP4?.activeCredit ?? null
  );

  // Formulario BNPL 0%
  const [bnplSupplierId, setBnplSupplierId] = useState('');
  const [bnplAmountPen, setBnplAmountPen] = useState('');
  const [bnplDesc, setBnplDesc] = useState('Reposición de mercadería');
  const [useCashback, setUseCashback] = useState(false);
  const [busy, setBusy] = useState(false);

  // Formulario Crédito
  const [creditSupplierId, setCreditSupplierId] = useState('');
  const [creditAmountPen, setCreditAmountPen] = useState('');
  const [creditInstallments, setCreditInstallments] = useState(3);
  const [simulation, setSimulation] = useState<any>(null);

  // Formulario Retiro Cashback
  const [withdrawPen, setWithdrawPen] = useState('');

  // Formulario "Volverme proveedor de la red"
  const [supActive, setSupActive] = useState(false);
  const [supCategory, setSupCategory] = useState('Abarrotes y Mayorista');
  const [supMinPen, setSupMinPen] = useState('100');
  const [supDiscountPct, setSupDiscountPct] = useState('5');
  const [supZones, setSupZones] = useState('Lima Metropolitana');
  const [supWa, setSupWa] = useState('');
  const [searchSup, setSearchSup] = useState('');

  const loadAll = useCallback(() => {
    Promise.all([
      publicFeatures.credit ? v3Api.getBnpl().catch(() => null) : Promise.resolve(null),
      v3Api.getCashback(),
      v3Api.getNetworkSuppliers(),
      v3Api.getMySupplier(),
      publicFeatures.credit ? v3Api.getCreditLine().catch(() => null) : Promise.resolve(null),
      publicFeatures.credit ? v3Api.getCreditLevels().catch(() => []) : Promise.resolve([]),
      publicFeatures.credit ? v3Api.getCreditScore().catch(() => null) : Promise.resolve(null),
      publicFeatures.credit ? v3Api.getActiveCreditPurchase().catch(() => null) : Promise.resolve(null)
    ])
      .then(([b, c, s, ms, cl, lv, sc, ac]) => {
        setBnpl(b);
        setCashback(c);
        const list = s.suppliers || [];
        setSuppliers(list);
        const firstBuyable = list.find((x) => !x.is_self);
        const firstCredit = list.find((x) => !x.is_self && x.accepts_credit);
        if (firstBuyable) {
          setBnplSupplierId((prev) => (list.some((x) => x.id === prev && !x.is_self) ? prev : firstBuyable.id));
        }
        if (firstCredit) {
          setCreditSupplierId((prev) => (list.some((x) => x.id === prev && !x.is_self && x.accepts_credit) ? prev : firstCredit.id));
        }
        setMySupplier(ms.supplier);
        setSupActive(Boolean(ms.supplier.active));
        setSupCategory(ms.supplier.wholesale_category || 'GENERAL');
        setSupMinPen(String(Math.round((ms.supplier.min_order_cents || 10_000) / 100)));
        setSupDiscountPct(String(ms.supplier.network_discount_pct ?? 5));
        setSupZones(ms.supplier.delivery_zones || 'Lima Metropolitana');
        setSupWa(ms.supplier.whatsapp_orders || '');
        const parsedLevels = Array.isArray(lv) ? lv : ((lv as any)?.levels || []);
        const parsedActive = ac && typeof ac === 'object' && 'id' in ac ? ac : ((ac as any)?.purchase ?? null);
        setCreditLine(cl);
        setCreditLevels(parsedLevels);
        setCreditScore(sc);
        setActiveCredit(parsedActive);
        writeSwr(
          'phase4_bundle',
          {
            bnpl: b,
            cashback: c,
            suppliers: list,
            mySupplier: ms.supplier,
            creditLine: cl,
            creditLevels: parsedLevels,
            creditScore: sc,
            activeCredit: parsedActive
          },
          getMerchantId() || 'anon'
        );
        setLoadError(false);
      })
      .catch(() => {
        setLoadError(true);
        toast.error('No pudimos cargar Capital y Red Kuota.');
      })
      .finally(() => setLoading(false));
  }, [toast, publicFeatures.credit]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const currentCreditLevel = Number(creditLine?.level?.level ?? 1);
  const currentLevelName = creditLine?.level?.name || 'Brote';
  const currentDownPct = Number(creditLine?.level?.down_payment_pct ?? 50);
  const totalLimitCents = Number(creditLine?.line?.total_limit_cents ?? 0);
  const usedCreditCents = Number(creditLine?.line?.used_cents ?? 0);
  const availableCreditCents = Number(creditLine?.line?.available_cents ?? Math.max(0, totalLimitCents - usedCreditCents));
  const scoreValue = Number(creditScore?.total ?? (creditScore as any)?.score ?? 0);
  const maxPurchaseAllowedCents =
    currentDownPct < 100 ? Math.floor((availableCreditCents * 100) / (100 - currentDownPct)) : availableCreditCents;

  // Simulación automática cuando cambia monto, cuotas o nivel en la pestaña Crédito
  useEffect(() => {
    if (!publicFeatures.credit || activeTab !== 'credit') return;
    const cents = Math.round(Number(creditAmountPen) * 100);
    const t = window.setTimeout(() => {
      if (!Number.isFinite(cents) || cents < 5000) {
        setSimulation(null);
        return;
      }
      v3Api.simulateCredit(cents, creditInstallments, currentCreditLevel).then(setSimulation).catch(() => setSimulation(null));
    }, 220);
    return () => window.clearTimeout(t);
  }, [activeTab, publicFeatures.credit, creditAmountPen, creditInstallments, currentCreditLevel]);

  const buyableSuppliers = suppliers.filter((s) => !s.is_self);
  const selectedBnplSupplier = buyableSuppliers.find((s) => s.id === bnplSupplierId) || buyableSuppliers[0];
  const bnplPrincipalCents = Math.max(0, Math.round(Number(bnplAmountPen || 0) * 100));
  const cashbackAvail = cashback?.wallet.balance_cents || 0;
  const appliedCashbackPreview = useCashback ? Math.min(cashbackAvail, bnplPrincipalCents) : 0;
  const discountPreview =
    appliedCashbackPreview > 0
      ? Math.min(bnplPrincipalCents - appliedCashbackPreview, Math.round(bnplPrincipalCents * ((selectedBnplSupplier?.network_discount_pct ?? 5) / 100)))
      : 0;
  const bnplFinancedPreview = Math.max(0, bnplPrincipalCents - discountPreview - appliedCashbackPreview);

  const handleCreateBnpl = async () => {
    if (bnplPrincipalCents < 2000) {
      toast.error('Ingresa un monto de al menos S/ 20.00.');
      return;
    }
    try {
      await promptPin({
        title: 'Confirmar compra BNPL 0%',
        kind: 'action',
        summary: `${selectedBnplSupplier?.name || 'Proveedor'} · ${soles(bnplFinancedPreview)} a 0% por ${bnpl?.grace_days || 1} día(s)`,
        verify: async (pin) => {
          await v3Api.createBnplOrder({
            supplier_id: bnplSupplierId,
            principal_cents: bnplPrincipalCents,
            description: bnplDesc.trim() || 'Compra en Red de Proveedores',
            apply_cashback_cents: appliedCashbackPreview,
            pin
          });
        }
      });
      toast.success('¡Compra BNPL 0% confirmada!');
      setUseCashback(false);
      loadAll();
    } catch (e: any) {
      if (!isCancelled(e)) toast.error(e?.message || 'No pudimos confirmar tu compra BNPL.');
    }
  };

  const handlePayBnpl = async (orderId: string) => {
    setBusy(true);
    try {
      const res = await v3Api.payBnplOrder(orderId);
      toast.success(
        res.paid_in_grace
          ? `¡Pagado a 0%! Acumulas ${res.on_time_count} pago(s) puntual(es) (${res.new_grace_days} día(s) de gracia).`
          : 'Orden liquidada.'
      );
      loadAll();
    } catch (e: any) {
      toast.error(e?.message || 'No pudimos procesar el pago.');
    } finally {
      setBusy(false);
    }
  };

  const handleConvertBnpl = async (orderId: string) => {
    setBusy(true);
    try {
      const res = await v3Api.convertBnplOrder(orderId);
      toast.info(res.message);
      loadAll();
    } catch (e: any) {
      toast.error(e?.message || 'No pudimos convertir la orden.');
    } finally {
      setBusy(false);
    }
  };

  const handleCreateCredit = async () => {
    const totalCents = Math.round(Number(creditAmountPen) * 100);
    if (!Number.isFinite(totalCents) || totalCents < 5000) {
      toast.error('Ingresa un monto de al menos S/ 50.00.');
      return;
    }
    const idem = `cred_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    try {
      await promptPin({
        title: 'Confirmar compra a crédito',
        kind: 'action',
        summary: `${soles(totalCents)} en ${creditInstallments} cuota(s)`,
        verify: async (pin) => {
          await v3Api.createCreditPurchase({
            provider_id: creditSupplierId,
            total_cents: totalCents,
            installments: creditInstallments,
            pin,
            idempotency_key: idem
          });
        }
      });
      toast.success('¡Compra a crédito aprobada!');
      loadAll();
    } catch (e: any) {
      if (!isCancelled(e)) toast.error(e?.message || 'No pudimos crear tu compra a crédito.');
    }
  };

  const handlePayInstallment = async (instId: string) => {
    setBusy(true);
    try {
      const res = await v3Api.payCreditInstallment(instId);
      if (res?.promoted && res?.level) {
        toast.success(`¡Subiste al Nivel ${res.level}! Tu línea y condiciones mejoraron.`);
      } else if (res?.purchase_settled) {
        toast.success('¡Compra saldada por completo! Tu línea quedó libre.');
      } else {
        toast.success('¡Cuota pagada! Tu línea y score se actualizaron.');
      }
      loadAll();
    } catch (e: any) {
      toast.error(e?.message || 'No pudimos pagar la cuota.');
    } finally {
      setBusy(false);
    }
  };

  const handleSettleCredit = async (purchaseId: string) => {
    setBusy(true);
    try {
      const res = await v3Api.settleCreditPurchase(purchaseId);
      toast.success(res?.message || '¡Compra liquidada! Tu línea quedó libre.');
      loadAll();
    } catch (e: any) {
      toast.error(e?.message || 'No pudimos liquidar la compra.');
    } finally {
      setBusy(false);
    }
  };

  const handleWithdrawCashback = async () => {
    const cents = Math.round(Number(withdrawPen) * 100);
    if (!Number.isFinite(cents) || cents < 1000) {
      toast.error('El retiro mínimo es S/ 10.00.');
      return;
    }
    try {
      await promptPin({
        title: 'Retirar Cashback 2.5%',
        kind: 'action',
        summary: `Abono de ${soles(cents)} a ${cashback?.settlement_account || 'tu cuenta'}`,
        verify: async (pin) => {
          await v3Api.withdrawCashback(cents, pin);
        }
      });
      toast.success(`Retiro de ${soles(cents)} programado a tu cuenta bancaria.`);
      setWithdrawPen('');
      loadAll();
    } catch (e: any) {
      if (!isCancelled(e)) toast.error(e?.message || 'No pudimos retirar tu cashback.');
    }
  };

  const handleSaveMySupplier = async (nextActive = supActive) => {
    setBusy(true);
    try {
      const res = await v3Api.saveMySupplier({
        active: nextActive,
        wholesale_category: supCategory.trim() || 'GENERAL',
        min_order_cents: Math.max(1000, Math.round(Number(supMinPen || 100) * 100)),
        network_discount_pct: Math.max(0, Math.min(30, Math.round(Number(supDiscountPct || 5)))),
        accepts_bnpl: true,
        accepts_cashback: true,
        accepts_credit: true,
        delivery_zones: supZones.trim() || 'Lima Metropolitana',
        whatsapp_orders: supWa.trim() || null
      });
      setMySupplier(res.supplier);
      setSupActive(Boolean(res.supplier.active));
      toast.success(
        res.supplier.active
          ? '¡Tu comercio ahora vende al por mayor en la Red de Proveedores Kuota!'
          : 'Perfil mayorista pausado'
      );
      loadAll();
    } catch (e: any) {
      toast.error(e?.message || 'No pudimos actualizar tu perfil de proveedor.');
    } finally {
      setBusy(false);
    }
  };

  const filteredSuppliers = suppliers.filter((s) => {
    const q = searchSup.trim().toLowerCase();
    if (!q) return true;
    return `${s.name} ${s.category} ${s.delivery_zones || ''}`.toLowerCase().includes(q);
  });

  return (
    <div className="flex-1 flex flex-col bg-[#E6EDFD] pb-10">
      <div className="sticky top-0 z-20 bg-[#E6EDFD]/95 backdrop-blur-md px-4 py-3.5 space-y-3">
        <div className="flex items-center gap-3">
          <button
            type="button"
            aria-label="Volver"
            onClick={onBack}
            className="w-10 h-10 rounded-full bg-[#FFFEFF] border border-[#AFC5F6]/70 flex items-center justify-center text-[#0B2545] cursor-pointer shrink-0 active:scale-95 transition"
          >
            <ArrowLeft size={18} />
          </button>
          <h1 className="font-display text-xl font-bold text-[#0B2545] tracking-[-0.02em]">Crédito y Red</h1>
        </div>

        <div className="grid grid-cols-4 gap-1 p-1 bg-[#FFFEFF] border border-[#AFC5F6]/70 rounded-full">
          {(
            (
              publicFeatures.credit
                ? ([
                    { id: 'bnpl', label: 'BNPL' },
                    { id: 'credit', label: 'Crédito' },
                    { id: 'cashback', label: 'Cashback' },
                    { id: 'network', label: 'Red' }
                  ] as const)
                : ([
                    { id: 'cashback', label: 'Cashback' },
                    { id: 'network', label: 'Red' }
                  ] as const)
            )
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className={`relative py-2 rounded-full text-xs font-semibold cursor-pointer transition-colors ${
                activeTab === t.id ? 'text-white' : 'text-[#4A5F7E]'
              }`}
            >
              {activeTab === t.id && (
                <m.span
                  layoutId="phase4-tab-pill"
                  transition={reduced ? { duration: 0 } : { type: 'spring', stiffness: 500, damping: 34 }}
                  className="absolute inset-0 rounded-full bg-[#1A3BB0]"
                />
              )}
              <span className="relative z-10">{t.label}</span>
            </button>
          ))}
        </div>
      </div>

      {loading && !cashback ? (
        <LoadState error={loadError} onRetry={() => { setLoading(true); loadAll(); }} />
      ) : !cashback || (publicFeatures.credit && (activeTab === 'bnpl') && !bnpl) ? (
        <LoadState error={true} onRetry={() => { setLoading(true); loadAll(); }} />
      ) : (
        <m.div
          key={activeTab}
          initial={reduced ? false : { opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
          className="p-4 space-y-4"
        >
          {/* ── TAB 1: BNPL DIARIO 0% ─────────────────────────────────────── */}
          {publicFeatures.credit && activeTab === 'bnpl' && bnpl && (
            <>
              <section className="p-5 rounded-[28px] lg-hero-sapphire text-white space-y-3.5">
                <div className="relative z-10 flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#AFC5F6]">
                    <Sparkles size={13} /> BNPL 0%
                  </span>
                  <span className="px-3 py-1 rounded-full bg-white/14 text-xs font-semibold text-white">
                    {bnpl.grace_days} {bnpl.grace_days === 1 ? 'día' : 'días'} sin interés
                  </span>
                </div>
                <div className="relative z-10">
                  <p className="text-xs text-[#E6EDFD]/85">Disponible hoy</p>
                  <p className="font-display text-[36px] leading-none font-bold tracking-[-0.03em] tabular-nums mt-1">
                    <AnimatedAmount cents={bnpl.available_cents} />
                  </p>
                  <p className="text-xs text-[#AFC5F6] mt-2 tabular-nums">
                    Línea {soles(bnpl.limit_cents)}{!bnpl.is_formal ? ' · con RUC hasta S/ 5,000' : ''}
                  </p>
                </div>

                {/* Escala progresiva de días de gracia 1 -> 2 -> 3 -> 7 días */}
                <div className="relative z-10 pt-3 border-t border-white/15 space-y-2">
                  <div className="flex items-center justify-between text-xs text-[#E6EDFD]/90">
                    <span>Días a 0%</span>
                    <span className="font-semibold tabular-nums">{bnpl.on_time_count} puntuales</span>
                  </div>
                  <div className="grid grid-cols-4 gap-1.5">
                    {GRACE_TIERS.map((gt) => {
                      const unlocked = bnpl.grace_days >= gt.days;
                      return (
                        <div
                          key={gt.days}
                          className={`p-2 rounded-[14px] text-center border ${
                            unlocked ? 'bg-[#FFFEFF] text-[#1A3BB0] border-[#FFFEFF]' : 'bg-white/10 text-[#AFC5F6] border-white/15'
                          }`}
                        >
                          <p className="font-display text-xs font-bold">{gt.title}</p>
                          <p className="text-[10px] opacity-80">{gt.label}</p>
                        </div>
                      );
                    })}
                  </div>
                  {bnpl.next_grace_tier && (
                    <p className="text-xs text-[#E6EDFD]">
                      Falta{bnpl.next_grace_tier.remaining === 1 ? '' : 'n'} {bnpl.next_grace_tier.remaining} pago(s) para {bnpl.next_grace_tier.next_grace_days} días a 0%.
                    </p>
                  )}
                </div>
              </section>

              {/* Nueva orden BNPL */}
              <section className="p-4 rounded-[24px] kuota-card space-y-3">
                <h2 className="font-display text-[13px] font-semibold text-[#4A5F7E]">Reponer mercadería a 0%</h2>
                <div>
                  <label className="text-[11px] font-bold text-[#4a5f7e]">Proveedor de la Red Kuota</label>
                  <select
                    value={bnplSupplierId}
                    onChange={(e) => setBnplSupplierId(e.target.value)}
                    className="mt-1 w-full px-3 py-2.5 rounded-xl border border-[#d3dcf2] text-xs font-bold text-[#0b2545] bg-white"
                  >
                    {buyableSuppliers.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name} · {s.category} ({s.network_discount_pct}% dto. cashback)
                      </option>
                    ))}
                  </select>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="text-[11px] font-bold text-[#4a5f7e]">Monto (S/)</label>
                    <input
                      type="number"
                      min="20"
                      step="10"
                      value={bnplAmountPen}
                      onChange={(e) => setBnplAmountPen(e.target.value)}
                      className="mt-1 w-full px-3 py-2.5 rounded-xl border border-[#d3dcf2] text-sm font-black text-[#0b2545]"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] font-bold text-[#4a5f7e]">Concepto</label>
                    <input
                      value={bnplDesc}
                      onChange={(e) => setBnplDesc(e.target.value)}
                      placeholder="Mercadería"
                      className="mt-1 w-full px-3 py-2.5 rounded-xl border border-[#d3dcf2] text-xs text-[#0b2545]"
                    />
                  </div>
                </div>

                {cashbackAvail > 0 && (
                  <label className="flex items-center justify-between gap-2 p-3 rounded-2xl bg-emerald-50 border border-emerald-200 cursor-pointer">
                    <div className="min-w-0">
                      <p className="text-xs font-black text-emerald-900">
                        Usar mi Cashback ({soles(cashbackAvail)})
                      </p>
                      <p className="text-[10px] text-emerald-700">
                        Desbloquea +{selectedBnplSupplier?.network_discount_pct ?? 5}% de descuento exclusivo en este proveedor.
                      </p>
                    </div>
                    <input
                      type="checkbox"
                      checked={useCashback}
                      onChange={(e) => setUseCashback(e.target.checked)}
                      className="w-5 h-5 accent-emerald-600"
                    />
                  </label>
                )}

                <div className="p-3 rounded-2xl bg-[#f7f9ff] border border-[#e1e8f8] space-y-1 text-xs">
                  <div className="flex justify-between text-[#4a5f7e]">
                    <span>Mercadería</span>
                    <span className="font-bold text-[#0b2545]">{soles(bnplPrincipalCents)}</span>
                  </div>
                  {discountPreview > 0 && (
                    <div className="flex justify-between text-emerald-700">
                      <span>Descuento Red ({selectedBnplSupplier?.network_discount_pct ?? 5}%)</span>
                      <span className="font-black">−{soles(discountPreview)}</span>
                    </div>
                  )}
                  {appliedCashbackPreview > 0 && (
                    <div className="flex justify-between text-emerald-700">
                      <span>Cashback aplicado</span>
                      <span className="font-black">−{soles(appliedCashbackPreview)}</span>
                    </div>
                  )}
                  <div className="flex justify-between pt-1.5 border-t border-[#d3dcf2] font-black text-[#00248b]">
                    <span>A pagar en {bnpl.grace_days} día(s) (0%)</span>
                    <span>{soles(bnplFinancedPreview)}</span>
                  </div>
                </div>

                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleCreateBnpl()}
                  className="w-full h-14 rounded-full lg-btn-primary font-semibold text-sm cursor-pointer"
                >
                  Confirmar compra con PIN
                </button>
                <p className="text-[10px] text-[#4a5f7e] text-center">
                  0% en tu periodo de gracia · 5% a 60 días si lo extiendes.
                </p>
              </section>

              {/* Órdenes BNPL activas */}
              <section className="space-y-2">
                <h2 className="text-xs font-black uppercase tracking-wider text-[#4a5f7e]">
                  Órdenes BNPL activas ({bnpl.active_orders.length})
                </h2>
                {bnpl.active_orders.length === 0 ? (
                  <div className="p-4 rounded-2xl bg-white border border-dashed border-[#c5cfe8] text-center text-xs text-[#4a5f7e]">
                    No tienes saldos BNPL pendientes.
                  </div>
                ) : (
                  bnpl.active_orders.map((ord) => (
                    <div key={ord.id} className="p-3.5 rounded-2xl bg-white border border-[#e1e8f8] space-y-2.5">
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <p className="text-xs font-black text-[#0b2545]">{ord.supplier_name}</p>
                          <p className="text-[11px] text-[#4a5f7e]">{ord.description}</p>
                          <p className="text-[10px] text-[#4a5f7e] mt-0.5 flex items-center gap-1">
                            <Clock size={11} />
                            {ord.status === 'ACTIVE_GRACE'
                              ? `Vence a 0%: ${new Date(ord.due_grace_at).toLocaleDateString('es-PE')}`
                              : `Crédito 5% · vence: ${new Date(ord.due_credit_at).toLocaleDateString('es-PE')}`}
                          </p>
                        </div>
                        <div className="text-right">
                          <p className="text-sm font-black text-[#0b2545]">{soles(ord.total_due_cents)}</p>
                          <span
                            className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-black ${
                              ord.status === 'ACTIVE_GRACE' ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-900'
                            }`}
                          >
                            {ord.status === 'ACTIVE_GRACE' ? 'En gracia · 0%' : 'Crédito 5%'}
                          </span>
                        </div>
                      </div>
                      <div className="flex gap-2">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handlePayBnpl(ord.id)}
                          className="flex-1 py-2.5 rounded-xl bg-emerald-600 text-white text-xs font-black cursor-pointer"
                        >
                          Pagar {soles(ord.total_due_cents)}
                        </button>
                        {ord.status === 'ACTIVE_GRACE' && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleConvertBnpl(ord.id)}
                            className="px-3 py-2.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-[11px] font-bold cursor-pointer"
                          >
                            Pasar a 5% (60d)
                          </button>
                        )}
                      </div>
                    </div>
                  ))
                )}
              </section>
            </>
          )}

          {/* ── TAB 2: CRÉDITO POR NIVELES ────────────────────────────────── */}
          {publicFeatures.credit && activeTab === 'credit' && (
            <>
              <section className="p-5 rounded-[28px] lg-hero-sapphire text-white space-y-3.5">
                <div className="relative z-10 flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#AFC5F6]">
                    <Layers size={13} /> Nivel {currentCreditLevel} · {currentLevelName}
                  </span>
                  <span className="inline-flex items-center gap-1 px-3 py-1 rounded-full bg-white/14 text-white text-xs font-semibold tabular-nums">
                    <TrendingUp size={12} /> Score {scoreValue}
                  </span>
                </div>

                <div className="relative z-10">
                  <p className="text-xs text-[#E6EDFD]/85">Línea disponible</p>
                  <p className="font-display text-[36px] leading-none font-bold tracking-[-0.03em] tabular-nums mt-1">
                    <AnimatedAmount cents={availableCreditCents} />
                  </p>
                  <div className="mt-2.5 flex flex-wrap gap-1.5 text-xs text-[#E6EDFD]">
                    <span className="px-2.5 py-0.5 rounded-full bg-white/12 tabular-nums">Tope {soles(totalLimitCents)}</span>
                    <span className="px-2.5 py-0.5 rounded-full bg-white/12 tabular-nums">Inicial {currentDownPct}%</span>
                    <span className="px-2.5 py-0.5 rounded-full bg-white/12 tabular-nums">Máx. {soles(maxPurchaseAllowedCents)}</span>
                  </div>
                </div>

                {/* Progreso visual al siguiente nivel */}
                {creditLine?.next_level && (
                  <div className="relative z-10 pt-3 border-t border-white/15 space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-[#E6EDFD]">
                        Nivel {creditLine.next_level.level} · {soles(creditLine.next_level.max_line_cents)}
                      </span>
                      <span className="font-semibold text-[#FFFEFF] tabular-nums">
                        {creditLine.next_level.progress.current}/{creditLine.next_level.progress.target} pagos
                      </span>
                    </div>
                    <div className="h-2 rounded-full bg-white/18 overflow-hidden">
                      <m.div
                        className="h-full rounded-full bg-[#FFFEFF] origin-left"
                        initial={reduced ? false : { scaleX: 0 }}
                        animate={{
                          scaleX: Math.min(1, creditLine.next_level.progress.current / Math.max(1, creditLine.next_level.progress.target))
                        }}
                        transition={{ type: 'spring', stiffness: 180, damping: 24 }}
                      />
                    </div>
                  </div>
                )}
              </section>

              {/* Compra activa en curso */}
              {activeCredit && (
                <section className="p-4 rounded-3xl bg-white border-2 border-[#1a3bb0]/25 space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <span className="text-[10px] font-black uppercase text-[#1a3bb0]">Compra activa · {activeCredit.receipt_number}</span>
                      <h2 className="text-sm font-black text-[#0b2545] truncate">{activeCredit.provider?.name || 'Proveedor Kuota'}</h2>
                    </div>
                    {activeCredit.tea_pct != null && (
                      <span className="px-2 py-0.5 rounded-full bg-blue-100 text-[#00248b] text-[10px] font-black shrink-0">
                        TCEA {Number(activeCredit.tcea_pct ?? activeCredit.tea_pct).toFixed(1)}%
                      </span>
                    )}
                  </div>

                  {/* Barra de avance amortizado */}
                  <div className="space-y-1">
                    <div className="flex justify-between text-[11px] font-bold">
                      <span className="text-[#4a5f7e]">Total {soles(activeCredit.total_cents)} · Inicial {soles(activeCredit.down_payment_cents)}</span>
                      <span className="text-[#1a3bb0]">{activeCredit.amortized_pct}% pagado</span>
                    </div>
                    <div className="h-2 rounded-full bg-[#eff3ff] overflow-hidden">
                      <m.div
                        className="h-full rounded-full bg-[#1a3bb0] origin-left"
                        initial={reduced ? false : { scaleX: 0 }}
                        animate={{ scaleX: Math.min(1, Math.max(0, Number(activeCredit.amortized_pct || 0) / 100)) }}
                        transition={{ type: 'spring', stiffness: 180, damping: 24 }}
                      />
                    </div>
                  </div>

                  <div className="space-y-2">
                    {(activeCredit.installments || []).map((inst) => (
                      <div key={inst.id} className="p-2.5 rounded-xl bg-[#f7f9ff] border border-[#e1e8f8] flex items-center justify-between gap-2">
                        <div>
                          <p className="text-xs font-bold text-[#0b2545]">Cuota {inst.number}/{activeCredit.installments_count} · {inst.due_date}</p>
                          <p className={`text-[10px] font-bold ${inst.status === 'PAID' ? 'text-emerald-700' : 'text-[#4a5f7e]'}`}>
                            {inst.status === 'PAID' ? 'Pagada ✓' : 'Pendiente'}
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-black text-[#0b2545] tabular-nums">{soles(inst.amount_cents)}</span>
                          {inst.status !== 'PAID' && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handlePayInstallment(inst.id)}
                              className="px-3 py-1.5 rounded-lg bg-[#1a3bb0] text-white text-[11px] font-black cursor-pointer"
                            >
                              Pagar
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>

                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleSettleCredit(activeCredit.id)}
                    className="w-full py-2.5 rounded-xl bg-[#eff3ff] text-[#00248b] text-xs font-black cursor-pointer"
                  >
                    Liquidar compra completa ahora
                  </button>
                </section>
              )}

              {/* Simulador + Nueva compra a crédito */}
              {!activeCredit && (
                <section className="p-4 rounded-3xl bg-white border border-[#e1e8f8] space-y-3">
                  <div className="flex items-center justify-between">
                    <h2 className="text-xs font-black uppercase tracking-wider text-[#4a5f7e]">Calcular y comprar</h2>
                    <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-full">Bajo tope BCRP</span>
                  </div>
                  <div>
                    <label className="text-[11px] font-bold text-[#4a5f7e]">Proveedor</label>
                    <select
                      value={creditSupplierId}
                      onChange={(e) => setCreditSupplierId(e.target.value)}
                      className="mt-1 w-full px-3 py-2.5 rounded-xl border border-[#d3dcf2] text-xs font-bold text-[#0b2545] bg-white"
                    >
                      {buyableSuppliers.filter((s) => s.accepts_credit).map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name} · {s.category}
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* Chips rápidos de monto */}
                  <div className="flex gap-1.5 flex-wrap">
                    {[200, 400, 800, 1200].map((v) => (
                      <button
                        key={v}
                        type="button"
                        onClick={() => setCreditAmountPen(String(v))}
                        className={`px-2.5 py-1 rounded-full text-[11px] font-black cursor-pointer transition ${
                          Number(creditAmountPen) === v ? 'bg-[#1a3bb0] text-white' : 'bg-[#eff3ff] text-[#00248b]'
                        }`}
                      >
                        S/ {v}
                      </button>
                    ))}
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="text-[11px] font-bold text-[#4a5f7e]">Compra (S/)</label>
                      <input
                        type="number"
                        min="50"
                        step="50"
                        value={creditAmountPen}
                        onChange={(e) => setCreditAmountPen(e.target.value)}
                        className="mt-1 w-full px-3 py-2.5 rounded-xl border border-[#d3dcf2] text-sm font-black text-[#0b2545]"
                      />
                    </div>
                    <div>
                      <label className="text-[11px] font-bold text-[#4a5f7e]">Cuotas (c/14 días)</label>
                      <div className="grid grid-cols-3 gap-1 mt-1">
                        {[3, 4, 6].map((n) => (
                          <button
                            key={n}
                            type="button"
                            onClick={() => setCreditInstallments(n)}
                            className={`py-2.5 rounded-xl text-xs font-black cursor-pointer ${
                              creditInstallments === n ? 'bg-[#1a3bb0] text-white' : 'bg-[#eff3ff] text-[#4a5f7e]'
                            }`}
                          >
                            {n}x
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>

                  {simulation && (
                    <div className="p-3 rounded-2xl bg-[#f7f9ff] border border-[#e1e8f8] space-y-1.5 text-xs">
                      <div className="grid grid-cols-3 gap-2 text-center">
                        <div className="p-2 rounded-xl bg-white border border-[#e1e8f8]">
                          <p className="text-[10px] text-[#4a5f7e]">Inicial ({simulation.down_payment_pct}%)</p>
                          <p className="text-xs font-black text-[#0b2545]">{soles(simulation.down_payment_cents)}</p>
                        </div>
                        <div className="p-2 rounded-xl bg-white border border-[#e1e8f8]">
                          <p className="text-[10px] text-[#4a5f7e]">Financiado</p>
                          <p className="text-xs font-black text-[#0b2545]">{soles(simulation.financed_cents)}</p>
                        </div>
                        <div className="p-2 rounded-xl bg-[#eff3ff] border border-[#c7d6fa]">
                          <p className="text-[10px] text-[#1a3bb0] font-bold">{simulation.installments_count} cuotas</p>
                          <p className="text-xs font-black text-[#00248b]">{soles(simulation.installment_cents)}</p>
                        </div>
                      </div>
                      <div className="flex justify-between pt-1 text-[11px] text-emerald-700 font-bold">
                        <span>TCEA real (sin comisiones)</span>
                        <span>{Number(simulation.tcea_pct ?? simulation.tea_pct ?? 0).toFixed(1)}%</span>
                      </div>
                    </div>
                  )}

                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleCreateCredit()}
                    className="w-full py-3.5 rounded-2xl bg-gradient-to-r from-[#00248b] to-[#1a3bb0] text-white font-black text-sm cursor-pointer"
                  >
                    Confirmar compra a crédito con PIN
                  </button>
                </section>
              )}

              {/* Escalera de 6 niveles */}
              <section className="space-y-2">
                <div className="flex items-center justify-between">
                  <h2 className="text-xs font-black uppercase tracking-wider text-[#4a5f7e]">6 niveles Kuota</h2>
                  <span className="text-[10px] font-bold text-[#4a5f7e]">3 pagos puntuales = +1 nivel</span>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  {creditLevels.map((lv) => {
                    const isCur = lv.level === currentCreditLevel;
                    const unlocked = lv.level <= currentCreditLevel;
                    return (
                      <div
                        key={lv.level}
                        className={`p-3 rounded-2xl border space-y-1 ${
                          isCur
                            ? 'bg-[#eff3ff] border-[#1a3bb0] ring-1 ring-[#1a3bb0]/20'
                            : unlocked
                              ? 'bg-emerald-50/50 border-emerald-200'
                              : 'bg-white border-[#e1e8f8]'
                        }`}
                      >
                        <div className="flex items-center justify-between">
                          <span className={`text-[10px] font-black uppercase ${isCur ? 'text-[#1a3bb0]' : 'text-[#4a5f7e]'}`}>
                            Nivel {lv.level}
                          </span>
                          {isCur && (
                            <span className="px-1.5 py-0.5 rounded-full bg-[#1a3bb0] text-white text-[9px] font-black">Actual</span>
                          )}
                        </div>
                        <p className="text-xs font-black text-[#0b2545]">{lv.name}</p>
                        <p className="text-sm font-black text-[#00248b] tabular-nums">{soles(lv.max_line_cents)}</p>
                        <p className="text-[10px] text-[#4a5f7e]">Inicial {lv.down_payment_pct}%</p>
                      </div>
                    );
                  })}
                </div>
              </section>
            </>
          )}

          {/* ── TAB 3: CASHBACK 2.5% ──────────────────────────────────────── */}
          {activeTab === 'cashback' && (
            <>
              <section className="p-5 rounded-[28px] lg-hero-sapphire text-white space-y-3.5">
                <div className="relative z-10 flex items-center justify-between">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#AFC5F6]">
                    <Coins size={13} /> Cashback 2.5%
                  </span>
                  <span className="text-xs font-semibold text-[#E6EDFD]">1% vs 3.5% POS</span>
                </div>
                <div className="relative z-10">
                  <p className="text-xs text-[#E6EDFD]/85">Disponible</p>
                  <p className="font-display text-[36px] leading-none font-bold tracking-[-0.03em] tabular-nums mt-1">
                    <AnimatedAmount cents={cashback.wallet.balance_cents} />
                  </p>
                </div>
                <div className="relative z-10 grid grid-cols-3 gap-2 pt-3 border-t border-white/15 text-xs">
                  <div>
                    <p className="text-[#AFC5F6]">Acumulado</p>
                    <p className="font-display font-bold tabular-nums">{soles(cashback.wallet.total_earned_cents)}</p>
                  </div>
                  <div>
                    <p className="text-[#AFC5F6]">En Red</p>
                    <p className="font-display font-bold tabular-nums">{soles(cashback.wallet.total_spent_network_cents)}</p>
                  </div>
                  <div>
                    <p className="text-[#AFC5F6]">Retirado</p>
                    <p className="font-display font-bold tabular-nums">{soles(cashback.wallet.total_withdrawn_cents)}</p>
                  </div>
                </div>
                {publicFeatures.credit && (
                  <button
                    type="button"
                    onClick={() => { setUseCashback(true); setTab('bnpl'); }}
                    className="relative z-10 w-full h-12 rounded-full bg-[#FFFEFF] text-[#1A3BB0] text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98] transition"
                  >
                    <BadgePercent size={15} /> Usar en Red (+5% extra)
                  </button>
                )}
              </section>

              {/* Explicación matemática exacta */}
              <section className="p-4 rounded-[24px] kuota-card space-y-2.5">
                <h2 className="font-display text-sm font-semibold text-[#0B2545]">¿Cómo ganas 2.5%?</h2>
                <p className="text-xs text-[#4A5F7E] leading-relaxed">
                  Un POS tradicional cobra 3.5% y KuotaPay cobra 1%. Esa diferencia del <strong className="text-[#0B2545]">2.5%</strong> regresa a tu saldo en cada venta.
                </p>
                <div className="grid grid-cols-3 gap-2 text-center">
                  {cashback.rate_info.examples.map((ex) => (
                    <div key={ex.sale_cents} className="p-2.5 rounded-[16px] bg-[#E6EDFD]/70 border border-[#AFC5F6]/50">
                      <p className="text-[11px] text-[#4A5F7E]">Vendes {soles(ex.sale_cents)}</p>
                      <p className="font-display text-xs font-bold text-[#1A3BB0] mt-0.5 tabular-nums">+{soles(ex.cashback_cents)}</p>
                    </div>
                  ))}
                </div>
              </section>

              {/* Retirar a cuenta bancaria */}
              <section className="p-4 rounded-3xl bg-white border border-[#e1e8f8] space-y-3">
                <h2 className="text-xs font-black uppercase tracking-wider text-[#4a5f7e]">Retirar a mi cuenta bancaria</h2>
                {cashback.settlement_account ? (
                  <>
                    <p className="text-xs text-[#4a5f7e]">
                      Cuenta destino: <strong className="text-[#0b2545]">{cashback.settlement_account}</strong>
                    </p>
                    <div className="flex gap-2">
                      <input
                        type="number"
                        min="10"
                        step="5"
                        value={withdrawPen}
                        onChange={(e) => setWithdrawPen(e.target.value)}
                        placeholder="Monto S/ (mín. 10)"
                        className="flex-1 px-3 py-2.5 rounded-xl border border-[#d3dcf2] text-sm font-black text-[#0b2545]"
                      />
                      <button
                        type="button"
                        disabled={busy || cashback.wallet.balance_cents < 1000}
                        onClick={() => void handleWithdrawCashback()}
                        className="px-4 py-2.5 rounded-xl bg-[#1a3bb0] text-white text-xs font-black flex items-center gap-1 cursor-pointer"
                      >
                        <ArrowUpRight size={15} /> Retirar
                      </button>
                    </div>
                  </>
                ) : (
                  <div className="space-y-2">
                    <p className="text-xs text-[#4a5f7e]">
                      Registra tu CCI en Cuenta para retirar, o úsalo directo en proveedores.
                    </p>
                    {onOpenProfile && (
                      <button
                        type="button"
                        onClick={onOpenProfile}
                        className="px-4 py-2 rounded-xl bg-[#eff3ff] text-[#00248b] text-xs font-black cursor-pointer"
                      >
                        Registrar cuenta de abono
                      </button>
                    )}
                  </div>
                )}
              </section>

              {/* Movimientos Cashback */}
              <section className="space-y-2">
                <h2 className="text-xs font-black uppercase tracking-wider text-[#4a5f7e]">Historial de cashback</h2>
                {cashback.ledger.length === 0 ? (
                  <div className="p-4 rounded-2xl bg-white border border-dashed border-[#c5cfe8] text-center text-xs text-[#4a5f7e]">
                    Cada cobro por Kuota Payments o tu Tienda Agentic acumulará cashback aquí automáticamente.
                  </div>
                ) : (
                  cashback.ledger.map((item) => (
                    <div key={item.id} className="p-3 rounded-2xl bg-white border border-[#e1e8f8] flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-xs font-bold text-[#0b2545] truncate">{item.description || item.kind}</p>
                        <p className="text-[10px] text-[#4a5f7e]">
                          {new Date(item.created_at).toLocaleDateString('es-PE')}
                          {item.discount_bonus_cents > 0 ? ` · +${soles(item.discount_bonus_cents)} ahorro red` : ''}
                        </p>
                      </div>
                      <span
                        className={`text-xs font-black shrink-0 ${
                          item.kind === 'EARNED' ? 'text-emerald-700' : 'text-[#0b2545]'
                        }`}
                      >
                        {item.kind === 'EARNED' ? '+' : '−'}
                        {soles(item.amount_cents)}
                      </span>
                    </div>
                  ))
                )}
              </section>
            </>
          )}

          {/* ── TAB 4: RED DE PROVEEDORES UNIFICADA ───────────────────────── */}
          {activeTab === 'network' && (
            <>
              {/* Volverme proveedor desde la misma interfaz (Doc. Producto p. 6) */}
              <section className="p-4 rounded-3xl bg-gradient-to-br from-indigo-900 to-[#1a3bb0] text-white space-y-3 shadow-md">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <span className="inline-flex items-center gap-1 text-[10px] font-black uppercase bg-white/15 px-2.5 py-1 rounded-full">
                      <Store size={12} /> Red unificada
                    </span>
                    <h2 className="text-base font-black mt-1.5">Vende a otros comercios Kuota</h2>
                    <p className="text-xs text-blue-100 leading-snug mt-0.5">
                      Activa tu modo proveedor desde esta misma app y recibe compras con Cashback, BNPL 0% y Crédito.
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={supActive}
                    onClick={() => void handleSaveMySupplier(!supActive)}
                    disabled={busy}
                    className={`px-3 py-1.5 rounded-full text-[11px] font-black shrink-0 cursor-pointer ${
                      supActive ? 'bg-emerald-400 text-[#0b2545]' : 'bg-white/20 text-white'
                    }`}
                  >
                    {supActive ? 'Activo' : 'Activar'}
                  </button>
                </div>

                {supActive && (
                  <div className="p-3 rounded-2xl bg-white/10 space-y-2 text-xs">
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="text-[10px] text-blue-200 font-bold">Rubro mayorista</label>
                        <input
                          value={supCategory}
                          onChange={(e) => setSupCategory(e.target.value)}
                          className="mt-0.5 w-full px-2.5 py-1.5 rounded-lg bg-white text-[#0b2545] text-xs font-bold"
                        />
                      </div>
                      <div>
                        <label className="text-[10px] text-blue-200 font-bold">Descuento red (%)</label>
                        <input
                          type="number"
                          min="0"
                          max="30"
                          value={supDiscountPct}
                          onChange={(e) => setSupDiscountPct(e.target.value)}
                          className="mt-0.5 w-full px-2.5 py-1.5 rounded-lg bg-white text-[#0b2545] text-xs font-black"
                        />
                      </div>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="text-[10px] text-blue-200 font-bold">Pedido mín. (S/)</label>
                        <input
                          type="number"
                          min="10"
                          value={supMinPen}
                          onChange={(e) => setSupMinPen(e.target.value)}
                          className="mt-0.5 w-full px-2.5 py-1.5 rounded-lg bg-white text-[#0b2545] text-xs font-bold"
                        />
                      </div>
                      <div>
                        <label className="text-[10px] text-blue-200 font-bold">Zonas de entrega</label>
                        <input
                          value={supZones}
                          onChange={(e) => setSupZones(e.target.value)}
                          className="mt-0.5 w-full px-2.5 py-1.5 rounded-lg bg-white text-[#0b2545] text-xs font-bold"
                        />
                      </div>
                    </div>
                    <div>
                      <label className="text-[10px] text-blue-200 font-bold">WhatsApp de pedidos mayoristas (9 dígitos)</label>
                      <input
                        type="tel"
                        inputMode="numeric"
                        maxLength={12}
                        placeholder="Ej. 999888777"
                        value={supWa}
                        onChange={(e) => setSupWa(e.target.value.replace(/[^\d+]/g, '').slice(0, 12))}
                        className="mt-0.5 w-full px-2.5 py-1.5 rounded-lg bg-white text-[#0b2545] text-xs font-bold"
                      />
                    </div>
                    <div className="flex items-center justify-between pt-1">
                      <span className="text-[11px] text-emerald-200 font-bold">
                        Ventas en red: {soles(mySupplier?.total_network_sales_cents || 0)}
                      </span>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleSaveMySupplier(true)}
                        className="px-3.5 py-1.5 rounded-lg bg-white text-[#00248b] text-xs font-black cursor-pointer"
                      >
                        Guardar perfil
                      </button>
                    </div>
                  </div>
                )}
              </section>

              {/* Buscador + Directorio de Proveedores */}
              <input
                value={searchSup}
                onChange={(e) => setSearchSup(e.target.value)}
                placeholder="Buscar proveedor o categoría (abarrotes, textil…)"
                className="w-full px-3.5 py-2.5 rounded-2xl bg-white border border-[#d3dcf2] text-xs text-[#0b2545]"
              />

              <div className="space-y-2.5">
                {filteredSuppliers.map((sup) => (
                  <div key={sup.id} className="p-3.5 rounded-2xl bg-white border border-[#e1e8f8] space-y-2.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <Building2 size={14} className="text-[#1a3bb0] shrink-0" />
                          <span className="text-xs font-black text-[#0b2545]">{sup.name}</span>
                          {sup.is_self && (
                            <span className="px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-800 text-[10px] font-black">
                              Tu negocio
                            </span>
                          )}
                          {sup.kind === 'MERCHANT_SUPPLIER' && !sup.is_self && (
                            <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[10px] font-black">
                              Comercio Kuota
                            </span>
                          )}
                        </div>
                        <p className="text-[11px] text-[#4a5f7e] mt-0.5">
                          {sup.category} · {sup.delivery_zones || 'Lima'} · Pedido mín. {soles(sup.min_order_cents)}
                        </p>
                      </div>
                      <span className="px-2 py-1 rounded-xl bg-emerald-50 text-emerald-800 text-[10px] font-black shrink-0">
                        −{sup.network_discount_pct}% cashback
                      </span>
                    </div>

                    <div className="flex flex-wrap gap-1.5 text-[10px] font-bold">
                      {sup.accepts_bnpl && <span className="px-2 py-0.5 rounded-full bg-[#eff3ff] text-[#00248b]">BNPL 0%</span>}
                      {sup.accepts_cashback && <span className="px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700">Cashback</span>}
                      {sup.accepts_credit && <span className="px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700">Crédito niveles</span>}
                      {sup.ruc_verified && (
                        <span className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded-full bg-slate-100 text-slate-700">
                          <ShieldCheck size={10} /> Verificado
                        </span>
                      )}
                    </div>

                    {sup.sample_products.length > 0 && (
                      <div className="text-[11px] text-[#4a5f7e] bg-[#f7f9ff] rounded-xl p-2 space-y-0.5">
                        {sup.sample_products.slice(0, 2).map((p) => (
                          <div key={p.name} className="flex justify-between gap-2">
                            <span className="truncate">{p.name}</span>
                            <span className="font-bold text-[#0b2545] shrink-0">{soles(p.price_cents)}</span>
                          </div>
                        ))}
                      </div>
                    )}

                    {!sup.is_self && publicFeatures.credit && (
                      <div className="grid grid-cols-2 gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setBnplSupplierId(sup.id);
                            setTab('bnpl');
                          }}
                          className="py-2 rounded-xl bg-[#1a3bb0] text-white text-xs font-black flex items-center justify-center gap-1 cursor-pointer"
                        >
                          <CheckCircle2 size={13} /> Comprar BNPL 0%
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setCreditSupplierId(sup.id);
                            setTab('credit');
                          }}
                          className="py-2 rounded-xl bg-[#eff3ff] text-[#00248b] text-xs font-black flex items-center justify-center gap-1 cursor-pointer"
                        >
                          <Wallet size={13} /> A crédito
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </>
          )}
        </m.div>
      )}
    </div>
  );
};
