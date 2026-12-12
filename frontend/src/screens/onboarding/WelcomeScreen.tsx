import React, { useEffect, useState } from 'react';
import { API_ORIGIN, api } from '../../api/client';
import { FEE_PCT } from '../../config/fee';
import { CheckCircle2, KeyRound, ShieldCheck, ShoppingBag, Sparkles, Store } from 'lucide-react';

interface WelcomeScreenProps {
  /** A1 v2: "Soy comercio" (MERCHANT) o "Quiero comprar" (BUYER). */
  onSelectRole: (role: 'MERCHANT' | 'BUYER', sessionId: string) => void;
  onLogin: () => void;
  onSessionResolved?: (sessionId: string) => void;
}

export const WelcomeScreen: React.FC<WelcomeScreenProps> = ({ onSelectRole, onLogin, onSessionResolved }) => {
  const [stats, setStats] = useState({ active_businesses: 18500 });
  const [creatingRole, setCreatingRole] = useState<'MERCHANT' | 'BUYER' | null>(null);

  useEffect(() => {
    api.getStats().then(setStats).catch(() => {});
  }, []);

  const handleChoose = async (role: 'MERCHANT' | 'BUYER') => {
    if (creatingRole) return;
    if (role === 'BUYER') {
      onSelectRole(role, `ses_buyer_${Date.now()}`);
      return;
    }
    setCreatingRole(role);
    try {
      const res: any = await api.createSession(role);
      const sid = res?.session_id || `ses_merchant_${Date.now()}`;
      onSessionResolved?.(sid);
      onSelectRole(role, sid);
    } catch {
      onSelectRole(role, `ses_merchant_${Date.now()}`);
    } finally {
      setCreatingRole(null);
    }
  };

  return (
    <div className="flex-1 flex flex-col justify-between p-4.5 bg-gradient-to-b from-[#f9f9ff] via-[#eff3ff] to-[#e6edfd] overflow-y-auto">
      <div className="space-y-3 pt-1">
        <div className="flex items-center justify-between">
          <img
            src="/brand/Kuotalogotiposvg.svg"
            alt="Kuota"
            className="h-8 object-contain drop-shadow-sm"
          />
          <span className="inline-flex items-center gap-1 text-[10px] font-extrabold px-2.5 py-1 rounded-full bg-white/85 text-[#1a3bb0] border border-[#c5cfe8]">
            <Sparkles size={11} /> +{stats.active_businesses.toLocaleString()} comercios
          </span>
        </div>

        {/* A1 · Imagen protagonista (Kuota Commerce + Comercios) */}
        <div className="relative rounded-3xl bg-gradient-to-br from-[#00248b] via-[#1a3bb0] to-[#2e57e5] p-4 text-white overflow-hidden shadow-lg shadow-blue-900/20">
          <div className="absolute -right-6 -top-6 w-28 h-28 rounded-full bg-white/10" aria-hidden="true" />
          <div className="absolute -left-6 -bottom-8 w-24 h-24 rounded-full bg-emerald-400/20" aria-hidden="true" />
          <div className="relative flex items-center gap-3.5">
            <div className="w-16 h-16 rounded-2xl bg-white/15 backdrop-blur border border-white/25 flex flex-col items-center justify-center shrink-0 shadow-inner">
              <CheckCircle2 size={28} className="text-emerald-300" />
              <span className="text-[9px] font-black tracking-wider mt-0.5 text-blue-100">360 PAY</span>
            </div>
            <div className="min-w-0 flex-1 space-y-1">
              <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-400/20 border border-emerald-300/30 text-[10px] font-black text-emerald-200">
                <ShieldCheck size={11} /> Kuota Agentic Commerce · Activo
              </div>
              <p className="text-[11px] text-blue-100 leading-snug">
                Vende con Validador Yape/Plin, WhatsApp y POS al {FEE_PCT}%, o compra con tu Agente IA en la red de comercios vía 360 Pay.
              </p>
            </div>
          </div>
        </div>

        {/* Propuesta en una línea */}
        <h1 className="text-xl font-black text-[#0b2545] tracking-tight leading-snug">
          Tu comercio y tus compras con IA en una sola app.
        </h1>
      </div>

      {/* A1: Dos caminos principales (Soy comercio / Quiero comprar) + Iniciar sesión */}
      <div className="space-y-2.5 pt-4 pb-1">
        {/* Opción 1: Soy comercio (unifica comercio informal DNI y formal RUC) */}
        <button
          type="button"
          disabled={!!creatingRole}
          onClick={() => void handleChoose('MERCHANT')}
          className="w-full text-left p-4 bg-gradient-to-r from-[#00248b] to-[#1a3bb0] text-white rounded-2xl shadow-lg shadow-blue-900/20 active:scale-[0.98] transition cursor-pointer disabled:opacity-70"
        >
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-xl bg-white/15 flex items-center justify-center shrink-0">
              <Store size={22} />
            </div>
            <div className="flex-1">
              <div className="flex items-center justify-between gap-2">
                <span className="font-black text-sm">Soy comercio</span>
                <span className="text-[10px] font-bold bg-white/20 px-2 py-0.5 rounded-full">
                  DNI o RUC · Gratis
                </span>
              </div>
              <p className="text-[11px] text-blue-100 mt-0.5 leading-snug">
                Validador Yape/Plin, Agente WhatsApp, tienda MCP y Kuota POS al {FEE_PCT}% en un solo perfil
              </p>
            </div>
          </div>
        </button>

        {/* Opción 2: Quiero comprar (Kuota Commerce Fase 1 ON · 360 Pay sin recargar saldo) */}
        <button
          type="button"
          onClick={() => handleChoose('BUYER')}
          className="w-full text-left p-3.5 bg-white rounded-2xl border-2 border-[#1a3bb0]/35 hover:border-[#1a3bb0] shadow-sm active:scale-[0.98] transition cursor-pointer"
        >
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-xl bg-[#eff3ff] text-[#1a3bb0] flex items-center justify-center shrink-0">
              <ShoppingBag size={21} />
            </div>
            <div className="flex-1">
              <div className="flex items-center justify-between gap-2">
                <span className="font-black text-sm text-[#0b2545]">Quiero comprar</span>
                <span className="text-[10px] font-bold text-emerald-800 bg-emerald-100 px-2 py-0.5 rounded-full">
                  360 Pay · Activo
                </span>
              </div>
              <p className="text-[11px] text-[#4a5f7e] mt-0.5 leading-snug">
                Fija tus límites de gasto, explora la red de comercios y deja que tu agente genere órdenes 360 Pay
              </p>
            </div>
          </div>
        </button>

        {/* Ya tengo cuenta */}
        <button
          type="button"
          onClick={onLogin}
          className="w-full py-3 rounded-2xl border-2 border-[#1a3bb0]/20 bg-white/60 hover:bg-white text-[#1a3bb0] font-black text-xs flex items-center justify-center gap-2 transition cursor-pointer active:scale-[0.98]"
        >
          <KeyRound size={15} />
          <span>Ya tengo cuenta · Iniciar sesión</span>
        </button>

        <p className="text-[11px] leading-relaxed text-center text-[#4a5f7e] px-2 pb-1">
          Al continuar, aceptas nuestros{' '}
          <a href={`${API_ORIGIN}/legal/terminos`} target="_blank" rel="noopener noreferrer" className="underline font-semibold text-[#1a3bb0] hover:text-[#00248b]">Términos</a> y la{' '}
          <a href={`${API_ORIGIN}/legal/privacidad`} target="_blank" rel="noopener noreferrer" className="underline font-semibold text-[#1a3bb0] hover:text-[#00248b]">Privacidad</a>.
        </p>
      </div>
    </div>
  );
};
