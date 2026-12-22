// Flujo de Formalización F1–F6 (y F3b rechazo) · Desvío de ida y vuelta desde cualquier candado "Requiere RUC".
import React, { useEffect, useState } from 'react';
import { v2Api } from '../../api/v2';
import { profilesApi } from '../../api/profiles';
import { isCancelled, promptPin } from '../../api/payments';
import { whatsappLink } from '../../config/support';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  BadgeCheck,
  Building2,
  CheckCircle2,
  Landmark,
  MapPin,
  RefreshCw,
  ShieldCheck
} from 'lucide-react';

interface FormalizationFlowProps {
  onClose: () => void;
  onFormalizedToPos: (formal: boolean) => void;
  onFormalizedToHome: (formal: boolean) => void;
}

type Step = 'F1' | 'F2' | 'F3' | 'F3b' | 'F4' | 'F5' | 'F6';

const BANKS = ['BCP', 'Interbank', 'BBVA', 'Scotiabank', 'BanBif', 'Banco de la Nación'];

/** Valida RUC peruano de 11 dígitos con prefijo válido (10/15/17/20) y dígito verificador SUNAT módulo 11. */
function isValidRucMod11(raw: string): boolean {
  if (!/^(10|15|17|20)\d{9}$/.test(raw)) return false;
  const factors = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  let sum = 0;
  for (let i = 0; i < 10; i++) sum += Number(raw[i]) * factors[i];
  const check = (11 - (sum % 11)) % 10;
  return check === Number(raw[10]);
}

