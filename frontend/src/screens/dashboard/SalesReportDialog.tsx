import React, { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { api, type SalesReport } from '../../api/client';
import { DialogPanel } from '../../components/DialogPanel';

import { PRESETS, dmy, presetRange, reportText, soles, type PresetKey } from '../../services/salesReportText';

export const SalesReportDialog: React.FC<{ onClose: () => void; businessName?: string }> = ({ onClose, businessName }) => {
  const [preset, setPreset] = useState<PresetKey>('month');
  const [report, setReport] = useState<SalesReport | null>(null);
  const [state, setState] = useState<'loading' | 'ok' | 'error'>('loading');

  useEffect(() => {
    let alive = true;
    const { from, to } = presetRange(preset);
    api
      .getSalesReport(from, to)
      .then((r) => alive && (setReport(r), setState('ok')))
      .catch(() => alive && setState('error'));
    return () => {
      alive = false;
    };
  }, [preset]);

  const select = (k: PresetKey) => {
    setState('loading');
    setPreset(k);
  };

  const share = async () => {
    if (!report) return;
    const text = reportText(report, businessName);
    try {
      if (typeof navigator.share === 'function') await navigator.share({ title: 'Reporte de ventas', text });
      else window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank', 'noopener');
    } catch {
      /* el usuario cerró el menú de compartir */
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40" onClick={onClose}>
      <DialogPanel
        onClose={onClose}
        labelledBy="sales-report-title"
        className="w-full max-w-md bg-white rounded-t-3xl p-5 space-y-4 max-h-[90vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h2 id="sales-report-title" className="text-base font-black text-[#0b2545]">Reporte de ventas</h2>
          <button type="button" onClick={onClose} aria-label="Cerrar" className="w-9 h-9 rounded-full bg-[#eff3ff] flex items-center justify-center">
            <X size={16} />
          </button>
        </div>

        <div className="flex gap-1.5" role="tablist" aria-label="Periodo">
          {PRESETS.map((p) => (
            <button
              key={p.key}
              type="button"
              role="tab"
              aria-selected={preset === p.key}
              onClick={() => select(p.key)}
              className={`px-3 py-1.5 rounded-full text-xs font-bold ${preset === p.key ? 'bg-[#1a3bb0] text-white' : 'bg-white border border-[#e1e8f8] text-[#0b2545]'}`}
            >
              {p.label}
            </button>
          ))}
        </div>

        {state === 'loading' && <p role="status" className="text-xs text-[#4a5f7e] text-center py-6">Calculando…</p>}
        {state === 'error' && <p role="alert" className="text-xs text-[#93000a] bg-[#ffdad6] rounded-2xl p-3 text-center">No pudimos generar el reporte. Revisa tu conexión e inténtalo de nuevo.</p>}
        {state === 'ok' && report && (
          <>
            <p className="text-[11px] text-[#4a5f7e]">Del {dmy(report.from)} al {dmy(report.to)}</p>
            {report.count === 0 ? (
              <p className="text-xs text-[#4a5f7e] bg-[#eff3ff] rounded-2xl p-4 text-center">No registraste ventas en este periodo.</p>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-2">
                  <div className="p-3 bg-[#eff3ff] rounded-2xl"><p className="text-[10px] font-bold text-[#4a5f7e]">Total registrado</p><p className="text-lg font-black text-[#0b2545]">{soles(report.total_cents)}</p></div>
                  <div className="p-3 bg-[#eff3ff] rounded-2xl"><p className="text-[10px] font-bold text-[#4a5f7e]">Ventas</p><p className="text-lg font-black text-[#0b2545]">{report.count}</p></div>
                  <div className="p-3 bg-[#eff3ff] rounded-2xl"><p className="text-[10px] font-bold text-[#4a5f7e]">Ticket promedio</p><p className="text-lg font-black text-[#0b2545]">{soles(report.avg_ticket_cents)}</p></div>
                  <div className="p-3 bg-[#eff3ff] rounded-2xl"><p className="text-[10px] font-bold text-[#4a5f7e]">Comprobado</p><p className="text-lg font-black text-[#0b2545]">{soles(report.verified.total_cents)}</p></div>
                </div>
                <p className="text-[11px] text-[#4a5f7e]">
                  Declarado, sin comprobar: {soles(report.declared.total_cents)} ({report.declared.count}). Los avisos del celular y las ventas anotadas a mano no son comprobantes.
                </p>
                <button type="button" onClick={share} className="w-full h-11 rounded-full bg-[#1a3bb0] text-white text-xs font-bold">
                  Compartir por WhatsApp
                </button>
              </>
            )}
          </>
        )}
      </DialogPanel>
    </div>
  );
};
