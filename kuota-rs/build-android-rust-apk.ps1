<#
.SYNOPSIS
  Compila el APK y AAB Release firmados de Kuota Android conservando 100 % la interfaz original pulida
  (`frontend/`, Apple Liquid Glass / DESIGN.md) conectada al backend 100 % Rust y al motor nativo Android JNI:
  1) Compila `kuota-android-jni` (.so nativo ARM64 + ARMv7 + x86_64) vía Android NDK r27c.
  2) Compila la interfaz original pulida `frontend/` (`npm run build:android` -> Vite + `cap sync android`)
     apuntando al backend 100 % Rust en Railway (`VITE_API_BASE`).
  3) Empaqueta `libkuota_android_jni.so` + interfaz original `frontend/dist` en APK + AAB Release firmados.
#>
param(
    [string]$ApiBaseUrl = "https://kuota-app-production.up.railway.app/api/v1",
    [string]$NdkPath = "C:\Users\josem\AppData\Local\Android\Sdk\ndk\27.2.12479018",
    [string]$OutputApk = "c:\Users\josem\OneDrive\Escritorio\Kuota Android\releases\Kuota-v5.24.0.apk",
    [string]$LegacyMirrorApk = "c:\Users\josem\OneDrive\Escritorio\Kuota Android\releases\Kuota-Rust-v5.24.0.apk",
    [string]$OutputAab = "c:\Users\josem\OneDrive\Escritorio\Kuota Android\releases\Kuota-v5.24.0.aab",
    [switch]$SkipFrontendBuild,
    [switch]$SkipAabBuild
)

$ErrorActionPreference = "Stop"
$RepoRoot = "c:\Users\josem\OneDrive\Escritorio\Kuota Android"
$RustDir = Join-Path $RepoRoot "kuota-rs"
$FrontendDir = Join-Path $RepoRoot "frontend"
$AndroidDir = Join-Path $FrontendDir "android"
$JniLibsDir = Join-Path $AndroidDir "app\src\main\jniLibs"

$ToolchainBin = Join-Path $NdkPath "toolchains\llvm\prebuilt\windows-x86_64\bin"
if (-not (Test-Path (Join-Path $ToolchainBin "aarch64-linux-android24-clang.cmd"))) {
    throw "No se encontró Android NDK en $ToolchainBin"
}

Write-Host "==> 1. Compilando librerías nativas Rust JNI (ARM64, ARMv7, x86_64)..." -ForegroundColor Cyan
$env:CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER = Join-Path $ToolchainBin "aarch64-linux-android24-clang.cmd"
$env:CARGO_TARGET_ARMV7_LINUX_ANDROIDEABI_LINKER = Join-Path $ToolchainBin "armv7a-linux-androideabi24-clang.cmd"
$env:CARGO_TARGET_X86_64_LINUX_ANDROID_LINKER = Join-Path $ToolchainBin "x86_64-linux-android24-clang.cmd"
$env:CC_aarch64_linux_android = $env:CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER
$env:CC_armv7_linux_androideabi = $env:CARGO_TARGET_ARMV7_LINUX_ANDROIDEABI_LINKER
$env:CC_x86_64_linux_android = $env:CARGO_TARGET_X86_64_LINUX_ANDROID_LINKER
$env:AR_aarch64_linux_android = Join-Path $ToolchainBin "llvm-ar.exe"
$env:AR_armv7_linux_androideabi = Join-Path $ToolchainBin "llvm-ar.exe"
$env:AR_x86_64_linux_android = Join-Path $ToolchainBin "llvm-ar.exe"

Push-Location $RustDir
try {
    $targets = @(
        @{ Rust = "aarch64-linux-android"; Abi = "arm64-v8a" },
        @{ Rust = "armv7-linux-androideabi"; Abi = "armeabi-v7a" },
        @{ Rust = "x86_64-linux-android"; Abi = "x86_64" }
    )
    foreach ($t in $targets) {
        Write-Host "   -> cargo build -p kuota-android-jni --target $($t.Rust) --release"
        cargo build -p kuota-android-jni --target $t.Rust --release
        if ($LASTEXITCODE -ne 0) { throw "Falló compilación JNI para $($t.Rust)" }
        $abiDir = Join-Path $JniLibsDir $t.Abi
        New-Item -ItemType Directory -Force -Path $abiDir | Out-Null
        $soSrc = Join-Path $RustDir "target\$($t.Rust)\release\libkuota_android_jni.so"
        Copy-Item $soSrc (Join-Path $abiDir "libkuota_android_jni.so") -Force
    }
} finally {
    Pop-Location
}

if (-not $SkipFrontendBuild) {
    Write-Host "==> 2. Compilando interfaz original pulida de Kuota (`frontend/`) apuntando a Rust ($ApiBaseUrl)..." -ForegroundColor Cyan
    Push-Location $FrontendDir
    try {
        $env:VITE_API_BASE = $ApiBaseUrl
        npm run build:android
        if ($LASTEXITCODE -ne 0) { throw "Falló npm run build:android" }
    } finally {
        Pop-Location
    }
}

Write-Host "==> 3. Empaquetando interfaz original + JNI Rust .so en APK y AAB Release firmados..." -ForegroundColor Cyan
Push-Location $AndroidDir
try {
    $env:JAVA_HOME = "C:\tools\jdk-21"
    $env:ANDROID_HOME = "C:\Users\josem\AppData\Local\Android\Sdk"
    if ($SkipAabBuild) {
        .\gradlew.bat assembleRelease --no-daemon
    } else {
        .\gradlew.bat assembleRelease bundleRelease --no-daemon
    }
    if ($LASTEXITCODE -ne 0) { throw "Gradle release build falló" }
} finally {
    Pop-Location
}

$builtApk = Join-Path $AndroidDir "app\build\outputs\apk\release\app-release.apk"
if (-not (Test-Path $builtApk)) {
    $builtApk = Join-Path $AndroidDir "app\build\outputs\apk\release\app-release-unsigned.apk"
}
if (-not (Test-Path $builtApk)) { throw "No se encontró el APK generado en app/build/outputs/apk/release" }

$outDir = Split-Path $OutputApk -Parent
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
Copy-Item $builtApk $OutputApk -Force
if ($LegacyMirrorApk -and ($LegacyMirrorApk -ne $OutputApk)) {
    Copy-Item $builtApk $LegacyMirrorApk -Force
}
Write-Host "==> APK generado exitosamente (UI original + Backend/JNI Rust): $OutputApk" -ForegroundColor Green

if (-not $SkipAabBuild) {
    $builtAab = Join-Path $AndroidDir "app\build\outputs\bundle\release\app-release.aab"
    if (Test-Path $builtAab) {
        $aabDir = Split-Path $OutputAab -Parent
        New-Item -ItemType Directory -Force -Path $aabDir | Out-Null
        Copy-Item $builtAab $OutputAab -Force
        Copy-Item $builtAab (Join-Path $aabDir "Kuota-Rust-v5.24.0.aab") -Force
        Write-Host "==> AAB (Google Play) generado exitosamente: $OutputAab" -ForegroundColor Green
    }
}
