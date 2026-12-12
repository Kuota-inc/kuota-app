// Fase 3b · App del Comprador (B1–B7 y B9 · ACTPRD 30-nov-2026):
//   B1 Inicio (Presupuesto autorizado del mes sin custodia, pedidos en curso, Pedir algo, recompra)
//   B2 Chat con mi agente (texto o voz + continuar hilo en WhatsApp)
//   B3 Propuestas (1 a 3 opciones con comercio, envío, total, ETA y explicación + Elegir)
//   B4 Pagar (Modo A · 360 Pay: código de pago + QR + vencimiento + polling automático + Sandbox)
//   B5 Mis pedidos & B6 Detalle (código de entrega, boleta, valorar 1-5★ y pedir devolución)
//   B7 Mi presupuesto (mensual + máximo por compra · cambiar pide PIN)
//   B9 Pago automático (Modo B · Fase 3c al sumar segundo proveedor)
import React, { useCallback, useEffect, useState } from 'react';
import { v2Api } from '../../api/v2';
import {
  v3Api,
  type BuyerAgentChatMessage,
  type BuyerAgentProposal,
  type BuyerBudgetSummary,
  type StoreOrder
} from '../../api/v3';
import { useToast } from '../../components/toast-context';
import { QrCode } from '../../components/QrCode';
import { supportDisplay, whatsappLink } from '../../config/support';
import {
  Bot,
  CheckCircle2,
  Copy,
  Cpu,
  CreditCard,
  FileText,
  KeyRound,
  Lock,
  MessageCircle,
  Mic,
  Package,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldCheck,
  Sliders,
  Sparkles,
  Star,
  Store,
  Trash2,
  Wallet,
  X
} from 'lucide-react';

interface BuyerAgenticHomeProps {
  buyerName: string;
  hasCommerceAccount?: boolean;
  onSwitchToCommerce?: () => void;
  onOpenPrefs: () => void;
  onOpenNetwork?: () => void;
  agentShortcut?: { storeSlug: string; storeName: string; prompt?: string } | null;
  onConsumeAgentShortcut?: () => void;
}

type BuyerSubView = 'B1' | 'B2' | 'B4' | 'B5' | 'B7' | 'B9';

