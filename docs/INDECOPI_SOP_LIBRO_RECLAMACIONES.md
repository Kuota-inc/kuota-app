# SOP Operativo — Libro de Reclamaciones (Indecopi), Soporte 5K y Cumplimiento BCRP/SBS

## 1. Libro de Reclamaciones Virtual (Indecopi · Plazo Legal Improrrogable: 15 Días Hábiles)
> **Base legal:** Ley N.° 29571 (Código de Protección y Defensa del Consumidor) y D.S. N.° 101-2022-PCM (plazo único de **15 días hábiles improrrogables**, sin ampliación).

### Flujo operativo diario
1. **Recepción automática:** Cada hoja registrada en `https://kuota.pro/reclamaciones` o desde la app guarda correlativo único en `public.complaints`, envía copia inmediata al consumidor (vía `RESEND_API_KEY`) y alerta a `KUOTA_COMPLAINTS_EMAIL` (`reclamos@kuota.pro`).
2. **Control diario (9:00 AM Lima):** El responsable de Operaciones revisa el digest automático de vencimientos (`complaintsDigest()` en el cron diario) y el panel `/ops` filtrando hojas en estado `OPEN`.
3. **SLA internos de Kuota (para nunca acercarse al día 15):**
   - **Día 1 hábil:** Acuse de revisión y clasificación (`COBRO_360PAY`, `ABONO_48H`, `APP_YAPE_LISTENER`, `AGENTE_IA`, `SUSCRIPCION`, `PRIVACIDAD_ARCO`).
   - **Día 3–5 hábil:** Investigación técnica en `/ops` + validación con 360 Pay si involucra liquidación.
   - **Máximo Día 10 hábil:** Registro formal de respuesta en Kuota `/ops` (dispara envío de constancia por correo con fecha/hora y actualiza estado a `RESPONDED`).
4. **Conservación obligatoria:** Mantener respaldo inmutable de todas las hojas y respuestas durante **mínimo 2 años**.

### Plantilla estándar de respuesta formal
```text
Estimado(a) [Nombre del Consumidor],

En relación con su Hoja de Reclamación N.° [CÓDIGO], registrada el [FECHA], le informamos que tras revisar el detalle de su caso en nuestros registros operativos:

1. Hechos verificados: [Detalle objetivo con fechas, ID de operación o captura verificada].
2. Acción / Solución adoptada: [Resolución concreta, devolución, ajuste técnico o aclaración contractual].
3. Canales adicionales: Si requiere seguimiento adicional, puede escribirnos a soporte@kuota.pro citando su código [CÓDIGO].

Atentamente,
Área de Atención al Cliente y Cumplimiento — Kuota Perú S.A.C.
```

---

## 2. Soporte Masivo para 5,000 Comercios (Top 4 Incidencias de Campo)

| Incidencia esperada (60–80 % de tickets) | Causa real | Respuesta / Guion en 60 segundos |
|---|---|---|
| **No detecta pagos Yape/Plin en Xiaomi, Honor, Samsung o Realme** | Ahorro de batería agresivo o permiso `NotificationListener` revocado | 1) Instalar desde **Google Play Store** (evita bloqueo "Ajustes restringidos" Android 13–15). 2) En app Kuota → *Mostrador → Proteger en segundo plano* → activar "Sin restricciones" de batería y auto-inicio. |
| **¿Cuándo cae mi dinero de cobro con tarjeta / link 360 Pay?** | Ventana de liquidación 360 Pay (`48 h`) | Verificar estado en *Ventas → Liquidaciones*. Confirmar que el CCI registrado coincida con el RUC/DNI del comercio y que no esté en ventana de enfriamiento de 24 h por cambio de cuenta. |
| **No llega el código OTP de 6 dígitos** | Meta WhatsApp restringido / número sin WhatsApp | El backend reintenta automáticamente vía **Twilio SMS** (respaldo). Verificar que el número peruano tenga 9 dígitos empezando en `9` y cobertura SMS. |
| **Mi boleta dice "Comprobante interno"** | Comercio aún no conecta su token OSE (Nubefact) | Ir a *Cuenta → Facturación (`PUT /api/v1/merchants/me/billing`)*, ingresar URL HTTPS + Token API de su cuenta Nubefact y serie (`B001`/`F001`). Kuota la cifra con AES-256-GCM y timbra directo en SUNAT. |

---

## 3. Semáforo Regulatorio Perú (BCRP & SBS/UIF)

1. **Circular BCRP N.° 0026-2026 (Aceptadores de Pagos — vigencia 1 ene 2027):**
   - Confirmar por escrito con **360 Pay** que 360 Pay actúa como entidad procesadora/liquidadora registrada y que Kuota opera bajo modelo de **cero custodia de fondos** (los abonos van directamente desde 360 Pay al CCI del comercio).
   - Revisar antes de octubre 2026 con estudio legal fintech si Kuota requiere inscripción propia como Proveedor Tecnológico / Sub-aceptador ante el BCRP.
2. **Crédito / BNPL (`aKuotas!`) — Bloqueo Preventivo SBS/UIF:**
   - **NO habilitar desembolsos ni líneas de crédito propias** hasta contar con:
     1. Inscripción en el **Registro de Empresas de Préstamos y/o Empeño** (Resolución SBS N.° 650-2024).
     2. Designación de **Oficial de Cumplimiento** ante la UIF-Perú y Manual SPLAFT.
     3. Contrato de financiamiento/fondeo o convenio con entidad supervisada (Caja/Financiera/Banco) si se opera como originador.
