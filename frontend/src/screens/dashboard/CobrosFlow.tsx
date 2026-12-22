// Kuota POS completo · K1 Mis cobros POS → K2 Elegir cliente → K3–K5 Cobro y QR → K6 Detalle, ficha cliente, recordatorios, reembolso y disputa.
// Incluye Cobranza masiva CSV (Plan Pro · APK-025).
import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Bell,
  Clock,
  Copy,
  CreditCard,
  FileSpreadsheet,
  Link2,
  MessageCircle,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Upload,
  User,
  XCircle
} from 'lucide-react';
import {
  isCancelled,
  paymentsApi,
  type PaymentLink,
  type PosLinkDetailResponse,
  type PosOverviewResponse
} from '../../api/payments';
import { useToast } from '../../components/toast-context';
import { QrCode } from '../../components/QrCode';
import { CobrosHubScreen, type ChargeContact } from './CobrosHubScreen';
import { PaymentLinkScreen } from './PaymentLinkScreen';

interface CobrosFlowProps {
  onBack: () => void;
  onNavigateTab: (tab: string) => void;
  /** 'K2' desde botón central Cobrar (directo a elegir cliente → monto); 'K1' desde Configurar POS o historial. */
  initialView?: 'K1' | 'K2';
}

type PosView = 'K1' | 'K2' | 'K3' | 'K6' | 'BULK';

