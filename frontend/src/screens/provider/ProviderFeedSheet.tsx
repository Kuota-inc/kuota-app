import React, { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { api, type ProviderFeedItem } from '../../api/client';
import { DialogPanel } from '../../components/DialogPanel';
import { agoText } from '../../services/agoText';

/** Avisos del Proveedor: pedidos nuevos y compras saldadas, tomados de sus pedidos reales. */
export const ProviderFeedSheet: React.FC<{ onClose: () => void; onSeen: () => void }> = ({ onClose, onSeen }) => {
  const [items, setItems] = useState<ProviderFeedItem[] | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let alive = true;
    api
      .getProviderNotificationFeed()
      .then((r) => {
        if (!alive) return;
        setItems(r.items);
        // Solo se marcan como vistos cuando la persona realmente los pudo ver.
        void api.markProviderNotificationsSeen().then(() => alive && onSeen()).catch(() => {});
      })
      .catch(() => alive && setError(true));
    return () => {
      alive = false;
    };
  }, [onSeen]);

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40" onClick={onClose}>
      <DialogPanel
        onClose={onClose}
        labelledBy="provider-feed-title"
        className="w-full max-w-md bg-white rounded-t-3xl p-5 space-y-4 max-h-[85vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h2 id="provider-feed-title" className="text-base font-black text-[#0b2545]">Avisos</h2>
          <button type="button" onClick={onClose} aria-label="Cerrar" className="w-9 h-9 rounded-full bg-[#eff3ff] flex items-center justify-center">
            <X size={16} />
          </button>
        </div>
        {error && <p role="alert" className="text-xs text-[#93000a] bg-[#ffdad6] rounded-2xl p-3 text-center">No pudimos cargar tus avisos. Revisa tu conexión e inténtalo de nuevo.</p>}
        {!error && items === null && <p role="status" className="text-xs text-[#4a5f7e] text-center py-6">Cargando…</p>}
        {items && items.length === 0 && (
          <p className="text-xs text-[#4a5f7e] bg-[#eff3ff] rounded-2xl p-4 text-center">
            Aún no tienes avisos. Cuando un comercio te haga un pedido con crédito Kuota, aparecerá aquí.
          </p>
        )}
        {items && items.length > 0 && (
          <ul className="space-y-2">
            {items.map((it) => (
              <li key={it.id} className="p-3 rounded-2xl bg-[#f9f9ff] border border-[#e1e8f8] flex gap-2.5">
                <span aria-hidden="true" className={`mt-1.5 w-2 h-2 rounded-full shrink-0 ${it.unread ? 'bg-[#1a3bb0]' : 'bg-transparent'}`} />
                <div className="min-w-0">
                  <p className="text-xs font-bold text-[#0b2545]">{it.title}{it.unread && <span className="sr-only"> (nuevo)</span>}</p>
                  <p className="text-[11px] text-[#4a5f7e] leading-snug">{it.body}</p>
                  <p className="text-[10px] text-[#8090ad] mt-0.5">{agoText(it.at)}</p>
                </div>
              </li>
            ))}
          </ul>
        )}
        <p className="text-[11px] text-[#4a5f7e]">Por ahora los avisos se ven dentro de la app; el aviso al celular (push) todavía no está disponible.</p>
      </DialogPanel>
    </div>
  );
};
