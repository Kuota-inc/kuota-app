// V1 Ventas · V2 Detalle de venta · V7 Boletas · L1 Liquidaciones (Kuota App móvil).
// Catálogo, pedidos online y conciliación bancaria viven en Kuota Studio (/studio).
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, m, useReducedMotion } from 'framer-motion';
import { Capacitor } from '@capacitor/core';
import { getMerchantId, KUOTA_STUDIO_URL } from '../../api/client';
import { v2Api } from '../../api/v2';
import { AnimatedAmount } from '../../components/AnimatedAmount';
import { AccountingMonthlySheet } from '../../components/AccountingMonthlySheet';
import { BarcodeQuickPosSheet } from '../../components/BarcodeQuickPosSheet';
import { CounterModeSheet } from '../../components/CounterModeSheet';
import { CustomerCrmSheet } from '../../components/CustomerCrmSheet';
import { DailyCloseSheet } from '../../components/DailyCloseSheet';
import { ExpensesSheet } from '../../components/ExpensesSheet';
import { FiadoSheet } from '../../components/FiadoSheet';
import { PullToRefresh } from '../../components/PullToRefresh';
import { SalesInsightsCard } from '../../components/SalesInsightsCard';
import { SalesSkeleton } from '../../components/ScreenSkeleton';
import { useToast } from '../../components/toast-context';
import { LoadState } from '../../components/LoadState';
import { readSwr, writeSwr } from '../../lib/swrCache';
import { useMerchantSync } from '../../lib/merchantSync';
import { useDialog } from '../../hooks/useDialog';
import { exportOrShareImageDataUrl, exportOrShareTextFile } from '../../plugins/kuotaFiles';
import { buildThermalTicket58mmHtml, renderReceiptPngDataUrl } from '../../lib/receiptCanvas';
import { hapticLight, hapticSuccess } from '../../lib/haptics';
import {
  Ban,
  BarChart3,
  BookOpenCheck,
  CheckCircle2,
  ChevronRight,
  CreditCard,
  Download,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  Image as ImageIcon,
  Landmark,
  Lock,
  MessageCircle,
  Monitor,
  MoreHorizontal,
  Printer,
  Receipt,
  Search,
  Send,
  Share2,
  ShieldCheck,
  ShoppingBag,
  ShoppingCart,
  Users,
  X
} from 'lucide-react';

interface SalesScreenProps {
  onOpenFormalize?: () => void;
  onOpenPosList?: () => void;
  initialSubTab?: 'movimientos' | 'boletas' | 'liquidaciones';
  /** V6 → V2: abre directamente el modal de detalle de una venta validada. */
  initialSaleId?: string | null;
  onConsumeInitialSale?: () => void;
}

