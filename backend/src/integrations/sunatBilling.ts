// Adaptador OSE/PSE SUNAT multi-comercio para boletas electrónicas automáticas de Kuota Payments (APK-027 / V2-014).
// v5.22: soporta credenciales OSE/Nubefact propias por comercio (cifradas AES-256-GCM en merchant_profiles)
// con fallback a credenciales globales de plataforma (NUBEFACT_API_URL + NUBEFACT_API_TOKEN) o comprobante interno.
import crypto from 'node:crypto';
import { decryptSecret } from '../security/crypto.js';

export interface MerchantOseCredentials {
  apiUrl?: string | null;
  apiTokenEnc?: string | null;
  apiTokenPlain?: string | null;
}

export interface BoletaInput {
  merchantRuc: string;
  merchantName: string;
  merchantAddress?: string | null;
  series: string;
  correlative: number;
  customerName?: string | null;
  customerDoc?: string | null;
  customerEmail?: string | null;
  concept: string;
  amountCents: number;
  issuedAtIso: string;
  merchantOse?: MerchantOseCredentials | null;
}

export interface BoletaEmissionResult {
  provider: 'NUBEFACT_OSE' | 'NUBEFACT_OSE_MERCHANT' | 'INTERNAL' | 'SANDBOX';
  is_internal: boolean;
  sunat_accepted: boolean;
  sunat_hash: string;
  pdf_url: string | null;
  xml_url: string | null;
  status: 'EMITIDA_SUNAT' | 'COMPROBANTE_INTERNO' | 'SIMULADA_SANDBOX';
  error?: string;
}

/** Valida que una URL OSE proporcionada por un comercio sea HTTPS pública (bloquea SSRF a IPs privadas/locales). */
export function isValidPublicOseUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== 'https:' && !(process.env.NODE_ENV === 'test' && u.protocol === 'http:')) return false;
    const host = u.hostname.toLowerCase();
    if (process.env.NODE_ENV !== 'test') {
      if (
        host === 'localhost' ||
        host === '::1' ||
        host.endsWith('.local') ||
        host.endsWith('.internal') ||
        /^127\./.test(host) ||
        /^10\./.test(host) ||
        /^192\.168\./.test(host) ||
        /^169\.254\./.test(host) ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(host)
      ) {
        return false;
      }
    }
    return Boolean(host);
  } catch {
    return false;
  }
}

export function resolveOseCredentials(merchantOse?: MerchantOseCredentials | null): {
  url: string;
  token: string;
  provider: 'NUBEFACT_OSE_MERCHANT' | 'NUBEFACT_OSE';
} | null {
  const mUrl = (merchantOse?.apiUrl || '').trim();
  const mToken = (
    merchantOse?.apiTokenPlain ||
    (merchantOse?.apiTokenEnc ? decryptSecret(merchantOse.apiTokenEnc) : '') ||
    ''
  ).trim();
  if (mUrl && mToken && isValidPublicOseUrl(mUrl)) {
    return { url: mUrl, token: mToken, provider: 'NUBEFACT_OSE_MERCHANT' };
  }
  const gUrl = (process.env.NUBEFACT_API_URL || '').trim();
  const gToken = (process.env.NUBEFACT_API_TOKEN || '').trim();
  if (gUrl && gToken) {
    return { url: gUrl, token: gToken, provider: 'NUBEFACT_OSE' };
  }
  return null;
}

export function oseConfigured(merchantOse?: MerchantOseCredentials | null): boolean {
  return resolveOseCredentials(merchantOse) !== null;
}

