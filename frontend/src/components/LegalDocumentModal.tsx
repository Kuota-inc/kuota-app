// Visor Legal Nativo In-App (Ley N.° 29733, D.S. N.° 016-2024-JUS, Ley N.° 29571 y Ley N.° 31814 IA).
// Permite consultar Política de Privacidad, Términos y Condiciones, Transferencia Internacional de Datos
// y Registro de Bancos de Datos Personales (RNPDP) sin abandonar el registro ni perder el OTP.
import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { m, AnimatePresence, useReducedMotion } from 'framer-motion';
import { API_ORIGIN } from '../api/client';
import { Database, ExternalLink, FileText, Globe2, ShieldCheck, X } from 'lucide-react';

export type LegalDocTab = 'privacy' | 'terms' | 'cross_border' | 'rnpdp';

interface LegalDocumentModalProps {
  open: boolean;
  initialTab?: LegalDocTab;
  onClose: () => void;
}

const KUOTA_LEGAL_VERSION = '2026.3';

const CROSS_BORDER_PROCESSORS = [
  {
    entity: 'Vercel Inc.',
    country: 'Estados Unidos (US-East)',
    purpose: 'Cómputo serverless de la API, Kuota Studio y distribución web cifrada TLS 1.3'
  },
  {
    entity: 'Supabase Inc. / AWS',
    country: 'Estados Unidos (AWS US-East)',
    purpose: 'Alojamiento de base de datos relacional PostgreSQL con cifrado AES-256 en reposo'
  },
  {
    entity: 'Google LLC (Google Cloud, Gemini AI y Play Integrity)',
    country: 'Estados Unidos',
    purpose: 'Inferencia multimodal de Rocki IA y escáner Kuota Lens (sin entrenar modelos con datos personales) y verificación de integridad Android'
  },
  {
    entity: 'Meta Platforms, Inc.',
    country: 'Estados Unidos',
    purpose: 'WhatsApp Business Cloud API para envío de códigos OTP y atención conversacional'
  },
  {
    entity: 'Didit Identity',
    country: 'Unión Europea / Estados Unidos',
    purpose: 'Verificación biométrica KYC, validación documental y prueba de vida antifraude'
  },
  {
    entity: 'Railway Corp. (kuota-face-vision · opcional)',
    country: 'Estados Unidos (US-East · iad)',
    purpose: 'Segunda opinión facial 1:1 en memoria RAM sin disco, sin base de datos ni almacenamiento de fotos o plantillas (solo con consentimiento biométrico expreso)'
  },
  {
    entity: 'Resend, Inc.',
    country: 'Estados Unidos',
    purpose: 'Envío de constancias transaccionales, Hojas de Reclamación y alertas de seguridad'
  },
  {
    entity: 'Functional Software, Inc. (Sentry)',
    country: 'Estados Unidos',
    purpose: 'Monitoreo técnico de errores de aplicación con redacción automática de PII'
  }
] as const;

const RNPDP_DATA_BANKS = [
  {
    code: 'BD-KUOTA-01',
    name: 'Comercios y Usuarios de Caja',
    purpose: 'Gestión contractual de cuentas comerciales, validación Yape/Plin, cobros KuotaPay, boletas y liquidaciones',
    retention: 'Vigencia contractual + 5 años (obligación tributaria SUNAT / SBS)'
  },
  {
    code: 'BD-KUOTA-02',
    name: 'Compradores Kuota Agentic Commerce',
    purpose: 'Ejecución de órdenes de compra asistidas por IA / MCP, límites de gasto, preferencias y órdenes 360 Pay',
    retention: 'Vigencia de la cuenta + 5 años sobre comprobantes de pago'
  },
  {
    code: 'BD-KUOTA-03',
    name: 'Verificación Biométrica e Identidad (KYC)',
    purpose: 'Prevención de suplantación, validación RENIEC/SUNAT, prueba de vida (Didit) y segunda opinión facial efímera en RAM (sin guardar fotos ni plantillas)',
    retention: 'Imágenes: 0 s (solo RAM) · Topes: 30 días · Evidencia técnica de decisión: relación comercial + 5 años bloqueados'
  },
  {
    code: 'BD-KUOTA-04',
    name: 'Libro de Reclamaciones y Solicitudes ARCO',
    purpose: 'Atención de reclamos, quejas (Ley 29571 · 15 días hábiles) y ejercicio de derechos ARCO (Ley 29733)',
    retention: 'Mínimo 2 años conforme al Código de Protección y Defensa del Consumidor'
  },
  {
    code: 'BD-KUOTA-05',
    name: 'Prospectos Comerciales y Aliados',
    purpose: 'Atención de solicitudes de incorporación comercial y comunicaciones promocionales autorizadas',
    retention: 'Hasta revocación del consentimiento o máximo 24 meses sin interacción'
  }
] as const;

