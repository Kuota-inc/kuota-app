# Esquema, Migraciones y Auditoría RLS — Kuota Android

> **Base de auditoría:** rama `stream/0-fase0-inventario`, commit `998313e` (`[S0] Kuota Modo Lanzamiento (frentes 1-6) + OTP honesto en Rust (#70)`).  
> **Modo:** solo lectura sobre código y SQL exactos (grafo MCP omitido por estar desactualizado al `2026-12-12`). No se ejecutaron `npm` ni `cargo`.

---

## 1. Resumen Ejecutivo

| Métrica | `backend/migrations/` (Express) | `kuota-rs/migrations/` (Rust) | Combinado / Notas |
| :--- | :---: | :---: | :--- |
| **Archivos SQL** | **69** | **70** | 70 números únicos (`0001`–`0069`, `0160`) |
| **Archivos byte-a-byte idénticos** | 67 | 67 | `0001`–`0064`, `0066`, `0068`, `0069` |
| **Colisiones de numeración** | `0065` | `0065` | **Archivos totalmente distintos** en el mismo número |
| **Faltantes** | `0067` | — | `0067` en Rust es equivalente SQL de `0065` en Express |
| **Diferencias de contenido en igual nombre** | `0160` (4,824 B) | `0160` (4,230 B) | **SQL idéntico**; difieren solo comentarios |
| **Huecos / rangos libres** | `0067`, `0070`–`0159` | `0070`–`0159` | `0160` ocupada; `0161+` libre |
| **Esquemas PostgreSQL** | 2 (`public`, `payments`) | 2 (`public`, `payments`) | `payments` creado en `0002_payments.sql` |
| **Sentencias `CREATE TABLE`** | **139** | **140** | + `public.schema_migrations` creada en runtime |
| **Vistas / Vistas materializadas** | **0** | **0** | — |
| **Sentencias `DROP TABLE`** | **0** | **0** | — |
| **Tablas en código sin migración** | **0** | **0** | 1,423 refs en `backend/src/**`; 31 `sqlx::query` en `kuota-server` |
| **PostgreSQL Row Level Security (RLS)** | **0** (inexistente) | **0** (inexistente) | Ningún `ENABLE/FORCE ROW LEVEL SECURITY` ni `CREATE POLICY` |
| **Roles creados en SQL** | 2 (`kuota_core_rw`, `kuota_payments_rw`) | 2 (mismos) | `kuota_app` (`0062`) no existe; `kuota_payments_app` no existe en migraciones ni código |

**Hallazgos críticos inmediatos:**
1. **Colisión en `0065`:** `backend/migrations/0065_v5_25_expense_tags_note.sql` ≠ `kuota-rs/migrations/0065_v5_24_rust_ecosystem_state.sql` (`public.kuota_rust_documents`). Si Rust arranca apuntando a `backend/migrations/` (default local en `config.rs:159` y `kuota-rs/docker-compose.yml:13,40`), la tabla `public.kuota_rust_documents` nunca se crea.
2. **Split-brain de esquema en 5 tablas sin prefijo post-`0002`:** `openpay_webhook_events` (`0007`), `refresh_tokens` (`0022`), `didit_session_log` (`0025`), `biometric_keys` y `biometric_challenges` (`0027`) caen en **`payments`** bajo Express (`search_path=payments,public`), pero caen en **`public`** bajo Rust (no fija `search_path`) o bajo `docker-entrypoint-initdb.d`.
3. **Duplicidad real de `didit_session_log` y ruptura de aislamiento (`0047` vs `0068`):** `0025` crea `didit_session_log` (en `payments` bajo Express); `0047` documenta el cierre bidireccional moviendo su uso a `paymentsDb`/`kuota_payments_rw`. Luego `0068` crea **`public.didit_session_log`** y otorga `SELECT, INSERT` a `kuota_core_rw`, habilitando contadores diarios divergentes entre Express y Rust.
4. **Cero RLS en toda la base de datos (FND-02):** el aislamiento multi-comercio depende 100 % de filtros `WHERE merchant_id = ...` en aplicación.
5. **Migrador Rust (`db.rs`) no atómico:** `apply_migrations` corre en segundo plano (`tokio::spawn` en `state.rs:129`), sin transacción por archivo, sin advisory lock, sin validar `checksum` ante cambios, y traga errores SQL con `tracing::warn!` + `continue`.
6. **`0160` en Rust es solo DDL:** `kuota-rs/crates/kuota-server/src` no referencia `otp_send_log`, `usage_counters`, `identity_level` ni `is_internal` todavía.

