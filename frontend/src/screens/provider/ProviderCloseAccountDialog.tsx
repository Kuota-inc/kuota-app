import React, { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { api } from '../../api/client';
import { DialogPanel } from '../../components/DialogPanel';
import { useToast } from '../../components/toast-context';

/** Baja de cuenta del proveedor: primero lo que la impide, luego el PIN. El servidor anonimiza y conserva lo que la ley exige. */
export const ProviderCloseAccountDialog: React.FC<{ onClose: () => void; onClosed: () => void }> = ({ onClose, onClosed }) => {
  const toast = useToast();
  const [check, setCheck] = useState<{ can_close: boolean; blockers: Array<{ code: string; message: string }> } | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [pin, setPin] = useState('');
  const [reason, setReason] = useState('');
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.getProviderClosureCheck().then(setCheck).catch(() => setLoadError(true));
  }, []);

  const submit = async () => {
    setBusy(true);
    try {
      await api.closeProviderAccount(pin, reason.trim());
      toast.success('Cerramos tu cuenta y borramos tus datos personales.');
      onClosed();
    } catch (err) {
      toast.error(err instanceof Error && err.message ? err.message : 'No pudimos cerrar tu cuenta.');
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40" onClick={onClose}>
      <DialogPanel
        onClose={onClose}
        labelledBy="prov-close-title"
        className="w-full max-w-md bg-white rounded-t-3xl p-5 space-y-4 max-h-[90vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h2 id="prov-close-title" className="text-base font-black text-[#0b2545]">Cerrar mi cuenta</h2>
          <button type="button" onClick={onClose} aria-label="Cerrar" className="w-9 h-9 rounded-full bg-[#eff3ff] flex items-center justify-center"><X size={16} /></button>
        </div>
        {!check && !loadError && <p className="text-xs text-[#4a5f7e]">Revisando tu cuenta…</p>}
        {loadError && <p className="text-xs text-red-600">No pudimos revisar tu cuenta. Inténtalo de nuevo.</p>}
        {check && !check.can_close && (
          <>
            <p className="text-xs text-[#4a5f7e]">Todavía no podemos cerrar tu cuenta:</p>
            <ul className="space-y-2">
              {check.blockers.map((b) => (
                <li key={b.code} className="p-3 rounded-2xl bg-amber-50 border border-amber-200 text-[11px] text-amber-900 leading-snug">{b.message}</li>
              ))}
            </ul>
          </>
        )}
        {check?.can_close && (
          <>
            <div className="p-3 rounded-2xl bg-red-50 border border-red-200 text-[11px] text-red-900 leading-snug space-y-1.5">
              <p><b>Esto no se puede deshacer.</b> Borramos razón social, RUC, celular, cuenta de abono, catálogo y logo, y cerramos tu sesión.</p>
              <p>Por ley conservamos, sin tus datos personales, el registro de las compras que ya se hicieron contigo.</p>
            </div>
            <div className="space-y-1">
              <label htmlFor="pc-reason" className="text-[11px] font-bold text-[#4a5f7e]">¿Por qué te vas? (opcional)</label>
              <textarea id="pc-reason" maxLength={200} rows={2} value={reason} onChange={(e) => setReason(e.target.value)} className="w-full px-3 py-2 rounded-xl bg-[#eff3ff] border border-[#c5c5d6] text-xs" />
            </div>
            <div className="space-y-1">
              <label htmlFor="pc-pin" className="text-[11px] font-bold text-[#4a5f7e]">Confirma con tu PIN</label>
              <input id="pc-pin" type="password" inputMode="numeric" autoComplete="off" maxLength={6} value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} className="w-full px-3 h-11 rounded-2xl border border-[#c5c5d6] text-sm tracking-widest" />
            </div>
            <label className="flex items-start gap-2 text-[11px] text-[#151c27] cursor-pointer">
              <input type="checkbox" checked={sure} onChange={(e) => setSure(e.target.checked)} className="mt-0.5" />
              <span>Entiendo que mi cuenta se cerrará y no podré recuperarla.</span>
            </label>
            <button type="button" disabled={pin.length !== 6 || !sure || busy} onClick={submit} className="w-full h-12 rounded-full bg-red-600 hover:bg-red-700 text-white text-xs font-bold disabled:opacity-50 cursor-pointer">
              {busy ? 'Cerrando…' : 'Cerrar mi cuenta definitivamente'}
            </button>
          </>
        )}
      </DialogPanel>
    </div>
  );
};
