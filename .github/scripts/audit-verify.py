#!/usr/bin/env python3
"""
Verificación automática de la auditoría contra el código actual.

Lee el código del monorepo (sin dependencias externas) y genera:
  - docs/auditoria-archify/08-verificacion-automatica.md
  - docs/auditoria-archify/verification.json

Compara lo que dicen los informes de noviembre (controles, endpoints, hallazgos)
con lo que realmente hay en el código y marca cada hallazgo como VIGENTE,
MITIGADO o REVISAR. No inventa nada: si una evidencia no se encuentra, lo dice.
"""

import glob
import json
import os
import re
import datetime

AUDIT_DIR = os.path.join('docs', 'auditoria-archify')
ROUTE_RE = re.compile(r'\b(?:[A-Za-z_]*[Rr]outer|app)\.(get|post|put|patch|delete)\(\s*[\'"`](/[^\'"`]*)[\'"`]')


def read(path):
    try:
        with open(path, 'r', encoding='utf-8', errors='replace') as f:
            return f.read()
    except OSError:
        return None


def app_version():
    changelog = read('CHANGELOG.md') or ''
    m_cl = re.search(r'^##\s+(v\d+\.\d+\.\d+)[^\n]*?—\s*(\d{4}-\d{2}-\d{2})', changelog, re.M)
    cl_ver, cl_date = (m_cl.group(1), m_cl.group(2)) if m_cl else ('', '')
    ver_ts = read('backend/src/version.ts') or ''
    m_ts = re.search(r"(?:KUOTA_API_VERSION|APP_VERSION)\s*=\s*['\"](\d+\.\d+\.\d+)['\"]", ver_ts)
    if m_ts:
        canonical = f'v{m_ts.group(1)}'
        date = cl_date if cl_ver == canonical else datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%d')
        return (canonical, date)
    return (cl_ver or 'desconocida', cl_date)


def scan_endpoints():
    per_file = {}
    routes = {}
    total = 0
    for path in sorted(glob.glob('backend/src/routes/*.ts')):
        text = read(path) or ''
        found = ROUTE_RE.findall(text)
        if found:
            name = os.path.basename(path)
            per_file[name] = len(found)
            routes[name] = [(m.upper(), r) for m, r in found]
            total += len(found)
    return total, per_file, routes


def count_unique(pattern, path):
    text = read(path) or ''
    return len(set(re.findall(pattern, text)))


def documented_counts():
    base = AUDIT_DIR
    return {
        'controles': len(re.findall(r'^\| \*\*', read(os.path.join(base, '01-matriz-controles-y-parametros.md')) or '', re.M)),
        'endpoints': count_unique(r'\bEP-[A-Z]+-\d{2}\b', os.path.join(base, '02-inventario-endpoints.md')),
        'hallazgos': count_unique(r'\bFND-\d{2}\b', os.path.join(base, '05-registro-hallazgos.md')),
    }


def any_file_matches(globs, regex, flags=re.I):
    pat = re.compile(regex, flags)
    for g in globs:
        for path in glob.glob(g, recursive=True):
            if os.path.isfile(path) and pat.search(read(path) or ''):
                return path
    return None


