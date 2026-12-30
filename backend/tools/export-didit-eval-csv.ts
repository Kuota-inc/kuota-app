// Exportador anonimizado de puntajes Didit para Fase 2 (comparación pareada DeepFace vs. Didit).
// Regla de minimización: jamás exporta DNI, nombres, teléfonos, correos ni imágenes.
// Uso:
//   npx tsx backend/tools/export-didit-eval-csv.ts --out /ruta/privada/fuera_de_git/didit_scores.csv --days 90
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { closeDatabases, connectDatabases, db } from '../src/db/client.js';

export interface DiditEvalRow {
  kyc_request_id: string;
  didit_decision_status: string;
  didit_face_match_status: string;
  didit_face_match_score: string;
  didit_liveness_status: string;
  face_second_opinion_decision: string;
  face_second_opinion_distance: string;
  ops_label: string;
  created_at: string;
}

function csvCell(val: unknown): string {
  const s = String(val ?? '');
  // Neutralizar inyección de fórmulas en Excel/Calc si algún valor comenzara con =,+,-,@
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function extractDiditEvalRow(raw: {
  public_id: string;
  decision_status?: string | null;
  decision_summary_json?: string | null;
  ops_label?: string | null;
  created_at?: string | null;
}): DiditEvalRow {
  let summary: Record<string, any> = {};
  if (raw.decision_summary_json) {
    try {
      summary = JSON.parse(raw.decision_summary_json);
    } catch {
      summary = {};
    }
  }
  const fm = summary?.face_match ?? {};
  const live = summary?.liveness ?? {};
  const fso = summary?.face_second_opinion ?? {};

  const scoreVal =
    typeof fm.score === 'number' && Number.isFinite(fm.score) ? fm.score.toFixed(6) : '';
  const distVal =
    typeof fso.distance === 'number' && Number.isFinite(fso.distance) ? fso.distance.toFixed(6) : '';

  return {
    kyc_request_id: raw.public_id,
    didit_decision_status: String(raw.decision_status ?? ''),
    didit_face_match_status: String(fm.status ?? ''),
    didit_face_match_score: scoreVal,
    didit_liveness_status: String(live.status ?? ''),
    face_second_opinion_decision: String(fso.decision ?? ''),
    face_second_opinion_distance: distVal,
    ops_label: String(raw.ops_label ?? ''),
    created_at: String(raw.created_at ?? '')
  };
}

export function formatDiditEvalCsv(rows: DiditEvalRow[]): string {
  const headers: (keyof DiditEvalRow)[] = [
    'kyc_request_id',
    'didit_decision_status',
    'didit_face_match_status',
    'didit_face_match_score',
    'didit_liveness_status',
    'face_second_opinion_decision',
    'face_second_opinion_distance',
    'ops_label',
    'created_at'
  ];
  const lines = [headers.join(',')];
  for (const r of rows) {
    lines.push(headers.map((h) => csvCell(r[h])).join(','));
  }
  return `${lines.join('\n')}\n`;
}

async function main() {
  const args = process.argv.slice(2);
  let outPath: string | null = null;
  let days = 90;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--out' && args[i + 1]) outPath = args[++i];
    if (args[i] === '--days' && args[i + 1]) days = Math.max(1, Math.min(365, Number(args[++i]) || 90));
  }

  await connectDatabases();
  try {
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const rawRows = await db.all<{
      public_id: string;
      decision_status: string | null;
      decision_summary_json: string | null;
      ops_label: string | null;
      created_at: string | null;
    }>(
      `SELECT k.public_id, k.decision_status, k.decision_summary_json,
              (SELECT fv.ops_label FROM face_verifications fv
               WHERE fv.kyc_request_id = k.id
               ORDER BY fv.created_at DESC LIMIT 1) AS ops_label,
              k.created_at
       FROM kyc_requests k
       WHERE k.created_at >= ? AND k.decision_summary_json IS NOT NULL
       ORDER BY k.created_at DESC
       LIMIT 10000`,
      since
    );

    const csv = formatDiditEvalCsv(rawRows.map(extractDiditEvalRow));
    if (outPath) {
      fs.writeFileSync(outPath, csv, 'utf8');
      console.error(`[export-didit-eval-csv] ${rawRows.length} registros anonimizados escritos en ${outPath}`);
    } else {
      process.stdout.write(csv);
    }
  } finally {
    await closeDatabases();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('[export-didit-eval-csv] Error:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
