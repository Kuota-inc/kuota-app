# Compila el frontend Leptos a WASM y genera los bindings en crates/kuota-web/dist/pkg
$ErrorActionPreference = 'Stop'
Push-Location $PSScriptRoot
try {
    cargo build -p kuota-web --target wasm32-unknown-unknown --release
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    New-Item -ItemType Directory -Path 'crates/kuota-web/dist/pkg' -Force | Out-Null
    wasm-bindgen --target web --no-typescript --out-dir crates/kuota-web/dist/pkg target/wasm32-unknown-unknown/release/kuota_web.wasm
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    Write-Host 'KUOTA_WEB_WASM_BUILT_OK'
} finally {
    Pop-Location
}
