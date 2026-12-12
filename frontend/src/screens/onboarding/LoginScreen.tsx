import { applyLoginProfiles, type ProfileKind } from '../../api/profiles';
import { setBuyerSession, v2Api } from '../../api/v2';
import { v3Api } from '../../api/v3';
import React, { useEffect, useState } from 'react';
import { m, AnimatePresence } from 'framer-motion';
import { apiRequest, setMerchantId, setMerchantToken, setRefreshToken, setProviderId, setProviderToken } from '../../api/client';
import { deviceId } from '../../api/payments';
import { biometricSigningAvailable, getBiometricLinkedMerchantId, loginWithBiometric } from '../../services/biometricPin';
import { Capacitor } from '@capacitor/core';
import {
  ArrowLeft,
  ArrowRight,
  Delete,
  Fingerprint,
  Lock,
  Phone,
  AlertCircle,
  CheckCircle2,
  IdCard,
  KeyRound,
  ShoppingBag,
  Store
} from 'lucide-react';

export type V2AccountKind = 'COMMERCE' | 'BUYER';

interface LoginScreenProps {
  onSuccess: (role?: 'PROVIDER' | 'BUYER', profiles?: ProfileKind[], accounts?: V2AccountKind[], preferredMode?: V2AccountKind) => void;
  onBack: () => void;
}

type LoginStep = 'phone' | 'pin' | 'recovery_dni' | 'recovery_otp' | 'recovery_didit' | 'recovery_pin';

const DIGITS = [
  ['1', '2', '3'],
  ['4', '5', '6'],
  ['7', '8', '9'],
  ['', '0', 'del'],
];