def check_findings():
    results = []

    # FND-01: sesión mono-dispositivo
    auth = read('backend/src/security/auth.ts') or ''
    mono = 'exceptDeviceId' in auth and 'revoked_at' in auth
    results.append({
        'id': 'FND-01', 'titulo': 'Revocación mono-dispositivo vs multi-cajero',
        'estado': 'VIGENTE' if mono else 'REVISAR',
        'detalle': ('`revokeSessions(... exceptDeviceId)` sigue revocando las demás sesiones del comercio '
                    '(backend/src/security/auth.ts).') if mono else
                   'No se encontró `exceptDeviceId` en auth.ts: revisar si la política cambió.',
    })

    # FND-02: RLS en PostgreSQL
    rls = any_file_matches(['backend/migrations/*.sql', 'backend/src/**/*.ts'], r'ENABLE\s+ROW\s+LEVEL\s+SECURITY')
    results.append({
        'id': 'FND-02', 'titulo': 'Aislamiento multi-tenant solo en la capa de aplicación',
        'estado': 'REVISAR' if rls else 'VIGENTE',
        'detalle': (f'Se encontró `ENABLE ROW LEVEL SECURITY` en `{rls}`: confirmar qué tablas cubre.') if rls else
                   'No hay `ENABLE ROW LEVEL SECURITY` en migraciones ni en el código: el aislamiento sigue dependiendo de `WHERE merchant_id`.',
    })

    # FND-03: rutas de simulación en producción
    app_ts = read('backend/src/app.ts') or ''
    gated = re.search(r'if\s*\(\s*!\s*config\.isProd\s*\)\s*app\.use\([^)]*devRouter', app_ts)
    sandbox_guard = 'SANDBOX_ONLY' in (read('backend/src/routes/dev.routes.ts') or '')
    if gated:
        estado, detalle = 'MITIGADO', ('`devRouter` solo se monta si `!config.isProd` (backend/src/app.ts): en producción '
                                        '`/api/v1/dev/*` responde 404, como pedía el criterio de aceptación.')
    elif sandbox_guard:
        estado, detalle = 'VIGENTE', 'El router `/dev` se monta siempre y solo lo protege el guard `SANDBOX_ONLY` (403).'
    else:
        estado, detalle = 'REVISAR', 'No se encontró ni el montaje condicional ni el guard `SANDBOX_ONLY`.'
    results.append({'id': 'FND-03', 'titulo': 'Simulación de liquidación en producción', 'estado': estado, 'detalle': detalle})

    # FND-04: comisión mínima
    pricing = read('backend/src/security/pricing.ts') or ''
    m = re.search(r'MIN_FEE_CENTS\s*=\s*(\d+)', pricing)
    if m:
        cents = int(m.group(1))
        results.append({
            'id': 'FND-04', 'titulo': 'Comisión mínima fija en micro-transacciones',
            'estado': 'VIGENTE' if cents == 450 else 'REVISAR',
            'detalle': f'`MIN_FEE_CENTS = {cents}` (S/ {cents / 100:.2f}).' + ('' if cents == 450 else ' Cambió respecto a la auditoría (S/ 4.50): actualizar el informe.'),
        })
    else:
        results.append({'id': 'FND-04', 'titulo': 'Comisión mínima fija en micro-transacciones', 'estado': 'REVISAR',
                        'detalle': 'No se encontró `MIN_FEE_CENTS` en pricing.ts.'})

    # FND-05: plazo de liquidación
    ambiguo = any_file_matches(['frontend/src/**/*.tsx'], r'h[aá]biles vs calendario')
    config_ts = read('backend/src/security/config.ts') or ''
    pendiente = "'PENDING_360_VALIDATION'" in config_ts
    if ambiguo:
        estado, detalle = 'VIGENTE', f'La UI aún declara el cómputo de horas "pendiente de validar" (`{ambiguo}`).'
    elif pendiente:
        estado, detalle = 'REVISAR', ('Los textos ya dicen "48 horas hábiles" (máximo legal, BCRP Circular 0026-2026), pero '
                                      '`KUOTA_SETTLEMENT_CALENDAR_MODE` sigue por defecto en `PENDING_360_VALIDATION`: falta '
                                      'confirmar por escrito el plazo contractual con 360Pay.')
    else:
        estado, detalle = 'MITIGADO', 'El modo de cómputo del plazo ya no está pendiente de validación en `config.ts`.'
    results.append({'id': 'FND-05', 'titulo': 'Plazo de liquidación de 48 horas', 'estado': estado, 'detalle': detalle})

    # FND-06: bitácora WORM y privilegios de BD
    revoke = any_file_matches(['backend/migrations/*.sql'], r'REVOKE\s+(UPDATE|DELETE|TRUNCATE)')
    results.append({
        'id': 'FND-06', 'titulo': 'Bitácora WORM y superusuario de base de datos',
        'estado': 'REVISAR' if revoke else 'VIGENTE',
        'detalle': (f'Hay `REVOKE` sobre privilegios en `{revoke}`: confirmar que cubre `audit_log`.') if revoke else
                   'Ninguna migración revoca privilegios sobre `audit_log`: la protección sigue dependiendo de triggers.',
    })
    return results


