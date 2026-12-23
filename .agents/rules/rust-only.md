---
trigger: always_on
description: Política permanente del repositorio — todo desarrollo nuevo de Kuota se implementa 100 % en Rust dentro de kuota-rs/.
---

# Política 100 % Rust para Kuota (`kuota-rs/`)

1. **Lenguaje obligatorio:** Toda nueva funcionalidad, endpoint, vista web/WASM, herramienta de auditoría, agente IA, lógica de negocio o criptografía de **Kuota App, Kuota Studio, Kuota Office, Kuota Growth, Kuota Landing, Kuota Contenido, Kuota CX y Kuota Arch (Archify)** se escribe exclusivamente en **Rust** dentro del workspace `kuota-rs/`.
2. **Prohibido introducir nuevo código TypeScript/JavaScript/Python** para nuevas features del ecosistema (salvo parches críticos de emergencia en el respaldo legacy si el usuario los solicita explícitamente).
3. **Android (`pe.kuota.app`):** Toda la lógica de negocio, validadores (Yape/Plin, GS1 GTIN, RUC, DNI, CCI, PIN, vouchers), tarifas y criptografía viven en `crates/kuota-android-jni` (`libkuota_android_jni.so`), y toda la interfaz vive en `crates/kuota-web` (Leptos 0.8 WASM). En `frontend/android` solo se mantiene el cascarón mínimo obligatorio del sistema operativo Android (`NotificationListenerService`, biometría, Play Integrity y puente `KuotaRustBridge.kt` / `KuotaRustPlugin.kt`).
4. **Seguridad:** Mantener `#![forbid(unsafe_code)]` en `kuota-core`, `kuota-crypto`, `kuota-server` y `kuota-web`, aislando el mínimo FFI exclusivamente en `kuota-android-jni`.
