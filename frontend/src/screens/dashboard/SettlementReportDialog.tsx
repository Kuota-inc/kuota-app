import React, { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { getSettlementReport, type SettlementReport } from '../../api/payments';
import { DialogPanel } from '../../components/DialogPanel';
import { PRESETS, dmy, presetRange, soles, type PresetKey } from '../../services/salesReportText';

/** Liquidaciones de los cobros por link: bruto, comisión, IGV, neto y cuánto ya se abonó. Todo lo calcula el servidor. */
export const SettlementReportDialog: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const [preset, setPreset] = useState<PresetKey>('month');
  const [report, setReport] = useState<SettlementReport | null>(null);
  const [state, setState] = useState<'loading' | 'ok' | 'error'>('loading');

  useEffect(() => {
    let alive = true;
    const { from, to } = presetRange(preset);
    getSettlementReport(from, to)
      .then((r) => alive && (setReport(r), setState('ok')))
      .catch(() => alive && setState('error'));
    return () => {
      alive = false;
    };
  }, [preset]);

  const t = report?.totals;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40" onClick={onClose}>
      <DialogPanel
        onClose={onClose}
        labelledBy="settlement-report-title"
        className="w-full max-w-md bg-white rounded-t-3xl p-5 space-y-4 max-h-[90vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h2 id="settlement-report-title" className="text-base font-black text-[#0b2545]">Liquidaciones</h2>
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
              onClick={() => { setState('loading'); setPreset(p.key); }}
              className={`px-3 py-1.5 rounded-full text-xs font-bold ${preset === p.key ? 'bg-[#1a3bb0] text-white' : 'bg-white border border-[#e1e8f8] text-[#0b2545]'}`}
            >
              {p.label}
            </button>
          ))}
        </div>

        {state === 'loading' && <p role="status" className="text-xs text-[#4a5f7e] text-center py-6">Calculando…</p>}
        {state === 'error' && <p role="alert" className="text-xs text-[#93000a] bg-[#ffdad6] rounded-2xl p-3 text-center">No pudimos cargar tus liquidaciones. Revisa tu conexión e inténtalo de nuevo.</p>}
        {state === 'ok' && report && t && (
          <>
            <p className="text-[11px] text-[#4a5f7e]">Cobros por link pagados del {dmy(report.from)} al {dmy(report.to)}</p>
            {t.count === 0 ? (
              <p className="text-xs text-[#4a5f7e] bg-[#eff3ff] rounded-2xl p-4 text-center">No tuviste cobros pagados en este periodo.</p>
            ) : (
              <>
                {t.overdue_count > 0 && (
                  <p role="alert" className="text-xs text-[#7a5200] bg-[#fff8e6] border border-[#f5deb3] rounded-2xl p-3">
                    {t.overdue_count} cobro(s) pasaron el plazo estimado y aún no se liquidan. Escríbenos por el WhatsApp oficial para revisarlos.
                  </p>
                )}
                <div className="grid grid-cols-2 gap-2">
                  <div className="p-3 bg-[#eff3ff] rounded-2xl"><p className="text-[10px] font-bold text-[#4a5f7e]">Cobrado ({t.count})</p><p className="text-lg font-black text-[#0b2545]">{soles(t.gross_cents)}</p></div>
                  <div className="p-3 bg-[#eff3ff] rounded-2xl"><p className="text-[10px] font-bold text-[#4a5f7e]">Neto a recibir</p><p className="text-lg font-black text-[#0b2545]">{soles(t.net_cents)}</p></div>
                  <div className="p-3 bg-[#eff3ff] rounded-2xl"><p className="text-[10px] font-bold text-[#4a5f7e]">Comisión (sin IGV)</p><p className="text-sm font-black text-[#0b2545]">{soles(t.fee_base_cents)}</p></div>
                  <div className="p-3 bg-[#eff3ff] rounded-2xl"><p className="text-[10px] font-bold text-[#4a5f7e]">IGV de la comisión</p><p className="text-sm font-black text-[#0b2545]">{soles(t.igv_cents)}</p></div>
                  <div className="p-3 bg-emerald-50 rounded-2xl"><p className="text-[10px] font-bold text-emerald-800">Liquidado</p><p className="text-sm font-black text-emerald-900">{soles(t.settled_cents)}</p></div>
                  <div className="p-3 bg-amber-50 rounded-2xl"><p className="text-[10px] font-bold text-amber-800">Por liquidar</p><p className="text-sm font-black text-amber-900">{soles(t.pending_cents)}</p></div>
                </div>
                <ul className="divide-y divide-[#eef2fb] text-xs" aria-label="Detalle por día">
                  {[...report.by_day].reverse().map((d) => (
                    <li key={d.day} className="py-2 flex items-center justify-between gap-2">
                      <span className="text-[#4a5f7e]">{dmy(d.day)} · {d.count} cobro{d.count === 1 ? '' : 's'}</span>
                      <span className="font-bold text-[#0b2545]">{soles(d.net_cents)}</span>
                    </li>
                  ))}
                </ul>
              </>
            )}
            {!report.payout_tracking && (
              <p className="text-[11px] text-[#4a5f7e]">«Liquidado» indica que el cobro fue confirmado para abono. El seguimiento de la transferencia al banco todavía no está disponible.</p>
            )}
          </>
        )}
      </DialogPanel>
    </div>
  );
};
