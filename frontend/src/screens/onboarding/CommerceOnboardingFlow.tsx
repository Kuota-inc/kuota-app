// Registro del comercio (informal) · R1–R6 + A4 OTP + A5/A6 PIN (Kuota App v2).
// Entra en menos de 2 minutos solo con celular, DNI/CE, negocio, ubicación y permiso del validador.
import React, { useEffect, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { App as NativeApp } from '@capacitor/app';
import { api } from '../../api/client';
import { v2Api } from '../../api/v2';
import { enableListener, listenerStatus, openBatteryGuideSettings, refreshListener, type ListenerStatus } from '../../services/paymentListener';
import { track } from '../../lib/analytics';
import { SecurityPinScreen } from './SecurityPinScreen';
import { KycDocumentScanner, type KycScannerCapture } from '../../components/KycDocumentScanner';
import type { KycCaptureMode } from '../../lib/kycImageQuality';
import { LegalDocumentModal, type LegalDocTab } from '../../components/LegalDocumentModal';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  BadgeCheck,
  BellRing,
  Camera,
  CheckCircle2,
  IdCard,
  Loader2,
  MapPin,
  Phone,
  ScanLine,
  ShieldCheck,
  Sparkles,
  Store
} from 'lucide-react';

interface CommerceOnboardingFlowProps {
  sessionId: string;
  onBack?: () => void;
  onFinishToHome: () => void;
  onFinishToFormalize: () => void;
  onGoToLogin: () => void;
}

type Step = 'R1' | 'A4' | 'R2' | 'R3' | 'R4' | 'R5' | 'PIN' | 'R6';

const CATEGORIES = [
  { id: 'FOOD', label: 'Bodega y minimarket' },
  { id: 'TEXTILES', label: 'Ropa, textil y confección' },
  { id: 'GASTRONOMY', label: 'Restaurante y cafetería' },
  { id: 'FOOTWEAR', label: 'Calzado y accesorios' },
  { id: 'TECH', label: 'Tecnología y celulares' },
  { id: 'OTHER', label: 'Otro rubro' }
];

const SENIORITY = [
  { id: 'LT_6M', label: 'Menos de 6 meses' },
  { id: '6M_1Y', label: '6 meses a 1 año' },
  { id: '1Y_3Y', label: '1 a 3 años' },
  { id: 'CONSOLIDATED', label: 'Más de 3 años' }
];

const STEP_INDEX: Record<Step, number> = { R1: 1, A4: 2, R2: 3, R3: 4, R4: 5, R5: 6, PIN: 7, R6: 8 };
const STEP_LABEL: Record<Step, string> = {
  R1: 'Paso 1 de 7 · Tu celular',
  A4: 'Paso 2 de 7 · Verificación',
  R2: 'Paso 3 de 7 · Tu identidad',
  R3: 'Paso 4 de 7 · Tu negocio',
  R4: 'Paso 5 de 7 · Ubicación',
  R5: 'Paso 6 de 7 · Validador Yape/Plin',
  PIN: 'Paso 7 de 7 · Tu PIN',
  R6: '¡Comercio activado!'
};
const DRAFT_KEY = 'kuota.v2.commerce_onboarding_draft';

