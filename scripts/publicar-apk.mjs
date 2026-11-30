#!/usr/bin/env node
// Kuota — compila, audita y deja listo el APK de release en un solo paso (Windows, macOS o Linux).
//   node scripts/publicar-apk.mjs            compila + audita + copia a releases/Kuota.apk + actualiza releases/README.md
//   node scripts/publicar-apk.mjs --subir    además lo sube al release v0.1.0-pitch (necesita `gh` con sesión)
// Reutiliza `npm run apk:release` y `security-tests/apk-audit.mjs`: aquí no se repite ninguna de sus reglas.
// Requisitos: JDK 21, Android SDK, frontend/android/keystore.properties y frontend/.env.android (ver docs/DESPLIEGUE.md).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'frontend/android/app/build/outputs/apk/release/app-release.apk');
const DEST = path.join(ROOT, 'releases/Kuota.apk');
const README = path.join(ROOT, 'releases/README.md');
const win = process.platform === 'win32';

const run = (cmd, args, cwd = ROOT) => execFileSync(cmd, args, { cwd, stdio: 'inherit', shell: win });
const out = (cmd, args) => execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8', shell: win }).trim();
const fail = (msg) => {
  console.error(`\n✖ ${msg}`);
  process.exit(1);
};

for (const [file, hint] of [
  ['frontend/android/keystore.properties', 'cópialo de keystore.properties.example y completa ruta y contraseñas del .jks'],
  ['frontend/.env.android', 'créalo con VITE_API_BASE=https://<dominio>/api/v1']
]) {
  if (!fs.existsSync(path.join(ROOT, file))) fail(`Falta ${file}: ${hint}.`);
}
if (out('git', ['status', '--porcelain', '--', 'frontend', 'backend', 'releases/README.md'])) {
  fail('Hay cambios sin guardar en git: haz commit antes, para que el commit del README sea el real.');
}

console.log('→ Compilando APK firmado…');
run('npm', ['--prefix', 'frontend', 'ci']);
run('npm', ['run', 'apk:release']);
if (!fs.existsSync(SRC)) fail('La compilación terminó sin generar app-release.apk.');

console.log('\n→ Auditando…');
run('node', ['security-tests/apk-audit.mjs', SRC]);

fs.copyFileSync(SRC, DEST);
const bytes = fs.readFileSync(DEST);
const sha = createHash('sha256').update(bytes).digest('hex');
const commit = out('git', ['rev-parse', '--short', 'HEAD']);
const branch = out('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
const gradle = fs.readFileSync(path.join(ROOT, 'frontend/android/app/build.gradle'), 'utf8');
const versionName = /versionName\s+"([^"]+)"/.exec(gradle)?.[1] ?? '?';
const versionCode = /versionCode\s+(\d+)/.exec(gradle)?.[1] ?? '?';

const readme = fs
  .readFileSync(README, 'utf8')
  .replace(/- Código fuente: .*/, `- Código fuente: commit \`${commit}\` (rama \`${branch}\`). Versión ${versionName} (versionCode ${versionCode}).`)
  .replace(/- SHA-256: .*/, `- SHA-256: \`${sha}\``)
  .replace(/- Tamaño: .*/, `- Tamaño: ${bytes.length} bytes`);
fs.writeFileSync(README, readme);

console.log(`\n✔ releases/Kuota.apk listo — v${versionName} (${versionCode}), ${bytes.length} bytes`);
console.log(`  SHA-256 ${sha}`);

if (process.argv.includes('--subir')) {
  // El release del QR guarda el archivo como kuota.apk (minúsculas).
  const upload = path.join(ROOT, 'releases/kuota.apk');
  fs.copyFileSync(DEST, upload);
  try {
    run('gh', ['release', 'upload', 'v0.1.0-pitch', upload, '--clobber']);
  } finally {
    fs.rmSync(upload, { force: true });
  }
  console.log('✔ Subido al release v0.1.0-pitch');
} else {
  console.log('  Para subirlo al release del QR: node scripts/publicar-apk.mjs --subir');
}
console.log('  Después: git add releases && git commit y push (el README ya trae el SHA nuevo).');
