import React, { useCallback, useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { api, type CatalogProduct } from '../../api/client';
import { DialogPanel } from '../../components/DialogPanel';
import { useToast } from '../../components/toast-context';
import { solesToCents } from '../../services/cashbookText';
import { soles } from '../../services/salesReportText';

type Form = { id: string | null; name: string; price: string; minQty: string; variants: string; paused: boolean };
const EMPTY: Form = { id: null, name: '', price: '', minQty: '1', variants: '', paused: false };

/** «Mis productos»: lo que el proveedor ofrece a quienes le compran. Los comercios solo ven los activos. */
export const ProviderProductsDialog: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const toast = useToast();
  const [products, setProducts] = useState<CatalogProduct[] | null>(null);
  const [limit, setLimit] = useState(100);
  const [loadError, setLoadError] = useState(false);
  const [form, setForm] = useState<Form | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    setLoadError(false);
    api.getMyProducts().then((r) => { setProducts(r.products); setLimit(r.limit); }).catch(() => setLoadError(true));
  }, []);
  useEffect(load, [load]);

  const edit = (p: CatalogProduct) =>
    setForm({ id: p.id, name: p.name, price: (p.price_cents / 100).toFixed(2), minQty: String(p.min_qty), variants: p.variants.map((v) => v.name).join(', '), paused: p.status === 'PAUSED' });

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form) return;
    const cents = solesToCents(form.price);
    const minQty = Number(form.minQty);
    if (!form.name.trim()) return toast.error('Escribe el nombre del producto.');
    if (cents === null) return toast.error('Escribe un precio válido, por ejemplo 18.50.');
    if (!Number.isInteger(minQty) || minQty < 1) return toast.error('El pedido mínimo debe ser un número entero desde 1.');
    const variants = form.variants.split(',').map((v) => v.trim()).filter(Boolean);
    const draft = { name: form.name.trim(), price_cents: cents, min_qty: minQty, status: (form.paused ? 'PAUSED' : 'ACTIVE') as 'ACTIVE' | 'PAUSED', variants };
    setBusy(true);
    try {
      if (form.id) await api.updateMyProduct(form.id, draft);
      else await api.createMyProduct(draft);
      setForm(null);
      load();
    } catch (err) {
      toast.error(err instanceof Error && err.message ? err.message : 'No pudimos guardar el producto.');
    } finally {
      setBusy(false);
    }
  };

  const toggle = async (p: CatalogProduct) => {
    try {
      await api.updateMyProduct(p.id, { status: p.status === 'PAUSED' ? 'ACTIVE' : 'PAUSED' });
      load();
    } catch {
      toast.error('No pudimos cambiar el estado. Inténtalo de nuevo.');
    }
  };

  const remove = async (p: CatalogProduct) => {
    try {
      await api.deleteMyProduct(p.id);
      load();
    } catch {
      toast.error('No pudimos borrar el producto. Inténtalo de nuevo.');
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40" onClick={onClose}>
      <DialogPanel
        onClose={onClose}
        labelledBy="my-products-title"
        className="w-full max-w-md bg-white rounded-t-3xl p-5 space-y-4 max-h-[90vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h2 id="my-products-title" className="text-base font-black text-[#0b2545]">Mis productos</h2>
          <button type="button" onClick={onClose} aria-label="Cerrar" className="w-9 h-9 rounded-full bg-[#eff3ff] flex items-center justify-center"><X size={16} /></button>
        </div>

        {form ? (
          <form onSubmit={save} className="space-y-3">
            <div>
              <label htmlFor="pp-name" className="text-xs font-bold text-[#0b2545]">Nombre</label>
              <input id="pp-name" value={form.name} maxLength={80} onChange={(e) => setForm({ ...form, name: e.target.value })} className="w-full px-3 h-11 rounded-2xl border border-[#c5c5d6] text-sm" />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label htmlFor="pp-price" className="text-xs font-bold text-[#0b2545]">Precio por unidad (S/)</label>
                <input id="pp-price" inputMode="decimal" value={form.price} onChange={(e) => setForm({ ...form, price: e.target.value })} className="w-full px-3 h-11 rounded-2xl border border-[#c5c5d6] text-sm" />
              </div>
              <div>
                <label htmlFor="pp-min" className="text-xs font-bold text-[#0b2545]">Pedido mínimo (unidades)</label>
                <input id="pp-min" inputMode="numeric" value={form.minQty} onChange={(e) => setForm({ ...form, minQty: e.target.value })} className="w-full px-3 h-11 rounded-2xl border border-[#c5c5d6] text-sm" />
              </div>
            </div>
            <div>
              <label htmlFor="pp-var" className="text-xs font-bold text-[#0b2545]">Variantes (separadas por coma, opcional)</label>
              <input id="pp-var" value={form.variants} placeholder="Ej. Extra, Superior" onChange={(e) => setForm({ ...form, variants: e.target.value })} className="w-full px-3 h-11 rounded-2xl border border-[#c5c5d6] text-sm" />
            </div>
            <label className="flex items-center gap-2 text-xs text-[#0b2545]">
              <input type="checkbox" checked={form.paused} onChange={(e) => setForm({ ...form, paused: e.target.checked })} />
              Pausado (los comercios no lo ven)
            </label>
            <div className="flex gap-2">
              <button type="button" onClick={() => setForm(null)} className="flex-1 h-11 rounded-full border border-[#c5c5d6] text-xs font-bold text-[#0b2545]">Cancelar</button>
              <button type="submit" disabled={busy} className="flex-1 h-11 rounded-full bg-[#1a3bb0] text-white text-xs font-bold disabled:opacity-60">{busy ? 'Guardando…' : 'Guardar'}</button>
            </div>
          </form>
        ) : (
          <>
            {loadError && (
              <div role="alert" className="text-xs text-[#93000a] bg-[#ffdad6] rounded-2xl p-3 text-center space-y-2">
                <p>No pudimos cargar tus productos.</p>
                <button type="button" onClick={load} className="font-bold underline">Reintentar</button>
              </div>
            )}
            {!loadError && products === null && <p role="status" className="text-xs text-[#4a5f7e] text-center py-6">Cargando…</p>}
            {products && products.length === 0 && <p className="text-xs text-[#4a5f7e] bg-[#eff3ff] rounded-2xl p-4 text-center">Aún no tienes productos. Agrega lo que vendes para que los comercios lo vean antes de comprarte.</p>}
            {products && products.length > 0 && (
              <ul className="space-y-2">
                {products.map((p) => (
                  <li key={p.id} className="p-3 rounded-2xl bg-[#f9f9ff] border border-[#e1e8f8] space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-sm font-bold text-[#0b2545] truncate">{p.name}</p>
                        <p className="text-[11px] text-[#4a5f7e]">{soles(p.price_cents)} por unidad · mínimo {p.min_qty}{p.variants.length > 0 ? ` · ${p.variants.map((v) => v.name).join(', ')}` : ''}</p>
                      </div>
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-black shrink-0 ${p.status === 'PAUSED' ? 'bg-slate-200 text-slate-700' : 'bg-emerald-100 text-emerald-800'}`}>{p.status === 'PAUSED' ? 'Pausado' : 'Activo'}</span>
                    </div>
                    <div className="flex gap-3 text-xs font-bold text-[#1a3bb0]">
                      <button type="button" onClick={() => edit(p)}>Editar</button>
                      <button type="button" onClick={() => void toggle(p)}>{p.status === 'PAUSED' ? 'Activar' : 'Pausar'}</button>
                      <button type="button" onClick={() => void remove(p)} className="text-[#93000a]">Borrar</button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            {products && (
              <button type="button" disabled={products.length >= limit} onClick={() => setForm(EMPTY)} className="w-full h-11 rounded-full bg-[#1a3bb0] text-white text-xs font-bold disabled:opacity-50">
                {products.length >= limit ? `Llegaste al máximo de ${limit} productos` : 'Agregar producto'}
              </button>
            )}
          </>
        )}
      </DialogPanel>
    </div>
  );
};
