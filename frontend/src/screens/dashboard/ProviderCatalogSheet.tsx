import React, { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { ApiError, api, type CatalogProduct } from '../../api/client';
import { DialogPanel } from '../../components/DialogPanel';
import { soles } from '../../services/salesReportText';

/** Lo que ofrece un proveedor, de solo lectura: solo productos activos que él mismo registró. */
export const ProviderCatalogSheet: React.FC<{ providerId: string; providerName: string; onClose: () => void }> = ({ providerId, providerName, onClose }) => {
  const [products, setProducts] = useState<CatalogProduct[] | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let alive = true;
    api.getProviderCatalog(providerId)
      .then((r) => alive && setProducts(r.products))
      // Un proveedor sin ficha propia (afiliado fijo) no tiene catálogo: no es un error de conexión.
      .catch((e) => alive && (e instanceof ApiError && e.status === 404 ? setProducts([]) : setError(true)));
    return () => {
      alive = false;
    };
  }, [providerId]);

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40" onClick={onClose}>
      <DialogPanel
        onClose={onClose}
        labelledBy="prov-catalog-title"
        className="w-full max-w-md bg-white rounded-t-3xl p-5 space-y-4 max-h-[85vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h2 id="prov-catalog-title" className="text-base font-black text-[#0b2545] truncate">Catálogo de {providerName}</h2>
          <button type="button" onClick={onClose} aria-label="Cerrar" className="w-9 h-9 rounded-full bg-[#eff3ff] flex items-center justify-center shrink-0"><X size={16} /></button>
        </div>
        {error && <p role="alert" className="text-xs text-[#93000a] bg-[#ffdad6] rounded-2xl p-3 text-center">No pudimos cargar el catálogo. Revisa tu conexión e inténtalo de nuevo.</p>}
        {!error && products === null && <p role="status" className="text-xs text-[#4a5f7e] text-center py-6">Cargando…</p>}
        {products && products.length === 0 && <p className="text-xs text-[#4a5f7e] bg-[#eff3ff] rounded-2xl p-4 text-center">Este proveedor aún no publicó productos. Igual puedes comprarle por monto.</p>}
        {products && products.length > 0 && (
          <ul className="space-y-2">
            {products.map((p) => (
              <li key={p.id} className="p-3 rounded-2xl bg-[#f9f9ff] border border-[#e1e8f8]">
                <p className="text-sm font-bold text-[#0b2545]">{p.name}</p>
                <p className="text-[11px] text-[#4a5f7e]">{soles(p.price_cents)} por unidad · pedido mínimo {p.min_qty}</p>
                {p.variants.length > 0 && <p className="text-[11px] text-[#4a5f7e]">Variantes: {p.variants.map((v) => v.name).join(', ')}</p>}
              </li>
            ))}
          </ul>
        )}
      </DialogPanel>
    </div>
  );
};