function readDraft(): Record<string, any> {
  try {
    // P0-13: Borrador en sessionStorage (no localStorage) y sin PII sensible (DNI/nombre/dirección/GPS).
    localStorage.removeItem(DRAFT_KEY);
    const raw = sessionStorage.getItem(DRAFT_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export const CommerceOnboardingFlow: React.FC<CommerceOnboardingFlowProps> = ({
  sessionId,
  onBack,
  onFinishToHome,
  onFinishToFormalize,
  onGoToLogin
}) => {
  const initialDraft = readDraft();
  const [activeSessionId, setActiveSessionId] = useState<string>(() => {
    const resumed = initialDraft.step && ['R2', 'R3', 'R4', 'R5'].includes(initialDraft.step);
    return resumed && typeof initialDraft.sessionId === 'string' && initialDraft.sessionId.startsWith('ses_')
      ? initialDraft.sessionId
      : sessionId;
  });
  const [step, setStep] = useState<Step>(() => {
    const s = initialDraft.step;
    return s && ['R1', 'R2', 'R3', 'R4', 'R5'].includes(s) ? (s as Step) : 'R1';
  });
  const [phone, setPhone] = useState<string>(initialDraft.phone || '');
  const [otpId, setOtpId] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [devOtpHint, setDevOtpHint] = useState<string | null>(null);

  const [docType, setDocType] = useState<'DNI' | 'CE'>(initialDraft.docType === 'CE' ? 'CE' : 'DNI');
  const [dni, setDni] = useState<string>(initialDraft.dni || '');
  const [fullName, setFullName] = useState<string>(initialDraft.fullName || '');
  const [selfieConfirmed, setSelfieConfirmed] = useState<boolean>(Boolean(initialDraft.selfieConfirmed));
  const [biometricConsent, setBiometricConsent] = useState<boolean>(false);
  const [selfiePreview, setSelfiePreview] = useState<string | null>(null);
  const [dniFrontPreview, setDniFrontPreview] = useState<string | null>(null);
  const [dniBackPreview, setDniBackPreview] = useState<string | null>(null);
  const [scannerMode, setScannerMode] = useState<KycCaptureMode | null>(null);
  const [scanningDni, setScanningDni] = useState(false);
  const [reniecVerified, setReniecVerified] = useState(false);
  const [scanNote, setScanNote] = useState<string | null>(null);

  // R3 secuencial: subpaso 0 = nombre, 1 = rubro, 2 = antigüedad
  const [r3Sub, setR3Sub] = useState<0 | 1 | 2>(0);
  const [businessName, setBusinessName] = useState<string>(initialDraft.businessName || '');
  const [category, setCategory] = useState<string>(initialDraft.category || 'TEXTILES');
  const [seniority, setSeniority] = useState<string>(initialDraft.seniority || '1Y_3Y');
  // R5 estado real del permiso del validador en Android
  const [valStatus, setValStatus] = useState<ListenerStatus>(listenerStatus());
  const [openedAndroidSettings, setOpenedAndroidSettings] = useState(false);

  const [zone, setZone] = useState<string>(initialDraft.zone || 'Gamarra');
  const [address, setAddress] = useState<string>(initialDraft.address || '');
  const [district, setDistrict] = useState<string>(initialDraft.district || 'La Victoria');
  const [coords, setCoords] = useState<{ lat: number; lng: number }>(
    initialDraft.coords?.lat ? initialDraft.coords : { lat: -12.0645, lng: -77.0142 }
  );
  const [gpsLoading, setGpsLoading] = useState(false);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [legalAccepted, setLegalAccepted] = useState(false);
  const [marketingOptIn, setMarketingOptIn] = useState(false);
  const [legalModalTab, setLegalModalTab] = useState<LegalDocTab | null>(null);

  // APK-057 / P0-13 · Autoguardado de sesión sin PII (ni DNI, ni nombre completo, ni dirección/GPS en disco)
  useEffect(() => {
    try {
      localStorage.removeItem(DRAFT_KEY);
      if (step === 'R6') {
        sessionStorage.removeItem(DRAFT_KEY);
        track('commerce_onboarding_completed', { category, district });
      } else if (step !== 'A4' && step !== 'PIN') {
        sessionStorage.setItem(
          DRAFT_KEY,
          JSON.stringify({ sessionId: activeSessionId, step, docType, businessName, category, seniority, zone, district })
        );
      }
    } catch {
      /* sin almacenamiento */
    }
  }, [activeSessionId, step, docType, businessName, category, seniority, zone, district]);

  const ensureServerSession = async (): Promise<string> => {
    if (activeSessionId && activeSessionId !== 'ses_v2_default') return activeSessionId;
    const created: any = await api.createSession('MERCHANT');
    const sid = created?.session_id || activeSessionId;
    setActiveSessionId(sid);
    return sid;
  };

  const sendOtp = async () => {
    const clean = phone.replace(/\D/g, '');
    if (clean.length !== 9 || !clean.startsWith('9')) {
      setError('Ingresa un celular peruano de 9 dígitos (empieza con 9).');
      return;
    }
    if (!legalAccepted) {
      setError('Acepta los Términos, la Política de Privacidad y el Flujo Internacional de Datos para continuar.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      void v2Api
        .recordLegalConsent({
          actor_type: 'MERCHANT',
          phone: clean,
          cross_border_accepted: true,
          marketing_opt_in: marketingOptIn,
          source: 'MERCHANT_ONBOARDING'
        })
        .catch(() => {});
      const r = await v2Api.sendOtp(clean, 'REGISTER_MERCHANT', 'WHATSAPP');
      setOtpId(r.otp_id);
      setDevOtpHint(r.dev_code ?? null);
      setStep('A4');
    } catch (e: any) {
      setError(e?.message || 'No pudimos enviar el código.');
    } finally {
      setBusy(false);
    }
  };

  const verifyOtp = async () => {
    if (otpCode.length !== 6) {
      setError('Ingresa el código de 6 dígitos.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await v2Api.verifyOtp(otpId, otpCode);
      setStep('R2');
    } catch (e: any) {
      setError(e?.message || 'Código incorrecto.');
    } finally {
      setBusy(false);
    }
  };

  const handleDniChange = (val: string) => {
    const clean = docType === 'DNI' ? val.replace(/\D/g, '').slice(0, 8) : val.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 12);
    setDni(clean);
    setReniecVerified(false);
    setError(null);
    if (docType === 'DNI' && clean.length === 8) {
      api.lookupDni(clean).then((r) => {
        if (r?.full_name) {
          setFullName(r.full_name.toUpperCase());
          setReniecVerified(Boolean(r.verified !== false));
        }
      }).catch(() => {});
    }
  };

  const handleKycScannerCapture = async (capture: KycScannerCapture) => {
    setError(null);
    if (capture.mode === 'selfie') {
      setSelfiePreview(capture.dataUrl);
      setSelfieConfirmed(true);
      return;
    }
    if (capture.mode === 'dni_back') {
      setDniBackPreview(capture.dataUrl);
      setScanNote('Reverso del DNI capturado con nitidez.');
      return;
    }
    setDniFrontPreview(capture.dataUrl);
    setScanningDni(true);
    setScanNote(null);
    try {
      const scan = await api.scanDniDocument({ dni_front: capture.dataUrl, doc_type: docType });
      if (scan.dni_number && docType === 'DNI') setDni(scan.dni_number);
      const bestName = scan.reniec.official_full_name || scan.full_name;
      if (bestName) setFullName(bestName.toUpperCase());
      if (scan.reniec.matched) {
        setReniecVerified(true);
        setScanNote('DNI leído y validado automáticamente con RENIEC.');
      } else if (scan.dni_number) {
        setScanNote('DNI leído automáticamente. Verifica que tu nombre esté exacto.');
      } else {
        setScanNote(scan.quality.guidance);
      }
    } catch {
      setScanNote('Foto del DNI guardada. Confirma tus 8 dígitos y nombre abajo.');
    } finally {
      setScanningDni(false);
    }
  };

  const submitIdentity = async () => {
    const docOk = docType === 'DNI' ? /^\d{8}$/.test(dni) : /^[0-9A-Z]{9,12}$/.test(dni);
    if (!docOk) {
      setError(docType === 'DNI' ? 'Ingresa un DNI válido de 8 dígitos.' : 'Ingresa tu carnet de extranjería (9 a 12 caracteres).');
      return;
    }
    if (fullName.trim().length < 3) {
      setError('Ingresa tus nombres y apellidos completos.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const sid = await ensureServerSession();
      const saved: any = await api.saveMerchantIdentity(sid, {
        doc_type: docType,
        dni,
        full_name: fullName.trim(),
        phone: phone.replace(/\D/g, ''),
        whatsapp_opt_in: true
      });
      if (saved?.request_id && (dniFrontPreview || selfiePreview)) {
        if (!biometricConsent) {
          setError('Marca tu consentimiento biométrico expreso (Ley N.° 29733 art. 13.6) para enviar tus fotos KYC, o retira la selfie para continuar después.');
          setBusy(false);
          return;
        }
        await v2Api
          .recordLegalConsent({
            actor_type: 'MERCHANT',
            phone: phone.replace(/\D/g, ''),
            cross_border_accepted: true,
            biometric_kyc_accepted: true,
            biometric_notice_version: '2026.3',
            source: 'ONBOARDING_R2_KYC'
          })
          .catch(() => {});
        await api
          .submitMerchantKycDocuments(String(saved.request_id), sid, {
            ...(dniFrontPreview ? { dni_front: dniFrontPreview } : {}),
            ...(dniBackPreview ? { dni_back: dniBackPreview } : {}),
            ...(selfiePreview ? { selfie: selfiePreview } : {}),
            biometric_consent_accepted: true,
            biometric_notice_version: '2026.3'
          })
          .catch(() => {});
      }
      setStep('R3');
    } catch (e: any) {
      if (e?.code === 'SESSION_NOT_FOUND') {
        const created: any = await api.createSession('MERCHANT').catch(() => null);
        if (created?.session_id) setActiveSessionId(created.session_id);
        setError('Tu sesión de registro expiró. Toca «Continuar» de nuevo.');
      } else {
        setError(e?.message || 'No pudimos guardar tus datos.');
      }
    } finally {
      setBusy(false);
    }
  };

  const submitBusiness = async () => {
    if (businessName.trim().length < 2) {
      setError('Escribe el nombre de tu negocio.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.saveMerchantActivity(activeSessionId, {
        business_name: businessName.trim(),
        category,
        seniority_range: seniority
      });
      setStep('R4');
    } catch (e: any) {
      if (e?.code === 'SESSION_NOT_FOUND' || e?.code === 'IDENTITY_REQUIRED') {
        setStep('R2');
        setError('Confirma nuevamente tus datos personales para continuar.');
      } else {
        setError(e?.message || 'No pudimos guardar tu negocio.');
      }
    } finally {
      setBusy(false);
    }
  };

  const detectGps = () => {
    setGpsLoading(true);
    setError(null);
    if (typeof navigator !== 'undefined' && navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        async (pos) => {
          const lat = pos.coords.latitude;
          const lng = pos.coords.longitude;
          setCoords({ lat, lng });
          try {
            const geo = await api.reverseGeocode(lat, lng);
            if (geo?.full_address || geo?.address) setAddress(geo.full_address || geo.address);
            if (geo?.district) setDistrict(geo.district);
          } catch {
            setError('Ubicación GPS obtenida. Escribe tu dirección exacta o puesto.');
          } finally {
            setGpsLoading(false);
          }
        },
        () => {
          setGpsLoading(false);
          setError('No pudimos acceder a tu GPS. Escribe tu dirección y distrito manualmente.');
        },
        { timeout: 8000 }
      );
    } else {
      setGpsLoading(false);
      setError('GPS no disponible en este equipo. Escribe tu dirección manualmente.');
    }
  };

  const submitLocation = async () => {
    if (!address.trim()) {
      setError('Ingresa tu dirección o número de puesto.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await v2Api.saveMerchantLocation(activeSessionId, {
        address: address.trim(),
        zone: zone.trim(),
        district: district.trim(),
        lat: coords.lat,
        lng: coords.lng
      });
      setStep('R5');
    } catch (e: any) {
      if (e?.code === 'SESSION_NOT_FOUND' || e?.code === 'IDENTITY_REQUIRED') {
        setStep('R2');
        setError('Tu sesión expiró. Confirma tus datos para continuar.');
      } else {
        setError(e?.message || 'No pudimos guardar tu ubicación.');
      }
    } finally {
      setBusy(false);
    }
  };

  // R5: al regresar de Ajustes de Android, verificar automáticamente si el permiso quedó otorgado.
  useEffect(() => {
    if (step !== 'R5') return;
    void refreshListener().then(setValStatus);
    if (!Capacitor.isNativePlatform()) return;
    const sub = NativeApp.addListener('appStateChange', ({ isActive }) => {
      if (isActive) {
        void refreshListener().then(setValStatus);
      }
    });
    return () => {
      sub.then((h) => h.remove());
    };
  }, [step]);

  const requestAndroidValidatorPermission = async () => {
    setError(null);
    const res = await enableListener().catch(() => 'NEEDS_PERMISSION' as const);
    const updated = await refreshListener();
    setValStatus(updated);
    if (res === 'ACTIVE' || updated === 'ACTIVE') {
      await finishBeforePin();
    } else if (Capacitor.isNativePlatform()) {
      setOpenedAndroidSettings(true);
    } else {
      await finishBeforePin();
    }
  };

  const finishBeforePin = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.completeOnboarding(activeSessionId, { business_name: businessName.trim(), phone: phone.replace(/\D/g, '') });
      setStep('PIN');
    } catch (e: any) {
      if (e?.code === 'PHONE_ALREADY_REGISTERED') {
        setError('PHONE_ALREADY_REGISTERED');
      } else if (e?.code === 'SESSION_NOT_FOUND' || e?.code === 'IDENTITY_REQUIRED') {
        setStep('R2');
        setError('Tu sesión expiró. Confirma tus datos para completar el registro.');
      } else {
        setError(e?.message || 'No pudimos completar tu registro.');
      }
    } finally {
      setBusy(false);
    }
  };

  if (step === 'PIN') {
    return (
      <SecurityPinScreen
        sessionId={activeSessionId}
        role="MERCHANT"
        initialStep="create"
        onComplete={() => setStep('R6')}
        onBack={() => setStep('R5')}
      />
    );
  }

  const goBackStep = () => {
    setError(null);
    if (step === 'R1') onBack?.();
    else if (step === 'A4' || step === 'R2') setStep('R1');
    else if (step === 'R3') {
      if (r3Sub > 0) setR3Sub((r3Sub - 1) as 0 | 1 | 2);
      else setStep('R2');
    } else if (step === 'R4') {
      setR3Sub(2);
      setStep('R3');
    } else if (step === 'R5') setStep('R4');
  };

  const pct = Math.min(100, Math.round((STEP_INDEX[step] / 7) * 100));

  return (
    <div className="flex-1 flex flex-col justify-between p-4 pb-[max(18px,env(safe-area-inset-bottom))] overflow-y-auto">
      <div className="space-y-4">
        {/* Barra de progreso Apple Liquid Glass */}
        <div className="lg-surface rounded-2xl p-3 space-y-2">
          <div className="flex justify-between items-center gap-2 text-[11px] font-bold text-[#4a5f7e]">
            <div className="flex items-center gap-2 min-w-0">
              {step !== 'R6' && (step !== 'R1' || onBack) && (
                <button
                  type="button"
                  onClick={goBackStep}
                  aria-label="Paso anterior"
                  className="min-h-[36px] inline-flex items-center gap-1 px-3 py-1.5 rounded-full bg-[#eff3ff] text-[#1a3bb0] font-extrabold cursor-pointer shrink-0"
                >
                  <ArrowLeft size={14} /> Atrás
                </button>
              )}
              <span className="truncate font-extrabold text-[#0b2545]">{STEP_LABEL[step]}</span>
            </div>
            <span className="text-[#1a3bb0] font-black tabular-nums shrink-0">{pct}%</span>
          </div>
          <div className="h-1.5 w-full bg-[#0b2545]/10 rounded-full overflow-hidden">
            <div className="h-full bg-gradient-to-r from-[#00248b] to-[#2a59ee] rounded-full transition-all duration-300" style={{ width: `${pct}%` }} />
          </div>
        </div>

        {/* R1 · Tu celular */}
        {step === 'R1' && (
          <div className="space-y-4">
            <div className="w-12 h-12 rounded-2xl bg-[#eff3ff] text-[#1a3bb0] flex items-center justify-center">
              <Phone size={24} />
            </div>
            <div>
              <h1 className="text-2xl font-black text-[#0b2545]">Tu celular</h1>
              <p className="text-xs text-[#4a5f7e] mt-1">
                Te enviaremos un código por WhatsApp o SMS para validar tu número.
              </p>
            </div>
            <label
              htmlFor="merchant-reg-phone"
              className={`flex items-stretch min-h-[52px] rounded-2xl border bg-white overflow-hidden focus-within:border-[#1a3bb0] focus-within:ring-2 focus-within:ring-[#1a3bb0]/20 cursor-text ${
                error ? 'border-2 border-[#0B2545]' : 'border-[#c5cfe8]'
              }`}
            >
              <span className="flex items-center px-3 text-sm font-black text-[#0b2545] bg-[#eff3ff] border-r border-[#c5cfe8] shrink-0 whitespace-nowrap">
                +51
              </span>
              <input
                id="merchant-reg-phone"
                aria-label="Número de celular de 9 dígitos"
                aria-invalid={Boolean(error)}
                type="tel"
                inputMode="numeric"
                maxLength={9}
                value={phone}
                onChange={(e) => { setPhone(e.target.value.replace(/\D/g, '').slice(0, 9)); setError(null); }}
                placeholder="987 654 321"
                className="flex-1 min-w-0 px-3.5 py-3 text-base font-mono font-bold text-[#0b2545] outline-none bg-transparent"
              />
            </label>

            <div className="p-3 rounded-2xl bg-[#FFFEFF] border border-[#AFC5F6]/70 space-y-2.5">
              <label htmlFor="merchant-legal-consent" className="flex items-start gap-3 min-h-[40px] py-1 cursor-pointer">
                <input
                  id="merchant-legal-consent"
                  aria-label="Acepto los Términos, Política de Privacidad y Transferencia Internacional de Datos"
                  type="checkbox"
                  checked={legalAccepted}
                  onChange={(e) => {
                    setLegalAccepted(e.target.checked);
                    if (e.target.checked) setError(null);
                  }}
                  className="mt-0.5 w-5 h-5 rounded accent-[#1A3BB0] shrink-0"
                />
                <span className="text-xs text-[#0B2545] leading-snug">
                  He leído y acepto los Términos, la Política de Privacidad y autorizo la Transferencia Internacional de Datos (Ley N.° 29733 · Bancos RNPDP). *
                </span>
              </label>

              <div className="flex flex-wrap gap-1.5 pl-7">
                <button
                  type="button"
                  onClick={() => setLegalModalTab('terms')}
                  className="min-h-[32px] px-2.5 rounded-full bg-[#E6EDFD] text-[11px] font-semibold text-[#1A3BB0] cursor-pointer"
                >
                  Términos
                </button>
                <button
                  type="button"
                  onClick={() => setLegalModalTab('privacy')}
                  className="min-h-[32px] px-2.5 rounded-full bg-[#E6EDFD] text-[11px] font-semibold text-[#1A3BB0] cursor-pointer"
                >
                  Privacidad
                </button>
                <button
                  type="button"
                  onClick={() => setLegalModalTab('cross_border')}
                  className="min-h-[32px] px-2.5 rounded-full bg-[#E6EDFD] text-[11px] font-semibold text-[#1A3BB0] cursor-pointer"
                >
                  Transferencia internacional
                </button>
                <button
                  type="button"
                  onClick={() => setLegalModalTab('rnpdp')}
                  className="min-h-[32px] px-2.5 rounded-full bg-[#E6EDFD] text-[11px] font-semibold text-[#1A3BB0] cursor-pointer"
                >
                  Bancos RNPDP
                </button>
              </div>

              <label htmlFor="merchant-mkt-consent" className="flex items-start gap-3 min-h-[40px] pt-2 border-t border-[#E6EDFD] cursor-pointer">
                <input
                  id="merchant-mkt-consent"
                  aria-label="Deseo recibir novedades, talleres y promociones comerciales de Kuota (opcional)"
                  type="checkbox"
                  checked={marketingOptIn}
                  onChange={(e) => setMarketingOptIn(e.target.checked)}
                  className="mt-0.5 w-5 h-5 rounded accent-[#1A3BB0] shrink-0"
                />
                <span className="text-xs text-[#4A5F7E] leading-snug">
                  Deseo recibir novedades, talleres y promociones comerciales de Kuota (opcional).
                </span>
              </label>
            </div>
          </div>
        )}

        {/* A4 · Verificar celular (OTP) */}
        {step === 'A4' && (
          <div className="space-y-4">
            <div className="w-12 h-12 rounded-2xl bg-[#eff3ff] text-[#1a3bb0] flex items-center justify-center">
              <ShieldCheck size={24} />
            </div>
            <div>
              <h1 className="text-2xl font-black text-[#0b2545]">Verificar celular</h1>
              <p className="text-xs text-[#4a5f7e] mt-1">
                Ingresa el código de 6 dígitos enviado al +51 {phone}.
              </p>
            </div>
            {devOtpHint && (
              <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 flex items-center justify-between">
                <span>Código de verificación: <strong className="font-mono">{devOtpHint}</strong></span>
                <button type="button" onClick={() => setOtpCode(devOtpHint)} className="text-[#1a3bb0] font-bold underline cursor-pointer">Usar</button>
              </div>
            )}
            <input
              type="text"
              inputMode="numeric"
              maxLength={6}
              value={otpCode}
              onChange={(e) => { setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6)); setError(null); }}
              placeholder="000000"
              className="w-full text-center tracking-[0.45em] font-mono text-2xl font-black py-3.5 rounded-2xl bg-white border border-[#c5cfe8] text-[#0b2545] focus:border-[#1a3bb0] outline-none"
              autoFocus
            />
          </div>
        )}

        {/* R2 · Tus datos (Escáner inteligente DNI + RENIEC + Selfie biométrica) */}
        {step === 'R2' && (
          <div className="space-y-3.5">
            <div className="flex items-center gap-2.5">
              <div className="w-10 h-10 rounded-xl bg-[#eff3ff] text-[#1a3bb0] flex items-center justify-center shrink-0"><IdCard size={20} /></div>
              <div className="min-w-0">
                <h1 className="text-xl font-black text-[#0b2545]">Tu identidad</h1>
                <p className="text-[11px] text-[#4a5f7e]">Escanea tu DNI para autocompletar o ingrésalo manualmente.</p>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2 p-1 bg-[#eff3ff] rounded-2xl">
              {(['DNI', 'CE'] as const).map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => { setDocType(t); setDni(''); setReniecVerified(false); setError(null); }}
                  className={`py-2 rounded-xl text-xs font-black cursor-pointer transition ${docType === t ? 'bg-white text-[#00248b] shadow-xs' : 'text-[#4a5f7e]'}`}
                >
                  {t === 'DNI' ? 'DNI (8 dígitos)' : 'Carnet extranjería'}
                </button>
              ))}
            </div>

            {/* Tarjeta Escáner Inteligente de DNI (Frente + Reverso) */}
            <div className="p-3 rounded-2xl lg-surface border border-[#c5cfe8] space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-xs font-black text-[#0b2545] flex items-center gap-1.5">
                    <ScanLine size={14} className="text-[#1a3bb0] shrink-0" />
                    <span>Escáner inteligente de {docType}</span>
                  </p>
                  <p className="text-[10.5px] text-[#4a5f7e] leading-snug">
                    Marco guiado con detector de nitidez · autocompleta tus datos con RENIEC.
                  </p>
                </div>
                {dniFrontPreview && (
                  <img
                    src={dniFrontPreview}
                    alt="DNI escaneado"
                    className="w-14 h-9 rounded-lg object-cover border-2 border-emerald-500 shrink-0"
                  />
                )}
              </div>

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setScannerMode('dni_front')}
                  className="py-2.5 px-3 rounded-xl lg-btn-primary text-white text-xs font-black flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <Camera size={14} />
                  <span>{dniFrontPreview ? 'Reescanear frente' : `Escanear ${docType}`}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setScannerMode('dni_back')}
                  className={`py-2.5 px-3 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer border ${
                    dniBackPreview
                      ? 'bg-emerald-50 border-emerald-300 text-emerald-800'
                      : 'bg-white border-[#c5cfe8] text-[#0b2545]'
                  }`}
                >
                  {dniBackPreview ? <CheckCircle2 size={14} className="text-emerald-600" /> : <ScanLine size={14} />}
                  <span>{dniBackPreview ? 'Reverso listo' : 'Reverso (opc.)'}</span>
                </button>
              </div>

              {scanningDni && (
                <div className="flex items-center gap-2 text-[11px] font-bold text-[#1a3bb0] pt-0.5">
                  <Loader2 size={14} className="animate-spin shrink-0" />
                  <span>Analizando tu documento y verificando con RENIEC…</span>
                </div>
              )}

              {scanNote && !scanningDni && (
                <p className="text-[11px] font-bold text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-xl px-2.5 py-1.5 flex items-center gap-1.5">
                  <BadgeCheck size={14} className="text-emerald-600 shrink-0" />
                  <span>{scanNote}</span>
                </p>
              )}
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <label className="text-xs font-bold text-[#0b2545]">Número de {docType}</label>
                {reniecVerified && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[10px] font-black">
                    <BadgeCheck size={11} /> Validado RENIEC
                  </span>
                )}
              </div>
              <input
                type="text"
                inputMode={docType === 'DNI' ? 'numeric' : 'text'}
                value={dni}
                onChange={(e) => handleDniChange(e.target.value)}
                placeholder={docType === 'DNI' ? '47891234' : '001234567'}
                className="w-full px-3.5 py-3 rounded-2xl bg-white border border-[#c5cfe8] font-mono font-bold text-base text-[#0b2545] outline-none focus:border-[#1a3bb0]"
              />
            </div>

            <div className="space-y-1">
              <label className="text-xs font-bold text-[#0b2545]">Nombres y apellidos completos</label>
              <input
                type="text"
                value={fullName}
                onChange={(e) => setFullName(e.target.value.toUpperCase())}
                placeholder="Como figura en tu documento"
                className="w-full px-3.5 py-3 rounded-2xl bg-white border border-[#c5cfe8] font-bold text-sm text-[#0b2545] outline-none focus:border-[#1a3bb0]"
              />
            </div>

            <div className="p-3 rounded-2xl border bg-white border-[#c5cfe8] space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-xs font-bold text-[#0b2545]">Selfie de verificación</p>
                  <p className="text-[11px] text-[#4a5f7e]">Sin lentes oscuros ni gorra, luz frontal · Ley 29733: solo verificación, no guardamos tu foto.</p>
                </div>
                {selfiePreview ? (
                  <img src={selfiePreview} alt="Selfie tomada" className="w-11 h-11 rounded-full object-cover border-2 border-emerald-500 shrink-0" />
                ) : (
                  <CheckCircle2 size={20} className={selfieConfirmed ? 'text-emerald-600 shrink-0' : 'text-slate-300 shrink-0'} />
                )}
              </div>
              <label className="flex items-start gap-2.5 p-2.5 rounded-xl bg-[#f7f9ff] border border-[#d3dcf2] cursor-pointer">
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
                  <b>Consentimiento biométrico expreso (Ley N.° 29733 art. 13.6):</b> autorizo el uso de mi DNI y
                  selfie únicamente para validar mi identidad (vía <b>Didit</b>). Kuota <b>no guarda fotos ni plantillas
                  biométricas</b>.
                </span>
              </label>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => {
                    if (!biometricConsent) {
                      setError('Marca primero tu consentimiento biométrico (Ley N.° 29733 art. 13.6) para abrir el escáner de selfie.');
                      return;
                    }
                    setScannerMode('selfie');
                  }}
                  className="flex-1 py-2.5 px-3 rounded-xl bg-[#eff3ff] text-[#1a3bb0] text-xs font-black flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <Camera size={14} />
                  <span>{selfiePreview ? 'Tomar otra selfie' : 'Abrir escáner de selfie'}</span>
                </button>
                {!selfiePreview && (
                  <button
                    type="button"
                    onClick={() => setSelfieConfirmed((v) => !v)}
                    className={`px-3 py-2 rounded-xl text-[11px] font-bold cursor-pointer ${
                      selfieConfirmed ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-100 text-[#4a5f7e]'
                    }`}
                  >
                    {selfieConfirmed ? 'Confirmada' : 'Después'}
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {/* R3 · Tu negocio (formulario secuencial en 3 pasos: nombre → rubro → antigüedad) */}
        {step === 'R3' && (
          <div className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <div className="w-10 h-10 rounded-xl bg-[#eff3ff] text-[#1a3bb0] flex items-center justify-center"><Store size={20} /></div>
                <div>
                  <h1 className="text-xl font-black text-[#0b2545]">Tu negocio</h1>
                  <p className="text-[11px] text-[#4a5f7e]">Luego podrás subir tu catálogo desde Kuota Studio PC o tu agente.</p>
                </div>
              </div>
              <span className="px-2.5 py-1 rounded-full bg-[#eff3ff] text-[#1a3bb0] text-[10px] font-black shrink-0">
                {r3Sub + 1} / 3
              </span>
            </div>

            {r3Sub === 0 && (
              <div className="space-y-2 pt-1">
                <label className="text-sm font-black text-[#0b2545]">¿Cómo se llama tu negocio?</label>
                <p className="text-xs text-[#4a5f7e]">Así aparecerá en tus ventas, boletas y mensajes del agente.</p>
                <input
                  type="text"
                  value={businessName}
                  onChange={(e) => { setBusinessName(e.target.value); setError(null); }}
                  placeholder="Ej. Modas María · Bodega San Martín"
                  autoFocus
                  className="w-full px-3.5 py-3.5 rounded-2xl bg-white border border-[#c5cfe8] font-bold text-base text-[#0b2545] outline-none focus:border-[#1a3bb0]"
                />
              </div>
            )}

            {r3Sub === 1 && (
              <div className="space-y-2 pt-1">
                <label className="text-sm font-black text-[#0b2545]">¿Cuál es tu rubro?</label>
                <p className="text-xs text-[#4a5f7e]">Personalizamos los reportes y sugerencias para tu giro.</p>
                <div className="grid grid-cols-2 gap-2 pt-1">
                  {CATEGORIES.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => setCategory(c.id)}
                      className={`p-3 rounded-2xl border text-left text-xs font-bold cursor-pointer transition ${
                        category === c.id ? 'bg-[#eff3ff] border-[#1a3bb0] text-[#00248b] shadow-xs' : 'bg-white border-[#e1e8f8] text-[#4a5f7e]'
                      }`}
                    >
                      {c.label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {r3Sub === 2 && (
              <div className="space-y-2 pt-1">
                <label className="text-sm font-black text-[#0b2545]">¿Cuánto tiempo llevas operando?</label>
                <p className="text-xs text-[#4a5f7e]">Solo una referencia rápida para tu perfil comercial.</p>
                <div className="grid grid-cols-2 gap-2 pt-1">
                  {SENIORITY.map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => setSeniority(s.id)}
                      className={`p-3 rounded-2xl border text-left text-xs font-bold cursor-pointer transition ${
                        seniority === s.id ? 'bg-[#eff3ff] border-[#1a3bb0] text-[#00248b] shadow-xs' : 'bg-white border-[#e1e8f8] text-[#4a5f7e]'
                      }`}
                    >
                      {s.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* R4 · Tu ubicación */}
        {step === 'R4' && (
          <div className="space-y-3.5">
            <div className="flex items-center gap-2.5">
              <div className="w-10 h-10 rounded-xl bg-[#eff3ff] text-[#1a3bb0] flex items-center justify-center"><MapPin size={20} /></div>
              <div>
                <h1 className="text-xl font-black text-[#0b2545]">Tu ubicación</h1>
                <p className="text-[11px] text-[#4a5f7e]">Detecta tu zona con GPS o escribe tu puesto y distrito.</p>
              </div>
            </div>

            <button
              type="button"
              onClick={detectGps}
              disabled={gpsLoading}
              className="w-full py-2.5 rounded-2xl bg-[#eff3ff] border border-[#b6ccfd] text-[#1a3bb0] font-black text-xs flex items-center justify-center gap-2 cursor-pointer"
            >
              <MapPin size={15} />
              <span>{gpsLoading ? 'Ubicando con GPS…' : 'Usar mi ubicación actual (GPS)'}</span>
            </button>

            {/* R4 · Vista previa del mapa GPS (OpenStreetMap) */}
            <div className="rounded-2xl overflow-hidden border border-[#d3dcf2] bg-slate-100 relative h-32">
              <iframe
                title="Mapa de ubicación del comercio"
                src={`https://www.openstreetmap.org/export/embed.html?bbox=${coords.lng - 0.008},${coords.lat - 0.006},${coords.lng + 0.008},${coords.lat + 0.006}&layer=mapnik&marker=${coords.lat},${coords.lng}`}
                className="w-full h-full border-0 pointer-events-none"
                loading="lazy"
              />
              <span className="absolute bottom-1.5 left-2 px-2 py-0.5 rounded-full bg-white/90 text-[9px] font-bold text-[#0b2545] shadow-xs">
                GPS: {coords.lat.toFixed(4)}, {coords.lng.toFixed(4)}
              </span>
            </div>

            <div className="space-y-2.5">
              <div>
                <label className="text-xs font-bold text-[#0b2545]">Zona o galería comercial</label>
                <input
                  type="text"
                  value={zone}
                  onChange={(e) => setZone(e.target.value)}
                  placeholder="Ej. Gamarra, Mesa Redonda, Local propio"
                  className="w-full mt-1 px-3.5 py-2.5 rounded-xl bg-white border border-[#c5cfe8] text-sm font-semibold text-[#0b2545] outline-none focus:border-[#1a3bb0]"
                />
              </div>
              <div>
                <label className="text-xs font-bold text-[#0b2545]">Dirección o número de puesto</label>
                <input
                  type="text"
                  value={address}
                  onChange={(e) => { setAddress(e.target.value); setError(null); }}
                  placeholder="Ej. Jr. Gamarra 640, Galería Guizado Puesto 12"
                  className="w-full mt-1 px-3.5 py-2.5 rounded-xl bg-white border border-[#c5cfe8] text-sm font-semibold text-[#0b2545] outline-none focus:border-[#1a3bb0]"
                />
              </div>
              <div>
                <label className="text-xs font-bold text-[#0b2545]">Distrito</label>
                <input
                  type="text"
                  value={district}
                  onChange={(e) => setDistrict(e.target.value)}
                  placeholder="Ej. La Victoria"
                  className="w-full mt-1 px-3.5 py-2.5 rounded-xl bg-white border border-[#c5cfe8] text-sm font-semibold text-[#0b2545] outline-none focus:border-[#1a3bb0]"
                />
              </div>
            </div>
          </div>
        )}

        {/* R5 · Activa el validador Yape y Plin */}
        {step === 'R5' && (
          <div className="space-y-4">
            <div className="w-12 h-12 rounded-2xl bg-[#eff3ff] text-[#1a3bb0] flex items-center justify-center">
              <BellRing size={24} />
            </div>
            <div>
              <h1 className="text-2xl font-black text-[#0b2545]">Activa el validador</h1>
              <p className="text-xs text-[#4a5f7e] mt-1 leading-relaxed">
                Cada vez que te yapeen o plineen, Kuota registra la venta automáticamente y la confirma con sonido para que nunca caigas en capturas falsas.
              </p>
            </div>
            <div className="p-3.5 rounded-2xl bg-white border border-[#e1e8f8] space-y-2 text-xs text-[#0b2545]">
              <p className="font-black text-[#1a3bb0]">Privacidad garantizada (Google Play / Ley 29733)</p>
              <p className="text-[#4a5f7e] leading-relaxed">
                Solo leemos notificaciones de la lista blanca de apps financieras (Yape, Plin/Interbank, BCP, BBVA, Scotiabank, Lukita). <strong>Nunca leemos tus chats ni mensajes privados.</strong>
              </p>
              <button
                type="button"
                onClick={() => void openBatteryGuideSettings()}
                className="text-[11px] font-bold text-[#1a3bb0] underline cursor-pointer"
              >
                Excluir Kuota del ahorro de batería (recomendado)
              </button>
            </div>
            {Capacitor.isNativePlatform() && (
              <div className={`p-3 rounded-2xl border text-xs font-bold flex items-center gap-2 ${
                valStatus === 'ACTIVE'
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                  : openedAndroidSettings
                    ? 'bg-amber-50 border-amber-200 text-amber-900'
                    : 'bg-[#eff3ff] border-[#c5cfe8] text-[#0b2545]'
              }`}>
                <CheckCircle2 size={16} className="shrink-0" />
                <span>
                  {valStatus === 'ACTIVE'
                    ? '¡Permiso de notificaciones activo! Ya puedes crear tu PIN.'
                    : openedAndroidSettings
                      ? 'En Ajustes de Android, activa «Kuota» en Acceso a notificaciones y regresa aquí.'
                      : 'Al tocar «Permitir» te llevaremos a Ajustes de Android para activar Kuota.'}
                </span>
              </div>
            )}
          </div>
        )}

        {/* R6 · Tu comercio está listo (sin línea de crédito) */}
        {step === 'R6' && (
          <div className="space-y-4 pt-2 text-center">
            <div className="w-16 h-16 mx-auto rounded-full bg-emerald-500 text-white flex items-center justify-center shadow-lg shadow-emerald-500/25">
              <CheckCircle2 size={36} />
            </div>
            <div>
              <span className="inline-block px-3 py-1 rounded-full bg-amber-100 text-amber-900 text-[11px] font-black mb-2">
                Informal · DNI
              </span>
              <h1 className="text-2xl font-black text-[#0b2545]">¡Tu comercio está listo!</h1>
              <p className="text-xs text-[#4a5f7e] mt-1">
                <strong>{businessName || 'Tu negocio'}</strong> ya puede validar ventas reales desde hoy.
              </p>
            </div>
            <div className="text-left space-y-2 bg-white p-4 rounded-2xl border border-[#e1e8f8] text-xs">
              <p className="font-black text-[#0b2545]">Ya puedes usar hoy:</p>
              <div className="flex items-center gap-2 text-[#0b2545]"><CheckCircle2 size={15} className="text-emerald-600 shrink-0" /> Validador Yape y Plin con sonido</div>
              <div className="flex items-center gap-2 text-[#0b2545]"><CheckCircle2 size={15} className="text-emerald-600 shrink-0" /> Ventas y conciliación en un solo lugar</div>
              <div className="flex items-center gap-2 text-[#0b2545]"><CheckCircle2 size={15} className="text-emerald-600 shrink-0" /> Agente de venta WhatsApp con tu QR</div>
            </div>
            <div className="text-left p-3.5 rounded-2xl bg-[#eff3ff] border border-[#c5cfe8] text-xs flex items-start gap-2.5">
              <Sparkles size={16} className="text-[#1a3bb0] shrink-0 mt-0.5" />
              <p className="text-[#0b2545] leading-snug">
                <strong>¿Tienes RUC?</strong> Formalízate en 2 minutos para cobrar con tarjeta al 1% y emitir boletas electrónicas automáticas.
              </p>
            </div>
          </div>
        )}

        {error && error !== 'PHONE_ALREADY_REGISTERED' && (
          <div role="alert" className="p-3 rounded-2xl bg-red-50 border-2 border-red-700/60 text-xs font-bold text-red-800 flex items-center gap-2">
            <AlertCircle size={16} className="shrink-0" />
            <span>{error}</span>
          </div>
        )}
        {error === 'PHONE_ALREADY_REGISTERED' && (
          <div role="alert" className="p-3.5 rounded-2xl bg-amber-50 border border-amber-200 text-xs text-amber-900 space-y-2">
            <p className="font-bold">Este celular ya tiene una cuenta Kuota.</p>
            <button type="button" onClick={onGoToLogin} className="px-4 py-2 rounded-xl bg-[#1a3bb0] text-white font-bold cursor-pointer">
              Iniciar sesión con mi PIN
            </button>
          </div>
        )}
      </div>

      {/* CTAs inferiores */}
      <div className="pt-4 space-y-2">
        {step === 'R1' && (
          <>
            <button type="button" disabled={busy} onClick={() => void sendOtp()} className="w-full min-h-[48px] py-3.5 rounded-full lg-btn-primary text-white font-black text-sm flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60">
              <span>{busy ? 'Enviando código…' : 'Enviar código de verificación'}</span>
              <ArrowRight size={16} />
            </button>
            <button
              type="button"
              onClick={onGoToLogin}
              className="w-full min-h-[40px] py-2 text-xs font-bold text-[#1a3bb0] cursor-pointer"
            >
              Ya tengo cuenta · Iniciar sesión
            </button>
          </>
        )}
        {step === 'A4' && (
          <button type="button" disabled={busy} onClick={() => void verifyOtp()} className="w-full py-3.5 rounded-full lg-btn-primary text-white font-black text-sm flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60">
            <span>{busy ? 'Verificando…' : 'Confirmar código'}</span>
            <ArrowRight size={16} />
          </button>
        )}
        {step === 'R2' && (
          <button type="button" disabled={busy} onClick={() => void submitIdentity()} className="w-full py-3.5 rounded-full lg-btn-primary text-white font-black text-sm flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60">
            <span>{busy ? 'Guardando…' : 'Continuar'}</span>
            <ArrowRight size={16} />
          </button>
        )}
        {step === 'R3' && (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              if (r3Sub === 0) {
                if (businessName.trim().length < 2) {
                  setError('Escribe el nombre de tu negocio.');
                  return;
                }
                setError(null);
                setR3Sub(1);
                return;
              }
              if (r3Sub === 1) {
                setError(null);
                setR3Sub(2);
                return;
              }
              void submitBusiness();
            }}
            className="w-full py-3.5 rounded-full lg-btn-primary text-white font-black text-sm flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
          >
            <span>{busy ? 'Guardando…' : r3Sub < 2 ? 'Siguiente' : 'Continuar'}</span>
            <ArrowRight size={16} />
          </button>
        )}
        {step === 'R4' && (
          <button type="button" disabled={busy} onClick={() => void submitLocation()} className="w-full py-3.5 rounded-full lg-btn-primary text-white font-black text-sm flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60">
            <span>{busy ? 'Guardando…' : 'Confirmar ubicación'}</span>
            <ArrowRight size={16} />
          </button>
        )}
        {step === 'R5' && (
          <>
            {Capacitor.isNativePlatform() && valStatus !== 'ACTIVE' ? (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void requestAndroidValidatorPermission()}
                  className="w-full py-3.5 rounded-full lg-btn-primary text-white font-black text-sm flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
                >
                  <span>{openedAndroidSettings ? 'Abrir ajustes de Android otra vez' : 'Permitir en ajustes de Android'}</span>
                  <ArrowRight size={16} />
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void finishBeforePin()}
                  className="w-full py-2.5 rounded-full lg-pill text-[#4a5f7e] font-bold text-xs cursor-pointer disabled:opacity-60"
                >
                  {busy ? 'Guardando…' : 'Continuar y activar después'}
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={() => void finishBeforePin()}
                className="w-full py-3.5 rounded-full lg-btn-primary text-white font-black text-sm flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
              >
                <span>{busy ? 'Activando…' : 'Continuar y crear mi PIN'}</span>
                <ArrowRight size={16} />
              </button>
            )}
          </>
        )}
        {step === 'R6' && (
          <>
            <button type="button" onClick={onFinishToHome} className="w-full py-3.5 rounded-full lg-btn-primary text-white font-black text-sm cursor-pointer">
              Ir a mi inicio y ver guía rápida
            </button>
            <button type="button" onClick={onFinishToFormalize} className="w-full py-3 rounded-full lg-pill text-[#1a3bb0] font-black text-xs cursor-pointer">
              Formalizar mi negocio (tengo RUC)
            </button>
          </>
        )}
      </div>
      <KycDocumentScanner
        open={scannerMode !== null}
        mode={scannerMode ?? 'dni_front'}
        onCapture={(cap) => void handleKycScannerCapture(cap)}
        onClose={() => setScannerMode(null)}
      />
      <LegalDocumentModal
        open={legalModalTab !== null}
        initialTab={legalModalTab ?? 'privacy'}
        onClose={() => setLegalModalTab(null)}
      />
    </div>
  );
};
