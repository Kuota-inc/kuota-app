import React, { useState } from 'react';
import { QrCode as QrIcon, X } from 'lucide-react';
import { v2Api } from '../api/v2';

export interface TeamDataState {
  plan: string;
  max_users: number;
  can_invite: boolean;
  members: Array<{ id: string; full_name: string; phone: string; role: string; status: string; created_at: string }>;
}

interface ProfileTeamModalProps {
  teamData: TeamDataState | null;
  onTeamUpdated: (next: TeamDataState) => void;
  onOpenProducts?: () => void;
  onOpenCounter?: () => void;
  onClose: () => void;
  showToast: (msg: string, type?: 'success' | 'error' | 'info') => void;
}

/**
 * APK-025 + v3.8 · Equipo del comercio y acceso rápido a Caja en Vivo para cajeros.
 */
export const ProfileTeamModal: React.FC<ProfileTeamModalProps> = ({
  teamData,
  onTeamUpdated,
  onOpenProducts,
  onOpenCounter,
  onClose,
  showToast
}) => {
  const [busy, setBusy] = useState(false);
  const [newMemberName, setNewMemberName] = useState('');
  const [newMemberPhone, setNewMemberPhone] = useState('');
  const [newMemberRole, setNewMemberRole] = useState<'ADMIN' | 'CASHIER' | 'VIEWER'>('CASHIER');

  const openCounterLive = () => {
    onClose();
    if (onOpenCounter) {
      onOpenCounter();
      return;
    }
    window.setTimeout(() => window.dispatchEvent(new CustomEvent('kuota:open-counter')), 80);
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <h4 className="text-base font-black text-[#0b2545]">Equipo del comercio</h4>
        <button type="button" onClick={onClose} className="w-7 h-7 rounded-full bg-[#eff3ff] flex items-center justify-center cursor-pointer">
          <X size={16} />
        </button>
      </div>

      {/* v3.8 · Acceso directo a Caja en Vivo multi-celular (disponible en todos los planes) */}
      <div className="p-3 rounded-2xl bg-emerald-50 border border-emerald-200 flex items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="text-xs font-black text-emerald-950">Caja en Vivo para tu cajero</p>
          <p className="text-[10.5px] text-emerald-800 leading-snug">
            Comparte un enlace/QR para que tu cajero confirme Yapes en su celular sin ver tus saldos.
          </p>
        </div>
        <button
          type="button"
          onClick={openCounterLive}
          className="px-3 py-2 rounded-xl bg-emerald-600 text-white text-[11px] font-black shrink-0 inline-flex items-center gap-1 cursor-pointer"
        >
          <QrIcon size={13} /> Abrir
        </button>
      </div>

      {!teamData?.can_invite ? (
        <div className="p-3.5 rounded-2xl bg-amber-50 border border-amber-200 text-xs text-amber-900 space-y-2">
          <p className="font-bold">Multiusuario completo en Plan Pro (S/ 129 + IGV/mes)</p>
          <p>Con el Plan Pro puedes invitar hasta 5 usuarios (Administrador, Cajero o Consulta) y usar cobranza masiva CSV.</p>
          {onOpenProducts && (
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenProducts();
              }}
              className="w-full h-9 rounded-full bg-[#1a3bb0] text-white font-bold cursor-pointer"
            >
              Ver Plan Pro en Mis productos
            </button>
          )}
        </div>
      ) : (
        <>
          <p className="text-[11px] text-[#4a5f7e]">
            Usuarios activos: <strong>{teamData.members.length} / {teamData.max_users}</strong>
          </p>
          <div className="space-y-1.5">
            {teamData.members.map((m) => (
              <div key={m.id} className="p-2.5 rounded-xl bg-[#eff3ff] flex items-center justify-between gap-2 text-xs">
                <div>
                  <p className="font-bold text-[#0b2545]">{m.full_name} · <span className="text-[#1a3bb0]">{m.role}</span></p>
                  <p className="text-[10px] text-[#4a5f7e]">{m.phone}</p>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      await v2Api.removeTeamMember(m.id);
                      onTeamUpdated(await v2Api.getTeam());
                      showToast('Usuario retirado.', 'info');
                    } catch (e: any) {
                      showToast(e?.message || 'No pudimos retirar al colaborador.', 'error');
                    } finally {
                      setBusy(false);
                    }
                  }}
                  className="text-[10px] font-bold text-red-600 px-2 py-1 cursor-pointer disabled:opacity-50"
                >
                  Quitar
                </button>
              </div>
            ))}
          </div>
          {teamData.members.length < teamData.max_users && (
            <div className="space-y-2 pt-2 border-t border-[#e7eefe]">
              <input
                value={newMemberName}
                onChange={(e) => setNewMemberName(e.target.value)}
                placeholder="Nombre del colaborador"
                className="w-full h-10 px-3 rounded-xl border border-[#c5cfe8] text-xs"
              />
              <div className="grid grid-cols-2 gap-2">
                <input
                  value={newMemberPhone}
                  onChange={(e) => setNewMemberPhone(e.target.value.replace(/\D/g, '').slice(0, 9))}
                  placeholder="Celular (9 dígitos)"
                  className="h-10 px-3 rounded-xl border border-[#c5cfe8] text-xs"
                />
                <select
                  value={newMemberRole}
                  onChange={(e) => setNewMemberRole(e.target.value as 'ADMIN' | 'CASHIER' | 'VIEWER')}
                  className="h-10 px-2 rounded-xl border border-[#c5cfe8] text-xs bg-white font-semibold"
                >
                  <option value="CASHIER">Cajero</option>
                  <option value="ADMIN">Admin</option>
                  <option value="VIEWER">Solo lectura</option>
                </select>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await v2Api.addTeamMember({
                      full_name: newMemberName.trim(),
                      phone: newMemberPhone,
                      role: newMemberRole
                    });
                    setNewMemberName('');
                    setNewMemberPhone('');
                    onTeamUpdated(await v2Api.getTeam());
                    showToast('Colaborador agregado.');
                  } catch (e: any) {
                    showToast(e?.message || 'No pudimos agregar al colaborador.');
                  } finally {
                    setBusy(false);
                  }
                }}
                className="w-full h-10 rounded-full bg-[#1a3bb0] text-white text-xs font-bold cursor-pointer"
              >
                Invitar colaborador
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
};