---

## 2. Comparativa Completa de Migraciones (`0001`–`0160`)

Todos los archivos entre `0001`–`0064`, `0066`, `0068` y `0069` tienen **nombre, tamaño en bytes y SHA-256 idénticos** entre `backend/migrations/` y `kuota-rs/migrations/`.

| # | Rust (`kuota-rs/migrations/`) | Express (`backend/migrations/`) | Estado / Diferencia |
| :--- | :--- | :--- | :--- |
| 0001 | `0001_core.sql` | `0001_core.sql` | Idéntico (8,524 B · `13453209AD56`) · 22 tablas sin prefijo (caen en `public`) |
| 0002 | `0002_payments.sql` | `0002_payments.sql` | Idéntico (9,004 B · `225A66D544C1`) · esquema `payments` + 21 tablas + triggers |
| 0003 | `0003_roles.sql` | `0003_roles.sql` | Idéntico (2,721 B · `4CF4749F7DE0`) · roles `kuota_core_rw`, `kuota_payments_rw` |
| 0004 | `0004_pay360_coupons.sql` | `0004_pay360_coupons.sql` | Idéntico (927 B · `2E80744DA809`) · `payments.pay360_customers` |
| 0005 | `0005_kyc_didit.sql` | `0005_kyc_didit.sql` | Idéntico (937 B · `EB4767937D95`) · `public.kyc_webhook_events` |
| 0006 | `0006_provider_settlement.sql` | `0006_provider_settlement.sql` | Idéntico (214 B · `77F58438B7FE`) · ALTER `provider_profiles` |
| 0007 | `0007_openpay.sql` | `0007_openpay.sql` | Idéntico (641 B · `BCB2A5DDDF63`) · **`openpay_webhook_events` sin prefijo** |
| 0008 | `0008_scoring_level1.sql` | `0008_scoring_level1.sql` | Idéntico (383 B · `491C9353D841`) · ALTER `credit_scores` |
| 0009 | `0009_provider_access.sql` | `0009_provider_access.sql` | Idéntico (177 B · `812E41647FFE`) · ALTER `public.provider_profiles` |
| 0010 | `0010_identity_token.sql` | `0010_identity_token.sql` | Idéntico (295 B · `4C64F06FD832`) · ALTER `payments.merchant_devices` |
| 0011 | `0011_complaints.sql` | `0011_complaints.sql` | Idéntico (812 B · `BA5467176A97`) · `public.complaints` |
| 0012 | `0012_provider_login.sql` | `0012_provider_login.sql` | Idéntico (358 B · `711A77F0DCEC`) · ALTER `public.provider_profiles` |
| 0013 | `0013_plans.sql` | `0013_plans.sql` | Idéntico (371 B · `523DB233E909`) · ALTER `public.merchant_profiles` |
| 0014 | `0014_profiles.sql` | `0014_profiles.sql` | Idéntico (532 B · `2FBCD1417EB5`) · ALTER `public.merchant_profiles` |
| 0015 | `0015_ruc_review.sql` | `0015_ruc_review.sql` | Idéntico (384 B · `FD579F403E65`) · ALTER `public.merchant_profiles` |
| 0016 | `0016_identity_doc_type.sql` | `0016_identity_doc_type.sql` | Idéntico (296 B · `8AF5770E3CB2`) · ALTER `public.merchant_profiles` |
| 0017 | `0017_provider_rep_doc_type.sql` | `0017_provider_rep_doc_type.sql` | Idéntico (197 B · `2E25024F07C6`) · ALTER `public.provider_profiles` |
| 0018 | `0018_remove_demo_promotions.sql` | `0018_remove_demo_promotions.sql` | Idéntico (377 B · `A15EE99CE3A6`) · DELETE `promo_01..03` de `public.promotions` |
| 0019 | `0019_merchant_avatars.sql` | `0019_merchant_avatars.sql` | Idéntico (550 B · `485A112BB984`) · `public.merchant_avatars` |
| 0020 | `0020_provider_avatars.sql` | `0020_provider_avatars.sql` | Idéntico (451 B · `AD64428377D3`) · `public.provider_avatars` |
| 0021 | `0021_provider_qr_code.sql` | `0021_provider_qr_code.sql` | Idéntico (152 B · `0CB6ED7FFFA1`) · ALTER `provider_profiles` |
| 0022 | `0022_refresh_tokens.sql` | `0022_refresh_tokens.sql` | Idéntico (1,000 B · `5B7C734FAEA1`) · **`refresh_tokens` sin prefijo** |
| 0023 | `0023_purchase_idempotency.sql` | `0023_purchase_idempotency.sql` | Idéntico (302 B · `9EC7F14C8351`) · ALTER `credit_purchases` |
| 0024 | `0024_purchase_tea.sql` | `0024_purchase_tea.sql` | Idéntico (263 B · `E4F68DE6C68A`) · ALTER `credit_purchases` |
| 0025 | `0025_didit_session_log.sql` | `0025_didit_session_log.sql` | Idéntico (583 B · `7DB791EFF448`) · **`didit_session_log` sin prefijo** |
| 0026 | `0026_provider_token_expiry.sql` | `0026_provider_token_expiry.sql` | Idéntico (245 B · `81253E58336E`) · ALTER `public.provider_profiles` |
| 0027 | `0027_biometric_keys.sql` | `0027_biometric_keys.sql` | Idéntico (918 B · `26B69DF60A7B`) · **`biometric_keys`, `biometric_challenges` sin prefijo** |
| 0028 | `0028_audit_hmac.sql` | `0028_audit_hmac.sql` | Idéntico (1,042 B · `F27598585830`) · `payments.audit_anchors` + HMAC cols |
| 0029 | `0029_rate_limit_shared.sql` | `0029_rate_limit_shared.sql` | Idéntico (358 B · `0CC36E719EEE`) · `payments.rate_limit_buckets` |
| 0030 | `0030_link_settlement.sql` | `0030_link_settlement.sql` | Idéntico (315 B · `7569A1D8E9A4`) · ALTER `payments.payment_links` |
| 0031 | `0031_security_p1.sql` | `0031_security_p1.sql` | Idéntico (2,484 B · `CC7CF8A35498`) · P1-8, F11, P0-7 + grants `kuota_payments_rw` |
| 0032 | `0032_v2_commerce_agent_buyer.sql` | `0032_v2_commerce_agent_buyer.sql` | Idéntico (12,276 B · `C93EDAB6F667`) · 11 tablas `public.*` |
| 0033 | `0033_v2_1_pos_pro_ops.sql` | `0033_v2_1_pos_pro_ops.sql` | Idéntico (5,259 B · `9121B78109E1`) · 7 tablas `public.*` |
| 0034 | `0034_v2_2_integrations_ops.sql` | `0034_v2_2_integrations_ops.sql` | Idéntico (2,180 B · `B847035AB708`) · `public.payout_events` |
| 0035 | `0035_v2_3_security_hardening.sql` | `0035_v2_3_security_hardening.sql` | Idéntico (1,860 B · `E83D0C0F376B`) · `public.whatsapp_webhook_events` + REVOKE `buyer_profiles` |
| 0036 | `0036_v3_agentic_bnpl_cashback_network.sql` | `0036_v3_agentic_bnpl_cashback_network.sql` | Idéntico (8,656 B · `CF18302C8014`) · 10 tablas `public.*` |
| 0037 | `0037_v3_1_meta_whatsapp_yape_biometrics.sql` | `0037_v3_1_meta_whatsapp_yape_biometrics.sql` | Idéntico (1,178 B · `8D5FFFA0EAE5`) · ALTER `agent_configs`, `agent_messages` |
| 0038 | `0038_v3_2_agentic_commerce_actprd.sql` | `0038_v3_2_agentic_commerce_actprd.sql` | Idéntico (13,111 B · `A9593D7B4F91`) · 9 tablas `public.*` |
| 0039 | `0039_v3_4_openwa_gateway.sql` | `0039_v3_4_openwa_gateway.sql` | Idéntico (1,403 B · `1A8C543D2014`) · ALTER `agent_configs`, `agent_conversations` |
| 0040 | `0040_v3_5_ai_agent_and_avatars.sql` | `0040_v3_5_ai_agent_and_avatars.sql` | Idéntico (3,205 B · `DBDA98085623`) · `public.buyer_avatars` |
| 0041 | `0041_v3_6_push_tokens_and_daily_close.sql` | `0041_v3_6_push_tokens_and_daily_close.sql` | Idéntico (1,358 B · `FD73272A3025`) · 2 tablas `public.*` |
| 0042 | `0042_v3_8_cashier_live_and_indexes.sql` | `0042_v3_8_cashier_live_and_indexes.sql` | Idéntico (1,003 B · `EA611F81189C`) · `public.cashier_access_tokens` |
| 0043 | `0043_v3_9_fiado_and_expenses.sql` | `0043_v3_9_fiado_and_expenses.sql` | Idéntico (2,382 B · `CDC7B43A5E66`) · 3 tablas `public.*` |
| 0044 | `0044_v4_0_goals_and_barcodes.sql` | `0044_v4_0_goals_and_barcodes.sql` | Idéntico (967 B · `AE84CC165BF6`) · `public.merchant_sales_goals` |
| 0045 | `0045_v4_7_server_error_events.sql` | `0045_v4_7_server_error_events.sql` | Idéntico (1,004 B · `86300A297361`) · `public.server_error_events` |
| 0046 | `0046_v4_7_role_grants_hardening.sql` | `0046_v4_7_role_grants_hardening.sql` | Idéntico (699 B · `6503070C8DF1`) · grant defensivo `openpay_webhook_events` (`to_regclass`) |
| 0047 | `0047_v4_7_didit_session_log_grant.sql` | `0047_v4_7_didit_session_log_grant.sql` | Idéntico (775 B · `703DAFA0B565`) · grant defensivo `didit_session_log` (`to_regclass`) |
| 0048 | `0048_v4_8_p0_scale_and_cashback.sql` | `0048_v4_8_p0_scale_and_cashback.sql` | Idéntico (3,163 B · `26D89CFF9ADF`) · ALTER `cashback_ledger` + grants |
| 0049 | `0049_v4_9_desktop_store_studio.sql` | `0049_v4_9_desktop_store_studio.sql` | Idéntico (3,335 B · `731650EBF7B9`) · `public.store_collections` |
| 0050 | `0050_v5_0_agentic_protocol_ap2.sql` | `0050_v5_0_agentic_protocol_ap2.sql` | Idéntico (3,960 B · `B7ABF0AD190F`) · 4 tablas `public.*` |
| 0051 | `0051_v5_1_resilience_outbox_and_merchant_mcp.sql` | `0051_v5_1_resilience_outbox_and_merchant_mcp.sql` | Idéntico (2,344 B · `62CA493B6D96`) · 3 tablas `public.*` |
| 0052 | `0052_v5_2_mcp_oauth21.sql` | `0052_v5_2_mcp_oauth21.sql` | Idéntico (2,065 B · `411495679655`) · 3 tablas `public.*` |
| 0053 | `0053_v5_3_product_media_and_mcp_audit.sql` | `0053_v5_3_product_media_and_mcp_audit.sql` | Idéntico (1,479 B · `B0012E878D40`) · 2 tablas `public.*` |
| 0054 | `0054_v5_4_semantic_search_and_reconciliation.sql` | `0054_v5_4_semantic_search_and_reconciliation.sql` | Idéntico (4,086 B · `095E1D7DFDD1`) · 3 tablas + `public.kuota_cosine_sim()` |
| 0055 | `0055_v5_5_voucher_vision_ocr.sql` | `0055_v5_5_voucher_vision_ocr.sql` | Idéntico (646 B · `147AA836CEB0`) · ALTER `public.payment_vouchers` |
| 0056 | `0056_v5_6_object_storage_media.sql` | `0056_v5_6_object_storage_media.sql` | Idéntico (667 B · `D4027D6399A5`) · ALTER `public.store_product_media` |
| 0057 | `0057_v5_8_pricing_and_pos_points.sql` | `0057_v5_8_pricing_and_pos_points.sql` | Idéntico (520 B · `328C93EE575D`) · ALTER `payments.payment_links`, `public.sales` |
| 0058 | `0058_v5_8_kuota_cx_calling.sql` | `0058_v5_8_kuota_cx_calling.sql` | Idéntico (11,004 B · `F4490D3375E6`) · 11 tablas `public.cx_*` |
| 0059 | `0059_v5_8_cx_enterprise_livekit.sql` | `0059_v5_8_cx_enterprise_livekit.sql` | Idéntico (912 B · `D2035EF32CFF`) · ALTER `public.cx_agents`, `public.cx_calls` |
| 0060 | `0060_v5_9_agentic_buyer_guardrails.sql` | `0060_v5_9_agentic_buyer_guardrails.sql` | Idéntico (1,116 B · `77E38B55BBBF`) · ALTER `buyer_budgets`, `store_orders`, `buyer_payment_mandates` |
| 0061 | `0061_v5_18_legal_consents_rnpdp.sql` | `0061_v5_18_legal_consents_rnpdp.sql` | Idéntico (1,069 B · `81835EA0A73D`) · `public.legal_consents` |
| 0062 | `0062_v5_19_product_knowledge_graph.sql` | `0062_v5_19_product_knowledge_graph.sql` | Idéntico (1,317 B · `EA179BB37A17`) · `public.global_product_gtins` (GRANT a rol inexistente `kuota_app`) |
| 0063 | `0063_v5_21_mcp_buyer_oauth.sql` | `0063_v5_21_mcp_buyer_oauth.sql` | Idéntico (1,315 B · `9D0600E1BB9B`) · ALTER `mcp_oauth_codes`, `mcp_oauth_refresh_tokens` |
| 0064 | `0064_v5_22_scale_5k_readiness.sql` | `0064_v5_22_scale_5k_readiness.sql` | Idéntico (2,259 B · `33C3121A6EE8`) · `public.reniec_identity_cache` + `ALTER ROLE kuota_payments_rw SET search_path` |
| **0065** | **`0065_v5_24_rust_ecosystem_state.sql`** (902 B · `CCC4042F4A12`) | **`0065_v5_25_expense_tags_note.sql`** (392 B · `D5710CE26B0B`) | **COLISIÓN DE NÚMERO Y CONTENIDO**: Rust crea `public.kuota_rust_documents`; Express altera `public.merchant_expenses` (`tags_json`, `note`) |
| 0066 | `0066_face_match.sql` | `0066_face_match.sql` | Idéntico (3,417 B · `76D04F881BAB`) · `public.face_verifications`, `public.face_usage_log` + ALTER `public.legal_consents` |
| **0067** | **`0067_v5_25_expense_tags_note.sql`** (391 B · `EA5606F0EFA3`) | *(falta)* | **SOLO EN RUST**: SQL idéntico al `0065_v5_25_expense_tags_note.sql` de Express (solo difiere comentario de cabecera) |
| 0068 | `0068_v5_25_kyc_hardening_and_biometric_consent.sql` | `0068_v5_25_kyc_hardening_and_biometric_consent.sql` | Idéntico (1,672 B · `61DBEC39748A`) · cabecera obsoleta `-- 0066`; crea **`public.didit_session_log`** + ALTER `legal_consents`, `kyc_requests` |
| 0069 | `0069_v5_25_kyc_face_evaluations.sql` | `0069_v5_25_kyc_face_evaluations.sql` | Idéntico (1,856 B · `0256FE2476DA`) · cabecera obsoleta `-- 0067`; crea `public.kyc_face_evaluations` |
| *0070–0159* | *(rango libre)* | *(rango libre)* | **90 números libres** |
| **0160** | **`0160_v5_26_launch_mode.sql`** (4,230 B · `1B77D3AD8846`) | **`0160_v5_26_launch_mode.sql`** (4,824 B · `F202463AB154`) | **HASH DISTINTO, SQL IDÉNTICO** (verificado excluyendo líneas de comentario `--`): solo varían comentarios |

