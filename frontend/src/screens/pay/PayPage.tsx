import React, { useEffect, useState } from 'react';
import { AnimatePresence, m, useReducedMotion } from 'framer-motion';
import {
  AlertTriangle,
  BadgeCheck,
  Check,
  ChevronDown,
  Clock,
  Copy,
  Loader2,
  ShieldCheck
} from 'lucide-react';
import { ApiError } from '../../api/client';
import { paymentsApi, type PublicLink } from '../../api/payments';
import { Avatar } from '../../components/Avatar';
import { QrCode } from '../../components/QrCode';
import { SuccessBurst } from '../../components/SuccessBurst';

// Pantalla pública de cobro del cliente: foto/nombre verificado del comercio, monto fijo,
// código 360pay copiable en 1 toque, QR escaneable, guía paso a paso (Yape/Plin/Bancos) y
// verificación en vivo cada 5 segundos.

const formatSoles = (cents: number) =>
  `S/ ${(cents / 100).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function formatRemaining(iso: string): string {
  const diffMs = new Date(iso).getTime() - Date.now();
  if (!Number.isFinite(diffMs) || diffMs <= 0) return 'Por vencer';
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `Vence en ${mins} min`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return hrs < 24 ? `Vence en ${hrs}h ${remMins}m` : `Vence en ${Math.ceil(hrs / 24)} día(s)`;
}

type State =
  | { kind: 'loading' }
  | { kind: 'ready'; link: PublicLink }
  | { kind: 'paid'; link: PublicLink }
  | { kind: 'error'; title: string; message: string };

function errorState(e: unknown): State {
  if (e instanceof ApiError) {
    if (e.code === 'LINK_ALREADY_PAID') {
      return { kind: 'error', title: 'Este cobro ya fue pagado', message: 'No necesitas volver a pagarlo.' };
    }
    if (e.code === 'LINK_NOT_FOUND' || e.code === 'LINK_UNAVAILABLE') {
      return {
        kind: 'error',
        title: 'Cobro no disponible',
        message: 'Este enlace venció o fue cancelado. Pide al comercio un nuevo link.'
      };
    }
    if (e.code === 'RATE_LIMITED') return { kind: 'error', title: 'Espera un momento', message: e.message };
    return { kind: 'error', title: 'No pudimos continuar', message: e.message };
  }
  return { kind: 'error', title: 'No pudimos continuar', message: 'Inténtalo otra vez en unos segundos.' };
}

export const PayPage: React.FC<{ code: string }> = ({ code }) => {
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [copiedCode, setCopiedCode] = useState(false);
  const [showSteps, setShowSteps] = useState(true);
  const [nowTick, setNowTick] = useState(0);
  const reduced = useReducedMotion();

  useEffect(() => {
    let alive = true;
    paymentsApi
      .getPublicLink(code)
      .then((link) => alive && setState({ kind: 'ready', link }))
      .catch((e) => alive && setState(errorState(e)));
    return () => {
      alive = false;
    };
  }, [code]);

  // Refrescar cuenta regresiva y verificar en vivo si el cliente ya pagó desde Yape/Banco
  const isReady = state.kind === 'ready';
  useEffect(() => {
    if (!isReady) return;
    const poll = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      setNowTick((t) => t + 1);
      paymentsApi
        .getPublicLink(code)
        .then((fresh) => {
          if ((fresh as any)?.status === 'PAID' && (fresh as any)?.verified === true) {
            setState((prev) => (prev.kind === 'ready' ? { kind: 'paid', link: prev.link } : prev));
          }
        })
        .catch((e) => {
          if (e instanceof ApiError && e.code === 'LINK_ALREADY_PAID' && e.data?.error?.verified === true) {
            setState((prev) => (prev.kind === 'ready' ? { kind: 'paid', link: prev.link } : prev));
          } else if (e instanceof ApiError && ['LINK_NOT_FOUND', 'LINK_UNAVAILABLE', 'LINK_EXPIRED', 'LINK_CANCELLED'].includes(e.code)) {
            setState(errorState(e));
          }
        });
    }, 6000);
    return () => clearInterval(poll);
  }, [isReady, code]);

  const copyPaymentCode = async (paymentCode: string) => {
    try {
      await navigator.clipboard.writeText(paymentCode);
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 2000);
    } catch {
      /* sin portapapeles */
    }
  };

  const payUrl = typeof window !== 'undefined' ? window.location.href : '';

  return (
    <main className="min-h-[100dvh] bg-gradient-to-b from-[#eef3ff] via-[#f9f9ff] to-white flex flex-col items-center px-4 py-6 text-[#151c27]">
      <div className="w-full max-w-sm space-y-4" data-tick={nowTick}>
        {/* Marca */}
        <div className="flex items-center justify-center gap-2">
          <img src="/brand/LogoKuota_.png" alt="" className="w-8 h-8 rounded-lg object-contain" />
          <span className="text-lg font-black text-[#00248b] tracking-tight">Kuota</span>
          <span className="px-2 py-0.5 rounded-full bg-white border border-[#d8e2ff] text-[10px] font-black text-[#1a3bb0]">
            Pago seguro
          </span>
        </div>

        {state.kind === 'loading' && (
          <div className="p-10 flex justify-center" role="status" aria-label="Cargando cobro">
            <Loader2 size={28} className="text-[#1a3bb0] motion-safe:animate-spin" />
          </div>
        )}

        {state.kind === 'error' && (
          <section
            className="p-6 bg-white rounded-3xl border border-[#e1e8f8] shadow-sm text-center space-y-2"
            role="alert"
          >
            <AlertTriangle size={32} className="mx-auto text-amber-600" aria-hidden="true" />
            <h1 className="text-base font-black">{state.title}</h1>
            <p className="text-xs text-[#4a5f7e]">{state.message}</p>
          </section>
        )}

        {state.kind === 'ready' && (
          <>
            {state.link.sandbox === true && (
              <div
                data-sandbox-banner="true"
                role="status"
                className="px-4 py-2.5 rounded-2xl bg-amber-50 border border-amber-300 text-amber-900 text-xs leading-snug"
              >
                <strong>Modo de prueba · pago simulado.</strong> Este cobro es una simulación y no mueve dinero real.
              </div>
            )}
            <section
              className="p-5 bg-white rounded-[28px] border border-[#e1e8f8] shadow-md space-y-4"
              aria-labelledby="pay-merchant"
            >
              {/* Comercio verificado con foto real */}
              <div className="flex items-center gap-3">
                <Avatar
                  url={(state.link.merchant as any).avatar_url ?? null}
                  name={state.link.merchant.name}
                  size={48}
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1">
                    <h1 id="pay-merchant" className="text-base font-black leading-tight truncate">
                      {state.link.merchant.name}
                    </h1>
                    {state.link.merchant.verification === 'VERIFIED' && (
                      <BadgeCheck size={16} className="text-emerald-600 shrink-0" aria-label="Comercio verificado" />
                    )}
                  </div>
                  <p className="text-[11px] text-[#4a5f7e] truncate">
                    {[
                      state.link.merchant.ruc_masked && `RUC ${state.link.merchant.ruc_masked}`,
                      state.link.merchant.city
                    ]
                      .filter(Boolean)
                      .join(' · ') || 'Comercio Kuota'}
                  </p>
                </div>
              </div>

              {/* Monto fijo y cuenta regresiva */}
              <div className="text-center py-3 px-4 rounded-2xl bg-[#f7f9ff] border border-[#e1e8f8] space-y-1">
                <p className="text-[11px] font-bold text-[#4a5f7e] truncate">{state.link.concept || 'Cobro de venta'}</p>
                <p className="text-4xl font-black text-[#0b2545] tracking-tight tabular-nums">
                  {formatSoles(state.link.amount_cents)}
                </p>
                <div className="flex items-center justify-center gap-2 pt-0.5 text-[10.5px] font-bold text-[#4a5f7e]">
                  <span className="inline-flex items-center gap-1 text-emerald-700">
                    <ShieldCheck size={12} /> Monto fijo
                  </span>
                  <span>·</span>
                  <span className="inline-flex items-center gap-1">
                    <Clock size={12} /> {formatRemaining(state.link.expires_at)}
                  </span>
                </div>
              </div>

              {/* Código 360pay copiable en 1 toque + QR */}
              {state.link.payment_code && (
                <div className="p-3.5 rounded-2xl bg-[#eff3ff] border border-[#c7d7fe] space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <p className="text-[10px] font-black uppercase tracking-wider text-[#4a5f7e]">
                        Código de pago 360pay
                      </p>
                      <p className="font-mono text-xl font-black tracking-wider text-[#00248b]">
                        {state.link.payment_code}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void copyPaymentCode(state.link.payment_code!)}
                      className={`px-3.5 py-2 rounded-xl text-xs font-black flex items-center gap-1.5 cursor-pointer transition ${
                        copiedCode ? 'bg-emerald-600 text-white' : 'bg-[#1a3bb0] text-white'
                      }`}
                    >
                      {copiedCode ? <Check size={14} /> : <Copy size={14} />}
                      {copiedCode ? 'Copiado' : 'Copiar'}
                    </button>
                  </div>

                  {/* Pasos cortos para Yape / Plin / Banco */}
                  <div className="pt-2 border-t border-[#d4e0fd]">
                    <button
                      type="button"
                      onClick={() => setShowSteps((v) => !v)}
                      className="w-full flex items-center justify-between text-[11px] font-black text-[#0b2545] cursor-pointer"
                    >
                      <span>¿Cómo pagar con Yape, Plin o tu banco?</span>
                      <ChevronDown size={14} className={`transition-transform ${showSteps ? 'rotate-180' : ''}`} />
                    </button>
                    <AnimatePresence initial={false}>
                      {showSteps && (
                        <m.ol
                          initial={reduced ? false : { opacity: 0, height: 0 }}
                          animate={{ opacity: 1, height: 'auto' }}
                          exit={reduced ? undefined : { opacity: 0, height: 0 }}
                          transition={{ duration: 0.2 }}
                          className="mt-2 space-y-1 text-[11px] text-[#304670] list-decimal list-inside overflow-hidden"
                        >
                          <li>
                            Abre <strong>Yape</strong> (<em>Yapear Servicios</em>), <strong>Plin</strong> o tu banca móvil.
                          </li>
                          <li>
                            Busca la empresa <strong>360pay</strong>.
                          </li>
                          <li>
                            Ingresa el código <strong className="font-mono">{state.link.payment_code}</strong> y confirma{' '}
                            <strong>{formatSoles(state.link.amount_cents)}</strong>.
                          </li>
                        </m.ol>
                      )}
                    </AnimatePresence>
                  </div>
                </div>
              )}

              {/* QR para escanear desde otro celular */}
              {payUrl && (
                <div className="flex flex-col items-center gap-1.5 py-1">
                  <div className="p-2.5 bg-white rounded-2xl border border-[#e1e8f8] shadow-xs kuota-qr-frame">
                    <QrCode value={payUrl} size={136} label={`QR de cobro ${formatSoles(state.link.amount_cents)}`} />
                  </div>
                  <p className="text-[10px] text-[#4a5f7e]">Esta pantalla se actualiza sola al confirmarse tu pago.</p>
                </div>
              )}
            </section>

            <div className="px-4 py-2.5 rounded-2xl bg-white/80 border border-[#e1e8f8] flex items-center gap-2 text-[10.5px] text-[#4a5f7e]">
              <ShieldCheck size={15} className="text-emerald-600 shrink-0" />
              <span>Verifica el nombre del comercio antes de pagar. Kuota nunca pide claves por WhatsApp.</span>
            </div>
          </>
        )}

        {state.kind === 'paid' && (
          <m.section
            initial={reduced ? false : { opacity: 0, scale: 0.94, y: 12 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            transition={{ type: 'spring', stiffness: 360, damping: 26 }}
            className="p-6 bg-white rounded-[28px] border border-emerald-200 shadow-md text-center space-y-3"
            role="status"
          >
            <SuccessBurst size="md" />
            <div>
              <h1 className="text-lg font-black text-[#0b2545]">¡Pago confirmado!</h1>
              <p className="text-xs text-[#4a5f7e] mt-1">
                <strong>{state.link.merchant.name}</strong> ya recibió tu pago.
              </p>
            </div>
            <div className="p-3.5 rounded-2xl bg-[#f7f9ff] border border-[#e1e8f8] text-xs space-y-1.5 text-left">
              <div className="flex justify-between">
                <span className="text-[#4a5f7e]">Monto</span>
                <strong className="text-[#00248b]">{formatSoles(state.link.amount_cents)}</strong>
              </div>
              {state.link.concept && (
                <div className="flex justify-between gap-2">
                  <span className="text-[#4a5f7e]">Concepto</span>
                  <strong className="text-[#0b2545] text-right">{state.link.concept}</strong>
                </div>
              )}
              {state.link.payment_code && (
                <div className="flex justify-between">
                  <span className="text-[#4a5f7e]">Código</span>
                  <strong className="font-mono text-[#0b2545]">{state.link.payment_code}</strong>
                </div>
              )}
            </div>
          </m.section>
        )}
      </div>
    </main>
  );
};
