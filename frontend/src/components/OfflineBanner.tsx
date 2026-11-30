import { useEffect, useState } from 'react';
import { WifiOff } from 'lucide-react';
import { isOnline, onConnectivityChange } from '../services/connectivity';

/** Franja visible en toda la app cuando no hay internet; los lectores de pantalla la anuncian al aparecer. */
export function OfflineBanner() {
  const [online, setOnline] = useState<boolean>(() => isOnline());
  useEffect(() => onConnectivityChange(setOnline), []);
  if (online) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed top-0 inset-x-0 z-[100] bg-amber-100 text-amber-900 text-xs font-bold px-4 py-2 flex items-center justify-center gap-2 border-b border-amber-300"
      style={{ paddingTop: 'max(0.5rem, env(safe-area-inset-top))' }}
    >
      <WifiOff size={14} aria-hidden="true" />
      Sin conexión. Lo que ves puede estar desactualizado y los cobros no se envían hasta que vuelva internet.
    </div>
  );
}
