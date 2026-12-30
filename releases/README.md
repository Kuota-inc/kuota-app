# Releases de Android (APK y AAB) — Kuota

Los binarios `.apk` y `.aab` firmados de Kuota (`pe.kuota.app`) se distribuyen mediante **GitHub Releases** (no dentro del historial de Git) para mantener el repositorio liviano y evitar binarios desactualizados.

- **Última versión actual:** **Kuota v5.25.0 (`versionCode 51`)** — Rediseño pantalla **Anotar gasto** (pad numérico céntimos, entrada mixta, categoría local, borrador 24 h), paridad 1:1 con Backend **100 % Rust** (`kuota-rs` en Railway), motor nativo **Android JNI** (`libkuota_android_jni.so` para `arm64-v8a`, `armeabi-v7a`, `x86_64`), interfaz original `DESIGN.md`, Kuota Lens IA v2 GS1 y Agentic Commerce Fase 1 ON.
- **Release oficial:** [`https://github.com/Kuota-inc/kuota-app/releases/tag/v5.25.0`](https://github.com/Kuota-inc/kuota-app/releases/tag/v5.25.0)
- **Huellas SHA-256 verificadas (`v5.25.0` · `versionCode 51`):**
  - `Kuota-v5.25.0.apk` (`9.31 MB`): `65c7aa2591eb29126d106503e5cb7a74eecbebb109fe32c611e9341b3dd995a4`
  - `Kuota-v5.25.0.aab` (`7.24 MB`, Google Play Store): `ca4461eeba481ca455a5a2e2847822c141b5baf1f3eabcd9a9cbe13eb627ecd1`
- **Compilación local firmada:** `cd frontend && npm run apk:release` (ver [docs/DESPLIEGUE.md](../docs/DESPLIEGUE.md#apk-y-aab-de-android-v5250--versioncode-51))
- **Descarga de todos los releases publicados:** `https://github.com/Kuota-inc/kuota-app/releases`
