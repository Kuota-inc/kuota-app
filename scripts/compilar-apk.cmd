@echo off
rem Doble clic: trae la rama, compila el APK firmado, lo audita y deja releases/Kuota.apk listo.
cd /d "%~dp0.."
git fetch origin && git checkout feat/pendientes-apk && git pull --ff-only origin feat/pendientes-apk || goto fin
call npm run apk:publicar
:fin
pause
