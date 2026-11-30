import React, { useCallback, useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { api, type Cashbook } from '../../api/client';
import { DialogPanel } from '../../components/DialogPanel';
import { closingText, solesToCents } from '../../services/cashbookText';
import { limaToday, presetRange, soles } from '../../services/salesReportText';

type Period = 'today' | 'week';

export const CashbookDialog: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const [period, setPeriod] = useState<Period>('today');
  const [book, setBook] = useState<Cashbook | null>(null);
  const [state, setState] = useState<'loading' | 'ok' | 'error'>('loading');
  const [amount, setAmount] = useState('');
  const [category, setCategory] = useState('MERCADERIA');
  const [concept, setConcept] = useState('');
  const [formError, setFormError] = useState('');
  const [saving, setSaving] = useState(false);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let alive = true;
    const today = limaToday();
    const range = period === 'today' ? { from: today, to: today } : presetRange('week', today);
    api
      .getCashbook(range.from, range.to)
      .then((b) => alive && (setBook(b), setState('ok')))
      .catch(() => alive && setState('error'));
    return () => {
      alive = false;
    };
  }, [period, version]);

  const reload = useCallback(() => {
    setState('loading');
    setVersion((v) => v + 1);
  }, []);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    const cents = solesToCents(amount);
    if (cents === null) return setFormError('Ingresa un monto mayor a S/ 0.');
    setFormError('');
    setSaving(true);
    try {
      await api.addExpense({ amount_cents: cents, category, concept: concept.trim() || undefined });
      setAmount('');
      setConcept('');
      reload();
    } catch (err: any) {
      setFormError(err?.message || 'No pudimos guardar el gasto.');
    } finally {
      setSaving(false);
    }
  };

  const remove = async (id: string) => {
    try {
      await api.deleteExpense(id);
      reload();
    } catch {
      setFormError('No pudimos borrar el gasto. Inténtalo de nuevo.');
    }
  };

  const share = async () => {
    if (!book) return;
    const text = closingText(book, soles);
    try {
      if (typeof navigator.share === 'function') await navigator.share({ title: 'Cuaderno', text });
      else window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank', 'noopener');
    } catch {
      /* el usuario cerró el menú de compartir */
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40" onClick={onClose}>
      <DialogPanel
        onClose={onClose}
        labelledBy="cashbook-title"
        className="w-full max-w-md bg-white rounded-t-3xl p-5 space-y-4 max-h-[92vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h2 id="cashbook-title" className="text-base font-black text-[#0b2545]">Cuaderno de mi negocio</h2>
          <button type="button" onClick={onClose} aria-label="Cerrar" className="w-9 h-9 rounded-full bg-[#eff3ff] flex items-center justify-center">
            <X size={16} />
          </button>
        </div>

        <form onSubmit={save} className="space-y-2 p-3 bg-[#eff3ff] rounded-2xl">
          <p className="text-xs font-bold text-[#0b2545]">Anotar un gasto</p>
          <div className="flex gap-2">
            <input
              aria-label="Monto del gasto en soles"
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="S/ 0.00"
              className="w-28 p-2.5 rounded-xl border border-[#c5c5d6] text-sm"
            />
            <select
              aria-label="Categoría"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              className="flex-1 p-2.5 rounded-xl border border-[#c5c5d6] text-sm bg-white"
            >
              {(book?.categories ?? [{ key: 'MERCADERIA', label: 'Mercadería' }, { key: 'OTROS', label: 'Otros' }]).map((c) => (
                <option key={c.key} value={c.key}>{c.label}</option>
              ))}
            </select>
          </div>
          <input
            aria-label="Detalle del gasto (opcional)"
            value={concept}
            maxLength={120}
            onChange={(e) => setConcept(e.target.value)}
            placeholder="Detalle (opcional)"
            className="w-full p-2.5 rounded-xl border border-[#c5c5d6] text-sm"
          />
          {formError && <p role="alert" className="text-xs text-[#93000a]">{formError}</p>}
          <button type="submit" disabled={saving} className="w-full h-10 rounded-full bg-[#1a3bb0] text-white text-xs font-bold disabled:opacity-60">
            {saving ? 'Guardando…' : 'Guardar gasto'}
          </button>
        </form>

        <div className="flex gap-1.5" role="tablist" aria-label="Periodo">
          {([['today', 'Cierre de hoy'], ['week', 'Últimos 7 días']] as const).map(([k, label]) => (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={period === k}
              onClick={() => { setState('loading'); setPeriod(k); }}
              className={`px-3 py-1.5 rounded-full text-xs font-bold ${period === k ? 'bg-[#1a3bb0] text-white' : 'bg-white border border-[#e1e8f8] text-[#0b2545]'}`}
            >
              {label}
            </button>
          ))}
        </div>

        {state === 'loading' && <p role="status" className="text-xs text-[#4a5f7e] text-center py-4">Calculando…</p>}
        {state === 'error' && <p role="alert" className="text-xs text-[#93000a] bg-[#ffdad6] rounded-2xl p-3 text-center">No pudimos cargar tu cuaderno. Revisa tu conexión.</p>}
        {state === 'ok' && book && (
          <>
            <div className="grid grid-cols-3 gap-2 text-center">
              <div className="p-2.5 bg-[#eff3ff] rounded-2xl"><p className="text-[10px] font-bold text-[#4a5f7e]">Ingresos</p><p className="text-sm font-black text-[#0b2545]">{soles(book.income_cents)}</p></div>
              <div className="p-2.5 bg-[#eff3ff] rounded-2xl"><p className="text-[10px] font-bold text-[#4a5f7e]">Egresos</p><p className="text-sm font-black text-[#0b2545]">{soles(book.expenses_cents)}</p></div>
              <div className={`p-2.5 rounded-2xl ${book.net_cents < 0 ? 'bg-[#ffdad6]' : 'bg-[#d8f5e3]'}`}>
                <p className="text-[10px] font-bold text-[#4a5f7e]">{book.net_cents < 0 ? 'Pérdida' : 'Ganancia'}</p>
                <p className="text-sm font-black text-[#0b2545]">{soles(Math.abs(book.net_cents))}</p>
              </div>
            </div>
            <p className="text-[11px] text-[#4a5f7e]">
              Ingresos: {soles(book.income_verified_cents)} comprobados y {soles(book.income_declared_cents)} declarados (sin comprobar). Tus gastos son solo para tu control y no cambian tu Score.
            </p>

            {book.by_category.length > 0 && (
              <ul className="text-xs text-[#0b2545] space-y-1">
                {book.by_category.map((c) => (
                  <li key={c.category} className="flex justify-between"><span>{c.label}</span><span className="font-bold">{soles(c.total_cents)}</span></li>
                ))}
              </ul>
            )}

            {book.expenses.length === 0 ? (
              <p className="text-xs text-[#4a5f7e] bg-[#eff3ff] rounded-2xl p-3 text-center">No anotaste gastos en este periodo.</p>
            ) : (
              <ul className="space-y-1.5">
                {book.expenses.map((x) => (
                  <li key={x.id} className="flex items-center justify-between gap-2 p-2.5 rounded-2xl border border-[#e1e8f8]">
                    <div className="min-w-0">
                      <p className="text-xs font-bold text-[#0b2545] truncate">{x.concept || book.categories.find((c) => c.key === x.category)?.label || x.category}</p>
                      <p className="text-[11px] text-[#4a5f7e]">{x.occurred_at.slice(8, 10)}/{x.occurred_at.slice(5, 7)}</p>
                    </div>
                    <span className="text-xs font-black text-[#0b2545]">{soles(x.amount_cents)}</span>
                    <button type="button" onClick={() => remove(x.id)} aria-label={`Borrar gasto de ${soles(x.amount_cents)}`} className="text-[11px] font-bold text-[#93000a] px-2 py-1">
                      Borrar
                    </button>
                  </li>
                ))}
              </ul>
            )}

            <button type="button" onClick={share} className="w-full h-11 rounded-full border border-[#1a3bb0] text-[#1a3bb0] text-xs font-bold">
              Compartir por WhatsApp
            </button>
          </>
        )}
      </DialogPanel>
    </div>
  );
};
