// Flujo de registro "Quiero comprar" (Kuota Commerce · U1–U5 + Límites obligatorios + A4 OTP + PIN · 360 Pay Modo A).
import React, { useState } from 'react';
import { v2Api } from '../../api/v2';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Delete,
  KeyRound,
  Mail,
  MessageCircle,
  Phone,
  ShieldCheck,
  ShoppingBag,
  Sparkles,
  User,
  Wallet
} from 'lucide-react';

interface BuyerOnboardingFlowProps {
  onComplete: () => void;
  onBackToWelcome: () => void;
  onGoToLogin: () => void;
}

type Step = 'U1' | 'A4' | 'U2' | 'U3' | 'LIMITS' | 'U4' | 'PIN_CREATE' | 'PIN_CONFIRM' | 'U5';

const CATEGORIES = [
  'Ropa y moda',
  'Calzado',
  'Bodega y alimentos',
  'Restaurantes y cafés',
  'Tecnología',
  'Hogar y decoración',
  'Belleza y cuidado',
  'Deportes y mascotas'
];

const FREQUENCIES = [
  { id: 'WEEKLY', label: 'Cada semana' },
  { id: 'BIWEEKLY', label: 'Cada quincena' },
  { id: 'MONTHLY', label: 'Una vez al mes' },
  { id: 'OCCASIONAL', label: 'Solo cuando necesito algo puntual' }
];

const DIGITS = [
  ['1', '2', '3'],
  ['4', '5', '6'],
  ['7', '8', '9'],
  ['', '0', 'del']
];

const STEP_NUM: Record<Step, number> = {
  U1: 1,
  A4: 2,
  U2: 3,
  U3: 4,
  LIMITS: 5,
  U4: 6,
  PIN_CREATE: 7,
  PIN_CONFIRM: 7,
  U5: 8
};

