import React, { useState } from 'react';
import { api } from '../../api/client';
import { solesToCents } from '../../services/cashbookText';

interface Product { id: string; name: string; price_cents: number }

/** Una fila del catálogo con edición en el lugar y borrado con confirmación. */
export const CatalogRow: React.FC<{ product: Product; onChanged: () => void }> = ({ product, onChanged }) => {
  const [mode, setMode] = useState<'view' | 'edit' | 'confirm'>('view');
  const [name, setName] = useState(product.name);
  const [price, setPrice] = useState((product.price_cents / 100).toFixed(2));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const run = async (job: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await job();
      setMode('view');
      onChanged();
    } catch (err: any) {
      setError(err?.message || 'No pudimos guardar el cambio.');
    } finally {
      setBusy(false);
    }
  };

  const save = (e: React.FormEvent) => {
    e.preventDefault();
    const cents = solesToCents(price);
    if (cents === null) return setError('Ingresa un precio mayor a S/ 0.');
    if (name.trim().length < 2) return setError('Escribe el nombre del producto.');
    void run(() => api.updateProduct(product.id, { name: name.trim(), price_cents: cents }));
  };

  if (mode === 'edit') {
    return (
      <form onSubmit={save} className="p-3 rounded-2xl bg-[#eff3ff] space-y-2">
        <input aria-label="Nombre del producto" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} className="w-full p-2 rounded-xl border border-[#c5c5d6] text-xs" />
        <input aria-label="Precio en soles" inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} className="w-full p-2 rounded-xl border border-[#c5c5d6] text-xs" />
        {error && <p role="alert" className="text-[11px] text-[#93000a]">{error}</p>}
        <div className="flex gap-2">
          <button type="button" onClick={() => { setMode('view'); setError(''); }} className="flex-1 h-9 rounded-full bg-white border border-[#c5c5d6] text-[11px] font-bold">Cancelar</button>
          <button type="submit" disabled={busy} className="flex-1 h-9 rounded-full bg-[#1a3bb0] text-white text-[11px] font-bold disabled:opacity-60">{busy ? 'Guardando…' : 'Guardar'}</button>
        </div>
      </form>
    );
  }

  return (
    <div className="p-3 rounded-2xl bg-[#eff3ff]">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-bold text-[#151c27] truncate">{product.name}</span>
        <span className="text-xs font-black text-[#00248b] shrink-0">S/ {(product.price_cents / 100).toFixed(2)}</span>
      </div>
      {mode === 'confirm' ? (
        <div className="mt-2 flex items-center gap-2">
          <span className="text-[11px] text-[#151c27] flex-1">¿Borrar este producto?</span>
          <button type="button" onClick={() => setMode('view')} className="px-3 h-8 rounded-full bg-white border border-[#c5c5d6] text-[11px] font-bold">No</button>
          <button type="button" disabled={busy} onClick={() => void run(() => api.deleteProduct(product.id))} className="px-3 h-8 rounded-full bg-[#93000a] text-white text-[11px] font-bold disabled:opacity-60">Sí, borrar</button>
        </div>
      ) : (
        <div className="mt-1.5 flex gap-3">
          <button type="button" onClick={() => setMode('edit')} aria-label={`Editar ${product.name}`} className="text-[11px] font-bold text-[#1a3bb0]">Editar</button>
          <button type="button" onClick={() => setMode('confirm')} aria-label={`Borrar ${product.name}`} className="text-[11px] font-bold text-[#93000a]">Borrar</button>
        </div>
      )}
      {error && <p role="alert" className="mt-1 text-[11px] text-[#93000a]">{error}</p>}
    </div>
  );
};
