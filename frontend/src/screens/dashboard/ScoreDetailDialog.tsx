import React from 'react';
import { DialogPanel } from '../../components/DialogPanel';

// Detalle del Score Kuota: cuánto aporta cada señal, qué falta y cómo mejorarla. Todo viene del servidor.

export interface ScoreComponent {
  key: string;
  label: string;
  points: number;
  max: number;
  hint: string;
}

export interface ScoreDetail {
  total: number;
  label: string;
  components: ScoreComponent[];
  next_level: { label: string; min_total: number; points_missing: number } | null;
}

export const ScoreDetailDialog: React.FC<{ score: ScoreDetail; onClose: () => void }> = ({ score, onClose }) => (
  <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4" onClick={onClose}>
    <DialogPanel
      onClose={onClose}
      labelledBy="score-detail-title"
      onClick={(e: React.MouseEvent) => e.stopPropagation()}
      className="bg-white rounded-3xl p-5 max-w-sm w-full max-h-[85vh] overflow-y-auto space-y-3 shadow-2xl"
    >
      <h3 id="score-detail-title" className="text-base font-black text-[#0b2545]">
        Tu Score Kuota: {score.total} · {score.label}
      </h3>
      <p className="text-[11px] text-[#4a5f7e] leading-relaxed">
        Parte de 300 puntos y suma según tu comportamiento. Máximo 900.
        {score.next_level
          ? ` Te faltan ${score.next_level.points_missing} puntos para el nivel ${score.next_level.label}.`
          : ' Ya estás en el nivel más alto.'}
      </p>
      <ul className="space-y-2.5">
        {score.components.map((c) => (
          <li key={c.key} className="space-y-1">
            <div className="flex justify-between text-xs font-bold text-[#151c27]">
              <span>{c.label}</span>
              <span className="text-[#1a3bb0]">{c.points}/{c.max}</span>
            </div>
            <div
              className="h-1.5 rounded-full bg-[#e1e8f8] overflow-hidden"
              role="progressbar"
              aria-label={c.label}
              aria-valuenow={c.points}
              aria-valuemin={0}
              aria-valuemax={c.max}
            >
              <div className="h-full bg-[#1a3bb0] rounded-full" style={{ width: `${Math.min(100, Math.round((c.points / c.max) * 100))}%` }} />
            </div>
            {c.hint && <p className="text-[10px] text-[#4a5f7e] leading-snug">{c.hint}</p>}
          </li>
        ))}
      </ul>
      <button
        type="button"
        onClick={onClose}
        className="w-full h-11 rounded-full bg-[#1a3bb0] hover:bg-[#00248b] text-white text-xs font-bold cursor-pointer"
      >
        Entendido
      </button>
    </DialogPanel>
  </div>
);
