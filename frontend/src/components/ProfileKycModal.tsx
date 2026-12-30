// Modal Apple Liquid Glass de Verificación KYC (DNI frente + reverso + Selfie + RENIEC + Didit Biometría)
// accesible desde Mi Cuenta -> Seguridad para cualquier comercio existente.
import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  BadgeCheck,
  Camera,
  CheckCircle2,
  ExternalLink,
  IdCard,
  Loader2,
  ScanLine,
  ShieldCheck,
  Sparkles,
  X
} from 'lucide-react';
import { api, type DniScanResponse, type KycCapabilities } from '../api/client';
import { v2Api } from '../api/v2';
import { KycDocumentScanner, type KycScannerCapture } from './KycDocumentScanner';
import type { KycCaptureMode } from '../lib/kycImageQuality';
import { hapticLight, hapticSuccess } from '../lib/haptics';

interface ProfileKycModalProps {
  profile: any;
  referenceMode?: 'DNI_CARD' | 'RENIEC_PHOTO';
  onClose: () => void;
  onUpdated: () => void | Promise<void>;
  onToast: (msg: string, tone?: 'success' | 'error' | 'info') => void;
}

export const ProfileKycModal: React.FC<ProfileKycModalProps> = ({
  profile,
  referenceMode = 'DNI_CARD',
  onClose,
  onUpdated,
  onToast
}) => {
  const [caps, setCaps] = useState<KycCapabilities | null>(null);
  const [scannerMode, setScannerMode] = useState<KycCaptureMode | null>(null);
  const [dniFront, setDniFront] = useState<string | null>(null);
  const [dniBack, setDniBack] = useState<string | null>(null);
  const [selfie, setSelfie] = useState<string | null>(null);

  const [scanningOcr, setScanningOcr] = useState(false);
  const [scanResult, setScanResult] = useState<DniScanResponse | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [diditBusy, setDiditBusy] = useState(false);
  const [diditUrl, setDiditUrl] = useState<string | null>(null);
  const [biometricConsent, setBiometricConsent] = useState(false);
  const [faceBandNote, setFaceBandNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retryGuidance, setRetryGuidance] = useState<string | null>(null);

  const requiresDniCard = referenceMode !== 'RENIEC_PHOTO';

  useEffect(() => {
    api.getKycCapabilities().then(setCaps).catch(() => {});
  }, []);

  const kycStatus = String(profile?.kyc_status || 'PENDING').toUpperCase();
  const isVerified = kycStatus === 'VERIFIED' || kycStatus === 'APPROVED';
  const isInReview = kycStatus === 'IN_REVIEW' || kycStatus === 'IN_PROGRESS';

  const handleCapture = async (capture: KycScannerCapture) => {
    setError(null);
    if (capture.mode === 'dni_front') {
      setDniFront(capture.dataUrl);
      setScanningOcr(true);
      try {
        const res = await api.scanDniDocument({ dni_front: capture.dataUrl, doc_type: 'DNI' });
        setScanResult(res);
        if (res.reniec.matched) {
          hapticSuccess();
          onToast(`DNI ${res.dni_number} validado con RENIEC.`, 'success');
        } else if (res.dni_number) {
          onToast(`DNI ${res.dni_number} leído correctamente.`, 'success');
        } else if (!res.quality.ok) {
          setError(res.quality.guidance);
        }
      } catch (e: any) {
        setError(e?.message || 'Captura guardada. Puedes continuar con el envío.');
      } finally {
        setScanningOcr(false);
      }
    } else if (capture.mode === 'dni_back') {
      setDniBack(capture.dataUrl);
      onToast('Reverso del DNI capturado.', 'success');
    } else {
      setSelfie(capture.dataUrl);
      onToast('Selfie biométrica capturada.', 'success');
    }
  };

  const handleSubmitPacket = async () => {
    if (!biometricConsent) {
      setError('Marca tu consentimiento biométrico expreso (Ley N.° 29733 art. 13.6) antes de enviar tus fotos.');
      return;
    }
    if ((requiresDniCard && !dniFront) || !selfie) {
      setError(
        requiresDniCard
          ? 'Escanea el frente de tu DNI y tu selfie para validar tu identidad.'
          : 'Toma tu selfie con luz frontal para validar tu identidad.'
      );
      return;
    }
    setSubmitting(true);
    setError(null);
    setFaceBandNote(null);
    setRetryGuidance(null);
    try {
      const res = await api.submitMerchantSelfKycDocs({
        ...(dniFront ? { dni_front: dniFront } : {}),
        ...(dniBack ? { dni_back: dniBack } : {}),
        selfie,
        reference: referenceMode,
        biometric_consent_accepted: true,
        biometric_notice_version: '2026.3',
        biometric_face_consent: true,
        biometric_consent_version: '2026.3',
        ...(scanResult?.dni_number ? { dni_number: scanResult.dni_number } : {}),
        ...(scanResult?.reniec.official_full_name || scanResult?.full_name
          ? { full_name: scanResult.reniec.official_full_name || scanResult.full_name || undefined }
          : {})
      });
      if (res.face_action_hint === 'RETRY_SELFIE') {
        setRetryGuidance(
          res.message ||
            'Corrige la luz (de frente, sin reflejo) y retira lentes oscuros, gorro o mascarilla antes de volver a intentarlo.'
        );
        return;
      }
      if (res.face_match_band === 'GRAY_ZONE') {
        setFaceBandNote(
          'Cotejo preliminar en zona intermedia: completa la prueba de vida 3D con Didit abajo para validar tu identidad al instante.'
        );
      } else if (res.face_match_band === 'PASS_MATCH') {
        setFaceBandNote(
          'Cotejo preliminar superado: continúa con Didit 3D o espera revisión para activar Nivel Ampliado.'
        );
      }
      hapticSuccess();
      onToast(
        res.message || 'DNI y selfie recibidos sin almacenar imágenes. Completa Didit 3D o espera revisión.',
        res.status === 'APPROVED' ? 'success' : 'info'
      );
      await onUpdated();
    } catch (e: any) {
      if (e?.code === 'FACE_RETRY_CAPTURE' || e?.code === 'FACE_MISMATCH_RETRY') {
        setSelfie(null);
      }
      setError(e?.message || 'No pudimos enviar tus documentos KYC.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleStartDidit = async () => {
    if (!biometricConsent) {
      setError('Marca tu consentimiento biométrico expreso (Ley N.° 29733 art. 13.6) antes de iniciar Didit 3D.');
      return;
    }
    setDiditBusy(true);
    setError(null);
    try {
      await v2Api
        .recordLegalConsent({
          actor_type: 'MERCHANT',
          actor_id: profile?.id ? String(profile.id) : undefined,
          phone: profile?.phone ? String(profile.phone) : undefined,
          cross_border_accepted: true,
          biometric_kyc_accepted: true,
          biometric_notice_version: '2026.3',
          source: 'PROFILE_KYC_DIDIT'
        })
        .catch(() => {});
      const res = await api.startMerchantSelfKyc();
      const targetUrl = res.url || res.verification_url || null;
      if (targetUrl) {
        setDiditUrl(targetUrl);
        window.open(targetUrl, '_blank', 'noopener,noreferrer');
        onToast('Abrimos la verificación biométrica oficial de Didit 3D.', 'info');
      } else {
        onToast('Didit aún está en modo prueba. Usa el escáner DNI + Selfie aquí mismo.', 'info');
      }
    } catch (e: any) {
      setError(e?.message || 'No pudimos iniciar Didit en este momento.');
    } finally {
      setDiditBusy(false);
    }
  };

  return (
    <div className="space-y-3.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-9 h-9 rounded-xl bg-[#eff3ff] text-[#1a3bb0] flex items-center justify-center shrink-0">
            <ShieldCheck size={19} />
          </div>
          <div className="min-w-0">
            <h4 className="text-sm font-black text-[#0b2545] truncate">Identidad KYC · DNI y Biometría</h4>
            <p className="text-[10.5px] text-[#4a5f7e] truncate">
              {isVerified ? 'Identidad verificada · Nivel ampliado' : 'Verifica tu DNI físico + selfie con seguridad bancaria'}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Cerrar"
          className="w-8 h-8 rounded-full bg-slate-100 flex items-center justify-center cursor-pointer shrink-0"
        >
          <X size={16} />
        </button>
      </div>

      {/* Estado actual y motores activos */}
      <div className="p-3 rounded-2xl bg-[#eff3ff] border border-[#d3dcf2] space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-bold text-[#0b2545]">Estado KYC</span>
          <span
            className={`px-2.5 py-0.5 rounded-full text-[10px] font-black inline-flex items-center gap-1 ${
              isVerified
                ? 'bg-emerald-100 text-emerald-800'
                : isInReview
                  ? 'bg-blue-100 text-[#1a3bb0]'
                  : 'bg-amber-100 text-amber-900'
            }`}
          >
            {isVerified ? <BadgeCheck size={12} /> : <Sparkles size={11} />}
            {isVerified ? 'Verificado' : isInReview ? 'En revisión / Didit' : 'Pendiente de ampliar'}
          </span>
        </div>
        <div className="flex flex-wrap gap-1.5 text-[10px] font-bold">
          <span className={`px-2 py-0.5 rounded-full ${caps?.reniec_live ? 'bg-emerald-100 text-emerald-800' : 'bg-white text-[#4a5f7e]'}`}>
            RENIEC: {caps?.reniec_live ? 'Activo en vivo' : 'Verificación en curso'}
          </span>
          <span className={`px-2 py-0.5 rounded-full ${caps?.ocr_live ? 'bg-emerald-100 text-emerald-800' : 'bg-white text-[#4a5f7e]'}`}>
            Escáner IA: {caps?.ocr_live ? 'Activo' : 'Guía local'}
          </span>
          <span className={`px-2 py-0.5 rounded-full ${caps?.didit_live ? 'bg-emerald-100 text-emerald-800' : 'bg-white text-[#4a5f7e]'}`}>
            Didit 3D: {caps?.didit_live ? 'Activo' : 'Listo'}
          </span>
        </div>
      </div>

      {/* Tarjetas de escaneo DNI Frente, Reverso y Selfie (en RENIEC_PHOTO solo se pide selfie) */}
      <div className={`grid gap-2 ${requiresDniCard ? 'grid-cols-3' : 'grid-cols-1'}`}>
        {(
          [
            ...(requiresDniCard
              ? [
                  { mode: 'dni_front' as const, label: 'DNI Frente', img: dniFront, icon: IdCard, req: true },
                  { mode: 'dni_back' as const, label: 'DNI Reverso', img: dniBack, icon: ScanLine, req: false }
                ]
              : []),
            { mode: 'selfie' as const, label: 'Selfie', img: selfie, icon: Camera, req: true }
          ]
        ).map((slot) => {
          const Icon = slot.icon;
          return (
            <button
              key={slot.mode}
              type="button"
              onClick={() => {
                hapticLight();
                setScannerMode(slot.mode);
              }}
              className={`relative rounded-2xl p-2 border text-center transition cursor-pointer flex flex-col items-center gap-1.5 ${
                slot.img
                  ? 'bg-emerald-50/70 border-emerald-300'
                  : 'bg-white border-[#d3dcf2] hover:border-[#1a3bb0]'
              }`}
            >
              {slot.img ? (
                <img src={slot.img} alt={slot.label} className="w-full h-14 object-cover rounded-xl" />
              ) : (
                <div className="w-full h-14 rounded-xl bg-[#eff3ff] text-[#1a3bb0] flex items-center justify-center">
                  <Icon size={20} />
                </div>
              )}
              <span className="text-[10.5px] font-black text-[#0b2545] leading-tight">{slot.label}</span>
              <span className="text-[9px] font-bold text-[#4a5f7e]">
                {slot.img ? '✓ Listo' : slot.req ? 'Requerido' : 'Opcional'}
              </span>
            </button>
          );
        })}
      </div>

      {scanningOcr && (
        <div className="p-2.5 rounded-xl bg-[#eff3ff] text-[#1a3bb0] text-xs font-bold flex items-center gap-2">
          <Loader2 size={15} className="animate-spin shrink-0" />
          <span>Leyendo datos de tu DNI y consultando RENIEC…</span>
        </div>
      )}

      {scanResult && !scanningOcr && (
        <div
          className={`p-3 rounded-2xl border text-xs space-y-1 ${
            scanResult.reniec.matched
              ? 'bg-emerald-50 border-emerald-200 text-emerald-950'
              : scanResult.dni_number
                ? 'bg-[#eff3ff] border-[#c5cfe8] text-[#0b2545]'
                : 'bg-amber-50 border-amber-200 text-amber-950'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-black inline-flex items-center gap-1">
              <CheckCircle2 size={14} className={scanResult.reniec.matched ? 'text-emerald-600' : 'text-[#1a3bb0]'} />
              {scanResult.reniec.matched
                ? 'DNI confirmado con RENIEC'
                : scanResult.dni_number
                  ? 'DNI escaneado correctamente'
                  : 'Captura de DNI validada'}
            </span>
            {scanResult.dni_number && <span className="font-mono font-black">{scanResult.dni_number}</span>}
          </div>
          {(scanResult.reniec.official_full_name || scanResult.full_name) && (
            <p className="text-[11px] font-bold truncate">
              {scanResult.reniec.official_full_name || scanResult.full_name}
            </p>
          )}
          <p className="text-[10px] opacity-80">{scanResult.quality.guidance}</p>
        </div>
      )}

      {faceBandNote && (
        <div className="p-2.5 rounded-xl bg-[#eff3ff] border border-[#c5cfe8] text-[11px] font-bold text-[#0b2545] flex items-center gap-2">
          <Sparkles size={14} className="text-[#1a3bb0] shrink-0" />
          <span>{faceBandNote}</span>
        </div>
      )}

      {retryGuidance && (
        <div role="status" className="p-3 rounded-2xl bg-amber-50 border border-amber-200 text-[11px] font-bold text-amber-950 space-y-2">
          <div className="flex items-start gap-2">
            <AlertTriangle size={14} className="shrink-0 text-amber-600 mt-0.5" />
            <span>{retryGuidance}</span>
          </div>
          <button
            type="button"
            onClick={() => {
              setRetryGuidance(null);
              setScannerMode('selfie');
            }}
            className="w-full h-9 rounded-full bg-amber-500 text-white text-[11px] font-black cursor-pointer"
          >
            Volver a intentar selfie
          </button>
        </div>
      )}

      {error && (
        <div role="alert" className="p-2.5 rounded-xl bg-red-50 border border-red-200 text-[11px] font-bold text-red-700 flex items-center gap-2">
          <AlertTriangle size={14} className="shrink-0" />
          <span>{error}</span>
        </div>
      )}

      <div className="space-y-2 pt-1">
        <label className="flex items-start gap-2.5 p-2.5 rounded-2xl bg-[#f7f9ff] border border-[#d3dcf2] cursor-pointer">
          <input
            type="checkbox"
            checked={biometricConsent}
            onChange={(e) => {
              setBiometricConsent(e.target.checked);
              if (e.target.checked) setError(null);
            }}
            className="mt-0.5 w-4 h-4 rounded accent-[#1a3bb0] shrink-0 cursor-pointer"
          />
          <span className="text-[10.5px] text-[#0b2545] leading-snug">
            <b>Consentimiento biométrico expreso (Ley N.° 29733 art. 13.6):</b> autorizo el cotejo de mi DNI y
            selfie (vía <b>Didit Identity</b> y pre-filtro efímero en RAM) exclusivamente para verificar mi identidad. Kuota <b>no almacena fotos
            de DNI, selfies ni plantillas biométricas</b>.
          </span>
        </label>

        <button
          type="button"
          disabled={submitting || (requiresDniCard && !dniFront) || !selfie || !biometricConsent}
          onClick={() => void handleSubmitPacket()}
          className="w-full h-11 rounded-full lg-btn-primary text-white text-xs font-black flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-55"
        >
          <ShieldCheck size={15} />
          <span>{submitting ? 'Verificando tu documento y selfie…' : 'Enviar DNI y selfie para verificar'}</span>
        </button>

        {caps?.didit_live && (
          <button
            type="button"
            disabled={diditBusy || !biometricConsent}
            onClick={() => void handleStartDidit()}
            className="w-full h-10 rounded-full bg-white border border-[#1a3bb0]/30 text-[#1a3bb0] text-xs font-extrabold flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-55"
          >
            <ExternalLink size={14} />
            <span>{diditBusy ? 'Abriendo Didit…' : diditUrl ? 'Reabrir verificación biométrica Didit 3D' : 'Verificar prueba de vida 3D con Didit'}</span>
          </button>
        )}

        <p className="text-[10px] text-center text-[#4a5f7e] leading-snug">
          Transmisión cifrada TLS 1.3 · Nivel Ampliado se activa solo tras validación Didit 3D o revisión oficial.
        </p>
      </div>

      <KycDocumentScanner
        open={scannerMode !== null}
        mode={scannerMode ?? 'dni_front'}
        onCapture={(res) => void handleCapture(res)}
        onClose={() => setScannerMode(null)}
      />
    </div>
  );
};
