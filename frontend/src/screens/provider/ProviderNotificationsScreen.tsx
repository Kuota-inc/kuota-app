import React, { useState } from 'react';
import { api } from '../../api/client';
import { Bell, ShieldCheck, Zap, ArrowRight, Building2 } from 'lucide-react';

interface ProviderNotificationsScreenProps {
  onNext: () => void;
}

export const ProviderNotificationsScreen: React.FC<ProviderNotificationsScreenProps> = ({ onNext }) => {
  const [submitting, setSubmitting] = useState<boolean>(false);

  const handleGrant = async () => {
    setSubmitting(true);
    try {
      await api.saveProviderNotifications('GRANTED');
      onNext();
    } catch {
      onNext();
    } finally {
      setSubmitting(false);
    }
  };

  const handleSkip = async () => {
    try {
      await api.saveProviderNotifications('SKIPPED');
      onNext();
    } catch {
      onNext();
    }
  };

  return (
    <div className="flex-1 p-5 space-y-4 bg-[#f9f9ff] flex flex-col justify-between">
      <div className="space-y-4">
        {/* Progress Bar */}
        <div className="space-y-1.5 pt-1">
          <div className="flex justify-between items-center text-xs font-semibold text-[#4a5f7e]">
            <span>Paso 5 de 6</span>
            <span className="text-[#1a3bb0]">Configuración Final</span>
          </div>
          <div className="h-1.5 w-full bg-[#e1e8f8] rounded-full overflow-hidden">
            <div className="h-full bg-[#1a3bb0] w-full rounded-full transition-all duration-300"></div>
          </div>
        </div>

        {/* Heading */}
        <div className="text-center space-y-1 pt-1">
          <div className="w-12 h-12 mx-auto bg-blue-100 text-[#1a3bb0] rounded-full flex items-center justify-center">
            <Bell size={24} />
          </div>
          <h1 className="text-xl font-black text-[#0b2545] tracking-tight">
            Notificaciones y Alertas en Vivo
          </h1>
          <p className="text-xs text-[#4a5f7e]">
            Entérate al instante cuando un comerciante solicite mercadería o pague una cuota.
          </p>
        </div>

        {/* Qué avisos recibirá: descripción, sin cifras de ejemplo (no se muestran datos que no son reales) */}
        <div className="p-4 bg-gradient-to-br from-[#0b2545] to-[#1a3bb0] rounded-3xl text-white shadow-xl space-y-2.5">
          <div className="flex items-center gap-2">
            <Building2 size={18} className="text-blue-300" />
            <span className="text-xs font-bold">Recibirás un aviso cuando…</span>
          </div>
          <ul className="space-y-1.5 text-[11px] text-blue-100">
            <li className="p-2.5 bg-white/10 rounded-2xl">Un comercio te haga un pedido con crédito Kuota.</li>
            <li className="p-2.5 bg-white/10 rounded-2xl">Se acredite un pago o una cuota de tus clientes.</li>
            <li className="p-2.5 bg-white/10 rounded-2xl">Tu cuenta de abono necesite una acción.</li>
          </ul>
        </div>

        {/* 3 Pillars */}
        <div className="grid grid-cols-3 gap-2 text-center text-xs">
          <div className="p-2 bg-white rounded-xl border border-slate-100 shadow-sm">
            <Zap size={16} className="text-amber-500 mx-auto mb-1" />
            <div className="font-bold text-[#0b2545] text-[11px]">Alertas 0s</div>
            <div className="text-[10px] text-[#4a5f7e]">En tiempo real</div>
          </div>
          <div className="p-2 bg-white rounded-xl border border-slate-100 shadow-sm">
            <ShieldCheck size={16} className="text-[#1a3bb0] mx-auto mb-1" />
            <div className="font-bold text-[#0b2545] text-[11px]">100% Seguro</div>
            <div className="text-[10px] text-[#4a5f7e]">Datos cifrados</div>
          </div>
          <div className="p-2 bg-white rounded-xl border border-slate-100 shadow-sm">
            <Bell size={16} className="text-emerald-700 mx-auto mb-1" />
            <div className="font-bold text-[#0b2545] text-[11px]">Cero Spam</div>
            <div className="text-[10px] text-[#4a5f7e]">Solo operaciones</div>
          </div>
        </div>
      </div>

      {/* Action Buttons */}
      <div className="space-y-2 pt-3 pb-1">
        <button
          onClick={handleGrant}
          disabled={submitting}
          className="w-full py-3.5 px-4 bg-gradient-to-r from-[#00248b] to-[#1a3bb0] hover:from-[#1a3bb0] hover:to-[#00248b] text-white rounded-2xl font-bold text-sm shadow-lg shadow-blue-900/20 active:scale-[0.98] transition flex items-center justify-center gap-2"
        >
          <span>Permitir notificaciones</span>
          <ArrowRight size={16} />
        </button>

        <button
          onClick={handleSkip}
          className="w-full py-2 text-xs font-bold text-[#4a5f7e] hover:text-[#0b2545] transition"
        >
          Ahora no, configurar luego
        </button>
      </div>
    </div>
  );
};