const soles = (cents: number) =>
  `S/ ${(cents / 100).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const saleChannelLabel = (source: string) => {
  switch (String(source || '').toUpperCase()) {
    case 'YAPE':
      return 'Yape';
    case 'PLIN':
      return 'Plin';
    case 'PAYMENT_LINK':
      return 'KuotaPay';
    case 'AGENT_POS':
      return 'Agente · 360 Pay';
    case 'AGENT_QR':
      return 'Agente · Yape/Plin';
    case 'STORE_WEB':
      return 'Tienda online';
    case 'BANK':
      return 'Banco';
    default:
      return source || 'Pago';
  }
};

const boletaStatusLabel = (status: string) => {
  switch (String(status || '').toUpperCase()) {
    case 'SIMULADA_SANDBOX':
      return 'Emitida';
    case 'EMITIDA':
    case 'ACCEPTED':
      return 'Aceptada SUNAT';
    case 'PENDING':
      return 'En proceso';
    default:
      return status || 'Emitida';
  }
};

export const SalesScreen: React.FC<SalesScreenProps> = ({
  onOpenFormalize,
  onOpenPosList,
  initialSubTab = 'movimientos',
  initialSaleId = null,
  onConsumeInitialSale
}) => {
  const toast = useToast();
  const reduced = useReducedMotion();
  const scope = getMerchantId() || 'anon';
  const [subTab, setSubTab] = useState<'movimientos' | 'boletas' | 'liquidaciones'>(initialSubTab);
  const [period, setPeriod] = useState<'today' | 'week' | 'month'>('month');
  const [summary, setSummary] = useState<any>(() => readSwr('sales_summary_month', scope));
  const [summaryError, setSummaryError] = useState(false);
  const [sales, setSales] = useState<any[]>(() => readSwr<any[]>('sales_list_month', scope) ?? []);
  const [dailyCloseOpen, setDailyCloseOpen] = useState(false);
  const [counterOpen, setCounterOpen] = useState(false);
  const [fiadoOpen, setFiadoOpen] = useState(false);
  const [expensesOpen, setExpensesOpen] = useState(false);
  const [crmOpen, setCrmOpen] = useState(false);
  const [accountingOpen, setAccountingOpen] = useState(false);
  const [quickPosOpen, setQuickPosOpen] = useState(false);
  const [moreToolsOpen, setMoreToolsOpen] = useState(false);
  const [channelFilter, setChannelFilter] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [typeFilter, setTypeFilter] = useState('ALL');
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');

  // V2 · Detalle de venta y vista previa de boleta (compatible con Android WebView)
  const [detail, setDetail] = useState<any | null>(null);
  const [voidOpen, setVoidOpen] = useState(false);
  const [voidReason, setVoidReason] = useState('');
  const [voidBusy, setVoidBusy] = useState(false);
  const [boletaPreview, setBoletaPreview] = useState<{ number: string; html: string } | null>(null);
  const detailRef = useRef<HTMLDivElement>(null);
  const boletaPreviewRef = useRef<HTMLDivElement>(null);
  const moreToolsRef = useRef<HTMLDivElement>(null);
  useDialog(detailRef, () => setDetail(null), { enabled: !!detail && !boletaPreview });
  useDialog(boletaPreviewRef, () => setBoletaPreview(null), { enabled: !!boletaPreview });
  useDialog(moreToolsRef, () => setMoreToolsOpen(false), { enabled: moreToolsOpen });

  // V7 · Boletas automáticas (Kuota Payments)
  const [boletas, setBoletas] = useState<{ ruc_required: boolean; series?: string; items: any[] } | null>(null);

  // L1 · Liquidaciones 48h
  const [settlements, setSettlements] = useState<any>(null);

  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedSearch(search.trim()), 250);
    return () => clearTimeout(t);
  }, [search]);

  useEffect(() => {
    const openQuickSale = () => setQuickPosOpen(true);
    window.addEventListener('kuota:open-quick-sale', openQuickSale);
    return () => window.removeEventListener('kuota:open-quick-sale', openQuickSale);
  }, []);

  const loadSummary = useCallback(() => {
    const sc = getMerchantId() || 'anon';
    v2Api
      .getSalesSummaryV2(period)
      .then((s) => {
        setSummary(s);
        writeSwr(`sales_summary_${period}`, s, sc);
        setSummaryError(false);
      })
      .catch(() => setSummaryError(true));
  }, [period]);

  useEffect(() => {
    loadSummary();
  }, [loadSummary]);

  const [syncTick, setSyncTick] = useState(0);
  useMerchantSync(['sales', 'catalog', 'orders', 'refunds'], () => {
    loadSummary();
    setSyncTick((n) => n + 1);
  });

  useEffect(() => {
    let alive = true;
    const isUnfiltered = channelFilter === 'ALL' && statusFilter === 'ALL' && typeFilter === 'ALL' && !debouncedSearch;
    const sc = getMerchantId() || 'anon';
    v2Api
      .getSalesListV2({
        channel: channelFilter,
        status: statusFilter,
        channel_type: typeFilter,
        period,
        q: debouncedSearch || undefined
      })
      .then((list) => {
        if (!alive) return;
        setSales(list);
        if (isUnfiltered) writeSwr(`sales_list_${period}`, list, sc);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [channelFilter, statusFilter, typeFilter, period, debouncedSearch, syncTick]);

  useEffect(() => {
    if (subTab === 'boletas') {
      v2Api.getBoletas().then(setBoletas).catch(() => setBoletas({ ruc_required: true, items: [] }));
    } else if (subTab === 'liquidaciones') {
      v2Api.getSettlements().then(setSettlements).catch(() => {});
    }
  }, [subTab, syncTick]);

  // V6 → V2: abrir detalle de venta directo cuando llega un saleId desde el banner de pago validado
  useEffect(() => {
    if (!initialSaleId) return;
    let alive = true;
    v2Api
      .getSaleDetail(initialSaleId)
      .then((d) => {
        if (alive) setDetail(d);
      })
      .catch(() => {})
      .finally(() => {
        if (alive) onConsumeInitialSale?.();
      });
    return () => {
      alive = false;
    };
  }, [initialSaleId, onConsumeInitialSale]);

  const handleExportCsv = async (shareWhatsapp = false) => {
    try {
      const exp = await v2Api.exportSalesReport(period);
      if (shareWhatsapp) {
        window.open(`https://wa.me/?text=${encodeURIComponent(exp.whatsapp_summary)}`, '_blank', 'noopener');
        return;
      }
      await exportOrShareTextFile({
        filename: exp.filename,
        content: exp.csv,
        mimeType: 'text/csv',
        title: 'Exportar reporte de ventas CSV'
      });
      toast.success(
        Capacitor.isNativePlatform()
          ? `Reporte listo para compartir (${exp.totals.count} ventas).`
          : `Reporte descargado (${exp.totals.count} ventas).`
      );
    } catch {
      toast.error('No pudimos exportar el reporte.');
    }
  };

  const openDetail = async (id: string) => {
    setVoidOpen(false);
    setVoidReason('');
    try {
      const d = await v2Api.getSaleDetail(id);
      setDetail(d);
    } catch {
      toast.error('No pudimos cargar el detalle de esta venta.');
    }
  };

  const handleVoidSale = async () => {
    if (!detail) return;
    const reason = voidReason.trim();
    if (reason.length < 3) {
      toast.error('Escribe el motivo de anulación (mínimo 3 caracteres).');
      return;
    }
    setVoidBusy(true);
    try {
      const res = await v2Api.voidSale(detail.id, reason);
      setDetail((prev: any) => (prev ? { ...prev, status: res.status, concept: res.concept } : prev));
      setSales((prev) => prev.map((s) => (s.id === detail.id ? { ...s, status: res.status, concept: res.concept } : s)));
      loadSummary();
      setVoidOpen(false);
      setVoidReason('');
      hapticSuccess();
      toast.success('Venta anulada y registrada en la bitácora.');
    } catch (err: any) {
      toast.error(err?.message || 'No pudimos anular esta venta.');
    } finally {
      setVoidBusy(false);
    }
  };

  const handleResendBoleta = async (id: string) => {
    try {
      const r = await v2Api.resendBoleta(id);
      toast.success(`Boleta ${r.number} lista para reenviar.`);
      if (r.whatsapp_url) window.open(r.whatsapp_url, '_blank', 'noopener');
    } catch (err: any) {
      toast.error(err?.message || 'No pudimos reenviar la boleta.');
    }
  };

  const handleOpenBoletaPdf = async (boleta: { id: string; number?: string; pdf_url?: string | null }) => {
    try {
      if (boleta.pdf_url) {
        window.open(boleta.pdf_url, '_blank', 'noopener');
        return;
      }
      const html = await v2Api.fetchBoletaHtml(boleta.id);
      setBoletaPreview({ number: boleta.number || 'Boleta electrónica', html });
    } catch (err: any) {
      toast.error(err?.message || 'No pudimos abrir el comprobante.');
    }
  };

  const handleShareBoletaFile = async () => {
    if (!boletaPreview) return;
    try {
      const safeNum = boletaPreview.number.replace(/[^A-Za-z0-9_-]/g, '_');
      await exportOrShareTextFile({
        filename: `boleta_${safeNum}.html`,
        content: boletaPreview.html,
        mimeType: 'text/html',
        title: `Compartir ${boletaPreview.number}`
      });
      toast.success('Comprobante listo.');
    } catch {
      toast.error('No pudimos compartir el comprobante.');
    }
  };

  const buildReceiptFromSale = (sale: any) => {
    const cachedHome = readSwr<{ business_name?: string }>('home_v2', getMerchantId() || 'anon');
    return {
      businessName: cachedHome?.business_name || 'Comercio Kuota',
      amountCents: Number(sale.amount_cents || 0),
      channelLabel: saleChannelLabel(sale.source),
      statusLabel: sale.status === 'PENDING' ? 'Pendiente' : 'Validada',
      concept: sale.matched_product?.name || sale.concept || 'Venta validada',
      payerName: sale.payer_name || null,
      operationRef: sale.operation_ref || null,
      boletaNumber: sale.boleta?.number || null,
      occurredAt: sale.occurred_at || new Date().toISOString(),
      saleId: String(sale.id || 'venta')
    };
  };

  const handleShareReceiptPng = async (sale: any) => {
    try {
      hapticLight();
      const receipt = buildReceiptFromSale(sale);
      const dataUrl = await renderReceiptPngDataUrl(receipt);
      const safeId = receipt.saleId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 14) || 'pago';
      await exportOrShareImageDataUrl({
        filename: `comprobante-kuota-${safeId}.png`,
        dataUrl,
        mimeType: 'image/png',
        title: 'Enviar comprobante por WhatsApp',
        text: `Comprobante ${soles(receipt.amountCents)} · ${receipt.businessName}`
      });
      hapticSuccess();
      toast.success(Capacitor.isNativePlatform() ? 'Comprobante PNG listo para WhatsApp.' : 'Comprobante PNG descargado.');
    } catch {
      toast.error('No pudimos generar la imagen del comprobante.');
    }
  };

  const handlePrintThermalTicket = async (sale: any) => {
    try {
      hapticLight();
      const receipt = buildReceiptFromSale(sale);
      const html = buildThermalTicket58mmHtml(receipt);
      if (Capacitor.isNativePlatform()) {
        await exportOrShareTextFile({
          filename: `ticket-58mm-${receipt.saleId.slice(0, 10)}.html`,
          content: html,
          mimeType: 'text/html',
          title: 'Imprimir ticket térmico 58mm'
        });
        toast.success('Ticket 58mm listo para imprimir o compartir.');
        return;
      }
      const w = window.open('', '_blank', 'width=340,height=600');
      if (w) {
        w.document.open();
        w.document.write(html);
        w.document.close();
        w.focus();
        window.setTimeout(() => w.print(), 250);
      } else {
        await exportOrShareTextFile({
          filename: `ticket-58mm-${receipt.saleId.slice(0, 10)}.html`,
          content: html,
          mimeType: 'text/html',
          title: 'Ticket térmico 58mm'
        });
      }
    } catch {
      toast.error('No pudimos preparar el ticket térmico.');
    }
  };

  const handleExportSettlementsCsv = async () => {
    try {
      const exp = await v2Api.exportSettlementsCsv();
      await exportOrShareTextFile({
        filename: exp.filename,
        content: exp.csv,
        mimeType: 'text/csv',
        title: 'Exportar liquidaciones CSV'
      });
      toast.success(
        Capacitor.isNativePlatform()
          ? `Liquidaciones listas para compartir (${exp.count} abonos).`
          : `Liquidaciones descargadas (${exp.count} abonos).`
      );
    } catch (err: any) {
      toast.error(err?.message || 'No pudimos exportar tus liquidaciones.');
    }
  };

  if (!summary && subTab === 'movimientos') {
    return summaryError ? <LoadState error={summaryError} onRetry={loadSummary} /> : <SalesSkeleton />;
  }

  return (
    <PullToRefresh onRefresh={loadSummary} className="flex-1 px-5 py-4 space-y-4 pb-8">
      <div className="flex items-center justify-between pt-0.5">
        <h1 className="font-display text-[26px] font-bold text-[#0B2545] tracking-[-0.015em]">Ventas</h1>
        <div className="flex gap-1 bg-[#D6E3FC]/75 p-1 rounded-full text-xs font-semibold">
          {(['today', 'week', 'month'] as const).map((p) => (
            <button
              key={p}
              type="button"
              onClick={() => setPeriod(p)}
              className={`relative px-3 py-1 rounded-full cursor-pointer transition-colors ${period === p ? 'text-[#FFFEFF]' : 'text-[#0B2545]'}`}
            >
              {period === p && (
                <m.span
                  layoutId="sales-period-pill"
                  transition={reduced ? { duration: 0 } : { type: 'spring', stiffness: 520, damping: 34 }}
                  className="absolute inset-0 rounded-full bg-[#1A3BB0]"
                />
              )}
              <span className="relative z-10">{p === 'today' ? 'Hoy' : p === 'week' ? 'Semana' : 'Mes'}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Sub-pestañas limpias DESIGN.md §6.5 */}
      <div className="grid grid-cols-3 gap-1.5 sm:gap-2 text-[clamp(11px,3.2vw,13px)] font-semibold">
        {[
          { id: 'movimientos', label: 'Movimientos' },
          { id: 'boletas', label: 'Boletas' },
          { id: 'liquidaciones', label: 'Abonos' }
        ].map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setSubTab(t.id as 'movimientos' | 'boletas' | 'liquidaciones')}
            className={`h-9 px-1.5 sm:px-3 rounded-full whitespace-nowrap transition cursor-pointer text-center ${
              subTab === t.id
                ? 'bg-[#1A3BB0] text-[#FFFEFF]'
                : 'bg-[#FFFEFF] text-[#0B2545] border border-[#AFC5F6]/60'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* ── V1 · Movimientos y caja móvil ──────────────────────────────────────────────── */}
      {subTab === 'movimientos' && summary && (
        <>
          {/* Tarjeta Hero única DESIGN.md §6.3 (Persian Blue #1A3BB0) */}
          <div className="p-5 rounded-[28px] lg-hero-sapphire text-[#FFFEFF] space-y-4">
            <div className="relative z-10 flex items-center justify-between">
              <span className="font-display text-sm font-semibold text-[#AFC5F6]">Total validado</span>
              <span className="font-display text-xs font-semibold text-[#AFC5F6] tabular-nums">
                {summary.verified?.count || 0} ventas
              </span>
            </div>

            <div className="relative z-10 kuota-hero-amount tabular-nums">
              <AnimatedAmount cents={summary.total_revenue_cents || 0} />
            </div>

            {summary.by_channel && (
              <div className="relative z-10 grid grid-cols-2 min-[375px]:grid-cols-4 gap-1.5 text-left">
                {[
                  { k: 'Yape', v: summary.by_channel.yape_cents || 0 },
                  { k: 'Plin', v: summary.by_channel.plin_cents || 0 },
                  { k: 'KuotaPay', v: summary.by_channel.kuota_payments_cents || 0 },
                  { k: 'Agente', v: summary.by_channel.agent_cents || 0 }
                ].map((c) => (
                  <div key={c.k} className="px-2.5 py-2 rounded-[14px] bg-[#FFFEFF]/12 min-w-0">
                    <p className="text-[11px] text-[#AFC5F6] truncate">{c.k}</p>
                    <p className="font-display text-xs font-semibold text-[#FFFEFF] tabular-nums truncate mt-0.5">
                      {soles(c.v)}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Acciones rápidas 1-toque (sin arcoíris) */}
          <div className="grid grid-cols-2 gap-3">
            <button
              type="button"
              onClick={() => setCounterOpen(true)}
              className="h-12 px-4 rounded-full lg-btn-primary text-[#FFFEFF] text-sm font-semibold flex items-center justify-center gap-2 cursor-pointer"
            >
              <ShieldCheck size={17} /> Mostrador
            </button>
            <button
              type="button"
              onClick={() => setQuickPosOpen(true)}
              className="h-12 px-4 rounded-full bg-[#AFC5F6]/70 text-[#0B2545] text-sm font-semibold flex items-center justify-center gap-2 cursor-pointer"
            >
              <ShoppingCart size={17} /> Venta rápida
            </button>
          </div>

          <div className="grid grid-cols-4 gap-2">
            {[
              { label: 'Cierre', Icon: BarChart3, onClick: () => setDailyCloseOpen(true) },
              { label: 'Fiado', Icon: BookOpenCheck, onClick: () => setFiadoOpen(true) },
              { label: 'Gastos', Icon: Receipt, onClick: () => setExpensesOpen(true) },
              { label: 'Más', Icon: MoreHorizontal, onClick: () => setMoreToolsOpen(true) }
            ].map(({ label, Icon, onClick }) => (
              <button
                key={label}
                type="button"
                onClick={onClick}
                className="py-3 px-1.5 rounded-[20px] kuota-card text-[#0B2545] flex flex-col items-center justify-center gap-1.5 text-xs font-semibold cursor-pointer active:scale-95 transition"
              >
                <span className="w-8 h-8 rounded-full bg-[#E6EDFD] text-[#1A3BB0] flex items-center justify-center">
                  <Icon size={16} strokeWidth={1.9} />
                </span>
                <span>{label}</span>
              </button>
            ))}
          </div>

          {(summary.pending?.count || 0) > 0 && (
            <div className="px-4 py-3 rounded-[24px] kuota-card-soft flex items-center justify-between text-xs">
              <span className="font-display font-semibold text-[#0B2545]">
                Pendientes ({summary.pending?.count || 0})
              </span>
              <span className="font-body font-medium text-[#0B2545] tabular-nums">
                {soles(summary.pending?.total_cents || 0)}
              </span>
            </div>
          )}

          {/* v3.7 · Tendencia 7 días y Clientes frecuentes automáticos */}
          <SalesInsightsCard />

          {/* Buscador y chips de filtro por canal, estado y físico/online */}
          <div className="space-y-2">
            <div className="relative">
              <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 z-10 pointer-events-none text-[#4a5f7e]" />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Buscar por concepto, cliente u operación"
                className="w-full pl-8 pr-8 py-2.5 bg-white rounded-xl border border-[#e1e8f8] text-xs font-semibold text-[#0b2545] outline-none focus:border-[#1a3bb0]"
              />
              {search && (
                <button type="button" aria-label="Limpiar búsqueda" onClick={() => setSearch('')} className="absolute right-2 top-1/2 -translate-y-1/2 text-[#4a5f7e] cursor-pointer">
                  <X size={14} />
                </button>
              )}
            </div>

            <div className="flex gap-1.5 overflow-x-auto pb-1 text-[11px]">
              {[
                { id: 'ALL', label: 'Todos los canales' },
                { id: 'YAPE', label: 'Yape' },
                { id: 'PLIN', label: 'Plin' },
                { id: 'PAYMENT_LINK', label: 'Kuota Payments' },
                { id: 'AGENT', label: 'Agente' }
              ].map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => setChannelFilter(c.id)}
                  className={`px-3 py-1.5 rounded-xl font-bold whitespace-nowrap cursor-pointer ${
                    channelFilter === c.id ? 'bg-[#1a3bb0] text-white' : 'bg-white border border-[#e1e8f8] text-[#4a5f7e]'
                  }`}
                >
                  {c.label}
                </button>
              ))}
            </div>

            <div className="flex gap-1.5 overflow-x-auto pb-1 text-[10px]">
              {[
                { id: 'ALL', label: 'Todos los estados' },
                { id: 'VALIDATED', label: 'Validada' },
                { id: 'PENDING', label: 'Pendiente' },
                { id: 'VOIDED', label: 'Anulada' }
              ].map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setStatusFilter(s.id)}
                  className={`px-2.5 py-1 rounded-lg font-bold whitespace-nowrap cursor-pointer ${
                    statusFilter === s.id ? 'bg-[#0b2545] text-white' : 'bg-white border border-[#e1e8f8] text-[#4a5f7e]'
                  }`}
                >
                  {s.label}
                </button>
              ))}
              {[
                { id: 'ALL', label: 'Físico + Online' },
                { id: 'PHYSICAL', label: 'Físico' },
                { id: 'ONLINE', label: 'Online' }
              ].map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setTypeFilter(t.id)}
                  className={`px-2.5 py-1 rounded-lg font-bold whitespace-nowrap cursor-pointer ${
                    typeFilter === t.id ? 'bg-indigo-700 text-white' : 'bg-white border border-[#e1e8f8] text-[#4a5f7e]'
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-2">
            {sales.length === 0 ? (
              <div className="p-6 bg-white rounded-2xl border border-dashed border-[#c5cfe8] text-center text-xs text-[#4a5f7e]">
                No hay pagos que coincidan con este filtro. Recuerda que en Kuota todas las ventas se validan desde pagos reales.
              </div>
            ) : (
              sales.map((sale) => {
                const pending = sale.status === 'PENDING';
                const voided = sale.status === 'VOIDED' || sale.status === 'CANCELLED';
                return (
                  <button
                    key={sale.id}
                    type="button"
                    onClick={() => void openDetail(sale.id)}
                    className={`w-full p-3 bg-white rounded-2xl border border-[#e1e8f8] hover:border-[#b6ccfd] flex items-center justify-between gap-2 text-left cursor-pointer transition ${voided ? 'opacity-75' : ''}`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${voided ? 'bg-rose-50 text-rose-700' : 'bg-[#eff3ff] text-[#1a3bb0]'}`}>
                        {voided ? <Ban size={16} /> : <ShoppingBag size={16} />}
                      </div>
                      <div className="min-w-0">
                        <p className="text-xs font-bold text-[#0b2545] truncate">{sale.concept || 'Venta'}</p>
                        <p className="text-[10px] text-[#4a5f7e] truncate">
                          {saleChannelLabel(sale.source)} · {sale.channel_type === 'ONLINE' ? 'Online' : 'Físico'}
                          {sale.boleta_number ? ` · ${sale.boleta_number}` : ''}
                        </p>
                      </div>
                    </div>
                    <div className="text-right shrink-0">
                      <p className={`text-xs font-black text-[#0b2545] tabular-nums ${voided ? 'line-through opacity-60' : ''}`}>{soles(sale.amount_cents)}</p>
                      <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded-full ${voided ? 'bg-rose-100 text-rose-800' : pending ? 'bg-amber-100 text-amber-800' : 'bg-emerald-50 text-emerald-700'}`}>
                        {voided ? 'Anulada' : pending ? 'Pendiente' : 'Validada'}
                      </span>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </>
      )}

      {/* ── V7 · Boletas electrónicas automáticas (Kuota Payments) ──────────────────────── */}
      {subTab === 'boletas' && (
        <div className="space-y-3">
          {boletas?.ruc_required ? (
            <div className="p-5 rounded-3xl bg-white border border-amber-200 text-center space-y-3">
              <div className="w-12 h-12 mx-auto rounded-2xl bg-amber-100 text-amber-700 flex items-center justify-center">
                <Lock size={22} />
              </div>
              <span className="inline-block px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-900 text-[10px] font-black">Requiere RUC</span>
              <h2 className="text-base font-black text-[#0b2545]">Boletas automáticas con Kuota Payments</h2>
              <p className="text-xs text-[#4a5f7e]">
                Al formalizar tu comercio, Kuota Payments genera y envía la boleta electrónica sola al confirmarse cada pago.
              </p>
              {onOpenFormalize && (
                <button type="button" onClick={onOpenFormalize} className="w-full py-3 rounded-2xl bg-[#1a3bb0] text-white font-black text-xs cursor-pointer">
                  Formalizar mi negocio
                </button>
              )}
            </div>
          ) : (
            <>
              <div className="p-3 rounded-2xl bg-[#eff3ff] text-xs text-[#0b2545] flex items-center gap-2">
                <FileText size={16} className="text-[#1a3bb0] shrink-0" />
                <span>Generadas automáticamente por Kuota Payments (Serie <strong>{boletas?.series || 'B001'}</strong>).</span>
              </div>
              {(!boletas || boletas.items.length === 0) ? (
                <div className="p-6 bg-white rounded-2xl border border-dashed border-[#c5cfe8] text-center text-xs text-[#4a5f7e]">
                  Aún no hay boletas emitidas. Cada cobro confirmado en Kuota Payments genera su boleta aquí.
                </div>
              ) : (
                boletas.items.map((b) => (
                  <div key={b.id} className="p-3.5 bg-white rounded-2xl border border-[#e1e8f8] flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-xs font-black text-[#0b2545]">{b.number}</p>
                      <p className="text-[11px] text-[#4a5f7e] truncate">{b.customer_name || 'Cliente'} · {b.concept}</p>
                      <p className="text-[10px] text-emerald-700 font-bold">{boletaStatusLabel(b.provider_status)}</p>
                    </div>
                    <div className="text-right shrink-0 space-y-1">
                      <p className="text-xs font-black text-[#0b2545]">{soles(b.amount_cents)}</p>
                      <div className="flex items-center justify-end gap-1">
                        <button
                          type="button"
                          onClick={() => void handleOpenBoletaPdf(b)}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-slate-100 text-[#0b2545] text-[10px] font-bold cursor-pointer"
                        >
                          <Download size={11} /> PDF
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleResendBoleta(b.id)}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-[#eff3ff] text-[#1a3bb0] text-[10px] font-bold cursor-pointer"
                        >
                          <Send size={11} /> Reenviar
                        </button>
                      </div>
                    </div>
                  </div>
                ))
              )}
            </>
          )}
        </div>
      )}

      {/* ── L1 · Liquidaciones 48 h ──────────────────────────────────────────────────────── */}
      {subTab === 'liquidaciones' && (
        <div className="space-y-3">
          {settlements?.ruc_required ? (
            <div className="p-5 rounded-3xl bg-white border border-amber-200 text-center space-y-3">
              <div className="w-12 h-12 mx-auto rounded-2xl bg-amber-100 text-amber-700 flex items-center justify-center"><Lock size={22} /></div>
              <h2 className="text-base font-black text-[#0b2545]">Liquidaciones en 48 h hábiles</h2>
              <p className="text-xs text-[#4a5f7e]">Disponibles para comercios formales que cobran con Kuota POS.</p>
              {onOpenFormalize && (
                <button type="button" onClick={onOpenFormalize} className="w-full py-3 rounded-2xl bg-[#1a3bb0] text-white font-black text-xs cursor-pointer">
                  Formalizar mi negocio
                </button>
              )}
            </div>
          ) : (
            <>
              <div className="p-4 rounded-2xl bg-white border border-[#e1e8f8] space-y-2.5">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-[10px] font-bold uppercase text-[#4a5f7e]">Por abonar en 48 h hábiles</p>
                    <p className="text-xl font-black text-[#00248b]">{soles(settlements?.pending_48h_cents || 0)}</p>
                    <p className="text-[10px] text-[#4a5f7e] mt-0.5">{settlements?.destination_account || 'Cuenta bancaria registrada'}</p>
                  </div>
                  <Landmark size={24} className="text-[#1a3bb0]" />
                </div>
                {(settlements?.items ?? []).length > 0 && (
                  <button
                    type="button"
                    onClick={() => void handleExportSettlementsCsv()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#eff3ff] text-[#00248b] text-[11px] font-bold cursor-pointer"
                  >
                    <Download size={12} /> Descargar liquidaciones CSV
                  </button>
                )}
              </div>
              {(settlements?.items ?? []).length === 0 ? (
                <div className="p-5 bg-white rounded-2xl border border-dashed border-[#c5cfe8] text-center text-xs text-[#4a5f7e]">
                  Aún no tienes liquidaciones de Kuota POS.
                </div>
              ) : (
                settlements.items.map((it: any) => {
                  const statusTone =
                    it.status === 'ABONADO'
                      ? 'bg-emerald-50 text-emerald-700'
                      : it.status === 'RECHAZADO' || it.status === 'DEVUELTO'
                        ? 'bg-red-50 text-red-700'
                        : 'bg-amber-50 text-amber-800';
                  return (
                    <div key={it.sale_id} className="p-3.5 bg-white rounded-2xl border border-[#e1e8f8] space-y-1.5 text-xs">
                      <div className="flex justify-between font-black text-[#0b2545] gap-2">
                        <span className="truncate">{it.concept}</span>
                        <span className="text-emerald-700 shrink-0 tabular-nums">{soles(it.net_cents)}</span>
                      </div>
                      <div className="flex justify-between items-center text-[10px] text-[#4a5f7e] gap-2">
                        <span>Bruto {soles(it.gross_cents)} · Comisión {soles(it.fee_cents)}</span>
                        <span className={`px-2 py-0.5 rounded-full font-bold shrink-0 ${statusTone}`}>{it.status}</span>
                      </div>
                      <div className="flex justify-between items-center text-[10px] text-[#4a5f7e] pt-0.5 border-t border-[#f0f4ff] gap-2">
                        <span>
                          {it.occurred_at
                            ? new Date(it.occurred_at).toLocaleDateString('es-PE', { day: '2-digit', month: 'short', year: 'numeric' })
                            : '—'}
                        </span>
                        <span className="truncate text-right font-semibold">{it.destination_account || settlements?.destination_account || '—'}</span>
                      </div>
                      {it.rejection_reason && (
                        <p className="text-[10px] text-red-700 bg-red-50/70 rounded-lg px-2 py-1 mt-1">
                          Motivo: {it.rejection_reason}
                        </p>
                      )}
                    </div>
                  );
                })
              )}
            </>
          )}
        </div>
      )}

      {/* ── V2 · Modal Detalle de venta ─────────────────────────────────────────────────── */}
      <AnimatePresence>
        {detail && (
          <m.div
            initial={reduced ? false : { opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={reduced ? undefined : { opacity: 0 }}
            transition={{ duration: 0.16 }}
            className="fixed inset-0 z-50 bg-black/45 flex items-end justify-center"
            onClick={() => setDetail(null)}
          >
            <m.div
              ref={detailRef}
              role="dialog"
              aria-modal="true"
              aria-label="Detalle de venta"
              initial={reduced ? false : { y: '100%' }}
              animate={{ y: 0 }}
              exit={reduced ? undefined : { y: '100%' }}
              transition={{ type: 'spring', stiffness: 400, damping: 34 }}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-md bg-white rounded-t-3xl p-5 pb-7 space-y-4"
            >
              <div className="flex items-center justify-between">
                <h3 className="text-base font-black text-[#0b2545]">Detalle de venta</h3>
                <button type="button" aria-label="Cerrar detalle" onClick={() => setDetail(null)} className="w-8 h-8 rounded-full bg-[#eff3ff] flex items-center justify-center text-[#4a5f7e] cursor-pointer">
                  <X size={16} />
                </button>
              </div>
              <div className="text-center py-2">
                <p className={`text-3xl font-black text-[#00248b] tabular-nums ${detail.status === 'VOIDED' || detail.status === 'CANCELLED' ? 'line-through opacity-60' : ''}`}>
                  {soles(detail.amount_cents)}
                </p>
                {detail.status === 'VOIDED' || detail.status === 'CANCELLED' ? (
                  <span className="inline-flex items-center gap-1 mt-1 px-2.5 py-0.5 rounded-full bg-rose-100 text-rose-800 text-[11px] font-bold">
                    <Ban size={12} /> Anulada
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 mt-1 px-2.5 py-0.5 rounded-full bg-emerald-50 text-emerald-700 text-[11px] font-bold">
                    <CheckCircle2 size={12} /> {detail.status === 'PENDING' ? 'Pendiente' : 'Validada'}
                  </span>
                )}
              </div>
              <div className="p-3.5 rounded-2xl bg-[#f7f9ff] border border-[#e1e8f8] space-y-1.5 text-xs">
                <div className="flex justify-between gap-2"><span className="text-[#4a5f7e]">Canal</span><strong className="text-[#0b2545]">{saleChannelLabel(detail.source)}</strong></div>
                <div className="flex justify-between gap-2"><span className="text-[#4a5f7e]">Concepto</span><strong className="text-[#0b2545] text-right">{detail.concept || '—'}</strong></div>
                {detail.matched_product && (
                  <div className="flex justify-between gap-2">
                    <span className="text-[#4a5f7e]">Producto (Mi catálogo)</span>
                    <strong className="text-[#1a3bb0] text-right">{detail.matched_product.name}</strong>
                  </div>
                )}
                {detail.payer_name && <div className="flex justify-between gap-2"><span className="text-[#4a5f7e]">Cliente</span><strong className="text-[#0b2545] text-right">{detail.payer_name}</strong></div>}
                {detail.operation_ref && <div className="flex justify-between gap-2"><span className="text-[#4a5f7e]">Operación</span><strong className="font-mono text-[#0b2545]">{detail.operation_ref}</strong></div>}
                <div className="flex justify-between gap-2"><span className="text-[#4a5f7e]">Fecha y hora</span><strong className="text-[#0b2545]">{new Date(detail.occurred_at).toLocaleString('es-PE')}</strong></div>
              </div>

              {/* v3.8 · Comprobante visual PNG (WhatsApp) + Ticket térmico 58mm */}
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => void handleShareReceiptPng(detail)}
                  className="py-2.5 px-3 rounded-2xl bg-gradient-to-r from-[#00248b] to-[#1a3bb0] text-white text-xs font-black flex items-center justify-center gap-1.5 shadow-sm cursor-pointer"
                >
                  <ImageIcon size={14} /> Comprobante PNG
                </button>
                <button
                  type="button"
                  onClick={() => void handlePrintThermalTicket(detail)}
                  className="py-2.5 px-3 rounded-2xl bg-[#eff3ff] border border-[#d3dcf2] text-[#00248b] text-xs font-black flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <Printer size={14} /> Ticket 58 mm
                </button>
              </div>

              {detail.boleta && (
                <div className="p-3.5 rounded-2xl bg-emerald-50 border border-emerald-200 flex items-center justify-between gap-2">
                  <div>
                    <p className="text-[10px] font-black uppercase text-emerald-800">Boleta automática Kuota Payments</p>
                    <p className="text-sm font-black text-[#0b2545]">{detail.boleta.number}</p>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void handleOpenBoletaPdf(detail.boleta)}
                      className="px-2.5 py-2 rounded-xl bg-white border border-emerald-200 text-emerald-800 text-xs font-bold flex items-center gap-1 cursor-pointer"
                    >
                      <Download size={13} /> PDF
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleResendBoleta(detail.boleta.id)}
                      className="px-3 py-2 rounded-xl bg-emerald-700 text-white text-xs font-bold flex items-center gap-1 cursor-pointer"
                    >
                      <Send size={13} /> Reenviar
                    </button>
                  </div>
                </div>
              )}

              {detail.status !== 'VOIDED' &&
                detail.status !== 'CANCELLED' &&
                detail.source !== 'PAYMENT_LINK' &&
                detail.source !== 'AGENT_POS' && (
                  <div className="pt-1 border-t border-[#e1e8f8]">
                    {!voidOpen ? (
                      <button
                        type="button"
                        onClick={() => setVoidOpen(true)}
                        className="w-full py-2 text-[11px] font-bold text-rose-700 hover:text-rose-800 inline-flex items-center justify-center gap-1.5 cursor-pointer"
                      >
                        <Ban size={13} /> Anular venta equivocada
                      </button>
                    ) : (
                      <div className="p-3 rounded-2xl bg-rose-50 border border-rose-200 space-y-2">
                        <p className="text-[11px] font-black text-rose-900">Anulación auditada (se descuenta de totales y cierre)</p>
                        <input
                          type="text"
                          value={voidReason}
                          onChange={(e) => setVoidReason(e.target.value)}
                          placeholder="Ej. Monto digitado por error"
                          className="w-full px-3 py-2 rounded-xl border border-rose-200 bg-white text-xs font-semibold outline-none"
                        />
                        <div className="flex gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              setVoidOpen(false);
                              setVoidReason('');
                            }}
                            className="flex-1 py-2 rounded-xl bg-white border border-rose-200 text-[11px] font-bold text-[#4a5f7e] cursor-pointer"
                          >
                            Cancelar
                          </button>
                          <button
                            type="button"
                            disabled={voidBusy}
                            onClick={() => void handleVoidSale()}
                            className="flex-1 py-2 rounded-xl bg-rose-600 text-white text-[11px] font-black cursor-pointer disabled:opacity-60"
                          >
                            {voidBusy ? 'Anulando…' : 'Confirmar anulación'}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
            </m.div>
          </m.div>
        )}
      </AnimatePresence>

      {/* ── V7 · Modal Vista previa de Boleta Electrónica (in-app seguro para Android WebView) ── */}
      <AnimatePresence>
        {boletaPreview && (
          <m.div
            initial={reduced ? false : { opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={reduced ? undefined : { opacity: 0 }}
            transition={{ duration: 0.16 }}
            className="fixed inset-0 z-[55] bg-black/55 flex items-end justify-center"
            onClick={() => setBoletaPreview(null)}
          >
            <m.div
              ref={boletaPreviewRef}
              role="dialog"
              aria-modal="true"
              aria-label={`Comprobante ${boletaPreview.number}`}
              initial={reduced ? false : { y: '100%' }}
              animate={{ y: 0 }}
              exit={reduced ? undefined : { y: '100%' }}
              transition={{ type: 'spring', stiffness: 400, damping: 34 }}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-md bg-white rounded-t-3xl p-4 pb-6 space-y-3"
            >
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-[10px] font-black uppercase text-[#1a3bb0]">Comprobante electrónico</p>
                  <h3 className="text-base font-black text-[#0b2545]">{boletaPreview.number}</h3>
                </div>
                <button
                  type="button"
                  aria-label="Cerrar comprobante"
                  onClick={() => setBoletaPreview(null)}
                  className="w-8 h-8 rounded-full bg-[#eff3ff] flex items-center justify-center text-[#4a5f7e] cursor-pointer"
                >
                  <X size={16} />
                </button>
              </div>
              <iframe
                title={`Vista previa ${boletaPreview.number}`}
                srcDoc={boletaPreview.html}
                sandbox=""
                className="w-full h-[58vh] rounded-2xl border border-[#e1e8f8] bg-white"
              />
              <button
                type="button"
                onClick={() => void handleShareBoletaFile()}
                className="w-full h-11 rounded-full bg-gradient-to-r from-[#00248b] to-[#1a3bb0] text-white text-xs font-black flex items-center justify-center gap-2 cursor-pointer"
              >
                <Share2 size={15} /> {Capacitor.isNativePlatform() ? 'Compartir / Guardar comprobante' : 'Descargar comprobante'}
              </button>
            </m.div>
          </m.div>
        )}
      </AnimatePresence>

      {/* v4.1 · Hoja Más herramientas de ventas */}
      <AnimatePresence>
        {moreToolsOpen && (
          <m.div
            initial={reduced ? false : { opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={reduced ? undefined : { opacity: 0 }}
            transition={{ duration: 0.16 }}
            className="fixed inset-0 z-50 bg-black/45 flex items-end justify-center"
            onClick={() => setMoreToolsOpen(false)}
          >
            <m.div
              ref={moreToolsRef}
              role="dialog"
              aria-modal="true"
              aria-label="Más herramientas de ventas"
              initial={reduced ? false : { y: '100%' }}
              animate={{ y: 0 }}
              exit={reduced ? undefined : { y: '100%' }}
              transition={{ type: 'spring', stiffness: 400, damping: 34 }}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-md bg-white rounded-t-3xl p-5 pb-7 space-y-2.5"
            >
              <div className="flex items-center justify-between pb-1">
                <div>
                  <h3 className="text-base font-black text-[#0b2545]">Herramientas de ventas</h3>
                  <p className="text-[11px] text-[#4a5f7e]">CRM, contabilidad mensual y reportes.</p>
                </div>
                <button
                  type="button"
                  aria-label="Cerrar herramientas"
                  onClick={() => setMoreToolsOpen(false)}
                  className="w-8 h-8 rounded-full bg-[#eff3ff] flex items-center justify-center text-[#4a5f7e] cursor-pointer"
                >
                  <X size={16} />
                </button>
              </div>

              <button
                type="button"
                onClick={() => {
                  setMoreToolsOpen(false);
                  setCrmOpen(true);
                }}
                className="w-full p-3 rounded-2xl bg-sky-50 border border-sky-100 flex items-center justify-between text-left cursor-pointer"
              >
                <span className="flex items-center gap-2.5">
                  <span className="w-8 h-8 rounded-xl bg-sky-100 text-sky-900 flex items-center justify-center"><Users size={16} /></span>
                  <span>
                    <span className="block text-xs font-black text-[#0b2545]">Clientes CRM</span>
                    <span className="block text-[10px] text-[#4a5f7e]">Historial de compras, pedidos y saldo fiado</span>
                  </span>
                </span>
                <ChevronRight size={15} className="text-[#4a5f7e]" />
              </button>

              <button
                type="button"
                onClick={() => {
                  setMoreToolsOpen(false);
                  setAccountingOpen(true);
                }}
                className="w-full p-3 rounded-2xl bg-violet-50 border border-violet-100 flex items-center justify-between text-left cursor-pointer"
              >
                <span className="flex items-center gap-2.5">
                  <span className="w-8 h-8 rounded-xl bg-violet-100 text-violet-900 flex items-center justify-center"><FileSpreadsheet size={16} /></span>
                  <span>
                    <span className="block text-xs font-black text-[#0b2545]">Reporte contable mensual</span>
                    <span className="block text-[10px] text-[#4a5f7e]">Ventas, gastos, IGV 18% y utilidad neta</span>
                  </span>
                </span>
                <ChevronRight size={15} className="text-[#4a5f7e]" />
              </button>

              <button
                type="button"
                onClick={() => {
                  setMoreToolsOpen(false);
                  void handleExportCsv(false);
                }}
                className="w-full p-3 rounded-2xl bg-[#eff3ff] flex items-center justify-between text-left cursor-pointer"
              >
                <span className="flex items-center gap-2.5">
                  <span className="w-8 h-8 rounded-xl bg-[#d8e2ff] text-[#00248b] flex items-center justify-center"><Download size={16} /></span>
                  <span>
                    <span className="block text-xs font-black text-[#0b2545]">Exportar reporte CSV</span>
                    <span className="block text-[10px] text-[#4a5f7e]">Descarga o comparte tu Excel del periodo</span>
                  </span>
                </span>
                <ChevronRight size={15} className="text-[#4a5f7e]" />
              </button>

              <button
                type="button"
                onClick={() => {
                  setMoreToolsOpen(false);
                  void handleExportCsv(true);
                }}
                className="w-full p-3 rounded-2xl bg-emerald-50 border border-emerald-100 flex items-center justify-between text-left cursor-pointer"
              >
                <span className="flex items-center gap-2.5">
                  <span className="w-8 h-8 rounded-xl bg-emerald-100 text-emerald-800 flex items-center justify-center"><MessageCircle size={16} /></span>
                  <span>
                    <span className="block text-xs font-black text-[#0b2545]">Compartir por WhatsApp</span>
                    <span className="block text-[10px] text-[#4a5f7e]">Envía el resumen de ventas a tu socio o contador</span>
                  </span>
                </span>
                <ChevronRight size={15} className="text-[#4a5f7e]" />
              </button>

              {onOpenPosList && (
                <button
                  type="button"
                  onClick={() => {
                    setMoreToolsOpen(false);
                    onOpenPosList();
                  }}
                  className="w-full p-3 rounded-2xl bg-slate-100 flex items-center justify-between text-left cursor-pointer"
                >
                  <span className="flex items-center gap-2.5">
                    <span className="w-8 h-8 rounded-xl bg-white text-[#0b2545] flex items-center justify-center"><CreditCard size={16} /></span>
                    <span>
                      <span className="block text-xs font-black text-[#0b2545]">Mis cobros Kuota POS</span>
                      <span className="block text-[10px] text-[#4a5f7e]">Links de pago, QR y estados de tarjeta</span>
                    </span>
                  </span>
                  <ChevronRight size={15} className="text-[#4a5f7e]" />
                </button>
              )}

              <a
                href={KUOTA_STUDIO_URL}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => setMoreToolsOpen(false)}
                className="w-full p-3 rounded-2xl bg-[#f7f9ff] border border-[#d4e0ff] flex items-center justify-between text-left"
              >
                <span className="flex items-center gap-2.5">
                  <span className="w-8 h-8 rounded-xl bg-[#00248b] text-white flex items-center justify-center"><Monitor size={16} /></span>
                  <span>
                    <span className="block text-xs font-black text-[#00248b]">Kuota Studio (Web PC)</span>
                    <span className="block text-[10px] text-[#4a5f7e]">Catálogo, pedidos online, conciliación y MCP</span>
                  </span>
                </span>
                <ExternalLink size={15} className="text-[#00248b]" />
              </a>
            </m.div>
          </m.div>
        )}
      </AnimatePresence>

      <DailyCloseSheet
        open={dailyCloseOpen}
        onClose={() => setDailyCloseOpen(false)}
        onOpenExpenses={() => setExpensesOpen(true)}
      />
      <CounterModeSheet open={counterOpen} onClose={() => setCounterOpen(false)} />
      <FiadoSheet open={fiadoOpen} onClose={() => setFiadoOpen(false)} onDataChanged={loadSummary} />
      <ExpensesSheet
        open={expensesOpen}
        onClose={() => setExpensesOpen(false)}
        onOpen={() => setExpensesOpen(true)}
      />
      <CustomerCrmSheet open={crmOpen} onClose={() => setCrmOpen(false)} />
      <AccountingMonthlySheet open={accountingOpen} onClose={() => setAccountingOpen(false)} />
      <BarcodeQuickPosSheet
        open={quickPosOpen}
        onClose={() => setQuickPosOpen(false)}
        onSaleCompleted={() => {
          loadSummary();
        }}
      />
    </PullToRefresh>
  );
};