const soles = (cents: number) =>
  `S/ ${(cents / 100).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const statusBadge = (status: string) => {
  switch (status) {
    case 'PAID':
      return { label: 'Pagado', cls: 'bg-[#1A3BB0] text-[#FFFEFF]' };
    case 'ACTIVE':
      return { label: 'Esperando pago', cls: 'bg-[#AFC5F6]/60 text-[#0B2545]' };
    case 'EXPIRED':
      return { label: 'Vencido', cls: 'bg-[#E6EDFD] text-[#4A5F7E]' };
    case 'CANCELLED':
      return { label: 'Cancelado', cls: 'bg-[#E6EDFD] text-[#4A5F7E]' };
    case 'ON_HOLD':
      return { label: 'En revisión', cls: 'bg-[#0B2545] text-[#FFFEFF]' };
    default:
      return { label: status, cls: 'bg-[#E6EDFD] text-[#0B2545]' };
  }
};

export const CobrosFlow: React.FC<CobrosFlowProps> = ({ onBack, onNavigateTab, initialView = 'K2' }) => {
  const toast = useToast();
  const [view, setView] = useState<PosView>(initialView);
  const [contact, setContact] = useState<ChargeContact | null>(null);
  const [prefillAmount, setPrefillAmount] = useState<number | null>(null);
  const [prefillConcept, setPrefillConcept] = useState<string | null>(null);

  // K1 state
  const [overview, setOverview] = useState<PosOverviewResponse | null>(null);
  const [loadingK1, setLoadingK1] = useState(initialView === 'K1');
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const csvFileRef = useRef<HTMLInputElement>(null);

  // K6 state
  const [detail, setDetail] = useState<PosLinkDetailResponse | null>(null);
  const [loadingK6, setLoadingK6] = useState(false);
  const [refundAmountStr, setRefundAmountStr] = useState('');
  const [refundReason, setRefundReason] = useState('');
  const [disputeNote, setDisputeNote] = useState('');
  const [busyAction, setBusyAction] = useState(false);

  // Plan Pro Bulk CSV state
  const [csvInput, setCsvInput] = useState('');
  const [bulkResult, setBulkResult] = useState<{ created: number; errors: number } | null>(null);

  useEffect(() => {
    if (view !== 'K1') return;
    let alive = true;
    const t = window.setTimeout(() => setLoadingK1(true), 0);
    paymentsApi
      .getOverview()
      .then((ov) => {
        if (alive) setOverview(ov);
      })
      .catch((e: any) => {
        if (alive && !isCancelled(e)) toast.error(e?.message || 'No pudimos cargar tus cobros POS.');
      })
      .finally(() => {
        clearTimeout(t);
        if (alive) setLoadingK1(false);
      });
    return () => {
      clearTimeout(t);
      alive = false;
    };
  }, [view, toast]);

  const openDetailK6 = async (linkId: string) => {
    setView('K6');
    setLoadingK6(true);
    setDetail(null);
    try {
      const d = await paymentsApi.getDetail(linkId);
      setDetail(d);
      setRefundAmountStr(d.refundable_cents > 0 ? (d.refundable_cents / 100).toFixed(2) : '');
    } catch (e: any) {
      if (!isCancelled(e)) toast.error(e?.message || 'No pudimos cargar el detalle del cobro.');
      setView('K1');
    } finally {
      setLoadingK6(false);
    }
  };

  const handleBulkSubmit = async () => {
    const lines = csvInput
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const rows = lines.map((line) => {
      const [customer_name, customer_phone, amtStr, concept] = line.split(',').map((s) => (s ?? '').trim());
      return {
        customer_name: customer_name || undefined,
        customer_phone: customer_phone || undefined,
        amount_cents: Math.round((parseFloat(amtStr) || 0) * 100),
        concept: concept || 'Cobro masivo'
      };
    });
    if (rows.length === 0) {
      toast.error('Agrega al menos una fila CSV.');
      return;
    }
    setBusyAction(true);
    try {
      const r = await paymentsApi.createBulkLinks(rows);
      setBulkResult({ created: r.created, errors: r.errors });
      toast.success(`Se generaron ${r.created} cobros.`);
    } catch (e: any) {
      toast.error(e?.message || 'No pudimos generar el lote (requiere Plan Pro).');
    } finally {
      setBusyAction(false);
    }
  };

  // ── K2 · Cobro directo en 1 toque o elegir cliente ─────────────────
  if (view === 'K2') {
    return (
      <div className="flex-1 flex flex-col">
        <div className="px-5 pt-4 pb-2 flex items-center justify-between gap-2">
          <h1 className="font-display text-[22px] font-semibold text-[#0B2545]">KuotaPay</h1>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setContact(null);
                setPrefillAmount(null);
                setPrefillConcept(null);
                setView('K3');
              }}
              className="h-9 px-3.5 rounded-full bg-[#1A3BB0] text-[#FFFEFF] font-display text-xs font-semibold cursor-pointer"
            >
              Cobro rápido →
            </button>
            <button
              type="button"
              onClick={() => setView('K1')}
              className="h-9 px-3.5 rounded-full lg-pill text-[#0B2545] font-display text-xs font-semibold cursor-pointer"
            >
              Historial
            </button>
          </div>
        </div>
        <CobrosHubScreen
          onBack={onBack}
          onCharge={(chosen) => {
            setContact(chosen);
            setPrefillAmount(null);
            setPrefillConcept(null);
            setView('K3');
          }}
        />
      </div>
    );
  }

  // ── K3–K5 · Monto, catálogo, QR/código y pago recibido ───────────────────────
  if (view === 'K3') {
    return (
      <PaymentLinkScreen
        onBack={() => setView('K2')}
        onNavigateTab={onNavigateTab}
        onOpenPosList={() => setView('K1')}
        contact={contact}
        initialAmountCents={prefillAmount}
        initialConcept={prefillConcept}
      />
    );
  }

  // ── Plan Pro · Cobranza masiva CSV (APK-025) ─────────────────────────────────
  if (view === 'BULK') {
    return (
      <div className="flex-1 p-4 space-y-4 bg-[#f9f9ff] overflow-y-auto pb-8">
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => setView('K1')}
            className="w-9 h-9 rounded-full bg-white border border-[#e1e8f8] flex items-center justify-center text-[#1a3bb0] cursor-pointer"
          >
            <ArrowLeft size={18} />
          </button>
          <div>
            <h1 className="text-base font-black text-[#0b2545]">Cobranza masiva (CSV)</h1>
            <p className="text-[11px] text-[#4a5f7e]">Exclusivo Plan Pro · hasta 50 cobros por lote</p>
          </div>
        </div>

        <section className="p-4 rounded-3xl bg-white border border-[#e1e8f8] space-y-3">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs text-[#4a5f7e]">
              Formato: <code className="font-mono text-[#00248b]">Nombre,Celular,Monto,Concepto</code>
            </p>
            <button
              type="button"
              onClick={() => csvFileRef.current?.click()}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-[#eff3ff] text-[#00248b] text-[11px] font-black shrink-0 cursor-pointer"
            >
              <Upload size={12} /> Subir .CSV
            </button>
            <input
              ref={csvFileRef}
              type="file"
              accept=".csv,text/csv,text/plain"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (!f) return;
                const reader = new FileReader();
                reader.onload = () => {
                  const text = typeof reader.result === 'string' ? reader.result : '';
                  const cleaned = text
                    .split(/\r?\n/)
                    .filter((l, idx) => !(idx === 0 && /nombre|celular|monto/i.test(l)))
                    .join('\n')
                    .trim();
                  setCsvInput(cleaned);
                  toast.success('Archivo CSV cargado.');
                };
                reader.readAsText(f);
              }}
            />
          </div>
          <textarea
            rows={6}
            value={csvInput}
            onChange={(e) => setCsvInput(e.target.value)}
            placeholder={'Ejemplo:\nJuan Perez,987654321,45.00,Polo Pima\nMaria Quispe,988112233,80.00,Casaca Denim'}
            className="w-full p-3 rounded-2xl bg-[#f9f9ff] border border-[#c5cfe8] font-mono text-xs outline-none"
          />
          {bulkResult && (
            <div className="p-3 rounded-2xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-900 font-semibold">
              Creados: {bulkResult.created} · Con error: {bulkResult.errors}
            </div>
          )}
          <button
            type="button"
            disabled={busyAction}
            onClick={() => void handleBulkSubmit()}
            className="w-full h-11 rounded-full bg-gradient-to-r from-[#00248b] to-[#1a3bb0] text-white text-xs font-bold cursor-pointer disabled:opacity-60"
          >
            {busyAction ? 'Procesando lote…' : 'Generar cobros del lote'}
          </button>
        </section>
      </div>
    );
  }

  // ── K6 · Detalle del cobro, ficha/puntualidad cliente, recordatorios, reembolso y disputa ──
  if (view === 'K6') {
    const lnk = detail?.link;
    const badge = statusBadge(lnk?.status ?? 'ACTIVE');
    return (
      <div className="flex-1 p-4 space-y-3.5 bg-[#f9f9ff] overflow-y-auto pb-8">
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => setView('K1')}
            className="w-9 h-9 rounded-full bg-white border border-[#e1e8f8] flex items-center justify-center text-[#1a3bb0] cursor-pointer"
          >
            <ArrowLeft size={18} />
          </button>
          <h1 className="text-base font-black text-[#0b2545]">Detalle del cobro</h1>
        </div>

        {loadingK6 || !detail || !lnk ? (
          <div className="py-12 flex justify-center">
            <div className="w-7 h-7 border-[3px] border-[#1a3bb0] border-t-transparent rounded-full motion-safe:animate-spin" />
          </div>
        ) : (
          <>
            <section className="p-4 rounded-3xl bg-white border border-[#e1e8f8] space-y-2.5">
              <div className="flex items-center justify-between">
                <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-black ${badge.cls}`}>{badge.label}</span>
                <span className="text-[11px] font-mono text-[#4a5f7e]">{lnk.payment_code ?? lnk.id}</span>
              </div>
              <p className="text-3xl font-black text-[#0b2545] tabular-nums">{soles(lnk.amount_cents)}</p>
              <p className="text-xs text-[#4a5f7e]">
                {lnk.concept || 'Cobro Kuota POS'} · Neto: <strong className="text-emerald-700">{soles(lnk.net_cents)}</strong>
              </p>

              {/* QR + botones rápidos de copiar código y link cuando el cobro está activo */}
              {lnk.status === 'ACTIVE' && (lnk.url || lnk.payment_code) && (
                <div className="p-3 rounded-2xl bg-[#f7f9ff] border border-[#e1e8f8] space-y-2.5">
                  {lnk.url && (
                    <div className="flex justify-center">
                      <div className="p-2 bg-white rounded-2xl border border-[#e1e8f8]">
                        <QrCode value={lnk.url} size={136} label={`QR de cobro ${soles(lnk.amount_cents)}`} />
                      </div>
                    </div>
                  )}
                  <div className="grid grid-cols-2 gap-2">
                    {lnk.payment_code && (
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard?.writeText(lnk.payment_code!);
                          toast.success('Código 360pay copiado');
                        }}
                        className="py-2 rounded-xl bg-white border border-[#d3dcf2] text-[#00248b] text-[11px] font-black flex items-center justify-center gap-1 cursor-pointer"
                      >
                        <Copy size={12} /> Código {lnk.payment_code}
                      </button>
                    )}
                    {lnk.url && (
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard?.writeText(lnk.url!);
                          toast.success('Link de cobro copiado');
                        }}
                        className="py-2 rounded-xl bg-white border border-[#d3dcf2] text-[#00248b] text-[11px] font-black flex items-center justify-center gap-1 cursor-pointer"
                      >
                        <Link2 size={12} /> Copiar link
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* Ficha y puntualidad del cliente */}
              <div className="p-3 rounded-2xl bg-[#eff3ff] flex items-center justify-between gap-2">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="w-9 h-9 rounded-xl bg-white text-[#1a3bb0] flex items-center justify-center shrink-0">
                    <User size={17} />
                  </div>
                  <div className="min-w-0">
                    <p className="text-xs font-black text-[#0b2545] truncate">{lnk.customer_name || 'Cliente sin nombre'}</p>
                    <p className="text-[10px] text-[#4a5f7e]">
                      {lnk.customer_phone || 'Sin celular'} · {detail.customer_history.paid_links}/{detail.customer_history.total_links} cobros pagados
                    </p>
                  </div>
                </div>
                <span className="px-2 py-0.5 rounded-full bg-white text-[#1a3bb0] text-[10px] font-black shrink-0">
                  {detail.customer_history.punctuality_pct}% puntual
                </span>
              </div>

              {/* Acciones según estado */}
              {lnk.status === 'ACTIVE' && (
                <div className="space-y-2 pt-1">
                  <button
                    type="button"
                    disabled={busyAction}
                    onClick={async () => {
                      setBusyAction(true);
                      try {
                        const r = await paymentsApi.scheduleReminders(lnk.id, 'AUTO_PAIR');
                        toast.success('Recordatorios programados (1 h antes y al vencer).');
                        window.open(r.whatsapp_url, '_blank', 'noopener');
                        await openDetailK6(lnk.id);
                      } catch (e: any) {
                        toast.error(e?.message || 'Error al programar recordatorios.');
                      } finally {
                        setBusyAction(false);
                      }
                    }}
                    className="w-full h-10 rounded-full bg-[#1a3bb0] text-white text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <MessageCircle size={15} /> Enviar recordatorio WhatsApp y programar avisos
                  </button>
                  <button
                    type="button"
                    disabled={busyAction}
                    onClick={async () => {
                      setBusyAction(true);
                      try {
                        await paymentsApi.cancelLink(lnk.id);
                        toast.info('Cobro cancelado.');
                        await openDetailK6(lnk.id);
                      } catch (e: any) {
                        if (!isCancelled(e)) toast.error(e?.message || 'No pudimos cancelar el cobro.');
                      } finally {
                        setBusyAction(false);
                      }
                    }}
                    className="w-full h-9 rounded-full bg-red-50 text-red-700 text-xs font-bold flex items-center justify-center gap-1 cursor-pointer"
                  >
                    <XCircle size={14} /> Cancelar cobro
                  </button>
                </div>
              )}

              {lnk.status === 'EXPIRED' && (
                <button
                  type="button"
                  onClick={() => {
                    setContact(
                      lnk.customer_phone
                        ? { phone: lnk.customer_phone, name: lnk.customer_name ?? null, registered: false, verified: false, kind: null }
                        : null
                    );
                    setPrefillAmount(lnk.amount_cents);
                    setPrefillConcept(lnk.concept ?? null);
                    setView('K3');
                  }}
                  className="w-full h-10 rounded-full bg-[#1a3bb0] text-white text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <RefreshCw size={14} /> Regenerar este cobro
                </button>
              )}
            </section>

            {/* Recordatorios registrados (APK-018) */}
            {detail.reminders.length > 0 && (
              <section className="p-4 rounded-3xl bg-white border border-[#e1e8f8] space-y-2">
                <h2 className="text-xs font-black uppercase tracking-wider text-[#4a5f7e] flex items-center gap-1.5">
                  <Bell size={13} /> Recordatorios WhatsApp
                </h2>
                {detail.reminders.map((r) => (
                  <div key={r.id} className="p-2.5 rounded-xl bg-[#f9f9ff] flex items-center justify-between text-xs">
                    <span className="font-semibold text-[#0b2545]">
                      {r.schedule_kind === '1H_BEFORE' ? '1 hora antes' : r.schedule_kind === 'ON_EXPIRY' ? 'Al vencer' : 'Envío manual'}
                    </span>
                    <span className="text-[10px] font-bold text-[#1a3bb0]">{r.status}</span>
                  </div>
                ))}
              </section>
            )}

            {/* Reembolso total o parcial (APK-020) */}
            {lnk.status === 'PAID' && (
              <section className="p-4 rounded-3xl bg-white border border-[#e1e8f8] space-y-2.5">
                <h2 className="text-xs font-black uppercase tracking-wider text-[#4a5f7e] flex items-center gap-1.5">
                  <RotateCcw size={13} /> Devolución / Reembolso
                </h2>
                <p className="text-[11px] text-[#4a5f7e]">
                  Reembolsado: <strong>{soles(detail.refunded_cents)}</strong> · Disponible: <strong>{soles(detail.refundable_cents)}</strong>
                </p>
                {detail.refundable_cents > 0 && (
                  <div className="space-y-2">
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="number"
                        inputMode="decimal"
                        value={refundAmountStr}
                        onChange={(e) => setRefundAmountStr(e.target.value)}
                        placeholder="Monto S/"
                        className="h-10 px-3 rounded-xl border border-[#c5cfe8] text-xs font-bold"
                      />
                      <input
                        type="text"
                        value={refundReason}
                        onChange={(e) => setRefundReason(e.target.value)}
                        placeholder="Motivo (opcional)"
                        className="h-10 px-3 rounded-xl border border-[#c5cfe8] text-xs"
                      />
                    </div>
                    <button
                      type="button"
                      disabled={busyAction}
                      onClick={async () => {
                        const cents = Math.round((parseFloat(refundAmountStr) || 0) * 100);
                        if (cents <= 0) {
                          toast.error('Ingresa un monto válido.');
                          return;
                        }
                        setBusyAction(true);
                        try {
                          await paymentsApi.refundLink(lnk.id, { amount_cents: cents, reason: refundReason.trim() || undefined });
                          toast.success('Reembolso registrado.');
                          await openDetailK6(lnk.id);
                        } catch (e: any) {
                          toast.error(e?.message || 'No pudimos procesar el reembolso.');
                        } finally {
                          setBusyAction(false);
                        }
                      }}
                      className="w-full h-10 rounded-full bg-[#eff3ff] text-[#00248b] text-xs font-bold cursor-pointer"
                    >
                      Emitir reembolso (total o parcial)
                    </button>
                  </div>
                )}
              </section>
            )}

            {/* Disputas y evidencia (APK-021) */}
            {lnk.status === 'PAID' && (
              <section className="p-4 rounded-3xl bg-white border border-[#e1e8f8] space-y-2.5">
                <h2 className="text-xs font-black uppercase tracking-wider text-[#4a5f7e] flex items-center gap-1.5">
                  <ShieldAlert size={13} /> Disputas y evidencia
                </h2>
                {detail.disputes.map((d) => (
                  <div key={d.id} className="p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-xs space-y-0.5">
                    <p className="font-bold text-amber-900">{d.reason} · {d.status}</p>
                    {d.evidence_note && <p className="text-[11px] text-amber-800">Evidencia: {d.evidence_note}</p>}
                  </div>
                ))}
                <input
                  type="text"
                  value={disputeNote}
                  onChange={(e) => setDisputeNote(e.target.value)}
                  placeholder="Registra motivo o evidencia de entrega…"
                  className="w-full h-10 px-3 rounded-xl border border-[#c5cfe8] text-xs"
                />
                <button
                  type="button"
                  disabled={busyAction || !disputeNote.trim()}
                  onClick={async () => {
                    setBusyAction(true);
                    try {
                      await paymentsApi.openDispute(lnk.id, {
                        reason: detail.disputes.length === 0 ? disputeNote.trim() : undefined,
                        evidence_note: disputeNote.trim()
                      });
                      setDisputeNote('');
                      toast.success('Evidencia de disputa guardada.');
                      await openDetailK6(lnk.id);
                    } catch (e: any) {
                      toast.error(e?.message || 'Error al registrar disputa.');
                    } finally {
                      setBusyAction(false);
                    }
                  }}
                  className="w-full h-9 rounded-full bg-slate-100 text-[#0b2545] text-xs font-bold cursor-pointer disabled:opacity-50"
                >
                  {detail.disputes.length > 0 ? 'Adjuntar evidencia a la disputa' : 'Reportar disputa'}
                </button>
              </section>
            )}
          </>
        )}
      </div>
    );
  }

  // ── K1 · Mis cobros POS ──────────────────────────────────────────────────────
  const filtered: PaymentLink[] = (overview?.items ?? []).filter((item) =>
    statusFilter === 'ALL' ? true : item.status === statusFilter
  );

  return (
    <div className="flex-1 p-4 space-y-4 bg-[#f9f9ff] overflow-y-auto pb-8">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={onBack}
            aria-label="Volver"
            className="w-9 h-9 rounded-full bg-white border border-[#e1e8f8] flex items-center justify-center text-[#1a3bb0] cursor-pointer"
          >
            <ArrowLeft size={18} />
          </button>
          <div>
            <h1 className="text-base font-black text-[#0b2545]">Mis cobros POS</h1>
            <p className="text-[11px] text-[#4a5f7e]">Kuota Payments · 1% + IGV</p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => setView('BULK')}
          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full bg-[#eff3ff] text-[#1a3bb0] text-[10px] font-black cursor-pointer"
          title="Cobranza masiva CSV (Plan Pro)"
        >
          <FileSpreadsheet size={13} /> CSV Pro
        </button>
      </div>

      {/* Tarjeta resumen hoy + 48h */}
      <section className="p-4 rounded-3xl bg-gradient-to-br from-[#00248b] to-[#1a3bb0] text-white space-y-3 shadow-md">
        <div className="flex items-center justify-between">
          <div>
            <p className="text-[11px] text-blue-200 font-semibold">Cobrado hoy (POS)</p>
            <p className="text-2xl font-black tabular-nums">{soles(overview?.today_paid_cents ?? 0)}</p>
          </div>
          <div className="w-10 h-10 rounded-2xl bg-white/15 flex items-center justify-center">
            <CreditCard size={20} />
          </div>
        </div>
        <div className="flex items-center justify-between text-xs pt-2 border-t border-white/15">
          <span className="text-blue-100">Te llega en 48 h hábiles:</span>
          <strong className="font-black">{soles(overview?.pending_48h_cents ?? 0)}</strong>
        </div>
      </section>

      <button
        type="button"
        onClick={() => setView('K2')}
        className="w-full h-12 rounded-full bg-gradient-to-r from-[#00248b] to-[#1a3bb0] text-white text-sm font-bold flex items-center justify-center gap-2 shadow-md cursor-pointer"
      >
        <Plus size={18} /> Nuevo cobro POS
      </button>

      {/* Filtros de estado */}
      <div className="flex gap-1.5 overflow-x-auto pb-1">
        {[
          { id: 'ALL', label: 'Todos' },
          { id: 'ACTIVE', label: 'Esperando' },
          { id: 'PAID', label: 'Pagados' },
          { id: 'EXPIRED', label: 'Vencidos' },
          { id: 'CANCELLED', label: 'Cancelados' }
        ].map((f) => (
          <button
            key={f.id}
            type="button"
            onClick={() => setStatusFilter(f.id)}
            className={`px-3 py-1.5 rounded-full text-xs font-bold shrink-0 cursor-pointer ${
              statusFilter === f.id ? 'bg-[#1a3bb0] text-white' : 'bg-white border border-[#e1e8f8] text-[#4a5f7e]'
            }`}
          >
            {f.label}
          </button>
        ))}
      </div>

      {/* Lista de cobros */}
      {loadingK1 ? (
        <div className="py-10 flex justify-center">
          <div className="w-7 h-7 border-[3px] border-[#1a3bb0] border-t-transparent rounded-full motion-safe:animate-spin" />
        </div>
      ) : filtered.length === 0 ? (
        <div className="p-6 rounded-3xl bg-white border border-[#e1e8f8] text-center space-y-1.5">
          <Clock size={22} className="mx-auto text-[#4a5f7e]" />
          <p className="text-xs font-bold text-[#0b2545]">Aún no tienes cobros en este estado</p>
          <p className="text-[11px] text-[#4a5f7e]">Toca «Nuevo cobro POS» para generar tu código y QR.</p>
        </div>
      ) : (
        <div className="space-y-2">
          {filtered.map((item) => {
            const b = statusBadge(item.status);
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => void openDetailK6(item.id)}
                className="w-full p-3.5 rounded-2xl bg-white border border-[#e1e8f8] hover:border-[#1a3bb0] transition text-left flex items-center justify-between gap-2 cursor-pointer"
              >
                <div className="min-w-0">
                  <p className="text-xs font-black text-[#0b2545] truncate">
                    {item.customer_name || item.concept || 'Cobro Kuota POS'}
                  </p>
                  <p className="text-[10px] text-[#4a5f7e] truncate">
                    {item.concept || 'Sin concepto'} · {item.created_at?.slice(0, 10)}
                  </p>
                </div>
                <div className="text-right shrink-0 space-y-1">
                  <p className="text-xs font-black text-[#0b2545] tabular-nums">{soles(item.amount_cents)}</p>
                  <span className={`inline-block px-2 py-0.5 rounded-full text-[9px] font-black ${b.cls}`}>
                    {b.label}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      )}

      {overview && overview.counts.ON_HOLD > 0 && (
        <div className="p-3 rounded-2xl bg-amber-50 border border-amber-200 text-xs text-amber-900 flex items-center gap-2">
          <AlertTriangle size={15} className="shrink-0" />
          <span>Tienes {overview.counts.ON_HOLD} cobro(s) en revisión de seguridad.</span>
        </div>
      )}
    </div>
  );
};
