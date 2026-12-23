---
trigger: always_on
---

# Política de Arquitectura Kuota: Backend & Motor Nativo 100 % Rust + Interfaces Originales Intactas

1. **Backend, lógica de negocio y criptografía 100 % Rust (`kuota-rs/`):** Toda la lógica de servidor, APIs (`/api/v1/*`, `/mcp`, webhooks, KYC, conciliación, agentes IA, VoIP CX, Archify), criptografía (`kuota-crypto`), validadores (`kuota-core`) y motor nativo Android (`kuota-android-jni` → `libkuota_android_jni.so`) viven exclusivamente en **Rust** dentro de `kuota-rs/`.
2. **Prohibido reemplazar o degradar las interfaces originales de Kuota:** El frontend pulido de **Kuota App** (`frontend/src/`, diseño Apple Liquid Glass / `docs/DESIGN.md`, Welcome, Login YapePinPad, Home v2, Ventas, Cobrar, Agente, Cuenta, Comprador, Kuota Lens IA) y los portales visuales existentes (`kuota-studio`, `kuota-office`, `kuota-growth`, `kuota-contenido`, `kuota-cx`, `kuota.pro`) **NO se reemplazan** por prototipos reducidos ni pestañas de depuración. El APK/AAB de Android y la web de producción sirven la interfaz pulida original conectada al backend 100 % Rust (`https://kuota-app-production.up.railway.app/api/v1`).
3. **Android (`pe.kuota.app`):** La lógica nativa pesada (validador Yape/Plin, GS1 GTIN, RUC, DNI, CCI, PIN, AES-256-GCM, HMAC) corre en `crates/kuota-android-jni` (`libkuota_android_jni.so`), manteniendo en `frontend/android` el cascarón mínimo del SO Android (`NotificationListenerService`, biometría, Play Integrity, `KuotaRustBridge.kt`, `KuotaRustPlugin.kt`).
4. **Seguridad:** Mantener `#![forbid(unsafe_code)]` en `kuota-core`, `kuota-crypto`, `kuota-server` y `kuota-web`, aislando el mínimo FFI exclusivamente en `kuota-android-jni`.