export const LegalDocumentModal: React.FC<LegalDocumentModalProps> = ({
  open,
  initialTab = 'privacy',
  onClose
}) => {
  const reduced = useReducedMotion();
  const [tabOverride, setTabOverride] = useState<{ key: string; tab: LegalDocTab } | null>(null);
  const currentKey = `${open}:${initialTab}`;
  const tab = tabOverride?.key === currentKey ? tabOverride.tab : initialTab;
  const setTab = (next: LegalDocTab) => setTabOverride({ key: currentKey, tab: next });

  if (typeof document === 'undefined') return null;

  const webUrl =
    tab === 'terms'
      ? `${API_ORIGIN}/legal/terminos`
      : tab === 'cross_border'
        ? `${API_ORIGIN}/legal/transferencias-internacionales`
        : tab === 'rnpdp'
          ? `${API_ORIGIN}/legal/rnpdp`
          : `${API_ORIGIN}/legal/privacidad`;

  return createPortal(
    <AnimatePresence>
      {open && (
        <div className="kuota-lg-scope fixed inset-0 z-[94] flex flex-col justify-end items-center">
          <m.div
            aria-hidden="true"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={reduced ? { duration: 0 } : { duration: 0.16 }}
            onClick={onClose}
            className="fixed inset-0 bg-[#0B2545]/55 cursor-pointer"
          />

          <m.section
            role="dialog"
            aria-modal="true"
            aria-label="Centro Legal y Protección de Datos Kuota"
            initial={reduced ? { opacity: 0 } : { y: '100%' }}
            animate={reduced ? { opacity: 1 } : { y: 0 }}
            exit={reduced ? { opacity: 0 } : { y: '100%' }}
            transition={reduced ? { duration: 0.12 } : { type: 'spring', damping: 30, stiffness: 320 }}
            className="relative z-10 w-full max-w-md max-h-[88dvh] bg-[#E6EDFD] rounded-t-[28px] border-t border-[#AFC5F6]/70 shadow-[0_-12px_34px_rgba(11,37,69,0.24)] flex flex-col overflow-hidden text-[#0B2545]"
          >
            <div className="px-4 pt-3 pb-2.5 bg-[#FFFEFF] border-b border-[#AFC5F6]/45 shrink-0 space-y-2.5">
              <div className="w-10 h-1 bg-[#AFC5F6] rounded-full mx-auto" />
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h2 className="font-display text-sm font-bold text-[#0B2545]">
                    Centro Legal y Privacidad · v{KUOTA_LEGAL_VERSION}
                  </h2>
                  <p className="text-[11px] text-[#4A5F7E]">
                    Ley N.° 29733 · D.S. N.° 016-2024-JUS · Ley N.° 31814 (IA)
                  </p>
                </div>
                <div className="flex items-center gap-1.5">
                  <a
                    href={webUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    title="Abrir documento completo en web"
                    className="h-8 px-2.5 rounded-full bg-[#E6EDFD] text-[#1A3BB0] text-[11px] font-semibold inline-flex items-center gap-1"
                  >
                    Web <ExternalLink size={12} />
                  </a>
                  <button
                    type="button"
                    onClick={onClose}
                    aria-label="Cerrar documento legal"
                    className="w-8 h-8 rounded-full bg-[#E6EDFD] text-[#0B2545] flex items-center justify-center cursor-pointer"
                  >
                    <X size={16} />
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-4 gap-1">
                {(
                  [
                    { id: 'privacy', label: 'Privacidad', Icon: ShieldCheck },
                    { id: 'terms', label: 'Términos', Icon: FileText },
                    { id: 'cross_border', label: 'Flujo int.', Icon: Globe2 },
                    { id: 'rnpdp', label: 'RNPDP', Icon: Database }
                  ] as const
                ).map(({ id, label, Icon }) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setTab(id)}
                    className={`px-1.5 py-1.5 rounded-full text-[clamp(10px,2.8vw,11px)] font-semibold whitespace-nowrap inline-flex items-center justify-center gap-1 cursor-pointer transition ${
                      tab === id
                        ? 'bg-[#1A3BB0] text-[#FFFEFF]'
                        : 'bg-[#E6EDFD]/80 text-[#0B2545]'
                    }`}
                  >
                    <Icon size={11} className="shrink-0" />
                    <span className="truncate">{label}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-4 pb-[max(20px,env(safe-area-inset-bottom))] space-y-3 text-xs leading-relaxed text-[#0B2545]">
              {tab === 'privacy' && (
                <div className="p-4 rounded-[24px] kuota-card space-y-2.5">
                  <h3 className="font-display text-sm font-bold text-[#0B2545]">
                    Política de Privacidad (Ley N.° 29733 y D.S. N.° 016-2024-JUS)
                  </h3>
                  <p className="text-[#4A5F7E]">
                    <strong className="text-[#0B2545]">Kuota</strong> trata tus datos personales con tu consentimiento libre, previo, expreso, informado e inequívoco para operar tu cuenta de comercio o comprador, verificar tu identidad (KYC), procesar órdenes de pago 360 Pay y emitir comprobantes electrónicos.
                  </p>
                  <ul className="list-disc pl-4 space-y-1 text-[#4A5F7E]">
                    <li>
                      <strong className="text-[#0B2545]">Validador Yape/Plin (Android):</strong> filtra únicamente avisos de pago de apps financieras autorizadas. <strong>Jamás leemos chats personales, SMS ni contactos.</strong>
                    </li>
                    <li>
                      <strong className="text-[#0B2545]">Transparencia en IA (Ley N.° 31814):</strong> nuestro asistente <strong>Rocki</strong> se identifica siempre como Inteligencia Artificial en el primer mensaje y nunca entrena modelos externos con tus datos personales.
                    </li>
                    <li>
                      <strong className="text-[#0B2545]">Verificación facial biométrica (minimización):</strong> Kuota <strong>no guarda fotos de tu DNI, selfies ni plantillas biométricas</strong>. La verificación facial requiere un consentimiento escrito separado (revocable en cualquier momento desde tu cuenta) y se procesa de forma efímera en memoria.
                    </li>
                    <li>
                      <strong className="text-[#0B2545]">Derechos ARCO y Portabilidad:</strong> puedes exportar tus datos, revocar tu consentimiento biométrico, borrar lo que tu agente aprendió o solicitar la eliminación de tu cuenta desde <em>Mi cuenta</em> o en <code>/legal/eliminar-cuenta</code> (plazo máximo 10 días hábiles).
                    </li>
                  </ul>
                </div>
              )}

              {tab === 'terms' && (
                <div className="p-4 rounded-[24px] kuota-card space-y-2.5">
                  <h3 className="font-display text-sm font-bold text-[#0B2545]">
                    Términos y Condiciones del Servicio
                  </h3>
                  <ul className="list-disc pl-4 space-y-1.5 text-[#4A5F7E]">
                    <li>
                      <strong className="text-[#0B2545]">Cero custodia en Comercio Agéntico:</strong> Kuota no capta depósitos del público ni recarga saldos prepagados. Toda compra genera una orden de pago directa vía <strong>360 Pay</strong> dentro de los límites obligatorios fijados por el comprador con su PIN.
                    </li>
                    <li>
                      <strong className="text-[#0B2545]">Seguridad y PIN personal:</strong> tu PIN de 6 dígitos es confidencial e intransferible. Kuota nunca te lo pedirá por WhatsApp, llamada ni correo.
                    </li>
                    <li>
                      <strong className="text-[#0B2545]">Tarifas transparentes:</strong> comisión de cobro KuotaPay de <strong>1 % + IGV</strong> (mín. S/ 4.50 + IGV) con liquidación estimada en hasta 48 h hábiles a la cuenta CCI titular del comercio.
                    </li>
                    <li>
                      <strong className="text-[#0B2545]">Reclamos:</strong> cuentas con nuestro Libro de Reclamaciones Virtual en la app y en <code>kuota.pro/libro-de-reclamaciones</code> con atención en máximo 15 días hábiles.
                    </li>
                  </ul>
                </div>
              )}

              {tab === 'cross_border' && (
                <div className="space-y-2.5">
                  <div className="p-3.5 rounded-[20px] kuota-card-soft">
                    <p className="font-display text-xs font-bold text-[#0B2545]">
                      Declaración de Flujo Transfronterizo de Datos (Art. 15 Ley N.° 29733)
                    </p>
                    <p className="text-[11px] text-[#4A5F7E] mt-0.5">
                      Para garantizar alta disponibilidad, seguridad criptográfica e inteligencia artificial en tiempo real, Kuota utiliza los siguientes encargados internacionales bajo cláusulas contractuales de confidencialidad y cifrado TLS 1.3 / AES-256:
                    </p>
                  </div>
                  {CROSS_BORDER_PROCESSORS.map((p) => (
                    <div key={p.entity} className="p-3.5 rounded-[20px] kuota-card space-y-1">
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <span className="font-display text-xs font-bold text-[#0B2545]">{p.entity}</span>
                        <span className="px-2.5 py-0.5 rounded-full bg-[#E6EDFD] text-[#1A3BB0] text-[10.5px] font-semibold">
                          {p.country}
                        </span>
                      </div>
                      <p className="text-[11.5px] text-[#4A5F7E]">{p.purpose}</p>
                    </div>
                  ))}
                </div>
              )}

              {tab === 'rnpdp' && (
                <div className="space-y-2.5">
                  <div className="p-3.5 rounded-[20px] kuota-card-soft">
                    <p className="font-display text-xs font-bold text-[#0B2545]">
                      Bancos de Datos Personales · RNPDP (ANPDP - MINJUSDH)
                    </p>
                    <p className="text-[11px] text-[#4A5F7E] mt-0.5">
                      Inventario estructurado conforme al Registro Nacional de Protección de Datos Personales del Ministerio de Justicia y Derechos Humanos del Perú:
                    </p>
                  </div>
                  {RNPDP_DATA_BANKS.map((b) => (
                    <div key={b.code} className="p-3.5 rounded-[20px] kuota-card space-y-1">
                      <div className="flex items-start justify-between gap-2">
                        <span className="font-display text-xs font-bold text-[#0B2545]">{b.name}</span>
                        <span className="font-mono text-[10.5px] font-bold px-2 py-0.5 rounded-full bg-[#E6EDFD] text-[#1A3BB0] whitespace-nowrap shrink-0">
                          {b.code}
                        </span>
                      </div>
                      <p className="text-[11.5px] text-[#4A5F7E]">{b.purpose}</p>
                      <p className="text-[10.5px] text-[#0B2545] font-medium">
                        Conservación: {b.retention}
                      </p>
                    </div>
                  ))}
                </div>
              )}

              <button
                type="button"
                onClick={onClose}
                className="w-full h-11 rounded-full lg-btn-primary text-[#FFFEFF] font-display text-xs font-semibold cursor-pointer"
              >
                Entendido
              </button>
            </div>
          </m.section>
        </div>
      )}
    </AnimatePresence>,
    document.body
  );
};
