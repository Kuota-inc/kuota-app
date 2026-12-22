// Canal oficial de soporte. Se define al compilar con VITE_SUPPORT_WHATSAPP (solo dígitos con código de país,
// p. ej. 51999999999). Si no está configurado, deriva de forma segura al correo oficial hola@kuota.pro.
const RAW = (import.meta.env.VITE_SUPPORT_WHATSAPP as string | undefined) ?? '';
export const SUPPORT_WHATSAPP = RAW.replace(/\D/g, '');
export const SUPPORT_EMAIL = 'hola@kuota.pro';
export const hasSupportWhatsApp = SUPPORT_WHATSAPP.length >= 11;

/** Devuelve el número formateado (+51 9XX XXX XXX) o el correo oficial si WhatsApp no está configurado. */
export function supportDisplay(): string {
  const d = SUPPORT_WHATSAPP;
  if (!hasSupportWhatsApp) return SUPPORT_EMAIL;
  return d.length === 11 ? `+${d.slice(0, 2)} ${d.slice(2, 5)} ${d.slice(5, 8)} ${d.slice(8)}` : `+${d}`;
}

/** Enlace de soporte (WhatsApp oficial si está configurado; de lo contrario, correo pre-llenado). */
export function whatsappLink(message: string): string {
  if (!hasSupportWhatsApp) {
    return `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent('Soporte Kuota')}&body=${encodeURIComponent(message)}`;
  }
  return `https://wa.me/${SUPPORT_WHATSAPP}?text=${encodeURIComponent(message)}`;
}
