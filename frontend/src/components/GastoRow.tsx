import React from 'react';
import { m, useReducedMotion } from 'framer-motion';
import { Receipt, Trash2 } from 'lucide-react';
import {
  formatExpenseTime,
  formatPenFromCents,
  getCategoryMeta,
  getChannelLabel
} from '../lib/expenseCapture';

export interface GastoRowProps {
  /** Descripción ingresada; si está vacía muestra el relleno discreto "¿Qué compraste?". */
  description: string;
  /** Monto en céntimos enteros (null o 0 en modo borrador muestra "S/ 0.00"). */
  amountCents: number | null;
  /** True cuando el monto está vacío o es una vista previa pendiente aún no confirmada. */
  amountMuted?: boolean;
  /** ID de categoría oficial o null si aún está sin categoría. */
  categoryId: string | null;
  /** ID de canal oficial (CASH, YAPE, PLIN, BANK). */
  channelId: string;
  /** Timestamp ISO opcional; en la burbuja viva muestra "Ahora". */
  occurredAt?: string | null;
  /** Etiqueta de fecha alternativa si el usuario cambió la fecha en Más (ej. "Ayer"). */
  dateOverrideLabel?: string | null;
  /** Etiquetas opcionales del gasto. */
  tags?: readonly string[];
  /** True mientras el sugeridor local muestra el pulso breve de búsqueda (tope 1500 ms). */
  resolvingCategory?: boolean;
  /** Botón opcional para eliminar un gasto existente en el listado. */
  onDelete?: () => void;
  /** Identificador de prueba o variante de contenedor. */
  variant?: 'live' | 'list';
}

/**
 * Fila única de gasto reutilizada tanto dentro de la burbuja viva de captura
 * como en el listado de gastos del periodo. Mantiene tema claro DESIGN.md.
 */
export const GastoRow: React.FC<GastoRowProps> = ({
  description,
  amountCents,
  amountMuted = false,
  categoryId,
  channelId,
  occurredAt = null,
  dateOverrideLabel = null,
  tags,
  resolvingCategory = false,
  onDelete,
  variant = 'list'
}) => {
  const reduced = useReducedMotion();
  const meta = getCategoryMeta(categoryId);
  const trimmedDesc = description.trim();
  const hasDesc = trimmedDesc.length > 0;
  const displayAmount = formatPenFromCents(amountCents ?? 0);
  const channelLabel = getChannelLabel(channelId);
  const timeLabel = dateOverrideLabel ?? formatExpenseTime(occurredAt);
  const tagCount = tags?.length ?? 0;
  const categoryLine = resolvingCategory
    ? 'Buscando categoría…'
    : meta
      ? meta.label
      : 'Sin categoría';

  return (
    <div
      data-gasto-row={variant}
      className="exp-surface exp-border rounded-[20px] px-3.5 py-2.5 flex items-center gap-3 min-h-[60px]"
    >
      {/* Orbe de categoría (40x40 px, pulso transform/opacity 900 ms al resolver) */}
      <div
        aria-hidden="true"
        className={`w-10 h-10 rounded-full shrink-0 flex items-center justify-center relative ${
          meta ? 'exp-soft-tint' : 'exp-canvas'
        } ${resolvingCategory && !reduced ? 'exp-orb-pulse' : ''}`}
      >
        {meta ? (
          <m.span
            key={meta.id}
            initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.68 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={
              reduced
                ? { duration: 0.12 }
                : { type: 'spring', stiffness: 460, damping: 22 }
            }
            className="text-[1.1875rem] leading-none select-none"
          >
            {meta.emoji}
          </m.span>
        ) : (
          <Receipt size={18} className="exp-muted" strokeWidth={1.9} />
        )}
      </div>

      {/* Centro: descripción (máx 2 líneas con elipsis) + categoría, canal y hora */}
      <div className="min-w-0 flex-1">
        <p
          className={`font-display text-[0.9375rem] leading-[1.3] font-semibold line-clamp-2 break-words ${
            hasDesc ? 'exp-ink' : 'exp-muted'
          }`}
        >
          {hasDesc ? trimmedDesc : '¿Qué compraste?'}
        </p>
        <p className="font-body text-[0.75rem] leading-[1.35] exp-muted truncate mt-0.5">
          <span>{categoryLine}</span>
          <span aria-hidden="true"> · </span>
          <span>{channelLabel}</span>
          <span aria-hidden="true"> · </span>
          <span>{timeLabel}</span>
          {tagCount > 0 && (
            <>
              <span aria-hidden="true"> · </span>
              <span>{tagCount === 1 ? `#${tags![0]}` : `${tagCount} etiquetas`}</span>
            </>
          )}
        </p>
      </div>

      {/* Derecha: monto nunca recortado + acción opcional de eliminar */}
      <div className="flex items-center gap-1.5 shrink-0">
        <span
          data-gasto-amount={amountMuted ? 'muted' : 'active'}
          className={`font-display text-[0.9375rem] leading-[1.3] font-bold tabular-nums whitespace-nowrap ${
            amountMuted ? 'exp-muted' : 'exp-ink'
          }`}
        >
          {displayAmount}
        </span>

        {onDelete && (
          <button
            type="button"
            aria-label={`Eliminar gasto ${trimmedDesc || ''}`.trim()}
            onClick={onDelete}
            className="w-11 h-11 -mr-1.5 rounded-full flex items-center justify-center exp-muted hover:exp-canvas active:scale-95 transition-transform cursor-pointer"
          >
            <Trash2 size={16} strokeWidth={1.9} />
          </button>
        )}
      </div>
    </div>
  );
};
