// Red de Comercios Kuota Commerce · Directorio vivo para el usuario que compra (Fase 1 · 360 Pay Modo A).
import React, { useCallback, useEffect, useState } from 'react';
import { v3Api, type BuyerNetworkStore } from '../../api/v3';
import {
  BadgeCheck,
  Bot,
  ExternalLink,
  MapPin,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Store,
  Truck
} from 'lucide-react';

interface BuyerNetworkViewProps {
  onShopWithAgent: (storeSlug: string, storeName: string, prompt?: string) => void;
}

const soles = (cents: number) =>
  `S/ ${(Number(cents || 0) / 100).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const DELIVERY_LABEL: Record<string, string> = {
  PICKUP: 'Recojo',
  LOCAL: 'Delivery local',
  PROVINCE: 'Provincias'
};

export const BuyerNetworkView: React.FC<BuyerNetworkViewProps> = ({ onShopWithAgent }) => {
  const [query, setQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('ALL');
  const [selectedDistrict, setSelectedDistrict] = useState('ALL');
  const [stores, setStores] = useState<BuyerNetworkStore[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  const [districts, setDistricts] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchStores = useCallback(async (q: string, category: string, district: string) => {
    setLoading(true);
    setError(null);
    try {
      const res = await v3Api.getBuyerNetworkStores({
        q: q || undefined,
        category: category !== 'ALL' ? category : undefined,
        district: district !== 'ALL' ? district : undefined
      });
      setStores(res.stores || []);
      if (Array.isArray(res.categories) && res.categories.length > 0) setCategories(res.categories);
      if (Array.isArray(res.districts) && res.districts.length > 0) setDistricts(res.districts);
    } catch (e: any) {
      setError(e?.message || 'No pudimos cargar la red de comercios.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const t = window.setTimeout(() => {
      void fetchStores(query, selectedCategory, selectedDistrict);
    }, query ? 260 : 0);
    return () => window.clearTimeout(t);
  }, [query, selectedCategory, selectedDistrict, fetchStores]);

  return (
    <div className="flex-1 p-4 space-y-3.5 bg-[#f9f9ff] overflow-y-auto pb-8">
      {/* Cabecera Red Kuota Commerce */}
      <div className="flex items-start justify-between gap-2">
        <div>
          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[10px] font-black uppercase">
            <ShieldCheck size={11} /> 360 Pay · Sin recargar saldo
          </span>
          <h1 className="text-lg font-black text-[#0b2545] tracking-tight mt-1">Red Kuota Commerce</h1>
          <p className="text-[11px] text-[#4a5f7e]">
            {loading ? 'Buscando comercios disponibles…' : `${stores.length} ${stores.length === 1 ? 'comercio verificado' : 'comercios verificados'} listos para tu agente`}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void fetchStores(query, selectedCategory, selectedDistrict)}
          aria-label="Actualizar red de comercios"
          className="p-2 rounded-xl bg-white border border-[#dbe3f6] text-[#1a3bb0] cursor-pointer shrink-0"
        >
          <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />
        </button>
      </div>

      {/* Buscador */}
      <div className="flex items-center gap-2 h-11 px-3.5 rounded-2xl bg-white border border-[#c5cfe8] focus-within:ring-2 focus-within:ring-[#1a3bb0]/30 shadow-xs">
        <Search size={16} className="text-[#4a5f7e] shrink-0" />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Buscar tienda, producto o rubro…"
          className="flex-1 bg-transparent outline-none text-xs font-semibold text-[#0b2545]"
        />
      </div>

      {/* Filtros de categoría y distrito */}
      {(categories.length > 0 || districts.length > 0) && (
        <div className="space-y-2">
          {categories.length > 0 && (
            <div className="flex gap-1.5 overflow-x-auto pb-0.5">
              <button
                type="button"
                onClick={() => setSelectedCategory('ALL')}
                className={`px-3 py-1 rounded-full text-[11px] font-black whitespace-nowrap border cursor-pointer ${
                  selectedCategory === 'ALL'
                    ? 'bg-[#00248b] text-white border-[#00248b]'
                    : 'bg-white text-[#4a5f7e] border-[#dbe3f6]'
                }`}
              >
                Todos los rubros
              </button>
              {categories.map((cat) => (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setSelectedCategory(cat)}
                  className={`px-3 py-1 rounded-full text-[11px] font-bold whitespace-nowrap border cursor-pointer ${
                    selectedCategory === cat
                      ? 'bg-[#00248b] text-white border-[#00248b]'
                      : 'bg-white text-[#4a5f7e] border-[#dbe3f6]'
                  }`}
                >
                  {cat}
                </button>
              ))}
            </div>
          )}

          {districts.length > 1 && (
            <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
              <MapPin size={12} className="text-[#4a5f7e] shrink-0" />
              <button
                type="button"
                onClick={() => setSelectedDistrict('ALL')}
                className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold whitespace-nowrap border cursor-pointer ${
                  selectedDistrict === 'ALL'
                    ? 'bg-[#eff3ff] text-[#00248b] border-[#1a3bb0]'
                    : 'bg-white text-[#4a5f7e] border-[#dbe3f6]'
                }`}
              >
                Todo Perú
              </button>
              {districts.map((dist) => (
                <button
                  key={dist}
                  type="button"
                  onClick={() => setSelectedDistrict(dist)}
                  className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold whitespace-nowrap border cursor-pointer ${
                    selectedDistrict === dist
                      ? 'bg-[#eff3ff] text-[#00248b] border-[#1a3bb0]'
                      : 'bg-white text-[#4a5f7e] border-[#dbe3f6]'
                  }`}
                >
                  {dist}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Estados de error / carga / vacío / lista */}
      {error ? (
        <div className="p-5 rounded-3xl bg-white border border-red-200 text-center space-y-2.5">
          <p className="text-xs font-bold text-red-700">{error}</p>
          <button
            type="button"
            onClick={() => void fetchStores(query, selectedCategory, selectedDistrict)}
            className="px-4 py-2 rounded-xl bg-[#00248b] text-white text-xs font-black cursor-pointer"
          >
            Reintentar
          </button>
        </div>
      ) : loading && stores.length === 0 ? (
        <div className="space-y-3">
          {[0, 1, 2].map((n) => (
            <div key={n} className="p-4 rounded-3xl bg-white border border-[#e1e8f8] animate-pulse space-y-2.5">
              <div className="flex items-center gap-3">
                <div className="w-11 h-11 rounded-2xl bg-[#e7eefe]" />
                <div className="flex-1 space-y-1.5">
                  <div className="h-3.5 w-36 rounded bg-[#e7eefe]" />
                  <div className="h-2.5 w-48 rounded bg-[#eff3ff]" />
                </div>
              </div>
              <div className="h-9 rounded-xl bg-[#eff3ff]" />
            </div>
          ))}
        </div>
      ) : stores.length === 0 ? (
        <div className="p-6 rounded-3xl bg-white border border-[#e1e8f8] text-center space-y-2">
          <Store size={26} className="mx-auto text-[#94a3b8]" />
          <p className="text-xs font-black text-[#0b2545]">No encontramos comercios con ese filtro</p>
          <p className="text-[11px] text-[#4a5f7e]">Prueba otra búsqueda o limpia los filtros para ver toda la red Kuota Commerce.</p>
          {(query || selectedCategory !== 'ALL' || selectedDistrict !== 'ALL') && (
            <button
              type="button"
              onClick={() => {
                setQuery('');
                setSelectedCategory('ALL');
                setSelectedDistrict('ALL');
              }}
              className="px-4 py-2 rounded-xl bg-[#eff3ff] text-[#00248b] text-xs font-black cursor-pointer"
            >
              Ver todos los comercios
            </button>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {stores.map((st) => (
            <article key={st.slug} className="p-4 rounded-3xl bg-white border border-[#e1e8f8] shadow-xs space-y-3">
              <div className="flex items-start gap-3">
                {st.logo_url ? (
                  <img
                    src={st.logo_url}
                    alt={st.title}
                    className="w-12 h-12 rounded-2xl object-cover border border-[#e1e8f8] shrink-0"
                  />
                ) : (
                  <div
                    className="w-12 h-12 rounded-2xl text-white font-black text-base flex items-center justify-center shrink-0 shadow-xs"
                    style={{ backgroundColor: st.theme_color || '#00248b' }}
                  >
                    {(st.title || 'K').slice(0, 2).toUpperCase()}
                  </div>
                )}

                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <h2 className="text-sm font-black text-[#0b2545] truncate">{st.title}</h2>
                    {st.ruc_verified && (
                      <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[9px] font-black">
                        <BadgeCheck size={10} /> RUC
                      </span>
                    )}
                    {st.pay360_ready && (
                      <span className="px-1.5 py-0.5 rounded-full bg-[#eff3ff] text-[#00248b] text-[9px] font-black">
                        360 Pay
                      </span>
                    )}
                  </div>
                  {st.tagline && <p className="text-[11px] text-[#4a5f7e] line-clamp-2 mt-0.5">{st.tagline}</p>}
                  <div className="flex items-center gap-2 flex-wrap mt-1 text-[10px] text-[#4a5f7e] font-semibold">
                    <span>{st.category}</span>
                    {(st.district || st.zone) && (
                      <span className="inline-flex items-center gap-0.5">
                        · <MapPin size={10} /> {st.district || st.zone}
                      </span>
                    )}
                    <span>
                      · {st.product_count} {st.product_count === 1 ? 'producto' : 'productos'}
                      {st.min_price_cents ? ` (desde ${soles(st.min_price_cents)})` : ''}
                    </span>
                  </div>
                </div>
              </div>

              {/* Productos destacados tocables para pedir en 1 toque */}
              {st.featured_products.length > 0 && (
                <div className="flex gap-2 overflow-x-auto pb-0.5">
                  {st.featured_products.slice(0, 4).map((prod) => (
                    <button
                      key={prod.id}
                      type="button"
                      onClick={() => onShopWithAgent(st.slug, st.title, `Quiero ${prod.name}`)}
                      className="min-w-[132px] max-w-[160px] p-2 rounded-2xl bg-[#f7f9ff] hover:bg-[#eff3ff] border border-[#dbe3f6] text-left shrink-0 cursor-pointer transition"
                    >
                      <p className="text-[11px] font-bold text-[#0b2545] truncate">{prod.name}</p>
                      <p className="text-[11px] font-black text-[#00248b] mt-0.5">{soles(prod.price_cents)}</p>
                    </button>
                  ))}
                </div>
              )}

              {/* Métodos de entrega + Acciones */}
              <div className="flex items-center justify-between gap-2 pt-1 border-t border-[#f0f4ff]">
                <div className="flex items-center gap-1 flex-wrap">
                  <Truck size={11} className="text-[#4a5f7e]" />
                  {(st.delivery_types.length > 0 ? st.delivery_types : ['PICKUP']).map((d) => (
                    <span key={d} className="text-[10px] font-bold text-[#4a5f7e] bg-[#f7f9ff] px-1.5 py-0.5 rounded-md">
                      {DELIVERY_LABEL[d] || d}
                    </span>
                  ))}
                </div>
                <a
                  href={st.storefront_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-[10px] font-black text-[#1a3bb0] inline-flex items-center gap-1 shrink-0"
                >
                  Ver tienda <ExternalLink size={11} />
                </a>
              </div>

              <button
                type="button"
                onClick={() => onShopWithAgent(st.slug, st.title)}
                className="w-full py-2.5 rounded-2xl bg-gradient-to-r from-[#00248b] to-[#1a3bb0] text-white text-xs font-black flex items-center justify-center gap-1.5 shadow-xs cursor-pointer active:scale-[0.99] transition"
              >
                <Bot size={15} />
                <span>Pedir aquí con mi agente</span>
                <Sparkles size={13} />
              </button>
            </article>
          ))}
        </div>
      )}
    </div>
  );
};