const soles = (cents: number) =>
  `S/ ${(Number(cents || 0) / 100).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const ORDER_STATUS_LABEL: Record<string, string> = {
  PENDING: 'Por pagar (360 Pay)',
  PENDING_PAYMENT: 'Por pagar (360 Pay)',
  PAID: 'Pagado · esperando comercio',
  ACCEPTED: 'Aceptado · en preparación',
  SHIPPED: 'En camino / Listo',
  DELIVERED: 'Entregado',
  FULFILLED: 'Entregado',
  REJECTED: 'Rechazado (devolución)',
  CANCELLED: 'Cancelado',
  REFUNDED: 'Devuelto'
};

export const BuyerAgenticHome: React.FC<BuyerAgenticHomeProps> = ({
  buyerName,
  hasCommerceAccount = false,
  onSwitchToCommerce,
  onOpenPrefs,
  onOpenNetwork,
  agentShortcut = null,
  onConsumeAgentShortcut
}) => {
  const toast = useToast();
  const [view, setView] = useState<BuyerSubView>(() => (agentShortcut ? 'B2' : 'B1'));
  const [budget, setBudget] = useState<BuyerBudgetSummary | null>(null);
  const [messages, setMessages] = useState<BuyerAgentChatMessage[]>([]);
  const [proposals, setProposals] = useState<BuyerAgentProposal[]>([]);
  const [orders, setOrders] = useState<StoreOrder[]>([]);
  const [activePayOrder, setActivePayOrder] = useState<StoreOrder | null>(null);
  const [selectedOrder, setSelectedOrder] = useState<StoreOrder | null>(null);
  const [busy, setBusy] = useState(false);
  const [isSandbox, setIsSandbox] = useState(false);

  // B2 Chat / Voz
  const [inputText, setInputText] = useState(() => agentShortcut?.prompt ?? '');
  const [district, setDistrict] = useState('');
  const [deliveryAddr, setDeliveryAddr] = useState('');
  const [targetStore, setTargetStore] = useState<{ slug: string; name: string } | null>(() =>
    agentShortcut ? { slug: agentShortcut.storeSlug, name: agentShortcut.storeName } : null
  );
  const [listening, setListening] = useState(false);

  // B6 Valoración y Devolución
  const [rateStars, setRateStars] = useState(5);
  const [rateComment, setRateComment] = useState('');
  const [refundReason, setRefundReason] = useState('');
  const [refundPhoto, setRefundPhoto] = useState('');
  const [showRefundForm, setShowRefundForm] = useState(false);

  // B7 Presupuesto (protegido con PIN · Fase 1 obligatorio con tope diario opcional)
  const [monthlyPen, setMonthlyPen] = useState('600');
  const [maxOrderPen, setMaxOrderPen] = useState('150');
  const [dailyPen, setDailyPen] = useState('');
  const [budgetPin, setBudgetPin] = useState('');

  // B9 BYO-Agent MCP (Claude / ChatGPT / Grok) + Mandatos Delegados AP2
  const [mcpUrl, setMcpUrl] = useState('');
  const [mcpConnectors, setMcpConnectors] = useState<
    Array<{
      id: string;
      client_name: string;
      token_prefix: string;
      scopes: string[];
      status: string;
      last_used_at: string | null;
      created_at: string;
    }>
  >([]);
  const [newClientName, setNewClientName] = useState('Claude Desktop');
  const [mcpPin, setMcpPin] = useState('');
  const [revealedToken, setRevealedToken] = useState<{ token: string; mcp_server_url: string; header: string } | null>(null);
  const [mandates, setMandates] = useState<
    Array<{
      id: string;
      label: string;
      max_per_order_cents: number;
      monthly_limit_cents: number;
      spent_this_month_cents: number;
      remaining_monthly_cents: number;
      payment_rail: string;
      signature_fingerprint: string;
      status: string;
      expires_at: string;
    }>
  >([]);
  const [mandateLabel, setMandateLabel] = useState('Compras diarias con mi agente');
  const [mandateMaxPen, setMandateMaxPen] = useState('120');
  const [mandateMonthPen, setMandateMonthPen] = useState('500');
  const [mandatePin, setMandatePin] = useState('');

  const loadAll = useCallback(async () => {
    try {
      const [b, chat, ord, mcpRes, manRes] = await Promise.all([
        v3Api.getBuyerBudget(),
        v3Api.getBuyerAgentMessages(),
        v3Api.getBuyerOrders(),
        v3Api.getBuyerMcpConnectors().catch(() => null),
        v3Api.getBuyerMandates().catch(() => null)
      ]);
      setBudget(b);
      setMonthlyPen(String(Math.round(b.monthly_cents / 100)));
      setMaxOrderPen(String(Math.round(b.per_order_max_cents / 100)));
      setDailyPen(b.daily_cents ? String(Math.round(b.daily_cents / 100)) : '');
      setMessages(chat.messages || []);
      setProposals(chat.proposals || []);
      const list = ord.items || [];
      setOrders(list);
      setActivePayOrder((prev) => (prev ? list.find((o) => o.id === prev.id) || prev : null));
      setSelectedOrder((prev) => (prev ? list.find((o) => o.id === prev.id) || null : null));
      if (mcpRes) {
        setMcpUrl(mcpRes.mcp_server_url || '');
        setMcpConnectors(mcpRes.connectors || []);
      }
      if (manRes) {
        setMandates(manRes.items || []);
      }
    } catch {
      /* manejado silenciosamente en refresh */
    }
  }, []);

  useEffect(() => {
    const t = window.setTimeout(() => void loadAll(), 0);
    v2Api.getHealth().then((h) => setIsSandbox(Boolean(h?.sandbox))).catch(() => {});
    return () => clearTimeout(t);
  }, [loadAll]);

  // Limpiar atajo una vez montado con el comercio objetivo
  useEffect(() => {
    if (!agentShortcut) return;
    onConsumeAgentShortcut?.();
  }, [agentShortcut, onConsumeAgentShortcut]);

  // B4 · Polling automático cada 4 s mientras el pedido esté pendiente de pago en 360 Pay
  useEffect(() => {
    if (view !== 'B4' || !activePayOrder) return;
    if (!['PENDING', 'PENDING_PAYMENT'].includes(activePayOrder.status)) return;
    const t = window.setInterval(() => {
      void loadAll();
    }, 4000);
    return () => window.clearInterval(t);
  }, [view, activePayOrder, loadAll]);

  const sendMessage = async (textOverride?: string, channel: 'APP' | 'VOICE' = 'APP') => {
    if (budget && budget.limits_configured === false) {
      toast.info('Define primero tus límites de gasto con tu PIN para activar tu agente.');
      setView('B7');
      return;
    }
    const body = (textOverride ?? inputText).trim();
    if (body.length < 2 || busy) return;
    setBusy(true);
    try {
      const res = await v3Api.sendBuyerAgentMessage(body, channel, district.trim() || undefined, targetStore?.slug);
      setInputText('');
      await loadAll();
      setView('B2');
      if (res.proposals.length > 0) {
        toast.success(`Tu agente encontró ${res.proposals.length} ${res.proposals.length === 1 ? 'opción' : 'opciones'} dentro de tu presupuesto.`);
      } else {
        toast.info('Tu agente respondió en el chat.');
      }
    } catch (e: any) {
      if (e?.code === 'BUYER_LIMITS_REQUIRED') {
        setView('B7');
      }
      toast.error(e?.message || 'No pudimos consultar a tu agente.');
    } finally {
      setBusy(false);
    }
  };

  const startVoiceInput = () => {
    const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SR) {
      toast.info('Dictado por voz no disponible en este equipo; escribe tu pedido en el chat.');
      return;
    }
    const rec = new SR();
    rec.lang = 'es-PE';
    rec.interimResults = false;
    setListening(true);
    rec.onresult = (e: any) => {
      const transcript = e?.results?.[0]?.[0]?.transcript || '';
      setListening(false);
      if (transcript) {
        setInputText(transcript);
        void sendMessage(transcript, 'VOICE');
      }
    };
    rec.onerror = () => setListening(false);
    rec.onend = () => setListening(false);
    rec.start();
  };

  const chooseProposal = async (prop: BuyerAgentProposal) => {
    setBusy(true);
    try {
      const res = await v3Api.chooseBuyerProposal(prop.id, {
        delivery_address: deliveryAddr.trim() || undefined,
        delivery_district: district.trim() || undefined
      });
      await loadAll();
      setActivePayOrder({ ...res.order, payment: res.payment });
      setView('B4');
      toast.success('¡Pedido creado! Aprueba el pago en tu banco o Yape con el código 360 Pay.');
    } catch (e: any) {
      toast.error(e?.message || 'No pudimos crear el pedido.');
    } finally {
      setBusy(false);
    }
  };

  const simulatePayB4 = async (orderId: string) => {
    setBusy(true);
    try {
      await v3Api.simulatePay360Order(orderId, 'YAPE');
      await loadAll();
      toast.success('¡Pago confirmado por 360 Pay! Tu boleta y código de entrega están listos.');
    } catch (e: any) {
      toast.error(e?.message || 'No pudimos simular el pago.');
    } finally {
      setBusy(false);
    }
  };

  const saveBudgetB7 = async () => {
    if (!/^\d{6}$/.test(budgetPin)) {
      toast.error('Ingresa tu PIN de 6 dígitos para guardar tus límites.');
      return;
    }
    const monthlyCents = Math.max(1000, Math.round((Number(monthlyPen) || 600) * 100));
    const perOrderCents = Math.max(1000, Math.round((Number(maxOrderPen) || 150) * 100));
    if (perOrderCents > monthlyCents) {
      toast.error('Tu máximo por compra no puede superar tu presupuesto mensual.');
      return;
    }
    const rawDaily = dailyPen.trim() ? Number(dailyPen) : null;
    const dailyCents =
      rawDaily !== null && Number.isFinite(rawDaily) && rawDaily >= 10
        ? Math.max(perOrderCents, Math.min(monthlyCents, Math.round(rawDaily * 100)))
        : null;
    setBusy(true);
    try {
      const updated = await v3Api.updateBuyerBudget({
        monthly_cents: monthlyCents,
        per_order_max_cents: perOrderCents,
        daily_cents: dailyCents,
        pin: budgetPin
      });
      setBudget(updated);
      setBudgetPin('');
      toast.success('¡Límites guardados! Tu agente de compras y 360 Pay están activos.');
      setView('B1');
    } catch (e: any) {
      toast.error(e?.message || 'PIN incorrecto o datos inválidos.');
    } finally {
      setBusy(false);
    }
  };

  const submitRating = async (orderId: string) => {
    setBusy(true);
    try {
      await v3Api.rateBuyerOrder(orderId, rateStars, rateComment.trim() || undefined);
      setRateComment('');
      toast.success('¡Gracias! Tu agente aprendió de esta valoración (puedes verla o borrarla en Preferencias).');
      await loadAll();
    } catch (e: any) {
      toast.error(e?.message || 'No pudimos guardar tu valoración.');
    } finally {
      setBusy(false);
    }
  };

  const submitRefund = async (orderId: string) => {
    if (refundReason.trim().length < 4) {
      toast.error('Describe el motivo de la devolución.');
      return;
    }
    setBusy(true);
    try {
      await v3Api.requestBuyerOrderRefund(orderId, refundReason.trim(), refundPhoto.trim() || undefined);
      setRefundReason('');
      setRefundPhoto('');
      setShowRefundForm(false);
      toast.success('Devolución enviada al comercio.');
      await loadAll();
    } catch (e: any) {
      toast.error(e?.message || 'No pudimos registrar la devolución.');
    } finally {
      setBusy(false);
    }
  };

  const createMcpConnector = async () => {
    if (!/^\d{6}$/.test(mcpPin)) {
      toast.error('Ingresa tu PIN de 6 dígitos para emitir tu conector MCP.');
      return;
    }
    setBusy(true);
    try {
      const res = await v3Api.createBuyerMcpConnector({
        client_name: newClientName.trim() || 'Claude / ChatGPT MCP',
        pin: mcpPin
      });
      setRevealedToken({ token: res.token, mcp_server_url: res.mcp_server_url, header: res.header });
      setMcpPin('');
      toast.success('Conector MCP creado. Copia tu token ahora (solo se muestra una vez).');
      await loadAll();
    } catch (e: any) {
      toast.error(e?.message || 'No pudimos crear el conector MCP.');
    } finally {
      setBusy(false);
    }
  };

  const revokeMcpConnector = async (id: string) => {
    setBusy(true);
    try {
      await v3Api.revokeBuyerMcpConnector(id);
      toast.success('Conector MCP revocado de inmediato.');
      await loadAll();
    } catch (e: any) {
      toast.error(e?.message || 'No pudimos revocar el conector.');
    } finally {
      setBusy(false);
    }
  };

  const createAp2Mandate = async () => {
    if (!/^\d{6}$/.test(mandatePin)) {
      toast.error('Ingresa tu PIN de 6 dígitos para firmar el mandato AP2.');
      return;
    }
    setBusy(true);
    try {
      await v3Api.createBuyerMandate({
        label: mandateLabel.trim() || 'Órdenes 360 Pay delegadas',
        max_per_order_cents: Math.max(500, Math.round((Number(mandateMaxPen) || 120) * 100)),
        monthly_limit_cents: Math.max(1000, Math.round((Number(mandateMonthPen) || 500) * 100)),
        payment_rail: 'PAY360_COUPON',
        pin: mandatePin
      });
      setMandatePin('');
      toast.success('Mandato AP2 firmado criptográficamente.');
      await loadAll();
    } catch (e: any) {
      toast.error(e?.message || 'No pudimos firmar el mandato AP2.');
    } finally {
      setBusy(false);
    }
  };

  const revokeAp2Mandate = async (id: string) => {
    setBusy(true);
    try {
      await v3Api.revokeBuyerMandate(id);
      toast.success('Mandato AP2 revocado al instante.');
      await loadAll();
    } catch (e: any) {
      toast.error(e?.message || 'No pudimos revocar el mandato.');
    } finally {
      setBusy(false);
    }
  };

  const openProposals = proposals.filter((p) => p.status === 'PROPOSED');
  const activeOrders = orders.filter((o) => !['DELIVERED', 'FULFILLED', 'CANCELLED', 'REFUNDED', 'REJECTED'].includes(o.status));
  const limitsLocked = Boolean(budget && budget.limits_configured === false);
  const usedMonthWithPending = (budget?.spent_this_month_cents ?? 0) + (budget?.pending_orders_cents ?? 0);
  const usedPct = budget && budget.monthly_cents > 0 ? Math.min(100, Math.round((usedMonthWithPending / budget.monthly_cents) * 100)) : 0;

  return (
    <div className="flex-1 p-4 space-y-4 bg-[#f9f9ff] overflow-y-auto pb-8">
      {/* Cabecera y navegación rápida B1–B7 / B9 */}
      <div className="space-y-2.5">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <img src="/brand/LogoKuota_.png" alt="Kuota" className="w-9 h-9 rounded-xl shadow-xs shrink-0 object-contain" />
            <div className="min-w-0">
              <p className="text-[11px] font-bold uppercase tracking-wider text-[#1a3bb0] truncate">Kuota Agentic Commerce</p>
              <h1 className="text-xl font-black text-[#0b2545] tracking-tight truncate">Hola, {buyerName.split(' ')[0]}</h1>
            </div>
          </div>
          {hasCommerceAccount && onSwitchToCommerce && (
            <button type="button" onClick={onSwitchToCommerce} className="px-3 py-1.5 rounded-full bg-[#eff3ff] text-[#00248b] text-[11px] font-black cursor-pointer">
              Ir a Comercio
            </button>
          )}
        </div>

        <div className="flex gap-1.5 overflow-x-auto pb-0.5">
          {(
            [
              { id: 'B1', label: 'Inicio' },
              { id: 'B2', label: `Mi agente${openProposals.length ? ` (${openProposals.length})` : ''}` },
              { id: 'B5', label: `Pedidos (${orders.length})` },
              { id: 'B7', label: 'Presupuesto' },
              { id: 'B9', label: 'MCP & AP2' }
            ] as const
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setView(t.id)}
              className={`px-3 py-1.5 rounded-full text-[11px] font-black whitespace-nowrap cursor-pointer border ${
                view === t.id || (view === 'B4' && t.id === 'B5')
                  ? 'bg-[#00248b] text-white border-[#00248b]'
                  : 'bg-white text-[#4a5f7e] border-[#dbe3f6]'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {/* ── B1 · Inicio del Comprador ─────────────────────────────────────────── */}
      {view === 'B1' && (
        <>
          {/* Hard-Gate Fase 1: límites obligatorios antes de comprar o emitir órdenes 360 Pay */}
          {limitsLocked && (
            <section className="p-4 rounded-3xl bg-amber-50 border-2 border-amber-400 space-y-2.5 shadow-sm">
              <div className="flex items-start gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-amber-400 text-[#0b2545] flex items-center justify-center shrink-0">
                  <Lock size={18} />
                </div>
                <div className="min-w-0">
                  <p className="text-xs font-black text-amber-950">Configura tus límites antes de empezar a comprar</p>
                  <p className="text-[11px] text-amber-900 mt-0.5 leading-snug">
                    Por seguridad, tu agente (y tus conectores MCP) están bloqueados hasta que definas tu tope por compra y presupuesto mensual con tu PIN.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setView('B7')}
                className="w-full py-2.5 rounded-2xl bg-[#00248b] text-white text-xs font-black cursor-pointer"
              >
                Definir mis límites ahora (con PIN)
              </button>
            </section>
          )}

          <section className="p-5 rounded-3xl bg-gradient-to-br from-[#00248b] to-[#1a3bb0] text-white space-y-3 shadow-lg">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-white/15 text-[10px] font-black uppercase">
                <ShieldCheck size={12} /> 360 Pay · Cero custodia
              </span>
              <button type="button" onClick={() => setView('B7')} className="text-[11px] font-black underline cursor-pointer">
                {limitsLocked ? 'Configurar con PIN' : 'Ajustar con PIN'}
              </button>
            </div>
            <div>
              <p className="text-[11px] text-blue-100">Cupo disponible este mes</p>
              <p className="text-3xl font-black tracking-tight">{soles(budget?.remaining_month_cents ?? 60000)}</p>
              <p className="text-[11px] text-blue-100 mt-0.5">
                Usado: {soles(budget?.spent_this_month_cents ?? 0)} de {soles(budget?.monthly_cents ?? 60000)} · Máx. {soles(budget?.per_order_max_cents ?? 15000)}/compra
              </p>
              {budget?.daily_cents ? (
                <p className="text-[10.5px] text-emerald-200 font-bold mt-0.5">
                  Tope diario restante: {soles(budget.remaining_today_cents ?? budget.daily_cents)} de {soles(budget.daily_cents)}
                </p>
              ) : null}
              {(budget?.pending_orders_count ?? 0) > 0 && (
                <p className="text-[10.5px] text-amber-200 font-bold mt-0.5">
                  {budget?.pending_orders_count}/{budget?.max_pending_orders ?? 3} órdenes 360 Pay pendientes ({soles(budget?.pending_orders_cents ?? 0)} reservados)
                </p>
              )}
            </div>
            <div className="w-full h-2 rounded-full bg-white/20 overflow-hidden">
              <div className="h-full bg-emerald-400 rounded-full transition-all" style={{ width: `${usedPct}%` }} />
            </div>
            <p className="text-[10px] text-blue-100/90 leading-snug">
              Sin recargar saldo: tus límites protegen contra errores de IA y cada compra se paga en tu banco o Yape vía 360 Pay.
            </p>
          </section>

          <button
            type="button"
            onClick={() => setView(limitsLocked ? 'B7' : 'B2')}
            className={`w-full p-4 rounded-3xl bg-white border-2 flex items-center justify-between text-left cursor-pointer shadow-xs ${
              limitsLocked ? 'border-amber-300 opacity-85' : 'border-[#1a3bb0]'
            }`}
          >
            <div className="flex items-center gap-3">
              <div className="w-11 h-11 rounded-2xl bg-[#eff3ff] text-[#1a3bb0] flex items-center justify-center">
                {limitsLocked ? <Lock size={20} /> : <Bot size={22} />}
              </div>
              <div>
                <p className="text-sm font-black text-[#0b2545]">
                  {limitsLocked ? 'Activa tu agente fijando límites' : 'Pedir algo a mi agente'}
                </p>
                <p className="text-[11px] text-[#4a5f7e]">
                  {limitsLocked
                    ? 'Requiere configurar tus topes con PIN (seguridad anti-error IA)'
                    : 'Busca en la red Kuota y genera órdenes 360 Pay dentro de tus topes'}
                </p>
              </div>
            </div>
            <Sparkles size={18} className="text-[#1a3bb0] shrink-0" />
          </button>

          {/* Acceso directo a la Red de Comercios Kuota Commerce */}
          {onOpenNetwork && (
            <button
              type="button"
              onClick={onOpenNetwork}
              className="w-full p-4 rounded-3xl bg-white border border-[#dbe3f6] hover:border-[#1a3bb0] flex items-center justify-between text-left cursor-pointer shadow-xs transition"
            >
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-2xl bg-emerald-100 text-emerald-800 flex items-center justify-center shrink-0">
                  <Store size={20} />
                </div>
                <div>
                  <p className="text-xs font-black text-[#0b2545]">Explorar Red de Comercios Kuota</p>
                  <p className="text-[10.5px] text-[#4a5f7e]">Ver tiendas verificadas con RUC y pedir directo con tu agente</p>
                </div>
              </div>
              <span className="px-2.5 py-1 rounded-full bg-[#eff3ff] text-[#00248b] text-[10px] font-black shrink-0">Ver red</span>
            </button>
          )}

          {/* Pedidos en curso */}
          {activeOrders.length > 0 && (
            <section className="p-4 rounded-3xl bg-white border border-[#e1e8f8] space-y-2.5">
              <div className="flex items-center justify-between">
                <h2 className="text-xs font-black uppercase text-[#4a5f7e]">Pedidos en curso ({activeOrders.length})</h2>
                <button type="button" onClick={() => setView('B5')} className="text-[11px] font-black text-[#1a3bb0] cursor-pointer">Ver todos</button>
              </div>
              {activeOrders.slice(0, 3).map((ord) => (
                <button
                  key={ord.id}
                  type="button"
                  onClick={() => {
                    if (ord.status === 'PENDING' || ord.status === 'PENDING_PAYMENT') {
                      setActivePayOrder(ord);
                      setView('B4');
                    } else {
                      setSelectedOrder(ord);
                      setView('B5');
                    }
                  }}
                  className="w-full p-3 rounded-2xl bg-[#f7f9ff] border border-[#dbe3f6] flex items-center justify-between text-left cursor-pointer"
                >
                  <div className="min-w-0">
                    <p className="text-xs font-black text-[#0b2545] truncate">{ord.store_name || ord.store_slug}</p>
                    <p className="text-[10px] font-bold text-[#1a3bb0]">{ORDER_STATUS_LABEL[ord.status] || ord.status}</p>
                  </div>
                  <span className="text-xs font-black text-[#00248b] shrink-0">{soles(ord.total_cents)}</span>
                </button>
              ))}
            </section>
          )}

          {/* Sugerencias de recompra */}
          <section className="p-4 rounded-3xl bg-white border border-[#e1e8f8] space-y-2.5">
            <h2 className="text-xs font-black uppercase text-[#4a5f7e]">Sugerencias rápidas</h2>
            <div className="flex flex-wrap gap-2">
              {(orders.length > 0 && orders[0].items?.[0]
                ? [`Repetir ${orders[0].items[0].name}`, 'Casaca denim premium', 'Polo algodón pima']
                : ['Busco casaca denim', 'Quiero un polo de algodón', 'Productos disponibles hoy']
              ).map((sug) => (
                <button
                  key={sug}
                  type="button"
                  onClick={() => void sendMessage(sug)}
                  className="px-3 py-1.5 rounded-full bg-[#eff3ff] text-[#00248b] text-[11px] font-bold cursor-pointer"
                >
                  ✨ {sug}
                </button>
              ))}
            </div>
          </section>

          <button
            type="button"
            onClick={onOpenPrefs}
            className="w-full p-4 rounded-3xl bg-white border border-[#e1e8f8] flex items-center justify-between text-left cursor-pointer"
          >
            <div className="flex items-center gap-3">
              <div className="w-9 h-9 rounded-xl bg-[#eff3ff] text-[#1a3bb0] flex items-center justify-center"><Sliders size={17} /></div>
              <div>
                <p className="text-xs font-black text-[#0b2545]">Mis preferencias y aprendizaje (B8)</p>
                <p className="text-[10px] text-[#4a5f7e]">{budget?.learned_preferences?.length || 0} recuerdos guardados · editable y borrable (Ley 29733)</p>
              </div>
            </div>
            <CheckCircle2 size={16} className="text-emerald-600" />
          </button>
        </>
      )}

      {/* ── B2 · Chat con mi agente + B3 · Propuestas (1 a 3 opciones) ────────── */}
      {view === 'B2' && (
        <div className="space-y-3">
          {limitsLocked && (
            <div className="p-4 rounded-3xl bg-amber-50 border-2 border-amber-400 space-y-2">
              <p className="text-xs font-black text-amber-950 flex items-center gap-1.5">
                <Lock size={14} /> Configura tus límites para usar tu agente
              </p>
              <p className="text-[11px] text-amber-900">
                Antes de cotizar o generar órdenes 360 Pay, define tu máximo por compra y presupuesto mensual.
              </p>
              <button
                type="button"
                onClick={() => setView('B7')}
                className="w-full py-2 rounded-xl bg-[#00248b] text-white text-xs font-black cursor-pointer"
              >
                Ir a Presupuesto y límites
              </button>
            </div>
          )}

          <div className="flex items-center justify-between bg-white p-3 rounded-2xl border border-[#e1e8f8]">
            <div className="flex items-center gap-2">
              <Bot size={18} className="text-[#1a3bb0]" />
              <div>
                <p className="text-xs font-black text-[#0b2545]">Agente de compras Kuota</p>
                <p className="text-[10px] text-[#4a5f7e]">Tope: {soles(budget?.per_order_max_cents ?? 15000)}/compra · 360 Pay</p>
              </div>
            </div>
            <a
              href={whatsappLink(`Hola Agente Kuota, quiero continuar mi búsqueda de compras desde WhatsApp (${buyerName}).`)}
              target="_blank"
              rel="noopener noreferrer"
              className="px-2.5 py-1.5 rounded-xl bg-emerald-500 text-white text-[10px] font-black flex items-center gap-1"
            >
              <MessageCircle size={12} /> WhatsApp
            </a>
          </div>

          {targetStore && (
            <div className="px-3 py-2 rounded-2xl bg-[#eff3ff] border border-[#b6ccfd] flex items-center justify-between gap-2 text-xs">
              <span className="font-bold text-[#00248b] truncate flex items-center gap-1.5">
                <Store size={13} /> Buscando en: <strong>{targetStore.name}</strong>
              </span>
              <button
                type="button"
                onClick={() => setTargetStore(null)}
                aria-label="Buscar en toda la red"
                className="p-1 rounded-full hover:bg-white/60 text-[#00248b] cursor-pointer"
              >
                <X size={13} />
              </button>
            </div>
          )}

          {/* Hilo de mensajes */}
          <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
            {messages.length === 0 ? (
              <div className="p-4 rounded-2xl bg-white border border-[#e1e8f8] text-xs text-[#4a5f7e]">
                Escribe o dicta lo que buscas (ej. «necesito una casaca denim» o «2 polos algodón»). Buscaré en las tiendas Kuota abiertas a agentes dentro de tu presupuesto.
              </div>
            ) : (
              messages.slice(-12).map((m) => (
                <div
                  key={m.id}
                  className={`p-3 rounded-2xl text-xs max-w-[88%] ${
                    m.sender === 'BUYER'
                      ? 'ml-auto bg-[#00248b] text-white rounded-br-sm'
                      : 'bg-white border border-[#e1e8f8] text-[#0b2545] rounded-bl-sm'
                  }`}
                >
                  <p className="leading-relaxed">{m.body}</p>
                </div>
              ))
            )}
          </div>

          {/* B3 · Propuestas activas (1 a 3 opciones explicadas) */}
          {openProposals.length > 0 && (
            <section className="space-y-2.5">
              <p className="text-[11px] font-black uppercase text-[#1a3bb0]">Opciones propuestas ({openProposals.length})</p>
              <input
                value={deliveryAddr}
                onChange={(e) => setDeliveryAddr(e.target.value)}
                placeholder="Tu dirección de entrega (opcional para delivery)"
                className="w-full px-3 py-2 rounded-xl bg-white border border-[#d3dcf2] text-xs"
              />
              {openProposals.slice(0, 3).map((p, idx) => (
                <div key={p.id} className="p-4 rounded-3xl bg-white border-2 border-[#dbe3f6] space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <span className="px-2 py-0.5 rounded-full bg-[#eff3ff] text-[#00248b] text-[10px] font-black">Opción {idx + 1} · {p.store_name}</span>
                      <p className="text-xs font-black text-[#0b2545] mt-1">
                        {p.items.map((it) => `${it.qty}x ${it.name}`).join(', ')}
                      </p>
                    </div>
                    <p className="text-base font-black text-[#00248b] shrink-0">{soles(p.total_cents)}</p>
                  </div>
                  <p className="text-[11px] text-[#4a5f7e]">
                    Subtotal {soles(p.subtotal_cents)} + Envío {p.shipping_cents ? soles(p.shipping_cents) : 'Gratis'} · {p.eta_text}
                  </p>
                  <p className="text-[11px] text-emerald-800 bg-emerald-50 rounded-xl p-2">
                    <strong>Por qué elegí esta opción:</strong> {p.reasoning}
                  </p>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void chooseProposal(p)}
                    className="w-full py-2.5 rounded-xl bg-[#00248b] text-white text-xs font-black cursor-pointer disabled:opacity-50"
                  >
                    Elegir y generar código 360 Pay
                  </button>
                </div>
              ))}
            </section>
          )}

          {/* Barra de entrada texto + voz */}
          <div className="p-3 rounded-2xl bg-white border border-[#e1e8f8] space-y-2">
            <input
              value={district}
              onChange={(e) => setDistrict(e.target.value)}
              placeholder="Tu distrito (opcional, ej. Miraflores, Surco)"
              className="w-full px-3 py-1.5 rounded-xl bg-[#f7f9ff] border border-[#e1e8f8] text-[11px]"
            />
            <div className="flex gap-2">
              <button
                type="button"
                onClick={startVoiceInput}
                aria-label="Dictar por voz"
                className={`px-3 py-2.5 rounded-xl border cursor-pointer ${listening ? 'bg-red-500 text-white border-red-500' : 'bg-[#eff3ff] text-[#00248b] border-[#d3dcf2]'}`}
              >
                <Mic size={16} />
              </button>
              <input
                value={inputText}
                onChange={(e) => setInputText(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && void sendMessage()}
                placeholder="Ej. Necesito una casaca denim…"
                className="flex-1 px-3 py-2.5 rounded-xl bg-[#f7f9ff] border border-[#d3dcf2] text-xs"
              />
              <button
                type="button"
                disabled={busy || inputText.trim().length < 2}
                onClick={() => void sendMessage()}
                className="px-4 py-2.5 rounded-xl bg-[#00248b] text-white text-xs font-black flex items-center gap-1 cursor-pointer disabled:opacity-50"
              >
                <Send size={14} />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── B4 · Pagar con 360 Pay (Modo A: «Apruébalo en tu banco») ─────────── */}
      {view === 'B4' && activePayOrder && (
        <section className="p-5 rounded-3xl bg-white border border-[#e1e8f8] space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-[10px] font-black uppercase text-[#1a3bb0]">Pago seguro · 360 Pay</p>
              <h2 className="text-base font-black text-[#0b2545]">Pedido {activePayOrder.id}</h2>
            </div>
            <span className={`px-2.5 py-1 rounded-full text-[10px] font-black ${['PAID', 'ACCEPTED', 'SHIPPED', 'DELIVERED'].includes(activePayOrder.status) ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-900'}`}>
              {ORDER_STATUS_LABEL[activePayOrder.status] || activePayOrder.status}
            </span>
          </div>

          {['PENDING', 'PENDING_PAYMENT'].includes(activePayOrder.status) && activePayOrder.payment ? (
            <>
              {activePayOrder.payment.instructions?.sandbox_label && (
                <span className="inline-block px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-900 text-[10px] font-black">
                  {activePayOrder.payment.instructions.sandbox_label}
                </span>
              )}
              <div className="p-4 rounded-2xl bg-[#eff3ff] border-2 border-dashed border-[#8fb0fa] text-center space-y-2">
                <p className="text-[11px] font-bold text-[#4a5f7e]">Código de pago 360 Pay</p>
                <p className="font-mono text-2xl font-black tracking-widest text-[#00248b]">{activePayOrder.payment.payment_code}</p>
                <div className="flex justify-center pt-1">
                  <div className="p-2 rounded-xl bg-white">
                    <QrCode value={activePayOrder.payment.qr_payload || activePayOrder.payment.payment_code} size={120} label={`QR 360 Pay ${activePayOrder.payment.payment_code}`} />
                  </div>
                </div>
                <p className="text-sm font-black text-[#0b2545]">{soles(activePayOrder.total_cents)}</p>
              </div>
              <ol className="text-xs text-[#4a5f7e] space-y-1 list-decimal pl-4">
                {(activePayOrder.payment.instructions?.steps || []).map((st, i) => <li key={i}>{st}</li>)}
              </ol>
              <div className={isSandbox ? 'grid grid-cols-2 gap-2' : ''}>
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard?.writeText(activePayOrder.payment!.payment_code);
                    toast.success('Código 360 Pay copiado');
                  }}
                  className="w-full py-2.5 rounded-xl bg-[#eff3ff] text-[#00248b] text-xs font-black flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <Copy size={14} /> Copiar código
                </button>
                {isSandbox && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void simulatePayB4(activePayOrder.id)}
                    className="py-2.5 rounded-xl bg-emerald-600 text-white text-xs font-black cursor-pointer disabled:opacity-50"
                  >
                    Simular pago (Prueba)
                  </button>
                )}
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await v3Api.cancelBuyerOrder(activePayOrder.id);
                    toast.info('Pedido cancelado y cupón 360 Pay anulado.');
                    await loadAll();
                    setView('B5');
                  } catch (e: any) {
                    toast.error(e?.message || 'No pudimos cancelar.');
                  } finally {
                    setBusy(false);
                  }
                }}
                className="w-full py-2 rounded-xl text-xs font-bold text-red-600 cursor-pointer"
              >
                Cancelar pedido antes de pagar
              </button>
            </>
          ) : (
            <div className="p-4 rounded-2xl bg-emerald-50 border border-emerald-200 space-y-2 text-center">
              <CheckCircle2 size={30} className="mx-auto text-emerald-600" />
              <p className="text-sm font-black text-emerald-900">¡Pago confirmado por 360 Pay!</p>
              {activePayOrder.delivery_code && (
                <div className="p-3 rounded-xl bg-white border border-emerald-200">
                  <p className="text-[10px] font-bold text-emerald-800 uppercase">Tu código de entrega</p>
                  <p className="font-mono text-2xl font-black tracking-widest text-emerald-700">{activePayOrder.delivery_code}</p>
                </div>
              )}
              {activePayOrder.boleta_number && <p className="text-xs font-bold text-emerald-800">Boleta electrónica: {activePayOrder.boleta_number}</p>}
              <button type="button" onClick={() => { setSelectedOrder(activePayOrder); setView('B5'); }} className="w-full py-2.5 rounded-xl bg-[#00248b] text-white text-xs font-black cursor-pointer">
                Ver detalle del pedido
              </button>
            </div>
          )}
        </section>
      )}

      {/* ── Mis pedidos & Detalle ── */}
      {view === 'B5' && (
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-black text-[#0b2545]">Mis pedidos ({orders.length})</h2>
            <button type="button" onClick={() => void loadAll()} className="p-2 rounded-xl bg-white border border-[#dbe3f6] text-[#1a3bb0] cursor-pointer">
              <RefreshCw size={14} />
            </button>
          </div>

          {selectedOrder ? (
            <section className="p-4 rounded-3xl bg-white border border-[#e1e8f8] space-y-3">
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-[10px] font-black uppercase text-[#1a3bb0]">Pedido {selectedOrder.id}</p>
                  <h3 className="text-sm font-black text-[#0b2545]">{selectedOrder.store_name || selectedOrder.store_slug}</h3>
                </div>
                <button type="button" onClick={() => setSelectedOrder(null)} className="text-xs font-bold text-[#1a3bb0] cursor-pointer">← Volver</button>
              </div>
              <p className="text-xs font-bold text-[#00248b]">{ORDER_STATUS_LABEL[selectedOrder.status] || selectedOrder.status}</p>
              <div className="text-xs space-y-1 p-3 rounded-2xl bg-[#f7f9ff]">
                {selectedOrder.items.map((it, i) => (
                  <div key={i} className="flex justify-between">
                    <span>{it.qty}x {it.name}</span>
                    <strong>{soles(it.price_cents * it.qty)}</strong>
                  </div>
                ))}
                <div className="flex justify-between pt-1 border-t border-[#e1e8f8] font-black">
                  <span>Total</span>
                  <span>{soles(selectedOrder.total_cents)}</span>
                </div>
              </div>

              {['PENDING', 'PENDING_PAYMENT'].includes(selectedOrder.status) && (
                <button
                  type="button"
                  onClick={() => { setActivePayOrder(selectedOrder); setView('B4'); }}
                  className="w-full py-2.5 rounded-xl bg-[#00248b] text-white text-xs font-black cursor-pointer"
                >
                  Ver código de pago 360 Pay
                </button>
              )}

              {selectedOrder.delivery_code && (
                <div className="p-3 rounded-2xl bg-emerald-50 border border-emerald-200 text-center">
                  <p className="text-[10px] font-bold text-emerald-800 uppercase">Código de entrega (muéstralo al recibir)</p>
                  <p className="font-mono text-2xl font-black tracking-widest text-emerald-700">{selectedOrder.delivery_code}</p>
                </div>
              )}

              {selectedOrder.boleta_number && (
                <p className="text-xs font-bold text-[#0b2545] flex items-center gap-1.5">
                  <FileText size={14} className="text-[#1a3bb0]" /> Boleta electrónica: {selectedOrder.boleta_number}
                </p>
              )}

              {['PAID', 'ACCEPTED', 'SHIPPED'].includes(selectedOrder.status) && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      await v3Api.confirmBuyerOrderDelivery(selectedOrder.id);
                      toast.success('¡Entrega confirmada! Ahora puedes valorar tu compra.');
                      await loadAll();
                    } catch (e: any) {
                      toast.error(e?.message || 'No pudimos confirmar la entrega.');
                    } finally {
                      setBusy(false);
                    }
                  }}
                  className="w-full py-2.5 rounded-xl bg-emerald-600 text-white text-xs font-black cursor-pointer"
                >
                  Confirmar que ya lo recibí
                </button>
              )}

              {/* Valoración que entrena al agente */}
              {['DELIVERED', 'FULFILLED'].includes(selectedOrder.status) && !selectedOrder.rating && (
                <div className="p-3 rounded-2xl bg-[#eff3ff] space-y-2">
                  <p className="text-xs font-black text-[#00248b] flex items-center gap-1.5"><Star size={14} /> Valora tu compra (tu agente aprende)</p>
                  <div className="flex gap-1.5">
                    {[1, 2, 3, 4, 5].map((n) => (
                      <button
                        key={n}
                        type="button"
                        onClick={() => setRateStars(n)}
                        className={`px-3 py-1.5 rounded-xl text-xs font-black cursor-pointer ${rateStars >= n ? 'bg-amber-400 text-white' : 'bg-white text-[#4a5f7e]'}`}
                      >
                        {n}★
                      </button>
                    ))}
                  </div>
                  <input
                    value={rateComment}
                    onChange={(e) => setRateComment(e.target.value)}
                    placeholder="¿Qué te gustó o qué debería evitar tu agente?"
                    className="w-full px-3 py-2 rounded-xl bg-white border border-[#d3dcf2] text-xs"
                  />
                  <button type="button" disabled={busy} onClick={() => void submitRating(selectedOrder.id)} className="w-full py-2 rounded-xl bg-[#00248b] text-white text-xs font-black cursor-pointer">
                    Guardar valoración
                  </button>
                </div>
              )}

              {selectedOrder.rating && (
                <p className="text-xs font-bold text-amber-700">Tu calificación: {selectedOrder.rating}★ {selectedOrder.rating_comment ? `· ${selectedOrder.rating_comment}` : ''}</p>
              )}

              {/* Solicitar devolución */}
              {['PAID', 'ACCEPTED', 'SHIPPED', 'DELIVERED', 'FULFILLED'].includes(selectedOrder.status) && !selectedOrder.refund && (
                <div className="space-y-2">
                  <button
                    type="button"
                    onClick={() => setShowRefundForm((v) => !v)}
                    className="text-xs font-bold text-red-600 flex items-center gap-1 cursor-pointer"
                  >
                    <RotateCcw size={13} /> Solicitar devolución
                  </button>
                  {showRefundForm && (
                    <div className="p-3 rounded-2xl bg-red-50 border border-red-200 space-y-2">
                      <input value={refundReason} onChange={(e) => setRefundReason(e.target.value)} placeholder="Motivo de devolución" className="w-full px-3 py-2 rounded-xl bg-white border border-red-200 text-xs" />
                      <input value={refundPhoto} onChange={(e) => setRefundPhoto(e.target.value)} placeholder="URL de foto de evidencia (opcional)" className="w-full px-3 py-2 rounded-xl bg-white border border-red-200 text-xs" />
                      <button type="button" disabled={busy} onClick={() => void submitRefund(selectedOrder.id)} className="w-full py-2 rounded-xl bg-red-600 text-white text-xs font-black cursor-pointer">
                        Enviar solicitud de devolución
                      </button>
                    </div>
                  )}
                </div>
              )}

              {selectedOrder.refund && (
                <div className="p-3 rounded-2xl bg-amber-50 border border-amber-200 text-xs text-amber-900">
                  <strong>Devolución ({selectedOrder.refund.status}):</strong> {selectedOrder.refund.reason}
                  {selectedOrder.refund.credit_note_number && <p className="font-bold text-emerald-800 mt-1">Nota de crédito: {selectedOrder.refund.credit_note_number}</p>}
                </div>
              )}
            </section>
          ) : orders.length === 0 ? (
            <div className="p-6 bg-white rounded-3xl border border-[#e1e8f8] text-center space-y-2">
              <Package size={24} className="mx-auto text-[#94a3b8]" />
              <p className="text-xs font-bold text-[#0b2545]">Todavía no tienes pedidos</p>
              <button type="button" onClick={() => setView('B2')} className="px-4 py-2 rounded-xl bg-[#00248b] text-white text-xs font-black cursor-pointer">
                Pedir algo a mi agente
              </button>
            </div>
          ) : (
            orders.map((ord) => (
              <button
                key={ord.id}
                type="button"
                onClick={() => setSelectedOrder(ord)}
                className="w-full p-3.5 rounded-3xl bg-white border border-[#e1e8f8] flex items-center justify-between text-left cursor-pointer"
              >
                <div className="min-w-0">
                  <p className="text-xs font-black text-[#0b2545] truncate">{ord.store_name || ord.store_slug}</p>
                  <p className="text-[10px] text-[#4a5f7e] truncate">{ord.items.map((i) => `${i.qty}x ${i.name}`).join(', ')}</p>
                  <p className="text-[10px] font-bold text-[#1a3bb0] mt-0.5">{ORDER_STATUS_LABEL[ord.status] || ord.status}</p>
                </div>
                <span className="text-sm font-black text-[#00248b] shrink-0">{soles(ord.total_cents)}</span>
              </button>
            ))
          )}
        </div>
      )}

      {/* ── B7 · Mi presupuesto y límites obligatorios (cambiar exige PIN) ──── */}
      {view === 'B7' && (
        <section className="p-4 rounded-3xl bg-white border border-[#e1e8f8] space-y-3">
          <div className="flex items-center gap-2">
            <Wallet size={18} className="text-[#1a3bb0]" />
            <div>
              <h2 className="text-sm font-black text-[#0b2545]">Límites de gasto y protección IA</h2>
              <p className="text-[11px] text-[#4a5f7e]">Barrera de seguridad e idempotencia para tu agente y MCP (360 Pay)</p>
            </div>
          </div>
          {limitsLocked && (
            <div className="p-3 rounded-2xl bg-amber-50 border border-amber-300 text-[11px] text-amber-950 font-semibold">
              Paso obligatorio: guarda tus límites con tu PIN para desbloquear tu agente de compras y conectores MCP.
            </div>
          )}
          <div className="grid grid-cols-2 gap-2.5">
            <div>
              <label className="text-[11px] font-bold text-[#4a5f7e]">Presupuesto mensual (S/)</label>
              <input type="number" min={10} value={monthlyPen} onChange={(e) => setMonthlyPen(e.target.value)} className="mt-1 w-full px-3 py-2.5 rounded-xl border border-[#d3dcf2] text-xs font-bold" />
            </div>
            <div>
              <label className="text-[11px] font-bold text-[#4a5f7e]">Máximo por compra (S/)</label>
              <input type="number" min={10} value={maxOrderPen} onChange={(e) => setMaxOrderPen(e.target.value)} className="mt-1 w-full px-3 py-2.5 rounded-xl border border-[#d3dcf2] text-xs font-bold" />
            </div>
          </div>
          <div>
            <label className="text-[11px] font-bold text-[#4a5f7e]">Tope diario (S/, opcional)</label>
            <input
              type="number"
              min={10}
              value={dailyPen}
              onChange={(e) => setDailyPen(e.target.value)}
              placeholder="Déjalo vacío si no deseas límite diario"
              className="mt-1 w-full px-3 py-2.5 rounded-xl border border-[#d3dcf2] text-xs font-bold"
            />
          </div>
          <div>
            <label className="text-[11px] font-bold text-[#4a5f7e] flex items-center gap-1"><KeyRound size={12} /> Confirma con tu PIN de 6 dígitos</label>
            <input
              type="password"
              inputMode="numeric"
              maxLength={6}
              value={budgetPin}
              onChange={(e) => setBudgetPin(e.target.value.replace(/\D/g, ''))}
              placeholder="••••••"
              className="mt-1 w-full px-3 py-2.5 rounded-xl bg-[#eff3ff] border border-[#b6ccfd] text-center font-mono tracking-[0.4em] font-black text-sm"
            />
            <p className="text-[10px] text-[#4a5f7e] mt-1">
              Ningún agente IA puede subir este límite ni emitir órdenes 360 Pay duplicadas o por encima de tu tope. Máximo {budget?.max_pending_orders ?? 3} órdenes pendientes simultáneas.
            </p>
          </div>
          <button type="button" disabled={busy || budgetPin.length !== 6} onClick={() => void saveBudgetB7()} className="w-full py-3 rounded-2xl bg-[#00248b] text-white text-xs font-black cursor-pointer disabled:opacity-50">
            {busy ? 'Guardando…' : limitsLocked ? 'Guardar límites y activar compras' : 'Guardar límites de gasto'}
          </button>
        </section>
      )}

      {/* ── B9 · BYO-Agent MCP (Claude / ChatGPT / Grok) + Mandatos AP2 360 Pay ── */}
      {view === 'B9' && (
        <div className="space-y-4">
          {limitsLocked && (
            <section className="p-4 rounded-3xl bg-amber-50 border-2 border-amber-400 space-y-2">
              <p className="text-xs font-black text-amber-950 flex items-center gap-1.5">
                <Lock size={14} /> Límites requeridos antes de conectar tu IA (MCP)
              </p>
              <p className="text-[11px] text-amber-900">
                Configura tu máximo por compra y presupuesto mensual para poder emitir llaves MCP y mandatos 360 Pay.
              </p>
              <button
                type="button"
                onClick={() => setView('B7')}
                className="w-full py-2 rounded-xl bg-[#00248b] text-white text-xs font-black cursor-pointer"
              >
                Configurar límites ahora
              </button>
            </section>
          )}
          {/* Panel 1: Conectar mi propia IA (BYO-Agent MCP) */}
          <section className="p-4 rounded-3xl bg-white border border-[#e1e8f8] space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <div className="w-10 h-10 rounded-2xl bg-[#eff3ff] text-[#00248b] flex items-center justify-center shrink-0">
                  <Cpu size={19} />
                </div>
                <div>
                  <span className="px-2 py-0.5 rounded-full bg-[#eff3ff] text-[#00248b] text-[10px] font-black uppercase tracking-wider">
                    BYO-Agent · MCP v5.0
                  </span>
                  <h2 className="text-sm font-black text-[#0b2545] mt-0.5">Conecta tu propia IA</h2>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void loadAll()}
                className="p-2 rounded-xl bg-[#f7f9ff] border border-[#dbe3f6] text-[#1a3bb0] cursor-pointer"
                aria-label="Actualizar conectores"
              >
                <RefreshCw size={14} />
              </button>
            </div>

            <p className="text-xs text-[#4a5f7e] leading-relaxed">
              Genera una llave personal <span className="font-mono font-bold text-[#00248b]">kbm_</span> para conectar{' '}
              <strong>Claude</strong>, <strong>ChatGPT</strong> o <strong>Grok</strong> al servidor MCP oficial de Kuota y comprar con tus preferencias y límites.
            </p>

            {mcpUrl && (
              <div className="p-2.5 rounded-2xl bg-[#f7f9ff] border border-[#dbe3f6] flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-[10px] font-bold uppercase text-[#4a5f7e]">Servidor MCP oficial</p>
                  <p className="font-mono text-[11px] font-bold text-[#00248b] truncate">{mcpUrl}</p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard?.writeText(mcpUrl).catch(() => {});
                    toast.success('URL MCP copiada');
                  }}
                  className="px-2.5 py-1.5 rounded-xl bg-white border border-[#dbe3f6] text-[#00248b] text-[11px] font-black flex items-center gap-1 shrink-0 cursor-pointer"
                >
                  <Copy size={12} /> Copiar
                </button>
              </div>
            )}

            {revealedToken && (
              <div className="p-3 rounded-2xl bg-emerald-50 border border-emerald-200 space-y-2">
                <p className="text-[11px] font-black text-emerald-900 flex items-center gap-1.5">
                  <CheckCircle2 size={14} /> Llave emitida (cópiala ahora, no se vuelve a mostrar)
                </p>
                <p className="font-mono text-[11px] break-all bg-white p-2 rounded-xl border border-emerald-200 text-[#0b2545] font-bold">
                  {revealedToken.token}
                </p>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard?.writeText(revealedToken.token).catch(() => {});
                      toast.success('Token MCP copiado');
                    }}
                    className="flex-1 py-2 rounded-xl bg-emerald-600 text-white text-[11px] font-black flex items-center justify-center gap-1 cursor-pointer"
                  >
                    <Copy size={12} /> Copiar token
                  </button>
                  <button
                    type="button"
                    onClick={() => setRevealedToken(null)}
                    className="px-3 py-2 rounded-xl bg-white border border-emerald-300 text-emerald-900 text-[11px] font-bold cursor-pointer"
                  >
                    Ocultar
                  </button>
                </div>
              </div>
            )}

            <div className="space-y-2 pt-1">
              <div className="flex gap-1.5 flex-wrap">
                {['Claude Desktop', 'ChatGPT', 'Grok'].map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => setNewClientName(preset)}
                    className={`px-2.5 py-1 rounded-full text-[10px] font-black border cursor-pointer ${
                      newClientName === preset
                        ? 'bg-[#00248b] text-white border-[#00248b]'
                        : 'bg-[#f7f9ff] text-[#4a5f7e] border-[#dbe3f6]'
                    }`}
                  >
                    {preset}
                  </button>
                ))}
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="text-[10px] font-bold text-[#4a5f7e]">Nombre del agente</label>
                  <input
                    value={newClientName}
                    onChange={(e) => setNewClientName(e.target.value)}
                    placeholder="Ej. Claude Desktop"
                    className="mt-1 w-full px-3 py-2 rounded-xl border border-[#d3dcf2] text-xs font-bold text-[#0b2545]"
                  />
                </div>
                <div>
                  <label className="text-[10px] font-bold text-[#4a5f7e] flex items-center gap-1">
                    <KeyRound size={11} /> PIN (6 dígitos)
                  </label>
                  <input
                    type="password"
                    inputMode="numeric"
                    maxLength={6}
                    value={mcpPin}
                    onChange={(e) => setMcpPin(e.target.value.replace(/\D/g, ''))}
                    placeholder="••••••"
                    className="mt-1 w-full px-3 py-2 rounded-xl bg-[#eff3ff] border border-[#b6ccfd] text-center font-mono tracking-[0.3em] font-black text-xs"
                  />
                </div>
              </div>
              <button
                type="button"
                disabled={busy || limitsLocked || mcpPin.length !== 6}
                onClick={() => void createMcpConnector()}
                className="w-full py-2.5 rounded-2xl bg-[#00248b] text-white text-xs font-black flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <Plus size={14} /> Generar conector MCP
              </button>
            </div>

            {mcpConnectors.length > 0 && (
              <div className="space-y-1.5 pt-2 border-t border-[#e1e8f8]">
                <p className="text-[10px] font-black uppercase text-[#4a5f7e]">Mis conectores ({mcpConnectors.length})</p>
                {mcpConnectors.map((c) => (
                  <div key={c.id} className="p-2.5 rounded-2xl bg-[#f7f9ff] border border-[#e1e8f8] flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-xs font-black text-[#0b2545] truncate">{c.client_name}</p>
                      <p className="font-mono text-[10px] text-[#4a5f7e]">
                        {c.token_prefix} ·{' '}
                        <span className={c.status === 'ACTIVE' ? 'text-emerald-700 font-bold' : 'text-red-600 font-bold'}>
                          {c.status === 'ACTIVE' ? 'ACTIVO' : 'REVOCADO'}
                        </span>
                      </p>
                    </div>
                    {c.status === 'ACTIVE' && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void revokeMcpConnector(c.id)}
                        className="px-2.5 py-1.5 rounded-xl bg-white border border-red-200 text-red-600 text-[10px] font-black flex items-center gap-1 cursor-pointer shrink-0"
                      >
                        <Trash2 size={11} /> Revocar
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Panel 2: Mandatos Delegados AP2 firmados criptográficamente */}
          <section className="p-4 rounded-3xl bg-white border border-[#e1e8f8] space-y-3">
            <div className="flex items-center gap-2.5">
              <div className="w-10 h-10 rounded-2xl bg-[#eff3ff] text-[#1a3bb0] flex items-center justify-center shrink-0">
                <CreditCard size={19} />
              </div>
              <div>
                <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-900 text-[10px] font-black uppercase tracking-wider">
                  Protocolo AP2 · Firma HMAC
                </span>
                <h2 className="text-sm font-black text-[#0b2545] mt-0.5">Mandatos de pago delegados</h2>
              </div>
            </div>

            <p className="text-xs text-[#4a5f7e] leading-relaxed">
              Autoriza a tu agente (Claude, ChatGPT o Grok) a generar órdenes de pago <strong>360 Pay</strong> dentro de un tope estricto por pedido y por mes. Sin recargar saldo: pagas cada orden directo en tu banco o Yape, y revocas en 1 toque.
            </p>

            <div className="space-y-2">
              <div>
                <label className="text-[10px] font-bold text-[#4a5f7e]">Etiqueta del mandato</label>
                <input
                  value={mandateLabel}
                  onChange={(e) => setMandateLabel(e.target.value)}
                  placeholder="Ej. Almuerzos y bodega"
                  className="mt-1 w-full px-3 py-2 rounded-xl border border-[#d3dcf2] text-xs font-bold text-[#0b2545]"
                />
              </div>
              <div className="grid grid-cols-3 gap-2">
                <div>
                  <label className="text-[10px] font-bold text-[#4a5f7e]">Tope/compra (S/)</label>
                  <input
                    type="number"
                    min={5}
                    value={mandateMaxPen}
                    onChange={(e) => setMandateMaxPen(e.target.value)}
                    className="mt-1 w-full px-2.5 py-2 rounded-xl border border-[#d3dcf2] text-xs font-bold text-[#0b2545]"
                  />
                </div>
                <div>
                  <label className="text-[10px] font-bold text-[#4a5f7e]">Tope/mes (S/)</label>
                  <input
                    type="number"
                    min={10}
                    value={mandateMonthPen}
                    onChange={(e) => setMandateMonthPen(e.target.value)}
                    className="mt-1 w-full px-2.5 py-2 rounded-xl border border-[#d3dcf2] text-xs font-bold text-[#0b2545]"
                  />
                </div>
                <div>
                  <label className="text-[10px] font-bold text-[#4a5f7e]">PIN (6 díg.)</label>
                  <input
                    type="password"
                    inputMode="numeric"
                    maxLength={6}
                    value={mandatePin}
                    onChange={(e) => setMandatePin(e.target.value.replace(/\D/g, ''))}
                    placeholder="••••••"
                    className="mt-1 w-full px-2 py-2 rounded-xl bg-[#eff3ff] border border-[#b6ccfd] text-center font-mono tracking-[0.2em] font-black text-xs"
                  />
                </div>
              </div>
              <button
                type="button"
                disabled={busy || limitsLocked || mandatePin.length !== 6}
                onClick={() => void createAp2Mandate()}
                className="w-full py-2.5 rounded-2xl bg-[#00248b] text-white text-xs font-black flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <ShieldCheck size={14} /> Firmar mandato AP2 (360 Pay)
              </button>
            </div>

            {mandates.length > 0 && (
              <div className="space-y-2 pt-2 border-t border-[#e1e8f8]">
                <p className="text-[10px] font-black uppercase text-[#4a5f7e]">Mandatos firmados ({mandates.length})</p>
                {mandates.map((m) => {
                  const pct = m.monthly_limit_cents > 0 ? Math.min(100, Math.round((m.spent_this_month_cents / m.monthly_limit_cents) * 100)) : 0;
                  return (
                    <div key={m.id} className="p-3 rounded-2xl bg-[#f7f9ff] border border-[#e1e8f8] space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="text-xs font-black text-[#0b2545] truncate">{m.label}</p>
                          <p className="text-[10px] text-[#4a5f7e]">
                            Máx. {soles(m.max_per_order_cents)}/pedido · {soles(m.remaining_monthly_cents)} disp. de {soles(m.monthly_limit_cents)}/mes
                          </p>
                          <p className="font-mono text-[10px] text-[#1a3bb0] mt-0.5">
                            {m.id} · sig:{m.signature_fingerprint}… ·{' '}
                            <span className={m.status === 'ACTIVE' ? 'text-emerald-700 font-bold' : 'text-red-600 font-bold'}>
                              {m.status === 'ACTIVE' ? 'ACTIVO' : m.status}
                            </span>
                          </p>
                        </div>
                        {m.status === 'ACTIVE' && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void revokeAp2Mandate(m.id)}
                            className="px-2.5 py-1.5 rounded-xl bg-white border border-red-200 text-red-600 text-[10px] font-black cursor-pointer shrink-0"
                          >
                            Revocar
                          </button>
                        )}
                      </div>
                      <div className="w-full h-1.5 rounded-full bg-[#dbe3f6] overflow-hidden">
                        <div className="h-full bg-[#00248b] rounded-full transition-all" style={{ width: `${pct}%` }} />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="p-3 rounded-2xl bg-[#f7f9ff] text-[11px] text-[#4a5f7e] flex items-center gap-2">
              <Lock size={14} className="text-[#1a3bb0] shrink-0" />
              <span>¿Necesitas ayuda configurando Claude o ChatGPT? Escríbenos por WhatsApp ({supportDisplay()}).</span>
            </div>
          </section>
        </div>
      )}
    </div>
  );
};
