import React, { useEffect, useState } from 'react';
import { ChevronDown, Compass, HelpCircle, MessageCircle, X } from 'lucide-react';
import { getMerchantId } from '../api/client';
import { hasSupportWhatsApp, supportDisplay, whatsappLink } from '../config/support';
import { feeLabel } from '../config/fee';
import { hapticLight } from '../lib/haptics';

const FAQ: { q: string; a: string }[] = [
  {
    q: '¿Cómo valida Kuota mis Yape y Plin?',
    a: 'El Validador escucha únicamente las notificaciones oficiales de Yape, Plin y bancos autorizados en tu celular, filtra tus pagos salientes y registra automáticamente cada abono recibido con alerta de sonido.'
  },
  {
    q: '¿Cuándo me llega mi plata de cobros con tarjeta?',
    a: 'Los cobros con tarjeta o link de Kuota POS se liquidan en tu cuenta CCI en un plazo máximo de 48 horas hábiles.'
  },
  {
    q: '¿Cuánto cobra Kuota?',
    a: `El Validador Yape/Plin es 0 % comisión. Para cobros con tarjeta/link cobramos ${feeLabel} por transacción y siempre ves el monto neto antes de cobrar.`
  },
  {
    q: '¿Dónde edito mi tienda online y catálogo masivo?',
    a: 'En Kuota Studio (versión PC/web). Todo lo que edites allí se sincroniza en tiempo real con tu celular y con tus agentes de IA.'
  }
];

interface HelpFabProps {
  screenName: string;
  onStartTour?: () => void;
  /** Renderiza el botón ? dentro de la cabecera (sin flotar sobre precios ni tarjetas). */
  inline?: boolean;
}

/** Botón Liquid Glass de ayuda y guía rápida (en cabecera o flotante discreto). */
export const HelpFab: React.FC<HelpFabProps> = ({ screenName, onStartTour, inline = false }) => {
  const [open, setOpen] = useState(false);
  const [openIdx, setOpenIdx] = useState<number | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  const account = getMerchantId();
  const message = `Hola Kuota, necesito ayuda.\nPantalla: ${screenName}${account ? `\nCuenta: …${account.slice(-6)}` : ''}`;

  return (
    <>
      <button
        type="button"
        onClick={() => {
          hapticLight();
          setOpen(true);
        }}
        aria-label="Ayuda, guía rápida y soporte"
        className={
          inline
            ? 'w-10 h-10 rounded-full lg-pill text-[#1A3BB0] flex items-center justify-center cursor-pointer active:scale-95 transition shrink-0'
            : 'fixed right-2.5 sm:right-3.5 z-[55] w-9 h-9 sm:w-10 sm:h-10 rounded-full lg-pill text-[#1A3BB0] flex items-center justify-center cursor-pointer shadow-sm opacity-90 hover:opacity-100'
        }
        style={inline ? undefined : { bottom: 'calc(84px + env(safe-area-inset-bottom, 0px))' }}
      >
        <HelpCircle size={18} strokeWidth={2.2} />
      </button>

      {open && (
        <div
          className="fixed inset-0 z-[65] flex items-end justify-center bg-[#07132b]/45 backdrop-blur-sm"
          onClick={() => setOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Ayuda y soporte"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md bg-[#FFFEFF] rounded-t-[28px] p-5 pb-8 space-y-4 max-h-[85vh] overflow-y-auto shadow-[0_8px_24px_rgba(11,37,69,0.16)]"
          >
            <div className="w-10 h-1 bg-[#AFC5F6] rounded-full mx-auto -mt-1" />
            <div className="flex items-center justify-between">
              <h2 className="font-display text-[20px] font-semibold text-[#0B2545]">Ayuda</h2>
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label="Cerrar"
                className="w-10 h-10 rounded-full bg-[#E6EDFD] flex items-center justify-center cursor-pointer"
              >
                <X size={18} className="text-[#0B2545]" />
              </button>
            </div>

            {onStartTour && (
              <button
                type="button"
                onClick={() => {
                  hapticLight();
                  setOpen(false);
                  onStartTour();
                }}
                className="w-full p-3.5 rounded-[20px] bg-[#E6EDFD] flex items-center justify-between gap-3 text-left cursor-pointer"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <span className="w-10 h-10 rounded-full bg-[#FFFEFF] text-[#1A3BB0] flex items-center justify-center shrink-0">
                    <Compass size={19} />
                  </span>
                  <p className="font-display text-sm font-semibold text-[#0B2545]">Guía interactiva</p>
                </div>
                <span className="font-display text-xs font-semibold text-[#1A3BB0] shrink-0">Abrir →</span>
              </button>
            )}

            <a
              href={whatsappLink(message)}
              target="_blank"
              rel="noopener noreferrer"
              className="w-full h-14 rounded-full lg-btn-primary text-[#FFFEFF] font-display font-semibold text-[15px] flex items-center justify-center gap-2"
            >
              <MessageCircle size={18} />
              {hasSupportWhatsApp ? 'Soporte por WhatsApp' : `Escribir a soporte (${supportDisplay()})`}
            </a>

            <div className="space-y-2">
              <p className="text-[10.5px] font-black text-[#4a5f7e] uppercase tracking-wider px-1">
                Preguntas frecuentes
              </p>
              {FAQ.map((f, i) => (
                <div key={f.q} className="rounded-2xl lg-surface overflow-hidden">
                  <button
                    type="button"
                    aria-expanded={openIdx === i}
                    onClick={() => setOpenIdx(openIdx === i ? null : i)}
                    className="w-full px-3.5 py-3 flex items-center justify-between gap-3 text-left text-xs font-bold text-[#0b2545] cursor-pointer"
                  >
                    {f.q}
                    <ChevronDown
                      size={16}
                      className={`shrink-0 text-[#4a5f7e] transition-transform ${openIdx === i ? 'rotate-180' : ''}`}
                    />
                  </button>
                  {openIdx === i && (
                    <p className="px-3.5 pb-3 text-[12.5px] text-[#4a5f7e] leading-relaxed">{f.a}</p>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </>
  );
};