---

## 3. Detalle de Diferencias y Rangos Reservados

- **Migración presente solo en Rust (por número):** `0067_v5_25_expense_tags_note.sql`, cuyo SQL ejecutable es **idéntico** a `backend/migrations/0065_v5_25_expense_tags_note.sql`.
- **Migración ausente en Express (por contenido):** `kuota-rs/migrations/0065_v5_24_rust_ecosystem_state.sql` (`public.kuota_rust_documents`). **No existe equivalente en `backend/migrations/`.**
- **Diferencia en `0160_v5_26_launch_mode.sql`:** hashes SHA-256 distintos (`1B77D3AD8846` vs `F202463AB154`), pero **sentencias SQL 100 % idénticas**. En Express es usada activamente; en Rust no hay aún referencias a sus objetos (`otp_send_log`, `usage_counters`, `identity_level`, `is_internal`).
- **Rangos de numeración:** `0001`–`0069` ocupados (colisión `0065`, hueco `0067` en Express); **`0070`–`0159` libres** para S1–S9; **`0160` ocupada** por Modo Lanzamiento; **`0161+` libre**.

### Objetos clave de `0160_v5_26_launch_mode.sql`
1. **`public.otp_send_log`**: `id TEXT PK`, `phone`, `ip`, `purpose`, `provider`, `delivered`, `simulated`, `error_code`, `cost_usd_micros BIGINT`, `created_at`; 3 índices. Grants: `kuota_core_rw` (`SELECT, INSERT, UPDATE`), `kuota_payments_rw` (`SELECT`).
2. **`identity_level SMALLINT NOT NULL DEFAULT 0`** en `public.merchant_profiles` y `public.provider_profiles` con `CHECK (identity_level IN (0, 1, 2))` y backfill desde `kyc_status`.
3. **`public.usage_counters`**: `PK (merchant_id, service, day)`, `service CHECK IN ('WHATSAPP', 'GEMINI', 'DIDIT', 'SMS')`, `count`, `cost_usd_micros BIGINT`, `alert_80_sent`, `updated_at`.
4. **`public.electronic_receipts.is_internal BOOLEAN NOT NULL DEFAULT FALSE`** + trigger `trg_electronic_receipts_internal` (`BEFORE INSERT OR UPDATE`).