export const FormalizationFlow: React.FC<FormalizationFlowProps> = ({
  onClose,
  onFormalizedToPos,
  onFormalizedToHome
}) => {
  const [step, setStep] = useState<Step>('F1');
  const [ruc, setRuc] = useState('');
  const [repDni, setRepDni] = useState('');
  const [r4Address, setR4Address] = useState<string | null>(null);
  const [sunatData, setSunatData] = useState<{ razon_social: string; direccion: string | null } | null>(null);
  const [fiscalAddress, setFiscalAddress] = useState('');
  const [bank, setBank] = useState('BCP');
  const [accountType, setAccountType] = useState('Ahorros Soles');
  const [cci, setCci] = useState('');
  const [result, setResult] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState<string>('');
  const [busy, setBusy] = useState(false);

  // Cargar dirección registrada en R4 para compararla con SUNAT en F4.
  useEffect(() => {
    v2Api
      .getAccountProfile()
      .then((p: any) => {
        const composed = [p?.address, p?.zone, p?.district].filter(Boolean).join(', ');
        if (composed) setR4Address(composed);
      })
      .catch(() => {});
  }, []);

  const validateRucInSunat = async () => {
    if (ruc.length !== 11) {
      setError('Ingresa un RUC válido de 11 dígitos.');
      return;
    }
    if (!isValidRucMod11(ruc)) {
      setError('El número de RUC no supera la verificación de dígito verificador SUNAT. Revísalo e intenta de nuevo.');
      return;
    }
    if (ruc.startsWith('20') && repDni.trim().length < 8) {
      setError('Para RUC 20 ingresa el DNI del representante legal.');
      return;
    }
    setError(null);
    setStep('F3');
    try {
      const found = await profilesApi.lookupRuc(ruc);
      setSunatData(found);
      setFiscalAddress(found.direccion || r4Address || '');
      setStep('F4');
    } catch (e: any) {
      setRejectReason(e?.message || 'No encontramos ese RUC activo y habido en SUNAT.');
      setStep('F3b');
    }
  };

  const submitFormalization = async () => {
    const cleanCci = cci.replace(/\D/g, '');
    if (cleanCci.length !== 20) {
      setError('El CCI tiene exactamente 20 dígitos.');
      return;
    }
    setBusy(true);
    setError(null);
    let rucRejection: string | null = null;
    try {
      await promptPin({
        title: 'Confirma tu cuenta de abono',
        kind: 'action',
        summary: `Registrar ${bank} (${accountType}) · CCI •••• ${cleanCci.slice(-4)} para tu RUC ${ruc}`,
        verify: async (pin) => {
          try {
            const r = await v2Api.formalize({
              ruc,
              legal_rep_dni: ruc.startsWith('20') ? repDni.trim() : undefined,
              fiscal_address: fiscalAddress.trim(),
              bank,
              account_type: accountType,
              cci: cleanCci,
              pin
            });
            setResult(r);
          } catch (e: any) {
            if (e?.code === 'RUC_NOT_YOURS' || e?.code === 'RUC_INACTIVE' || e?.code === 'RUC_ALREADY_REGISTERED') {
              rucRejection = e.message;
              return;
            }
            throw e;
          }
        }
      });
      if (rucRejection) {
        setRejectReason(rucRejection);
        setStep('F3b');
      } else {
        setStep('F6');
      }
    } catch (e: any) {
      if (!isCancelled(e)) {
        setError(e?.message || 'No pudimos completar tu formalización.');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex-1 flex flex-col justify-between p-4.5 bg-[#f9f9ff] overflow-y-auto">
      <div className="space-y-4">
        {/* Top bar */}
        <div className="flex items-center justify-between">
          <button
            type="button"
            onClick={() => {
              if (step === 'F1' || step === 'F6') onClose();
              else if (step === 'F2' || step === 'F3b') setStep('F1');
              else if (step === 'F3' || step === 'F4') setStep('F2');
              else if (step === 'F5') setStep('F4');
            }}
            className="w-9 h-9 rounded-full bg-white border border-[#e1e8f8] flex items-center justify-center text-[#1a3bb0] cursor-pointer"
            aria-label="Volver"
          >
            <ArrowLeft size={18} />
          </button>
          <span className="text-[11px] font-black text-[#1a3bb0] bg-[#eff3ff] px-3 py-1 rounded-full">
            Formalización · {step === 'F1' ? 'Inicio' : step === 'F2' ? 'Paso 1 de 4' : step === 'F3' || step === 'F3b' ? 'Paso 2 de 4' : step === 'F4' ? 'Paso 3 de 4' : 'Paso 4 de 4'}
          </span>
          <div className="w-9" />
        </div>

        {/* F1 · Formaliza tu negocio */}
        {step === 'F1' && (
          <div className="space-y-4">
            <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-[#00248b] to-[#1a3bb0] text-white flex items-center justify-center">
              <Building2 size={24} />
            </div>
            <div>
              <h1 className="text-2xl font-black text-[#0b2545]">Formaliza tu negocio</h1>
              <p className="text-xs text-[#4a5f7e] mt-1 leading-relaxed">
                Registra tu RUC 10 o 20 sin salir de tu app y conserva tu historial de ventas.
              </p>
            </div>
            <div className="p-4 rounded-2xl bg-white border border-[#e1e8f8] space-y-2.5 text-xs">
              <p className="font-black text-[#0b2545]">Qué desbloqueas hoy:</p>
              {[
                'Kuota POS: acepta tarjetas al 1% + IGV (vs 3.45% de POS tradicionales)',
                'Boletas electrónicas automáticas en cada cobro con Kuota Payments',
                'Agente WhatsApp con cobros Kuota Payments',
                'Acceso prioritario a Tienda Agentic Commerce y montos mayores en crédito futuro'
              ].map((t) => (
                <div key={t} className="flex items-start gap-2 text-[#0b2545]">
                  <CheckCircle2 size={15} className="text-emerald-600 shrink-0 mt-0.5" />
                  <span>{t}</span>
                </div>
              ))}
            </div>
            <div className="p-3.5 rounded-2xl bg-[#eff3ff] text-xs text-[#0b2545]">
              <strong>Qué necesitas:</strong> RUC activo y habido en SUNAT + una cuenta bancaria (CCI) a nombre del titular o empresa.
            </div>
          </div>
        )}

        {/* F2 · Tu RUC */}
        {step === 'F2' && (
          <div className="space-y-4">
            <div>
              <h1 className="text-xl font-black text-[#0b2545]">Tu RUC</h1>
              <p className="text-xs text-[#4a5f7e] mt-1">Consultaremos en SUNAT para traer tu razón social automáticamente.</p>
            </div>
            <div>
              <label className="text-xs font-bold text-[#0b2545]">Número de RUC (11 dígitos)</label>
              <input
                type="text"
                inputMode="numeric"
                maxLength={11}
                value={ruc}
                onChange={(e) => { setRuc(e.target.value.replace(/\D/g, '').slice(0, 11)); setError(null); }}
                placeholder="10478912341 o 20519482711"
                className="w-full mt-1 px-4 py-3.5 rounded-2xl bg-white border border-[#c5cfe8] font-mono font-black text-lg text-[#0b2545] outline-none focus:border-[#1a3bb0]"
                autoFocus
              />
            </div>
            {ruc.startsWith('20') && (
              <div>
                <label className="text-xs font-bold text-[#0b2545]">DNI o CE del representante legal</label>
                <input
                  type="text"
                  inputMode="text"
                  autoCapitalize="characters"
                  maxLength={12}
                  value={repDni}
                  onChange={(e) => { setRepDni(e.target.value.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 12)); setError(null); }}
                  placeholder="47891234"
                  className="w-full mt-1 px-4 py-3 rounded-2xl bg-white border border-[#c5cfe8] font-mono font-bold text-base text-[#0b2545] outline-none focus:border-[#1a3bb0]"
                />
              </div>
            )}
          </div>
        )}

        {/* F3 · Validando tus datos */}
        {step === 'F3' && (
          <div className="py-12 text-center space-y-4">
            <div className="w-14 h-14 mx-auto rounded-full bg-[#eff3ff] text-[#1a3bb0] flex items-center justify-center">
              <RefreshCw size={28} className="animate-spin" />
            </div>
            <h1 className="text-xl font-black text-[#0b2545]">Validando tus datos en SUNAT</h1>
            <p className="text-xs text-[#4a5f7e] max-w-xs mx-auto">
              Comprobamos que tu RUC esté activo y habido y que coincida con tu documento. <strong>No cierres esta pantalla.</strong>
            </p>
          </div>
        )}

        {/* F3b · No pudimos validar tu RUC */}
        {step === 'F3b' && (
          <div className="py-6 text-center space-y-4">
            <div className="w-14 h-14 mx-auto rounded-full bg-red-50 text-red-600 flex items-center justify-center">
              <AlertCircle size={30} />
            </div>
            <h1 className="text-xl font-black text-[#0b2545]">No pudimos validar tu RUC</h1>
            <p className="text-xs text-[#4a5f7e] leading-relaxed bg-white p-3.5 rounded-2xl border border-red-200">
              {rejectReason}
            </p>
            <p className="text-[11px] text-[#4a5f7e]">
              Tu comercio sigue funcionando normalmente como <strong>Informal</strong>.
            </p>
          </div>
        )}

        {/* F4 · Dirección fiscal (compara R4 vs domicilio SUNAT) */}
        {step === 'F4' && (
          <div className="space-y-3.5">
            <div className="p-3.5 rounded-2xl bg-emerald-50 border border-emerald-200 flex items-start gap-2.5">
              <BadgeCheck size={20} className="text-emerald-700 shrink-0 mt-0.5" />
              <div>
                <p className="text-[10px] font-black uppercase text-emerald-800">RUC verificado en SUNAT</p>
                <p className="text-sm font-black text-[#0b2545]">{sunatData?.razon_social}</p>
                <p className="text-[11px] text-[#4a5f7e]">RUC {ruc}</p>
              </div>
            </div>

            <div className="space-y-2">
              <h1 className="text-xl font-black text-[#0b2545] flex items-center gap-2">
                <MapPin size={18} className="text-[#1a3bb0]" /> Dirección fiscal
              </h1>
              <p className="text-xs text-[#4a5f7e]">
                Compara la ubicación que registraste en Kuota con tu domicilio fiscal en SUNAT y confirma o ajusta.
              </p>

              <div className="grid grid-cols-1 gap-2 text-xs">
                {r4Address && (
                  <div className="p-3 rounded-2xl bg-white border border-[#e1e8f8] flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-[10px] font-black uppercase text-[#4a5f7e]">Tu ubicación registrada</p>
                      <p className="font-semibold text-[#0b2545] mt-0.5">{r4Address}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setFiscalAddress(r4Address)}
                      className="px-2.5 py-1 rounded-xl bg-[#eff3ff] text-[#1a3bb0] text-[10px] font-black shrink-0 cursor-pointer"
                    >
                      Usar esta
                    </button>
                  </div>
                )}
                {sunatData?.direccion && (
                  <div className="p-3 rounded-2xl bg-[#f7f9ff] border border-[#b6ccfd] flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-[10px] font-black uppercase text-[#1a3bb0]">Domicilio fiscal SUNAT</p>
                      <p className="font-semibold text-[#0b2545] mt-0.5">{sunatData.direccion}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setFiscalAddress(sunatData.direccion || '')}
                      className="px-2.5 py-1 rounded-xl bg-[#1a3bb0] text-white text-[10px] font-black shrink-0 cursor-pointer"
                    >
                      Usar SUNAT
                    </button>
                  </div>
                )}
              </div>

              <label className="block space-y-1 pt-1">
                <span className="text-[11px] font-bold text-[#4a5f7e]">Dirección fiscal confirmada</span>
                <input
                  type="text"
                  value={fiscalAddress}
                  onChange={(e) => setFiscalAddress(e.target.value)}
                  placeholder="Dirección fiscal completa"
                  className="w-full px-3.5 py-3 rounded-2xl bg-white border border-[#c5cfe8] text-sm font-semibold text-[#0b2545] outline-none focus:border-[#1a3bb0]"
                />
              </label>
            </div>
          </div>
        )}

        {/* F5 · Cuenta de abono (confirma con teclado seguro A7 al guardar) */}
        {step === 'F5' && (
          <div className="space-y-3.5">
            <div className="flex items-center gap-2.5">
              <div className="w-10 h-10 rounded-xl bg-[#eff3ff] text-[#1a3bb0] flex items-center justify-center"><Landmark size={20} /></div>
              <div>
                <h1 className="text-xl font-black text-[#0b2545]">Cuenta de abono</h1>
                <p className="text-[11px] text-[#4a5f7e]">A nombre de tu RUC o representante. Aquí llegan tus cobros en 48 h hábiles.</p>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="text-xs font-bold text-[#0b2545]">Banco</label>
                <select value={bank} onChange={(e) => setBank(e.target.value)} className="w-full mt-1 px-3 py-2.5 rounded-xl bg-white border border-[#c5cfe8] text-xs font-bold text-[#0b2545]">
                  {BANKS.map((b) => <option key={b}>{b}</option>)}
                </select>
              </div>
              <div>
                <label className="text-xs font-bold text-[#0b2545]">Tipo de cuenta</label>
                <select value={accountType} onChange={(e) => setAccountType(e.target.value)} className="w-full mt-1 px-3 py-2.5 rounded-xl bg-white border border-[#c5cfe8] text-xs font-bold text-[#0b2545]">
                  <option>Ahorros Soles</option>
                  <option>Corriente Soles</option>
                </select>
              </div>
            </div>

            <div>
              <label className="text-xs font-bold text-[#0b2545]">Número de CCI (20 dígitos)</label>
              <input
                type="text"
                inputMode="numeric"
                maxLength={20}
                value={cci}
                onChange={(e) => { setCci(e.target.value.replace(/\D/g, '').slice(0, 20)); setError(null); }}
                placeholder="00219100123456789012"
                className="w-full mt-1 px-3.5 py-3 rounded-xl bg-white border border-[#c5cfe8] font-mono text-sm font-bold text-[#0b2545] outline-none focus:border-[#1a3bb0]"
              />
            </div>

            <div className="p-3 rounded-2xl bg-[#eff3ff] border border-[#d3dcf2] text-[11px] text-[#0b2545] flex items-center gap-2">
              <ShieldCheck size={16} className="text-[#1a3bb0] shrink-0" />
              <span>Al continuar te pediremos tu <strong>PIN de 6 dígitos</strong> (o huella) para autorizar el registro de tu cuenta bancaria.</span>
            </div>
          </div>
        )}

        {/* F6 · Ya eres formal (chip, lo que se desbloqueó y ahorro estimado) */}
        {step === 'F6' && result && (
          <div className="space-y-3.5 text-center pt-1">
            <div className="w-15 h-15 mx-auto rounded-full bg-emerald-500 text-white flex items-center justify-center shadow-lg">
              <CheckCircle2 size={34} />
            </div>
            <div>
              <span className="inline-block px-3 py-1 rounded-full bg-emerald-100 text-emerald-800 text-[11px] font-black mb-1.5">
                {result.formal ? `Formal · RUC ${result.ruc}` : 'RUC en revisión KYB'}
              </span>
              <h1 className="text-2xl font-black text-[#0b2545]">
                {result.formal ? '¡Ya eres formal!' : 'Recibimos tus datos'}
              </h1>
              <p className="text-xs text-[#4a5f7e] mt-1">{result.message}</p>
            </div>

            {result.formal && (
              <div className="p-3.5 rounded-2xl bg-white border border-[#e1e8f8] text-left space-y-2 text-xs">
                <p className="font-black text-[#0b2545]">Lo que desbloqueaste hoy:</p>
                {[
                  'Kuota POS: cobra con tarjeta al 1% + IGV y liquida en 48 h hábiles',
                  'Boletas electrónicas automáticas en cada pago (Ventas → Boletas)',
                  'Agente WhatsApp con cobros Kuota Payments'
                ].map((item) => (
                  <div key={item} className="flex items-start gap-2 text-[#0b2545]">
                    <CheckCircle2 size={14} className="text-emerald-600 shrink-0 mt-0.5" />
                    <span>{item}</span>
                  </div>
                ))}
              </div>
            )}

            <div className="p-4 rounded-2xl bg-gradient-to-br from-[#00248b] to-[#1a3bb0] text-white text-left space-y-1">
              <p className="text-[10px] font-bold uppercase tracking-wider text-blue-200">
                Ahorro estimado al año vs. POS tradicional ({result.traditional_pos_pct}%)
              </p>
              <p className="text-3xl font-black">
                S/ {((result.estimated_annual_savings_cents || 0) / 100).toLocaleString('es-PE', { maximumFractionDigits: 0 })}
              </p>
              <p className="text-[11px] text-blue-100">
                {result.projected ? 'Estimado sobre S/ 10,000/mes de cobros con tarjeta.' : 'Calculado según tu volumen real validado en Kuota.'}
              </p>
            </div>
          </div>
        )}

        {error && (
          <div role="alert" className="p-3 rounded-2xl bg-red-50 border border-red-200 text-xs font-bold text-red-700 flex items-center gap-2">
            <AlertCircle size={15} className="shrink-0" />
            <span>{error}</span>
          </div>
        )}
      </div>

      {/* CTAs */}
      <div className="pt-4 space-y-2">
        {step === 'F1' && (
          <button type="button" onClick={() => setStep('F2')} className="w-full py-3.5 rounded-2xl bg-gradient-to-r from-[#00248b] to-[#1a3bb0] text-white font-black text-sm flex items-center justify-center gap-2 cursor-pointer">
            <span>Empezar formalización</span>
            <ArrowRight size={16} />
          </button>
        )}
        {step === 'F2' && (
          <button type="button" onClick={() => void validateRucInSunat()} className="w-full py-3.5 rounded-2xl bg-gradient-to-r from-[#00248b] to-[#1a3bb0] text-white font-black text-sm flex items-center justify-center gap-2 cursor-pointer">
            <span>Validar RUC en SUNAT</span>
            <ArrowRight size={16} />
          </button>
        )}
        {step === 'F3b' && (
          <>
            <button type="button" onClick={() => setStep('F2')} className="w-full py-3.5 rounded-2xl bg-[#1a3bb0] text-white font-black text-sm cursor-pointer">
              Reintentar
            </button>
            <a
              href={whatsappLink(`Hola Kuota, tuve un problema al validar mi RUC ${ruc} en la formalización.`)}
              target="_blank"
              rel="noopener noreferrer"
              className="block w-full py-3 rounded-2xl bg-white border border-[#c5cfe8] text-center text-[#1a3bb0] font-bold text-xs"
            >
              Escribir a soporte por WhatsApp
            </a>
          </>
        )}
        {step === 'F4' && (
          <button type="button" onClick={() => setStep('F5')} className="w-full py-3.5 rounded-2xl bg-gradient-to-r from-[#00248b] to-[#1a3bb0] text-white font-black text-sm flex items-center justify-center gap-2 cursor-pointer">
            <span>Confirmar dirección</span>
            <ArrowRight size={16} />
          </button>
        )}
        {step === 'F5' && (
          <button type="button" disabled={busy} onClick={() => void submitFormalization()} className="w-full py-3.5 rounded-2xl bg-gradient-to-r from-[#00248b] to-[#1a3bb0] text-white font-black text-sm flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60">
            <span>{busy ? 'Guardando…' : 'Confirmar con mi PIN y finalizar'}</span>
            <ArrowRight size={16} />
          </button>
        )}
        {step === 'F6' && (
          <>
            {result?.formal && (
              <button type="button" onClick={() => onFormalizedToPos(Boolean(result?.formal))} className="w-full py-3.5 rounded-2xl bg-gradient-to-r from-[#00248b] to-[#1a3bb0] text-white font-black text-sm cursor-pointer">
                Activar Kuota POS
              </button>
            )}
            <button type="button" onClick={() => onFormalizedToHome(Boolean(result?.formal))} className="w-full py-3 rounded-2xl bg-white border border-[#c5cfe8] text-[#1a3bb0] font-black text-xs cursor-pointer">
              Ir al inicio
            </button>
          </>
        )}
      </div>
    </div>
  );
};
