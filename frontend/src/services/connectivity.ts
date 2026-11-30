// Estado de red del teléfono para avisar «Sin conexión» en cualquier pantalla (no solo en Inicio).
type Target = Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;

export function isOnline(nav: Pick<Navigator, 'onLine'> = navigator): boolean {
  return nav.onLine !== false;
}

/** Avisa cada vez que el teléfono pierde o recupera la red. Devuelve la función para dejar de escuchar. */
export function onConnectivityChange(fn: (online: boolean) => void, target: Target = window): () => void {
  const up = () => fn(true);
  const down = () => fn(false);
  target.addEventListener('online', up);
  target.addEventListener('offline', down);
  return () => {
    target.removeEventListener('online', up);
    target.removeEventListener('offline', down);
  };
}