---

## 4. Esquemas y Tablas por Dominio

### 4.1 Esquemas (`2`) y Metadatos
- **`public`**: 110 tablas en `backend/migrations` + 1 exclusiva Rust (`kuota_rust_documents`) = **111**.
- **`payments`**: creado en `0002_payments.sql` (24 tablas con prefijo explícito).
- **5 tablas sin prefijo post-`0002`** (`openpay_webhook_events`, `refresh_tokens`, `didit_session_log`, `biometric_keys`, `biometric_challenges`): caen en **`payments`** bajo Express o en **`public`** bajo Rust / `docker-entrypoint-initdb.d`.
- **`public.schema_migrations`**: creada en runtime por `migrate.ts` y `db.rs`.
- **Vistas:** 0. **Funciones:** `utc_now_text()`, `payments.forbid_change()`, `payments.payment_links_guard()`, `payments.audit_anchors_immutable()`, `public.kuota_cosine_sim()`, `public.mark_internal_electronic_receipt()`.

### 4.2 Esquema `payments` (24 explícitas + hasta 5 sin prefijo post-`0002`)
- **Pagos, links y ledger (9):** `payment_links`, `payments`, `ledger_entries`, `payment_events`, `payment_attempts`, `pay360_customers`, `webhook_events`, `reconciliation_runs`, `idempotency_keys`
- **Credenciales y sesiones (5):** `merchant_credentials`, `merchant_devices`, `merchant_sessions`, `step_up_grants`, `consent_records`
- **Riesgo, límites y auditoría (10):** `merchant_limit_settings`, `merchant_alerts`, `risk_rules`, `risk_lists`, `risk_decisions`, `risk_reviews`, `feature_flags`, `audit_log`, `audit_anchors`, `rate_limit_buckets`
- **Ambiguas sin prefijo post-`0002` (5):** `openpay_webhook_events`, `refresh_tokens`, `didit_session_log` *(duplicada en `public` por `0068`)*, `biometric_keys`, `biometric_challenges`