/** Emite boleta electrónica (tipo_de_comprobante = 2) ante OSE/PSE Nubefact o modo sandbox determinístico. */
export async function emitElectronicBoleta(input: BoletaInput): Promise<BoletaEmissionResult> {
  const total = Number((input.amountCents / 100).toFixed(2));
  const gravada = Number((total / 1.18).toFixed(2));
  const igv = Number((total - gravada).toFixed(2));
  const localHash = crypto
    .createHash('sha256')
    .update(`${input.merchantRuc}|${input.series}-${input.correlative}|${total}|${input.issuedAtIso}`)
    .digest('base64')
    .slice(0, 28);

  const ose = resolveOseCredentials(input.merchantOse);
  if (!ose) {
    // Frente 5: si NUBEFACT_API_URL está vacío, emitir comprobante interno y marcarlo como tal
    // sin romper la boleta ni la numeración correlativa.
    return {
      provider: 'INTERNAL',
      is_internal: true,
      sunat_accepted: false,
      sunat_hash: localHash,
      pdf_url: null,
      xml_url: null,
      status: 'COMPROBANTE_INTERNO'
    };
  }

  try {
    const docNum = (input.customerDoc || '').replace(/\D/g, '');
    const docType = docNum.length === 8 ? 1 : '-';
    const payload = {
      operacion: 'generar_comprobante',
      tipo_de_comprobante: 2, // Boleta de venta electrónica
      serie: input.series,
      numero: input.correlative,
      sunat_transaction: 1,
      cliente_tipo_de_documento: docType,
      cliente_numero_de_documento: docNum.length === 8 ? docNum : '-',
      cliente_denominacion: (input.customerName || 'CLIENTES VARIOS').slice(0, 100),
      cliente_direccion: '',
      cliente_email: input.customerEmail || '',
      fecha_de_emision: input.issuedAtIso.slice(0, 10).split('-').reverse().join('-'),
      moneda: 1, // PEN
      porcentaje_de_igv: 18.0,
      total_gravada: gravada,
      total_igv: igv,
      total,
      enviar_automaticamente_a_la_sunat: true,
      enviar_automaticamente_al_cliente: Boolean(input.customerEmail),
      items: [
        {
          unidad_de_medida: 'NIU',
          codigo: 'KUOTA-POS',
          descripcion: (input.concept || 'Venta Kuota Payments').slice(0, 200),
          cantidad: 1,
          valor_unitario: gravada,
          precio_unitario: total,
          subtotal: gravada,
          tipo_de_igv: 1,
          igv,
          total
        }
      ]
    };

    const res = await fetch(ose.url, {
      method: 'POST',
      headers: {
        Authorization: `Token token="${ose.token}"`,
        'Content-Type': 'application/json'
      },
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify(payload)
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok || json.errors) {
      return {
        provider: ose.provider,
        is_internal: true,
        sunat_accepted: false,
        sunat_hash: localHash,
        pdf_url: null,
        xml_url: null,
        status: 'COMPROBANTE_INTERNO',
        error: String(json.errors || `HTTP ${res.status}`)
      };
    }

    const accepted = Boolean(json.aceptada_por_sunat);
    return {
      provider: ose.provider,
      is_internal: !accepted,
      sunat_accepted: accepted,
      sunat_hash: String(json.codigo_hash || localHash),
      pdf_url: json.enlace_del_pdf ? String(json.enlace_del_pdf) : null,
      xml_url: json.enlace_del_xml ? String(json.enlace_del_xml) : null,
      status: accepted ? 'EMITIDA_SUNAT' : 'COMPROBANTE_INTERNO'
    };
  } catch (e: any) {
    return {
      provider: ose.provider,
      is_internal: true,
      sunat_accepted: false,
      sunat_hash: localHash,
      pdf_url: null,
      xml_url: null,
      status: 'COMPROBANTE_INTERNO',
      error: e?.message || 'OSE network error'
    };
  }
}

const esc = (s: unknown) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/** Genera representación HTML imprimible / descargable (A4/ticket) de la boleta electrónica. */
export function renderBoletaHtml(b: {
  number: string;
  merchant_name: string;
  merchant_ruc: string;
  merchant_address?: string | null;
  customer_name?: string | null;
  concept: string;
  amount_cents: number;
  issued_at: string;
  status: string;
  sunat_hash?: string | null;
}): string {
  const total = b.amount_cents / 100;
  const opGravada = total / 1.18;
  const igv = total - opGravada;
  const isSandbox = b.status !== 'EMITIDA_SUNAT';
  return `<!DOCTYPE html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Boleta ${esc(b.number)} · ${esc(b.merchant_name)}</title>
<style>
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#f4f7ff;margin:0;padding:24px;color:#0b2545}
.sheet{max-width:420px;margin:0 auto;background:#fff;border-radius:18px;padding:22px;box-shadow:0 12px 30px rgba(0,36,139,.1);border:1px solid #d3dcf2}
.head{text-align:center;border-bottom:1px dashed #c5cfe8;padding-bottom:14px;margin-bottom:14px}
.head h1{font-size:17px;margin:0 0 4px}
.head p{margin:2px 0;font-size:12px;color:#4a5f7e}
.badge{display:inline-block;margin-top:8px;padding:4px 10px;border-radius:999px;font-size:11px;font-weight:800;background:${isSandbox ? '#fef3c7' : '#d1fae5'};color:${isSandbox ? '#92400e' : '#065f46'}}
.row{display:flex;justify-content:space-between;font-size:13px;padding:6px 0;border-bottom:1px solid #eef2ff}
.total{font-size:18px;font-weight:900;color:#00248b;padding-top:10px;border-top:2px solid #00248b;margin-top:6px}
.hash{margin-top:14px;font-size:10px;color:#4a5f7e;text-align:center;word-break:break-all}
.btn{margin-top:14px;width:100%;padding:11px;border:0;border-radius:12px;background:#1a3bb0;color:#fff;font-weight:700;cursor:pointer}
@media print{.btn{display:none}body{background:#fff;padding:0}.sheet{box-shadow:none;border:0}}
</style></head><body>
<div class="sheet">
  <div class="head">
    <h1>${esc(b.merchant_name)}</h1>
    <p>RUC ${esc(b.merchant_ruc)}</p>
    ${b.merchant_address ? `<p>${esc(b.merchant_address)}</p>` : ''}
    <p style="font-weight:800;color:#00248b;margin-top:8px">BOLETA DE VENTA ELECTRÓNICA</p>
    <p style="font-family:monospace;font-size:15px;font-weight:900">${esc(b.number)}</p>
    <span class="badge">${isSandbox ? 'COMPROBANTE INTERNO · SIN TIMBRADO OSE/SUNAT' : 'EMITIDA · ACEPTADA SUNAT'}</span>
  </div>
  <div class="row"><span>Fecha emisión</span><b>${esc(b.issued_at.slice(0, 19).replace('T', ' '))}</b></div>
  <div class="row"><span>Cliente</span><b>${esc(b.customer_name || 'Clientes varios')}</b></div>
  <div class="row"><span>Concepto</span><b>${esc(b.concept)}</b></div>
  <div class="row"><span>Op. Gravada</span><b>S/ ${opGravada.toFixed(2)}</b></div>
  <div class="row"><span>IGV (18%)</span><b>S/ ${igv.toFixed(2)}</b></div>
  <div class="row total"><span>TOTAL</span><span>S/ ${total.toFixed(2)}</span></div>
  <div class="hash">Resumen digital: ${esc(b.sunat_hash || 'KUOTA-LOCAL')}<br>Generado automáticamente por Kuota Payments.</div>
  <button class="btn" onclick="window.print()">Guardar PDF / Imprimir</button>
</div></body></html>`;
}