export const BuyerOnboardingFlow: React.FC<BuyerOnboardingFlowProps> = ({
  onComplete,
  onBackToWelcome,
  onGoToLogin
}) => {
  const [step, setStep] = useState<Step>('U1');
  const [phone, setPhone] = useState('');
  const [otpId, setOtpId] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [devOtpHint, setDevOtpHint] = useState<string | null>(null);

  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');

  // U3 secuencial: subpaso 0 = categorías, 1 = gustos/restricciones, 2 = frecuencia
  const [prefSub, setPrefSub] = useState<0 | 1 | 2>(0);
  const [categories, setCategories] = useState<string[]>(['Ropa y moda', 'Bodega y alimentos']);
  const [brands, setBrands] = useState('');
  const [restrictions, setRestrictions] = useState('');
  const [frequency, setFrequency] = useState('WEEKLY');

  // Límites de gasto obligatorios (Fase 1 · barrera de seguridad e idempotencia anti-error IA)
  const [perOrderPen, setPerOrderPen] = useState('150');
  const [monthlyPen, setMonthlyPen] = useState('600');
  const [dailyPen, setDailyPen] = useState('');

  const [whatsappAuthorized, setWhatsappAuthorized] = useState(true);
  const [pin, setPin] = useState<string[]>([]);
  const [pinConfirm, setPinConfirm] = useState<string[]>([]);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggleCategory = (cat: string) => {
    setCategories((prev) => (prev.includes(cat) ? prev.filter((c) => c !== cat) : [...prev, cat]));
  };

  const handleSendOtp = async () => {
    const digits = phone.replace(/\D/g, '');
    if (digits.length !== 9 || !digits.startsWith('9')) {
      setError('Ingresa un celular peruano de 9 dígitos (empieza con 9).');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await v2Api.sendOtp(digits, 'BUYER_REGISTER', 'WHATSAPP');
      setOtpId(res.otp_id);
      setDevOtpHint(res.dev_code ?? null);
      setStep('A4');
    } catch (e: any) {
      setError(e?.message || 'No pudimos enviar el código de verificación.');
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyOtp = async () => {
    const clean = otpCode.replace(/\D/g, '');
    if (clean.length !== 6) {
      setError('Ingresa el código de 6 dígitos.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await v2Api.verifyOtp(otpId, clean);
      setStep('U2');
    } catch (e: any) {
      setError(e?.message || 'Código incorrecto o vencido.');
    } finally {
      setBusy(false);
    }
  };

  const submitRegistration = async (confirmedPinStr: string) => {
    setBusy(true);
    setError(null);
    const monthlyCents = Math.max(1000, Math.round((Number(monthlyPen) || 600) * 100));
    const perOrderCents = Math.max(1000, Math.min(monthlyCents, Math.round((Number(perOrderPen) || 150) * 100)));
    const rawDaily = dailyPen.trim() ? Number(dailyPen) : null;
    const dailyCents =
      rawDaily !== null && Number.isFinite(rawDaily) && rawDaily >= 10
        ? Math.max(perOrderCents, Math.min(monthlyCents, Math.round(rawDaily * 100)))
        : null;
    try {
      await v2Api.registerBuyer({
        phone: phone.replace(/\D/g, ''),
        full_name: fullName.trim(),
        email: email.trim() || undefined,
        pin: confirmedPinStr,
        whatsapp_authorized: whatsappAuthorized,
        preferences: {
          categories,
          brands_or_tastes: brands.trim(),
          restrictions: restrictions.trim(),
          frequency
        },
        budget: {
          monthly_cents: monthlyCents,
          per_order_max_cents: perOrderCents,
          daily_cents: dailyCents
        }
      });
      setStep('U5');
    } catch (e: any) {
      setError(e?.message || 'No pudimos completar tu registro. Inténtalo nuevamente.');
      setPinConfirm([]);
      if (e?.code === 'PIN_WEAK') {
        setPin([]);
        setStep('PIN_CREATE');
      }
    } finally {
      setBusy(false);
    }
  };

  const handlePinDigit = (d: string) => {
    setError(null);
    if (step === 'PIN_CREATE') {
      if (d === 'del') {
        setPin((p) => p.slice(0, -1));
        return;
      }
      if (pin.length >= 6) return;
      const next = [...pin, d];
      setPin(next);
      if (next.length === 6) {
        const val = next.join('');
        if (/^(\d)\1{5}$/.test(val) || val === '123456' || val === '654321') {
          setError('Elige un PIN más seguro (evita números repetidos o 123456).');
          setPin([]);
          return;
        }
        setPinConfirm([]);
        setStep('PIN_CONFIRM');
      }
      return;
    }

    if (step === 'PIN_CONFIRM') {
      if (d === 'del') {
        setPinConfirm((p) => p.slice(0, -1));
        return;
      }
      if (pinConfirm.length >= 6) return;
      const next = [...pinConfirm, d];
      setPinConfirm(next);
      if (next.length === 6) {
        if (next.join('') !== pin.join('')) {
          setError('Los PIN no coinciden. Vuelve a ingresarlo.');
          setPinConfirm([]);
          return;
        }
        void submitRegistration(next.join(''));
      }
    }
  };

  const goBack = () => {
    setError(null);
    if (step === 'U1') onBackToWelcome();
    else if (step === 'A4') setStep('U1');
    else if (step === 'U2') setStep('A4');
    else if (step === 'U3') {
      if (prefSub > 0) setPrefSub((prefSub - 1) as 0 | 1 | 2);
      else setStep('U2');
    } else if (step === 'LIMITS') setStep('U3');
    else if (step === 'U4') setStep('LIMITS');
    else if (step === 'PIN_CREATE') setStep('U4');
    else if (step === 'PIN_CONFIRM') {
      setPin([]);
      setPinConfirm([]);
      setStep('PIN_CREATE');
    }
  };

  return (
    <div className="flex-1 flex flex-col bg-[#f9f9ff] text-[#151c27] overflow-y-auto">
      {step !== 'U5' && (
        <div className="px-4 pt-3 pb-2 bg-white border-b border-[#e7eefe] space-y-2">
          <div className="flex items-center justify-between">
            <button
              type="button"
              onClick={goBack}
              className="inline-flex items-center gap-1 text-xs font-bold text-[#1a3bb0] py-1 cursor-pointer"
            >
              <ArrowLeft size={15} /> Atrás
            </button>
            <span className="text-[11px] font-bold text-[#4a5f7e]">
              Quiero comprar · Paso {STEP_NUM[step]} de 7
            </span>
          </div>
          <div className="h-1.5 w-full rounded-full bg-[#e7eefe] overflow-hidden">
            <div
              className="h-full bg-[#1a3bb0] rounded-full transition-all duration-300"
              style={{ width: `${(STEP_NUM[step] / 7) * 100}%` }}
            />
          </div>
        </div>
      )}

      <div className="flex-1 p-4 flex flex-col justify-between gap-4">
        {/* U1 · Celular */}
        {step === 'U1' && (
          <>
            <div className="space-y-4 pt-1">
              <div className="w-12 h-12 rounded-2xl bg-[#eff3ff] text-[#1a3bb0] flex items-center justify-center">
                <ShoppingBag size={24} />
              </div>
              <div>
                <span className="inline-block px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[10px] font-black mb-2">
                  Kuota Commerce · 360 Pay activo
                </span>
                <h1 className="text-xl font-black text-[#0b2545] tracking-tight">
                  Compra con tu Agente IA sin recargar saldo
                </h1>
                <p className="text-xs text-[#4a5f7e] mt-1.5 leading-relaxed">
                  Define tus límites de gasto y preferencias. Tu agente buscará en la red de comercios Kuota y generará órdenes de pago 360 Pay dentro de tus topes.
                </p>
              </div>

              <div className="space-y-1.5">
                <label className="text-[11px] font-bold text-[#4a5f7e]">Tu celular (+51)</label>
                <div className="flex items-center gap-2 h-12 px-3.5 rounded-2xl bg-white border border-[#c5cfe8] focus-within:ring-2 focus-within:ring-[#1a3bb0]/40">
                  <Phone size={16} className="text-[#1a3bb0]" />
                  <span className="text-sm font-black text-[#4a5f7e]">+51</span>
                  <input
                    type="tel"
                    inputMode="numeric"
                    maxLength={9}
                    value={phone}
                    onChange={(e) => setPhone(e.target.value.replace(/\D/g, '').slice(0, 9))}
                    placeholder="987 654 321"
                    className="flex-1 bg-transparent outline-none text-sm font-bold text-[#0b2545]"
                  />
                </div>
                <p className="text-[10px] text-[#4a5f7e]">
                  Si ya tienes cuenta de comercio con este número, podrás usar ambas desde la misma app.
                </p>
              </div>
            </div>

            <div className="space-y-2">
              {error && (
                <div role="alert" className="p-2.5 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700 flex items-center gap-2">
                  <AlertCircle size={15} className="shrink-0" />
                  <span>{error}</span>
                </div>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleSendOtp()}
                className="w-full h-12 rounded-full bg-gradient-to-r from-[#00248b] to-[#1a3bb0] text-white font-bold text-sm flex items-center justify-center gap-2 shadow-md cursor-pointer disabled:opacity-60"
              >
                <span>{busy ? 'Enviando código…' : 'Continuar y verificar celular'}</span>
                <ArrowRight size={16} />
              </button>
              <button
                type="button"
                onClick={onGoToLogin}
                className="w-full py-2 text-xs font-bold text-[#1a3bb0] cursor-pointer"
              >
                Ya tengo cuenta · Iniciar sesión
              </button>
            </div>
          </>
        )}

        {/* A4 · OTP */}
        {step === 'A4' && (
          <>
            <div className="space-y-4 pt-1">
              <div className="w-12 h-12 rounded-2xl bg-[#eff3ff] text-[#1a3bb0] flex items-center justify-center">
                <ShieldCheck size={24} />
              </div>
              <div>
                <h1 className="text-xl font-black text-[#0b2545]">Verifica tu WhatsApp o SMS</h1>
                <p className="text-xs text-[#4a5f7e] mt-1">
                  Enviamos un código de 6 dígitos al <strong>+51 {phone}</strong>.
                </p>
              </div>
              {devOtpHint && (
                <div className="p-2.5 rounded-xl bg-blue-50 border border-blue-200 text-[11px] text-[#00248b]">
                  Código sandbox de prueba: <strong className="font-mono text-sm">{devOtpHint}</strong>
                </div>
              )}
              <input
                type="tel"
                inputMode="numeric"
                maxLength={6}
                value={otpCode}
                onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="000000"
                className="w-full h-14 text-center tracking-[0.45em] font-mono text-2xl font-black rounded-2xl bg-white border border-[#c5cfe8] outline-none focus:ring-2 focus:ring-[#1a3bb0]"
              />
            </div>

            <div className="space-y-2">
              {error && (
                <div role="alert" className="p-2.5 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700 flex items-center gap-2">
                  <AlertCircle size={15} className="shrink-0" />
                  <span>{error}</span>
                </div>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleVerifyOtp()}
                className="w-full h-12 rounded-full bg-gradient-to-r from-[#00248b] to-[#1a3bb0] text-white font-bold text-sm flex items-center justify-center gap-2 shadow-md cursor-pointer disabled:opacity-60"
              >
                <span>{busy ? 'Verificando…' : 'Confirmar código'}</span>
                <ArrowRight size={16} />
              </button>
            </div>
          </>
        )}

        {/* U2 · Datos personales */}
        {step === 'U2' && (
          <>
            <div className="space-y-4 pt-1">
              <div className="w-12 h-12 rounded-2xl bg-[#eff3ff] text-[#1a3bb0] flex items-center justify-center">
                <User size={24} />
              </div>
              <div>
                <h1 className="text-xl font-black text-[#0b2545]">¿Cómo te llamamos?</h1>
                <p className="text-xs text-[#4a5f7e] mt-1">
                  Con estos datos personalizamos tus pedidos, boletas y alertas 360 Pay.
                </p>
              </div>
              <div className="space-y-3">
                <label className="block space-y-1">
                  <span className="text-[11px] font-bold text-[#4a5f7e]">Nombre completo *</span>
                  <div className="flex items-center gap-2 h-12 px-3.5 rounded-2xl bg-white border border-[#c5cfe8]">
                    <User size={16} className="text-[#4a5f7e]" />
                    <input
                      type="text"
                      value={fullName}
                      onChange={(e) => setFullName(e.target.value)}
                      placeholder="Ej. Andrea Salazar"
                      maxLength={80}
                      className="flex-1 bg-transparent outline-none text-sm font-semibold"
                    />
                  </div>
                </label>
                <label className="block space-y-1">
                  <span className="text-[11px] font-bold text-[#4a5f7e]">Correo electrónico (opcional)</span>
                  <div className="flex items-center gap-2 h-12 px-3.5 rounded-2xl bg-white border border-[#c5cfe8]">
                    <Mail size={16} className="text-[#4a5f7e]" />
                    <input
                      type="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="andrea@correo.com"
                      maxLength={100}
                      className="flex-1 bg-transparent outline-none text-sm font-semibold"
                    />
                  </div>
                </label>
              </div>
            </div>

            <div className="space-y-2">
              {error && (
                <div role="alert" className="p-2.5 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700">
                  {error}
                </div>
              )}
              <button
                type="button"
                onClick={() => {
                  if (fullName.trim().length < 2) {
                    setError('Ingresa tu nombre completo.');
                    return;
                  }
                  setError(null);
                  setStep('U3');
                }}
                className="w-full h-12 rounded-full bg-gradient-to-r from-[#00248b] to-[#1a3bb0] text-white font-bold text-sm flex items-center justify-center gap-2 shadow-md cursor-pointer"
              >
                <span>Siguiente</span>
                <ArrowRight size={16} />
              </button>
            </div>
          </>
        )}

        {/* U3 · Preferencias secuenciales */}
        {step === 'U3' && (
          <>
            <div className="space-y-4 pt-1">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1 text-[11px] font-black text-[#1a3bb0] bg-[#eff3ff] px-2.5 py-1 rounded-full">
                  <Sparkles size={13} /> Preferencias ({prefSub + 1}/3)
                </span>
              </div>

              {prefSub === 0 && (
                <div className="space-y-3">
                  <div>
                    <h1 className="text-xl font-black text-[#0b2545]">¿Qué sueles comprar más?</h1>
                    <p className="text-xs text-[#4a5f7e] mt-1">
                      Elige una o más categorías para entrenar tus recomendaciones.
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {CATEGORIES.map((cat) => {
                      const active = categories.includes(cat);
                      return (
                        <button
                          key={cat}
                          type="button"
                          onClick={() => toggleCategory(cat)}
                          className={`px-3.5 py-2 rounded-2xl text-xs font-bold border transition cursor-pointer ${
                            active
                              ? 'bg-[#1a3bb0] text-white border-[#1a3bb0] shadow-xs'
                              : 'bg-white text-[#151c27] border-[#d3dcf2] hover:bg-[#eff3ff]'
                          }`}
                        >
                          {cat}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {prefSub === 1 && (
                <div className="space-y-3">
                  <div>
                    <h1 className="text-xl font-black text-[#0b2545]">Cuéntanos tus gustos y detalles</h1>
                    <p className="text-xs text-[#4a5f7e] mt-1">
                      Puedes editar esto en cualquier momento desde la pestaña Preferencias.
                    </p>
                  </div>
                  <label className="block space-y-1">
                    <span className="text-[11px] font-bold text-[#4a5f7e]">Marcas, estilos o productos favoritos</span>
                    <textarea
                      rows={3}
                      value={brands}
                      onChange={(e) => setBrands(e.target.value)}
                      placeholder="Ej. Algodón pima, café de especialidad, zapatillas talla 39…"
                      className="w-full p-3 rounded-2xl bg-white border border-[#c5cfe8] text-xs font-medium outline-none focus:ring-2 focus:ring-[#1a3bb0]/40"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[11px] font-bold text-[#4a5f7e]">Restricciones o notas (opcional)</span>
                    <input
                      type="text"
                      value={restrictions}
                      onChange={(e) => setRestrictions(e.target.value)}
                      placeholder="Ej. Sin gluten, entregas solo por la tarde"
                      className="w-full h-11 px-3.5 rounded-2xl bg-white border border-[#c5cfe8] text-xs font-medium outline-none focus:ring-2 focus:ring-[#1a3bb0]/40"
                    />
                  </label>
                </div>
              )}

              {prefSub === 2 && (
                <div className="space-y-3">
                  <div>
                    <h1 className="text-xl font-black text-[#0b2545]">¿Con qué frecuencia compras?</h1>
                    <p className="text-xs text-[#4a5f7e] mt-1">
                      Así sabremos cuándo avisarte sobre ofertas y comercios cercanos.
                    </p>
                  </div>
                  <div className="space-y-2">
                    {FREQUENCIES.map((f) => (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => setFrequency(f.id)}
                        className={`w-full p-3.5 rounded-2xl border text-left text-xs font-bold flex items-center justify-between cursor-pointer transition ${
                          frequency === f.id
                            ? 'bg-[#eff3ff] border-[#1a3bb0] text-[#00248b]'
                            : 'bg-white border-[#e1e8f8] text-[#151c27]'
                        }`}
                      >
                        <span>{f.label}</span>
                        {frequency === f.id && <CheckCircle2 size={16} className="text-[#1a3bb0]" />}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="space-y-2">
              {error && <p className="text-xs text-red-600 font-semibold">{error}</p>}
              <button
                type="button"
                onClick={() => {
                  if (prefSub === 0 && categories.length === 0) {
                    setError('Elige al menos una categoría.');
                    return;
                  }
                  setError(null);
                  if (prefSub < 2) setPrefSub((prefSub + 1) as 0 | 1 | 2);
                  else setStep('LIMITS');
                }}
                className="w-full h-12 rounded-full bg-gradient-to-r from-[#00248b] to-[#1a3bb0] text-white font-bold text-sm flex items-center justify-center gap-2 shadow-md cursor-pointer"
              >
                <span>{prefSub < 2 ? 'Continuar' : 'Definir límites de gasto'}</span>
                <ArrowRight size={16} />
              </button>
            </div>
          </>
        )}

        {/* LIMITS · Límites de gasto obligatorios (seguridad + idempotencia anti-error IA) */}
        {step === 'LIMITS' && (
          <>
            <div className="space-y-4 pt-1">
              <div className="w-12 h-12 rounded-2xl bg-[#eff3ff] text-[#1a3bb0] flex items-center justify-center">
                <Wallet size={24} />
              </div>
              <div>
                <span className="inline-block px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[10px] font-black mb-1.5">
                  Requisito de seguridad · Cero custodia
                </span>
                <h1 className="text-xl font-black text-[#0b2545]">Define tus límites de gasto</h1>
                <p className="text-xs text-[#4a5f7e] mt-1 leading-relaxed">
                  Es obligatorio fijar un tope antes de empezar a comprar. Ninguna IA (in-app o MCP) podrá emitir órdenes 360 Pay mayores a estos montos.
                </p>
              </div>

              <div className="p-3.5 rounded-2xl bg-white border border-[#dbe3f6] space-y-3">
                <div className="space-y-1.5">
                  <label className="text-[11px] font-bold text-[#0b2545]">Máximo por compra (S/) *</label>
                  <input
                    type="number"
                    inputMode="decimal"
                    min={10}
                    value={perOrderPen}
                    onChange={(e) => {
                      setPerOrderPen(e.target.value);
                      setError(null);
                    }}
                    className="w-full h-11 px-3.5 rounded-xl bg-[#f9f9ff] border border-[#c5cfe8] text-sm font-black text-[#00248b] outline-none focus:ring-2 focus:ring-[#1a3bb0]/40"
                  />
                  <div className="flex gap-1.5">
                    {['80', '150', '250', '500'].map((v) => (
                      <button
                        key={v}
                        type="button"
                        onClick={() => setPerOrderPen(v)}
                        className={`px-2.5 py-1 rounded-full text-[10px] font-black border cursor-pointer ${
                          perOrderPen === v ? 'bg-[#00248b] text-white border-[#00248b]' : 'bg-[#f7f9ff] text-[#4a5f7e] border-[#dbe3f6]'
                        }`}
                      >
                        S/ {v}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label className="text-[11px] font-bold text-[#0b2545]">Presupuesto mensual (S/) *</label>
                  <input
                    type="number"
                    inputMode="decimal"
                    min={10}
                    value={monthlyPen}
                    onChange={(e) => {
                      setMonthlyPen(e.target.value);
                      setError(null);
                    }}
                    className="w-full h-11 px-3.5 rounded-xl bg-[#f9f9ff] border border-[#c5cfe8] text-sm font-black text-[#00248b] outline-none focus:ring-2 focus:ring-[#1a3bb0]/40"
                  />
                  <div className="flex gap-1.5">
                    {['300', '600', '1200', '2500'].map((v) => (
                      <button
                        key={v}
                        type="button"
                        onClick={() => setMonthlyPen(v)}
                        className={`px-2.5 py-1 rounded-full text-[10px] font-black border cursor-pointer ${
                          monthlyPen === v ? 'bg-[#00248b] text-white border-[#00248b]' : 'bg-[#f7f9ff] text-[#4a5f7e] border-[#dbe3f6]'
                        }`}
                      >
                        S/ {v}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-1">
                  <label className="text-[11px] font-bold text-[#4a5f7e]">Tope diario (S/, opcional)</label>
                  <input
                    type="number"
                    inputMode="decimal"
                    min={10}
                    value={dailyPen}
                    onChange={(e) => {
                      setDailyPen(e.target.value);
                      setError(null);
                    }}
                    placeholder="Ej. 250 (sin tope diario si queda vacío)"
                    className="w-full h-10 px-3.5 rounded-xl bg-[#f9f9ff] border border-[#c5cfe8] text-xs font-bold text-[#0b2545] outline-none focus:ring-2 focus:ring-[#1a3bb0]/40"
                  />
                </div>
              </div>

              <div className="p-3 rounded-2xl bg-[#eff3ff] text-[11px] text-[#0b2545] leading-relaxed">
                <strong>No recargas dinero en Kuota:</strong> estos topes solo limitan qué órdenes 360 Pay puede generar tu agente. Tú apruebas y pagas cada compra directo en tu banco o Yape.
              </div>
            </div>

            <div className="space-y-2">
              {error && (
                <div role="alert" className="p-2.5 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700">
                  {error}
                </div>
              )}
              <button
                type="button"
                onClick={() => {
                  const perOrder = Number(perOrderPen);
                  const monthly = Number(monthlyPen);
                  const daily = dailyPen.trim() ? Number(dailyPen) : null;
                  if (!Number.isFinite(perOrder) || perOrder < 10) {
                    setError('Define un máximo por compra de al menos S/ 10.');
                    return;
                  }
                  if (!Number.isFinite(monthly) || monthly < perOrder) {
                    setError('Tu presupuesto mensual debe ser igual o mayor a tu máximo por compra.');
                    return;
                  }
                  if (daily !== null && (!Number.isFinite(daily) || daily < perOrder || daily > monthly)) {
                    setError('El tope diario debe estar entre tu máximo por compra y tu presupuesto mensual.');
                    return;
                  }
                  setError(null);
                  setStep('U4');
                }}
                className="w-full h-12 rounded-full bg-gradient-to-r from-[#00248b] to-[#1a3bb0] text-white font-bold text-sm flex items-center justify-center gap-2 shadow-md cursor-pointer"
              >
                <span>Confirmar límites</span>
                <ArrowRight size={16} />
              </button>
            </div>
          </>
        )}

        {/* U4 · Autorizar WhatsApp */}
        {step === 'U4' && (
          <>
            <div className="space-y-4 pt-1">
              <div className="w-12 h-12 rounded-2xl bg-emerald-100 text-emerald-700 flex items-center justify-center">
                <MessageCircle size={24} />
              </div>
              <div>
                <h1 className="text-xl font-black text-[#0b2545]">Conecta tu WhatsApp</h1>
                <p className="text-xs text-[#4a5f7e] mt-1.5 leading-relaxed">
                  Tu agente de compras puede coordinar pedidos, códigos 360 Pay y avisos de entrega directamente contigo por WhatsApp.
                </p>
              </div>
              <label className="flex items-start gap-3 p-4 rounded-2xl bg-white border border-[#d3dcf2] cursor-pointer">
                <input
                  type="checkbox"
                  checked={whatsappAuthorized}
                  onChange={(e) => setWhatsappAuthorized(e.target.checked)}
                  className="mt-1 w-4 h-4 accent-[#1a3bb0]"
                />
                <span className="text-xs text-[#151c27] leading-relaxed">
                  Autorizo a Kuota a contactarme por WhatsApp al <strong>+51 {phone}</strong> para atender mis compras y enviarme confirmaciones 360 Pay.
                </span>
              </label>
            </div>

            <button
              type="button"
              onClick={() => {
                setPin([]);
                setPinConfirm([]);
                setStep('PIN_CREATE');
              }}
              className="w-full h-12 rounded-full bg-gradient-to-r from-[#00248b] to-[#1a3bb0] text-white font-bold text-sm flex items-center justify-center gap-2 shadow-md cursor-pointer"
            >
              <span>Crear mi PIN de seguridad</span>
              <ArrowRight size={16} />
            </button>
          </>
        )}

        {/* PIN Create & Confirm */}
        {(step === 'PIN_CREATE' || step === 'PIN_CONFIRM') && (
          <div className="flex-1 flex flex-col justify-between py-2">
            <div className="text-center space-y-2">
              <div className="w-12 h-12 mx-auto rounded-2xl bg-[#eff3ff] text-[#1a3bb0] flex items-center justify-center">
                <KeyRound size={24} />
              </div>
              <h1 className="text-xl font-black text-[#0b2545]">
                {step === 'PIN_CREATE' ? 'Crea tu PIN de 6 dígitos' : 'Confirma tu PIN'}
              </h1>
              <p className="text-xs text-[#4a5f7e]">
                {step === 'PIN_CREATE'
                  ? 'Lo usarás para ingresar a tu cuenta de comprador.'
                  : 'Vuelve a digitar los 6 números para confirmar.'}
              </p>

              <div className="flex justify-center gap-3 pt-3">
                {[0, 1, 2, 3, 4, 5].map((i) => {
                  const arr = step === 'PIN_CREATE' ? pin : pinConfirm;
                  const filled = i < arr.length;
                  return (
                    <span
                      key={i}
                      className={`w-4 h-4 rounded-full border-2 transition ${
                        filled ? 'bg-[#1a3bb0] border-[#1a3bb0] scale-110' : 'border-[#b6ccfd] bg-white'
                      }`}
                    />
                  );
                })}
              </div>

              {error && (
                <p role="alert" className="text-xs text-red-600 font-semibold pt-2">
                  {error}
                </p>
              )}
              {busy && <p className="text-xs text-[#1a3bb0] font-bold pt-2">Activando tu perfil Kuota Commerce…</p>}
            </div>

            <div className="grid grid-cols-3 gap-2.5 max-w-[270px] mx-auto w-full pt-4">
              {DIGITS.flat().map((d, idx) =>
                d === '' ? (
                  <div key={idx} />
                ) : (
                  <button
                    key={idx}
                    type="button"
                    disabled={busy}
                    onClick={() => handlePinDigit(d)}
                    className="h-14 rounded-2xl bg-white border border-[#e1e8f8] text-lg font-black text-[#0b2545] active:scale-95 hover:bg-[#eff3ff] transition flex items-center justify-center cursor-pointer"
                  >
                    {d === 'del' ? <Delete size={20} className="text-[#4a5f7e]" /> : d}
                  </button>
                )
              )}
            </div>
          </div>
        )}

        {/* U5 · Cuenta activa desde el minuto 1 */}
        {step === 'U5' && (
          <div className="flex-1 flex flex-col justify-between py-6 text-center">
            <div className="space-y-4 my-auto">
              <div className="w-16 h-16 mx-auto rounded-full bg-emerald-500 text-white flex items-center justify-center shadow-lg">
                <CheckCircle2 size={36} />
              </div>
              <h1 className="text-2xl font-black text-[#0b2545]">¡Kuota Commerce listo!</h1>
              <p className="text-xs text-[#4a5f7e] max-w-xs mx-auto leading-relaxed">
                Hola <strong>{fullName}</strong>, guardamos tus límites (máx. S/ {perOrderPen}/compra · S/ {monthlyPen}/mes) y tus preferencias.
              </p>
              <div className="p-3.5 rounded-2xl bg-[#eff3ff] text-left text-[11px] text-[#0b2545] space-y-1.5 max-w-xs mx-auto">
                <p className="font-black text-[#1a3bb0]">¿Qué puedes hacer desde hoy?</p>
                <p>• Explorar la Red de Comercios verificados de Kuota.</p>
                <p>• Pedir productos a tu agente IA (en la app o conectando Claude/ChatGPT vía MCP).</p>
                <p>• Pagar cada orden directo en tu banco o Yape con 360 Pay (sin recargar saldo).</p>
              </div>
            </div>

            <button
              type="button"
              onClick={onComplete}
              className="w-full h-12 rounded-full bg-gradient-to-r from-[#00248b] to-[#1a3bb0] text-white font-bold text-sm shadow-md cursor-pointer"
            >
              Empezar a comprar
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
