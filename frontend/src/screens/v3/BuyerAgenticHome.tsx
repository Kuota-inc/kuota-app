// Fase 3b · App del Comprador (B1–B7 y B9 · ACTPRD 30-nov-2026):
//   B1 Inicio (Presupuesto autorizado del mes sin custodia, pedidos en curso, Pedir algo, recompra)
//   B2 Chat con mi agente (texto o voz + continuar hilo en WhatsApp)
//   B3 Propuestas (1 a 3 opciones con comercio, envío, total, ETA y explicación + Elegir)
//   B4 Pagar (Modo A · 360 Pay: código de pago + QR + vencimiento + polling automático)
//   B5 Mis pedidos & B6 Detalle (código de entrega, boleta, valorar 1-5★ y pedir devolución)
//   B7 Mi presupuesto (mensual + máximo por compra · cambiar pide PIN)
//   B9 Pago automático (Modo B · Fase 3c al sumar segundo proveedor)
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { m, AnimatePresence, useReducedMotion } from 'framer-motion';
import { API_ORIGIN } from '../../api/client';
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
import { HelpFab } from '../../components/HelpFab';
import { hasSupportWhatsApp, supportDisplay, whatsappLink } from '../../config/support';
import { hasBuyerPendingPaymentDetails, isBuyerOrderPaymentConfirmed, isBuyerOrderPaymentFailed, startBuyerOrderPaymentPolling } from '../../lib/buyerPaymentPolling';
import {
  CheckCircle2,
  Copy,
  Cpu,
  CreditCard,
  ExternalLink,
  FileAudio,
  FileText,
  KeyRound,
  Loader2,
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
  Square,
  Star,
  Store,
  Trash2,
  Wallet,
  X
} from 'lucide-react';

