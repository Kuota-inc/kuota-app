// Libro de Reclamaciones Virtual Nativo In-App (Ley N.° 29571, D.S. N.° 011-2011-PCM, D.S. N.° 101-2022-PCM y Ley N.° 31435).
// Accesible en 1 toque desde Bienvenida, Login, Cuenta Comercio y Cuenta Comprador sin salir de la app.
import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { m, AnimatePresence, useReducedMotion } from 'framer-motion';
import { API_ORIGIN, apiRequest } from '../api/client';
import {
  AlertCircle,
  BookOpen,
  CheckCircle2,
  Copy,
  ExternalLink,
  Loader2,
  X
} from 'lucide-react';

export interface ComplaintsPrefill {
  fullName?: string;
  docType?: 'DNI' | 'RUC' | 'CE';
  docNumber?: string;
  phone?: string;
  email?: string;
  address?: string;
  defaultService?: string;
}

interface ComplaintsBookModalProps {
  open: boolean;
  onClose: () => void;
  prefill?: ComplaintsPrefill;
}

const SERVICES = [
  'KuotaPay (cobros, QR, enlaces y liquidación)',
  'Comercio Agéntico (compras IA, MCP y 360 Pay)',
  'Validador Yape / Plin y boletas electrónicas',
  'Rocki · Agente de Inteligencia Artificial (WhatsApp / App)',
  'Aplicación Kuota, PIN, biometría y seguridad',
  'Verificación de identidad (KYC) y protección de datos (Ley 29733)',
  'Otro servicio'
];