def main():
    version, version_date = app_version()
    total_ep, per_file, routes = scan_endpoints()
    documented = documented_counts()
    migrations = len(glob.glob('backend/migrations/*.sql'))
    def count_tests(root):
        found = set()
        for ext in ('ts', 'tsx'):
            found.update(glob.glob(f'{root}/**/*.test.{ext}', recursive=True))
        return len([p for p in found if 'node_modules' not in p])
    backend_tests = count_tests('backend')
    frontend_tests = count_tests('frontend')
    findings = check_findings()
    now = datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%d %H:%M UTC')

    data = {
        'generado': now,
        'version_app': version,
        'fecha_version': version_date,
        'endpoints_en_codigo': total_ep,
        'endpoints_por_archivo': per_file,
        'documentado': documented,
        'migraciones': migrations,
        'pruebas_backend': backend_tests,
        'pruebas_frontend': frontend_tests,
        'hallazgos': findings,
    }
    with open(os.path.join(AUDIT_DIR, 'verification.json'), 'w', encoding='utf-8') as f:
        json.dump(data, f, indent=2, ensure_ascii=False)

    desfase = total_ep - documented['endpoints']
    lines = [
        '# Verificación Automática de la Auditoría contra el Código Actual',
        '',
        f'> **Generado:** {now}  ',
        f'> **Versión de la app en el código:** {version} ({version_date})  ',
        '> **Cómo se genera:** el agente `kuota-portal-agent` ejecuta `.github/scripts/audit-verify.py` en cada push a `main`. '
        'Lee el código y compara; no usa los informes manuales como fuente de verdad.',
        '',
        '---',
        '',
        '## 1. Cifras del código vs. lo documentado',
        '',
        '| Concepto | En el código hoy | Documentado en los informes | Lectura |',
        '| :--- | :--- | :--- | :--- |',
        f'| Endpoints HTTP declarados en `backend/src/routes` | **{total_ep}** | {documented["endpoints"]} (críticos, inventario 02) | '
        f'{"El inventario cubre solo los críticos; hay " + str(desfase) + " rutas sin documentar." if desfase > 0 else "Sin desfase."} |',
        f'| Controles de seguridad (`CTL-*`) | n/d (se catalogan a mano) | {documented["controles"]} | Revisar si hay controles nuevos desde v4.0. |',
        f'| Hallazgos (`FND-*`) | {len(findings)} verificados | {documented["hallazgos"]} | Ver sección 2. |',
        f'| Migraciones SQL | **{migrations}** | n/d | Las migraciones nuevas pueden afectar controles de datos. |',
        f'| Archivos de prueba backend / frontend | **{backend_tests}** / **{frontend_tests}** | n/d | |',
        '',
        '### Endpoints por archivo de rutas',
        '',
        '| Archivo | Rutas |',
        '| :--- | ---: |',
    ]
    for name, n in sorted(per_file.items(), key=lambda kv: -kv[1]):
        lines.append(f'| `{name}` | {n} |')
    lines += [
        '',
        '> Las rutas se declaran relativas al prefijo con el que `app.ts` monta cada archivo; el catálogo completo está en la sección 3.',
        '',
        '---',
        '',
        '## 2. Estado actual de cada hallazgo',
        '',
        '| ID | Hallazgo | Estado hoy | Evidencia encontrada en el código |',
        '| :--- | :--- | :--- | :--- |',
    ]
    for f_ in findings:
        lines.append(f'| **{f_["id"]}** | {f_["titulo"]} | `{f_["estado"]}` | {f_["detalle"]} |')
    lines += [
        '',
        '**Leyenda:** `VIGENTE` = la evidencia del hallazgo sigue en el código. `MITIGADO` = el código ya aplica la '
        'recomendación. `REVISAR` = la evidencia cambió o no se encontró; requiere lectura humana.',
        '',
        '---',
        '',
        '## 3. Catálogo completo de endpoints detectados en el código',
        '',
        'Generado por el agente a partir de `backend/src/routes/*.ts`. Es un inventario de lo que existe, '
        'no un análisis de seguridad: el detalle de autenticación y roles de los críticos está en el informe 02.',
        '',
    ]
    for name, items in routes.items():
        lines.append(f'### `{name}` ({len(items)})')
        lines.append('')
        lines.append('| Método | Ruta |')
        lines.append('| :--- | :--- |')
        for method, route in items:
            lines.append(f'| `{method}` | `{route}` |')
        lines.append('')
    with open(os.path.join(AUDIT_DIR, '08-verificacion-automatica.md'), 'w', encoding='utf-8') as f:
        f.write('\n'.join(lines))
    print(f'audit-verify: {total_ep} endpoints, {migrations} migraciones, versión {version}')
    for f_ in findings:
        print(f'  {f_["id"]}: {f_["estado"]}')


if __name__ == '__main__':
    main()
