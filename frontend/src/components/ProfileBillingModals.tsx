import React from 'react';
import { Shield, X } from 'lucide-react';

const BANKS = ['BCP', 'Interbank', 'BBVA', 'Scotiabank', 'BanBif', 'Banco de la Nación'];
const soles = (cents: number) => `S/ ${(cents / 100).toFixed(2)}`;

interface FormalidadModalProps {
  profile: any;
  businessName: string;
  billingSeries: string;
  billingEmail: string;
  billingEnabled: boolean;
  oseProvider?: string;
  oseApiUrl?: string;
  oseApiToken?: string;
  oseConfigured?: boolean;
  oseMerchantOwn?: boolean;
  busy: boolean;
  onSeriesChange: (v: string) => void;
  onEmailChange: (v: string) => void;
  onEnabledChange: (v: boolean) => void;
  onOseProviderChange?: (v: string) => void;
  onOseUrlChange?: (v: string) => void;
  onOseTokenChange?: (v: string) => void;
  onClearOse?: () => void;
  onSave: () => void;
  onClose: () => void;
}

export const ProfileFormalidadModal: React.FC<FormalidadModalProps> = ({
  profile,
  businessName,
  billingSeries,
  billingEmail,
  billingEnabled,
  oseProvider = 'NUBEFACT',
  oseApiUrl = '',
  oseApiToken = '',
  oseConfigured = false,
  oseMerchantOwn = false,
  busy,
  onSeriesChange,
  onEmailChange,
  onEnabledChange,
  onOseProviderChange,
  onOseUrlChange,
  onOseTokenChange,
  onClearOse,
  onSave,
  onClose
}) => (
  <div className="space-y-3">
    <div className="flex items-center justify-between">
      <h4 className="text-base font-black text-[#0b2545]">Formalidad y facturación</h4>
      <button type="button" onClick={onClose} aria-label="Cerrar" className="w-7 h-7 rounded-full bg-[#eff3ff] flex items-center justify-center cursor-pointer">
        <X size={16} />
      </button>
    </div>
    <div className="p-3 rounded-2xl bg-emerald-50 border border-emerald-200 text-xs space-y-1">
      <p className="text-[10px] font-black uppercase text-emerald-700">Comercio formal</p>
      <p className="font-black text-sm text-[#0b2545]">{profile?.razon_social || businessName || 'Mi negocio'}</p>
      <p className="font-bold text-emerald-900">RUC verificado: {profile?.ruc}</p>
      <p className="text-emerald-800">Estado SUNAT: Activo y Habido</p>
    </div>
    <p className="text-xs text-[#4a5f7e] leading-relaxed">
      Kuota Payments genera automáticamente una boleta electrónica por cada cobro confirmado. Configura tu serie, correo y emisor OSE SUNAT:
    </p>
    <label className="block space-y-1">
      <span className="text-[11px] font-bold text-[#4a5f7e]">Serie de boleta (ej. B001)</span>
      <input
        value={billingSeries}
        onChange={(e) => onSeriesChange(e.target.value.toUpperCase().slice(0, 4))}
        className="w-full h-11 px-3 rounded-xl border border-[#c5cfe8] text-xs font-mono font-bold"
      />
    </label>
    <label className="block space-y-1">
      <span className="text-[11px] font-bold text-[#4a5f7e]">Correo para copias contables</span>
      <input
        type="email"
        value={billingEmail}
        onChange={(e) => onEmailChange(e.target.value)}
        placeholder="contabilidad@minegocio.pe"
        className="w-full h-11 px-3 rounded-xl border border-[#c5cfe8] text-xs font-semibold"
      />
    </label>
    <label className="flex items-center justify-between p-3 rounded-2xl bg-[#eff3ff] text-xs font-bold cursor-pointer">
      <span>Emitir boleta automática en Kuota Payments</span>
      <input
        type="checkbox"
        checked={billingEnabled}
        onChange={(e) => onEnabledChange(e.target.checked)}
        className="w-4 h-4 accent-[#1a3bb0]"
      />
    </label>
    {onOseUrlChange && onOseTokenChange && (
      <div className="p-3 rounded-2xl bg-[#eff3ff]/65 border border-[#c5cfe8] space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-black text-[#0b2545]">Emisor OSE / PSE SUNAT (opcional)</span>
          <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${oseConfigured ? 'bg-emerald-100 text-emerald-800' : 'bg-white text-[#4a5f7e]'}`}>
            {oseMerchantOwn ? 'OSE propio activo' : oseConfigured ? 'OSE Kuota' : 'Sin OSE'}
          </span>
        </div>
        {onOseProviderChange && (
          <label className="block space-y-1">
            <span className="text-[10.5px] font-bold text-[#4a5f7e]">Proveedor OSE</span>
            <select
              value={oseProvider}
              onChange={(e) => onOseProviderChange(e.target.value)}
              className="w-full h-10 px-3 rounded-xl border border-[#c5cfe8] text-xs font-semibold bg-white"
            >
              <option value="NUBEFACT">Nubefact (OSE SUNAT)</option>
              <option value="CUSTOM">Otro OSE compatible</option>
            </select>
          </label>
        )}
        <label className="block space-y-1">
          <span className="text-[10.5px] font-bold text-[#4a5f7e]">URL API OSE (HTTPS)</span>
          <input
            type="url"
            value={oseApiUrl}
            onChange={(e) => onOseUrlChange(e.target.value)}
            placeholder="https://api.nubefact.com/api/v1/..."
            className="w-full h-10 px-3 rounded-xl border border-[#c5cfe8] text-xs font-semibold bg-white"
          />
        </label>
        <label className="block space-y-1">
          <span className="text-[10.5px] font-bold text-[#4a5f7e]">Token API OSE (solo escritura)</span>
          <input
            type="password"
            autoComplete="off"
            value={oseApiToken}
            onChange={(e) => onOseTokenChange(e.target.value)}
            placeholder={oseMerchantOwn ? 'Guardado · pega uno nuevo para rotar' : 'Token API de tu cuenta Nubefact'}
            className="w-full h-10 px-3 rounded-xl border border-[#c5cfe8] text-xs font-semibold bg-white"
          />
        </label>
        {oseMerchantOwn && onClearOse && (
          <button
            type="button"
            disabled={busy}
            onClick={onClearOse}
            className="text-[11px] font-bold text-red-700 underline cursor-pointer disabled:opacity-50"
          >
            Desconectar mi OSE propio
          </button>
        )}
      </div>
    )}
    <button
      type="button"
      disabled={busy}
      onClick={onSave}
      className="w-full h-11 rounded-full bg-[#1a3bb0] text-white text-xs font-bold cursor-pointer disabled:opacity-60"
    >
      {busy ? 'Guardando…' : 'Guardar facturación'}
    </button>
  </div>
);

interface SubscriptionsModalProps {
  subscriptions: any[];
  busy: boolean;
  onCancelSubscription: (id: string) => void;
  onOpenProducts?: () => void;
  onClose: () => void;
}

export const ProfileSubscriptionsModal: React.FC<SubscriptionsModalProps> = ({
  subscriptions,
  busy,
  onCancelSubscription,
  onOpenProducts,
  onClose
}) => (
  <div className="space-y-3">
    <div className="flex items-center justify-between">
      <h4 className="text-base font-black text-[#0b2545]">Mis suscripciones</h4>
      <button type="button" onClick={onClose} aria-label="Cerrar" className="w-7 h-7 rounded-full bg-[#eff3ff] flex items-center justify-center cursor-pointer">
        <X size={16} />
      </button>
    </div>
    {subscriptions.length === 0 ? (
      <p className="text-xs text-[#4a5f7e] py-4 text-center">
        Aún no tienes suscripciones pagas activas. Tu Validador Yape y Plin es gratis.
      </p>
    ) : (
      <div className="space-y-2">
        {subscriptions.map((s) => (
          <div key={s.id} className="p-3 rounded-2xl bg-[#eff3ff] flex items-center justify-between gap-2">
            <div>
              <p className="text-xs font-black text-[#0b2545]">
                {s.product_code === 'KUOTA_POS' ? 'Kuota POS' : 'Agente WhatsApp'} · {s.plan_code}
              </p>
              <p className="text-[10px] text-[#4a5f7e]">
                {soles(s.price_cents)} · {s.billing_cycle === 'ANNUAL' ? 'Anual' : 'Mensual'} · {s.status === 'ACTIVE' ? 'Activa' : 'Cancelada'}
              </p>
              {s.status === 'ACTIVE' && s.next_billing_at && (
                <p className="text-[10px] font-bold text-[#1a3bb0] mt-0.5">
                  Próximo cobro:{' '}
                  {new Date(s.next_billing_at).toLocaleDateString('es-PE', {
                    day: '2-digit',
                    month: 'short',
                    year: 'numeric'
                  })}
                </p>
              )}
            </div>
            {s.status === 'ACTIVE' && (
              <button
                type="button"
                disabled={busy}
                onClick={() => onCancelSubscription(s.id)}
                className="px-2.5 py-1 rounded-full bg-red-100 text-red-700 text-[10px] font-bold cursor-pointer disabled:opacity-50"
              >
                Cancelar
              </button>
            )}
          </div>
        ))}
      </div>
    )}
    {onOpenProducts && (
      <button
        type="button"
        onClick={() => {
          onClose();
          onOpenProducts();
        }}
        className="w-full h-11 rounded-full bg-[#1a3bb0] text-white text-xs font-bold cursor-pointer"
      >
        Explorar Mis productos
      </button>
    )}
  </div>
);

export const ProfileInvoicesModal: React.FC<{ invoices: any[]; onClose: () => void }> = ({ invoices, onClose }) => (
  <div className="space-y-3">
    <div className="flex items-center justify-between">
      <h4 className="text-base font-black text-[#0b2545]">Facturas de Kuota</h4>
      <button type="button" onClick={onClose} aria-label="Cerrar" className="w-7 h-7 rounded-full bg-[#eff3ff] flex items-center justify-center cursor-pointer">
        <X size={16} />
      </button>
    </div>
    {invoices.length === 0 ? (
      <p className="text-xs text-[#4a5f7e] py-4 text-center">
        Aún no tienes facturas emitidas por suscripciones o comisiones de Kuota.
      </p>
    ) : (
      <div className="space-y-2">
        {invoices.map((inv) => (
          <div key={inv.id} className="p-3 rounded-2xl bg-[#eff3ff] flex items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="text-xs font-bold text-[#0b2545] truncate">{inv.description || inv.concept}</p>
              <p className="text-[10px] text-[#4a5f7e]">{inv.number ? `${inv.number} · ` : ''}{inv.issued_at?.slice(0, 10)} · {inv.status}</p>
            </div>
            <span className="text-xs font-black text-[#1a3bb0] shrink-0">{soles(inv.amount_cents)}</span>
          </div>
        ))}
      </div>
    )}
  </div>
);

interface SettlementModalProps {
  profile: any;
  bank: string;
  accountType: string;
  cci: string;
  busy: boolean;
  onBankChange: (v: string) => void;
  onAccountTypeChange: (v: string) => void;
  onCciChange: (v: string) => void;
  onCancelPending: () => void;
  onSave: () => void;
  onClose: () => void;
}

export const ProfileSettlementModal: React.FC<SettlementModalProps> = ({
  profile,
  bank,
  accountType,
  cci,
  busy,
  onBankChange,
  onAccountTypeChange,
  onCciChange,
  onCancelPending,
  onSave,
  onClose
}) => (
  <div className="space-y-3">
    <div className="flex items-center justify-between">
      <h4 className="text-base font-black text-[#0b2545]">Cuenta de abono (CCI)</h4>
      <button type="button" aria-label="Cerrar" onClick={onClose} className="w-7 h-7 rounded-full bg-[#eff3ff] flex items-center justify-center cursor-pointer">
        <X size={16} />
      </button>
    </div>
    {profile?.pending_settlement && (
      <div className="p-3 rounded-2xl bg-amber-50 border border-amber-200 space-y-2 text-xs">
        <p className="font-black text-amber-900">Cambio en espera de seguridad (24 h)</p>
        <p className="text-[11px] text-amber-800">
          Nueva cuenta: <strong>{profile.pending_settlement.bank}</strong> ({profile.pending_settlement.account_masked}).
          Rige desde {new Date(profile.pending_settlement.effective_at).toLocaleString('es-PE')}.
        </p>
        <button
          type="button"
          disabled={busy}
          onClick={onCancelPending}
          className="w-full py-2 rounded-xl bg-white border border-amber-300 text-amber-900 font-bold text-[11px] cursor-pointer disabled:opacity-60"
        >
          Cancelar cambio pendiente
        </button>
      </div>
    )}
    <label className="block space-y-1">
      <span className="text-[11px] font-bold text-[#4a5f7e]">Banco</span>
      <select value={bank} onChange={(e) => onBankChange(e.target.value)} className="w-full h-11 px-3 rounded-xl border border-[#c5cfe8] text-xs font-semibold bg-white">
        {BANKS.map((b) => <option key={b} value={b}>{b}</option>)}
      </select>
    </label>
    <label className="block space-y-1">
      <span className="text-[11px] font-bold text-[#4a5f7e]">Tipo de cuenta</span>
      <select value={accountType} onChange={(e) => onAccountTypeChange(e.target.value)} className="w-full h-11 px-3 rounded-xl border border-[#c5cfe8] text-xs font-semibold bg-white">
        <option value="Ahorros Soles">Ahorros Soles</option>
        <option value="Corriente Soles">Corriente Soles</option>
      </select>
    </label>
    <label className="block space-y-1">
      <span className="text-[11px] font-bold text-[#4a5f7e]">Nuevo CCI (20 dígitos)</span>
      <input
        type="tel"
        inputMode="numeric"
        maxLength={20}
        value={cci}
        onChange={(e) => onCciChange(e.target.value.replace(/\D/g, '').slice(0, 20))}
        placeholder="00219100000000000000"
        className="w-full h-11 px-3 rounded-xl border border-[#c5cfe8] text-xs font-mono font-bold"
      />
    </label>
    <div className="p-3 rounded-2xl bg-[#eff3ff] text-[11px] text-[#0b2545] flex items-center gap-2">
      <Shield size={15} className="text-[#1a3bb0] shrink-0" />
      <span>Por seguridad, al guardar te pediremos tu <strong>PIN de 6 dígitos</strong> (o huella) y el cambio regirá en 24 h.</span>
    </div>
    <button
      type="button"
      disabled={busy}
      onClick={onSave}
      className="w-full h-11 rounded-full bg-[#1a3bb0] text-white text-xs font-bold cursor-pointer disabled:opacity-60"
    >
      {busy ? 'Actualizando…' : 'Confirmar con mi PIN y guardar'}
    </button>
  </div>
);
