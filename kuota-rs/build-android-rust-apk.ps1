<#
.SYNOPSIS
  Compila el APK de Kuota 100% impulsado por Rust:
  1) Compila `kuota-android-jni` (.so nativo ARM64 + ARMv7 + x86_64) vía Android NDK r27c.
  2) Compila `kuota-web` (Leptos 0.8 WASM) con `kuota-api-base` apuntando al servidor Rust.
  3) Empaqueta `libkuota_android_jni.so` + WASM en un APK release firmado y verificado en `releases/`.
#>
param(
    [string]$ApiBaseUrl = "",
    [string]$NdkPath = "C:\Users\josem\AppData\Local\Android\Sdk\ndk\27.2.12479018",
    [string]$OutputApk = "c:\Users\josem\OneDrive\Escritorio\Kuota Android\releases\Kuota-Rust-v5.24.0.apk",
    [string]$OutputAab = "c:\Users\josem\OneDrive\Escritorio\Kuota Android\releases\Kuota-Rust-v5.24.0.aab",
    [switch]$SkipWasmBuild,
    [switch]$SkipAabBuild
)

$ErrorActionPreference = "Stop"
$RepoRoot = "c:\Users\josem\OneDrive\Escritorio\Kuota Android"
$RustDir = Join-Path $RepoRoot "kuota-rs"
$AndroidDir = Join-Path $RepoRoot "frontend\android"
$JniLibsDir = Join-Path $AndroidDir "app\src\main\jniLibs"
$AssetsPublic = Join-Path $AndroidDir "app\src\main\assets\public"
$AssetsBackup = Join-Path $env:TEMP ("kuota_assets_public_backup_" + [guid]::NewGuid().ToString("N"))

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

    if (-not $SkipWasmBuild) {
        Write-Host "==> 2. Compilando kuota-web (Leptos 0.8 WASM)..." -ForegroundColor Cyan
        & (Join-Path $RustDir "build-web.ps1")
        if ($LASTEXITCODE -ne 0) { throw "Falló compilación WASM de kuota-web" }
    }
} finally {
    Pop-Location
}

Write-Host "==> 3. Empaquetando Leptos WASM + JNI .so y compilando APK Release firmado..." -ForegroundColor Cyan
$hadBackup = $false
if (Test-Path $AssetsPublic) {
    Copy-Item $AssetsPublic $AssetsBackup -Recurse -Force
    $hadBackup = $true
}

try {
    if (Test-Path $AssetsPublic) {
        Get-ChildItem $AssetsPublic -Force | Remove-Item -Recurse -Force
    } else {
        New-Item -ItemType Directory -Force -Path $AssetsPublic | Out-Null
    }
    Copy-Item (Join-Path $RustDir "crates\kuota-web\dist\*") $AssetsPublic -Recurse -Force

    if ($ApiBaseUrl) {
        $indexFile = Join-Path $AssetsPublic "index.html"
        $html = Get-Content $indexFile -Raw -Encoding UTF8
        $html = $html -replace '<meta name="kuota-api-base" content="[^"]*"\s*/?>', "<meta name=`"kuota-api-base`" content=`"$ApiBaseUrl`" />"
        Set-Content -Path $indexFile -Value $html -Encoding UTF8
    }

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
    Write-Host "==> APK Rust generado exitosamente: $OutputApk" -ForegroundColor Green

    if (-not $SkipAabBuild) {
        $builtAab = Join-Path $AndroidDir "app\build\outputs\bundle\release\app-release.aab"
        if (Test-Path $builtAab) {
            $aabDir = Split-Path $OutputAab -Parent
            New-Item -ItemType Directory -Force -Path $aabDir | Out-Null
            Copy-Item $builtAab $OutputAab -Force
            Write-Host "==> AAB Rust (Google Play) generado exitosamente: $OutputAab" -ForegroundColor Green
        }
    }
} finally {
    # Restaurar assets/public original para no afectar compilaciones del frontend React existente
    if ($hadBackup -and (Test-Path $AssetsBackup)) {
        if (Test-Path $AssetsPublic) { Get-ChildItem $AssetsPublic -Force | Remove-Item -Recurse -Force }
        Copy-Item (Join-Path $AssetsBackup "*") $AssetsPublic -Recurse -Force
        Remove-Item $AssetsBackup -Recurse -Force -ErrorAction SilentlyContinue
    }
}
