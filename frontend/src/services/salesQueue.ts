// Cola de ventas detectadas por el listener. Si no hay red o sesión, el aviso no se pierde: queda guardado en el
// teléfono y se reenvía solo (al abrir la app, al volver la red y cada cierto tiempo).
// Lógica pura: el almacenamiento y el envío se inyectan, así se prueba sin teléfono.

export interface QueuedSale {
  client_id: string;
  source: 'YAPE' | 'PLIN';
  amount_cents: number;
  payer_name: string | null;
  operation_ref: string | null;
  app_package: string | null;
  /** ISO-8601 del momento en que el teléfono recibió el aviso. */
  device_ts: string;
  queued_at: number;
  attempts: number;
}

export type IngestResult = { client_id: string; status: 'CREATED' | 'DUPLICATE' | 'REJECTED'; sale_id?: string | null; reason?: string };

export interface QueueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface QueueOptions {
  storage: QueueStorage;
  /** Envía un lote. Lanza si no hay red/sesión (se reintenta); con `retry === false` el lote se descarta. */
  send: (batch: Omit<QueuedSale, 'queued_at' | 'attempts'>[]) => Promise<IngestResult[]>;
  now?: () => number;
  key?: string;
  maxItems?: number;
  ttlMs?: number;
  batchSize?: number;
}

export interface FlushReport {
  created: number;
  duplicates: number;
  rejected: number;
  pending: number;
  failed: boolean;
}

export function createSalesQueue(opts: QueueOptions) {
  const key = opts.key ?? 'kuota.sales.queue';
  const now = opts.now ?? Date.now;
  const maxItems = opts.maxItems ?? 200;
  const ttlMs = opts.ttlMs ?? 7 * 24 * 3_600_000;
  const batchSize = opts.batchSize ?? 25;
  let flushing: Promise<FlushReport> | null = null;

  const read = (): QueuedSale[] => {
    try {
      const list = JSON.parse(opts.storage.getItem(key) ?? '[]');
      return Array.isArray(list) ? list.filter((x) => x && typeof x.client_id === 'string' && Number.isSafeInteger(x.amount_cents)) : [];
    } catch {
      return [];
    }
  };
  const write = (list: QueuedSale[]) => {
    try {
      opts.storage.setItem(key, JSON.stringify(list.slice(-maxItems)));
    } catch {
      /* sin almacenamiento: no hay nada más que hacer */
    }
  };

  function enqueue(sale: Omit<QueuedSale, 'queued_at' | 'attempts'>): boolean {
    const list = read();
    if (list.some((x) => x.client_id === sale.client_id)) return false;
    list.push({ ...sale, queued_at: now(), attempts: 0 });
    write(list);
    return true;
  }

  function pending(): number {
    return read().length;
  }

  async function runFlush(): Promise<FlushReport> {
    const report: FlushReport = { created: 0, duplicates: 0, rejected: 0, pending: 0, failed: false };
    // Lo que ya venció se descarta: una venta de hace semanas ya no se puede ordenar con las demás.
    let list = read().filter((x) => now() - x.queued_at <= ttlMs);
    write(list);
    while (list.length) {
      const batch = list.slice(0, batchSize);
      let results: IngestResult[];
      try {
        results = await opts.send(batch.map(({ queued_at: _q, attempts: _a, ...rest }) => rest));
      } catch (e) {
        if ((e as { retry?: boolean } | null)?.retry === false) {
          // Lote mal formado: descartarlo evita que bloquee a los siguientes.
          report.rejected += batch.length;
          list = list.slice(batch.length);
          write(list);
          continue;
        }
        list = list.map((x) => (batch.some((b) => b.client_id === x.client_id) ? { ...x, attempts: x.attempts + 1 } : x));
        write(list);
        report.failed = true;
        break;
      }
      const done = new Set<string>();
      for (const r of results) {
        done.add(r.client_id);
        if (r.status === 'CREATED') report.created++;
        else if (r.status === 'DUPLICATE') report.duplicates++;
        else report.rejected++;
      }
      // Lo que el servidor no menciona se queda para el siguiente intento.
      const finished = batch.filter((b) => done.has(b.client_id)).map((b) => b.client_id);
      if (!finished.length) {
        report.failed = true;
        break;
      }
      list = list.filter((x) => !finished.includes(x.client_id));
      write(list);
    }
    report.pending = read().length;
    return report;
  }

  /** Un solo envío a la vez: si ya hay uno en curso se espera ese mismo. */
  function flush(): Promise<FlushReport> {
    flushing ??= runFlush().finally(() => {
      flushing = null;
    });
    return flushing;
  }

  return { enqueue, flush, pending };
}
