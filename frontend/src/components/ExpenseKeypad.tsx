import React, { useEffect, useRef } from 'react';
import { Delete } from 'lucide-react';
import { hapticLight } from '../lib/haptics';
import type { KeypadKey } from '../lib/expenseCapture';

interface ExpenseKeypadProps {
  disabled?: boolean;
  onKey: (key: KeypadKey) => void;
  onLongPressClear: () => void;
}

interface KeyDef {
  id: string;
  key: KeypadKey;
  label: string;
  ariaLabel: string;
  kind: 'digit' | 'op' | 'backspace' | 'clear';
}

// Grilla 4x5: dígitos a la izquierda, operadores a la derecha y "+" a ancho completo abajo.
// Sin teclas K, %, = ni color ámbar.
const TOP_KEYS: readonly KeyDef[] = [
  { id: '1', key: '1', label: '1', ariaLabel: 'Número 1', kind: 'digit' },
  { id: '2', key: '2', label: '2', ariaLabel: 'Número 2', kind: 'digit' },
  { id: '3', key: '3', label: '3', ariaLabel: 'Número 3', kind: 'digit' },
  {
    id: 'DEL',
    key: 'BACKSPACE',
    label: '⌫',
    ariaLabel: 'Borrar último dígito. Mantén presionado para limpiar todo el monto',
    kind: 'backspace'
  },
  { id: '4', key: '4', label: '4', ariaLabel: 'Número 4', kind: 'digit' },
  { id: '5', key: '5', label: '5', ariaLabel: 'Número 5', kind: 'digit' },
  { id: '6', key: '6', label: '6', ariaLabel: 'Número 6', kind: 'digit' },
  { id: 'DIV', key: '/', label: '÷', ariaLabel: 'Dividir', kind: 'op' },
  { id: '7', key: '7', label: '7', ariaLabel: 'Número 7', kind: 'digit' },
  { id: '8', key: '8', label: '8', ariaLabel: 'Número 8', kind: 'digit' },
  { id: '9', key: '9', label: '9', ariaLabel: 'Número 9', kind: 'digit' },
  { id: 'MUL', key: '*', label: '×', ariaLabel: 'Multiplicar', kind: 'op' },
  { id: 'DOT', key: '.', label: '.', ariaLabel: 'Punto decimal', kind: 'digit' },
  { id: '0', key: '0', label: '0', ariaLabel: 'Número 0', kind: 'digit' },
  { id: 'CLR', key: 'CLEAR', label: 'C', ariaLabel: 'Limpiar todo el monto', kind: 'clear' },
  { id: 'SUB', key: '-', label: '−', ariaLabel: 'Restar', kind: 'op' }
];

const LONG_PRESS_MS = 450;

export const ExpenseKeypad: React.FC<ExpenseKeypadProps> = ({
  disabled = false,
  onKey,
  onLongPressClear
}) => {
  const holdTimerRef = useRef<number | null>(null);
  const longPressFiredRef = useRef(false);

  const cancelHold = () => {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
  };

  useEffect(() => cancelHold, []);

  const handleTap = (key: KeypadKey) => {
    if (disabled) return;
    hapticLight();
    onKey(key);
  };

  const handleBackspacePointerDown = () => {
    if (disabled) return;
    longPressFiredRef.current = false;
    cancelHold();
    holdTimerRef.current = window.setTimeout(() => {
      longPressFiredRef.current = true;
      holdTimerRef.current = null;
      hapticLight();
      onLongPressClear();
    }, LONG_PRESS_MS);
  };

  const handleBackspaceClick = () => {
    cancelHold();
    if (disabled) return;
    if (longPressFiredRef.current) {
      longPressFiredRef.current = false;
      return;
    }
    hapticLight();
    onKey('BACKSPACE');
  };

  return (
    <div
      data-expense-keypad="1"
      role="group"
      aria-label="Teclado numérico de monto"
      className="grid grid-cols-4 gap-2 select-none touch-manipulation"
    >
      {TOP_KEYS.map((item) => {
        if (item.kind === 'backspace') {
          return (
            <button
              key={item.id}
              type="button"
              disabled={disabled}
              aria-label={item.ariaLabel}
              onPointerDown={handleBackspacePointerDown}
              onPointerUp={cancelHold}
              onPointerLeave={cancelHold}
              onPointerCancel={cancelHold}
              onClick={handleBackspaceClick}
              className="min-h-[44px] min-w-[44px] h-[clamp(44px,5.6dvh,50px)] rounded-[14px] exp-key-op flex items-center justify-center transition-transform duration-100 cursor-pointer disabled:opacity-45"
            >
              <Delete size={20} strokeWidth={2} aria-hidden="true" />
            </button>
          );
        }

        const isDigit = item.kind === 'digit';
        return (
          <button
            key={item.id}
            type="button"
            disabled={disabled}
            aria-label={item.ariaLabel}
            onClick={() => handleTap(item.key)}
            className={`min-h-[44px] min-w-[44px] h-[clamp(44px,5.6dvh,50px)] rounded-[14px] font-display flex items-center justify-center transition-transform duration-100 cursor-pointer disabled:opacity-45 tabular-nums ${
              isDigit
                ? 'exp-key-digit text-[1.25rem] font-semibold'
                : 'exp-key-op text-[1.1875rem] font-bold'
            }`}
          >
            {item.label}
          </button>
        );
      })}

      {/* Fila inferior: tecla + a cuatro columnas */}
      <button
        type="button"
        disabled={disabled}
        aria-label="Sumar"
        onClick={() => handleTap('+')}
        className="col-span-4 min-h-[44px] h-[clamp(44px,5.6dvh,48px)] rounded-[14px] exp-key-plus font-display text-[1.375rem] font-bold flex items-center justify-center transition-transform duration-100 cursor-pointer disabled:opacity-45"
      >
        +
      </button>
    </div>
  );
};
