// Topes propios de uso de verificación facial por comercio (24 h) y globales (día UTC),
// siguiendo la misma forma que diditGuard.ts, pero aislado en coreDb (nunca en el pool de dinero).
//   FACE_PER_MERCHANT_DAILY_CAP — máximo de evaluaciones por comercio en 24 h (default 3)
//   FACE_GLOBAL_DAILY_CAP       — máximo global por día UTC (default 100)
import { db } from '../db/database.js';
import { randomToken } from './crypto.js';

function perMerchantCap(): number {
  const n = Number(process.env.FACE_PER_MERCHANT_DAILY_CAP ?? 3);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 3;
}

function globalDailyCap(): number {
  const n = Number(process.env.FACE_GLOBAL_DAILY_CAP ?? 100);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 100;
}

/**
 * Verifica topes de verificación facial y registra la solicitud en `public.face_usage_log`.
 * Lanza error con status 429 si se supera algún tope.
 */
export async function checkAndLogFaceVerification(merchantKey: string): Promise<void> {
  const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const todayUtc = new Date().toISOString().slice(0, 10) + 'T00:00:00.000Z';

  const [merchantRow, globalRow] = await Promise.all([
    db.get<{ n: number }>('SELECT COUNT(*) AS n FROM face_usage_log WHERE merchant_key = ? AND created_at >= ?', merchantKey, since24h),
    db.get<{ n: number }>('SELECT COUNT(*) AS n FROM face_usage_log WHERE created_at >= ?', todayUtc)
  ]);

  if (Number(merchantRow?.n ?? 0) >= perMerchantCap()) {
    const err = Object.assign(
      new Error('Alcanzaste el límite diario de verificaciones faciales. Inténtalo nuevamente mañana.'),
      { status: 429, code: 'FACE_MERCHANT_CAP_EXCEEDED' }
    );
    throw err;
  }

  if (Number(globalRow?.n ?? 0) >= globalDailyCap()) {
    const err = Object.assign(
      new Error('Capacidad diaria de verificaciones faciales agotada. Intenta mañana.'),
      { status: 429, code: 'FACE_GLOBAL_CAP_EXCEEDED' }
    );
    throw err;
  }

  await db.run(
    'INSERT INTO face_usage_log (id, merchant_key, created_at) VALUES (?, ?, ?)',
    `ful_${randomToken(8)}`,
    merchantKey,
    new Date().toISOString()
  );
}
