import React, { useState } from 'react';
import { X } from 'lucide-react';
import { api, type PlanSimulation } from '../../api/client';
import { DialogPanel } from '../../components/DialogPanel';
import { solesToCents } from '../../services/cashbookText';
import { dmy, soles } from '../../services/salesReportText';
import { track } from '../../lib/analytics';

/** Simula una compra al crédito sin elegir proveedor: lo que se muestra lo calcula el servidor con tu nivel real. */
export const InstallmentSimulatorDialog: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const [amount, setAmount] = useState('');
  const [sim, setSim] = useState<PlanSimulation | null>(null);
  const [state, setState] = useState<'idle' | 'loading' | 'ok' | 'error'>('idle');
  const [message, setMessage] = useState('');

  const run = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const cents = solesToCents(amount);
    if (cents === null) {
      setState('error');
      setMessage('Escribe un monto válido, por ejemplo 350 o 350.50.');
      return;
    }
    setState('loading');
    try {
      setSim(await api.simulatePlan(cents, 3));
      track('installment_simulated', { amount_cents: cents });
      setState('ok');
    } catch (err) {
      setSim(null);
      setState('error');
      setMessage(err instanceof Error && err.message ? err.message : 'No pudimos simular ahora. Revisa tu conexión e inténtalo de nuevo.');
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40" onClick={onClose}>
      <DialogPanel
        onClose={onClose}
        labelledBy="installment-sim-title"
        className="w-full max-w-md bg-white rounded-t-3xl p-5 space-y-4 max-h-[90vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h2 id="installment-sim-title" className="text-base font-black text-[#0b2545]">Simular una compra</h2>
          <button type="button" onClick={onClose} aria-label="Cerrar" className="w-9 h-9 rounded-full bg-[#eff3ff] flex items-center justify-center">
            <X size={16} />
          </button>
        </div>

        <form onSubmit={run} className="space-y-2">
          <label htmlFor="sim-amount" className="text-xs font-bold text-[#0b2545]">¿Cuánto quieres comprar? (S/)</label>
          <div className="flex gap-2">
            <input
              id="sim-amount"
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="Ej. 350"
              className="flex-1 min-w-0 px-4 h-11 rounded-2xl bg-white border border-[#c5c5d6] text-sm font-bold text-[#0b2545] focus:outline-none focus:border-[#1a3bb0]"
            />
            <button type="submit" disabled={state === 'loading'} className="px-5 h-11 rounded-full bg-[#1a3bb0] text-white text-xs font-bold disabled:opacity-60">
              Simular
            </button>
          </div>
        </form>

        {state === 'loading' && <p role="status" className="text-xs text-[#4a5f7e] text-center py-4">Calculando…</p>}
        {state === 'error' && <p role="alert" className="text-xs text-[#93000a] bg-[#ffdad6] rounded-2xl p-3 text-center">{message}</p>}
        {state === 'ok' && sim && (
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-2">
              <div className="p-3 bg-amber-50 rounded-2xl">
                <p className="text-[10px] font-bold text-amber-800">Pagas ahora ({sim.down_payment_pct}%)</p>
                <p className="text-lg font-black text-amber-900">{soles(sim.down_payment_cents)}</p>
              </div>
              <div className="p-3 bg-[#eff3ff] rounded-2xl">
                <p className="text-[10px] font-bold text-[#4a5f7e]">Financias</p>
                <p className="text-lg font-black text-[#1a3bb0]">{soles(sim.financed_cents)}</p>
              </div>
            </div>

            <ul className="space-y-1.5" aria-label="Cronograma de cuotas">
              {sim.schedule.map((item) => (
                <li key={item.number} className="flex justify-between text-xs p-2.5 bg-[#f9f9ff] rounded-xl border border-[#e1e8f8]">
                  <span className="text-[#4a5f7e]">Cuota {item.number} · vence {dmy(item.due_date)}</span>
                  <span className="font-bold text-[#0b2545]">{soles(item.amount_cents)}</span>
                </li>
              ))}
            </ul>

            <dl className="text-xs space-y-1">
              <div className="flex justify-between"><dt className="text-[#4a5f7e]">Interés</dt><dd className="font-bold text-[#0b2545]">{soles(sim.interest_cents)}</dd></div>
              <div className="flex justify-between"><dt className="text-[#4a5f7e]">Total que devuelves en cuotas</dt><dd className="font-bold text-[#0b2545]">{soles(sim.total_repayment_cents)}</dd></div>
              {sim.tea_pct !== null && (
                <div className="flex justify-between"><dt className="text-[#4a5f7e]">TEA / TCEA</dt><dd className="font-bold text-[#0b2545]">{sim.tea_pct.toFixed(2)} %</dd></div>
              )}
            </dl>
            <p className="text-[11px] text-[#4a5f7e]">
              Es solo una simulación con tu nivel actual (nivel {sim.level}); no reserva crédito ni te compromete. Para comprar, escanea el QR de tu proveedor. Solo puedes tener 1 compra activa a la vez.
            </p>
          </div>
        )}
      </DialogPanel>
    </div>
  );
};