### 4.3 Esquema `public` (110 + 1 exclusiva Rust = 111)
- **Auth/Usuarios/Onboarding/Legal (10):** `users`, `onboarding_sessions`, `phone_otps`, `device_tokens`, `device_push_tokens`, `buyer_devices`, `device_integrity_checks`, `cashier_access_tokens`, `account_deletion_requests`, `legal_consents`
- **Perfiles/Proveedores/SUNAT (10):** `merchant_profiles`, `merchant_avatars`, `provider_profiles`, `provider_avatars`, `provider_locations`, `settlement_accounts`, `businesses`, `sunat_contribuyentes`, `buyer_profiles`, `buyer_avatars`
- **KYC/Biometría/Cuotas (10):** `kyc_requests`, `kyc_checks`, `kyc_webhook_events`, `reniec_identity_cache`, `face_verifications`, `face_usage_log`, `didit_session_log` *(explícita en `0068`)*, `kyc_face_evaluations`, `otp_send_log`, `usage_counters`
- **Catálogo/Tienda/Pedidos/GS1 (10):** `products`, `product_interests`, `merchant_stores`, `store_products`, `store_collections`, `store_product_media`, `store_product_embeddings`, `store_orders`, `delivery_methods`, `global_product_gtins`
- **Ventas/POS/Conciliación/ERP/Fiado/Gastos (14):** `sales`, `electronic_receipts`, `payment_reminders`, `payment_refunds`, `payment_disputes`, `payout_events`, `order_payments`, `order_refunds`, `bank_statement_entries`, `payment_vouchers`, `merchant_receivables`, `merchant_receivable_payments`, `merchant_expenses`, `merchant_sales_goals`
- **Crédito/BNPL/Wallets/Cashback/Red (14):** `credit_levels`, `credit_lines`, `credit_purchases`, `installments`, `credit_scores`, `score_events`, `promotions`, `bnpl_orders`, `buyer_wallets`, `buyer_wallet_txns`, `merchant_cashback_wallets`, `cashback_ledger`, `network_suppliers`, `merchant_subscriptions`
- **Agente IA/WhatsApp/AP2/MCP/OAuth 2.1 (22):** `agent_configs`, `agent_conversations`, `agent_messages`, `agent_payment_requests`, `whatsapp_webhook_events`, `buyer_agent_settings`, `buyer_agent_orders`, `buyer_budgets`, `buyer_agent_messages`, `buyer_agent_proposals`, `external_agents`, `agent_quotes`, `agent_checkout_sessions`, `buyer_mcp_connectors`, `buyer_payment_mandates`, `agentic_merchant_leads`, `mcp_tool_idempotency`, `merchant_mcp_connectors`, `mcp_oauth_clients`, `mcp_oauth_codes`, `mcp_oauth_refresh_tokens`, `merchant_mcp_activity`
- **Operaciones/Equipo/Notificaciones/Outbox (9):** `merchant_team_members`, `merchant_notifications`, `notification_preferences`, `workshop_reminders`, `daily_close_settings`, `listener_telemetry`, `complaints`, `server_error_events`, `async_outbox_jobs`
- **Kuota CX / Calling (11):** `cx_contact_lists`, `cx_list_imports`, `cx_contacts`, `cx_dnc_numbers`, `cx_scripts`, `cx_queues`, `cx_agents`, `cx_campaigns`, `cx_calls`, `cx_call_events`, `cx_callbacks`
- **Exclusiva Rust (1):** `kuota_rust_documents`

