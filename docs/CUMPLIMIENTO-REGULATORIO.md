# Kuota — Informe de cumplimiento regulatorio (Perú · v5.9.0)

Versión: 2026-12-13 (v5.9.0) · Jurisdicción: Perú · Basado en verificación normativa directa (*El Peruano*, SBS, BCRP, ANPD) y análisis del código real de Kuota.

> **Aviso importante.** Este documento es un análisis técnico-regulatorio de trabajo, **no constituye asesoría legal vinculante**. Varias conclusiones dependen de hechos societarios y contractuales pendientes (constitución S.A.C., contrato firmado con 360 Pay, decisión comercial sobre `aKuotas!`). Valide cada punto marcado como **[Validar con abogado]** con un abogado peruano especialista en regulación financiera, medios de pago y protección de datos antes de mover dinero real.

---

## 1. Resumen ejecutivo (actualizado 13 dic 2026)

**Estado operativo real:** La plataforma tecnológica, la app Android (`v5.8.0`, `versionCode 35`) y los portales están desplegados, pero **los cobros con tarjeta (360 Pay) operan en modo simulado (`KUOTA_SANDBOX=1`) y NO mueven dinero real**. El módulo de crédito **`aKuotas!`** está en **pre-lanzamiento / Fase 2** (no otorga préstamos reales).

| # | Conclusión | Prioridad |
|---|---|---|
| 1 | **Constitución `KUOTA S.A.C.`, RUC y Cesión de IP:** La sociedad aún no está constituida. Sin S.A.C. + RUC + cesión de IP no pueden completarse el contrato productivo con 360 Pay, las páginas legales con datos fiscales reales ni conversaciones de inversión. | **P0 — Bloqueante** |
| 2 | **Reglamento del Servicio de Aceptación de Pagos — Circular BCRP 0026-2026** (El Peruano, 2 oct 2026; **vigencia 1 ene 2027**): Su **art. 3.2** califica como **"Aceptador de Pagos"** a quien contrata con comercios y gestiona la liquidación (exige cuenta recaudadora separada, conciliación diaria, conservación de registros por 5 años, contrato mínimo y aviso de 30 días para cambiar comisiones). **Definir con 360 Pay y abogado quién contrata con el comercio y quién liquida antes de apagar `KUOTA_SANDBOX=1`.** | **P0 — Crítica** |
| 3 | **Registro UIF-Perú (Res. SBS 650-2024) para `aKuotas!`:** Si Kuota presta con fondos propios sin captar dinero del público, requiere **inscripción previa gratuita ante la UIF-Perú**, **Oficial de Cumplimiento**, **SPLAFT** y **Hoja Resumen TCEA** antes de prestar S/ 1. **Hoy `aKuotas!` está suspendido comercialmente (Fase 2).** | **P0 — Antes de prestar** |
| 4 | **Capital mínimo SBS (Empresas de Créditos):** Si se captan fondos del público o de terceros para intermediación, se exige autorización SBS. Según **Circular SBS G-234-2026 (El Peruano, 7 oct 2026)**, el capital mínimo para **oct–dic 2026** es **S/ 1,534,000** *(trimestre anterior: S/ 1,498,700; descartar cualquier referencia obsoleta a S/ 1,446,800)*. | **Crítica (según modelo)** |
| 5 | **Dinero electrónico (Ley 29985):** Si Kuota mantiene saldos disponibles de comercios (`ledger_entries`) más allá de la liquidación directa desde 360 Pay, podría calificar como emisión de dinero electrónico (requiere licencia SBS). **[Validar con abogado y contrato 360 Pay.]** | **Alta** |
| 6 | **Páginas legales y dominios:** `kuota.pro/privacidad`, `/terminos`, `/libro-de-reclamaciones` y `kuota-studio.vercel.app/legal/*` responden **HTTP 200** (con redirecciones 301 en `kuota.pro` desde `/legal/*` y `/reclamaciones`), pero **aún no tienen razón social, RUC ni domicilio fiscal** hasta constituir la S.A.C. El dominio legado **`kuota.pe` no resuelve en DNS (`NXDOMAIN`)**; las referencias activas migraron a `kuota.pro`. | **P0 — Alta** |
| 7 | **Protección de datos (Ley 29733 + DS 016-2024-JUS + RM 0476-2025-JUS):** Encargados reales actualizados a **Vercel Inc., Supabase Inc., 360 Pay y Didit** *(reemplazando referencias legadas a Railway y Openpay)*. Pendientes: inscripción de bancos de datos ante ANPD tras RUC, Oficial de Datos (según aplicabilidad), flujo ARCO completo y plan de notificación de incidentes en **48 h**. | **Alta** |

---

## 2. Infraestructura y encargados reales (v5.9.0)

| Capa | Proveedor Real Vigente | Estado |
|---|---|---|
| Cómputo API / Web | **Vercel Fluid Compute** (`kuota-studio.vercel.app`, `kuota.pro`) | Producción |
| Base de datos | **PostgreSQL / Supabase** (Dual-Pool: `public` + `payments`) | Producción |
| Pasarela de pagos | **360 Pay** (`KUOTA_SANDBOX=1` — sin dinero real) | Sandbox / contrato pendiente |
| Verificación KYC | **Didit** (modo demo en sandbox; activar producción antes de dinero real) | Sandbox |

---