export const LoginScreen: React.FC<LoginScreenProps> = ({ onSuccess, onBack }) => {
  const [step, setStep] = useState<LoginStep>('phone');
  const [loginIntent, setLoginIntent] = useState<V2AccountKind>('COMMERCE');
  const [phone, setPhone] = useState('');
  const [pin, setPin] = useState<string[]>([]);
  const [recoveryDni, setRecoveryDni] = useState('');
  const [recoveryPin, setRecoveryPin] = useState<string[]>([]);
  const [recoveryToken, setRecoveryToken] = useState<string | null>(null);
  const [recoveryDiditUrl, setRecoveryDiditUrl] = useState<string | null>(null);
  const [otpRecoveryId, setOtpRecoveryId] = useState<string>('');
  const [otpRecoveryCode, setOtpRecoveryCode] = useState<string>('');
  const [otpRecoveryNewPin, setOtpRecoveryNewPin] = useState<string>('');
  const [otpDevHint, setOtpDevHint] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attemptsLeft, setAttemptsLeft] = useState<number>(5);
  const [pinLocked, setPinLocked] = useState<boolean>(false);
  const [shake, setShake] = useState(false);
  const [bioReady, setBioReady] = useState(false);

  useEffect(() => {
    let alive = true;
    void biometricSigningAvailable().then((ok) => {
      if (alive) setBioReady(ok && Boolean(getBiometricLinkedMerchantId()));
    });
    return () => { alive = false; };
  }, []);

  const handleBiometricLogin = async () => {
    if (loading) return;
    setLoading(true);
    setError(null);
    try {
      const cleanDigits = phone.replace(/\D/g, '');
      const res = await loginWithBiometric({
        phone: cleanDigits.length === 9 ? `+51${cleanDigits}` : undefined,
        title: 'Ingresar a Kuota con huella',
        subtitle: 'Tu teléfono firmará el acceso con su chip seguro'
      });
      onSuccess(undefined, applyLoginProfiles(res), res.accounts ?? ['COMMERCE'], loginIntent);
    } catch (err: any) {
      if (err?.code === 'INVALIDATED' || err?.code === 'NOT_REGISTERED' || err?.code === 'BIOMETRIC_KEY_NOT_FOUND') {
        setBioReady(false);
        setError('Las huellas de tu teléfono cambiaron o no están vinculadas. Ingresa con tu PIN y vuelve a activar la biometría en Mi cuenta.');
      } else if (err?.code !== 'CANCELED') {
        setError(err?.message || 'No pudimos autenticar tu huella. Ingresa con tu PIN.');
      }
    } finally {
      setLoading(false);
    }
  };

  const handlePhoneNext = () => {
    const digits = phone.replace(/\D/g, '');
    if (digits.length < 9) {
      setError('Ingresa tu número de celular (9 dígitos).');
      return;
    }
    setError(null);
    setStep('pin');
  };

  const triggerShake = () => {
    setShake(true);
    setTimeout(() => setShake(false), 500);
  };

  const handleBack = () => {
    setError(null);
    if (step === 'pin') { setStep('phone'); setPin([]); }
    else if (step === 'recovery_dni' || step === 'recovery_otp') { setStep('pin'); setRecoveryDni(''); setOtpRecoveryCode(''); setOtpRecoveryNewPin(''); }
    else if (step === 'recovery_didit') { setStep('recovery_dni'); setRecoveryToken(null); setRecoveryDiditUrl(null); }
    else if (step === 'recovery_pin') { setStep('recovery_didit'); setRecoveryPin([]); }
    else onBack();
  };

  const handleDigit = (d: string) => {
    if (d === 'del') {
      setPin((p) => p.slice(0, -1));
      setError(null);
      return;
    }
    if (pin.length >= 6) return;
    const next = [...pin, d];
    setPin(next);
    setError(null);
    if (next.length === 6) submitLogin(next.join(''));
  };

  const handleRecoveryDigit = (d: string) => {
    if (d === 'del') {
      setRecoveryPin((p) => p.slice(0, -1));
      setError(null);
      return;
    }
    if (recoveryPin.length >= 6) return;
    const next = [...recoveryPin, d];
    setRecoveryPin(next);
    setError(null);
    if (next.length === 6) submitRecovery(next.join(''));
  };

  const submitLogin = async (pinStr: string) => {
    setLoading(true);
    setError(null);
    setMerchantId(null);
    try {
      const res = await apiRequest<{
        access_token?: string;
        merchant_id?: string;
        identity_token?: string;
        expires_at?: string;
        role?: 'PROVIDER' | 'BUYER';
        provider_id?: string;
        provider_token?: string;
        buyer_id?: string;
        buyer_token?: string;
        profiles?: ProfileKind[];
        accounts?: V2AccountKind[];
        provider?: { provider_id: string; provider_token: string } | null;
        buyer?: { buyer_id: string; buyer_token: string } | null;
      }>(
        '/auth/sessions',
        {
          method: 'POST',
          body: JSON.stringify({
            pin: pinStr,
            phone: '+51' + phone.replace(/\D/g, ''),
            device_id: deviceId(),
            device_label: Capacitor.isNativePlatform() ? 'App Kuota (Android)' : 'Navegador (Web)',
          }),
        }
      );
      if (res.role === 'BUYER' && res.buyer_id && res.buyer_token) {
        setMerchantId(null);
        setProviderId(null);
        setBuyerSession(res.buyer_id, res.buyer_token);
        onSuccess('BUYER', undefined, ['BUYER'], 'BUYER');
        return;
      }
      if (res.role === 'PROVIDER' && res.provider_id && !res.merchant_id) {
        setMerchantId(null);
        setProviderId(res.provider_id);
        if (res.provider_token) setProviderToken(res.provider_token);
        setError('Esta cuenta fue migrada. Regístrate en «Soy comercio» para activar Kuota.');
        setPin([]);
        return;
      }
      if (res.merchant_id) setMerchantId(res.merchant_id);
      if (res.identity_token) setMerchantToken(res.identity_token);
      if ((res as any).refresh_token) setRefreshToken((res as any).refresh_token);
      let resolvedAccounts: V2AccountKind[] = res.accounts ?? ['COMMERCE'];
      if (res.buyer?.buyer_id && res.buyer?.buyer_token) {
        setBuyerSession(res.buyer.buyer_id, res.buyer.buyer_token);
      } else if (loginIntent === 'BUYER' && res.merchant_id) {
        // Usuario comercio eligió entrar a "Quiero comprar": activar perfil comprador al vuelo con mismo celular y PIN
        try {
          const activated = await v3Api.activateBuyerFromMerchant({
            device_id: deviceId(),
            device_label: Capacitor.isNativePlatform() ? 'App Kuota (Android)' : 'Navegador (Web)'
          });
          setBuyerSession(activated.buyer_id, activated.buyer_token);
          resolvedAccounts = ['COMMERCE', 'BUYER'];
        } catch {
          setBuyerSession(null, null);
        }
      } else {
        setBuyerSession(null, null);
      }
      onSuccess(undefined, applyLoginProfiles(res), resolvedAccounts, loginIntent);
    } catch (err: any) {
      const msg: string = err?.message ?? '';
      const srvLeft = err?.data?.error?.attempts_left;
      if (msg.includes('bloqueado') || msg.includes('locked') || err?.code === 'PIN_LOCKED') {
        setPinLocked(true);
        setAttemptsLeft(0);
        setError('Tu PIN se bloqueó por 5 minutos tras varios intentos fallidos. Inténtalo nuevamente luego.');
      } else if (err?.code === 'PIN_INVALID' || msg.includes('incorrecto') || msg.includes('incorrect')) {
        setPinLocked(false);
        setAttemptsLeft((prev) => (typeof srvLeft === 'number' ? Math.max(0, srvLeft) : Math.max(0, prev - 1)));
        setError(msg || 'PIN incorrecto. Inténtalo de nuevo.');
      } else {
        setError(msg || 'Error al iniciar sesión. Verifica tu conexión.');
      }
      setPin([]);
      triggerShake();
    } finally {
      setLoading(false);
    }
  };

  const startRecovery = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<{ recovery_token: string; didit_url: string }>(
        '/auth/pin/recover/start',
        {
          method: 'POST',
          body: JSON.stringify({
            phone: '+51' + phone.replace(/\D/g, ''),
            dni: recoveryDni,
            device_id: deviceId(),
          }),
        }
      );
      setRecoveryToken(res.recovery_token);
      setRecoveryDiditUrl(res.didit_url);
      window.open(res.didit_url, '_blank', 'noopener');
      setStep('recovery_didit');
    } catch (err: any) {
      if (err?.code === 'DNI_MISMATCH') {
        setError('Los datos no coinciden. Verifica tu número de celular y tu documento.');
      } else if (err?.code === 'RECOVERY_LOCKED') {
        setError('Demasiados intentos. Inténtalo de nuevo en 15 minutos.');
      } else if (err?.code === 'DIDIT_UNAVAILABLE') {
        setError('El servicio de verificación no está disponible. Intenta más tarde.');
      } else {
        setError(err?.message || 'Error al iniciar la verificación. Verifica tu conexión.');
      }
    } finally {
      setLoading(false);
    }
  };

  const submitRecovery = async (newPinStr: string) => {
    if (!recoveryToken) { setError('Sesión de verificación perdida. Vuelve a empezar.'); return; }
    setLoading(true);
    setError(null);
    setMerchantId(null);
    try {
      const res = await apiRequest<{ access_token: string; merchant_id: string; identity_token?: string; expires_at: string; role?: 'PROVIDER'; provider_id?: string; provider_token?: string; profiles?: ProfileKind[]; provider?: { provider_id: string; provider_token: string } | null }>(
        '/auth/pin/recover/complete',
        {
          method: 'POST',
          body: JSON.stringify({
            recovery_token: recoveryToken,
            new_pin: newPinStr,
            device_id: deviceId(),
            device_label: Capacitor.isNativePlatform() ? 'App Kuota (Android)' : 'Navegador (Web)',
          }),
        }
      );
      if (res.role === 'PROVIDER' && res.provider_id) {
        setMerchantId(null);
        setProviderId(res.provider_id);
        if (res.provider_token) setProviderToken(res.provider_token);
        onSuccess('PROVIDER');
        return;
      }
      if (res.merchant_id) setMerchantId(res.merchant_id);
      if (res.identity_token) setMerchantToken(res.identity_token);
      if ((res as any).refresh_token) setRefreshToken((res as any).refresh_token);
      onSuccess();
    } catch (err: any) {
      const msg: string = err?.message ?? '';
      if (err?.code === 'IDENTITY_NOT_VERIFIED' || err?.code === 'LIVENESS_FAILED') {
        setError('La verificación de identidad no fue aprobada. Vuelve a intentarlo.');
        setStep('recovery_didit');
      } else if (err?.code === 'RECOVERY_TOKEN_INVALID') {
        setError('El enlace expiró. Vuelve a empezar.');
        setStep('recovery_dni');
        setRecoveryToken(null);
      } else {
        setError(msg || 'Error al recuperar el PIN. Verifica tu conexión.');
      }
      setRecoveryPin([]);
      triggerShake();
    } finally {
      setLoading(false);
    }
  };

  // APK-056 · Recuperación de PIN por OTP (alternativa sin depender solo de Didit)
  const startOtpRecovery = async () => {
    setLoading(true);
    setError(null);
    try {
      const r = await v2Api.startOtpPinRecovery(phone.replace(/\D/g, ''));
      setOtpRecoveryId(r.otp_id);
      setOtpDevHint(r.dev_code ?? null);
      setOtpRecoveryCode('');
      setOtpRecoveryNewPin('');
      setStep('recovery_otp');
    } catch (e: any) {
      setError(e?.message || 'No pudimos enviar el código OTP.');
    } finally {
      setLoading(false);
    }
  };

  const completeOtpRecovery = async () => {
    if (otpRecoveryCode.length !== 6) {
      setError('Ingresa el código OTP de 6 dígitos.');
      return;
    }
    if (otpRecoveryNewPin.length !== 6) {
      setError('Ingresa tu nuevo PIN de 6 dígitos.');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await v2Api.completeOtpPinRecovery({
        otp_id: otpRecoveryId,
        code: otpRecoveryCode,
        new_pin: otpRecoveryNewPin,
        device_id: deviceId(),
        device_label: Capacitor.isNativePlatform() ? 'App Kuota (Android)' : 'Navegador Web'
      });
      if (res.merchant_id) {
        setMerchantId(res.merchant_id);
      } else {
        setMerchantId(null);
      }
      if (res.identity_token) setMerchantToken(res.identity_token);
      if (res.refresh_token) setRefreshToken(res.refresh_token);
      if (res.buyer?.buyer_id && res.buyer?.buyer_token) {
        setBuyerSession(res.buyer.buyer_id, res.buyer.buyer_token);
      } else if (!res.buyer) {
        setBuyerSession(null, null);
      }
      const accounts: V2AccountKind[] = Array.isArray(res.accounts) ? res.accounts : res.role === 'BUYER' ? ['BUYER'] : ['COMMERCE'];
      onSuccess(res.role === 'BUYER' ? 'BUYER' : undefined, undefined, accounts, loginIntent);
    } catch (e: any) {
      setError(e?.message || 'No pudimos restablecer tu PIN.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex-1 flex flex-col bg-gradient-to-b from-[#f9f9ff] via-[#eff3ff] to-[#e6edfd] overflow-hidden">
      {/* Header */}
      <div className="flex items-center gap-3 px-4.5 pt-5 pb-2">
        <button
          type="button"
          onClick={handleBack}
          className="w-9 h-9 rounded-full bg-white/80 flex items-center justify-center shadow-xs border border-[#e1e8f8] cursor-pointer"
        >
          <ArrowLeft size={18} className="text-[#0b2545]" />
        </button>
        <img src="/brand/Kuotalogotiposvg.svg" alt="Kuota" className="h-7 object-contain drop-shadow-sm" />
      </div>

      <div className="flex-1 flex flex-col justify-between px-4.5 pb-5 pt-2">
        <AnimatePresence mode="wait">

          {/* Step: Phone */}
          {step === 'phone' && (
            <m.div
              key="phone-step"
              initial={{ opacity: 0, x: -20 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -20 }}
              className="flex flex-col flex-1 justify-between"
            >
              <div className="space-y-5 pt-3">
                <div>
                  <h1 className="text-2xl font-black text-[#0b2545] tracking-tight">
                    Iniciar sesión
                  </h1>
                  <p className="text-xs text-[#4a5f7e] mt-1 leading-relaxed">
                    Elige cómo quieres entrar e ingresa tu número de celular.
                  </p>
                </div>

                {/* Selector doble al iniciar sesión: Quiero comprar vs Soy comercio */}
                <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Tipo de cuenta">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={loginIntent === 'BUYER'}
                    onClick={() => setLoginIntent('BUYER')}
                    className={`p-3 rounded-2xl border-2 text-left transition cursor-pointer ${
                      loginIntent === 'BUYER'
                        ? 'bg-[#eff3ff] border-[#1a3bb0] shadow-xs'
                        : 'bg-white border-[#dbe3f6] hover:border-[#b6ccfd]'
                    }`}
                  >
                    <div className={`w-8 h-8 rounded-xl flex items-center justify-center mb-1.5 ${
                      loginIntent === 'BUYER' ? 'bg-[#1a3bb0] text-white' : 'bg-[#f1f5ff] text-[#1a3bb0]'
                    }`}>
                      <ShoppingBag size={16} />
                    </div>
                    <p className="text-xs font-black text-[#0b2545]">Quiero comprar</p>
                    <p className="text-[10px] text-[#4a5f7e] leading-snug mt-0.5">Agente IA · 360 Pay</p>
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={loginIntent === 'COMMERCE'}
                    onClick={() => setLoginIntent('COMMERCE')}
                    className={`p-3 rounded-2xl border-2 text-left transition cursor-pointer ${
                      loginIntent === 'COMMERCE'
                        ? 'bg-[#eff3ff] border-[#1a3bb0] shadow-xs'
                        : 'bg-white border-[#dbe3f6] hover:border-[#b6ccfd]'
                    }`}
                  >
                    <div className={`w-8 h-8 rounded-xl flex items-center justify-center mb-1.5 ${
                      loginIntent === 'COMMERCE' ? 'bg-[#00248b] text-white' : 'bg-[#f1f5ff] text-[#00248b]'
                    }`}>
                      <Store size={16} />
                    </div>
                    <p className="text-xs font-black text-[#0b2545]">Soy comercio</p>
                    <p className="text-[10px] text-[#4a5f7e] leading-snug mt-0.5">Ventas, POS y Tienda</p>
                  </button>
                </div>

                <div className="space-y-1.5">
                  <label className="text-xs font-bold text-[#0b2545]">Número de celular</label>
                  <div className="relative">
                    <div className="absolute left-3.5 top-1/2 -translate-y-1/2 flex items-center gap-1.5">
                      <Phone size={16} className="text-[#4a5f7e]" />
                      <span className="text-xs font-bold text-[#4a5f7e]">+51</span>
                      <span className="w-px h-4 bg-[#c5c5d6]" />
                    </div>
                    <input
                      type="tel"
                      inputMode="numeric"
                      maxLength={9}
                      value={phone}
                      onChange={(e) => {
                        setPhone(e.target.value.replace(/\D/g, '').slice(0, 9));
                        setError(null);
                      }}
                      onKeyDown={(e) => { if (e.key === 'Enter') handlePhoneNext(); }}
                      placeholder="9XXXXXXXX"
                      className="w-full pl-20 pr-4 py-3.5 rounded-2xl bg-white border border-[#c5c5d6] text-sm font-bold text-[#0b2545] focus:outline-none focus:border-[#1a3bb0] focus:ring-2 focus:ring-[#1a3bb0]/20 shadow-sm transition tracking-widest"
                      autoFocus
                    />
                  </div>
                </div>

                <AnimatePresence>
                  {error && (
                    <m.div
                      initial={{ opacity: 0, y: -4 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0 }}
                      className="flex items-center gap-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded-2xl px-3 py-2.5"
                    >
                      <AlertCircle size={15} className="shrink-0" />
                      <span>{error}</span>
                    </m.div>
                  )}
                </AnimatePresence>
              </div>

              <div className="space-y-2.5">
                {bioReady && (
                  <m.button
                    whileTap={{ scale: 0.97 }}
                    type="button"
                    disabled={loading}
                    onClick={() => void handleBiometricLogin()}
                    className="w-full py-3.5 bg-white border-2 border-[#1a3bb0] text-[#00248b] rounded-2xl font-black text-sm shadow-sm flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
                  >
                    <Fingerprint size={19} />
                    <span>{loading ? 'Verificando huella…' : 'Ingresar con huella / Face ID'}</span>
                  </m.button>
                )}
                <m.button
                  whileTap={{ scale: 0.97 }}
                  type="button"
                  onClick={handlePhoneNext}
                  className="w-full py-3.5 bg-gradient-to-r from-[#00248b] to-[#1a3bb0] text-white rounded-2xl font-black text-sm shadow-lg shadow-blue-900/20 flex items-center justify-center gap-2 cursor-pointer"
                >
                  <span>Continuar con PIN</span>
                  <ArrowRight size={16} />
                </m.button>
              </div>
            </m.div>
          )}

          {/* Step: PIN */}
          {step === 'pin' && (
            <m.div
              key="pin-step"
              initial={{ opacity: 0, x: 20 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: 20 }}
              className="flex flex-col flex-1 justify-between"
            >
              <div className="space-y-6 pt-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="w-12 h-12 rounded-2xl bg-[#eff3ff] flex items-center justify-center mb-3">
                      <Lock size={22} className="text-[#1a3bb0]" />
                    </div>
                    <h1 className="text-2xl font-black text-[#0b2545] tracking-tight">
                      Ingresa tu PIN
                    </h1>
                    <p className="text-xs text-[#4a5f7e] mt-1">
                      El PIN de 6 dígitos que configuraste al registrarte.
                    </p>
                  </div>
                  <span
                    className={`mt-1 px-2.5 py-1 rounded-full text-[10px] font-black shrink-0 ${
                      pinLocked
                        ? 'bg-red-100 text-red-700'
                        : attemptsLeft <= 2
                          ? 'bg-amber-100 text-amber-900'
                          : 'bg-white border border-[#d3dcf2] text-[#1a3bb0]'
                    }`}
                  >
                    {pinLocked ? 'Bloqueado 5 min' : `${attemptsLeft}/5 intentos`}
                  </span>
                </div>

                <m.div
                  animate={shake ? { x: [-8, 8, -6, 6, -4, 4, 0] } : { x: 0 }}
                  transition={{ duration: 0.4 }}
                  className="flex items-center justify-center gap-3"
                >
                  {Array.from({ length: 6 }).map((_, i) => (
                    <div
                      key={i}
                      className={`w-4 h-4 rounded-full border-2 transition-all duration-150 ${
                        i < pin.length
                          ? 'bg-[#1a3bb0] border-[#1a3bb0] scale-110'
                          : 'bg-transparent border-[#c5c5d6]'
                      }`}
                    />
                  ))}
                </m.div>

                <AnimatePresence>
                  {error && (
                    <m.div
                      initial={{ opacity: 0, y: -4 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0 }}
                      className="flex items-center gap-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded-2xl px-3 py-2.5"
                    >
                      <AlertCircle size={15} className="shrink-0" />
                      <span>{error}</span>
                    </m.div>
                  )}
                  {loading && !error && (
                    <m.div
                      initial={{ opacity: 0 }}
                      animate={{ opacity: 1 }}
                      className="flex items-center justify-center gap-2 text-xs text-[#1a3bb0] font-bold"
                    >
                      <CheckCircle2 size={15} className="animate-pulse" />
                      <span>Verificando...</span>
                    </m.div>
                  )}
                </AnimatePresence>
              </div>

              <div className="space-y-2.5">
                {DIGITS.map((row, ri) => (
                  <div key={ri} className="grid grid-cols-3 gap-2.5">
                    {row.map((d, di) => {
                      if (d === '') return <div key={di} />;
                      return (
                        <m.button
                          key={di}
                          type="button"
                          whileTap={{ scale: 0.92 }}
                          disabled={loading}
                          onClick={() => handleDigit(d)}
                          className={`h-14 rounded-2xl font-black text-lg transition flex items-center justify-center cursor-pointer disabled:opacity-50 ${
                            d === 'del'
                              ? 'bg-white/60 text-[#4a5f7e] border border-[#e1e8f8]'
                              : 'bg-white shadow-sm border border-[#e1e8f8] text-[#0b2545] hover:bg-[#eff3ff] active:bg-[#e1e8f8]'
                          }`}
                        >
                          {d === 'del' ? <Delete size={20} /> : d}
                        </m.button>
                      );
                    })}
                  </div>
                ))}
                <button
                  type="button"
                  onClick={() => { setError(null); setPin([]); setStep('recovery_dni'); }}
                  className="w-full text-center text-xs text-[#1a3bb0] font-bold py-2 cursor-pointer"
                >
                  ¿Olvidé mi PIN?
                </button>
              </div>
            </m.div>
          )}

          {/* Step: Recovery — ingresar DNI */}
          {step === 'recovery_dni' && (
            <m.div
              key="recovery-dni-step"
              initial={{ opacity: 0, x: 20 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: 20 }}
              className="flex flex-col flex-1 justify-between"
            >
              <div className="space-y-5 pt-3">
                <div>
                  <div className="w-12 h-12 rounded-2xl bg-[#eff3ff] flex items-center justify-center mb-3">
                    <IdCard size={22} className="text-[#1a3bb0]" />
                  </div>
                  <h1 className="text-2xl font-black text-[#0b2545] tracking-tight">
                    Verifica tu identidad
                  </h1>
                  <p className="text-xs text-[#4a5f7e] mt-1 leading-relaxed">
                    Ingresa el DNI o carnet de extranjería que usaste al registrarte para restablecer tu PIN.
                  </p>
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="recovery-doc" className="text-xs font-bold text-[#0b2545]">DNI o carnet de extranjería</label>
                  <input
                    id="recovery-doc"
                    type="text"
                    autoCapitalize="characters"
                    autoComplete="off"
                    maxLength={12}
                    value={recoveryDni}
                    onChange={(e) => {
                      setRecoveryDni(e.target.value.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 12));
                      setError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && recoveryDni.length >= 8) {
                        setError(null);
                        startRecovery();
                      }
                    }}
                    placeholder="Ej. 47891234"
                    className="w-full px-4 py-3.5 rounded-2xl bg-white border border-[#c5c5d6] text-sm font-bold text-[#0b2545] focus:outline-none focus:border-[#1a3bb0] focus:ring-2 focus:ring-[#1a3bb0]/20 shadow-sm transition tracking-widest"
                    autoFocus
                  />
                </div>

                <AnimatePresence>
                  {error && (
                    <m.div
                      initial={{ opacity: 0, y: -4 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0 }}
                      className="flex items-center gap-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded-2xl px-3 py-2.5"
                    >
                      <AlertCircle size={15} className="shrink-0" />
                      <span>{error}</span>
                    </m.div>
                  )}
                </AnimatePresence>
              </div>

              <div className="space-y-2">
                <m.button
                  whileTap={{ scale: 0.97 }}
                  type="button"
                  onClick={() => {
                    if (recoveryDni.length < 8) {
                      setError('Ingresa tu DNI (8 dígitos) o tu carnet de extranjería.');
                      return;
                    }
                    startRecovery();
                  }}
                  disabled={loading}
                  className="w-full py-3.5 bg-gradient-to-r from-[#00248b] to-[#1a3bb0] text-white rounded-2xl font-black text-sm shadow-lg shadow-blue-900/20 flex items-center justify-center gap-2 cursor-pointer"
                >
                  <span>Verificar con prueba de vida (Didit)</span>
                  <ArrowRight size={16} />
                </m.button>
                <button
                  type="button"
                  disabled={loading}
                  onClick={() => void startOtpRecovery()}
                  className="w-full py-3 rounded-2xl bg-white border border-[#c5cfe8] text-[#1a3bb0] text-xs font-black cursor-pointer"
                >
                  Recuperar con código OTP por WhatsApp / SMS
                </button>
              </div>
            </m.div>
          )}

          {/* Step: Recovery OTP (APK-056) */}
          {step === 'recovery_otp' && (
            <m.div
              key="recovery-otp-step"
              initial={{ opacity: 0, x: 20 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: 20 }}
              className="flex flex-col flex-1 justify-between"
            >
              <div className="space-y-4 pt-3">
                <div>
                  <div className="w-12 h-12 rounded-2xl bg-[#eff3ff] flex items-center justify-center mb-3">
                    <KeyRound size={22} className="text-[#1a3bb0]" />
                  </div>
                  <h1 className="text-2xl font-black text-[#0b2545] tracking-tight">Restablece tu PIN</h1>
                  <p className="text-xs text-[#4a5f7e] mt-1">
                    Enviamos un código de 6 dígitos al <strong>+51 {phone}</strong>.
                  </p>
                </div>

                {otpDevHint && (
                  <div className="p-2.5 rounded-xl bg-blue-50 border border-blue-200 text-xs text-[#00248b]">
                    Código sandbox: <strong className="font-mono text-sm">{otpDevHint}</strong>
                  </div>
                )}

                <div className="space-y-3">
                  <label className="block space-y-1">
                    <span className="text-xs font-bold text-[#0b2545]">Código OTP (6 dígitos)</span>
                    <input
                      type="tel"
                      inputMode="numeric"
                      maxLength={6}
                      value={otpRecoveryCode}
                      onChange={(e) => { setOtpRecoveryCode(e.target.value.replace(/\D/g, '').slice(0, 6)); setError(null); }}
                      placeholder="000000"
                      className="w-full h-12 px-4 rounded-2xl bg-white border border-[#c5cfe8] text-center font-mono text-lg font-black tracking-[0.35em]"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-xs font-bold text-[#0b2545]">Nuevo PIN (6 dígitos)</span>
                    <input
                      type="password"
                      inputMode="numeric"
                      maxLength={6}
                      value={otpRecoveryNewPin}
                      onChange={(e) => { setOtpRecoveryNewPin(e.target.value.replace(/\D/g, '').slice(0, 6)); setError(null); }}
                      placeholder="••••••"
                      className="w-full h-12 px-4 rounded-2xl bg-white border border-[#c5cfe8] text-center font-mono text-lg font-black tracking-[0.35em]"
                    />
                  </label>
                </div>

                {error && (
                  <div className="flex items-center gap-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded-2xl px-3 py-2.5">
                    <AlertCircle size={15} className="shrink-0" />
                    <span>{error}</span>
                  </div>
                )}
              </div>

              <button
                type="button"
                disabled={loading}
                onClick={() => void completeOtpRecovery()}
                className="w-full py-3.5 bg-gradient-to-r from-[#00248b] to-[#1a3bb0] text-white rounded-2xl font-black text-sm shadow-lg cursor-pointer disabled:opacity-60"
              >
                {loading ? 'Guardando…' : 'Confirmar y entrar'}
              </button>
            </m.div>
          )}

          {/* Step: Recovery — esperando verificación Didit */}
          {step === 'recovery_didit' && (
            <m.div
              key="recovery-didit-step"
              initial={{ opacity: 0, x: 20 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: 20 }}
              className="flex flex-col flex-1 justify-between"
            >
              <div className="space-y-5 pt-3">
                <div>
                  <div className="w-12 h-12 rounded-2xl bg-[#eff3ff] flex items-center justify-center mb-3">
                    <CheckCircle2 size={22} className="text-[#1a3bb0]" />
                  </div>
                  <h1 className="text-2xl font-black text-[#0b2545] tracking-tight">
                    Verifica tu identidad
                  </h1>
                  <p className="text-xs text-[#4a5f7e] mt-1 leading-relaxed">
                    Abrimos la verificación en tu navegador. Completa la prueba de vida y vuelve aquí para elegir tu nuevo PIN.
                  </p>
                </div>
                <AnimatePresence>
                  {error && (
                    <m.div
                      initial={{ opacity: 0, y: -4 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0 }}
                      className="flex items-center gap-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded-2xl px-3 py-2.5"
                    >
                      <AlertCircle size={15} className="shrink-0" />
                      <span>{error}</span>
                    </m.div>
                  )}
                </AnimatePresence>
              </div>
              <div className="space-y-3">
                <m.button
                  whileTap={{ scale: 0.97 }}
                  type="button"
                  onClick={() => setStep('recovery_pin')}
                  className="w-full py-3.5 bg-gradient-to-r from-[#00248b] to-[#1a3bb0] text-white rounded-2xl font-black text-sm shadow-lg shadow-blue-900/20 flex items-center justify-center gap-2 cursor-pointer"
                >
                  <span>Ya verifiqué — elegir nuevo PIN</span>
                  <ArrowRight size={16} />
                </m.button>
                <button
                  type="button"
                  onClick={() => recoveryDiditUrl && window.open(recoveryDiditUrl, '_blank', 'noopener')}
                  className="w-full text-center text-xs text-[#1a3bb0] font-bold py-2 cursor-pointer"
                >
                  Abrir verificación de nuevo
                </button>
              </div>
            </m.div>
          )}

          {/* Step: Recovery — nuevo PIN */}
          {step === 'recovery_pin' && (
            <m.div
              key="recovery-pin-step"
              initial={{ opacity: 0, x: 20 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: 20 }}
              className="flex flex-col flex-1 justify-between"
            >
              <div className="space-y-6 pt-3">
                <div>
                  <div className="w-12 h-12 rounded-2xl bg-[#eff3ff] flex items-center justify-center mb-3">
                    <KeyRound size={22} className="text-[#1a3bb0]" />
                  </div>
                  <h1 className="text-2xl font-black text-[#0b2545] tracking-tight">
                    Elige un nuevo PIN
                  </h1>
                  <p className="text-xs text-[#4a5f7e] mt-1">
                    Escoge 6 dígitos que recordarás fácilmente.
                  </p>
                </div>

                <m.div
                  animate={shake ? { x: [-8, 8, -6, 6, -4, 4, 0] } : { x: 0 }}
                  transition={{ duration: 0.4 }}
                  className="flex items-center justify-center gap-3"
                >
                  {Array.from({ length: 6 }).map((_, i) => (
                    <div
                      key={i}
                      className={`w-4 h-4 rounded-full border-2 transition-all duration-150 ${
                        i < recoveryPin.length
                          ? 'bg-[#1a3bb0] border-[#1a3bb0] scale-110'
                          : 'bg-transparent border-[#c5c5d6]'
                      }`}
                    />
                  ))}
                </m.div>

                <AnimatePresence>
                  {error && (
                    <m.div
                      initial={{ opacity: 0, y: -4 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0 }}
                      className="flex items-center gap-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded-2xl px-3 py-2.5"
                    >
                      <AlertCircle size={15} className="shrink-0" />
                      <span>{error}</span>
                    </m.div>
                  )}
                  {loading && !error && (
                    <m.div
                      initial={{ opacity: 0 }}
                      animate={{ opacity: 1 }}
                      className="flex items-center justify-center gap-2 text-xs text-[#1a3bb0] font-bold"
                    >
                      <CheckCircle2 size={15} className="animate-pulse" />
                      <span>Restableciendo PIN...</span>
                    </m.div>
                  )}
                </AnimatePresence>
              </div>

              <div className="space-y-2.5">
                {DIGITS.map((row, ri) => (
                  <div key={ri} className="grid grid-cols-3 gap-2.5">
                    {row.map((d, di) => {
                      if (d === '') return <div key={di} />;
                      return (
                        <m.button
                          key={di}
                          type="button"
                          whileTap={{ scale: 0.92 }}
                          disabled={loading}
                          onClick={() => handleRecoveryDigit(d)}
                          className={`h-14 rounded-2xl font-black text-lg transition flex items-center justify-center cursor-pointer disabled:opacity-50 ${
                            d === 'del'
                              ? 'bg-white/60 text-[#4a5f7e] border border-[#e1e8f8]'
                              : 'bg-white shadow-sm border border-[#e1e8f8] text-[#0b2545] hover:bg-[#eff3ff] active:bg-[#e1e8f8]'
                          }`}
                        >
                          {d === 'del' ? <Delete size={20} /> : d}
                        </m.button>
                      );
                    })}
                  </div>
                ))}
              </div>
            </m.div>
          )}

        </AnimatePresence>
      </div>
    </div>
  );
};