---

## 5. Tablas Referenciadas en Código sin Migración

**Resultado: 0 tablas huérfanas** (1,423 refs en `backend/src/**/*.ts`; 31 `sqlx::query*` en `kuota-server/src/db.rs` tocando 13 tablas).
- **Advertencias DDL en runtime:** `public.schema_migrations` (`migrate.ts:22`, `db.rs:51`); `public.legal_consents` (`legal.routes.ts:116`, columnas alineadas con `0061+0066+0068`).
- `public.kuota_rust_documents` tiene migración solo en `kuota-rs/migrations/0065_v5_24_rust_ecosystem_state.sql` (ausente en `backend/migrations/`).

---

## 6. Auditoría de RLS y Privilegios/Roles DB (FND-02, FND-06)

- **RLS (FND-02): NO EXISTE** (0 ocurrencias de `ROW LEVEL SECURITY`, `CREATE POLICY`, `current_setting('app.` ni `set_config('app.`).
- **Roles en `0003_roles.sql`:** `kuota_core_rw` y `kuota_payments_rw` (`NOLOGIN`).
- **Roles inexistentes referenciados:** `kuota_payments_app` (solo en docs/prompt desactualizado); `kuota_app` (`0062_v5_19_product_knowledge_graph.sql:30-31`, única tabla post-`0003` sin `GRANT` a `kuota_core_rw`/`kuota_payments_rw`).
- **Sin `ALTER DEFAULT PRIVILEGES`:** cada migración requiere `GRANT` explícito.
- **Brecha de aislamiento (`0047` vs `0068`):** `0068` crea `public.didit_session_log` y otorga `SELECT, INSERT` a `kuota_core_rw`, contradiciendo el cierre de `0047`.
- **FND-06 (`audit_log` / `audit_anchors`):** `audit_log` tiene `SELECT, INSERT` + triggers `BEFORE UPDATE OR DELETE` y `BEFORE TRUNCATE`; `payments.audit_anchors` tiene trigger `BEFORE UPDATE OR DELETE` pero **le falta `BEFORE TRUNCATE`**.