interface BuyerAgenticHomeProps {
  buyerName: string;
  savedPreferencesCount?: number;
  hasCommerceAccount?: boolean;
  onSwitchToCommerce?: () => void;
  onOpenPrefs: () => void;
  onOpenNetwork?: () => void;
  agentShortcut?: { storeSlug: string; storeName: string; prompt?: string } | null;
  onConsumeAgentShortcut?: () => void;
  directPayOrder?: StoreOrder | null;
  onConsumeDirectPayOrder?: () => void;
  openLimitsShortcut?: boolean;
  onConsumeLimitsShortcut?: () => void;
  onOpenTour?: () => void;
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
  savedPreferencesCount,
  hasCommerceAccount = false,
  onSwitchToCommerce,
  onOpenPrefs,
  onOpenNetwork,
  agentShortcut = null,
  onConsumeAgentShortcut,
  directPayOrder = null,
  onConsumeDirectPayOrder,
  openLimitsShortcut = false,
  onConsumeLimitsShortcut,
  onOpenTour
}) => {
  const toast = useToast();
  const [view, setView] = useState<BuyerSubView>(() =>
    directPayOrder ? 'B4' : openLimitsShortcut ? 'B7' : agentShortcut ? 'B2' : 'B1'
  );
  const [budget, setBudget] = useState<BuyerBudgetSummary | null>(null);
  const [messages, setMessages] = useState<BuyerAgentChatMessage[]>([]);
  const [proposals, setProposals] = useState<BuyerAgentProposal[]>([]);
  const [orders, setOrders] = useState<StoreOrder[]>([]);
  const [activePayOrder, setActivePayOrder] = useState<StoreOrder | null>(() => directPayOrder);
  const [selectedOrder, setSelectedOrder] = useState<StoreOrder | null>(null);
  const [busy, setBusy] = useState(false);

  // B2 Chat Conversacional IA + Grabadora Real de Notas de Voz + Subida de Audios
  const reduced = useReducedMotion();
  const [inputText, setInputText] = useState(() => agentShortcut?.prompt ?? '');
  const [district, setDistrict] = useState('');
  const [deliveryAddr, setDeliveryAddr] = useState('');
  const [targetStore, setTargetStore] = useState<{ slug: string; name: string } | null>(() =>
    agentShortcut ? { slug: agentShortcut.storeSlug, name: agentShortcut.storeName } : null
  );
  const [suggestedReplies, setSuggestedReplies] = useState<string[]>([
    '¿Qué tiendas hay disponibles?',
    'Recomiéndame algo hoy',
    '¿Cuánto cupo me queda?'
  ]);
  const [isRecordingVoice, setIsRecordingVoice] = useState(false);
  const [recordingSec, setRecordingSec] = useState(0);
  const [voiceUploading, setVoiceUploading] = useState(false);
  const [waveBars, setWaveBars] = useState<number[]>([22, 36, 54, 30, 68, 42, 26, 58, 44, 32, 62, 28]);

  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const audioFileInputRef = useRef<HTMLInputElement | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const recordStartTsRef = useRef<number>(0);
  const recordDiscardRef = useRef<boolean>(false);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const rafWaveRef = useRef<number | null>(null);
  const timerIntervalRef = useRef<number | null>(null);

  // B6 Valoración y Devolución
  const [rateStars, setRateStars] = useState(5);
  const [rateComment, setRateComment] = useState('');
  const [refundReason, setRefundReason] = useState('');
  const [refundPhoto, setRefundPhoto] = useState('');
  const [showRefundForm, setShowRefundForm] = useState(false);

  // B7 Presupuesto (protegido con PIN · Fase 1 obligatorio con tope diario opcional + preferencias básicas)
  const [monthlyPen, setMonthlyPen] = useState('600');
  const [maxOrderPen, setMaxOrderPen] = useState('150');
  const [dailyPen, setDailyPen] = useState('');
  const [quickCategories, setQuickCategories] = useState<string[]>(['Ropa y moda', 'Bodega y alimentos']);
  const [budgetPin, setBudgetPin] = useState('');

  // B9 BYO-Agent MCP (Claude / ChatGPT / Grok) + Mandatos Delegados AP2
  const [mcpUrl, setMcpUrl] = useState('');
  const [mcpBuyerOauthUrl, setMcpBuyerOauthUrl] = useState('https://kuota.pro/mcp/buyer');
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
  const [newClientName, setNewClientName] = useState('Claude.ai');
  const [mcpPin, setMcpPin] = useState('');
  const [revealedToken, setRevealedToken] = useState<{
    token: string;
    mcp_server_url: string;
    mcp_direct_url: string;
    header: string;
  } | null>(null);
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
        if (mcpRes.mcp_buyer_oauth_url) setMcpBuyerOauthUrl(mcpRes.mcp_buyer_oauth_url);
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
    return () => clearTimeout(t);
  }, [loadAll]);

  // Aplicar y limpiar atajo desde la Red de Comercios (chat o pago directo 360 Pay)
  useEffect(() => {
    if (!agentShortcut) return;
    const t = window.setTimeout(() => {
      setTargetStore({ slug: agentShortcut.storeSlug, name: agentShortcut.storeName });
      if (agentShortcut.prompt) setInputText(agentShortcut.prompt);
      setView('B2');
      onConsumeAgentShortcut?.();
    }, 0);
    return () => window.clearTimeout(t);
  }, [agentShortcut, onConsumeAgentShortcut]);

  useEffect(() => {
    if (!directPayOrder) return;
    const t = window.setTimeout(() => {
      setActivePayOrder(directPayOrder);
      setView('B4');
      void loadAll();
      onConsumeDirectPayOrder?.();
    }, 0);
    return () => window.clearTimeout(t);
  }, [directPayOrder, onConsumeDirectPayOrder, loadAll]);

  useEffect(() => {
    if (!openLimitsShortcut) return;
    const t = window.setTimeout(() => {
      setView('B7');
      onConsumeLimitsShortcut?.();
    }, 0);
    return () => window.clearTimeout(t);
  }, [openLimitsShortcut, onConsumeLimitsShortcut]);

  // Auto-scroll suave al último mensaje en el hilo del Agente IA
  useEffect(() => {
    if (view !== 'B2') return;
    const t = window.setTimeout(() => {
      chatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }, 80);
    return () => window.clearTimeout(t);
  }, [view, messages.length, busy, voiceUploading]);

  const teardownRecordingHardware = useCallback(() => {
    if (rafWaveRef.current !== null) {
      window.cancelAnimationFrame(rafWaveRef.current);
      rafWaveRef.current = null;
    }
    if (timerIntervalRef.current !== null) {
      window.clearInterval(timerIntervalRef.current);
      timerIntervalRef.current = null;
    }
    if (audioCtxRef.current) {
      audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((tr) => tr.stop());
      mediaStreamRef.current = null;
    }
    mediaRecorderRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      teardownRecordingHardware();
    };
  }, [teardownRecordingHardware]);

  // B4 · Polling automático cada 4 s mientras el pedido esté pendiente de pago en 360 Pay
  useEffect(
    () => startBuyerOrderPaymentPolling(view, activePayOrder?.status || '', loadAll),
    [view, activePayOrder?.status, loadAll]
  );

  const sendMessage = async (textOverride?: string, channel: 'APP' | 'VOICE' = 'APP') => {
    if (budget && budget.limits_configured === false) {
      toast.info('Define primero tus límites de gasto con tu PIN para activar tu agente.');
      setView('B7');
      return;
    }
    const body = (textOverride ?? inputText).trim();
    if (body.length < 2 || busy || voiceUploading) return;
    setBusy(true);
    setView('B2');
    try {
      const res = await v3Api.sendBuyerAgentMessage(body, channel, district.trim() || undefined, targetStore?.slug);
      setInputText('');
      if (Array.isArray(res.suggested_replies) && res.suggested_replies.length > 0) {
        setSuggestedReplies(res.suggested_replies);
      }
      await loadAll();
      if (res.proposals.length > 0) {
        toast.success(`Rocki encontró ${res.proposals.length} ${res.proposals.length === 1 ? 'opción' : 'opciones'} dentro de tu tope.`);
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

  const uploadVoiceBlob = useCallback(
    async (blob: Blob, durationMs?: number) => {
      if (budget && budget.limits_configured === false) {
        toast.info('Define primero tus límites de gasto con tu PIN para usar notas de voz.');
        setView('B7');
        return;
      }
      if (blob.size < 40) {
        toast.error('La nota de voz está vacía o fue demasiado corta.');
        return;
      }
      if (blob.size > 1_900_000) {
        toast.error('El archivo de audio supera 1.9 MB. Envía una nota de voz más breve.');
        return;
      }
      setVoiceUploading(true);
      setView('B2');
      try {
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ''));
          reader.onerror = () => reject(new Error('No se pudo leer el archivo de audio.'));
          reader.readAsDataURL(blob);
        });
        const res = await v3Api.sendBuyerAgentVoice({
          audio_base64: dataUrl,
          mime_type: blob.type || undefined,
          duration_ms: durationMs,
          district: district.trim() || undefined,
          store_slug: targetStore?.slug
        });
        if (Array.isArray(res.suggested_replies) && res.suggested_replies.length > 0) {
          setSuggestedReplies(res.suggested_replies);
        }
        await loadAll();
        if (res.proposals.length > 0) {
          toast.success(`Voz entendida: ${res.proposals.length} ${res.proposals.length === 1 ? 'propuesta lista' : 'propuestas listas'}.`);
        } else {
          toast.success('Nota de voz procesada por tu Agente IA.');
        }
      } catch (e: any) {
        if (e?.code === 'BUYER_LIMITS_REQUIRED') {
          setView('B7');
        }
        toast.error(e?.message || 'No pudimos procesar el audio de voz.');
      } finally {
        setVoiceUploading(false);
      }
    },
    [budget, district, targetStore, loadAll, toast]
  );

  const handleAudioFilePicked = (ev: React.ChangeEvent<HTMLInputElement>) => {
    const file = ev.target.files?.[0];
    ev.target.value = '';
    if (!file) return;
    void uploadVoiceBlob(file);
  };

  const startVoiceRecording = async () => {
    if (budget && budget.limits_configured === false) {
      toast.info('Define primero tus límites de gasto con tu PIN para activar tu agente.');
      setView('B7');
      return;
    }
    if (busy || voiceUploading || isRecordingVoice) return;
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      // Fallback directo al selector de archivos/grabadora nativa del teléfono
      audioFileInputRef.current?.click();
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        }
      });
      mediaStreamRef.current = stream;
      const preferredMimes = [
        'audio/webm;codecs=opus',
        'audio/webm',
        'audio/mp4',
        'audio/ogg;codecs=opus',
        'audio/ogg'
      ];
      const supportedMime = preferredMimes.find((mt) => {
        try {
          return MediaRecorder.isTypeSupported(mt);
        } catch {
          return false;
        }
      });
      const recorder = supportedMime ? new MediaRecorder(stream, { mimeType: supportedMime }) : new MediaRecorder(stream);
      mediaRecorderRef.current = recorder;
      audioChunksRef.current = [];
      recordDiscardRef.current = false;
      recordStartTsRef.current = Date.now();
      setRecordingSec(0);
      setIsRecordingVoice(true);

      // Onda de voz en vivo con Web Audio AnalyserNode
      try {
        const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
        if (AudioCtx) {
          const ctx = new AudioCtx();
          audioCtxRef.current = ctx;
          const source = ctx.createMediaStreamSource(stream);
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 64;
          source.connect(analyser);
          const dataArr = new Uint8Array(analyser.frequencyBinCount);
          const tickWave = () => {
            if (!audioCtxRef.current) return;
            analyser.getByteFrequencyData(dataArr);
            const bars: number[] = [];
            for (let i = 0; i < 12; i++) {
              const val = dataArr[i + 1] ?? 0;
              bars.push(Math.max(16, Math.min(96, Math.round((val / 255) * 92) + 14)));
            }
            setWaveBars(bars);
            rafWaveRef.current = window.requestAnimationFrame(tickWave);
          };
          rafWaveRef.current = window.requestAnimationFrame(tickWave);
        }
      } catch {
        /* visualización estática de respaldo */
      }

      timerIntervalRef.current = window.setInterval(() => {
        const elapsed = Math.floor((Date.now() - recordStartTsRef.current) / 1000);
        setRecordingSec(elapsed);
        if (elapsed >= 60 && mediaRecorderRef.current?.state === 'recording') {
          mediaRecorderRef.current.stop();
        }
      }, 300);

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          audioChunksRef.current.push(ev.data);
        }
      };

      recorder.onstop = () => {
        const discarded = recordDiscardRef.current;
        const durationMs = Date.now() - recordStartTsRef.current;
        const mime = recorder.mimeType || supportedMime || 'audio/webm';
        const chunks = [...audioChunksRef.current];
        audioChunksRef.current = [];
        setIsRecordingVoice(false);
        teardownRecordingHardware();
        if (!discarded && chunks.length > 0) {
          const blob = new Blob(chunks, { type: mime });
          void uploadVoiceBlob(blob, durationMs);
        }
      };

      recorder.start(200);
    } catch {
      teardownRecordingHardware();
      setIsRecordingVoice(false);
      toast.info('Permite el micrófono o selecciona un archivo de audio para enviarlo a tu agente.');
      audioFileInputRef.current?.click();
    }
  };

  const finishVoiceRecording = (discard: boolean) => {
    recordDiscardRef.current = discard;
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    } else {
      setIsRecordingVoice(false);
      teardownRecordingHardware();
    }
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
      if (limitsLocked && quickCategories.length > 0) {
        await v2Api
          .updateBuyerPreferences({
            categories: quickCategories,
            brands_or_tastes: '',
            restrictions: '',
            frequency: 'WEEKLY'
          })
          .catch(() => {});
      }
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
      const originBase = (res.mcp_buyer_oauth_url || res.mcp_server_url || 'https://kuota.pro/api/v1/mcp').replace(/\/(api\/v1\/mcp|mcp\/buyer)\/?$/, '');
      setRevealedToken({
        token: res.token,
        mcp_server_url: res.mcp_server_url,
        mcp_direct_url: res.mcp_direct_url || `${originBase}/mcp/c/${res.token}`,
        header: res.header
      });
      setMcpPin('');
      toast.success('Conector MCP listo. Copia tu enlace directo de 1 clic.');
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
    <div className="flex-1 p-4 space-y-4 bg-[#E6EDFD] overflow-y-auto pb-8">
      {/* Cabecera y navegación rápida B1–B7 / B9 */}
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <img src="/brand/LogoKuota_.png" alt="Kuota" className="w-9 h-9 rounded-full shrink-0 object-contain" />
            <div className="min-w-0">
              <p className="text-xs font-medium text-[#4A5F7E] truncate">Modo comprador</p>
              <h1 className="font-display text-xl font-bold text-[#0B2545] tracking-[-0.02em] truncate">
                Hola, {buyerName.split(' ')[0]}
              </h1>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <HelpFab screenName="Compras IA" onStartTour={onOpenTour} inline />
            {hasCommerceAccount && onSwitchToCommerce && (
              <button
                type="button"
                onClick={onSwitchToCommerce}
                className="min-h-[40px] px-3.5 py-2 rounded-full bg-[#FFFEFF] border border-[#AFC5F6] text-[#0B2545] text-xs font-semibold cursor-pointer active:scale-95 transition shrink-0"
              >
                Comercio
              </button>
            )}
          </div>
        </div>

        <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Secciones de compras">
          {(
            [
              { id: 'B1', label: 'Inicio' },
              { id: 'B2', label: `Rocki IA${openProposals.length ? ` (${openProposals.length})` : ''}` },
              { id: 'B5', label: `Pedidos${orders.length ? ` (${orders.length})` : ''}` },
              { id: 'B7', label: 'Límites' },
              { id: 'B9', label: 'Apps IA' }
            ] as const
          ).map((t) => {
            const selected = view === t.id || (view === 'B4' && t.id === 'B5');
            return (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => setView(t.id)}
                className={`min-h-[34px] px-3 py-1.5 rounded-full text-xs font-semibold whitespace-nowrap cursor-pointer transition ${
                  selected
                    ? 'bg-[#1A3BB0] text-white'
                    : 'bg-[#FFFEFF] text-[#4A5F7E] border border-[#AFC5F6]/70'
                }`}
              >
                {t.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* ── B1 · Inicio del Comprador ─────────────────────────────────────────── */}
      {view === 'B1' && (
        <>
          {/* Hard-Gate Fase 1: límites obligatorios antes de comprar o emitir órdenes 360 Pay */}
          {limitsLocked && (
            <section className="p-4 rounded-[24px] kuota-card-soft space-y-3">
              <div className="flex items-start gap-3">
                <div className="w-10 h-10 rounded-full bg-[#0B2545] text-[#FFFEFF] flex items-center justify-center shrink-0">
                  <Lock size={18} />
                </div>
                <div className="min-w-0">
                  <p className="font-display text-sm font-semibold text-[#0B2545]">Fija tus límites antes de comprar</p>
                  <p className="text-xs text-[#4A5F7E] mt-0.5 leading-snug">
                    Protege tu cuenta definiendo tope por compra y presupuesto mensual con PIN.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setView('B7')}
                className="w-full h-12 rounded-full lg-btn-primary text-sm font-semibold cursor-pointer"
              >
                Fijar límites con PIN
              </button>
            </section>
          )}

          <section className="p-5 rounded-[28px] lg-hero-sapphire text-white space-y-3.5">
            <div className="relative z-10 flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-[#AFC5F6]">Disponible este mes</span>
              <button
                type="button"
                onClick={() => setView('B7')}
                className="min-h-[34px] px-3.5 py-1 rounded-full bg-white/14 text-xs font-semibold text-white cursor-pointer"
              >
                {limitsLocked ? 'Configurar' : 'Ajustar tope'}
              </button>
            </div>
            <div className="relative z-10">
              <p className="font-display text-[36px] leading-none font-bold tracking-[-0.03em] tabular-nums">
                {soles(budget?.remaining_month_cents ?? 0)}
              </p>
              <p className="text-xs text-[#E6EDFD]/90 mt-2 tabular-nums">
                Gastado {soles(budget?.spent_this_month_cents ?? 0)} de {soles(budget?.monthly_cents ?? 0)} · Máx. {soles(budget?.per_order_max_cents ?? 0)} por compra
              </p>
              {budget?.daily_cents ? (
                <p className="text-xs text-[#AFC5F6] mt-1 tabular-nums">
                  Hoy disponible: {soles(budget.remaining_today_cents ?? budget.daily_cents)} de {soles(budget.daily_cents)}
                </p>
              ) : null}
              {(budget?.pending_orders_count ?? 0) > 0 && (
                <p className="text-xs text-[#E6EDFD] mt-1 tabular-nums">
                  {budget?.pending_orders_count}/{budget?.max_pending_orders ?? 3} pendientes · {soles(budget?.pending_orders_cents ?? 0)}
                </p>
              )}
            </div>
            <div className="relative z-10 w-full h-2 rounded-full bg-white/20 overflow-hidden">
              <div className="h-full bg-[#FFFEFF] rounded-full transition-all" style={{ width: `${usedPct}%` }} />
            </div>
          </section>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <button
            type="button"
            onClick={() => setView(limitsLocked ? 'B7' : 'B2')}
            className="w-full p-4 rounded-[24px] kuota-card flex items-center justify-between gap-3 text-left cursor-pointer active:scale-[0.99] transition"
          >
            <div className="flex items-center gap-3 min-w-0">
              {limitsLocked ? (
                <div className="w-12 h-12 rounded-full bg-[#E6EDFD] text-[#0B2545] flex items-center justify-center shrink-0">
                  <Lock size={20} />
                </div>
              ) : (
                <img
                  src="/brand/rocki-agente.png"
                  alt="Mi agente"
                  className="w-12 h-12 rounded-[16px] object-contain shrink-0 bg-[#E6EDFD] p-1"
                />
              )}
              <div className="min-w-0">
                <p className="font-display text-sm font-semibold text-[#0B2545]">
                  {limitsLocked ? 'Activa a Rocki con tus topes' : 'Pedir a Rocki'}
                </p>
                <p className="text-xs text-[#4A5F7E] line-clamp-2 leading-snug">
                  {limitsLocked ? 'Elige cuánto gastar al mes' : 'Pide por texto o voz y paga seguro'}
                </p>
              </div>
            </div>
            <span className="px-3.5 py-2 rounded-full bg-[#1A3BB0] text-white text-xs font-semibold shrink-0">
              {limitsLocked ? 'Fijar' : 'Pedir'}
            </span>
          </button>

          {/* Acceso directo a Tiendas verificadas */}
          {onOpenNetwork && (
            <button
              type="button"
              onClick={onOpenNetwork}
              className="w-full p-4 rounded-[24px] kuota-card-soft flex items-center justify-between gap-3 text-left cursor-pointer active:scale-[0.99] transition"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-11 h-11 rounded-full bg-[#FFFEFF] text-[#1A3BB0] flex items-center justify-center shrink-0">
                  <Store size={20} />
                </div>
                <div className="min-w-0">
                  <p className="font-display text-sm font-semibold text-[#0B2545]">Explorar tiendas</p>
                  <p className="text-xs text-[#4A5F7E] line-clamp-2 leading-snug">Elige productos, entrega y paga fácil</p>
                </div>
              </div>
              <span className="px-3.5 py-2 rounded-full bg-[#FFFEFF] text-[#0B2545] text-xs font-semibold shrink-0">
                Ver
              </span>
            </button>
          )}
          </div>

          {/* Pedidos en curso */}
          {activeOrders.length > 0 && (
            <section className="p-4 rounded-[24px] kuota-card space-y-2.5">
              <div className="flex items-center justify-between">
                <h2 className="font-display text-[13px] font-semibold text-[#4A5F7E]">Pedidos en curso ({activeOrders.length})</h2>
                <button type="button" onClick={() => setView('B5')} className="text-xs font-semibold text-[#1A3BB0] cursor-pointer">
                  Ver todos
                </button>
              </div>
              <div className="divide-y divide-[#AFC5F6]/35">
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
                    className="w-full py-2.5 flex items-center justify-between text-left cursor-pointer"
                  >
                    <div className="min-w-0">
                      <p className="font-display text-sm font-semibold text-[#0B2545] truncate">{ord.store_name || ord.store_slug}</p>
                      <p className="text-xs text-[#1A3BB0]">{ORDER_STATUS_LABEL[ord.status] || ord.status}</p>
                    </div>
                    <span className="font-display text-sm font-bold text-[#0B2545] shrink-0 tabular-nums">{soles(ord.total_cents)}</span>
                  </button>
                ))}
              </div>
            </section>
          )}

          {/* Sugerencias de recompra */}
          <section className="p-4 rounded-[24px] kuota-card space-y-2.5">
            <h2 className="font-display text-[13px] font-semibold text-[#4A5F7E]">Pedir rápido</h2>
            <div className="flex flex-wrap gap-2">
              {(orders.length > 0 && orders[0].items?.[0]
                ? [`Repetir ${orders[0].items[0].name}`, 'Casaca denim premium', 'Polo algodón pima']
                : ['Busco casaca denim', 'Polo de algodón', 'Disponibles hoy']
              ).map((sug) => (
                <button
                  key={sug}
                  type="button"
                  onClick={() => void sendMessage(sug)}
                  className="px-3.5 py-2 rounded-full bg-[#E6EDFD] text-[#0B2545] text-xs font-semibold cursor-pointer active:scale-95 transition"
                >
                  {sug}
                </button>
              ))}
            </div>
          </section>

          <button
            type="button"
            onClick={onOpenPrefs}
            className="w-full p-4 rounded-[24px] kuota-card flex items-center justify-between text-left cursor-pointer active:scale-[0.99] transition"
          >
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-full bg-[#E6EDFD] text-[#0B2545] flex items-center justify-center shrink-0">
                <Sliders size={18} />
              </div>
              <div>
                <p className="font-display text-sm font-semibold text-[#0B2545]">Mis gustos y tallas</p>
                <p className="text-xs text-[#4A5F7E]">
                  {typeof savedPreferencesCount === 'number'
                    ? savedPreferencesCount
                    : budget?.learned_preferences?.length || 0}{' '}
                  guardados · Tú controlas tus datos
                </p>
              </div>
            </div>
            <CheckCircle2 size={17} className="text-[#1A3BB0]" />
          </button>
        </>
      )}

      {/* ── B2 · Chat Conversacional IA + Notas de Voz / Subida de Audios + B3 · Propuestas ── */}
      {view === 'B2' && (
        <div className="space-y-3">
          <input
            ref={audioFileInputRef}
            type="file"
            accept="audio/*,.ogg,.opus,.mp3,.m4a,.wav,.webm,.aac"
            onChange={handleAudioFilePicked}
            className="hidden"
          />

          {limitsLocked && (
            <div className="p-4 rounded-[24px] kuota-card-soft space-y-2.5">
              <p className="font-display text-sm font-semibold text-[#0B2545] flex items-center gap-1.5">
                <Lock size={15} className="text-[#1A3BB0]" /> Configura tus límites primero
              </p>
              <p className="text-xs text-[#4A5F7E]">
                Define tu tope por compra y mensual antes de generar órdenes 360 Pay.
              </p>
              <button
                type="button"
                onClick={() => setView('B7')}
                className="w-full h-11 rounded-full lg-btn-primary text-xs font-semibold cursor-pointer"
              >
                Ir a Límites
              </button>
            </div>
          )}

          {/* Cabecera Rocki AI Agent */}
          <div className="flex items-center justify-between kuota-card p-3.5 rounded-[22px]">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="relative shrink-0">
                <img
                  src="/brand/rocki-agente.png"
                  alt="Rocki Agente IA"
                  className="w-10 h-10 rounded-full object-contain bg-[#E6EDFD] p-0.5"
                />
                <span className="absolute -bottom-0.5 -right-0.5 w-3 h-3 rounded-full bg-emerald-500 border-2 border-[#FFFEFF]" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <p className="font-display text-sm font-bold text-[#0B2545] truncate">Rocki · Agente IA</p>
                  <span className="px-2 py-0.5 rounded-full bg-[#E6EDFD] text-[#1A3BB0] text-[10px] font-bold shrink-0">
                    Voz IA
                  </span>
                </div>
                <p className="text-[11px] text-[#4A5F7E] tabular-nums truncate">
                  Tope {soles(budget?.per_order_max_cents ?? 0)}/compra · 360 Pay
                </p>
              </div>
            </div>
            <a
              href={whatsappLink(`Hola Agente Kuota, quiero continuar mi búsqueda de compras desde WhatsApp (${buyerName}).`)}
              target="_blank"
              rel="noopener noreferrer"
              className="px-3 py-1.5 rounded-full bg-[#E6EDFD] text-[#1A3BB0] text-xs font-semibold flex items-center gap-1 shrink-0"
            >
              <MessageCircle size={12} /> WhatsApp
            </a>
          </div>

          {targetStore && (
            <div className="px-3.5 py-2 rounded-[18px] kuota-card-soft flex items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-[#1A3BB0] truncate flex items-center gap-1.5">
                <Store size={13} /> Filtrando en: <strong>{targetStore.name}</strong>
              </span>
              <button
                type="button"
                onClick={() => setTargetStore(null)}
                aria-label="Buscar en toda la red"
                className="w-6 h-6 rounded-full bg-[#FFFEFF] text-[#0B2545] flex items-center justify-center cursor-pointer"
              >
                <X size={13} />
              </button>
            </div>
          )}

          {/* Hilo conversacional Liquid Glass con auto-scroll, aviso obligatorio de IA en el 1er mensaje y burbujas animadas */}
          <div className="p-3 rounded-[24px] kuota-card space-y-2.5 min-h-[250px] max-h-[45dvh] overflow-y-auto">
            {messages.length === 0 ? (
              <div className="p-3.5 rounded-[18px] bg-[#E6EDFD]/80 border border-[#AFC5F6]/55 space-y-2">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <p className="font-display text-xs font-bold text-[#0B2545] flex items-center gap-1.5">
                    <Sparkles size={14} className="text-[#1A3BB0]" /> ¡Hola, {buyerName.split(' ')[0]}! Soy Rocki
                  </p>
                  <span className="px-2 py-0.5 rounded-full bg-[#FFFEFF] border border-[#AFC5F6] text-[10px] font-bold text-[#1A3BB0]">
                    Asistente de IA
                  </span>
                </div>
                <p className="text-xs text-[#0B2545] leading-relaxed">
                  <strong>Aviso:</strong> estás hablando con <strong>Rocki, un agente de Inteligencia Artificial (IA)</strong> de Kuota. Escríbeme o envíame una nota de voz para buscar productos con stock real y generar tu orden de pago <strong>360 Pay</strong> dentro de tus límites.
                </p>
              </div>
            ) : (
              messages.slice(-18).map((msg) => {
                const isBuyer = msg.sender === 'BUYER';
                const isVoice = msg.channel === 'VOICE';
                return (
                  <m.div
                    key={msg.id}
                    initial={reduced ? false : { opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.16 }}
                    className={`p-3 rounded-[20px] text-xs max-w-[88%] space-y-1 ${
                      isBuyer
                        ? 'ml-auto bg-[#1A3BB0] text-white rounded-br-[6px]'
                        : 'bg-[#E6EDFD] text-[#0B2545] border border-[#AFC5F6]/45 rounded-bl-[6px]'
                    }`}
                  >
                    {isVoice && (
                      <span
                        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                          isBuyer ? 'bg-white/18 text-white' : 'bg-[#FFFEFF] text-[#1A3BB0]'
                        }`}
                      >
                        <Mic size={10} /> {isBuyer ? 'Nota de voz transcrita' : 'Respuesta a tu audio'}
                      </span>
                    )}
                    <p className="leading-relaxed whitespace-pre-line">{msg.body}</p>
                  </m.div>
                );
              })
            )}

            {/* Indicador animado mientras transcribe voz o razona el LLM */}
            {(busy || voiceUploading) && (
              <m.div
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                className="p-3 rounded-[20px] rounded-bl-[6px] bg-[#E6EDFD]/85 text-[#0B2545] max-w-[82%] inline-flex items-center gap-2 text-xs font-medium"
              >
                <Loader2 size={14} className="animate-spin text-[#1A3BB0] shrink-0" />
                <span>
                  {voiceUploading
                    ? 'Escuchando y transcribiendo tu audio con IA…'
                    : 'Rocki está consultando tiendas y precios…'}
                </span>
              </m.div>
            )}
            <div ref={chatEndRef} />
          </div>

          {/* Chips de respuestas rápidas sugeridas por el Agente IA */}
          {!isRecordingVoice && suggestedReplies.length > 0 && (
            <div className="flex gap-1.5 overflow-x-auto pb-0.5">
              {suggestedReplies.map((chip) => (
                <button
                  key={chip}
                  type="button"
                  disabled={busy || voiceUploading}
                  onClick={() => void sendMessage(chip)}
                  className="px-3 py-1.5 rounded-full bg-[#FFFEFF] border border-[#AFC5F6]/80 text-[#1A3BB0] text-[11px] font-semibold whitespace-nowrap cursor-pointer active:scale-95 transition disabled:opacity-50"
                >
                  {chip}
                </button>
              ))}
            </div>
          )}

          {/* B3 · Propuestas activas verificadas con 360 Pay (1 a 3 opciones explicadas) */}
          {openProposals.length > 0 && (
            <section className="space-y-2.5">
              <p className="font-display text-xs font-bold text-[#1A3BB0] px-1">
                Propuestas verificadas ({openProposals.length})
              </p>
              <input
                value={deliveryAddr}
                onChange={(e) => setDeliveryAddr(e.target.value)}
                placeholder="Tu dirección de entrega (opcional para delivery)"
                className="w-full h-10 px-3.5 rounded-[16px] kuota-card text-xs text-[#0B2545] outline-none"
              />
              {openProposals.slice(0, 3).map((p, idx) => (
                <m.div
                  key={p.id}
                  initial={reduced ? false : { opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.2, delay: idx * 0.05 }}
                  className="p-4 rounded-[24px] kuota-card space-y-2.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <span className="inline-block px-2.5 py-0.5 rounded-full bg-[#E6EDFD] text-[#1A3BB0] text-[10.5px] font-bold">
                        Opción {idx + 1} · {p.store_name}
                      </span>
                      <p className="font-display text-xs font-bold text-[#0B2545] mt-1">
                        {p.items.map((it) => `${it.qty}x ${it.name}`).join(' + ')}
                      </p>
                    </div>
                    <p className="font-display text-base font-bold text-[#1A3BB0] shrink-0 tabular-nums">
                      {soles(p.total_cents)}
                    </p>
                  </div>
                  <p className="text-[11px] text-[#4A5F7E] tabular-nums">
                    Subtotal {soles(p.subtotal_cents)} + Envío {p.shipping_cents ? soles(p.shipping_cents) : 'Gratis'} · {p.eta_text}
                  </p>
                  <p className="text-[11px] text-[#0B2545] bg-[#E6EDFD]/75 rounded-[14px] p-2.5 leading-snug">
                    <strong className="text-[#1A3BB0]">Por qué te conviene:</strong> {p.reasoning}
                  </p>
                  <button
                    type="button"
                    disabled={busy || voiceUploading}
                    onClick={() => void chooseProposal(p)}
                    className="w-full h-11 rounded-full lg-btn-primary text-white font-display text-xs font-bold cursor-pointer disabled:opacity-50"
                  >
                    Elegir y generar código 360 Pay
                  </button>
                </m.div>
              ))}
            </section>
          )}

          {/* Barra inferior Liquid Glass: texto + nota de voz en vivo con onda + subir archivo de audio */}
          <div className="p-3 rounded-[24px] kuota-card space-y-2">
            <input
              value={district}
              onChange={(e) => setDistrict(e.target.value)}
              placeholder="Distrito de entrega (opcional, ej. Miraflores, Surco)"
              className="w-full h-9 px-3 rounded-[14px] bg-[#E6EDFD]/55 border border-[#AFC5F6]/60 text-[11px] text-[#0B2545] outline-none"
            />

            <AnimatePresence mode="wait">
              {isRecordingVoice ? (
                <m.div
                  key="recording-bar"
                  initial={{ opacity: 0, scale: 0.97 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.97 }}
                  className="p-2.5 rounded-[18px] bg-[#E6EDFD] border border-[#1A3BB0]/40 flex items-center justify-between gap-2.5"
                >
                  <button
                    type="button"
                    onClick={() => finishVoiceRecording(true)}
                    aria-label="Cancelar grabación de voz"
                    className="w-9 h-9 rounded-full bg-[#FFFEFF] text-rose-600 flex items-center justify-center cursor-pointer shrink-0"
                  >
                    <Trash2 size={15} />
                  </button>

                  <div className="flex items-center gap-2 flex-1 min-w-0 justify-center">
                    <span className="w-2 h-2 rounded-full bg-rose-500 animate-pulse shrink-0" />
                    <span className="font-mono text-xs font-bold text-[#0B2545] tabular-nums shrink-0">
                      0:{String(recordingSec).padStart(2, '0')}
                    </span>
                    <div className="flex items-center gap-[3px] h-6">
                      {waveBars.map((h, i) => (
                        <span
                          key={i}
                          style={{ height: `${Math.max(4, Math.round((h / 100) * 22))}px` }}
                          className="w-1 rounded-full bg-[#1A3BB0] transition-all duration-100"
                        />
                      ))}
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => finishVoiceRecording(false)}
                    aria-label="Enviar nota de voz"
                    className="h-9 px-3.5 rounded-full lg-btn-primary text-white text-xs font-bold inline-flex items-center gap-1 cursor-pointer shrink-0"
                  >
                    <Square size={11} />
                    <span>Enviar</span>
                  </button>
                </m.div>
              ) : (
                <m.div
                  key="text-bar"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  className="flex items-center gap-1.5"
                >
                  <button
                    type="button"
                    disabled={busy || voiceUploading}
                    onClick={() => void startVoiceRecording()}
                    aria-label="Grabar nota de voz"
                    title="Grabar nota de voz"
                    className="w-10 h-10 rounded-full bg-[#E6EDFD] text-[#1A3BB0] flex items-center justify-center cursor-pointer active:scale-95 transition shrink-0 disabled:opacity-50"
                  >
                    <Mic size={17} />
                  </button>

                  <button
                    type="button"
                    disabled={busy || voiceUploading}
                    onClick={() => audioFileInputRef.current?.click()}
                    aria-label="Subir archivo de audio"
                    title="Subir archivo de audio"
                    className="w-10 h-10 rounded-full bg-[#E6EDFD] text-[#0B2545] flex items-center justify-center cursor-pointer active:scale-95 transition shrink-0 disabled:opacity-50"
                  >
                    <FileAudio size={16} />
                  </button>

                  <input
                    value={inputText}
                    onChange={(e) => setInputText(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && void sendMessage()}
                    placeholder="Escribe o envía un audio a tu agente…"
                    className="flex-1 min-w-0 h-10 px-3.5 rounded-full bg-[#E6EDFD]/60 border border-[#AFC5F6]/75 text-xs text-[#0B2545] outline-none focus:border-[#1A3BB0]"
                  />

                  <button
                    type="button"
                    disabled={busy || voiceUploading || inputText.trim().length < 2}
                    onClick={() => void sendMessage()}
                    aria-label="Enviar mensaje al agente"
                    className="w-10 h-10 rounded-full lg-btn-primary text-white flex items-center justify-center cursor-pointer active:scale-95 transition shrink-0 disabled:opacity-45"
                  >
                    <Send size={15} />
                  </button>
                </m.div>
              )}
            </AnimatePresence>
          </div>
        </div>
      )}

      {/* ── B4 · Pagar con 360 Pay (Modo A: «Apruébalo en tu banco» + Botón Universal) ─────────── */}
      {view === 'B4' && activePayOrder && (
        <section className="p-4 sm:p-5 rounded-[26px] kuota-card space-y-4">
          <div className="grid grid-cols-3 gap-1.5 text-[10px] font-semibold" aria-label="Pasos de compra">
            {[
              { label: '1. Productos', done: true },
              { label: '2. Entrega', done: true },
              { label: '3. Pagar', done: false }
            ].map((s, idx) => (
              <div key={s.label} className="space-y-1">
                <div className="h-1 rounded-full bg-[#1A3BB0]" />
                <span className={`block text-center truncate ${idx === 2 ? 'text-[#1A3BB0] font-bold' : 'text-[#4A5F7E]'}`}>
                  {s.done ? `✓ ${s.label}` : s.label}
                </span>
              </div>
            ))}
          </div>

          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="font-display text-[11px] font-bold uppercase tracking-wider text-[#1A3BB0]">Pago seguro · 360 Pay</p>
              <h2 className="font-display text-base font-bold text-[#0B2545] truncate">
                {activePayOrder.store_name || activePayOrder.store_slug} · {activePayOrder.id}
              </h2>
            </div>
            <span className={`px-2.5 py-1 rounded-full text-[10.5px] font-bold shrink-0 ${['PAID', 'ACCEPTED', 'SHIPPED', 'DELIVERED'].includes(activePayOrder.status) ? 'bg-emerald-100 text-emerald-800' : 'bg-[#E6EDFD] text-[#1A3BB0]'}`}>
              {ORDER_STATUS_LABEL[activePayOrder.status] || activePayOrder.status}
            </span>
          </div>

          {hasBuyerPendingPaymentDetails(activePayOrder) ? (
            <>
              <div className="p-4 rounded-[22px] bg-[#E6EDFD]/75 border border-[#AFC5F6] text-center space-y-2">
                <p className="text-[11px] font-semibold text-[#4A5F7E]">Código de pago 360 Pay</p>
                <p className="font-mono text-xl sm:text-2xl font-bold tracking-widest text-[#1A3BB0] break-all">
                  {activePayOrder.payment.payment_code}
                </p>
                <div className="flex justify-center pt-1">
                  <div className="p-2 rounded-[16px] bg-white kuota-qr-frame">
                    <QrCode value={activePayOrder.payment.qr_payload || activePayOrder.payment.payment_code} size={124} label={`QR 360 Pay ${activePayOrder.payment.payment_code}`} />
                  </div>
                </div>
                <p className="font-display text-lg font-bold text-[#0B2545] tabular-nums">{soles(activePayOrder.total_cents)}</p>
              </div>
              <ol className="text-xs text-[#4A5F7E] space-y-1 list-decimal pl-4">
                {(activePayOrder.payment.instructions?.steps || []).map((st, i) => <li key={i}>{st}</li>)}
              </ol>

              <div className="space-y-2">
                <a
                  href={`${API_ORIGIN}/pay/order/${encodeURIComponent(activePayOrder.id)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="w-full h-12 rounded-full lg-btn-primary text-white font-display text-xs font-bold flex items-center justify-center gap-2"
                >
                  <CreditCard size={15} />
                  <span>Abrir pasarela 360 Pay · {soles(activePayOrder.total_cents)}</span>
                  <ExternalLink size={13} />
                </a>

                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard?.writeText(activePayOrder.payment!.payment_code);
                    toast.success('Código 360 Pay copiado');
                  }}
                  className="w-full h-11 rounded-full bg-[#E6EDFD] text-[#0B2545] font-display text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <Copy size={14} className="text-[#1A3BB0]" /> Copiar código 360 Pay
                </button>

                {Boolean(activePayOrder.payment.instructions?.sandbox_label) && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      try {
                        await v3Api.simulatePay360Order(activePayOrder.id, 'YAPE');
                        toast.success('Pago 360 Pay confirmado (modo sandbox).');
                        await loadAll();
                      } catch (e: any) {
                        toast.error(e?.message || 'No pudimos simular el pago.');
                      } finally {
                        setBusy(false);
                      }
                    }}
                    className="w-full h-10 rounded-full bg-[#D6E3FC] border border-[#AFC5F6] text-[#1A3BB0] font-display text-[11.5px] font-semibold cursor-pointer disabled:opacity-50"
                  >
                    Simular pago aprobado (Sandbox Yape / 360 Pay)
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
          ) : isBuyerOrderPaymentConfirmed(activePayOrder.status) ? (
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
          ) : (
            <div role="status" className="p-4 rounded-2xl bg-amber-50 border border-amber-200 space-y-2 text-center">
              <p className="text-sm font-black text-amber-900">
                {isBuyerOrderPaymentFailed(activePayOrder.status) ? 'El pago no se pudo completar.' : 'El pago no está confirmado.'}
              </p>
              <p className="text-xs text-amber-800">Revisa el estado del pedido antes de volver a pagar.</p>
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
              <Package size={24} className="mx-auto text-[#4A5F7E]" />
              <p className="font-display text-xs font-semibold text-[#0B2545]">Todavía no tienes pedidos</p>
              <button type="button" onClick={() => setView('B2')} className="px-4 py-2 rounded-full bg-[#1A3BB0] text-[#FFFEFF] font-display text-xs font-semibold cursor-pointer">
                Pedir algo a mi agente
              </button>
            </div>
          ) : (
            orders.map((ord) => (
              <button
                key={ord.id}
                type="button"
                onClick={() => setSelectedOrder(ord)}
                className="w-full p-3.5 rounded-[24px] kuota-card flex items-center justify-between text-left cursor-pointer"
              >
                <div className="min-w-0">
                  <p className="font-display text-xs font-bold text-[#0B2545] truncate">{ord.store_name || ord.store_slug}</p>
                  <p className="text-[11px] text-[#4A5F7E] truncate">{ord.items.map((i) => `${i.qty}x ${i.name}`).join(', ')}</p>
                  <p className="text-[11px] font-semibold text-[#1A3BB0] mt-0.5">{ORDER_STATUS_LABEL[ord.status] || ord.status}</p>
                </div>
                <span className="font-display text-sm font-bold text-[#0B2545] tabular-nums shrink-0">{soles(ord.total_cents)}</span>
              </button>
            ))
          )}
        </div>
      )}

      {/* ── B7 · Mi presupuesto y límites obligatorios (cambiar exige PIN · DESIGN.md) ──── */}
      {view === 'B7' && (
        <section className="p-4 rounded-[24px] kuota-card space-y-3.5">
          <div className="flex items-center gap-2.5">
            <div className="w-10 h-10 rounded-full bg-[#E6EDFD] text-[#1A3BB0] flex items-center justify-center shrink-0">
              <Wallet size={18} />
            </div>
            <div>
              <h2 className="font-display text-sm font-bold text-[#0B2545]">Límites de gasto y protección IA</h2>
              <p className="text-xs text-[#4A5F7E]">Barrera obligatoria para Rocki, Claude y ChatGPT (360 Pay)</p>
            </div>
          </div>
          {limitsLocked && (
            <div className="space-y-2.5">
              <div className="p-3 rounded-[18px] bg-[#E6EDFD] border border-[#AFC5F6] text-xs text-[#0B2545] font-medium leading-snug">
                <strong className="text-[#1A3BB0]">Paso requerido:</strong> guarda tus límites y preferencias con tu PIN para activar compras con Rocki y conectores MCP.
              </div>
              <div className="space-y-1.5">
                <p className="font-display text-xs font-semibold text-[#0B2545]">¿Qué sueles comprar?</p>
                <div className="flex flex-wrap gap-1.5">
                  {['Ropa y moda', 'Bodega y alimentos', 'Restaurantes y cafés', 'Calzado', 'Tecnología', 'Hogar y decoración'].map((cat) => {
                    const active = quickCategories.includes(cat);
                    return (
                      <button
                        key={cat}
                        type="button"
                        onClick={() =>
                          setQuickCategories((prev) => (prev.includes(cat) ? prev.filter((c) => c !== cat) : [...prev, cat]))
                        }
                        className={`px-3 py-1.5 rounded-full text-xs font-semibold border cursor-pointer transition ${
                          active ? 'bg-[#1A3BB0] text-[#FFFEFF] border-[#1A3BB0]' : 'bg-[#FFFEFF] text-[#4A5F7E] border-[#AFC5F6]/80'
                        }`}
                      >
                        {cat}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
          <div className="grid grid-cols-2 gap-2.5">
            <div>
              <label className="font-display text-xs font-semibold text-[#0B2545]">Presupuesto mensual (S/)</label>
              <input
                type="number"
                min={10}
                value={monthlyPen}
                onChange={(e) => setMonthlyPen(e.target.value)}
                className="mt-1 w-full h-11 px-3 rounded-[16px] bg-[#FFFEFF] border border-[#AFC5F6] text-xs font-semibold text-[#0B2545] tabular-nums outline-none focus:border-[#1A3BB0]"
              />
            </div>
            <div>
              <label className="font-display text-xs font-semibold text-[#0B2545]">Máximo por compra (S/)</label>
              <input
                type="number"
                min={10}
                value={maxOrderPen}
                onChange={(e) => setMaxOrderPen(e.target.value)}
                className="mt-1 w-full h-11 px-3 rounded-[16px] bg-[#FFFEFF] border border-[#AFC5F6] text-xs font-semibold text-[#0B2545] tabular-nums outline-none focus:border-[#1A3BB0]"
              />
            </div>
          </div>
          <div>
            <label className="font-display text-xs font-semibold text-[#0B2545]">Tope diario (S/, opcional)</label>
            <input
              type="number"
              min={10}
              value={dailyPen}
              onChange={(e) => setDailyPen(e.target.value)}
              placeholder="Vacío = sin tope diario"
              className="mt-1 w-full h-11 px-3 rounded-[16px] bg-[#FFFEFF] border border-[#AFC5F6] text-xs font-semibold text-[#0B2545] tabular-nums outline-none focus:border-[#1A3BB0]"
            />
          </div>
          <div>
            <label className="font-display text-xs font-semibold text-[#0B2545] flex items-center gap-1">
              <KeyRound size={12} className="text-[#1A3BB0]" /> Confirma con tu PIN de 6 dígitos
            </label>
            <input
              type="password"
              inputMode="numeric"
              maxLength={6}
              value={budgetPin}
              onChange={(e) => setBudgetPin(e.target.value.replace(/\D/g, ''))}
              placeholder="••••••"
              className="mt-1 w-full h-11 px-3 rounded-[16px] bg-[#E6EDFD]/65 border border-[#AFC5F6] text-center font-mono tracking-[0.38em] font-bold text-sm text-[#0B2545] outline-none focus:border-[#1A3BB0]"
            />
            <p className="text-[11px] text-[#4A5F7E] mt-1.5 leading-snug">
              Ningún agente IA puede superar estos topes ni emitir órdenes 360 Pay duplicadas (máx. {budget?.max_pending_orders ?? 3} pendientes simultáneas).
            </p>
          </div>
          <button
            type="button"
            disabled={busy || budgetPin.length !== 6}
            onClick={() => void saveBudgetB7()}
            className="w-full h-12 rounded-full lg-btn-primary text-[#FFFEFF] font-display text-sm font-semibold cursor-pointer disabled:opacity-50"
          >
            {busy ? 'Guardando…' : limitsLocked ? 'Guardar límites y activar compras' : 'Guardar límites de gasto'}
          </button>
        </section>
      )}

      {/* ── B9 · Conectar Claude.ai / ChatGPT / Grok (MCP OAuth 2.1 + Enlace 1 clic + AP2) ── */}
      {view === 'B9' && (
        <div className="space-y-3.5">
          {limitsLocked && (
            <section className="p-4 rounded-[24px] kuota-card-soft space-y-2.5">
              <p className="font-display text-xs font-bold text-[#0B2545] flex items-center gap-1.5">
                <Lock size={14} className="text-[#1A3BB0]" /> Fija tus límites antes de conectar tu IA
              </p>
              <p className="text-xs text-[#4A5F7E] leading-snug">
                También puedes conectar directo con OAuth 2.1 y confirmar tus límites al iniciar sesión con tu PIN.
              </p>
              <button
                type="button"
                onClick={() => setView('B7')}
                className="w-full h-11 rounded-full lg-btn-primary text-[#FFFEFF] font-display text-xs font-semibold cursor-pointer"
              >
                Configurar límites ahora
              </button>
            </section>
          )}

          {/* Panel 1: Conexión directa 1 clic OAuth 2.1 para Claude.ai y ChatGPT (sin cabeceras) */}
          <section className="p-4 rounded-[24px] kuota-card space-y-3">
          <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <div className="w-10 h-10 rounded-full bg-[#E6EDFD] text-[#1A3BB0] flex items-center justify-center shrink-0">
                  <Cpu size={18} />
                </div>
                <div>
                  <span className="px-2.5 py-0.5 rounded-full bg-[#E6EDFD] text-[#1A3BB0] font-display text-[10px] font-bold">
                    Claude.ai · ChatGPT · OAuth 2.1
                  </span>
                  <h2 className="font-display text-sm font-bold text-[#0B2545] mt-0.5">Comprar desde tu propia IA</h2>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void loadAll()}
                className="w-9 h-9 rounded-full bg-[#E6EDFD] text-[#1A3BB0] flex items-center justify-center cursor-pointer"
                aria-label="Actualizar conectores"
              >
                <RefreshCw size={14} />
              </button>
            </div>

            <p className="text-xs text-[#4A5F7E] leading-relaxed">
              Pega esta URL en <strong>Claude.ai</strong> (<em>Personalizar → Conectores → Añadir conector personalizado</em>) o <strong>ChatGPT</strong>. Inicia sesión con tu celular y PIN, pide un producto, confirma y tu IA mostrará el <strong>Botón de Pago 360 Pay</strong>.
            </p>

            <div className="p-3 rounded-[18px] bg-[#E6EDFD]/75 border border-[#AFC5F6] flex items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="font-display text-[10.5px] font-bold text-[#1A3BB0]">URL MCP Comprador (Login con PIN)</p>
                <p className="font-mono text-xs font-bold text-[#0B2545] truncate">{mcpBuyerOauthUrl}</p>
              </div>
              <button
                type="button"
                onClick={() => {
                  navigator.clipboard?.writeText(mcpBuyerOauthUrl).catch(() => {});
                  toast.success('URL para Claude.ai / ChatGPT copiada');
                }}
                className="px-3.5 py-2 rounded-full bg-[#1A3BB0] text-[#FFFEFF] font-display text-xs font-semibold flex items-center gap-1 shrink-0 cursor-pointer"
              >
                <Copy size={12} /> Copiar
              </button>
            </div>

            {/* Opción 2: Enlace personal con llave integrada (sin OAuth ni cabeceras) */}
            <div className="pt-2 border-t border-[#E6EDFD] space-y-2.5">
              <p className="font-display text-xs font-bold text-[#0B2545]">
                O genera un enlace directo con tu llave integrada
              </p>

              {revealedToken && (
                <div className="p-3.5 rounded-[20px] bg-[#E6EDFD] border border-[#AFC5F6] space-y-2.5">
                  <p className="font-display text-xs font-bold text-[#0B2545] flex items-center gap-1.5">
                    <CheckCircle2 size={15} className="text-[#1A3BB0]" /> Enlace MCP de 1 clic listo (guárdalo ahora)
                  </p>
                  <p className="font-mono text-[11px] break-all bg-[#FFFEFF] p-2.5 rounded-[14px] border border-[#AFC5F6] text-[#0B2545] font-semibold">
                    {revealedToken.mcp_direct_url}
                  </p>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        navigator.clipboard?.writeText(revealedToken.mcp_direct_url).catch(() => {});
                        toast.success('Enlace MCP directo copiado');
                      }}
                      className="py-2.5 px-3 rounded-full bg-[#1A3BB0] text-[#FFFEFF] font-display text-xs font-semibold flex items-center justify-center gap-1 cursor-pointer"
                    >
                      <Copy size={12} /> Copiar URL 1 clic
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const jsonCfg = JSON.stringify(
                          {
                            mcpServers: {
                              'kuota-buyer': {
                                url: revealedToken.mcp_direct_url
                              }
                            }
                          },
                          null,
                          2
                        );
                        navigator.clipboard?.writeText(jsonCfg).catch(() => {});
                        toast.success('Config JSON para Claude Desktop / Cursor copiada');
                      }}
                      className="py-2.5 px-3 rounded-full bg-[#FFFEFF] border border-[#AFC5F6] text-[#0B2545] font-display text-xs font-semibold flex items-center justify-center gap-1 cursor-pointer"
                    >
                      <Copy size={12} /> JSON Cursor/CLI
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() => setRevealedToken(null)}
                    className="w-full py-1 rounded-full text-[#4A5F7E] text-xs font-semibold cursor-pointer"
                  >
                    Ocultar enlace
                  </button>
                </div>
              )}

              <div className="flex gap-1.5 flex-wrap">
                {['Claude.ai', 'ChatGPT', 'Cursor', 'Grok'].map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => setNewClientName(preset)}
                    className={`px-3 py-1 rounded-full text-xs font-semibold border cursor-pointer ${
                      newClientName === preset
                        ? 'bg-[#1A3BB0] text-[#FFFEFF] border-[#1A3BB0]'
                        : 'bg-[#FFFEFF] text-[#4A5F7E] border-[#AFC5F6]/80'
                    }`}
                  >
                    {preset}
                  </button>
                ))}
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="font-display text-[11px] font-semibold text-[#0B2545]">Agente IA</label>
                  <input
                    value={newClientName}
                    onChange={(e) => setNewClientName(e.target.value)}
                    placeholder="Ej. Claude.ai"
                    className="mt-1 w-full h-10 px-3 rounded-[14px] bg-[#FFFEFF] border border-[#AFC5F6] text-xs font-semibold text-[#0B2545] outline-none focus:border-[#1A3BB0]"
                  />
                </div>
                <div>
                  <label className="font-display text-[11px] font-semibold text-[#0B2545] flex items-center gap-1">
                    <KeyRound size={11} className="text-[#1A3BB0]" /> PIN (6 dígitos)
                  </label>
                  <input
                    type="password"
                    inputMode="numeric"
                    maxLength={6}
                    value={mcpPin}
                    onChange={(e) => setMcpPin(e.target.value.replace(/\D/g, ''))}
                    placeholder="••••••"
                    className="mt-1 w-full h-10 px-3 rounded-[14px] bg-[#E6EDFD]/65 border border-[#AFC5F6] text-center font-mono tracking-[0.3em] font-bold text-xs text-[#0B2545] outline-none focus:border-[#1A3BB0]"
                  />
                </div>
              </div>
              <button
                type="button"
                disabled={busy || limitsLocked || mcpPin.length !== 6}
                onClick={() => void createMcpConnector()}
                className="w-full h-11 rounded-full lg-btn-primary text-[#FFFEFF] font-display text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <Plus size={14} /> Generar enlace MCP directo
              </button>
              {mcpUrl && (
                <p className="text-[11px] text-[#4A5F7E]">
                  Endpoint base API: <span className="font-mono text-[#0B2545]">{mcpUrl}</span>
                </p>
              )}
            </div>

            {mcpConnectors.length > 0 && (
              <div className="space-y-2 pt-2 border-t border-[#E6EDFD]">
                <p className="font-display text-xs font-semibold text-[#4A5F7E]">Sesiones conectadas ({mcpConnectors.length})</p>
                {mcpConnectors.map((c) => (
                  <div key={c.id} className="p-3 rounded-[18px] bg-[#E6EDFD]/55 border border-[#AFC5F6]/70 flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="font-display text-xs font-bold text-[#0B2545] truncate">{c.client_name}</p>
                      <p className="font-mono text-[10.5px] text-[#4A5F7E]">
                        {c.token_prefix} ·{' '}
                        <span className={c.status === 'ACTIVE' ? 'text-[#1A3BB0] font-bold' : 'text-red-600 font-bold'}>
                          {c.status === 'ACTIVE' ? 'ACTIVO' : 'REVOCADO'}
                        </span>
                      </p>
                    </div>
                    {c.status === 'ACTIVE' && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void revokeMcpConnector(c.id)}
                        className="px-3 py-1.5 rounded-full bg-[#FFFEFF] border border-red-200 text-red-600 text-[11px] font-semibold flex items-center gap-1 cursor-pointer shrink-0"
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
          <section className="p-4 rounded-[24px] kuota-card space-y-3">
            <div className="flex items-center gap-2.5">
              <div className="w-10 h-10 rounded-full bg-[#E6EDFD] text-[#1A3BB0] flex items-center justify-center shrink-0">
                <CreditCard size={18} />
              </div>
              <div>
                <span className="px-2.5 py-0.5 rounded-full bg-[#E6EDFD] text-[#1A3BB0] font-display text-[10px] font-bold">
                  Protocolo AP2 · Firma HMAC
                </span>
                <h2 className="font-display text-sm font-bold text-[#0B2545] mt-0.5">Mandatos de pago 360 Pay</h2>
              </div>
            </div>

            <p className="text-xs text-[#4A5F7E] leading-relaxed">
              Define sub-límites firmados para compras recurrentes con tu agente. Sin custodia: cada compra se paga directo en Yape, Plin o tu banco vía <strong>360 Pay</strong>.
            </p>

            <div className="space-y-2">
              <div>
                <label className="font-display text-[11px] font-semibold text-[#0B2545]">Etiqueta del mandato</label>
                <input
                  value={mandateLabel}
                  onChange={(e) => setMandateLabel(e.target.value)}
                  placeholder="Ej. Almuerzos y bodega"
                  className="mt-1 w-full h-10 px-3 rounded-[14px] bg-[#FFFEFF] border border-[#AFC5F6] text-xs font-semibold text-[#0B2545] outline-none focus:border-[#1A3BB0]"
                />
              </div>
              <div className="grid grid-cols-3 gap-2">
                <div>
                  <label className="font-display text-[11px] font-semibold text-[#0B2545]">Tope/orden (S/)</label>
                  <input
                    type="number"
                    min={5}
                    value={mandateMaxPen}
                    onChange={(e) => setMandateMaxPen(e.target.value)}
                    className="mt-1 w-full h-10 px-2.5 rounded-[14px] bg-[#FFFEFF] border border-[#AFC5F6] text-xs font-semibold text-[#0B2545] tabular-nums outline-none focus:border-[#1A3BB0]"
                  />
                </div>
                <div>
                  <label className="font-display text-[11px] font-semibold text-[#0B2545]">Tope/mes (S/)</label>
                  <input
                    type="number"
                    min={10}
                    value={mandateMonthPen}
                    onChange={(e) => setMandateMonthPen(e.target.value)}
                    className="mt-1 w-full h-10 px-2.5 rounded-[14px] bg-[#FFFEFF] border border-[#AFC5F6] text-xs font-semibold text-[#0B2545] tabular-nums outline-none focus:border-[#1A3BB0]"
                  />
                </div>
                <div>
                  <label className="font-display text-[11px] font-semibold text-[#0B2545]">PIN (6 díg.)</label>
                  <input
                    type="password"
                    inputMode="numeric"
                    maxLength={6}
                    value={mandatePin}
                    onChange={(e) => setMandatePin(e.target.value.replace(/\D/g, ''))}
                    placeholder="••••••"
                    className="mt-1 w-full h-10 px-2 rounded-[14px] bg-[#E6EDFD]/65 border border-[#AFC5F6] text-center font-mono tracking-[0.2em] font-bold text-xs text-[#0B2545] outline-none focus:border-[#1A3BB0]"
                  />
                </div>
              </div>
              <button
                type="button"
                disabled={busy || limitsLocked || mandatePin.length !== 6}
                onClick={() => void createAp2Mandate()}
                className="w-full h-11 rounded-full lg-btn-primary text-[#FFFEFF] font-display text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <ShieldCheck size={14} /> Firmar mandato AP2 (360 Pay)
              </button>
            </div>

            {mandates.length > 0 && (
              <div className="space-y-2 pt-2 border-t border-[#E6EDFD]">
                <p className="font-display text-xs font-semibold text-[#4A5F7E]">Mandatos firmados ({mandates.length})</p>
                {mandates.map((m) => {
                  const pct = m.monthly_limit_cents > 0 ? Math.min(100, Math.round((m.spent_this_month_cents / m.monthly_limit_cents) * 100)) : 0;
                  return (
                    <div key={m.id} className="p-3 rounded-[18px] bg-[#E6EDFD]/55 border border-[#AFC5F6]/70 space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="font-display text-xs font-bold text-[#0B2545] truncate">{m.label}</p>
                          <p className="text-[11px] text-[#4A5F7E] tabular-nums">
                            Máx. {soles(m.max_per_order_cents)}/pedido · {soles(m.remaining_monthly_cents)} disp. de {soles(m.monthly_limit_cents)}/mes
                          </p>
                          <p className="font-mono text-[10px] text-[#1A3BB0] mt-0.5">
                            {m.id} · sig:{m.signature_fingerprint}… ·{' '}
                            <span className={m.status === 'ACTIVE' ? 'text-[#1A3BB0] font-bold' : 'text-red-600 font-bold'}>
                              {m.status === 'ACTIVE' ? 'ACTIVO' : m.status}
                            </span>
                          </p>
                        </div>
                        {m.status === 'ACTIVE' && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void revokeAp2Mandate(m.id)}
                            className="px-3 py-1.5 rounded-full bg-[#FFFEFF] border border-red-200 text-red-600 text-[11px] font-semibold cursor-pointer shrink-0"
                          >
                            Revocar
                          </button>
                        )}
                      </div>
                      <div className="w-full h-1.5 rounded-full bg-[#FFFEFF] overflow-hidden">
                        <div className="h-full bg-[#1A3BB0] rounded-full transition-all" style={{ width: `${pct}%` }} />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="p-3 rounded-[18px] bg-[#E6EDFD]/60 text-xs text-[#4A5F7E] flex items-center gap-2">
              <Lock size={14} className="text-[#1A3BB0] shrink-0" />
              <span>{hasSupportWhatsApp ? `Soporte directo Kuota por WhatsApp (${supportDisplay()}).` : `Soporte directo Kuota (${supportDisplay()}).`}</span>
            </div>
          </section>
        </div>
      )}
    </div>
  );
};
