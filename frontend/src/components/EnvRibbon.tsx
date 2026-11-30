import { isStaging } from '../config/environment';

/** Cinta fija en las compilaciones de pruebas: evita confundir datos de prueba con una cuenta real. */
export function EnvRibbon() {
  if (!isStaging) return null;
  return (
    <div
      role="note"
      className="fixed bottom-0 inset-x-0 z-[90] bg-fuchsia-700 text-white text-[10px] font-black tracking-wider uppercase text-center py-0.5 pointer-events-none"
    >
      Entorno de pruebas · no mueve dinero real
    </div>
  );
}