---

## 7. Carga y Orden de Migraciones

| Aspecto | Express (`backend/src/db/*`) | Rust (`kuota-rs/crates/kuota-server/src/*`) |
| :--- | :--- | :--- |
| **Driver** | `pg` / PGlite | `sqlx::PgPool` / `IN_MEMORY_SANDBOX` |
| **`search_path`** | Explícito `payments, public` | No configurado (default `public`) |
| **Dir por defecto** | `backend/migrations/` | `../backend/migrations` (`config.rs:159`) |
| **Dockerfiles / Compose** | `backend/migrations` | `Dockerfile.kuota-rust` copia `kuota-rs/migrations`; `kuota-rs/docker-compose.yml` monta `../backend/migrations` |
| **Atomicidad y lock** | `pg_advisory_xact_lock` + transacción por archivo | `tokio::spawn` en background, sin transacción ni advisory lock |
| **Checksum** | SHA-256 validado (aborta si cambió) | Calcula SHA-256 pero no compara |
| **Errores SQL** | `ROLLBACK` y aborta | `tracing::warn!` + `continue` |

---

## 8. Riesgos de Divergencia Express ↔ Rust

1. Colisión `0065`: si Rust apunta a `backend/migrations/`, `public.kuota_rust_documents` no existe y la persistencia JSONB falla silenciosamente.
2. Migrador Rust silencioso sin lock ni transacción puede dejar esquemas inconsistentes en cold start.
3. 5 tablas sin prefijo (`0007`, `0022`, `0025`, `0027`) cambian de esquema según qué backend migre primero; `didit_session_log` está duplicada entre `payments` y `public`.
4. `0160` tiene hashes distintos por comentarios y Rust aún no usa ninguno de sus objetos (B-04).
5. `global_product_gtins` carece de `GRANT` a `kuota_core_rw`, no existe RLS (FND-02) y `audit_anchors` carece de trigger `BEFORE TRUNCATE` (FND-06).
