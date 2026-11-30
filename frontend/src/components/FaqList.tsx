import React, { useEffect, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { apiRequest } from '../api/client';
import { cachedFaq, fetchFaq, type FaqItem } from '../services/faq';

/** Preguntas frecuentes desplegables, descargadas del servidor (una sola lista para toda la app). */
export const FaqList: React.FC = () => {
  const [items, setItems] = useState<FaqItem[]>(() => cachedFaq());
  const [openId, setOpenId] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void fetchFaq(() => apiRequest('/faq')).then((list) => alive && setItems(list));
    return () => {
      alive = false;
    };
  }, []);

  return (
    <div className="space-y-2">
      {items.map((f) => (
        <div key={f.id} className="rounded-2xl border border-[#e1e8f8] overflow-hidden">
          <button
            type="button"
            aria-expanded={openId === f.id}
            onClick={() => setOpenId(openId === f.id ? null : f.id)}
            className="w-full px-3.5 py-3 flex items-center justify-between gap-3 text-left text-sm font-bold text-[#0b2545] cursor-pointer"
          >
            {f.q}
            <ChevronDown size={16} aria-hidden="true" className={`shrink-0 transition-transform ${openId === f.id ? 'rotate-180' : ''}`} />
          </button>
          {openId === f.id && <p className="px-3.5 pb-3 text-[13px] text-[#4a5f7e] leading-relaxed">{f.a}</p>}
        </div>
      ))}
    </div>
  );
};