export const ComplaintsBookModal: React.FC<ComplaintsBookModalProps> = ({
  open,
  onClose,
  prefill
}) => {
  const reduced = useReducedMotion();
  const [kind, setKind] = useState<'RECLAMO' | 'QUEJA'>('RECLAMO');
  const [service, setService] = useState<string>(prefill?.defaultService || SERVICES[0]);
  const [fullName, setFullName] = useState<string>(prefill?.fullName || '');
  const [docType, setDocType] = useState<'DNI' | 'RUC' | 'CE'>(prefill?.docType || 'DNI');
  const [docNumber, setDocNumber] = useState<string>(prefill?.docNumber || '');
  const [phone, setPhone] = useState<string>(
    (prefill?.phone || '').replace(/\D/g, '').replace(/^51(?=\d{9}$)/, '').slice(0, 9)
  );
  const [email, setEmail] = useState<string>(prefill?.email || '');
  const [address, setAddress] = useState<string>(prefill?.address || '');
  const [claimAmount, setClaimAmount] = useState<string>('');
  const [description, setDescription] = useState<string>('');
  const [consumerRequest, setConsumerRequest] = useState<string>('');
  const [privacyAck, setPrivacyAck] = useState<boolean>(false);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [receipt, setReceipt] = useState<{
    code: string;
    kind: string;
    due_date_label: string;
    email_sent?: boolean;
  } | null>(null);

  const [prevOpen, setPrevOpen] = useState<boolean>(open);
  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open && prefill) {
      if (prefill.fullName && !fullName) setFullName(prefill.fullName);
      if (prefill.docType && !docNumber) setDocType(prefill.docType);
      if (prefill.docNumber && !docNumber) setDocNumber(prefill.docNumber);
      if (prefill.phone && !phone) {
        const clean = prefill.phone.replace(/\D/g, '').replace(/^51(?=\d{9}$)/, '').slice(0, 9);
        if (clean) setPhone(clean);
      }
      if (prefill.email && !email) setEmail(prefill.email);
      if (prefill.address && !address) setAddress(prefill.address);
      if (prefill.defaultService) setService(prefill.defaultService);
    }
  }

  if (typeof document === 'undefined') return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!consumerRequest.trim()) {
      setError('Indica el pedido concreto o solución que solicitas.');
      return;
    }
    if (!privacyAck) {
      setError('Confirma el aviso de tratamiento de datos para tramitar la Hoja de Reclamación.');
      return;
    }
    setBusy(true);
    try {
      const res = await apiRequest<{
        code: string;
        kind: string;
        due_at: string;
        due_date_label: string;
        email_sent?: boolean;
      }>('/complaints', {
        method: 'POST',
        body: JSON.stringify({
          kind,
          service,
          full_name: fullName.trim(),
          doc_type: docType,
          doc_number: docNumber.replace(/\D/g, ''),
          phone: phone.replace(/\D/g, ''),
          email: email.trim(),
          address: address.trim() || undefined,
          claim_amount: claimAmount.trim() || undefined,
          description: description.trim(),
          request: consumerRequest.trim() || undefined
        })
      });
      setReceipt({
        code: res.code,
        kind: res.kind || kind,
        due_date_label: res.due_date_label || '15 días hábiles',
        email_sent: res.email_sent
      });
    } catch (err: any) {
      setError(err?.message || 'No pudimos registrar tu hoja de reclamación. Verifica los campos.');
    } finally {
      setBusy(false);
    }
  };

  const resetForm = () => {
    setReceipt(null);
    setDescription('');
    setConsumerRequest('');
    setClaimAmount('');
    setError(null);
  };

  return createPortal(
    <AnimatePresence>
      {open && (
        <div className="kuota-lg-scope fixed inset-0 z-[92] flex flex-col justify-end items-center">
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
            aria-labelledby="complaints-book-title"
            initial={reduced ? { opacity: 0 } : { y: '100%' }}
            animate={reduced ? { opacity: 1 } : { y: 0 }}
            exit={reduced ? { opacity: 0 } : { y: '100%' }}
            transition={reduced ? { duration: 0.12 } : { type: 'spring', damping: 30, stiffness: 320 }}
            className="relative z-10 w-full max-w-md max-h-[90dvh] bg-[#E6EDFD] rounded-t-[28px] border-t border-[#AFC5F6]/70 shadow-[0_-12px_34px_rgba(11,37,69,0.24)] flex flex-col overflow-hidden text-[#0B2545]"
          >
            {/* Cabecera oficial Libro de Reclamaciones */}
            <div className="px-4 pt-3 pb-3 bg-[#FFFEFF] border-b border-[#AFC5F6]/45 shrink-0">
              <div className="w-10 h-1 bg-[#AFC5F6] rounded-full mx-auto mb-2.5" />
              <div className="flex items-center justify-between gap-2.5">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="w-10 h-10 rounded-full bg-[#1A3BB0] text-[#FFFEFF] flex items-center justify-center shrink-0">
                    <BookOpen size={19} />
                  </div>
                  <div className="min-w-0">
                    <h2 id="complaints-book-title" className="font-display text-sm font-bold text-[#0B2545] truncate">
                      Libro de Reclamaciones Virtual
                    </h2>
                    <p className="text-[11px] text-[#4A5F7E] truncate">
                      Ley N.° 29571 · Atención máx. 15 días hábiles
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <a
                    href={`${API_ORIGIN}/reclamaciones`}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label="Abrir Libro de Reclamaciones en web"
                    title="Abrir en navegador"
                    className="w-8 h-8 rounded-full bg-[#E6EDFD] text-[#1A3BB0] flex items-center justify-center"
                  >
                    <ExternalLink size={14} />
                  </a>
                  <button
                    type="button"
                    onClick={onClose}
                    aria-label="Cerrar Libro de Reclamaciones"
                    className="w-8 h-8 rounded-full bg-[#E6EDFD] text-[#0B2545] flex items-center justify-center cursor-pointer"
                  >
                    <X size={16} />
                  </button>
                </div>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-4 pb-[max(20px,env(safe-area-inset-bottom))] space-y-3.5">
              {receipt ? (
                <div className="p-5 rounded-[24px] kuota-card text-center space-y-3.5">
                  <div className="w-14 h-14 mx-auto rounded-full bg-[#1A3BB0] text-[#FFFEFF] flex items-center justify-center">
                    <CheckCircle2 size={28} />
                  </div>
                  <div className="space-y-1">
                    <span className="inline-block px-3 py-0.5 rounded-full bg-[#E6EDFD] text-[#1A3BB0] font-display text-[11px] font-semibold">
                      {receipt.kind === 'QUEJA' ? 'Queja registrada' : 'Reclamo registrado'}
                    </span>
                    <h3 className="font-display text-lg font-bold text-[#0B2545]">
                      Hoja de Reclamación emitida
                    </h3>
                  </div>

                  <div className="p-3.5 rounded-[18px] bg-[#E6EDFD] border border-[#AFC5F6] flex items-center justify-between gap-2">
                    <span className="font-mono text-base font-bold tracking-wider text-[#1A3BB0]">
                      {receipt.code}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        navigator.clipboard?.writeText(receipt.code).catch(() => {});
                        setCopied(true);
                        window.setTimeout(() => setCopied(false), 1800);
                      }}
                      className="px-3 py-1.5 rounded-full bg-[#FFFEFF] text-[#0B2545] text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Copy size={13} /> {copied ? 'Copiado' : 'Copiar'}
                    </button>
                  </div>

                  <p className="text-xs text-[#4A5F7E] leading-relaxed">
                    Guarda este código de seguimiento.{' '}
                    {receipt.email_sent ? 'Te enviamos una constancia a tu correo. ' : ''}
                    Responderemos a más tardar el <strong className="text-[#0B2545]">{receipt.due_date_label}</strong>{' '}
                    (plazo máximo improrrogable de 15 días hábiles · Ley N.° 31435).
                  </p>

                  <div className="grid grid-cols-2 gap-2 pt-1">
                    <button
                      type="button"
                      onClick={resetForm}
                      className="h-11 rounded-full bg-[#E6EDFD] text-[#0B2545] font-display text-xs font-semibold cursor-pointer"
                    >
                      Nueva hoja
                    </button>
                    <button
                      type="button"
                      onClick={onClose}
                      className="h-11 rounded-full lg-btn-primary text-[#FFFEFF] font-display text-xs font-semibold cursor-pointer"
                    >
                      Listo
                    </button>
                  </div>
                </div>
              ) : (
                <form onSubmit={handleSubmit} className="space-y-3">
                  {/* Identificación del proveedor y diferencia legal Reclamo vs Queja */}
                  <div className="p-3.5 rounded-[20px] kuota-card-soft text-xs text-[#0B2545] space-y-1.5 leading-relaxed">
                    <p className="font-display font-bold text-[#1A3BB0]">
                      Proveedor: Kuota Perú · Lima, Perú (kuota.pro · hola@kuota.pro)
                    </p>
                    <p className="text-[11.5px] text-[#4A5F7E]">
                      <strong className="text-[#0B2545]">Reclamo:</strong> disconformidad con los productos o servicios.{' '}
                      <strong className="text-[#0B2545]">Queja:</strong> malestar respecto a la atención al usuario.
                    </p>
                  </div>

                  {/* Selector Reclamo / Queja */}
                  <div className="grid grid-cols-2 gap-2 p-1 rounded-full bg-[#D6E3FC]/75" role="radiogroup" aria-label="Tipo de solicitud">
                    {(['RECLAMO', 'QUEJA'] as const).map((k) => (
                      <button
                        key={k}
                        type="button"
                        role="radio"
                        aria-checked={kind === k}
                        onClick={() => setKind(k)}
                        className={`min-h-[38px] rounded-full font-display text-xs font-semibold transition cursor-pointer ${
                          kind === k ? 'bg-[#1A3BB0] text-[#FFFEFF]' : 'text-[#0B2545]'
                        }`}
                      >
                        {k === 'RECLAMO' ? 'Reclamo' : 'Queja'}
                      </button>
                    ))}
                  </div>

                  <div className="p-4 rounded-[24px] kuota-card space-y-3">
                    <div>
                      <label htmlFor="cb-service" className="block font-display text-xs font-semibold text-[#0B2545] mb-1">
                        Servicio relacionado
                      </label>
                      <select
                        id="cb-service"
                        value={service}
                        onChange={(e) => setService(e.target.value)}
                        className="w-full h-11 px-3 rounded-[14px] bg-[#FFFEFF] border border-[#AFC5F6] text-xs text-[#0B2545] outline-none focus:border-[#1A3BB0]"
                      >
                        {SERVICES.map((s) => (
                          <option key={s} value={s}>
                            {s}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label htmlFor="cb-fullname" className="block font-display text-xs font-semibold text-[#0B2545] mb-1">
                        Nombre completo o razón social *
                      </label>
                      <input
                        id="cb-fullname"
                        type="text"
                        required
                        minLength={3}
                        maxLength={120}
                        value={fullName}
                        onChange={(e) => setFullName(e.target.value)}
                        placeholder="Ej. María Quispe Huamán"
                        className="w-full h-11 px-3.5 rounded-[14px] bg-[#FFFEFF] border border-[#AFC5F6] text-xs text-[#0B2545] outline-none focus:border-[#1A3BB0]"
                      />
                    </div>

                    <div className="grid grid-cols-[104px_1fr] gap-2">
                      <div>
                        <label htmlFor="cb-doctype" className="block font-display text-xs font-semibold text-[#0B2545] mb-1">
                          Documento
                        </label>
                        <select
                          id="cb-doctype"
                          value={docType}
                          onChange={(e) => setDocType(e.target.value as 'DNI' | 'RUC' | 'CE')}
                          className="w-full h-11 px-2.5 rounded-[14px] bg-[#FFFEFF] border border-[#AFC5F6] text-xs text-[#0B2545] outline-none focus:border-[#1A3BB0]"
                        >
                          <option value="DNI">DNI</option>
                          <option value="RUC">RUC</option>
                          <option value="CE">CE</option>
                        </select>
                      </div>
                      <div>
                        <label htmlFor="cb-docnum" className="block font-display text-xs font-semibold text-[#0B2545] mb-1">
                          Número *
                        </label>
                        <input
                          id="cb-docnum"
                          type="text"
                          required
                          inputMode="numeric"
                          maxLength={docType === 'DNI' ? 8 : docType === 'RUC' ? 11 : 12}
                          value={docNumber}
                          onChange={(e) => setDocNumber(e.target.value.replace(/\D/g, ''))}
                          placeholder={docType === 'DNI' ? '8 dígitos' : docType === 'RUC' ? '11 dígitos' : 'Número CE'}
                          className="w-full h-11 px-3.5 rounded-[14px] bg-[#FFFEFF] border border-[#AFC5F6] text-xs text-[#0B2545] outline-none focus:border-[#1A3BB0]"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <div>
                        <label htmlFor="cb-phone" className="block font-display text-xs font-semibold text-[#0B2545] mb-1">
                          Celular (9 dígitos) *
                        </label>
                        <input
                          id="cb-phone"
                          type="tel"
                          required
                          inputMode="numeric"
                          maxLength={9}
                          value={phone}
                          onChange={(e) => setPhone(e.target.value.replace(/\D/g, '').slice(0, 9))}
                          placeholder="9XXXXXXXX"
                          className="w-full h-11 px-3.5 rounded-[14px] bg-[#FFFEFF] border border-[#AFC5F6] text-xs text-[#0B2545] outline-none focus:border-[#1A3BB0]"
                        />
                      </div>
                      <div>
                        <label htmlFor="cb-email" className="block font-display text-xs font-semibold text-[#0B2545] mb-1">
                          Correo para respuesta *
                        </label>
                        <input
                          id="cb-email"
                          type="email"
                          required
                          maxLength={120}
                          value={email}
                          onChange={(e) => setEmail(e.target.value)}
                          placeholder="tu@correo.com"
                          className="w-full h-11 px-3.5 rounded-[14px] bg-[#FFFEFF] border border-[#AFC5F6] text-xs text-[#0B2545] outline-none focus:border-[#1A3BB0]"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <div>
                        <label htmlFor="cb-address" className="block font-display text-xs font-semibold text-[#0B2545] mb-1">
                          Distrito / Domicilio (opcional)
                        </label>
                        <input
                          id="cb-address"
                          type="text"
                          maxLength={160}
                          value={address}
                          onChange={(e) => setAddress(e.target.value)}
                          placeholder="Ej. Miraflores, Lima"
                          className="w-full h-11 px-3.5 rounded-[14px] bg-[#FFFEFF] border border-[#AFC5F6] text-xs text-[#0B2545] outline-none focus:border-[#1A3BB0]"
                        />
                      </div>
                      <div>
                        <label htmlFor="cb-amount" className="block font-display text-xs font-semibold text-[#0B2545] mb-1">
                          Monto reclamado S/ (opcional)
                        </label>
                        <input
                          id="cb-amount"
                          type="text"
                          inputMode="decimal"
                          maxLength={12}
                          value={claimAmount}
                          onChange={(e) => setClaimAmount(e.target.value)}
                          placeholder="0.00"
                          className="w-full h-11 px-3.5 rounded-[14px] bg-[#FFFEFF] border border-[#AFC5F6] text-xs text-[#0B2545] outline-none focus:border-[#1A3BB0]"
                        />
                      </div>
                    </div>

                    <div>
                      <label htmlFor="cb-description" className="block font-display text-xs font-semibold text-[#0B2545] mb-1">
                        Detalle del {kind === 'QUEJA' ? 'malestar (queja)' : 'reclamo'} *
                      </label>
                      <textarea
                        id="cb-description"
                        required
                        minLength={10}
                        maxLength={2000}
                        rows={3}
                        value={description}
                        onChange={(e) => setDescription(e.target.value)}
                        placeholder="Describe qué ocurrió, fecha aproximada y código de operación si aplica."
                        className="w-full p-3 rounded-[14px] bg-[#FFFEFF] border border-[#AFC5F6] text-xs text-[#0B2545] outline-none focus:border-[#1A3BB0]"
                      />
                    </div>

                    <div>
                      <label htmlFor="cb-request" className="block font-display text-xs font-semibold text-[#0B2545] mb-1">
                        Pedido concreto del consumidor *
                      </label>
                      <textarea
                        id="cb-request"
                        required
                        minLength={3}
                        maxLength={1000}
                        rows={2}
                        value={consumerRequest}
                        onChange={(e) => setConsumerRequest(e.target.value)}
                        placeholder="¿Qué solución solicitas?"
                        className="w-full p-3 rounded-[14px] bg-[#FFFEFF] border border-[#AFC5F6] text-xs text-[#0B2545] outline-none focus:border-[#1A3BB0]"
                      />
                    </div>
                  </div>

                  <label className="flex items-start gap-2.5 px-1 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={privacyAck}
                      onChange={(e) => setPrivacyAck(e.target.checked)}
                      className="mt-0.5 w-4 h-4 accent-[#1A3BB0] shrink-0"
                    />
                    <span className="text-[11px] text-[#4A5F7E] leading-snug">
                      Autorizo el tratamiento de mis datos en el banco <strong>Libro de Reclamaciones (BD-KUOTA-04)</strong>{' '}
                      para atender esta solicitud conforme a la Ley N.° 29733. La formulación del reclamo no impide acudir a otras vías ni es requisito previo ante INDECOPI.
                    </span>
                  </label>

                  {error && (
                    <div role="alert" className="p-3 rounded-[16px] bg-red-50 border border-red-200 text-xs text-red-700 flex items-center gap-2">
                      <AlertCircle size={15} className="shrink-0" />
                      <span>{error}</span>
                    </div>
                  )}

                  <button
                    type="submit"
                    disabled={busy}
                    className="w-full h-12 rounded-full lg-btn-primary text-[#FFFEFF] font-display text-sm font-semibold flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
                  >
                    {busy ? (
                      <>
                        <Loader2 size={16} className="animate-spin" />
                        <span>Registrando hoja…</span>
                      </>
                    ) : (
                      <span>Enviar Hoja de Reclamación</span>
                    )}
                  </button>
                </form>
              )}
            </div>
          </m.section>
        </div>
      )}
    </AnimatePresence>,
    document.body
  );
};