## 3. Circular BCRP 0026-2026 (Reglamento del Servicio de Aceptación de Pagos)

Publicada en *El Peruano* el **2 de octubre de 2026** (`https://busquedas.elperuano.pe/dispositivo/NL/2561268-1`), **vigente desde el 1 de enero de 2027**.

- **Art. 3.2 ("Aceptador de Pagos"):** aplica a quien contrata con comercios y gestiona la liquidación.
- **Obligaciones principales:** cuenta recaudadora segregada, conciliación diaria, conservación de registros por **5 años**, contrato mínimo con comercios y **aviso previo de 30 días** para cambiar comisiones.
- **Acción obligatoria antes de dinero real (`JUZ-128`):** sentarse con **360 Pay** y un abogado especialista en medios de pago para dejar por escrito quién contrata con el comercio, quién liquida y quién responde por contracargos/fraude.

---

## 4. Actividad crediticia (`aKuotas!`), tasas y transparencia

- **Código actual (`credit.routes.ts`):** interés plano **5.5 %** en 3 cuotas quincenales (**TEA ≈ 101.6 %**, debajo del tope referencial BCRP mayo–oct 2026 de 114.13 %; verificar actualización semestral vigente). `/credit/simulations` calcula y muestra TEA/TCEA real antes de confirmar.
- **Contradicción resuelta:** Se retiraron las menciones públicas a `"5 % flat bimestral"` y `"Plan Open S/ 99"` del Deck v4, Guion y Landing. **`aKuotas!` no se comercializa ni presta dinero real** hasta completar: (1) decisión de fundadores y tasa única con opinión legal sobre Ley 31143 / art. 214 CP, (2) constitución S.A.C., (3) inscripción previa UIF (Res. SBS 650-2024), (4) Oficial de Cumplimiento + SPLAFT (Res. SBS 789-2018), y (5) Hoja Resumen TCEA (`JUZ-108`).
- **Rutas alternativas:** Banking as a Service (**Res. SBS 01747-2026**) con entidad licenciada o Sandbox Regulatorio SBS (**Res. SBS 04142-2025**).

---

## 5. Matriz de brechas actualizada (al 13 de diciembre de 2026)

| # | Brecha | Norma | Linear | Prioridad |
|---|---|---|---|---|
| 1 | Constituir `KUOTA S.A.C.`, obtener RUC, firmar Pacto de Socios y Cesión de IP | Ley 26887 / D. Leg. 822 | `JUZ-127` | **P0 — Bloqueante** |
| 2 | Firmar contrato con **360 Pay** y definir rol **Aceptador de Pagos** | Circular BCRP 0026-2026 | `JUZ-128` | **P0 — Crítica** |
| 3 | Completar `KUOTA_COMPANY_*` / RUC reales en `kuota.pro` y backend; resolver `kuota.pe` | Ley 29733, 29571, 31435 | `JUZ-130` | **P0 — Crítica** |
| 4 | Apagar `KUOTA_SANDBOX=1`, activar **360 Pay** y **Didit KYC** reales | Pagos / PLA-FT | `JUZ-47` | **P0 — Antes de S/ 1** |
| 5 | Decidir `aKuotas!`: tasa única + Registro UIF + Oficial de Cumplimiento + SPLAFT + TCEA | Res. SBS 650-2024, 789-2018 | `JUZ-129`, `JUZ-108` | **P0 — Condicional** |
| 6 | Google Play Store: privacidad HTTP 200 con RUC + justificación y video `NotificationListenerService` + D-U-N-S | Políticas Google Play | `JUZ-60` | **P1 — Alta** |
| 7 | Inscribir bancos de datos ANPD, Oficial de Datos, plan de incidentes **48 h** y contratos con Vercel/Supabase/360 Pay/Didit | Ley 29733, DS 016-2024-JUS | `JUZ-130` | **P1 — Alta** |
| 8 | Registro de marca en **INDECOPI** (`Kuota`, `KuotaPay`, `Kuota Build`) | Decisión 486 | `JUZ-127` | **P2 — Media** |
| 9 | Cifrado de columnas PII (R12), OTP recuperación PIN, política de retención y pentest anual | Res. SBS 504-2021 (referente) | Backlog | **P2 — Media** |

---

## 6. Fuentes normativas verificadas

- **Circular SBS G-234-2026** (*El Peruano*, 7 oct 2026 — Empresas de Créditos oct–dic 2026 = **S/ 1,534,000**): https://busquedas.elperuano.pe/dispositivo/NL/2561697-1
- **Circular BCRP 0026-2026** (*El Peruano*, 2 oct 2026; vigencia 1 ene 2027 — Reglamento del Servicio de Aceptación de Pagos): https://busquedas.elperuano.pe/dispositivo/NL/2561268-1
- **Res. SBS 650-2024** (Registro UIF), **Res. SBS 789-2018** (SPLAFT), **Res. SBS 01747-2026** (BaaS), **Res. SBS 04142-2025** (Sandbox SBS), **Ley 29985** (Dinero Electrónico), **Ley 31143** (Tasas), **Ley 29733 + DS 016-2024-JUS + RM 0476-2025-JUS** (Datos Personales), **Ley 29571 + DS 011-2011-PCM + Ley 31435** (Consumidor y Libro de Reclamaciones), **Res. SBS 504-2021** (Ciberseguridad).
